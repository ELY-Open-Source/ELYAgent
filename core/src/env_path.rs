//! Enriches `PATH` with login-shell / registry user paths so Core launched from GUI or autostart finds installed agents and Node/npx.
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// Resolved `PATH` plus diagnostics to log once the tracing subscriber is initialized.
pub struct ResolvedPath {
    pub path: OsString,
    pub entries: usize,
    pub warning: Option<String>,
}

/// Resolves and applies the enriched `PATH` while strictly single-threaded, before tracing or Tokio spawn worker threads.
pub fn resolve_and_apply(home: &Path, data_dir: &Path) -> ResolvedPath {
    let resolved = resolve(home, data_dir);
    apply_to_process(&resolved.path);
    resolved
}

/// Merges current `PATH`, user login/registry `PATH`, and common CLI bin directories (deduplicated, preserving order).
pub fn resolve(home: &Path, data_dir: &Path) -> ResolvedPath {
    if std::env::var_os("ELY_KEEP_PATH").is_some_and(|v| !v.is_empty()) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let entries = std::env::split_paths(&path).count();
        return ResolvedPath { path, entries, warning: None };
    }
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut warnings = Vec::new();
    let push = |dirs: &mut Vec<PathBuf>, seen: &mut HashSet<String>, dir: PathBuf| {
        if dir.as_os_str().is_empty() {
            return;
        }
        let key = dedup_key(&dir);
        if seen.insert(key) {
            dirs.push(dir);
        }
    };

    if let Some(current) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&current) {
            push(&mut dirs, &mut seen, p);
        }
    }

    for p in platform_paths(home, data_dir, &mut warnings) {
        if p.is_dir() {
            push(&mut dirs, &mut seen, p);
        }
    }

    let entries = dirs.len();
    let path = match std::env::join_paths(&dirs) {
        Ok(joined) => joined,
        Err(e) => {
            warnings.push(format!("failed to join enriched PATH ({e}); keeping process PATH"));
            std::env::var_os("PATH").unwrap_or_default()
        }
    };
    let warning = (!warnings.is_empty()).then(|| warnings.join("; "));
    ResolvedPath { path, entries, warning }
}

fn apply_to_process(path: &OsStr) {
    if path.is_empty() {
        return;
    }
    let key = path_env_key();
    // SAFETY: called only from `resolve_and_apply` at the start of `up::run` before any background threads are spawned.
    unsafe {
        std::env::set_var(key, path);
    }
}

fn path_env_key() -> OsString {
    #[cfg(windows)]
    {
        std::env::vars_os()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(k, _)| k)
            .unwrap_or_else(|| OsString::from("PATH"))
    }
    #[cfg(not(windows))]
    {
        OsString::from("PATH")
    }
}

fn dedup_key(path: &Path) -> String {
    let s = path.to_string_lossy();
    let trimmed = s.trim_end_matches(['/', '\\']);
    if cfg!(any(windows, target_os = "macos")) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

#[cfg(unix)]
fn platform_paths(home: &Path, data_dir: &Path, warnings: &mut Vec<String>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(shell_path) = probe_login_shell_path(data_dir, warnings) {
        out.extend(std::env::split_paths(&shell_path));
    }
    for rel in [
        ".local/bin",
        ".cargo/bin",
        ".npm-global/bin",
        ".volta/bin",
        ".asdf/shims",
        ".mise/shims",
        ".fnm/current/bin",
        ".bun/bin",
        ".opencode/bin",
        "bin",
    ] {
        out.push(home.join(rel));
    }
    out.extend(nvm_node_bins(home, warnings));
    for sys in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        out.push(PathBuf::from(sys));
    }
    out
}

#[cfg(unix)]
fn nvm_node_bins(home: &Path, warnings: &mut Vec<String>) -> Vec<PathBuf> {
    let versions = home.join(".nvm/versions/node");
    let entries = match std::fs::read_dir(&versions) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(e) => {
            warnings.push(format!("cannot read {}: {e}", versions.display()));
            return Vec::new();
        }
    };
    let mut names = Vec::new();
    for entry in entries {
        match entry {
            Ok(e) => {
                let p = e.path();
                if p.is_dir() {
                    names.push(p);
                }
            }
            Err(e) => warnings.push(format!("error reading entry in {}: {e}", versions.display())),
        }
    }
    names.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    names.into_iter().map(|p| p.join("bin")).collect()
}

#[cfg(unix)]
fn probe_login_shell_path(data_dir: &Path, warnings: &mut Vec<String>) -> Option<OsString> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let shell = std::env::var_os("SHELL")
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
        .or_else(|| {
            ["/bin/zsh", "/bin/bash", "/bin/sh"]
                .into_iter()
                .map(OsString::from)
                .find(|p| Path::new(p).is_file())
        })?;

    if let Err(e) = std::fs::create_dir_all(data_dir) {
        warnings.push(format!("cannot create {} for PATH probe: {e}", data_dir.display()));
        return None;
    }
    let out_file = data_dir.join(format!("path-probe-{}.tmp", std::process::id()));
    remove_probe_file(&out_file, warnings);

    // Redirect all stdio to null and write PATH to a private file so backgrounded rc-file children cannot hold stdout open.
    let mut cmd = Command::new(&shell);
    cmd.args(["-lc", "printf '%s' \"$PATH\" > \"$ELY_PATH_OUT\""])
        .env("ELY_PATH_OUT", &out_file)
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            warnings.push(format!("login shell PATH probe failed to spawn ({}): {e}", Path::new(&shell).display()));
            return None;
        }
    };
    let pid = child.id();
    let deadline = Instant::now() + Duration::from_secs(2);
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            Ok(None) => {
                warnings.push(format!("login shell PATH probe timed out ({}); killing group", Path::new(&shell).display()));
                kill_process_group(pid, warnings);
                if let Err(e) = child.wait() {
                    warnings.push(format!("login shell PATH probe wait after kill failed: {e}"));
                }
                remove_probe_file(&out_file, warnings);
                return None;
            }
            Err(e) => {
                warnings.push(format!("login shell PATH probe wait failed: {e}"));
                kill_process_group(pid, warnings);
                if let Err(we) = child.wait() {
                    warnings.push(format!("login shell PATH probe reap failed: {we}"));
                }
                remove_probe_file(&out_file, warnings);
                return None;
            }
        }
    };
    if !exit_status.success() {
        warnings.push(format!("login shell PATH probe exited with {exit_status}"));
        remove_probe_file(&out_file, warnings);
        return None;
    }

    let body = match std::fs::read_to_string(&out_file) {
        Ok(text) => Some(text),
        Err(e) => {
            warnings.push(format!("failed reading PATH probe file {}: {e}", out_file.display()));
            None
        }
    };
    remove_probe_file(&out_file, warnings);
    body.filter(|s| !s.is_empty()).map(OsString::from)
}

#[cfg(unix)]
fn kill_process_group(pid: u32, warnings: &mut Vec<String>) {
    let Ok(pgid) = i32::try_from(pid) else {
        warnings.push(format!("PATH probe pid {pid} out of range for killpg"));
        return;
    };
    // SAFETY: killpg targets the child's own process group created via `process_group(0)` while the leader is unreaped.
    if unsafe { libc::killpg(pgid, libc::SIGKILL) } != 0 {
        let e = std::io::Error::last_os_error();
        if e.raw_os_error() != Some(libc::ESRCH) {
            warnings.push(format!("killpg({pgid}) failed: {e}"));
        }
    }
}

#[cfg(unix)]
fn remove_probe_file(path: &Path, warnings: &mut Vec<String>) {
    if let Err(e) = std::fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        warnings.push(format!("failed removing PATH probe file {}: {e}", path.display()));
    }
}

#[cfg(windows)]
fn platform_paths(home: &Path, _data_dir: &Path, _warnings: &mut Vec<String>) -> Vec<PathBuf> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    let mut out = Vec::new();
    let reg_sources = [
        (HKEY_CURRENT_USER, "Environment"),
        (HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
    ];
    for (hive, subkey) in reg_sources {
        if let Ok(key) = RegKey::predef(hive).open_subkey(subkey)
            && let Ok(raw) = key.get_value::<String, _>("Path")
        {
            let expanded = expand_windows_vars(&raw);
            out.extend(std::env::split_paths(&expanded));
        }
    }

    if let Some(appdata) = std::env::var_os("APPDATA") {
        out.push(PathBuf::from(appdata).join("npm"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        out.push(local.join("Programs").join("nodejs"));
        out.push(local.join("Programs").join("Antigravity").join("bin"));
    }
    if let Some(pf) = std::env::var_os("PROGRAMFILES") {
        out.push(PathBuf::from(pf).join("nodejs"));
    }
    for rel in [r".local\bin", r".cargo\bin", r".volta\bin", r".bun\bin"] {
        out.push(home.join(rel));
    }
    out
}

#[cfg(any(windows, test))]
fn expand_windows_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let name = &after[..end];
            if !name.is_empty()
                && let Some(val) = lookup_env_ci(name)
            {
                out.push_str(&val);
                rest = &after[end + 1..];
                continue;
            }
            out.push('%');
            out.push_str(name);
            out.push('%');
            rest = &after[end + 1..];
        } else {
            out.push_str(&rest[start..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(any(windows, test))]
fn lookup_env_ci(name: &str) -> Option<String> {
    std::env::vars_os()
        .find(|(k, _)| k.to_string_lossy().eq_ignore_ascii_case(name))
        .and_then(|(_, v)| v.into_string().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_windows_vars_preserves_unknown_placeholders() {
        let expanded = expand_windows_vars("%__ELY_UNKNOWN_VAR_XYZ__%\\bin");
        assert_eq!(expanded, "%__ELY_UNKNOWN_VAR_XYZ__%\\bin");
    }

    #[test]
    fn resolve_includes_existing_home_local_bin_without_duplicates() {
        let dir = crate::repo_tmp("env-path");
        let local_bin = dir.join(".local").join("bin");
        let data_dir = dir.join("data");
        std::fs::create_dir_all(&local_bin).unwrap();
        let resolved = resolve(&dir, &data_dir);
        let paths: Vec<PathBuf> = std::env::split_paths(&resolved.path).collect();
        assert!(paths.iter().any(|p| dedup_key(p) == dedup_key(&local_bin)));
        let keys: HashSet<String> = paths.iter().map(|p| dedup_key(p)).collect();
        assert_eq!(keys.len(), paths.len(), "resolved PATH must not contain duplicates");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

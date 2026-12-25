#![deny(clippy::disallowed_methods)]

pub mod acp;
pub mod agents;
pub mod agents_cache;
pub mod ask;
pub mod automations;
pub mod autostart;
pub mod checkpoint;
pub mod check;
pub mod dirs;
pub mod env_path;
pub mod files;
pub mod git;
pub mod home;
#[cfg(windows)]
pub mod job;
pub mod link;
pub mod mcp;
pub mod protocol;
pub mod remote;
pub mod server;
pub mod session;
pub mod skills;
pub mod start;
pub mod store;
pub mod text;
pub mod up;
pub mod update;
pub mod workflow;

/// `N` random bytes in hex.
pub(crate) fn random_hex<const N: usize>() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod props;

/// Writes an executable script; on Unix through `sh`, since a write handle in this test process leaks into concurrent forks and exec then fails with ETXTBSY.
#[cfg(test)]
pub(crate) fn write_script(path: &std::path::Path, body: &str) {
    #[cfg(windows)]
    std::fs::write(path, body).unwrap();
    #[cfg(unix)]
    {
        use std::io::Write;
        let mut sh = crate::start::spawn(std::process::Command::new("sh").args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"]).arg(path).stdin(std::process::Stdio::piped())).unwrap();
        sh.stdin.take().unwrap().write_all(body.as_bytes()).unwrap();
        assert!(sh.wait().unwrap().success(), "cannot write {}", path.display());
    }
}

/// A fresh `<repo>/.tmp/<name>-<pid>` directory; links are removed, never followed, so tests stay inside the repo.
#[cfg(test)]
pub(crate) fn repo_tmp(name: &str) -> std::path::PathBuf {
    let repo = std::fs::canonicalize(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    let tmp = repo.join(".tmp");
    std::fs::create_dir_all(&tmp).unwrap();
    let tmp = std::fs::canonicalize(&tmp).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    let dir = tmp.join(format!("{name}-{}", std::process::id()));
    if std::fs::symlink_metadata(&dir).is_ok() {
        std::fs::remove_dir_all(&dir).unwrap();
    }
    std::fs::create_dir(&dir).unwrap();
    dir
}

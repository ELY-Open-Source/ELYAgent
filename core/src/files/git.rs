use std::collections::{BTreeSet, HashSet};
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use tracing::{debug, info, warn};

use super::{FilesError, io as io_error, pinned};
use crate::checkpoint::{link_text, shown};
use crate::server::PAGE_BYTES;
use crate::start;

/// Variables that point git at another repository, index or object store (`git rev-parse --local-env-vars`).
pub(crate) const LOCAL_ENV: [&str; 15] = [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
];

pub(super) fn git<I, S>(dir: &Path, args: I) -> io::Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    git_env(dir, args, &[])
}

/// Runs git in `dir` without the caller's repository variables or any command the repository's own config names, then with `env` set.
pub(crate) fn git_env<I, S>(dir: &Path, args: I, env: &[(&str, &OsStr)]) -> io::Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let guard = guard(dir, &args, env)?;
    start::output(command(dir, args, env, Some(&guard)).stdin(Stdio::null()))
}

/// The settings that keep git from starting what the config names: every filter of the repository's own config, and for a command that looks into submodules of theirs, emptied; every hook set in any config turned off.
fn guard<S: AsRef<OsStr>>(dir: &Path, args: &[S], env: &[(&str, &OsStr)]) -> io::Result<Vec<(String, &'static str)>> {
    let mut named = BTreeSet::new();
    // The same repository as the command's own, as a linked worktree and its common directory each have a config.worktree.
    let at: Vec<&OsStr> = args.iter().map(AsRef::as_ref).take_while(|a| a.as_encoded_bytes().starts_with(b"--git-dir=")).collect();
    named_commands(dir, &at, &mut named)?;
    let has = |word: &str| args.iter().any(|a| a.as_ref() == word);
    if (has("add") || has("diff") || has("status")) && !has("--no-index") {
        let mut seen = HashSet::new();
        submodule_commands(dir, env, &mut seen, &mut named)?;
    }
    if !named.is_empty() {
        info!(dir = %dir.display(), ?named, "commands of the git config left out of Core's own git");
    }
    let set = |name: &String| match name.starts_with("hook.") {
        true => vec![(format!("{name}.enabled"), "false")],
        false => vec![(format!("{name}.clean"), ""), (format!("{name}.smudge"), ""), (format!("{name}.process"), ""), (format!("{name}.required"), "false")],
    };
    Ok(named.iter().flat_map(set).collect())
}

/// Adds the `filter.<name>` of the config of the repository at `dir`, or the one the options `at` name, its worktree's config and their includes, and the `hook.<name>` of any config.
fn named_commands(dir: &Path, at: &[&OsStr], named: &mut BTreeSet<String>) -> io::Result<()> {
    let list = ["config", "--show-scope", "--name-only", "-z", "--get-regexp", r"^(filter|hook)\."].map(OsStr::new);
    let out = start::output(command(dir, at.iter().chain(&list), &[], Some(&[])).stdin(Stdio::null()))?;
    match out.status.code() {
        Some(0) => {}
        Some(1) => return Ok(()),
        _ => return Err(io::Error::other(format!("git config --get-regexp filter exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim()))),
    }
    let text = std::str::from_utf8(&out.stdout).map_err(io::Error::other)?;
    let mut fields = text.split_terminator('\0');
    while let (Some(scope), Some(key)) = (fields.next(), fields.next()) {
        if (key.starts_with("hook.") || matches!(scope, "local" | "worktree"))
            && let Some((name, _)) = key.rsplit_once('.').filter(|(name, _)| name.contains('.'))
        {
            named.insert(name.to_owned());
        }
    }
    Ok(())
}

/// `named_commands` of every repository checked out as a submodule at any depth in the repository of `dir`; git runs `status` in each with its own config.
fn submodule_commands(dir: &Path, env: &[(&str, &OsStr)], seen: &mut HashSet<PathBuf>, named: &mut BTreeSet<String>) -> io::Result<()> {
    let out = start::output(command(dir, ["ls-files", "--stage", "-z", "--", ":/"], env, Some(&[])).stdin(Stdio::null()))?;
    if !out.status.success() {
        debug!(dir = %dir.display(), stderr = %String::from_utf8_lossy(&out.stderr).trim(), "no index to look for submodules in");
        return Ok(());
    }
    for entry in out.stdout.split(|b| *b == 0).filter(|e| e.starts_with(b"160000 ")) {
        let Some(tab) = entry.iter().position(|b| *b == b'\t') else { continue };
        let sub = dir.join(path(&entry[tab + 1..]).map_err(io::Error::other)?);
        if std::fs::symlink_metadata(sub.join(".git")).is_ok() && seen.insert(std::fs::canonicalize(&sub)?) {
            named_commands(&sub, &[], named)?;
            submodule_commands(&sub, &[], seen, named)?;
        }
    }
    Ok(())
}

/// Runs git in `dir` as the user's own commit or push: hooks, credential helpers, signing and the repository's filters run.
pub(crate) fn run_user(dir: &Path, args: &[&str], env: &[(&str, &OsStr)]) -> Result<Vec<u8>, FilesError> {
    let line = args.join(" ");
    let out = start::output(command(dir, args, env, None).stdin(Stdio::null())).map_err(|e| not_run(dir, &line, e))?;
    if !out.status.success() {
        return Err(FilesError::Git(format!("git {line} exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    debug!(dir = %dir.display(), command = %line, "git ran for the user");
    Ok(out.stdout)
}

/// Git in `dir`; Core's own runs have a `guard`, no hooks, look at every file whatever core.ignoreStat says and leave submodules' checkouts alone. A guard's keys go in as variables, as `-c` cuts a name at its first `=`.
fn command<I, S>(dir: &Path, args: I, env: &[(&str, &OsStr)], guard: Option<&[(String, &str)]>) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).arg("--no-optional-locks").arg("--no-lazy-fetch").args(["-c", "core.fsmonitor=false"]);
    if guard.is_some() {
        cmd.args(["-c", "core.hooksPath=/dev/null", "-c", "core.ignoreStat=false", "-c", "submodule.recurse=false"]);
    }
    cmd.args(args).env("LC_ALL", "C").env("LANGUAGE", "C");
    for name in LOCAL_ENV {
        cmd.env_remove(name);
    }
    if let Some(guard) = guard.filter(|g| !g.is_empty()) {
        cmd.env("GIT_CONFIG_COUNT", guard.len().to_string());
        for (i, (key, value)) in guard.iter().enumerate() {
            cmd.env(format!("GIT_CONFIG_KEY_{i}"), key).env(format!("GIT_CONFIG_VALUE_{i}"), value);
        }
    }
    for (name, value) in env {
        cmd.env(name, value);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    cmd
}

/// The error of a git that did not start: `NoGit` when it is not installed.
fn not_run(dir: &Path, line: &str, e: io::Error) -> FilesError {
    match e.kind() {
        io::ErrorKind::NotFound => {
            warn!(dir = %dir.display(), command = %line, "git is not installed");
            FilesError::NoGit
        }
        _ => FilesError::Git(format!("run git {line}: {e}")),
    }
}

/// Runs git in `dir` with `input` on its stdin; an exit code other than 0 is an error carrying stderr.
pub(crate) fn run_input(dir: &Path, args: &[&str], input: &[u8]) -> Result<Vec<u8>, FilesError> {
    run_input_env(dir, args, &[0], &[], input)
}

/// Runs git in `dir` with `env` set and `input` on its stdin; an exit code outside `ok` is an error carrying stderr.
pub(crate) fn run_input_env(dir: &Path, args: &[&str], ok: &[i32], env: &[(&str, &OsStr)], input: &[u8]) -> Result<Vec<u8>, FilesError> {
    use std::io::Write;
    let line = args.join(" ");
    let fail = |e: io::Error| FilesError::Git(format!("run git {line}: {e}"));
    let guard = guard(dir, args, env).map_err(|e| not_run(dir, &line, e))?;
    let mut child = start::spawn(command(dir, args, env, Some(&guard)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())).map_err(|e| not_run(dir, &line, e))?;
    let mut stdin = child.stdin.take().ok_or_else(|| FilesError::Git(format!("git {line} has no stdin")))?;
    let (out, written) = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(input));
        (child.wait_with_output(), writer.join().unwrap_or_else(|_| Err(io::Error::other("stdin writer panicked"))))
    });
    let out = out.map_err(fail)?;
    if !out.status.code().is_some_and(|c| ok.contains(&c)) {
        return Err(FilesError::Git(format!("git {line} exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    written.map_err(fail)?;
    debug!(dir = %dir.display(), command = %line, "git ran with input");
    Ok(out.stdout)
}

/// Runs git and returns its stdout; an exit code outside `ok` is an error carrying stderr.
pub(super) fn run<I, S>(dir: &Path, args: I, ok: &[i32]) -> Result<Vec<u8>, FilesError>
where
    I: IntoIterator<Item = S> + Clone,
    S: AsRef<OsStr>,
{
    run_env(dir, args, ok, &[])
}

/// `run` with `env` set for git; git not installed is `NoGit`.
pub(crate) fn run_env<I, S>(dir: &Path, args: I, ok: &[i32], env: &[(&str, &OsStr)]) -> Result<Vec<u8>, FilesError>
where
    I: IntoIterator<Item = S> + Clone,
    S: AsRef<OsStr>,
{
    let line = args.clone().into_iter().map(|a| a.as_ref().to_string_lossy().into_owned()).collect::<Vec<_>>().join(" ");
    let out = git_env(dir, args, env).map_err(|e| not_run(dir, &line, e))?;
    if !out.status.code().is_some_and(|c| ok.contains(&c)) {
        return Err(FilesError::Git(format!("git {line} exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    debug!(dir = %dir.display(), command = %line, bytes = out.stdout.len(), "git ran");
    Ok(out.stdout)
}

/// Whether `dir` is in a git work tree; None when git is not installed.
pub(super) fn work_tree(dir: &Path) -> Result<Option<bool>, FilesError> {
    let inside = match git(dir, ["rev-parse", "--is-inside-work-tree"]) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            info!(dir = %dir.display(), "git is not installed");
            return Ok(None);
        }
        Err(e) => return Err(FilesError::Git(format!("run git rev-parse: {e}"))),
        Ok(out) => out,
    };
    let stderr = String::from_utf8_lossy(&inside.stderr);
    if !inside.status.success() && !stderr.contains("not a git repository") {
        return Err(FilesError::Git(format!("git rev-parse --is-inside-work-tree exited with {}: {}", inside.status, stderr.trim())));
    }
    if inside.stdout.trim_ascii() != b"true" {
        info!(dir = %dir.display(), stderr = %stderr.trim(), "not a git work tree");
        return Ok(Some(false));
    }
    Ok(Some(true))
}

/// The commit a new session's diff is taken against: HEAD, the empty tree in a repository without commits, or None outside a work tree, in a folder its repository ignores, or without git.
pub fn base(dir: &Path) -> Result<Option<String>, FilesError> {
    if work_tree(dir)? != Some(true) {
        info!(dir = %dir.display(), "the session has no diff base");
        return Ok(None);
    }
    // git calls a folder that holds a tracked file not ignored.
    if !run(dir, ["check-ignore", "."], &[0, 1])?.is_empty() {
        info!(dir = %dir.display(), "the folder is ignored by the repository around it; the session has no diff base");
        return Ok(None);
    }
    let base = match run(dir, ["rev-parse", "--verify", "--quiet", "HEAD"], &[0, 1])?.trim_ascii() {
        b"" => run(dir, ["hash-object", "-t", "tree", "--stdin"], &[0])?,
        _ => run(dir, ["rev-parse", "--verify", "HEAD^{commit}"], &[0])?,
    };
    let base = String::from_utf8(base.trim_ascii().to_vec()).map_err(|_| FilesError::Git("commit id is not UTF-8".to_owned()))?;
    info!(dir = %dir.display(), %base, "session diff base");
    Ok(Some(base))
}

/// NUL-separated paths as git wrote them.
pub(super) fn paths(out: Vec<u8>) -> Result<Vec<OsString>, FilesError> {
    out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(path).collect()
}

/// A path as git wrote it; on Unix it may be any bytes, on Windows git writes UTF-8.
pub(crate) fn path(p: &[u8]) -> Result<OsString, FilesError> {
    #[cfg(unix)]
    return Ok(<OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(p).to_owned());
    #[cfg(windows)]
    String::from_utf8(p.to_vec()).map(OsString::from).map_err(|_| FilesError::Git(format!("path {} is not UTF-8", String::from_utf8_lossy(p))))
}

/// How long `git ls-files --others` may run; it reads every .gitignore it passes, and a FIFO one holds it.
const UNTRACKED: std::time::Duration = std::time::Duration::from_secs(30);

/// Untracked, not ignored paths; past UNTRACKED git is ended and the listing fails.
pub(super) fn untracked(dir: &Path) -> Result<Vec<OsString>, FilesError> {
    use std::io::Read;
    let line = "ls-files --others --exclude-standard -z";
    let fail = |e: io::Error| FilesError::Git(format!("run git {line}: {e}"));
    let guard = guard::<&str>(dir, &[], &[]).map_err(|e| not_run(dir, line, e))?;
    let mut child = start::spawn(command(dir, line.split(' '), &[], Some(&guard)).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())).map_err(|e| not_run(dir, line, e))?;
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else { return Err(fail(io::Error::other("no output pipes"))) };
    let deadline = std::time::Instant::now() + UNTRACKED;
    let (status, out, err) = std::thread::scope(|scope| {
        let out = scope.spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes)
        });
        let err = scope.spawn(move || {
            let mut bytes = Vec::new();
            stderr.read_to_end(&mut bytes).map(|_| bytes)
        });
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(20)),
                Ok(None) => {
                    warn!(dir = %dir.display(), secs = UNTRACKED.as_secs(), "git ls-files did not finish; ended");
                    let ended = child.kill().and_then(|()| child.wait());
                    break ended.and_then(|_| Err(io::Error::other(format!("did not finish in {} s; may be a large folder, a busy machine, or a .gitignore that is a FIFO or device", UNTRACKED.as_secs()))));
                }
                Err(e) => break Err(e),
            }
        };
        let joined = |h: std::thread::ScopedJoinHandle<'_, io::Result<Vec<u8>>>| h.join().unwrap_or_else(|_| Err(io::Error::other("output reader panicked")));
        (status, joined(out), joined(err))
    });
    let status = status.map_err(fail)?;
    let (out, err) = (out.map_err(fail)?, err.map_err(fail)?);
    if !status.success() {
        return Err(FilesError::Git(format!("git {line} exited with {status}: {}", String::from_utf8_lossy(&err).trim())));
    }
    debug!(dir = %dir.display(), command = %line, bytes = out.len(), "git ran");
    paths(out)
}

/// Git's own default for submodules, over any setting that ignores more: one moved to another commit shows, one that only holds untracked files does not.
pub(super) const SUBMODULES: &str = "--ignore-submodules=untracked";

/// The diff from `revs[0]` to the working tree, or to `revs[1]`, limited to `dir` and `PAGE_BYTES`.
pub(crate) fn tree_diff(dir: &Path, revs: &[&str]) -> Result<Vec<u8>, FilesError> {
    let mut args = vec!["-c", "diff.suppressBlankEmpty=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", SUBMODULES, "--src-prefix=a/", "--dst-prefix=b/", "--relative"];
    args.extend(revs);
    args.push("--");
    let out = run(dir, args, &[0])?;
    if out.len() > PAGE_BYTES {
        warn!(dir = %dir.display(), bytes = out.len(), limit = PAGE_BYTES, "diff exceeds size limit");
        return Err(FilesError::TooLarge { path: "diff".into(), len: out.len() as u64, limit: PAGE_BYTES as u64 });
    }
    Ok(out)
}

/// The diff git gives for the new link `path` to `target`; `git diff --no-index` follows a link to a folder and fails.
fn new_link(path: &OsStr, target: &[u8]) -> Vec<u8> {
    let named = |side: &str| shown(&[side.as_bytes(), path.as_encoded_bytes()].concat());
    let (old, new) = (named("a/"), named("b/"));
    let tab = if new.contains(' ') { "\t" } else { "" };
    let lines: Vec<&[u8]> = target.split_inclusive(|b| *b == b'\n').collect();
    let count = if lines.len() > 1 { format!(",{}", lines.len()) } else { String::new() };
    let mut out = format!("diff --git {old} {new}\nnew file mode 120000\n--- /dev/null\n+++ {new}{tab}\n@@ -0,0 +1{count} @@\n").into_bytes();
    for line in lines {
        out.extend([b"+", line].concat());
    }
    if !target.ends_with(b"\n") {
        out.extend(b"\n\\ No newline at end of file\n");
    }
    out
}

/// The diff git gives for the untracked `path`, which is no link to a folder.
pub(super) fn new_file(dir: &Path, path: &OsStr) -> Result<Vec<u8>, FilesError> {
    let mut args = ["-c", "diff.suppressBlankEmpty=false", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--", "/dev/null"]
        .map(OsStr::new)
        .to_vec();
    args.push(path);
    let out = git(dir, &args).map_err(|e| not_run(dir, &format!("diff --no-index {}", path.to_string_lossy()), e))?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.code() != Some(1) || out.stdout.is_empty() {
        return Err(FilesError::Git(format!("git diff --no-index {} exited with {}: {}", path.to_string_lossy(), out.status, stderr.trim())));
    }
    if !stderr.trim().is_empty() {
        warn!(dir = %dir.display(), path = %path.to_string_lossy(), stderr = %stderr.trim(), "git diff --no-index warned");
    }
    Ok(out.stdout)
}

/// The unified diff from the session's base commit to the working tree, untracked files included as new files.
pub fn diff(dir: &Path, base: Option<&str>) -> Result<String, FilesError> {
    pinned(dir, || {
        let base = base.ok_or(FilesError::NoGit)?;
        if work_tree(dir)? != Some(true) {
            return Err(FilesError::NoGit);
        }
        let mut out = tree_diff(dir, &[base])?;
        let new = untracked(dir)?;
        for path in &new {
            if path.to_string_lossy().ends_with('/') {
                info!(dir = %dir.display(), path = %path.to_string_lossy(), "a repository inside the session folder is left out of the diff");
                continue;
            }
            let full = dir.join(path);
            if std::fs::symlink_metadata(&full).is_ok_and(|m| m.is_symlink()) && full.is_dir() {
                let target = std::fs::read_link(&full).map_err(io_error(format!("read link {}", full.display())))?;
                out.extend(new_link(path, &link_text(&target)));
            } else {
                out.extend(new_file(dir, path)?);
            }
            if out.len() > PAGE_BYTES {
                warn!(dir = %dir.display(), bytes = out.len(), limit = PAGE_BYTES, "diff exceeds size limit");
                return Err(FilesError::TooLarge { path: "diff".into(), len: out.len() as u64, limit: PAGE_BYTES as u64 });
            }
        }
        info!(dir = %dir.display(), %base, untracked = new.len(), bytes = out.len(), "diff taken");
        Ok(String::from_utf8_lossy(&out).into_owned())
    })
}

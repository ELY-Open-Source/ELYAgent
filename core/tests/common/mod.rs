use std::fs;
use std::path::{Path, PathBuf};

pub mod tree;

/// A frame of the app's protocol as single pushes: events pushed together one by one, in order.
#[allow(dead_code)]
pub fn singles(mut frame: serde_json::Value) -> Vec<serde_json::Value> {
    if frame["type"] != "events" {
        return vec![frame];
    }
    let events = frame["events"].take();
    events.as_array().unwrap().iter().map(|e| serde_json::json!({"type": "event", "session": frame["session"], "thread": frame["thread"], "event": e})).collect()
}

#[allow(dead_code)]
pub const STUB: &str = env!("CARGO_BIN_EXE_ely-stub");

/// A new, empty `<repo>/.tmp/<name>-<pid>` directory that resolves inside `.tmp`; numbered when an earlier run whose process had this number left one.
pub fn workdir(name: &str) -> PathBuf {
    let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    let tmp = repo.join(".tmp");
    fs::create_dir_all(&tmp).unwrap();
    let tmp = fs::canonicalize(&tmp).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    let base = format!("{name}-{}", std::process::id());
    let dir = (0..).map(|n| if n == 0 { tmp.join(&base) } else { tmp.join(format!("{base}-{n}")) }).find(|dir| match fs::create_dir(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
        made => made.map(|()| true).unwrap(),
    }).unwrap();
    let dir = fs::canonicalize(&dir).unwrap();
    assert_eq!(dir.parent(), Some(tmp.as_path()), "workdir resolves outside .tmp: {}", dir.display());
    dir
}

/// Waits until no task Core spawned (a title, follow-up or turn) still holds `sessions`, so dropping them closes every thread.
#[allow(dead_code)]
pub async fn idle(sessions: &std::sync::Arc<ely::session::Sessions>) {
    let start = std::time::Instant::now();
    while std::sync::Arc::strong_count(sessions) > 1 {
        assert!(start.elapsed() < std::time::Duration::from_secs(30), "Core tasks still hold the sessions");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// Lets the git that waits in a filter of `slow.gitconfig` in the repository `.0` go on when dropped: a runtime waits for it as it ends, so without this a failed test would not end.
#[allow(dead_code)]
#[must_use]
pub struct Held(pub PathBuf);

impl Drop for Held {
    fn drop(&mut self) {
        if let Err(e) = fs::write(self.0.join(".git/go"), "") {
            eprintln!("cannot let git go on in {}: {e}", self.0.display());
        }
    }
}

/// Writes an executable script; on Unix through `sh`, since a write handle in this test process leaks into concurrent forks and exec then fails with ETXTBSY.
#[allow(dead_code)]
pub fn write_exec(path: &Path, body: &str) {
    #[cfg(windows)]
    fs::write(path, body).unwrap();
    #[cfg(unix)]
    {
        use std::io::Write;
        let mut sh = ely::start::spawn(std::process::Command::new("sh").args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"]).arg(path).stdin(std::process::Stdio::piped())).unwrap();
        sh.stdin.take().unwrap().write_all(body.as_bytes()).unwrap();
        assert!(sh.wait().unwrap().success(), "cannot write {}", path.display());
    }
}

/// Copies an executable; on Unix through `cp`, for the reason `write_exec` gives.
#[allow(dead_code)]
pub fn copy_exec(from: &Path, to: &Path) {
    #[cfg(windows)]
    fs::copy(from, to).unwrap();
    #[cfg(unix)]
    assert!(std::process::Command::new("cp").arg(from).arg(to).status().unwrap().success(), "cannot copy {} to {}", from.display(), to.display());
}

/// The NSH `packaging/nsh.sh` pins, from `.tmp/nsh`; panics with how to install it when it is missing or another version.
#[allow(dead_code)]
pub fn nsh() -> PathBuf {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let script = fs::read_to_string(repo.join("packaging").join("nsh.sh")).unwrap();
    let pinned = script.lines().find_map(|l| l.strip_prefix("version=\"v")?.strip_suffix('"')).expect("packaging/nsh.sh pins no version");
    let exe = repo.join(".tmp").join("nsh").join("nsh").join("bin").join(if cfg!(windows) { "nsh.exe" } else { "nsh" });
    let out = ely::start::output(std::process::Command::new(&exe).arg("--version")).unwrap_or_else(|e| panic!("pinned NSH {pinned} not runnable at {}: {e}; run `bash packaging/nsh.sh`", exe.display()));
    let found = String::from_utf8_lossy(&out.stdout).into_owned();
    assert!(found.starts_with(&format!("nsh {pinned} ")), "{} is `{}`, not NSH {pinned}; run `bash packaging/nsh.sh`", exe.display(), found.trim());
    exe
}

/// The stub agent's process id, which its ACP session ids carry as `stub-<pid>-...`.
#[allow(dead_code)]
pub fn pid(meta: &ely::session::Meta) -> u32 {
    meta.acp.as_deref().and_then(|a| a.split('-').nth(1)).and_then(|p| p.parse().ok()).unwrap_or_else(|| panic!("no stub pid in {:?}", meta.acp))
}

#[allow(dead_code)]
pub fn alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill").args(["-0", &pid.to_string()]).stderr(std::process::Stdio::null()).status().unwrap().success()
    }
}

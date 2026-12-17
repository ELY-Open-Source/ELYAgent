use std::fs;
use std::path::{Path, PathBuf};

#[allow(dead_code)]
pub const STUB: &str = env!("CARGO_BIN_EXE_ely-stub");

/// A new, empty `<repo>/.tmp/<name>-<pid>` directory; it must not exist yet and must resolve inside `.tmp`.
pub fn workdir(name: &str) -> PathBuf {
    let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    let tmp = repo.join(".tmp");
    fs::create_dir_all(&tmp).unwrap();
    let tmp = fs::canonicalize(&tmp).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    let dir = tmp.join(format!("{name}-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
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

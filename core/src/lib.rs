pub mod acp;
pub mod agents;
pub mod agents_cache;
pub mod ask;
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
pub mod protocol;
pub mod remote;
pub mod server;
pub mod session;
pub mod store;
pub mod text;
pub mod up;
pub mod update;
pub mod workflow;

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

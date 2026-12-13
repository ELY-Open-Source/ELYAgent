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


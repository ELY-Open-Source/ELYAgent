//! I72: test directories stay inside the repository.
use std::fs;
use std::path::{Path, PathBuf};

use proptest::prelude::*;

/// What is already at the test directory's path.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Before {
    Absent,
    Empty,
    Full,
    /// A link to another directory holding a file.
    Link,
}

fn link(target: &Path, at: &Path) {
    #[cfg(windows)]
    {
        let plain = |p: &Path| p.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
        let out = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(plain(at)).arg(plain(target)).output().unwrap();
        assert!(out.status.success(), "mklink /J: {}", String::from_utf8_lossy(&out.stderr));
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
}

/// Removes a path without following it when it is a link.
fn clear(path: &Path) {
    if fs::symlink_metadata(path).is_ok() {
        fs::remove_dir_all(path).unwrap();
    }
}

/// The repository and its `.tmp`, checked to resolve inside the repository before the test writes there.
fn tmp() -> (PathBuf, PathBuf) {
    let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    fs::create_dir_all(repo.join(".tmp")).unwrap();
    let tmp = fs::canonicalize(repo.join(".tmp")).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    (repo, tmp)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 48, failure_persistence: None, ..ProptestConfig::default() })]

    /// I72 (B023): whatever is at a test directory's path, repo_tmp returns a new empty directory, not a link, under the repository's .tmp, and leaves a link's target alone.
    #[test]
    fn i72_repo_tmp_is_a_fresh_directory_inside_the_repo(name in "[a-z0-9]{1,10}", before in prop_oneof![Just(Before::Absent), Just(Before::Empty), Just(Before::Full), Just(Before::Link)]) {
        let (repo, tmp) = tmp();
        let name = format!("i72-{name}");
        let at = tmp.join(format!("{name}-{}", std::process::id()));
        let target = tmp.join(format!("{name}-target-{}", std::process::id()));
        clear(&at);
        clear(&target);
        match before {
            Before::Absent => {}
            Before::Empty => fs::create_dir(&at).unwrap(),
            Before::Full => {
                fs::create_dir(&at).unwrap();
                fs::write(at.join("old"), "x").unwrap();
            }
            Before::Link => {
                fs::create_dir(&target).unwrap();
                fs::write(target.join("keep"), "x").unwrap();
                link(&target, &at);
            }
        }
        let got = crate::repo_tmp(&name);
        let meta = fs::symlink_metadata(&got).unwrap();
        let (is_dir, entries, canonical) = (meta.is_dir() && !meta.file_type().is_symlink(), fs::read_dir(&got).unwrap().count(), fs::canonicalize(&got).unwrap());
        let kept = before != Before::Link || target.join("keep").is_file();
        clear(&got);
        clear(&target);
        prop_assert_eq!(&got, &at);
        prop_assert!(is_dir, "{:?}: {} is not a plain directory", before, got.display());
        prop_assert_eq!(canonical, got.clone(), "the directory resolves elsewhere");
        prop_assert_eq!(entries, 0, "{:?}: not empty", before);
        prop_assert!(got.starts_with(&tmp) && tmp.starts_with(&repo) && tmp != repo);
        prop_assert!(kept, "the link's target lost its file");
    }
}

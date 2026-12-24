use std::collections::HashSet;
#[cfg(windows)]
use std::process::Command;

use super::git::git;
use super::tree::{listing, skippable_walk_error, skipped_paths, under_skipped};
use crate::protocol::FileEntry;
use super::*;
use crate::server::PAGE_BYTES;

/// A test directory in the form sessions store: resolved, without the Windows `\\?\` prefix.
fn tmp(name: &str) -> PathBuf {
    canonical(&crate::repo_tmp(name)).unwrap()
}

fn git_ok(dir: &Path, args: &[&str]) {
    let out = git(dir, [&["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=no-hooks"][..], args].concat()).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn repo(name: &str) -> std::path::PathBuf {
    let dir = tmp(name);
    git_ok(&dir, &["init", "-q"]);
    fs::write(dir.join(".gitignore"), "out/\n").unwrap();
    fs::create_dir(dir.join("src")).unwrap();
    fs::write(dir.join("src/kept.txt"), "kept\n").unwrap();
    fs::write(dir.join("edited.txt"), "one\n").unwrap();
    fs::create_dir(dir.join("out")).unwrap();
    fs::write(dir.join("out/tracked.txt"), "a\n").unwrap();
    git_ok(&dir, &["add", "-f", "out/tracked.txt"]);
    dir
}

#[test]
fn tree_lists_changed_files_first_and_skips_ignored_ones() {
    let dir = repo("files-tree");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    fs::write(dir.join("edited.txt"), "two\n").unwrap();
    fs::write(dir.join("src/new.txt"), "new\n").unwrap();
    fs::write(dir.join("out/tracked.txt"), "b\n").unwrap();
    fs::write(dir.join("out/build.bin"), "x").unwrap();
    let entries = tree(&dir, base.as_deref(), None).unwrap();
    let src = tree(&dir, base.as_deref(), Some("src")).unwrap();
    let out = tree(&dir, base.as_deref(), Some("out/")).unwrap();
    let found = files_of(&dir, base.as_deref()).unwrap();
    let refused = [Some("../x"), Some("src/../.."), Some("edited.txt"), Some("missing"), Some("src\\kept.txt"), Some("/"), Some("src//x"), Some("src/./x")].map(|sub| tree(&dir, base.as_deref(), sub).err());
    let diff = diff(&dir, base.as_deref()).unwrap();
    let plain = tree(&dir, None, None).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    let listed: Vec<(&str, bool, bool)> = entries.iter().map(|e| (e.path.as_str(), e.dir, e.changed)).collect();
    assert_eq!(
        listed,
        [
            ("edited.txt", false, true),
            ("out/tracked.txt", false, true),
            ("src/new.txt", false, true),
            (".gitignore", false, false),
            ("out", true, false),
            ("src", true, false)
        ]
    );
    let src: Vec<(&str, bool)> = src.iter().map(|e| (e.path.as_str(), e.changed)).collect();
    assert_eq!(src, [("src/new.txt", true), ("src/kept.txt", false)]);
    assert!(out.is_empty(), "an ignored folder lists nothing; its changed files come with the root: {out:?}");
    let found: Vec<(&str, bool)> = found.iter().map(|e| (e.path.as_str(), e.changed)).collect();
    assert_eq!(found, [("edited.txt", true), ("out/tracked.txt", true), ("src/new.txt", true), (".gitignore", false), ("src/kept.txt", false)]);
    assert!(matches!(&refused, [Some(FilesError::Outside(_)), Some(FilesError::Outside(_)), Some(FilesError::NotFound(_)), Some(FilesError::NotFound(_)), Some(FilesError::Outside(_)), Some(FilesError::Outside(_)), Some(FilesError::Outside(_)), Some(FilesError::Outside(_))]), "{refused:?}");
    assert!(base.is_some_and(|b| b.len() >= 40));
    assert!(diff.contains("-one\n+two\n") && diff.contains("+++ b/src/new.txt") && diff.contains("+++ b/out/tracked.txt") && !diff.contains("build.bin"), "{diff}");
    assert!(plain.iter().all(|e| !e.changed) && plain.len() == 3, "{plain:?}");
}

/// The files `find` considers, folders left out.
pub(super) fn files_of(dir: &Path, base: Option<&str>) -> Result<Vec<FileEntry>, FilesError> {
    Ok(listing(dir, base, FIND_SCAN)?.0.into_iter().filter(|e| !e.dir).collect())
}

#[test]
fn find_says_when_its_walk_stopped_and_an_empty_query_lists_changed_files() {
    let dir = repo("files-find-cap");
    let base = base(&dir).unwrap();
    fs::create_dir(dir.join("many")).unwrap();
    for i in 0..60 {
        fs::write(dir.join("many").join(format!("{i}.txt")), "").unwrap();
    }
    let short = listing(&dir, base.as_deref(), 10);
    let whole = listing(&dir, base.as_deref(), FIND_SCAN);
    let empty = find(&dir, base.as_deref(), "");
    let level = tree(&dir, None, Some("many"));
    fs::remove_dir_all(&dir).unwrap();
    let (short, whole, empty) = (short.unwrap(), whole.unwrap(), empty.unwrap());
    let changed = short.0.iter().filter(|e| e.changed && e.path.starts_with("many/")).count();
    assert!(short.1 && changed == 60, "a stopped walk says so and still lists the changed files: {changed}");
    assert!(!whole.1, "a walk that reaches the end is not truncated");
    assert_eq!(empty.entries.len(), 50);
    assert!(empty.entries.iter().all(|e| e.changed && !e.dir), "{empty:?}");
    assert_eq!(empty.entries[..3].iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), [".gitignore", "edited.txt", "many/0.txt"], "same length, then path order");
    assert_eq!(level.unwrap().len(), 60, "a folder lists all its entries");
}

#[test]
fn changed_paths_behind_links_or_swapped_between_file_and_folder_are_not_backfilled() {
    let dir = repo("files-swapped");
    fs::create_dir(dir.join("nest")).unwrap();
    fs::write(dir.join("nest/a.txt"), "a\n").unwrap();
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    let outside = tmp("files-swapped-outside");
    fs::write(outside.join("kept.txt"), "outside\n").unwrap();
    fs::remove_dir_all(dir.join("src")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, dir.join("src")).unwrap();
    #[cfg(windows)]
    assert!(crate::start::output(Command::new("cmd").args(["/C", "mklink", "/J"]).arg(dir.join("src")).arg(&outside)).unwrap().status.success());
    fs::remove_file(dir.join("edited.txt")).unwrap();
    fs::create_dir(dir.join("edited.txt")).unwrap();
    fs::write(dir.join("edited.txt/new.txt"), "new\n").unwrap();
    fs::remove_dir_all(dir.join("nest")).unwrap();
    fs::write(dir.join("nest"), "now a file\n").unwrap();
    let root = tree(&dir, base.as_deref(), None);
    let found = files_of(&dir, base.as_deref());
    fs::remove_dir(dir.join("src")).or_else(|_| fs::remove_file(dir.join("src"))).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    fs::remove_dir_all(&outside).unwrap();
    let (root, found) = (root.unwrap(), found.unwrap());
    assert!(root.iter().chain(&found).all(|e| !e.path.starts_with("src/")), "nothing is listed through a link: {root:?} {found:?}");
    assert!(root.iter().any(|e| e.path == "edited.txt" && e.dir && !e.changed), "{root:?}");
    assert!(found.iter().any(|e| e.path == "edited.txt/new.txt") && found.iter().all(|e| e.path != "edited.txt"), "{found:?}");
    assert!(root.iter().any(|e| e.path == "nest" && !e.dir && e.changed), "{root:?}");
}

#[test]
fn repository_without_commits_diffs_against_the_empty_tree() {
    let dir = repo("files-empty");
    let base = base(&dir).unwrap();
    let diff = diff(&dir, base.as_deref()).unwrap();
    let no_git = super::diff(&dir, None);
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(base.as_deref(), Some("4b825dc642cb6eb9a060e54bf8d69288fbee4904"));
    assert!(diff.contains("+++ b/edited.txt") && diff.contains("+++ b/src/kept.txt"), "{diff}");
    assert!(matches!(no_git, Err(FilesError::NoGit)), "{no_git:?}");
}

/// I23 (V32): ignore rules match without case exactly when git's core.ignorecase is on, as git's own listing does.
#[test]
fn ignore_rules_follow_core_ignorecase() {
    let dir = repo("files-ignorecase");
    fs::write(dir.join(".gitignore"), "Build/\n").unwrap();
    fs::create_dir(dir.join("build")).unwrap();
    fs::write(dir.join("build").join("x.txt"), "x\n").unwrap();
    let mut seen = Vec::new();
    for on in ["true", "false"] {
        git_ok(&dir, &["config", "core.ignorecase", on]);
        let listed = tree(&dir, None, None).unwrap().iter().any(|e| e.path == "build");
        let found = files_of(&dir, None).unwrap().iter().any(|e| e.path == "build/x.txt");
        let by_git = git(&dir, ["ls-files", "--others", "--exclude-standard"]).unwrap();
        seen.push((on, listed, found, String::from_utf8_lossy(&by_git.stdout).contains("build/x.txt")));
    }
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(seen, [("true", false, false, false), ("false", true, true, true)]);
}

/// I24 (V36): a git repository cloned inside the session folder is left out of the diff instead of failing it, and files beside it still show.
#[test]
fn a_repository_inside_the_session_folder_does_not_fail_the_diff() {
    let dir = repo("files-nested");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    let lib = dir.join("vendor").join("lib");
    fs::create_dir_all(&lib).unwrap();
    git_ok(&lib, &["init", "-q"]);
    fs::write(lib.join("inner.txt"), "inner\n").unwrap();
    git_ok(&lib, &["add", "-A"]);
    git_ok(&lib, &["commit", "-qm", "inner"]);
    fs::write(dir.join("vendor").join("beside.txt"), "beside\n").unwrap();
    let diff = diff(&dir, base.as_deref());
    fs::remove_dir_all(&dir).unwrap();
    let diff = diff.unwrap();
    assert!(diff.contains("+++ b/vendor/beside.txt") && !diff.contains("inner"), "{diff}");
}

#[test]
fn read_returns_text_and_refuses_paths_outside_the_directory() {
    let dir = tmp("files-read");
    let inner = dir.join("inner");
    fs::create_dir(&inner).unwrap();
    fs::write(inner.join("a.txt"), "hello\n").unwrap();
    fs::write(dir.join("secret.txt"), "secret\n").unwrap();
    fs::write(inner.join("big.txt"), vec![b'a'; MAX_READ as usize + 1]).unwrap();
    fs::write(inner.join("max.txt"), vec![b'a'; MAX_READ as usize]).unwrap();
    fs::write(inner.join("controls.txt"), vec![1u8; 900 * 1024]).unwrap();
    fs::write(inner.join("some-controls.txt"), [vec![1u8; 600 * 1024], vec![b'a'; 400 * 1024]].concat()).unwrap();
    fs::write(inner.join("bin.dat"), [0u8, 159, 146, 150]).unwrap();
    let absolute = dir.join("secret.txt").to_string_lossy().into_owned();
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.join("secret.txt"), inner.join("link.txt")).unwrap();
    let results = [
        ("a.txt", read(&inner, "a.txt").map(|t| t.len())),
        ("./a.txt", read(&inner, "./a.txt").map(|t| t.len())),
        ("max.txt", read(&inner, "max.txt").map(|t| t.len())),
    ];
    let refused = [
        ("../secret.txt", read(&inner, "../secret.txt")),
        ("a.txt/../../secret.txt", read(&inner, "a.txt/../../secret.txt")),
        ("absolute", read(&inner, &absolute)),
        ("", read(&inner, "")),
    ];
    let big = read(&inner, "big.txt");
    let bin = read(&inner, "bin.dat");
    let controls = read(&inner, "controls.txt");
    let some_controls = read(&inner, "some-controls.txt");
    let missing = read(&inner, "missing.txt");
    let directory = read(&dir, "inner");
    #[cfg(unix)]
    let link = read(&inner, "link.txt");
    fs::remove_dir_all(&dir).unwrap();
    for (name, r) in results {
        assert!(r.is_ok(), "{name}: {r:?}");
    }
    for (name, r) in refused {
        assert!(matches!(r, Err(FilesError::Outside(_))), "{name}: {r:?}");
    }
    assert!(matches!(big, Err(FilesError::TooLarge { len, .. }) if len == MAX_READ + 1), "{big:?}");
    assert!(matches!(bin, Err(FilesError::NotText(_))), "{bin:?}");
    assert!(matches!(controls, Err(FilesError::ControlChars { len, limit, .. }) if len == 6 * 900 * 1024 + 2 && limit < PAGE_BYTES as u64), "{controls:?}");
    let shown = some_controls.unwrap();
    let reply = crate::protocol::encode_frame(&crate::protocol::Frame::Reply { id: 1, reply: crate::protocol::Reply::FilesRead(crate::protocol::FileText { text: shown }) }, PAGE_BYTES).unwrap();
    assert!(reply.starts_with("{\"type\":\"reply\""), "{}", &reply[..80]);
    assert!(matches!(missing, Err(FilesError::NotFound(_))), "{missing:?}");
    assert!(matches!(directory, Err(FilesError::NotFile(_))), "{directory:?}");
    #[cfg(unix)]
    assert!(matches!(link, Err(FilesError::Outside(_))), "{link:?}");
}

#[test]
fn a_head_whose_commit_is_missing_is_an_error() {
    let dir = repo("files-badhead");
    git_ok(&dir, &["commit", "-qm", "init"]);
    let head = String::from_utf8(git(&dir, ["rev-parse", "HEAD"]).unwrap().stdout).unwrap();
    let object = dir.join(".git/objects").join(&head[..2]).join(head[2..].trim());
    let mut perms = fs::metadata(&object).unwrap().permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    perms.set_readonly(false);
    fs::set_permissions(&object, perms).unwrap();
    fs::remove_file(&object).unwrap();
    let result = base(&dir);
    fs::remove_dir_all(&dir).unwrap();
    assert!(matches!(result, Err(FilesError::Git(_))), "{result:?}");
}

#[test]
fn a_broken_ignore_rule_fails_the_listing() {
    let dir = tmp("files-badrule");
    fs::create_dir(dir.join("sub")).unwrap();
    fs::write(dir.join("sub/.gitignore"), "[z-a]\n").unwrap();
    let root = tree(&dir, None, None);
    let listed = tree(&dir, None, Some("sub"));
    fs::remove_dir_all(&dir).unwrap();
    assert!(root.is_ok_and(|r| r.len() == 1), "the root does not read sub/.gitignore");
    assert!(matches!(listed, Err(FilesError::Io(_))), "{listed:?}");
}

#[cfg(unix)]
#[test]
fn a_session_directory_turned_into_a_link_is_refused() {
    let dir = repo("files-moved");
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    let link = dir.with_extension("link");
    std::os::unix::fs::symlink(&dir, &link).unwrap();
    let git = |action| crate::git::run(&link, None, action).map(|_| ());
    let results = [
        ("read", read(&link, "edited.txt").map(|_| ())),
        ("tree", tree(&link, base.as_deref(), None).map(|_| ())),
        ("diff", diff(&link, base.as_deref()).map(|_| ())),
        ("diff without a base", diff(&link, None).map(|_| ())),
        ("git status", git(crate::protocol::GitAction::Status)),
        ("git commit", git(crate::protocol::GitAction::Commit { message: "m".into(), branch: "main".into() })),
    ];
    fs::remove_file(&link).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    for (name, r) in results {
        assert!(matches!(r, Err(FilesError::Outside(_))), "{name}: {r:?}");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn names_that_are_not_utf8_are_left_out_of_the_tree_but_diffed() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let dir = repo("files-bytes");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    fs::write(dir.join(OsStr::from_bytes(b"bad\xff.txt")), "x\n").unwrap();
    let entries = tree(&dir, base.as_deref(), None);
    let diff = diff(&dir, base.as_deref());
    fs::remove_dir_all(&dir).unwrap();
    assert!(entries.as_ref().is_ok_and(|e| e.len() == 3 && e.iter().all(|e| !e.changed && !e.path.contains('\u{fffd}'))), "{entries:?}");
    assert!(diff.as_ref().is_ok_and(|d| d.contains("+++ \"b/bad\\377.txt\"")), "{diff:?}");
}

#[test]
fn a_diff_over_the_frame_cap_returns_too_large() {
    let dir = repo("files-big-diff");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    let line = format!("{}\n", "x".repeat(200));
    fs::write(dir.join("big.txt"), line.repeat(22_000)).unwrap();
    let res = diff(&dir, base.as_deref());
    fs::remove_dir_all(&dir).unwrap();
    assert!(matches!(res, Err(FilesError::TooLarge { limit, .. }) if limit == PAGE_BYTES as u64), "{res:?}");
}

#[test]
fn diff_pins_submodule_short_even_when_repo_sets_submodule_log() {
    let dir = repo("files-submod-parent");
    let sub = tmp("files-submod-child");
    git_ok(&sub, &["init", "-q"]);
    fs::write(sub.join("a.txt"), "one\n").unwrap();
    git_ok(&sub, &["add", "-A"]);
    git_ok(&sub, &["commit", "-qm", "sub1"]);
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    git_ok(&dir, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.to_str().unwrap(), "sub"]);
    git_ok(&dir, &["commit", "-qm", "add sub"]);
    git_ok(&dir, &["config", "diff.submodule", "log"]);
    let base = base(&dir).unwrap();
    let work = dir.join("sub");
    fs::write(work.join("a.txt"), "two\n").unwrap();
    git_ok(&work, &["add", "-A"]);
    git_ok(&work, &["commit", "-qm", "sub2"]);
    let out = diff(&dir, base.as_deref()).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    fs::remove_dir_all(&sub).unwrap();
    assert!(out.contains("diff --git a/sub b/sub"), "{out}");
    assert!(out.contains("-Subproject commit ") && out.contains("+Subproject commit "), "{out}");
    assert!(!out.starts_with("Submodule "), "{out}");
}

#[test]
fn skippable_walk_error_skips_only_non_root_permission_denied() {
    let root = Path::new("/work");
    let perm = || ignore::Error::Io(io::Error::from(io::ErrorKind::PermissionDenied));
    let child = || ignore::Error::WithDepth {
        depth: 1,
        err: Box::new(ignore::Error::WithPath { path: root.join("cache/locked"), err: Box::new(perm()) }),
    };
    let other = || ignore::Error::WithDepth {
        depth: 1,
        err: Box::new(ignore::Error::WithPath {
            path: root.join("sub"),
            err: Box::new(ignore::Error::Io(io::Error::from(io::ErrorKind::Other))),
        }),
    };
    let root_depth0 = ignore::Error::WithDepth {
        depth: 0,
        err: Box::new(ignore::Error::WithPath { path: root.to_path_buf(), err: Box::new(perm()) }),
    };
    let root_path = ignore::Error::WithPath { path: root.to_path_buf(), err: Box::new(perm()) };
    assert!(skippable_walk_error(&child(), root));
    assert!(!skippable_walk_error(&root_depth0, root));
    assert!(!skippable_walk_error(&root_path, root));
    assert!(!skippable_walk_error(&other(), root));
    assert!(skippable_walk_error(&ignore::Error::Partial(vec![child(), child()]), root));
    assert!(!skippable_walk_error(&ignore::Error::Partial(vec![child(), other()]), root));
    assert!(!skippable_walk_error(&ignore::Error::Partial(vec![]), root));
    let mut skipped = HashSet::new();
    skipped_paths(&child(), root, &mut skipped);
    assert!(under_skipped("cache/locked", &skipped));
    assert!(under_skipped("cache/locked/secret.txt", &skipped));
    assert!(!under_skipped("cache/locked2/ok.txt", &skipped));
    assert!(!under_skipped("cache", &skipped));
}

#[test]
fn unreadable_subdirectory_and_its_changed_files_are_omitted_from_tree() {
    let dir = repo("files-unreadable-subdir");
    let locked = dir.join("locked");
    let locked_index = dir.join("LockedCase");
    let deep = dir.join("nest/locked");
    fs::create_dir_all(&deep).unwrap();
    fs::write(deep.join("deep.txt"), "v1\n").unwrap();
    fs::create_dir(&locked).unwrap();
    fs::create_dir(&locked_index).unwrap();
    fs::write(locked.join("exact.txt"), "v1\n").unwrap();
    fs::write(locked_index.join("cased.txt"), "v1\n").unwrap();
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    fs::write(locked.join("exact.txt"), "v2\n").unwrap();
    fs::write(deep.join("deep.txt"), "v2\n").unwrap();
    fs::write(locked_index.join("cased.txt"), "v2\n").unwrap();
    git_ok(&dir, &["add", "LockedCase/cased.txt"]);
    // Rename LockedCase -> lockedcase via a temp name so case-insensitive volumes exercise git index vs on-disk casing mismatch.
    let temp_name = dir.join("lockedcase_tmp");
    let locked_case = dir.join("lockedcase");
    fs::rename(&locked_index, &temp_name).unwrap();
    fs::rename(&temp_name, &locked_case).unwrap();
    struct Unlock(Vec<PathBuf>);
    impl Drop for Unlock {
        fn drop(&mut self) {
            for p in &self.0 {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(p, fs::Permissions::from_mode(0o755));
                }
                #[cfg(windows)]
                {
                    let _ = crate::start::output(Command::new("icacls").arg(p).arg("/reset"));
                }
            }
        }
    }
    let targets = vec![locked.clone(), locked_case.clone(), deep.clone()];
    let deep_hidden = |base: Option<&str>| {
        let listed: Vec<String> = [tree(&dir, base, None), tree(&dir, base, Some("nest")), files_of(&dir, base)].into_iter().flat_map(Result::unwrap).map(|e| e.path).collect();
        assert!(!listed.iter().any(|p| p.starts_with("nest/locked")), "a changed file below an unreadable folder at any depth is left out: {listed:?}");
        assert!(matches!(tree(&dir, base, Some("nest/locked")), Err(FilesError::Io(_))), "an unreadable folder itself is an error, not an empty listing");
    };
    let _unlock = Unlock(targets.clone());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for mode in [0o000u32, 0o111u32] {
            for p in &targets {
                fs::set_permissions(p, fs::Permissions::from_mode(mode)).unwrap();
            }
            if fs::read_dir(&locked).is_ok() {
                // Running as root bypasses POSIX directory read permission bits.
                drop(_unlock);
                fs::remove_dir_all(&dir).unwrap();
                return;
            }
            if mode == 0o111 {
                assert!(fs::symlink_metadata(locked.join("exact.txt")).is_ok(), "0111 should still stat child so backfill path is exercised");
            }
            let entries = tree(&dir, base.as_deref(), None).unwrap();
            let listed: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
            assert!(listed.contains(&"edited.txt"), "mode {mode:#o}: {listed:?}");
            assert!(
                !listed.iter().any(|p| {
                    let lower = p.to_ascii_lowercase();
                    lower == "locked" || lower.starts_with("locked/") || lower == "lockedcase" || lower.starts_with("lockedcase/")
                }),
                "mode {mode:#o}: {listed:?}"
            );
            deep_hidden(base.as_deref());
        }
    }
    #[cfg(windows)]
    {
        for p in &targets {
            let out = crate::start::output(Command::new("icacls").arg(p).args(["/deny", "*S-1-1-0:(R)"])).unwrap();
            assert!(out.status.success(), "icacls deny failed: {}", String::from_utf8_lossy(&out.stderr));
            assert!(fs::read_dir(p).is_err(), "locked directory should be unreadable");
        }
        assert!(fs::symlink_metadata(locked.join("exact.txt")).is_ok(), "NTFS traverse should still stat exact child");
        assert!(fs::symlink_metadata(dir.join("LockedCase").join("cased.txt")).is_ok(), "NTFS traverse should still stat index-cased child");
        let entries = tree(&dir, base.as_deref(), None).unwrap();
        let listed: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert!(listed.contains(&"edited.txt"), "{listed:?}");
        assert!(
            !listed.iter().any(|p| {
                let lower = p.to_ascii_lowercase();
                lower == "locked" || lower.starts_with("locked/") || lower == "lockedcase" || lower.starts_with("lockedcase/")
            }),
            "{listed:?}"
        );
        deep_hidden(base.as_deref());
    }
    drop(_unlock);
    fs::remove_dir_all(&dir).unwrap();
}

/// I23 (T108): in a git repository a fifth of whose files changed, ten times the files take find at most 15 times as long, the least of three alternating runs each; every answer has all the matches it may, the changed files first.
#[test]
fn find_does_not_slow_down_faster_than_the_files_grow() {
    let repos = [10, 100].map(|folders| {
        let dir = repo(&format!("files-find-{folders}"));
        let write = |folders: usize, text: &str| (0..folders * 100).for_each(|n| fs::write(dir.join(format!("pkg{:03}/mod{:02}.rs", n / 100, n % 100)), text).unwrap());
        (0..folders).for_each(|d| fs::create_dir(dir.join(format!("pkg{d:03}"))).unwrap());
        write(folders, "");
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "base"]);
        write(folders / 5, "x");
        (base(&dir).unwrap(), dir)
    });
    let mut least = [std::time::Duration::MAX; 2];
    let mut found = Vec::new();
    for _ in 0..3 {
        for ((base, dir), least) in repos.iter().zip(&mut least) {
            let start = std::time::Instant::now();
            found.push(find(dir, base.as_deref(), "mod07"));
            *least = start.elapsed().min(*least);
        }
    }
    repos.iter().for_each(|(_, dir)| fs::remove_dir_all(dir).unwrap());
    let times = least[1].as_secs_f64() / least[0].as_secs_f64();
    println!("find took {:?} over 1,000 files and {:?} over 10,000, {times:.1} times as long", least[0], least[1]);
    for (n, found) in found.into_iter().enumerate() {
        let (found, all, changed) = (found.unwrap(), [10, 50][n % 2], [2, 20][n % 2]);
        assert!(!found.truncated && found.entries.len() == all, "{found:?}");
        assert!(found.entries.iter().enumerate().all(|(i, e)| e.changed == (i < changed) && e.path.ends_with("/mod07.rs")), "changed name matches first: {:?}", found.entries);
    }
    assert!(times < 15.0, "{least:?}: {times:.1} times as long");
}

/// T108: a folder past the walk limit is not opened, so a broken ignore file in it does not fail a walk that already stopped.
#[test]
fn a_folder_past_the_limit_is_not_opened() {
    let dir = tmp("files-find-past");
    fs::create_dir_all(dir.join("a/b")).unwrap();
    fs::write(dir.join("a/b/.gitignore"), "[z-a]\n").unwrap();
    let stopped = listing(&dir, None, 1);
    let whole = listing(&dir, None, FIND_SCAN);
    fs::remove_dir_all(&dir).unwrap();
    let stopped = stopped.unwrap();
    assert!(stopped.1 && stopped.0.iter().map(|e| e.path.as_str()).collect::<Vec<_>>() == ["a"], "{stopped:?}");
    assert!(matches!(whole, Err(FilesError::Io(_))), "a broken ignore file fails a walk that reaches it: {whole:?}");
}

/// T18: an ignore file the walker cannot read, here a folder named `.gitignore`, fails the listing instead of being passed over.
#[test]
fn an_unreadable_ignore_file_fails_the_listing() {
    let dir = tmp("files-ignore-dir");
    fs::create_dir_all(dir.join("sub/.gitignore")).unwrap();
    let (root, sub) = (tree(&dir, None, None), tree(&dir, None, Some("sub")));
    let whole = listing(&dir, None, FIND_SCAN);
    fs::create_dir(dir.join(".gitignore")).unwrap();
    let top = tree(&dir, None, None);
    fs::remove_dir_all(&dir).unwrap();
    assert!(root.is_ok_and(|r| r.len() == 1), "the root does not open sub");
    for (name, r) in [("sub", sub.map(|_| ())), ("whole", whole.map(|_| ())), ("top", top.map(|_| ()))] {
        assert!(matches!(&r, Err(FilesError::Io(e)) if e.contains(".gitignore")), "{name}: {r:?}");
    }
}

/// V104: an exclude file that is not a regular file fails the listing; a folder named .gitignore above the repository, which git does not read, does not.
#[test]
fn only_ignore_files_git_reads_are_held_to_being_files() {
    let outer = tmp("files-ignore-outer");
    fs::create_dir_all(outer.join(".gitignore")).unwrap();
    let dir = outer.join("repo");
    fs::create_dir(&dir).unwrap();
    git_ok(&dir, &["init", "-q"]);
    fs::write(dir.join("a.txt"), "a\n").unwrap();
    let above = tree(&dir, None, None);
    let info = dir.join(".git/info");
    fs::create_dir_all(&info).unwrap();
    let _ = fs::remove_file(info.join("exclude"));
    fs::create_dir(info.join("exclude")).unwrap();
    let exclude = tree(&dir, None, None);
    fs::remove_dir_all(&outer).unwrap();
    assert!(above.is_ok_and(|r| r.iter().any(|e| e.path == "a.txt")), "a folder above the repository is not read");
    assert!(matches!(&exclude, Err(FilesError::Io(e)) if e.contains("exclude") && e.contains("not a regular file")), "{exclude:?}");
}

/// V104: a nested repository's exclude file is held to the same rule when the walk opens that repository.
#[test]
fn a_nested_repositorys_exclude_file_is_checked() {
    let dir = repo("files-nested-exclude");
    let child = dir.join("child");
    fs::create_dir(&child).unwrap();
    git_ok(&child, &["init", "-q"]);
    fs::write(child.join("c.txt"), "c\n").unwrap();
    let before = listing(&dir, None, FIND_SCAN);
    let info = child.join(".git/info");
    fs::create_dir_all(&info).unwrap();
    let _ = fs::remove_file(info.join("exclude"));
    fs::create_dir(info.join("exclude")).unwrap();
    let (whole, root) = (listing(&dir, None, FIND_SCAN), tree(&dir, None, None));
    fs::remove_dir_all(&dir).unwrap();
    assert!(before.is_ok_and(|(r, _)| r.iter().any(|e| e.path == "child/c.txt")), "the nested repository is walked");
    assert!(matches!(&whole, Err(FilesError::Io(e)) if e.contains("exclude")), "{whole:?}");
    assert!(root.is_ok(), "listing the root does not open child");
}

/// V104: with a base, a FIFO exclude file fails the listing before git's untracked scan could block on it.
#[cfg(unix)]
#[test]
fn a_fifo_exclude_file_fails_before_git_reads_it() {
    let dir = repo("files-fifo-exclude");
    let base = base(&dir).unwrap();
    let info = dir.join(".git/info");
    fs::create_dir_all(&info).unwrap();
    let _ = fs::remove_file(info.join("exclude"));
    let made = crate::start::output(std::process::Command::new("mkfifo").arg(info.join("exclude"))).unwrap();
    assert!(made.status.success(), "mkfifo: {}", String::from_utf8_lossy(&made.stderr));
    let (tx, rx) = std::sync::mpsc::channel();
    let walked = dir.clone();
    std::thread::spawn(move || tx.send(tree(&walked, base.as_deref(), None).map(|_| ())).unwrap());
    let done = rx.recv_timeout(std::time::Duration::from_secs(20));
    if done.is_ok() {
        fs::remove_dir_all(&dir).unwrap();
    }
    let r = done.expect("git blocked on a FIFO exclude file");
    assert!(matches!(&r, Err(FilesError::Io(e)) if e.contains("not a regular file")), "{r:?}");
}

/// T18: a .gitignore we cannot read fails the listing, so files it would hide are never listed.
#[cfg(unix)]
#[test]
fn an_unreadable_gitignore_file_fails_the_listing() {
    use std::os::unix::fs::PermissionsExt;
    let dir = repo("files-ignore-000");
    let ignore = dir.join("src/.gitignore");
    fs::write(&ignore, "kept.txt\n").unwrap();
    fs::set_permissions(&ignore, fs::Permissions::from_mode(0o000)).unwrap();
    let readable = fs::read(&ignore).is_ok();
    let r = tree(&dir, None, Some("src"));
    fs::set_permissions(&ignore, fs::Permissions::from_mode(0o644)).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    if readable {
        return eprintln!("running as root; a mode 000 file stays readable");
    }
    assert!(matches!(&r, Err(FilesError::Io(e)) if e.contains(".gitignore")), "{r:?}");
}

/// T139a review: a .git pointer file the walker opens for an ancestor of a repository, here a worktree's commondir, that Core cannot read fails the listing.
#[cfg(unix)]
#[test]
fn an_unreadable_git_pointer_file_fails_the_listing() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tmp("files-git-pointer-000");
    let inner = dir.join("repo");
    fs::create_dir(&inner).unwrap();
    git_ok(&inner, &["init", "-q"]);
    fs::write(inner.join("a.txt"), "a\n").unwrap();
    fs::create_dir(dir.join("real")).unwrap();
    fs::write(dir.join(".git"), format!("gitdir: {}\n", dir.join("real").display())).unwrap();
    let pointer = dir.join("real/commondir");
    fs::write(&pointer, "..\n").unwrap();
    fs::set_permissions(&pointer, fs::Permissions::from_mode(0o000)).unwrap();
    let readable = fs::read(&pointer).is_ok();
    let r = tree(&inner, None, None);
    fs::set_permissions(&pointer, fs::Permissions::from_mode(0o644)).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    if readable {
        return eprintln!("running as root; a mode 000 file stays readable");
    }
    assert!(matches!(&r, Err(FilesError::Io(e)) if e.contains("commondir")), "{r:?}");
}

/// V104: an ignore file that is a FIFO without a writer, inside the walk limit, fails the walk instead of blocking it.
#[cfg(unix)]
#[test]
fn a_fifo_ignore_file_inside_the_limit_fails_without_blocking() {
    let dir = tmp("files-fifo-inside");
    fs::create_dir_all(dir.join("a/b")).unwrap();
    let made = crate::start::output(std::process::Command::new("mkfifo").arg(dir.join("a/b/.gitignore"))).unwrap();
    assert!(made.status.success(), "mkfifo: {}", String::from_utf8_lossy(&made.stderr));
    let (tx, rx) = std::sync::mpsc::channel();
    let walked = dir.clone();
    std::thread::spawn(move || tx.send((listing(&walked, None, FIND_SCAN).map(|_| ()), tree(&walked, None, Some("a/b")).map(|_| ()))).unwrap());
    let done = rx.recv_timeout(std::time::Duration::from_secs(20));
    if done.is_ok() {
        fs::remove_dir_all(&dir).unwrap();
    }
    let (whole, folder) = done.expect("the walk blocked on a FIFO ignore file");
    assert!(matches!(&whole, Err(FilesError::Io(e)) if e.contains("not a regular file")), "{whole:?}");
    assert!(matches!(&folder, Err(FilesError::Io(e)) if e.contains("not a regular file")), "{folder:?}");
}

/// T108: an ignore file that is a FIFO without a writer, past the walk limit, does not block the walk.
#[cfg(unix)]
#[test]
fn a_fifo_ignore_file_past_the_limit_does_not_block() {
    let dir = tmp("files-find-fifo");
    fs::create_dir_all(dir.join("a/b")).unwrap();
    let made = crate::start::output(std::process::Command::new("mkfifo").arg(dir.join("a/b/.gitignore"))).unwrap();
    assert!(made.status.success(), "mkfifo: {}", String::from_utf8_lossy(&made.stderr));
    let (tx, rx) = std::sync::mpsc::channel();
    let walked = dir.clone();
    std::thread::spawn(move || tx.send(listing(&walked, None, 1)).unwrap());
    let stopped = rx.recv_timeout(std::time::Duration::from_secs(20));
    if stopped.is_ok() {
        fs::remove_dir_all(&dir).unwrap();
    }
    let stopped = stopped.expect("the walk blocked on a FIFO past its limit").unwrap();
    assert!(stopped.1 && stopped.0.iter().map(|e| e.path.as_str()).collect::<Vec<_>>() == ["a"], "{stopped:?}");
}

/// T108: an unreadable folder takes one place in the walk and its error takes none, so at every limit it is left out with its changed files and the walk is truncated exactly when something passed was not walked.
#[test]
fn an_unreadable_folder_at_the_limit_is_left_out_and_not_counted_twice() {
    let dir = repo("files-find-locked");
    let locked = dir.join("locked");
    fs::create_dir(&locked).unwrap();
    fs::write(locked.join("exact.txt"), "v1\n").unwrap();
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    fs::write(locked.join("exact.txt"), "v2\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o111)).unwrap();
    }
    #[cfg(windows)]
    {
        let out = crate::start::output(Command::new("icacls").arg(&locked).args(["/deny", "*S-1-1-0:(R)"])).unwrap();
        assert!(out.status.success(), "icacls deny failed: {}", String::from_utf8_lossy(&out.stderr));
    }
    let unreadable = fs::read_dir(&locked).is_err();
    let walked = listing(&dir, None, FIND_SCAN).unwrap().0.len() + 1;
    let results: Vec<_> = (0..=walked + 1).map(|cap| (cap, listing(&dir, base.as_deref(), cap))).collect();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(windows)]
    let reset = crate::start::output(Command::new("icacls").arg(&locked).arg("/reset")).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    #[cfg(windows)]
    assert!(reset.status.success(), "icacls reset failed: {}", String::from_utf8_lossy(&reset.stderr));
    #[cfg(windows)]
    assert!(unreadable, "the deny rule left the folder readable");
    if !unreadable {
        // Running as root bypasses POSIX directory read permission bits.
        return;
    }
    for (cap, result) in results {
        let (entries, truncated) = result.unwrap();
        assert!(!entries.iter().any(|e| e.path == "locked" || e.path.starts_with("locked/")), "limit {cap}: {entries:?}");
        assert_eq!(truncated, cap < walked, "limit {cap} of {walked}: {entries:?}");
    }
}

/// T108: find walks exactly 100,000 entries: a folder holding that many is not truncated, one more entry is, and either way it answers 50.
#[test]
fn find_walks_100000_entries_and_says_when_there_are_more() {
    let dir = tmp("files-find-100k");
    for d in 0..1000 {
        let folder = dir.join(format!("d{d:03}"));
        fs::create_dir(&folder).unwrap();
        for f in 0..99 {
            fs::write(folder.join(format!("f{f:02}")), "").unwrap();
        }
    }
    let full = find(&dir, None, "f");
    fs::write(dir.join("extra"), "").unwrap();
    let over = find(&dir, None, "f");
    fs::remove_dir_all(&dir).unwrap();
    let (full, over) = (full.unwrap(), over.unwrap());
    assert!(!full.truncated && full.entries.len() == 50, "{} {}", full.truncated, full.entries.len());
    assert!(over.truncated && over.entries.len() == 50, "{} {}", over.truncated, over.entries.len());
}

#[test]
fn a_repository_fsmonitor_hook_never_runs() {
    let dir = repo("files-fsmonitor");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let hook = dir.join("fsmonitor.sh");
    let hit = dir.join("fsmonitor-ran");
    crate::write_script(&hook, &format!("#!/bin/sh\necho ran > '{}'\n", hit.to_string_lossy().replace('\\', "/")));
    git_ok(&dir, &["config", "core.fsmonitor", &hook.to_string_lossy().replace('\\', "/")]);
    let base = base(&dir).unwrap();
    fs::write(dir.join("edited.txt"), "two\n").unwrap();
    tree(&dir, base.as_deref(), None).unwrap();
    diff(&dir, base.as_deref()).unwrap();
    let status = git(&dir, ["status", "--porcelain"]).unwrap();
    assert!(status.status.success());
    assert!(!hit.exists(), "Core's git ran the repository's core.fsmonitor hook");
}

#[test]
fn a_repository_filter_and_textconv_never_run_but_a_global_filter_does() {
    let dir = repo("files-filters");
    let marker = |name: &str| dir.join(name).to_string_lossy().replace('\\', "/");
    let script = |name: &str, hit: &str| {
        let path = dir.join(name);
        crate::write_script(&path, &format!("#!/bin/sh\necho ran >> '{}'\ncat\n", marker(hit)));
        path.to_string_lossy().replace('\\', "/")
    };
    let (local, global, conv) = (script("local.sh", "local-ran"), script("global.sh", "global-ran"), script("conv.sh", "conv-ran"));
    fs::write(dir.join(".gitattributes"), "*.l filter=mine diff=mine\n*.g filter=theirs\n").unwrap();
    git_ok(&dir, &["config", "filter.mine.clean", &local]);
    git_ok(&dir, &["config", "filter.mine.smudge", &local]);
    git_ok(&dir, &["config", "filter.mine.required", "true"]);
    git_ok(&dir, &["config", "diff.mine.textconv", &conv]);
    let global_config = dir.join("global.gitconfig");
    fs::write(&global_config, format!("[filter \"theirs\"]\n\tclean = {global}\n")).unwrap();
    fs::write(dir.join("a.l"), "one\n").unwrap();
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    fs::write(dir.join("a.l"), "two\n").unwrap();
    fs::write(dir.join("b.g"), "three\n").unwrap();
    tree(&dir, base.as_deref(), None).unwrap();
    let text = diff(&dir, base.as_deref()).unwrap();
    let added = git_env(&dir, ["add", "-A"], &[("GIT_CONFIG_GLOBAL", global_config.as_os_str())]).unwrap();
    assert!(added.status.success(), "{}", String::from_utf8_lossy(&added.stderr));
    assert!(text.contains("+two"), "{text}");
    assert!(!dir.join("local-ran").exists(), "Core's git ran the repository's own filter");
    assert!(!dir.join("conv-ran").exists(), "Core's git ran the repository's textconv");
    assert!(dir.join("global-ran").exists(), "a filter from the user's global config still runs");
}

/// T206: an untracked link to a folder shows as git itself shows the link once added, and does not fail the diff of the files beside it.
#[test]
fn an_untracked_link_to_a_folder_is_diffed_as_git_does() {
    let dir = repo("files-dir-link");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    fs::create_dir(dir.join("深 dir")).unwrap();
    for link in ["plain", "with space", "深", "src/inner"] {
        for (n, target) in [("1", "src"), ("2", "深 dir")] {
            let (at, to) = (dir.join(format!("{link}{n}")), Path::new(if link.contains('/') { ".." } else { "." }).join(target));
            #[cfg(unix)]
            std::os::unix::fs::symlink(to, at).unwrap();
            #[cfg(windows)]
            std::os::windows::fs::symlink_dir(to, at).unwrap();
        }
    }
    fs::write(dir.join("beside.txt"), "beside\n").unwrap();
    let ours = diff(&dir, base.as_deref());
    git_ok(&dir, &["-c", "core.symlinks=true", "add", "-A"]);
    let theirs = git(&dir, ["-c", "core.quotePath=false", "diff", "--cached", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", base.as_deref().unwrap()]).unwrap().stdout;
    fs::remove_dir_all(&dir).unwrap();
    let files = |text: &str| {
        let mut files: Vec<String> = text.split("diff --git ").skip(1).map(|f| f.lines().filter(|l| !l.starts_with("index ")).collect::<Vec<_>>().join("\n")).collect();
        files.sort();
        files
    };
    let (ours, theirs) = (files(&ours.unwrap()), files(&String::from_utf8(theirs).unwrap()));
    assert_eq!(theirs.len(), 9, "{theirs:?}");
    assert_eq!(ours, theirs);
}

/// T206 (R1): a link target holding line breaks, one at its end or only one included, shows as git shows it once added.
#[cfg(unix)]
#[test]
fn a_folder_link_whose_target_holds_line_breaks_is_diffed_as_git_does() {
    let dir = repo("files-dir-link-lines");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    let names: Vec<String> = ["a", "b"].iter().flat_map(|a| ["", "\n", "\n\n", "\r\n", "\nz", "\nz\n"].map(|b| format!("{a}{b}"))).chain(["\n".to_owned(), "\n\nz".to_owned()]).collect();
    for (i, name) in names.iter().enumerate() {
        fs::create_dir(dir.join(name)).unwrap();
        std::os::unix::fs::symlink(name, dir.join(format!("link{i:02}"))).unwrap();
    }
    let ours = diff(&dir, base.as_deref());
    git_ok(&dir, &["add", "-A"]);
    let theirs = git(&dir, ["diff", "--cached", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", base.as_deref().unwrap()]).unwrap().stdout;
    fs::remove_dir_all(&dir).unwrap();
    let plain = |text: String| text.split_inclusive('\n').filter(|l| !l.starts_with("index ")).collect::<String>();
    assert_eq!(plain(ours.unwrap()), plain(String::from_utf8(theirs).unwrap()));
}

/// T206 (R1): the size limit holds when what passes it is a link to a folder, last or among nothing but such links.
#[test]
fn links_to_folders_count_toward_the_diff_limit() {
    let link = |to: &Path, at: &Path| {
        #[cfg(unix)]
        std::os::unix::fs::symlink(to, at).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(to, at).unwrap();
    };
    let dir = repo("files-dir-link-limit");
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let base = base(&dir).unwrap();
    let mut size = PAGE_BYTES - 1000;
    fs::write(dir.join("a.txt"), "x".repeat(size)).unwrap();
    size += PAGE_BYTES - diff(&dir, base.as_deref()).unwrap().len();
    fs::write(dir.join("a.txt"), "x".repeat(size)).unwrap();
    let full = diff(&dir, base.as_deref()).map(|d| d.len());
    link(Path::new("src"), &dir.join("z"));
    let over = diff(&dir, base.as_deref()).map(|d| d.len());
    fs::remove_file(dir.join("a.txt")).unwrap();
    #[cfg(unix)]
    for i in 0..PAGE_BYTES / 900 {
        link(Path::new(&format!("{}src", "./".repeat(450))), &dir.join(format!("l{i}")));
    }
    #[cfg(unix)]
    let only_links = diff(&dir, base.as_deref()).map(|d| d.len());
    fs::remove_dir_all(&dir).unwrap();
    assert!(matches!(full, Ok(PAGE_BYTES)), "{full:?}");
    assert!(matches!(over, Err(FilesError::TooLarge { .. })), "{over:?}");
    #[cfg(unix)]
    assert!(matches!(only_links, Err(FilesError::TooLarge { .. })), "{only_links:?}");
}

/// T206: an untracked file inside a submodule leaves the submodule out of the diff, as git's default does; a changed tracked file or another commit shows it.
#[test]
fn a_submodule_shows_only_when_its_commit_or_tracked_files_changed() {
    let (dir, sub) = (repo("files-submodule"), repo("files-submodule-from"));
    for d in [&dir, &sub] {
        git_ok(d, &["add", "-A"]);
        git_ok(d, &["commit", "-qm", "init"]);
    }
    git_ok(&dir, &["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub.to_str().unwrap(), "sub"]);
    git_ok(&dir, &["commit", "-qam", "sub"]);
    let base = base(&dir).unwrap();
    let shows = || diff(&dir, base.as_deref()).unwrap().contains("+Subproject commit ");
    fs::write(dir.join("sub/new.txt"), "new\n").unwrap();
    let untracked = shows();
    fs::write(dir.join("sub/edited.txt"), "two\n").unwrap();
    let edited = shows();
    git_ok(&dir.join("sub"), &["commit", "-qam", "moved"]);
    let moved = shows();
    for d in [&dir, &sub] {
        fs::remove_dir_all(d).unwrap();
    }
    assert_eq!((untracked, edited, moved), (false, true, true));
}

/// V106: a session folder the repository around it ignores has no diff base, so the app offers no rewind there; one that holds a tracked file keeps it.
#[test]
fn a_folder_ignored_by_the_repository_around_it_has_no_base() {
    let dir = repo("files-ignored-base");
    fs::create_dir_all(dir.join("gone/deep")).unwrap();
    fs::write(dir.join(".gitignore"), "out/\ngone/\n").unwrap();
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-qm", "init"]);
    let has = [".", "src", "out", "gone", "gone/deep"].map(|sub| base(&canonical(&dir.join(sub)).unwrap()).unwrap().is_some());
    git_ok(&dir.join("gone/deep"), &["init", "-q"]);
    let own = base(&dir.join("gone/deep")).unwrap().is_some();
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(has, [true, true, true, false, false]);
    assert!(own, "a repository of its own inside an ignored folder is not ignored");
}

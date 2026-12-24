//! Property tests of `files`: what a listing keeps of a changed folder, what a repository's own settings may do to a diff, and who answers for a session folder that became a link.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::workdir;
use ely::files::{self, FilesError};
use ely::protocol::GitAction;
use proptest::prelude::*;
use proptest::sample::select;

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, max_shrink_iters: 60, ..ProptestConfig::default() }
}

/// A fresh folder as sessions name theirs, without the `\\?\` prefix; numbered, as a case that failed leaves its own behind.
fn folder(name: &str) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let dir = workdir(&format!("{name}-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    PathBuf::from(dir.to_str().unwrap().trim_start_matches(r"\\?\"))
}

fn git(dir: &Path, args: &[&str]) {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=no-hooks", "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// `at` as a link to the folder `to`: a junction on Windows.
fn link(to: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(to, at).unwrap();
    #[cfg(windows)]
    {
        let native = |p: &Path| p.to_str().unwrap().replace('/', "\\");
        let made = Command::new("cmd").args(["/C", "mklink", "/J"]).arg(native(at)).arg(native(to)).output().unwrap();
        assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stderr));
    }
}

fn unlink(at: &Path) {
    fs::remove_dir(at).or_else(|_| fs::remove_file(at)).unwrap();
}

/// Folders made unlistable, put back when dropped.
struct Locked(Vec<PathBuf>);

impl Locked {
    /// Locks `dir`; false when the user can list it anyway, as root can.
    fn lock(&mut self, dir: &Path) -> bool {
        self.0.push(dir.to_path_buf());
        #[cfg(unix)]
        fs::set_permissions(dir, <fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o111)).unwrap();
        #[cfg(windows)]
        {
            let out = Command::new("icacls").arg(dir).args(["/deny", "*S-1-1-0:(R)"]).output().unwrap();
            assert!(out.status.success(), "icacls: {}", String::from_utf8_lossy(&out.stderr));
        }
        fs::read_dir(dir).is_err()
    }
}

impl Drop for Locked {
    fn drop(&mut self) {
        for dir in self.0.iter().rev() {
            #[cfg(unix)]
            let _ = fs::set_permissions(dir, <fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o755));
            #[cfg(windows)]
            let _ = Command::new("icacls").arg(dir).arg("/reset").output();
        }
    }
}

/// What a case does to one of the committed folders.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fate {
    Kept,
    Edited,
    Gone,
    File,
    Link,
    Locked,
    /// Locked after its name's case changed, as a rename on a volume that ignores case leaves git's index.
    Recased,
}

/// Every folder and file below `dir` that can be listed, `/`-separated, with whether it is a folder; links are files, locked folders and `.git` are left out.
fn on_disk(dir: &Path, prefix: &str, locked: &BTreeSet<String>, out: &mut BTreeMap<String, bool>) {
    for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
        let name = entry.file_name().into_string().unwrap();
        let path = format!("{prefix}{name}");
        if name == ".git" || locked.contains(&path) {
            continue;
        }
        let real = entry.file_type().unwrap().is_dir();
        out.insert(path.clone(), real);
        if real {
            on_disk(&entry.path(), &format!("{path}/"), locked, out);
        }
    }
}

proptest! {
    #![proptest_config(config(14))]

    /// I23: in a repository whose folders were edited, removed, locked, renamed or replaced by files or links since its base, the listings hold exactly the entries on disk that can be reached and read, an ignored file only while it is tracked and changed; a locked folder is left out with all below it and fails when opened; a changed-files search gives up to 50 changed files, none lost to the walk's order.
    #[test]
    fn i23_listings_hold_what_is_on_disk_and_readable(
        fates in prop::collection::vec(select(vec![Fate::Kept, Fate::Edited, Fate::Edited, Fate::Gone, Fate::File, Fate::Link, Fate::Locked, Fate::Recased]), 5),
        many in select(vec![0usize, 3, 70]),
        log in any::<bool>(),
    ) {
        let dir = folder("prop-files-disk");
        let outside = folder("prop-files-disk-out");
        fs::write(outside.join("a-secret.txt"), "s\n").unwrap();
        git(&dir, &["init", "-q"]);
        let folders = ["Alpha", "Beta", "Alpha/Gamma", "Delta/Gamma", "Delta/Gamma/Eta"];
        for f in folders {
            fs::create_dir_all(dir.join(f)).unwrap();
            for name in ["a.txt", "ab.txt", "a.log"] {
                fs::write(dir.join(f).join(name), "v1\n").unwrap();
            }
        }
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-qm", "base"]);
        fs::write(dir.join(".gitignore"), "*.log\n").unwrap();
        let base = files::base(&dir).unwrap();

        // The deepest folders first, so a folder's own fate comes after its children's.
        let mut changed: BTreeSet<String> = [".gitignore".to_owned()].into();
        let mut locks = Vec::new();
        for (f, fate) in folders.iter().zip(&fates).rev() {
            let at = dir.join(f);
            match fate {
                Fate::Kept => {}
                Fate::Edited => {
                    fs::write(at.join("a.txt"), "v2\n").unwrap();
                    fs::write(at.join("a-new.txt"), "new\n").unwrap();
                    fs::write(at.join("a-new.log"), "ignored\n").unwrap();
                    if log {
                        fs::write(at.join("a.log"), "v2\n").unwrap();
                    }
                }
                Fate::Gone | Fate::File | Fate::Link => {
                    fs::remove_dir_all(&at).unwrap();
                    locks.retain(|l: &String| !l.starts_with(&format!("{f}/")));
                    if *fate == Fate::File {
                        fs::write(&at, "a file now\n").unwrap();
                    } else if *fate == Fate::Link {
                        link(&outside, &at);
                    }
                }
                Fate::Locked | Fate::Recased => {
                    fs::write(at.join("a.txt"), "v2\n").unwrap();
                    let mut name = (*f).to_owned();
                    if *fate == Fate::Recased && !f.contains('/') {
                        name = f.to_lowercase();
                        fs::rename(&at, dir.join("renaming")).unwrap();
                        fs::rename(dir.join("renaming"), dir.join(&name)).unwrap();
                        for l in &mut locks {
                            *l = l.replacen(&format!("{f}/"), &format!("{name}/"), 1);
                        }
                    }
                    locks.push(name);
                }
            }
        }
        for i in 0..many {
            fs::create_dir_all(dir.join("many")).unwrap();
            fs::write(dir.join("many").join(format!("a{i}.txt")), "x\n").unwrap();
        }
        let mut locked = Locked(Vec::new());
        // Children first: a locked parent would keep them from being locked.
        locks.sort_by_key(|l| std::cmp::Reverse(l.len()));
        let real = locks.iter().filter(|l| !locked.lock(&dir.join(l))).count() == 0;
        let hidden: BTreeSet<String> = locks.iter().cloned().collect();

        let mut want = BTreeMap::new();
        if real {
            on_disk(&dir, "", &hidden, &mut want);
        }
        let tracked = |p: &str| folders.iter().any(|f| ["a.txt", "ab.txt", "a.log"].iter().any(|n| p == format!("{f}/{n}")));
        for (path, is_dir) in &want {
            let full = dir.join(path);
            let is_link = fs::symlink_metadata(&full).unwrap().is_symlink();
            if *is_dir || is_link {
                continue;
            }
            let shown = if tracked(path) { fs::read_to_string(&full).unwrap() != "v1\n" } else { !path.ends_with(".log") };
            if shown {
                changed.insert(path.clone());
            }
        }
        want.retain(|p, _| !p.ends_with(".log") || changed.contains(p));

        let mut open = vec![String::new()];
        let mut listed = BTreeMap::new();
        let mut marked = BTreeSet::new();
        let mut failed = None;
        while let Some(f) = open.pop() {
            match files::tree(&dir, base.as_deref(), (!f.is_empty()).then_some(f.as_str())) {
                Err(e) => failed = Some(format!("{f}: {e}")),
                Ok(entries) => {
                    for e in entries {
                        if e.changed {
                            marked.insert(e.path.clone());
                        }
                        // The root also lists every changed file below it, with the folders on the way.
                        if e.dir && listed.insert(e.path.clone(), true).is_none() {
                            open.push(e.path);
                        } else if !e.dir {
                            listed.insert(e.path, false);
                        }
                    }
                }
            }
        }
        let inside: Vec<_> = hidden.iter().map(|l| (l.clone(), files::tree(&dir, base.as_deref(), Some(l)).map(|_| ()))).collect();
        let search = files::find(&dir, base.as_deref(), "");
        drop(locked);
        for f in folders {
            if fs::symlink_metadata(dir.join(f)).is_ok_and(|m| m.is_symlink()) {
                unlink(&dir.join(f));
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&outside).unwrap();
        if !real {
            return Ok(());
        }

        prop_assert_eq!(failed, None);
        prop_assert_eq!(&listed, &want, "changed {:?}, locked {:?}", changed, hidden);
        let links: BTreeSet<String> = folders.iter().zip(&fates).filter(|(_, f)| **f == Fate::Link).map(|(f, _)| (*f).to_owned()).collect();
        prop_assert_eq!(marked.difference(&links).cloned().collect::<BTreeSet<_>>(), changed.clone());
        for (l, r) in inside {
            prop_assert!(matches!(r, Err(FilesError::Io(_))), "opening locked {}: {:?}", l, r);
        }
        let search = search.unwrap();
        let found: BTreeSet<String> = search.entries.iter().map(|e| e.path.clone()).filter(|p| !links.contains(p)).collect();
        prop_assert!(search.entries.iter().all(|e| e.changed && !e.dir), "{:?}", search);
        prop_assert!(found.is_subset(&changed) && found.len() == search.entries.iter().filter(|e| !links.contains(&e.path)).count(), "{:?}", search);
        prop_assert!(found == changed || search.entries.len() == 50, "{} of {} changed files", found.len(), changed.len());
    }
}

/// I24 (B055, B056; every setting at every value alone, then all at once): whatever a repository sets for its own diffs, the diff keeps the form the app reads.
#[test]
fn i24_a_repositorys_settings_never_change_the_diffs_form() {
    const BOOL: [&str; 3] = ["true", "false", "true"];
    const SETTINGS: [(&str, [&str; 3]); 9] = [
        ("diff.submodule", ["log", "diff", "short"]),
        ("diff.suppressBlankEmpty", BOOL),
        ("diff.noprefix", BOOL),
        ("diff.mnemonicPrefix", BOOL),
        ("color.ui", ["always", "auto", "never"]),
        ("color.diff", ["always", "auto", "never"]),
        ("diff.external", ["false", "echo", "no-such-tool"]),
        ("diff.srcPrefix", ["x/", "y/", "a/"]),
        ("diff.context", ["1", "3", "9"]),
    ];
    let dir = folder("prop-files-config");
    let sub = folder("prop-files-config-sub");
    git(&sub, &["init", "-q"]);
    fs::write(sub.join("s.txt"), "one\n").unwrap();
    git(&sub, &["add", "-A"]);
    git(&sub, &["commit", "-qm", "sub1"]);
    git(&dir, &["init", "-q"]);
    fs::write(dir.join("t.txt"), "one\n\ntwo\n").unwrap();
    git(&dir, &["submodule", "add", "-q", sub.to_str().unwrap(), "sub"]);
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-qm", "base"]);
    let base = files::base(&dir).unwrap();
    git(&dir.join("sub"), &["commit", "-qm", "sub2", "--allow-empty"]);
    fs::write(dir.join("t.txt"), "one\n\nTWO\n").unwrap();
    fs::write(dir.join("n.txt"), "new\n\nend\n").unwrap();
    let plain = fs::read(dir.join(".git/config")).unwrap();
    let alone = SETTINGS.iter().flat_map(|s| (0..3).map(move |pick| (std::slice::from_ref(s), pick)));
    let mut wrong = Vec::new();
    for (settings, pick) in alone.chain((0..3).map(|pick| (&SETTINGS[..], pick))) {
        fs::write(dir.join(".git/config"), &plain).unwrap();
        for (key, values) in settings {
            git(&dir, &["config", key, values[pick]]);
        }
        let out = files::diff(&dir, base.as_deref()).unwrap();
        let lines: Vec<&str> = out.lines().collect();
        let whole = ["diff --git a/sub b/sub", "diff --git a/t.txt b/t.txt", "--- a/t.txt", "+++ b/t.txt", "-two", "+TWO", " ", "+++ b/n.txt", "+new", "+"].iter().all(|l| lines.contains(l));
        let short = ["-Subproject commit ", "+Subproject commit "].iter().all(|side| lines.iter().filter(|l| l.starts_with(side)).count() == 1);
        if !whole || !short || lines.contains(&"") || out.contains('\u{1b}') {
            wrong.push(format!("{:?}: {out}", settings.iter().map(|(k, v)| (k, v[pick])).collect::<Vec<_>>()));
        }
    }
    fs::remove_dir_all(&dir).unwrap();
    fs::remove_dir_all(&sub).unwrap();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// I24: a submodule moved to another commit shows in the diff whichever file or key tells git to ignore it.
#[test]
fn i24_a_moved_submodule_shows_whatever_git_is_told_to_ignore() {
    let mut missing = Vec::new();
    for (file, key) in [(".git/config", "ely.unrelated"), (".git/config", "diff.ignoreSubmodules"), (".git/config", "submodule.sub.ignore"), (".gitmodules", "submodule.sub.ignore")] {
        let (dir, sub) = (folder("prop-files-ignored"), folder("prop-files-ignored-sub"));
        git(&sub, &["init", "-q"]);
        git(&sub, &["commit", "-qm", "sub1", "--allow-empty"]);
        git(&dir, &["init", "-q"]);
        git(&dir, &["submodule", "add", "-q", sub.to_str().unwrap(), "sub"]);
        git(&dir, &["config", "-f", file, key, "all"]);
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-qm", "base"]);
        let base = files::base(&dir).unwrap();
        git(&dir.join("sub"), &["commit", "-qm", "sub2", "--allow-empty"]);
        let diff = files::diff(&dir, base.as_deref());
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&sub).unwrap();
        if !diff.unwrap().contains("+Subproject commit ") {
            missing.push(format!("{key} in {file}"));
        }
    }
    assert!(missing.is_empty(), "the diff misses the moved submodule with {missing:#?}");
}

/// I92: a checkpoint runs no filter the repository's own config names, whatever its name and whichever of the repository's config files holds it.
#[test]
fn i92_a_checkpoint_runs_no_filter_of_the_repository() {
    let mut ran = Vec::new();
    for (scope, name) in [("--local", "plain"), ("--local", "a.b"), ("--local", "a=b"), ("--worktree", "plain")] {
        let root = folder("prop-files-filter");
        let (dir, home) = (root.join("repo"), root.join("home"));
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&home).unwrap();
        git(&dir, &["init", "-q"]);
        git(&dir, &["config", "extensions.worktreeConfig", "true"]);
        git(&dir, &["config", scope, &format!("filter.{name}.clean"), "touch .git/ran; cat"]);
        fs::write(dir.join(".gitattributes"), format!("*.l filter={name}\n")).unwrap();
        fs::write(dir.join("a.l"), "a\n").unwrap();
        ely::checkpoint::Spot { dir: &dir, home: &home, session: "s", exclude: None }.take("1").unwrap();
        if dir.join(".git/ran").exists() {
            ran.push(format!("{name} in {scope}"));
        }
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(ran.is_empty(), "the checkpoint ran {ran:?}");
}

/// I22, I24 (every call): a session folder that is a link, or lies below one, is refused by every read, listing, search, diff and `session.git` action, before any other answer and with nothing done in the folder it leads to.
#[test]
fn i22_every_call_refuses_a_session_folder_that_became_a_link() {
    let home = folder("prop-files-moved");
    let real = home.join("real");
    fs::create_dir_all(real.join("in")).unwrap();
    git(&real, &["init", "-q", "-b", "main"]);
    fs::write(real.join("in/a.txt"), "a\n").unwrap();
    git(&real, &["add", "-A"]);
    git(&real, &["commit", "-qm", "base"]);
    let base = files::base(&real).unwrap();
    fs::write(real.join("in/a.txt"), "b\n").unwrap();
    let head = || ely::start::output(Command::new("git").arg("-C").arg(&real).args(["rev-parse", "HEAD"])).unwrap().stdout;
    let before = head();
    link(&real, &home.join("moved"));
    let mut all = Vec::new();
    for at in [home.join("moved"), home.join("moved").join("in")] {
        for base in [None, base.as_deref()] {
            let mut add = |what: String, r: Result<(), FilesError>| all.push((format!("{what} of {} with base {base:?}", at.display()), r));
            add("read".into(), files::read(&at, "a.txt").map(|_| ()));
            add("tree".into(), files::tree(&at, base, None).map(|_| ()));
            add("a folder".into(), files::tree(&at, base, Some("in")).map(|_| ()));
            add("find".into(), files::find(&at, base, "a").map(|_| ()));
            add("diff".into(), files::diff(&at, base).map(|_| ()));
            for action in [
                GitAction::Status,
                GitAction::Commit { message: "m".into(), branch: "main".into() },
                GitAction::Push { branch: "main".into() },
                GitAction::Pr { title: "t".into(), body: "b".into(), branch: "main".into() },
            ] {
                add(format!("{action:?}"), ely::git::run(&at, None, action).map(|_| ()));
            }
        }
    }
    let after = head();
    unlink(&home.join("moved"));
    fs::remove_dir_all(&home).unwrap();
    assert_eq!(all.len(), 2 * 2 * 9);
    for (what, r) in all {
        assert!(matches!(r, Err(FilesError::Outside(_))), "{what}: {r:?}");
    }
    assert_eq!(before, after, "no commit was made through the link");
}

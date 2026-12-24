//! Core's own git starts nothing a repository's config or hooks name.

mod common;

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

use common::workdir;
use ely::checkpoint::Spot;
use ely::files;
use ely::protocol::GitAction;

fn git(dir: &Path, args: &[&str]) -> bool {
    let user = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always"];
    Command::new("git").arg("-C").arg(dir).args(user).args(args).output().unwrap().status.success()
}

fn set(dir: &Path, file: &Path, key: &str, value: &str) {
    assert!(git(dir, &["config", "--file", file.to_str().unwrap(), key, value]), "{key}");
}

/// Writes text of the same length but new content to every file git may filter, so its stat no longer matches and git reads it.
fn edit(top: &Path, n: usize) {
    for d in ["", "in", "sub", "sub/deep"] {
        fs::write(top.join(d).join("a.l"), format!("{n:03}\n")).unwrap();
    }
}

/// `top/in` is the session folder of a repository with a submodule `sub`, which holds a submodule `deep`; every source of commands below is set in it, each leaving a file of its own name in `ran`.
fn planted(root: &Path, ran: &Path) -> std::path::PathBuf {
    let (top, sub, deep) = (root.join("top"), root.join("from-sub"), root.join("from-deep"));
    // Each repository has a filter name of its own, so emptying one empties no other.
    for (d, filter) in [(&deep, "deep"), (&sub, "sub"), (&top, "plain")] {
        fs::create_dir_all(d.join("in")).unwrap();
        assert!(git(d, &["init", "-q"]));
        fs::write(d.join(".gitattributes"), format!("*.l filter={filter}\n*.l diff=drv\n")).unwrap();
        for f in ["a.l", "in/a.l"] {
            fs::write(d.join(f), "000\n").unwrap();
        }
    }
    assert!(git(&deep, &["add", "-A"]) && git(&deep, &["commit", "-qm", "deep"]));
    assert!(git(&sub, &["submodule", "add", "-q", deep.to_str().unwrap(), "deep"]) && git(&sub, &["add", "-A"]) && git(&sub, &["commit", "-qm", "sub"]));
    assert!(git(&top, &["submodule", "add", "-q", sub.to_str().unwrap(), "sub"]) && git(&top, &["submodule", "update", "-q", "--init", "--recursive"]));
    assert!(git(&top, &["add", "-A"]) && git(&top, &["commit", "-qm", "top"]));

    let mark = |name: &str| format!("touch '{}/{name}'", ran.to_string_lossy().replace('\\', "/"));
    let pass = |name: &str| format!("{}; cat", mark(name));
    let config = top.join(".git/config");
    let other = |name: &str| {
        let file = top.join(".git").join(name);
        fs::write(&file, "").unwrap();
        file
    };
    assert!(git(&top, &["config", "extensions.worktreeConfig", "true"]));
    let (included, conditional, worktree) = (other("included"), other("conditional"), other("config.worktree"));
    set(&top, &config, "include.path", "included");
    set(&top, &config, "includeIf.gitdir/i:**/.git.path", "conditional");
    // One attribute names one filter, so each source has files of its own.
    let sources = [("plain", &config), ("a=b", &config), ("dot.ted", &config), ("worktree", &worktree), ("included", &included), ("conditional", &conditional)];
    for (name, file) in sources {
        set(&top, file, &format!("filter.{name}.clean"), &pass(&format!("clean-{name}")));
        set(&top, file, &format!("filter.{name}.smudge"), &pass(&format!("smudge-{name}")));
        fs::write(top.join("in").join(format!("{name}.t")), "000\n").unwrap();
    }
    let lines: String = sources.iter().map(|(name, _)| format!("{name}.t filter={name}\n")).collect();
    fs::write(top.join("in/.gitattributes"), lines).unwrap();
    for (dir, name) in [("sub", "sub"), ("sub/deep", "deep")] {
        assert!(git(&top.join(dir), &["config", &format!("filter.{name}.clean"), &pass(&format!("clean-in-{name}"))]));
    }
    set(&top, &config, "diff.drv.textconv", &format!("{}; cat", mark("textconv")));
    set(&top, &config, "core.fsmonitor", &format!("{}; false", mark("fsmonitor")));
    set(&top, &config, "submodule.recurse", "true");
    let hooks = top.join(".git/hooks");
    fs::create_dir_all(&hooks).unwrap();
    for event in ["post-index-change", "reference-transaction", "post-checkout"] {
        let hook = hooks.join(event);
        common::write_exec(&hook, &format!("#!/bin/sh\n{}\n", mark(&format!("hook-{event}"))));
        for (file, scope) in [(&config, "local"), (&worktree, "worktree")] {
            set(&top, file, &format!("hook.{scope}=x-{event}.command"), &mark(&format!("config-hook-{scope}-{event}")));
            set(&top, file, &format!("hook.{scope}=x-{event}.event"), event);
        }
    }
    top
}

fn names(ran: &Path) -> BTreeSet<String> {
    fs::read_dir(ran).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect()
}

/// I92: with every way a repository can name a command set at once, taking checkpoints, both diffs, the listings, the git state, a rewind and an undo start none of them, while a person's own git starts them; the rewind leaves submodules where they are.
#[test]
fn cores_own_git_starts_no_command_of_the_repository() {
    // The form sessions store: resolved, without the Windows `\\?\` prefix.
    let root = workdir("git-guard");
    let root = std::path::PathBuf::from(root.to_str().unwrap().trim_start_matches(r"\\?\"));
    let (ran, home, whole_home) = (root.join("ran"), root.join("home"), root.join("whole-home"));
    for d in [&ran, &home, &whole_home] {
        fs::create_dir(d).unwrap();
    }
    let top = planted(&root, &ran);
    let dir = top.join("in");
    let clear = || {
        fs::remove_dir_all(&ran).unwrap();
        fs::create_dir(&ran).unwrap();
    };
    clear();
    let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
    let mut started = Vec::new();
    let mut edits = 0;
    let mut check = |what: &str, work: &mut dyn FnMut()| {
        edits += 1;
        edit(&top, edits);
        work();
        started.extend(names(&ran).into_iter().map(|n| format!("{what}: {n}")));
        clear();
    };
    let mut base = None;
    check("base", &mut || base = files::base(&dir).unwrap());
    let base = base.as_deref();
    check("a checkpoint", &mut || drop(spot.take("1").unwrap()));
    check("the next checkpoint", &mut || drop(spot.take("2").unwrap()));
    check("a turn's diff", &mut || drop(spot.diff(1, 2).unwrap()));
    check("the last turn's diff", &mut || drop(spot.diff(2, 2).unwrap()));
    check("the session's diff", &mut || drop(files::diff(&dir, base).unwrap()));
    check("the tree", &mut || drop(files::tree(&dir, base, None).unwrap()));
    check("find", &mut || drop(files::find(&dir, base, "a").unwrap()));
    check("the git state", &mut || drop(ely::git::run(&dir, None, GitAction::Status).unwrap()));
    let whole = Spot { dir: &top, home: &whole_home, session: "t", exclude: None };
    check("a checkpoint with the submodule in it", &mut || drop(whole.take("1").unwrap()));
    assert!(git(&top.join("sub"), &["-c", "filter.sub.clean=", "-c", "filter.deep.clean=", "commit", "-qam", "moved"]));
    let at = || String::from_utf8(Command::new("git").arg("-C").arg(top.join("sub")).args(["rev-parse", "HEAD"]).output().unwrap().stdout).unwrap();
    let (moved, mut wrong) = (at(), None);
    clear();
    check("a rewind", &mut || wrong = spot.rewind("1", false).unwrap());
    check("an undo", &mut || spot.unmark(&spot.undo(false).unwrap().1).unwrap());
    check("a rewind with the submodule in it", &mut || drop(whole.rewind("1", false).unwrap()));
    let stayed = at() == moved;

    edit(&top, 999);
    fs::write(dir.join("a.l"), "998\n").unwrap();
    for args in [&["status"][..], &["add", "-A"], &["diff", "HEAD"], &["update-ref", "refs/x", "HEAD"]] {
        git(&dir, args);
    }
    for name in ["plain", "a=b", "dot.ted", "worktree", "included", "conditional"] {
        fs::write(dir.join(format!("{name}.t")), "997\n").unwrap();
        git(&dir, &["add", &format!("{name}.t")]);
        fs::remove_file(dir.join(format!("{name}.t"))).unwrap();
        git(&dir, &["checkout", "--", &format!("{name}.t")]);
    }
    let theirs = names(&ran);
    fs::remove_dir_all(&root).unwrap();
    assert!(started.is_empty(), "{started:#?}");
    assert!(wrong.is_none(), "{wrong:?}");
    assert!(stayed, "the rewind moved the submodule");
    let mut expected: BTreeSet<String> = ["plain", "a=b", "dot.ted", "worktree", "included", "conditional"].iter().flat_map(|n| [format!("clean-{n}"), format!("smudge-{n}")]).collect();
    expected.extend(["clean-in-sub", "clean-in-deep", "textconv", "fsmonitor", "hook-post-index-change", "hook-reference-transaction", "hook-post-checkout"].map(str::to_owned));
    let missing: Vec<_> = expected.difference(&theirs).collect();
    assert!(missing.is_empty(), "a person's git never started {missing:?}, so the check above proves nothing for them");
}

/// I92: from a linked worktree, whose `config.worktree` and the main worktree's name different hooks, no checkpoint, rewind, undo or removal of checkpoints starts either's, though part of that work runs on the common directory.
#[test]
fn a_linked_worktree_starts_no_hook_of_either_worktree() {
    let root = workdir("git-guard-linked");
    let root = std::path::PathBuf::from(root.to_str().unwrap().trim_start_matches(r"\\?\"));
    let (main, linked, ran, home) = (root.join("main"), root.join("linked"), root.join("ran"), root.join("home"));
    for d in [&main, &ran, &home] {
        fs::create_dir(d).unwrap();
    }
    assert!(git(&main, &["init", "-q"]));
    fs::write(main.join("a.txt"), "0\n").unwrap();
    assert!(git(&main, &["add", "-A"]) && git(&main, &["commit", "-qm", "init"]) && git(&main, &["config", "extensions.worktreeConfig", "true"]));
    assert!(git(&main, &["worktree", "add", "-q", linked.to_str().unwrap()]));
    for (dir, name) in [(&main, "main"), (&linked, "linked")] {
        for event in ["post-index-change", "reference-transaction", "post-checkout"] {
            let touch = format!("touch '{}/{name}-{event}'", ran.to_string_lossy().replace('\\', "/"));
            assert!(git(dir, &["config", "--worktree", &format!("hook.{name}-{event}.command"), &touch]));
            assert!(git(dir, &["config", "--worktree", &format!("hook.{name}-{event}.event"), event]));
        }
    }
    let clear = || {
        fs::remove_dir_all(&ran).unwrap();
        fs::create_dir(&ran).unwrap();
    };
    clear();
    let spot = Spot { dir: &linked, home: &home, session: "s", exclude: None };
    let mut started = Vec::new();
    let mut check = |what: &str, work: &mut dyn FnMut()| {
        work();
        started.extend(names(&ran).into_iter().map(|n| format!("{what}: {n}")));
        clear();
    };
    check("a checkpoint", &mut || drop(spot.take("1").unwrap()));
    fs::write(linked.join("a.txt"), "1\n").unwrap();
    check("a rewind", &mut || assert!(spot.rewind("1", false).unwrap().is_none()));
    let mut undone = None;
    check("an undo", &mut || undone = Some(spot.undo(false).unwrap().1));
    check("the removal of its undo point", &mut || spot.unmark(undone.as_ref().unwrap()).unwrap());
    let common = spot.common_dir().unwrap();
    let mut refs = Vec::new();
    check("the removal of checkpoints", &mut || refs = ely::checkpoint::remove(&common, "s").unwrap());
    check("putting them back", &mut || ely::checkpoint::put_back(&common, &refs).unwrap());
    let removed = refs.len();
    // A person's git starts each worktree's own.
    for dir in [&main, &linked] {
        git(dir, &["update-ref", "refs/x", "HEAD"]);
    }
    let theirs = names(&ran);
    fs::remove_dir_all(&root).unwrap();
    assert!(started.is_empty(), "{started:#?}");
    assert_eq!(removed, 1);
    let hooks = Command::new("git").args(["hook", "list", "reference-transaction"]).output().unwrap();
    if hooks.status.code() != Some(129) {
        assert!(["main-reference-transaction", "linked-reference-transaction"].iter().all(|n| theirs.contains(*n)), "a person's git started only {theirs:?}");
    }
}

/// I24: a submodule moved to another commit is recorded by a checkpoint and shows in its turn's diff though `.gitmodules` tells git to ignore it; what else changed in it and ignored files stay out, and the user's index is not touched.
#[test]
fn a_checkpoint_records_a_moved_submodule_gitmodules_ignores() {
    for (at, session) in [("", "top"), ("in/", "below")] {
        let root = workdir(&format!("git-guard-ignored-{session}"));
        let root = std::path::PathBuf::from(root.to_str().unwrap().trim_start_matches(r"\\?\"));
        let (top, from, home) = (root.join("top"), root.join("from"), root.join("home"));
        for d in [&top, &from, &home] {
            fs::create_dir(d).unwrap();
        }
        assert!(git(&from, &["init", "-q"]) && git(&from, &["commit", "-qm", "1", "--allow-empty"]) && git(&top, &["init", "-q"]));
        for name in ["moved", "still", "gone"] {
            assert!(git(&top, &["submodule", "add", "-q", from.to_str().unwrap(), &format!("{at}{name}")]));
            assert!(git(&top, &["config", "-f", ".gitmodules", &format!("submodule.{at}{name}.ignore"), "all"]));
        }
        fs::write(top.join(".gitignore"), "*.log\nmoved\n").unwrap();
        assert!(git(&top, &["add", "-A"]) && git(&top, &["commit", "-qm", "init"]));
        let dir = top.join(at.trim_end_matches('/'));
        let spot = Spot { dir: &dir, home: &home, session, exclude: None };
        spot.take("1").unwrap();
        assert!(git(&dir.join("moved"), &["commit", "-qm", "2", "--allow-empty"]));
        fs::write(dir.join("moved/new.txt"), "x\n").unwrap();
        fs::write(dir.join("still/new.txt"), "x\n").unwrap();
        fs::write(dir.join("a.log"), "x\n").unwrap();
        fs::remove_dir_all(dir.join("gone")).unwrap();
        let index = fs::read(top.join(".git/index")).unwrap();
        let latest = spot.diff(1, 1).unwrap();
        spot.take("2").unwrap();
        let between = spot.diff(1, 2).unwrap();
        let same = fs::read(top.join(".git/index")).unwrap() == index;
        fs::remove_dir_all(&root).unwrap();
        assert!(same, "the user's index changed");
        for diff in [latest, between] {
            let files: Vec<&str> = diff.lines().filter_map(|l| l.strip_prefix("diff --git a/")).filter_map(|l| l.split(' ').next()).collect();
            assert_eq!(files.iter().filter(|f| **f == "moved").count(), 1, "{session}: {diff}");
            assert!(!files.contains(&"still") && !files.contains(&"a.log"), "{session}: {diff}");
        }
    }
}

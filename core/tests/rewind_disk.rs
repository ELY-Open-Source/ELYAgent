//! I21: what a rewind, another try or an undo does where git by itself would not see what lies on the disk: junctions, config that hides changes, repositories it passes over and sparse checkouts.

mod common;

use std::fs;
use std::path::Path;
use std::process::Command;

use common::{Stuck, lying, plain, whole, workdir};
use ely::checkpoint::Spot;
use ely::files::FilesError;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

/// I21 (B745): on Windows, where git takes a junction for a folder, a rewind, another try or an undo that would write or delete behind one or put a file in the place of one to another repository, is refused, names the junction and moves nothing there, in the session's folder or among the refs; once it is taken away the same goes through, and with nothing to move behind it none is refused.
#[cfg(windows)]
#[test]
fn i21_a_rewind_moves_nothing_behind_a_junction() {
    // The file at or in g the checkpoint has, what the turn does, what the user does after a first rewind, if there is one, what lies behind the junction, whether that is a repository, the call, and the file at or in g after it.
    type Hand = fn(&Path);
    type Behind = &'static [(&'static str, &'static str)];
    type Case = (&'static str, &'static str, Hand, Option<Hand>, Behind, bool, &'static str, &'static [&'static str]);
    let real: Hand = |d| {
        fs::create_dir(d.join("g")).unwrap();
        fs::write(d.join("g/one.txt"), "turn").unwrap();
    };
    let point: Hand = |d| common::link(&d.with_file_name("away"), &d.join("g"));
    let swap: Hand = |d| {
        fs::remove_dir_all(d.join("g")).unwrap();
        common::link(&d.with_file_name("away"), &d.join("g"));
    };
    let file: Hand = |d| fs::write(d.join("g"), "turn").unwrap();
    let over: Hand = |d| {
        fs::remove_file(d.join("g")).unwrap();
        common::link(&d.with_file_name("away"), &d.join("g"));
    };
    let hide: Hand = |d| {
        fs::remove_dir_all(d.join("g")).unwrap();
        common::link(&d.with_file_name("away"), &d.join("g"));
        fs::create_dir_all(d.join(".git/info")).unwrap();
        fs::write(d.join(".git/info/exclude"), "/g\n").unwrap();
    };
    let own: Behind = &[("one.txt", "mine")];
    let cases: [Case; 15] = [
        ("made in the turn", "", point, None, &[("one.txt", "mine"), ("in/two.txt", "mine")], false, "rewind", &[]),
        ("in a folder's place", "g/one.txt", swap, None, own, false, "rewind", &["g/one.txt", "1"]),
        ("in a folder's place, core.ignoreStat on", "g/one.txt", swap, None, own, false, "rewind", &["g/one.txt", "1"]),
        ("in a folder's place, other rules", "g/.gitignore", swap, None, &[(".gitignore", "# theirs, longer")], false, "rewind", &["g/.gitignore", "1"]),
        ("in a folder's place, the same files", "g/one.txt", swap, None, &[("one.txt", "1")], false, "free", &[]),
        ("in a folder's place, empty", "g/one.txt", swap, None, &[], false, "rewind", &["g/one.txt", "1"]),
        ("with files the checkpoint's rules ignore", "", |d| {
            common::link(&d.with_file_name("away"), &d.join("g"));
            fs::write(d.join(".gitignore"), "").unwrap();
        }, None, &[("x.log", "mine")], false, "rewind", &[]),
        ("made after the rewind", "", real, Some(point), own, false, "undo", &["g/one.txt", "turn"]),
        ("made after the rewind, tried again", "", real, Some(point), own, false, "retry", &[]),
        ("ignored now, the undo deletes there", "g/one.txt", |d| fs::remove_dir_all(d.join("g")).unwrap(), Some(hide), &[("one.txt", "1")], false, "undo unchecked", &[]),
        ("nothing to move there", "", point, None, &[("x.log", "mine")], false, "free", &[]),
        ("to a repository, in a file's place", "g", over, None, own, true, "rewind", &["g", "1"]),
        ("to a repository, where the undo puts a file", "", file, Some(point), own, true, "undo unchecked", &["g", "turn"]),
        ("to a repository, where another try puts a file", "g", file, Some(over), own, true, "retry", &["g", "1"]),
        ("to a repository, made in the turn", "", point, None, own, true, "free", &[]),
    ];
    let check = |(what, had, turn, hand, behind, repository, call, ends): Case| {
        let root = plain(&workdir("rewind-junction"));
        let (dir, home, away) = (root.join("top"), root.join("home"), root.join("away"));
        for d in [&dir, &home, &away.join("in")] {
            fs::create_dir_all(d).unwrap();
        }
        behind.iter().for_each(|(name, text)| fs::write(away.join(name), text).unwrap());
        if repository {
            git(&away, &["init", "-q", "--template="]);
            git(&away, &["add", "-A"]);
            git(&away, &["commit", "-q", "-m", "theirs"]);
            fs::write(away.join("one.txt"), "not committed").unwrap();
        }
        git(&dir, &["init", "-q"]);
        git(&dir, &["config", "core.ignoreStat", if what.contains("ignoreStat") { "true" } else { "false" }]);
        fs::write(dir.join(".gitignore"), "*.log\n").unwrap();
        fs::write(dir.join("a.txt"), "1").unwrap();
        if !had.is_empty() {
            fs::create_dir_all(dir.join(had).parent().unwrap()).unwrap();
            fs::write(dir.join(had), "1").unwrap();
        }
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        spot.take("1").unwrap();
        fs::write(dir.join("a.txt"), "2").unwrap();
        turn(&dir);
        if let Some(hand) = hand {
            assert!(spot.rewind("1", false).unwrap().is_none(), "{what}");
            fs::write(dir.join("a.txt"), "2").unwrap();
            hand(&dir);
            if call.starts_with("undo") {
                fs::write(dir.join("a.txt"), "1").unwrap();
            }
        }
        assert!(lying(&dir)["g"].starts_with("link to "), "{what}: a junction is no link here");
        let run = || match call {
            "undo" => spot.undo(true).map(|(partly, _)| partly),
            "undo unchecked" => spot.undo(false).map(|(partly, _)| partly),
            _ => spot.rewind("1", call == "retry"),
        };
        let refs = || git(&dir, &["for-each-ref", "refs/ely"]);
        let theirs = || (away.exists().then(|| whole(&away)), (repository && away.join(".git").exists()).then(|| whole(&away.join(".git"))));
        let (left, outside, points) = (whole(&dir), theirs(), refs());
        assert_eq!((lying(&away).len(), outside.1.is_some()), (behind.len(), repository), "{what}");
        let done = run();
        assert_eq!(theirs(), outside, "{what}: behind the junction, {done:?}");
        if call != "free" {
            assert!(matches!(&done, Err(FilesError::WouldDelete(names)) if names == &["g"]), "{what}: {done:?}");
            assert_eq!((whole(&dir), refs()), (left, points), "{what}");
            fs::remove_dir(dir.join("g")).unwrap();
            let again = run();
            assert!(matches!(again, Ok(None)), "{what}, once it is gone: {again:?}");
            assert_eq!(theirs(), outside, "{what}, once it is gone");
        } else {
            assert!(matches!(done, Ok(None)), "{what}: {done:?}");
            // Git takes the junction to a repository away itself.
            assert_eq!(dir.join("g").is_symlink(), !repository, "{what}");
            if !repository {
                fs::remove_dir(dir.join("g")).unwrap();
            }
        }
        let now = lying(&dir);
        assert_eq!(now["a.txt"], if call.starts_with("undo") { "2" } else { "1" }, "{what}");
        let at_g: Vec<&str> = now.iter().filter(|(p, _)| p.starts_with('g')).flat_map(|(p, text)| [p.as_str(), text]).collect();
        assert_eq!(at_g, ends, "{what}");
        fs::remove_dir_all(&root).unwrap();
    };
    // Starting git is slow on Windows, so the cases go side by side.
    std::thread::scope(|s| cases.into_iter().for_each(|case| drop(s.spawn(move || check(case)))));
}

/// I21 (B746): with core.ignoreStat on, also where an older Core left a private index made under it, a checkpoint has what a turn changed, so an undo brings it back.
#[test]
fn i21_a_checkpoint_has_every_edit_with_ignorestat_on() {
    for old in [false, true] {
        let root = plain(&workdir("rewind-ignorestat"));
        let (dir, home) = (root.join("top"), root.join("home"));
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&home).unwrap();
        git(&dir, &["init", "-q"]);
        git(&dir, &["config", "core.ignoreStat", "true"]);
        fs::write(dir.join("a.txt"), "1").unwrap();
        fs::write(dir.join("same.txt"), "same").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let index = home.join("checkpoint.index");
        if old {
            for args in [["read-tree", "-m", "HEAD"], ["add", "-A", "."]] {
                let out = ely::start::output(Command::new("git").arg("-C").arg(&dir).env("GIT_INDEX_FILE", &index).args(args)).unwrap();
                assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            }
        }
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        spot.take("1").unwrap();
        // Written again with what it has.
        fs::write(dir.join("same.txt"), "same").unwrap();
        fs::write(dir.join("a.txt"), "the turn's").unwrap();
        spot.take("2").unwrap();
        // An index an older Core made marks a.txt never to be looked at, and git keeps the mark.
        assert_eq!(git(&dir, &["show", "refs/ely/s/2:a.txt"]), "the turn's", "old index {old}: the checkpoint");
        assert!(spot.rewind("1", false).unwrap().is_none(), "old index {old}");
        let rewound = lying(&dir)["a.txt"].clone();
        let undone = spot.undo(true).map(|(partly, _)| partly);
        assert!(matches!(undone, Ok(None)), "old index {old}: {undone:?}");
        assert_eq!((rewound.as_str(), lying(&dir)["a.txt"].as_str()), ("1", "the turn's"), "old index {old}");
        assert!(!old || !index.exists(), "the old index is left");
        fs::remove_dir_all(&root).unwrap();
    }
}

/// I21 (B747): when a repository, or on Windows a junction to one, takes the place of a file at the path of a submodule `.gitmodules` ignores, which `add` passes over, a rewind, another try or an undo that would put the file back is refused, names it and leaves the repository whole; once that is moved away the same goes through.
#[test]
fn i21_a_repository_add_passes_over_is_not_lost() {
    for call in ["rewind", "retry", "undo"] {
        for joined in [false, true] {
            if joined && !cfg!(windows) {
                continue;
            }
            let case = format!("{call}, by a junction {joined}");
            let root = plain(&workdir("rewind-passed-over"));
            let (dir, home, away) = (root.join("top"), root.join("home"), root.join("away"));
            fs::create_dir(&dir).unwrap();
            fs::create_dir(&home).unwrap();
            git(&dir, &["init", "-q"]);
            fs::write(dir.join(".gitmodules"), "[submodule \"g\"]\n\tpath = g\n\turl = ./g\n\tignore = all\n").unwrap();
            fs::write(dir.join(".gitignore"), "/g/\n").unwrap();
            fs::write(dir.join("a.txt"), "1").unwrap();
            fs::write(dir.join("g"), "1").unwrap();
            git(&dir, &["add", "-A"]);
            git(&dir, &["commit", "-q", "-m", "init"]);
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            spot.take("1").unwrap();
            fs::write(dir.join("a.txt"), "2").unwrap();
            if call != "rewind" {
                fs::write(dir.join("g"), "2").unwrap();
                assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
                fs::write(dir.join("a.txt"), if call == "retry" { "2" } else { "1" }).unwrap();
            }
            fs::remove_file(dir.join("g")).unwrap();
            let there = if joined { away.clone() } else { dir.join("g") };
            fs::create_dir(&there).unwrap();
            git(&there, &["init", "-q", "--template="]);
            fs::write(there.join("own.txt"), "own").unwrap();
            git(&there, &["add", "-A"]);
            git(&there, &["commit", "-q", "-m", "theirs"]);
            fs::write(there.join("own.txt"), "not committed").unwrap();
            if joined {
                common::link(&away, &dir.join("g"));
            }
            let run = || match call {
                "undo" => spot.undo(false).map(|(partly, _)| partly),
                _ => spot.rewind("1", call == "retry"),
            };
            let look = || (whole(&dir), there.join(".git").exists().then(|| (whole(&there), whole(&there.join(".git")))), git(&dir, &["for-each-ref", "refs/ely"]));
            let before = look();
            let done = run();
            assert_eq!(look(), before, "{case}: {done:?}");
            assert!(matches!(&done, Err(FilesError::WouldDelete(names)) if names == &["g"]), "{case}: {done:?}");
            if joined {
                fs::remove_dir(dir.join("g")).unwrap();
            } else {
                fs::rename(dir.join("g"), &away).unwrap();
            }
            let again = run();
            assert!(matches!(again, Ok(None)), "{case}, once it is gone: {again:?}");
            let (now, want) = (lying(&dir), if call == "undo" { "2" } else { "1" });
            assert_eq!((now["a.txt"].as_str(), now["g"].as_str(), lying(&away)["own.txt"].as_str()), (want, want, "not committed"), "{case}, once it is gone");
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

/// I21 (B748): in a sparse checkout a checkpoint has the files on the disk and those alone, so an undo brings back a turn's edit and new file outside it, and files not checked out are neither written nor told of; the user's index and settings stay. A rewind to a checkpoint of an older Core, which has those files, can be undone untouched.
#[test]
fn i21_a_checkpoint_has_what_a_sparse_checkout_has_on_the_disk() {
    for set in [&["--cone", "--no-sparse-index", "in"][..], &["--no-cone", "in/"], &["--cone", "--sparse-index", "in"]] {
        for old in [false, true] {
            let case = format!("{set:?}, a checkpoint of an older Core {old}");
            let root = plain(&workdir("rewind-sparse"));
            let (dir, home) = (root.join("top"), root.join("home"));
            for d in [&dir.join("in"), &dir.join("out"), &home] {
                fs::create_dir_all(d).unwrap();
            }
            git(&dir, &["init", "-q"]);
            for name in ["in/a", "out/b", "out/c"] {
                fs::write(dir.join(name), "1").unwrap();
            }
            git(&dir, &["add", "-A"]);
            git(&dir, &["commit", "-q", "-m", "init"]);
            git(&dir, &[&["sparse-checkout", "set"], set].concat());
            assert_eq!(lying(&dir).into_keys().collect::<Vec<_>>(), ["in/a"], "{case}");
            fs::create_dir_all(dir.join("out")).unwrap();
            fs::write(dir.join("out/b"), "user").unwrap();
            let own = || [".git/index", ".git/info/sparse-checkout", ".git/config", ".git/config.worktree"].map(|f| fs::read(dir.join(f)).ok());
            let (first, settings) = (lying(&dir), own());
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            if old {
                git(&dir, &["update-ref", "refs/ely/s/1", "HEAD"]);
            } else {
                spot.take("1").unwrap();
            }
            fs::write(dir.join("in/a"), "turn").unwrap();
            fs::write(dir.join("out/b"), "turn").unwrap();
            fs::write(dir.join("out/new"), "turn").unwrap();
            let turned = lying(&dir);
            let diff = spot.diff(1, 1).unwrap();
            assert_eq!((diff.contains("out/b"), diff.contains("out/new"), diff.contains("out/c")), (true, true, old), "{case}: {diff}");
            assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
            if old {
                assert_eq!(lying(&dir).into_iter().collect::<Vec<_>>(), ["in/a", "out/b", "out/c"].map(|f| (f.to_owned(), "1".to_owned())), "{case}");
            } else {
                assert_eq!(lying(&dir), first, "{case}");
            }
            let undone = spot.undo(true).map(|(partly, _)| partly);
            assert!(matches!(undone, Ok(None)), "{case}: {undone:?}");
            assert_eq!(lying(&dir), turned, "{case}");
            assert!(own() == settings, "{case}: the user's index or settings");
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

/// Whether `Stuck` holds a folder here: root writes into any on Unix.
fn locks() -> bool {
    let dir = workdir("rewind-locks");
    let stuck = Stuck::new(vec![dir.clone()]);
    let held = cfg!(windows) || fs::write(dir.join("probe"), "").is_err();
    drop(stuck);
    fs::remove_dir_all(&dir).unwrap();
    held
}

/// I21 (B749): when a file gets as many other bytes in place and its old times back, which its size and times do not tell, a rewind, or another try or an undo of one that failed part way, either keeps them in a commit with a ref or is refused, names the file and moves nothing.
#[test]
fn i21_a_file_changed_behind_its_times_is_not_lost() {
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    let write = |at: &Path, text: &str, time: std::time::SystemTime| {
        fs::write(at, text).unwrap();
        fs::File::options().write(true).open(at).unwrap().set_modified(time).unwrap();
    };
    let mut wrong = Vec::new();
    let locks = locks();
    for call in ["rewind", "retry", "undo"] {
        if call != "rewind" && !locks {
            continue;
        }
        let root = plain(&workdir("rewind-times"));
        let (dir, home) = (root.join("top"), root.join("home"));
        fs::create_dir_all(dir.join("k")).unwrap();
        fs::create_dir(&home).unwrap();
        git(&dir, &["init", "-q"]);
        // Unix also tells by the time of the last change to the file's entry, unless git is told not to look.
        git(&dir, &["config", "core.trustctime", "false"]);
        let file = dir.join("a.txt");
        write(&file, "one", old);
        fs::write(dir.join("k/f"), "1").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        // Git reads a file again that is no older than its index, so the index is made later than all of them.
        let later = || {
            let at = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
            let index = fs::read_dir(&home).unwrap().map(|e| e.unwrap().path()).find(|p| p.extension().is_some_and(|e| e == "index")).unwrap();
            fs::File::options().write(true).open(index).unwrap().set_modified(at).unwrap();
        };
        spot.take("1").unwrap();
        // The file as the last restore wrote it, times and all, but for its bytes.
        let behind = || {
            later();
            let times = fs::metadata(&file).unwrap().modified().unwrap();
            write(&file, "own", times);
            // Git without nanoseconds also reads a file again that is as old as the index to the second.
            std::thread::sleep(std::time::Duration::from_millis(1100));
        };
        write(&file, "two", old + std::time::Duration::from_secs(60));
        fs::write(dir.join("k/f"), "2").unwrap();
        if call == "rewind" {
            spot.take("2").unwrap();
        } else {
            let stuck = Stuck::new(vec![dir.join("k")]);
            let partly = spot.rewind("1", false).unwrap();
            assert!(partly.is_some() && fs::read_to_string(&file).unwrap() == "one", "{call}: {partly:?}");
            if call == "undo" {
                let partly = spot.undo(false).unwrap().0;
                assert!(partly.is_some() || fs::read_to_string(dir.join("k/f")).unwrap() == "2", "{call}: {partly:?}");
                assert_eq!(fs::read_to_string(&file).unwrap(), "two", "{call}");
            }
            drop(stuck);
        }
        behind();
        let before = whole(&dir);
        let done = match call {
            "undo" => spot.undo(false).map(|(partly, _)| partly),
            _ => spot.rewind("1", call == "retry"),
        };
        let kept = git(&dir, &["for-each-ref", "--format=%(objectname)", "refs/ely"]).lines().any(|c| git(&dir, &["show", &format!("{c}:a.txt")]) == "own");
        let refused = matches!(&done, Err(FilesError::WouldDelete(names)) if names == &["a.txt"]) && whole(&dir) == before;
        if !(refused || matches!(done, Ok(None)) && kept) {
            wrong.push(format!("{call}: {done:?}, a.txt is {:?}, kept {kept}", fs::read_to_string(&file)));
        }
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// I21 (B740): when, before another try, a file the rewound turn made is there again and rules now or in the checkpoint ignore it, the try leaves it, takes it only while a commit with a ref has it, or is refused and moves nothing.
#[test]
fn i21_another_try_loses_no_file_rules_ignore() {
    let mut met = [0; 3];
    // Whether the checkpoint's own rules ignore the file, whether rules of the user's do now, and what it has.
    for (then, now, text) in [(false, true, "own"), (false, true, "turn"), (true, false, "own"), (true, true, "own"), (true, true, "turn"), (false, false, "own"), (false, false, "turn")] {
        let case = format!("ignored by the checkpoint {then}, now {now}, {text}");
        let root = plain(&workdir("rewind-retry-rules"));
        let (dir, home) = (root.join("top"), root.join("home"));
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&home).unwrap();
        git(&dir, &["init", "-q"]);
        fs::write(dir.join(".gitignore"), if then { "*.log\n" } else { "" }).unwrap();
        fs::write(dir.join("a.txt"), "1").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        spot.take("1").unwrap();
        fs::write(dir.join(".gitignore"), "").unwrap();
        fs::write(dir.join("a.txt"), "2").unwrap();
        fs::write(dir.join("n.log"), "turn").unwrap();
        assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
        // As a rewind that ended part way leaves it.
        fs::write(dir.join(".gitignore"), "").unwrap();
        fs::write(dir.join("a.txt"), "2").unwrap();
        fs::write(dir.join("n.log"), text).unwrap();
        fs::create_dir_all(dir.join(".git/info")).unwrap();
        fs::write(dir.join(".git/info/exclude"), if now { "*.log\n" } else { "" }).unwrap();
        let before = whole(&dir);
        let done = spot.rewind("1", true);
        let there = fs::read_to_string(dir.join("n.log")).is_ok_and(|t| t == text);
        match done {
            Ok(None) if there => met[0] += 1,
            Ok(None) => {
                assert_eq!(git(&dir, &["show", "refs/ely/s/undo:n.log"]), text, "{case}");
                met[1] += 1;
            }
            done => {
                assert!(matches!(&done, Err(FilesError::WouldDelete(names)) if names == &["n.log"]) && whole(&dir) == before, "{case}: {done:?}");
                met[2] += 1;
            }
        }
        fs::remove_dir_all(&root).unwrap();
    }
    println!("left, taken yet held, refused: {met:?}");
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
}

/// I21 (B758): a file recorded with CRs before attributes made it text is no change while it has the recorded bytes, so an untouched undo, and another try or an undo of a rewind that failed part way, goes through; other text, or LF in the CRs' place, still refuses it, names the file and moves nothing.
#[test]
fn i21_a_file_recorded_with_crs_is_no_change() {
    let locks = locks();
    for attributes in ["* text=auto\n", "* text=auto eol=lf\n"] {
        for (call, touched) in [("undo", false), ("undo", true), ("retry", true), ("undo part way", true)] {
            if matches!(call, "retry" | "undo part way") && !locks {
                continue;
            }
            let case = format!("{attributes:?}, {call}, touched {touched}");
            let root = plain(&workdir("rewind-crs"));
            let (dir, home) = (root.join("top"), root.join("home"));
            fs::create_dir_all(dir.join("k")).unwrap();
            fs::create_dir(&home).unwrap();
            git(&dir, &["init", "-q"]);
            git(&dir, &["config", "core.autocrlf", "false"]);
            fs::write(dir.join("x"), "one\r\n").unwrap();
            fs::write(dir.join("k/f"), "1").unwrap();
            git(&dir, &["add", "-A"]);
            git(&dir, &["commit", "-q", "-m", "init"]);
            fs::write(dir.join(".gitattributes"), attributes).unwrap();
            git(&dir, &["add", ".gitattributes"]);
            git(&dir, &["commit", "-q", "-m", "attributes"]);
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            spot.take("1").unwrap();
            assert_eq!(git(&dir, &["cat-file", "blob", "refs/ely/s/1:x"]), "one\r\n", "{case}: recorded without its CR");
            fs::write(dir.join("x"), "changed\r\n").unwrap();
            fs::write(dir.join("k/f"), "2").unwrap();
            if call == "undo" {
                assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
            } else {
                let stuck = Stuck::new(vec![dir.join("k")]);
                let partly = spot.rewind("1", false).unwrap();
                drop(stuck);
                assert!(partly.is_some(), "{case}: not part way");
            }
            let rewound = fs::read_to_string(dir.join("x")).unwrap();
            assert_eq!(rewound, "one\r\n", "{case}");
            let run = || match call {
                "retry" => spot.rewind("1", true),
                _ => spot.undo(call == "undo").map(|(partly, _)| partly),
            };
            if touched {
                for own in ["other\r\n", "one\n"] {
                    fs::write(dir.join("x"), own).unwrap();
                    let before = whole(&dir);
                    let done = run();
                    assert!(matches!(&done, Err(FilesError::Changed(names) | FilesError::WouldDelete(names)) if names == &["x"]), "{case}, {own:?}: {done:?}");
                    assert_eq!(whole(&dir), before, "{case}, {own:?}");
                }
                fs::write(dir.join("x"), &rewound).unwrap();
            }
            let done = run();
            assert!(matches!(done, Ok(None)), "{case}: {done:?}");
            let want = if call == "retry" { ("one\r\n", "1") } else { ("changed\r\n", "2") };
            let now = lying(&dir);
            assert_eq!((now["x"].as_str(), now["k/f"].as_str()), want, "{case}");
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

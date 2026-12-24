//! I21: which files checkpoints, rewinds and undos of a session folder touch, against a model of its files and ignore rules.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use common::workdir;
use ely::checkpoint::Spot;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngAlgorithm, TestRng, TestRunner};

type Files = BTreeMap<String, String>;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").current_dir(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.quotePath=false"]).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

/// A path in the form sessions store: resolved, without the Windows `\\?\` prefix.
fn plain(path: &Path) -> PathBuf {
    PathBuf::from(fs::canonicalize(path).unwrap().to_str().unwrap().trim_start_matches(r"\\?\"))
}

/// The files under `dir` outside `.git`, by their path with `/`.
fn files(dir: &Path) -> Files {
    let (mut out, mut stack) = (Files::new(), vec![dir.to_owned()]);
    while let Some(d) = stack.pop() {
        for path in fs::read_dir(&d).unwrap().map(|e| e.unwrap().path()) {
            if path.file_name().is_some_and(|n| n == ".git") {
                continue;
            }
            match path.is_dir() {
                true => stack.push(path),
                false => drop(out.insert(path.strip_prefix(dir).unwrap().to_str().unwrap().replace('\\', "/"), fs::read_to_string(&path).unwrap())),
            }
        }
    }
    out
}

const PATHS: [&str; 4] = ["a.txt", "b/x.txt", "build/out.bin", "new/é.txt"];
const RULES: [Option<&str>; 4] = [None, Some("build/\n"), Some("data/\n"), Some("data/\nbuild/\n")];
const CORE: &str = "data/core.json";

#[derive(Debug, Clone, Copy, PartialEq)]
enum Step {
    Write(usize),
    Remove(usize),
    /// The .gitignore becomes this one.
    Rules(usize),
    /// Core writes its own data.
    Data,
    /// The next turn starts.
    Take,
    /// To the given turn, counted round the turns there are.
    Rewind(usize),
    Undo,
}

/// The session folder within its repository, and whether Core's data lies in it, held by the last commit or not.
#[derive(Debug, Clone, Copy)]
struct Place {
    folder: &'static str,
    empty: bool,
    data: Option<bool>,
    rules: usize,
}

#[derive(Default)]
struct Met {
    /// An ignored file outlived a rewind.
    kept: AtomicUsize,
    /// A rewind took a file away that its turn had made.
    taken: AtomicUsize,
    /// An undo took a file away that the rewind had brought back.
    gone: AtomicUsize,
    /// A file made after the rewind outlived its undo.
    later: AtomicUsize,
    /// A rewind or undo with no file on either side.
    nothing: AtomicUsize,
    /// A checkpoint beside Core's data while it is ignored, and while it is not.
    hidden: AtomicUsize,
    plain: AtomicUsize,
}

fn saw(count: &AtomicUsize, met: bool) {
    count.fetch_add(usize::from(met), Ordering::Relaxed);
}

fn ignored(path: &str, files: &Files) -> bool {
    files.get(".gitignore").is_some_and(|rules| rules.lines().any(|dir| path.starts_with(dir)))
}

/// `now` after a restore to `target` that may delete what `held` has beside it.
fn restored(now: &Files, target: &Files, held: &Files, keep: impl Fn(&str) -> bool) -> Files {
    let mut after: Files = now.iter().filter(|(p, _)| target.contains_key(*p) || !held.contains_key(*p) || keep(p)).map(|(p, t)| (p.clone(), t.clone())).collect();
    after.extend(target.clone());
    after
}

fn follow(place: Place, steps: &[Step], met: &Met) -> Result<(), String> {
    static N: AtomicUsize = AtomicUsize::new(0);
    let root = plain(&workdir(&format!("props-spot-{}", N.fetch_add(1, Ordering::Relaxed))));
    let (top, home) = (root.join("top"), root.join("home"));
    let dir = if place.folder.is_empty() { top.clone() } else { top.join(place.folder) };
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir(&home).unwrap();
    let write = |path: &str, text: &str| {
        let file = dir.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    };
    git(&top, &["init", "-q"]);
    // Beside the session folder, and never touched when that is not the whole repository.
    if !place.folder.is_empty() {
        fs::write(top.join("a.txt"), "top").unwrap();
        fs::write(top.join("beside.txt"), "top").unwrap();
    }
    if !place.empty {
        write("a.txt", "0");
        write("b/x.txt", "0");
    }
    if let Some(rules) = RULES[place.rules] {
        write(".gitignore", rules);
    }
    if place.data.is_some() {
        write(CORE, "0");
    }
    git(&top, &["add", "-A"]);
    match place.data {
        Some(true) => drop(git(&dir, &["add", "-f", CORE])),
        Some(false) => drop(git(&dir, &["rm", "-r", "-q", "--cached", "--ignore-unmatch", "data"])),
        None => {}
    }
    git(&top, &["commit", "-q", "--allow-empty", "-m", "init"]);
    let own = |p: &str| p.starts_with("data/");
    let head: BTreeSet<String> = git(&dir, &["ls-files"]).lines().map(str::to_owned).collect();
    let spot = Spot { dir: &dir, home: &home, session: "s", exclude: place.data.map(|_| "data".to_owned()) };
    let outside = |all: Files| -> Files { all.into_iter().filter(|(p, _)| !place.folder.is_empty() && !p.starts_with(&format!("{}/", place.folder))).collect() };
    let beside = outside(files(&top));
    let mut turns: Vec<Files> = Vec::new();
    // The files a rewind began from, its turn's, and what it left.
    let mut offer: Option<(Files, Files, Files)> = None;
    for (n, step) in steps.iter().enumerate() {
        let now = files(&dir);
        let at = |what: &str| format!("{place:?}, step {n} of {steps:?}: {what}");
        let mut want = now.clone();
        match *step {
            Step::Write(p) => {
                write(PATHS[p], &format!("{n}"));
                want.insert(PATHS[p].into(), format!("{n}"));
            }
            Step::Remove(p) => {
                if want.remove(PATHS[p]).is_some() {
                    fs::remove_file(dir.join(PATHS[p])).unwrap();
                }
            }
            Step::Rules(r) => {
                want.remove(".gitignore");
                match RULES[r] {
                    Some(rules) => {
                        write(".gitignore", rules);
                        want.insert(".gitignore".into(), rules.into());
                    }
                    None if now.contains_key(".gitignore") => fs::remove_file(dir.join(".gitignore")).unwrap(),
                    None => {}
                }
            }
            Step::Data => {
                if place.data.is_some() {
                    write(CORE, &format!("{n}"));
                    want.insert(CORE.into(), format!("{n}"));
                }
            }
            Step::Take => {
                let commit = spot.take(&(turns.len() + 1).to_string()).map_err(|e| at(&format!("the checkpoint: {e}")))?;
                let held: Files = now.iter().filter(|(p, _)| !own(p) && (!ignored(p, &now) || head.contains(*p))).map(|(p, t)| (p.clone(), t.clone())).collect();
                let listed = git(&dir, &["ls-tree", "-r", "--name-only", &commit, "--", "."]);
                if !listed.lines().eq(held.keys()) {
                    return Err(at(&format!("the checkpoint holds {listed:?}, not {:?}", held.keys())));
                }
                saw(&met.hidden, place.data.is_some() && ignored(CORE, &now) && !listed.contains("data/"));
                saw(&met.plain, place.data.is_some() && !ignored(CORE, &now) && !listed.contains("data/"));
                turns.push(held);
                offer = None;
                if turns.len() > 1 {
                    let diff = spot.diff(turns.len() as u64 - 1, turns.len() as u64).map_err(|e| at(&format!("the diff: {e}")))?;
                    if diff.contains("data/core") {
                        return Err(at(&format!("the turn's diff shows Core's data: {diff}")));
                    }
                }
            }
            Step::Rewind(k) if !turns.is_empty() => {
                let k = k % turns.len();
                let target = turns[k].clone();
                let partly = spot.rewind(&(k + 1).to_string(), false).map_err(|e| at(&format!("the rewind: {e}")))?;
                let held: Files = now.iter().filter(|(p, _)| !own(p) && (!ignored(p, &now) || target.contains_key(*p))).map(|(p, t)| (p.clone(), t.clone())).collect();
                want = restored(&now, &target, &held, |p| ignored(p, &target));
                let after = files(&dir);
                if partly.is_some() || after != want {
                    return Err(at(&format!("the rewind left {after:?}, not {want:?}, {partly:?}")));
                }
                saw(&met.kept, after.keys().any(|p| !own(p) && !target.contains_key(p)));
                saw(&met.taken, now.keys().any(|p| !after.contains_key(p)));
                saw(&met.nothing, now.is_empty() && after.is_empty());
                offer = Some((now, target, after));
            }
            Step::Undo if offer.is_some() => {
                let (was, target, left) = offer.take().unwrap();
                let held: Files = was.iter().filter(|(p, _)| !own(p) && (!ignored(p, &was) || target.contains_key(*p))).map(|(p, t)| (p.clone(), t.clone())).collect();
                want = restored(&now, &held, &target, |_| false);
                let (partly, undone) = spot.undo(false).map_err(|e| at(&format!("the undo: {e}")))?;
                let after = files(&dir);
                if partly.is_some() || after != want {
                    return Err(at(&format!("the undo left {after:?}, not {want:?}, {partly:?}")));
                }
                if now == left && after != was {
                    return Err(at(&format!("the undo did not bring back {was:?} but {after:?}")));
                }
                spot.unmark(&undone).map_err(|e| at(&format!("the undo point's removal: {e}")))?;
                saw(&met.gone, left.keys().any(|p| !was.contains_key(p) && !after.contains_key(p)));
                saw(&met.later, after.keys().any(|p| !was.contains_key(p) && !left.contains_key(p)));
                saw(&met.nothing, was.is_empty() && left.is_empty());
            }
            Step::Rewind(_) | Step::Undo => {}
        }
        let after = files(&dir);
        if after != want {
            return Err(at(&format!("the files are {after:?}, not {want:?}")));
        }
        if outside(files(&top)) != beside {
            return Err(at("a file outside the session folder changed"));
        }
    }
    fs::remove_dir_all(&root).unwrap();
    Ok(())
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        4 => (0..PATHS.len()).prop_map(Step::Write),
        2 => (0..PATHS.len()).prop_map(Step::Remove),
        2 => (0..RULES.len()).prop_map(Step::Rules),
        1 => Just(Step::Data),
        3 => Just(Step::Take),
        4 => (0usize..60).prop_map(Step::Rewind),
        3 => Just(Step::Undo),
    ]
}

fn place() -> impl Strategy<Value = Place> {
    (prop::sample::select(vec!["", "sub", "s p/深"]), any::<bool>(), prop::option::of(any::<bool>()), 0..RULES.len()).prop_map(|(folder, empty, data, rules)| Place { folder, empty, data, rules })
}

/// I21 (B422, B426, B437, B438, B653): a checkpoint leaves out Core's data and the ignored files the last commit has not, and no turn's diff shows that data; a rewind gives back its turn's files, takes away what came since and leaves files either side ignores; an undo right after it brings the files back as they were, one after later edits keeps later files, and both work in a folder that was empty.
#[test]
fn i21_checkpoints_move_only_the_files_of_their_turn() {
    use Step::{Remove, Rewind, Rules, Take, Undo, Write};
    let met = Met::default();
    let own = |folder, empty, data, rules| Place { folder, empty, data, rules };
    for (place, steps) in [
        (own("", false, None, 0), vec![Take, Rules(1), Write(2), Remove(0), Rewind(0), Undo]),
        (own("sub", false, None, 1), vec![Write(2), Take, Rules(0), Write(3), Rewind(0), Undo]),
        (own("sub", true, None, 0), vec![Take, Rewind(0), Write(3), Undo]),
        (own("", false, Some(true), 0), vec![Take, Rules(2), Take, Rules(0), Take, Write(0), Rewind(1), Undo]),
        (own("", false, Some(false), 3), vec![Take, Write(0), Take, Rewind(0), Undo]),
    ] {
        follow(place, &steps, &met).unwrap_or_else(|e| panic!("{e}"));
    }
    std::thread::scope(|s| {
        for seed in 0..6u8 {
            let met = &met;
            s.spawn(move || {
                let config = Config { cases: 8, failure_persistence: None, max_shrink_iters: 60, ..Config::default() };
                let mut runner = TestRunner::new_with_rng(config, TestRng::from_seed(RngAlgorithm::ChaCha, &[seed; 32]));
                runner.run(&(place(), prop::collection::vec(step(), 5..12)), |(place, steps)| follow(place, &steps, met).map_err(TestCaseError::fail)).unwrap_or_else(|e| panic!("{e}"));
            });
        }
    });
    let met = [&met.kept, &met.taken, &met.gone, &met.later, &met.nothing, &met.hidden, &met.plain].map(|n| n.load(Ordering::Relaxed));
    println!("ignored files kept {}, files taken away {}, gone after an undo {}, later files kept {}, nothing to restore {}, checkpoints beside ignored data {}, beside plain data {}", met[0], met[1], met[2], met[3], met[4], met[5], met[6]);
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
}

/// I21 (B646): after an undo, its undo point is removed only while the ref names the commit undone from and the folder resolves to itself; the same ref in another repository stays.
#[test]
fn i21_the_undo_point_removed_is_the_one_undone() {
    const SINCE: [&str; 6] = ["nothing", "ref moved", "ref gone", "a repository made inside", "folder now a link to a copy", "folder now a link to itself, moved"];
    let mut cases = 0;
    for folder in ["", "sub"] {
        for since in SINCE {
            if (folder.is_empty() && since == "a repository made inside") || (cfg!(windows) && since.contains("link")) {
                continue;
            }
            cases += 1;
            let root = plain(&workdir("props-unmark"));
            let (top, home) = (root.join("top"), root.join("home"));
            let dir = if folder.is_empty() { top.clone() } else { top.join(folder) };
            fs::create_dir_all(&dir).unwrap();
            fs::create_dir(&home).unwrap();
            git(&top, &["init", "-q"]);
            fs::write(dir.join("a.txt"), "1").unwrap();
            git(&top, &["add", "-A"]);
            git(&top, &["commit", "-q", "-m", "init"]);
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            spot.take("1").unwrap();
            fs::write(dir.join("a.txt"), "2").unwrap();
            assert!(spot.rewind("1", false).unwrap().is_none());
            let point = |at: &Path| git(at, &["for-each-ref", "--format=%(objectname)", "refs/ely/s/undo"]);
            let used = point(&top);
            let undone = spot.undo(false).unwrap().1;
            // Only the links, which Unix alone makes, move the repository.
            #[cfg_attr(windows, allow(unused_mut))]
            let (mut other, mut repository) = (None, top.clone());
            match since {
                "ref moved" => drop(git(&top, &["update-ref", "refs/ely/s/undo", "HEAD"])),
                "ref gone" => drop(git(&top, &["update-ref", "-d", "refs/ely/s/undo"])),
                "a repository made inside" => {
                    git(&dir, &["init", "-q"]);
                    git(&dir, &["commit", "-q", "--allow-empty", "-m", "inner"]);
                    git(&dir, &["update-ref", "refs/ely/s/undo", "HEAD"]);
                    other = Some(dir.clone());
                }
                #[cfg(unix)]
                "folder now a link to a copy" => {
                    let copy = root.join("copy");
                    assert!(Command::new("cp").args(["-R"]).arg(&top).arg(&copy).status().unwrap().success());
                    fs::rename(&dir, root.join("moved")).unwrap();
                    std::os::unix::fs::symlink(if folder.is_empty() { copy.clone() } else { copy.join(folder) }, &dir).unwrap();
                    other = Some(copy.clone());
                    repository = if folder.is_empty() { root.join("moved") } else { top.clone() };
                }
                #[cfg(unix)]
                "folder now a link to itself, moved" => {
                    fs::rename(&dir, root.join("moved")).unwrap();
                    std::os::unix::fs::symlink(root.join("moved"), &dir).unwrap();
                    repository = if folder.is_empty() { root.join("moved") } else { top.clone() };
                }
                _ => {}
            }
            let (before, beside) = (point(&repository), other.as_deref().map(point));
            let removed = spot.unmark(&undone);
            let what = format!("folder {folder:?}, {since}: {removed:?}");
            let good = matches!(since, "nothing" | "a repository made inside");
            assert_eq!(removed.is_ok(), good, "{what}");
            assert_eq!(point(&repository), if good { String::new() } else { before.clone() }, "{what}");
            assert_eq!(other.as_deref().map(point), beside, "{what}: the same ref elsewhere");
            // Each case is told by where the refs were and by what refused it.
            assert!(match since { "ref moved" => !before.is_empty() && before != used, "ref gone" => before.is_empty(), _ => before == used }, "{what}");
            assert!(beside.as_ref().is_none_or(|b| !b.is_empty()), "{what}: nothing elsewhere to lose");
            let why = removed.err().map(|e| e.to_string()).unwrap_or_default();
            assert_eq!([why.contains("is outside the session directory"), why.contains("but expected")], [since.contains("link"), since == "ref moved"], "{what}");
            fs::remove_dir_all(&root).unwrap();
        }
    }
    assert_eq!(cases, if cfg!(windows) { 7 } else { 11 });
}

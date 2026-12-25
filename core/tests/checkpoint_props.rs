//! I21: which files checkpoints, rewinds and undos of a session folder touch, against a model of its files and ignore rules.

mod common;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};

use common::{Stuck, workdir};
use ely::checkpoint::Spot;
use ely::files::FilesError;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngAlgorithm, TestRng, TestRunner};

type Files = BTreeMap<String, String>;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").current_dir(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.quotePath=false"]).args(args)).unwrap();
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
    /// An undo was refused for a file changed since the rewind.
    spared: AtomicUsize,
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
                // Made or changed since the rewind, and written or deleted by the undo.
                let lost: Vec<String> = now.iter().filter(|(p, t)| (held.contains_key(*p) || target.contains_key(*p)) && held.get(*p) != Some(t) && target.get(*p) != Some(t)).map(|(p, _)| p.clone()).collect();
                if !lost.is_empty() {
                    let refused = spot.undo(false).err();
                    if !matches!(&refused, Some(FilesError::WouldDelete(names)) if *names == lost) || files(&dir) != now {
                        return Err(at(&format!("the undo that would overwrite {lost:?}: {refused:?}, left {:?}", files(&dir))));
                    }
                    saw(&met.spared, true);
                    offer = Some((was, target, left));
                    continue;
                }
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

/// I21 (B422, B426, B437, B438, B653): a checkpoint leaves out Core's data and the ignored files the last commit has not, and no turn's diff shows that data; a rewind gives back its turn's files, takes away what came since and leaves files either side ignores; an undo right after it brings the files back as they were, one after later edits keeps later files and is refused where it would overwrite one, and both work in a folder that was empty.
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
    let met = [&met.kept, &met.taken, &met.gone, &met.later, &met.spared, &met.nothing, &met.hidden, &met.plain].map(|n| n.load(Ordering::Relaxed));
    println!("ignored files kept {}, files taken away {}, gone after an undo {}, later files kept {}, undos refused for one {}, nothing to restore {}, checkpoints beside ignored data {}, beside plain data {}", met[0], met[1], met[2], met[3], met[4], met[5], met[6], met[7]);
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

/// What lies at a path: a file with its text and whether its owner may run it, a link with its target, or a repository of its own by its `.git`.
#[derive(Debug, Clone, PartialEq)]
enum Lies {
    File(String, bool),
    Link(String),
    Repository,
}

type Disk = BTreeMap<String, Lies>;

/// Which files their owner may run is told only with `modes`.
fn disk(dir: &Path, modes: bool) -> Disk {
    let (mut out, mut stack) = (Disk::new(), vec![dir.to_owned()]);
    while let Some(d) = stack.pop() {
        for path in fs::read_dir(&d).unwrap().map(|e| e.unwrap().path()) {
            let name = path.strip_prefix(dir).unwrap().to_str().unwrap().replace('\\', "/");
            let kind = fs::symlink_metadata(&path).unwrap();
            #[cfg(unix)]
            let run = modes && std::os::unix::fs::PermissionsExt::mode(&kind.permissions()) & 0o100 != 0;
            #[cfg(windows)]
            let (run, _) = (false, modes);
            if name == ".git" {
                continue;
            }
            if kind.is_symlink() {
                out.insert(name, Lies::Link(fs::read_link(&path).unwrap().to_str().unwrap().to_owned()));
            } else if name.ends_with("/.git") {
                out.insert(name, Lies::Repository);
            } else if kind.is_dir() {
                stack.push(path);
            } else {
                out.insert(name, Lies::File(fs::read_to_string(&path).unwrap(), run));
            }
        }
    }
    out
}

/// The folders in `dir`, empty ones too, but those of repositories' own data.
fn folders(dir: &Path) -> BTreeSet<PathBuf> {
    let (mut out, mut stack) = (BTreeSet::new(), vec![dir.to_owned()]);
    while let Some(d) = stack.pop() {
        for path in fs::read_dir(&d).unwrap().map(|e| e.unwrap().path()) {
            if path.is_dir() && !path.is_symlink() && !path.ends_with(".git") {
                out.insert(path.clone());
                stack.push(path);
            }
        }
    }
    out
}

fn clear(at: &Path) {
    match fs::symlink_metadata(at) {
        Ok(m) if m.is_dir() => fs::remove_dir_all(at).unwrap(),
        Ok(_) => fs::remove_file(at).unwrap(),
        Err(_) => {}
    }
}

/// Puts a copy of the folder `from` at `to`.
fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for path in fs::read_dir(from).unwrap().map(|e| e.unwrap().path()) {
        let at = to.join(path.file_name().unwrap());
        if path.is_dir() {
            copy(&path, &at);
        } else {
            fs::copy(&path, &at).unwrap();
        }
    }
}

/// A repository with one commit and a file of its own outside it.
fn inner(at: &Path) {
    fs::create_dir(at).unwrap();
    git(at, &["init", "-q"]);
    fs::write(at.join("s"), "s").unwrap();
    git(at, &["add", "-A"]);
    git(at, &["commit", "-q", "-m", "inner"]);
    fs::write(at.join("own"), "own").unwrap();
}

/// The mode and hash of each entry of a commit, by its path.
type Entries = BTreeMap<String, (String, String)>;

/// What commits hold, each tree and blob read from git once.
struct Held<'a> {
    dir: &'a Path,
    /// Git records which files may be run.
    modes: bool,
    trees: RefCell<BTreeMap<String, Rc<Entries>>>,
    blobs: RefCell<BTreeMap<String, String>>,
}

impl<'a> Held<'a> {
    fn new(dir: &'a Path, modes: bool) -> Self {
        Self { dir, modes, trees: RefCell::default(), blobs: RefCell::default() }
    }

    fn tree(&self, commit: &str) -> Rc<Entries> {
        let read = || {
            let entry = |line: &str| {
                let (head, path) = line.split_once('\t').unwrap();
                let mut head = head.split(' ');
                (path.to_owned(), (head.next().unwrap().to_owned(), head.nth(1).unwrap().to_owned()))
            };
            Rc::new(git(self.dir, &["ls-tree", "-r", commit]).lines().map(entry).collect())
        };
        self.trees.borrow_mut().entry(commit.to_owned()).or_insert_with(read).clone()
    }

    /// Whether `commit` has just that, of that kind, at `path`.
    fn holds(&self, commit: &str, path: &str, what: &Lies) -> bool {
        let (kind, text) = match what {
            Lies::File(text, run) => (if *run { "100755" } else { "100644" }, text),
            Lies::Link(to) => ("120000", to),
            Lies::Repository => return false,
        };
        let tree = self.tree(commit);
        let Some((_, hash)) = tree.get(path).filter(|(mode, _)| mode == kind || !self.modes && kind == "100644" && mode == "100755") else { return false };
        self.blobs.borrow_mut().entry(hash.clone()).or_insert_with(|| git(self.dir, &["cat-file", "blob", hash])) == text
    }
}

#[cfg(unix)]
fn mode(at: &Path, mode: u32) {
    fs::set_permissions(at, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
}

const SPOTS: [&str; 7] = [".gitignore", "a.txt", "c", "d", "e.log", "g", "k"];

/// The numbers after a turn's say which spots, by bit, are stuck folders while git works.
#[derive(Debug, Clone, Copy)]
enum Act {
    /// What the turn or the user leaves at a spot: the `what`th of twelve kinds.
    Put(usize, usize),
    Take,
    Rewind(usize, usize),
    Undo(usize),
}

/// How often the cases met what the rule speaks of, from what Core answered and what lay there.
#[derive(Default)]
struct Kept {
    /// A folder can be locked for git here.
    sticks: bool,
    rewound: AtomicUsize,
    half: AtomicUsize,
    retried: AtomicUsize,
    undone: AtomicUsize,
    undone_untouched: AtomicUsize,
    undone_half: AtomicUsize,
    refused_rewind: AtomicUsize,
    refused_retry: AtomicUsize,
    refused_undo: AtomicUsize,
    changed: AtomicUsize,
    taken_yet_held: AtomicUsize,
    ignored_spared: AtomicUsize,
    repository_spared: AtomicUsize,
    link_taken: AtomicUsize,
    program_taken: AtomicUsize,
    rules_back: AtomicUsize,
    modes_off: AtomicUsize,
    blind: AtomicUsize,
    same_tree: AtomicUsize,
}

/// `force`: ignored files are committed too; without `modes`, core.filemode is off; with `blind`, core.ignoreStat is on.
fn obey([force, modes, blind]: [bool; 3], acts: &[Act], repository: &Path, met: &Kept) -> Result<(), String> {
    static N: AtomicUsize = AtomicUsize::new(0);
    let root = plain(&workdir(&format!("props-rule-{}", N.fetch_add(1, Ordering::Relaxed))));
    let (dir, home) = (root.join("top"), root.join("home"));
    for d in [&dir, &home, &root.join("away"), &root.join("fresh")] {
        fs::create_dir(d).unwrap();
    }
    git(&dir, &["init", "-q"]);
    let put = |spot: usize, what: usize, n: usize| {
        let at = dir.join(SPOTS[spot]);
        #[cfg(unix)]
        if what == 9 || what == 10 {
            // The same bytes as another kind of thing: a program or none, a link or a file.
            if let Ok(meta) = fs::symlink_metadata(&at).and_then(|m| if m.is_file() { Ok(m) } else { Err(std::io::ErrorKind::Other.into()) }) {
                let text = fs::read_to_string(&at).unwrap();
                match what {
                    9 => mode(&at, std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) ^ 0o100),
                    _ if !text.is_empty() => {
                        clear(&at);
                        std::os::unix::fs::symlink(text, &at).unwrap();
                    }
                    _ => {}
                }
            }
            return;
        }
        clear(&at);
        let file = |name: &str| {
            fs::create_dir_all(at.join(name).parent().unwrap()).unwrap();
            fs::write(at.join(name), format!("{n} {name}")).unwrap();
        };
        match (spot, what) {
            (0, _) => fs::write(&at, ["", "*.log\n", "/d\n", "*.log\n/g\n", "*/.gitignore\n"][what % 5]).unwrap(),
            (2 | 6, _) => file("f"),
            (_, 0) => {}
            (_, 1) => fs::write(&at, format!("{n}")).unwrap(),
            (_, 2) => {
                fs::write(&at, format!("{n}")).unwrap();
                #[cfg(unix)]
                mode(&at, 0o755);
            }
            #[cfg(unix)]
            (_, 3) => std::os::unix::fs::symlink(if n.is_multiple_of(2) { "a.txt" } else { "../away" }, &at).unwrap(),
            (_, 4) => copy(repository, &at),
            (_, 5) => {
                file("f");
                copy(repository, &at.join("sub"));
            }
            (_, 6) => {
                file("f");
                file("x.log");
            }
            (_, 7) => file("x.log"),
            (_, 11) => {
                file("f");
                file(".gitignore");
            }
            _ => {
                file("f");
                file("in/g");
            }
        }
    };
    for (spot, what) in [(0, 1), (1, 1), (2, 1), (3, if force { 6 } else { 1 }), (6, 1)] {
        put(spot, what, 0);
    }
    git(&dir, if force { &["add", "-A", "-f"][..] } else { &["add", "-A"] });
    git(&dir, &["commit", "-q", "-m", "init"]);
    let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
    let refs = || git(&dir, &["for-each-ref", "--format=%(refname) %(objectname) %(parent)", "refs/ely"]);
    if !modes {
        git(&dir, &["config", "core.filemode", "false"]);
    }
    if blind {
        git(&dir, &["config", "core.ignoreStat", "true"]);
    }
    let held = Held::new(&dir, modes);
    // The turn on offer and whether it is part way, and what the last rewind or undo left.
    let (mut turns, mut offer, mut left) = (0usize, None::<(usize, bool)>, Disk::new());
    for (n, act) in acts.iter().enumerate() {
        let at = |what: String| format!("force {force}, modes {modes}, blind {blind}, act {n} of {acts:?}: {what}");
        let (turn, bits) = match *act {
            Act::Put(spot, what) => {
                put(spot, what, n + 1);
                continue;
            }
            Act::Take => {
                spot.take(&(turns + 1).to_string()).map_err(|e| at(format!("the checkpoint: {e}")))?;
                // The checkpoint has the tree a new index gives; checkpoint_speed shows that the index is kept.
                let fresh = Spot { dir: &dir, home: &root.join("fresh"), session: "s", exclude: None };
                fresh.take("fresh").map_err(|e| at(format!("the checkpoint afresh: {e}")))?;
                let trees = git(&dir, &["rev-parse", &format!("refs/ely/s/{}^{{tree}}", turns + 1), "refs/ely/s/fresh^{tree}"]);
                git(&dir, &["update-ref", "-d", "refs/ely/s/fresh"]);
                fs::remove_file(root.join("fresh/checkpoint.2.index")).map_err(|e| at(format!("the new index: {e}")))?;
                if trees.lines().next() != trees.lines().nth(1) {
                    return Err(at(format!("a new index gives another tree: {trees}")));
                }
                saw(&met.same_tree, turns > 0);
                (turns, offer) = (turns + 1, None);
                continue;
            }
            Act::Rewind(k, bits) if turns > 0 && offer != Some((k % turns + 1, false)) => (Some(k % turns + 1), bits),
            Act::Undo(bits) if offer.is_some() => (None, bits),
            Act::Rewind(..) | Act::Undo(_) => continue,
        };
        let half = offer.is_some_and(|o| o.1);
        let retry = turn.is_some() && turn == offer.map(|o| o.0);
        let own = turn.is_some() && !retry;
        let (before, points, empty) = (disk(&dir, modes), refs(), folders(&dir));
        // The commit of a point and its parent, "" where there is none.
        let point = |name: &str| points.lines().find_map(|l| l.strip_prefix(&format!("refs/ely/s/{name} "))?.split_once(' ')).unwrap_or_default();
        let target = point(&turn.map_or("undo".to_owned(), |k| k.to_string())).0;
        let near = |path: &str, name: &str| path == name || path.starts_with(&format!("{name}/")) || name.starts_with(&format!("{path}/"));
        // The folders truly locked: Windows locks one by the files right in it.
        let inside = |p: &str, d: &str| p.strip_prefix(d).and_then(|r| r.strip_prefix('/')).is_some_and(|r| cfg!(unix) || !r.contains('/'));
        let locked: Vec<&str> = SPOTS.into_iter().enumerate().filter(|(i, d)| met.sticks && bits >> i & 1 != 0 && before.keys().any(|p| inside(p, d))).map(|(_, d)| d).collect();
        let other = if retry { point("undo").0 } else { point("undo").1 };
        // One of them has something to move, so git may fail; `mine` is what the operation may delete. Trying again and undoing, git also writes anew what `other` has not, even where it is right.
        let faulted = |mine: &BTreeSet<String>| {
            let put = held.tree(target);
            let goes = |d: &str| before.iter().any(|(p, w)| p != d && near(p, d) && (mine.contains(p) || put.contains_key(p)) && !(held.holds(target, p, w) && (own || held.holds(other, p, w))));
            locked.iter().any(|d| goes(d) || put.iter().any(|(p, (mode, _))| mode != "160000" && near(p, d) && !before.contains_key(p)))
        };
        // An undo has files to run whose recorded mode says otherwise.
        let odd = !modes && turn.is_none() && disk(&dir, true).iter().any(|(p, w)| matches!(w, Lies::File(_, true)) && held.tree(point("undo").1).get(p).is_some_and(|(mode, _)| mode == "100644"));
        let stuck = Stuck::new(locked.iter().map(|d| dir.join(d)).collect());
        let done = match turn {
            Some(k) => spot.rewind(&k.to_string(), retry),
            None => spot.undo(!half).and_then(|(partly, undone)| if partly.is_none() { spot.unmark(&undone).map(|()| None) } else { Ok(partly) }),
        };
        drop(stuck);
        let after = disk(&dir, modes);
        // Nothing was touched since the rewind this ends or undoes.
        let untouched = !own && before == left;
        let recorded = || -> BTreeSet<String> {
            // As if the target's files were the tracked ones, whatever the user's index has.
            let listed = |args: &[&str]| {
                let out = Command::new("git").current_dir(&dir).env("GIT_INDEX_FILE", root.join("index")).args(["-c", "core.quotePath=false"]).args(args).output().unwrap();
                assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
                String::from_utf8(out.stdout).unwrap()
            };
            listed(&["read-tree", target]);
            listed(&["ls-files", "-c", "-o", "--exclude-standard"]).lines().map(str::to_owned).collect()
        };
        let all = |commit: &str| -> BTreeSet<String> { held.tree(commit).keys().cloned().collect() };
        match done {
            Ok(partly) => {
                let kept: Vec<String> = refs().lines().map(|l| l.split(' ').nth(1).unwrap().to_owned()).collect();
                for (path, what) in before.iter().filter(|(p, w)| after.get(*p) != Some(w)) {
                    if !kept.iter().any(|commit| held.holds(commit, path, what)) {
                        return Err(at(format!("{path}, {what:?}, is gone for good")));
                    }
                    saw(&met.taken_yet_held, true);
                    saw(&met.link_taken, matches!(what, Lies::Link(_)));
                    saw(&met.program_taken, matches!(what, Lies::File(_, true)));
                }
                if partly.is_some() {
                    let undo = refs().lines().find_map(|l| Some(l.strip_prefix("refs/ely/s/undo ")?.split(' ').next()?.to_owned())).unwrap();
                    if !faulted(&all(if turn.is_none() { other } else { &undo })) {
                        return Err(at(format!("failed part way of its own accord: {partly:?}")));
                    }
                    // Some of it is the target's by now and some still is not.
                    let there = |p: &str| after.get(p).is_some_and(|w| held.holds(target, p, w));
                    saw(&met.half, after.keys().any(|p| before.get(p) != after.get(p) && there(p)) && after.keys().any(|p| before.get(p) == after.get(p) && !there(p)));
                    offer = Some((turn.unwrap_or_else(|| offer.unwrap().0), true));
                } else {
                    saw(&met.rewound, own);
                    let edited = |(p, w): (&String, &Lies)| matches!(w, Lies::File(..)) && matches!(after.get(p), Some(Lies::File(..))) && after.get(p) != Some(w);
                    saw(&met.blind, blind && own && before.iter().any(edited));
                    saw(&met.retried, retry);
                    saw(&met.undone, turn.is_none() && !half && !untouched);
                    let calm = turn.is_none() && !half && untouched;
                    saw(&met.undone_untouched, calm);
                    let ignored = before.get(".gitignore") == Some(&Lies::File("*/.gitignore\n".into(), false));
                    saw(&met.rules_back, calm && ignored && after.keys().any(|p| p.ends_with("/.gitignore") && !before.contains_key(p)));
                    saw(&met.modes_off, calm && odd);
                    saw(&met.undone_half, turn.is_none() && half);
                    offer = turn.map(|k| (k, false));
                }
                left = after;
            }
            Err(e @ (FilesError::WouldDelete(_) | FilesError::Changed(_))) => {
                if after != before || refs() != points || folders(&dir) != empty {
                    return Err(at(format!("{e}, yet {before:?} became {after:?}")));
                }
                let (names, since) = match &e {
                    FilesError::WouldDelete(names) => (names, false),
                    FilesError::Changed(names) => (names, true),
                    _ => unreachable!(),
                };
                if names.is_empty() || (since && (turn.is_some() || half)) {
                    return Err(at(format!("{e}: {names:?}, untouched {untouched}, among {before:?}")));
                }
                // What the two sides write or delete, and what a rewind of its own accord would record first.
                let sides: Vec<String> = [Some(target), (!own).then_some(other)].into_iter().flatten().flat_map(all).collect();
                let recorded = if own { recorded() } else { BTreeSet::new() };
                let mut told = false;
                for name in names {
                    let unsaved = |p: &str, what: &Lies| if own { !recorded.contains(p) } else { !held.holds(target, p, what) && !held.holds(other, p, what) };
                    let mut mine: Vec<&String> = before.iter().filter(|(p, w)| (*p == name || p.starts_with(&format!("{name}/"))) && unsaved(p, w)).map(|(p, _)| p).collect();
                    if mine.is_empty() && untouched {
                        return Err(at(format!("{e}, though nothing was touched and {name} is held, among {before:?}")));
                    }
                    if since {
                        mine.extend(before.keys().chain(left.keys()).filter(|p| near(p, name) && before.get(*p) != left.get(*p)));
                    }
                    // The rules now say which files the rewind kept as ignored, so new rules may have it name one more.
                    if mine.is_empty() && since && before.get(".gitignore") != left.get(".gitignore") {
                        continue;
                    }
                    told = true;
                    if mine.is_empty() || !sides.iter().any(|p| mine.iter().any(|m| near(p, m))) {
                        return Err(at(format!("{e}, but {name} is held or not in the way, among {before:?}")));
                    }
                    saw(&met.ignored_spared, own && mine.iter().any(|p| p.ends_with(".log")));
                    saw(&met.repository_spared, mine.iter().any(|p| before.get(*p) == Some(&Lies::Repository)));
                }
                if !told {
                    return Err(at(format!("{e}, which names nothing that changed, among {before:?}")));
                }
                saw(&met.changed, since);
                saw(&met.refused_rewind, own);
                saw(&met.refused_retry, retry);
                saw(&met.refused_undo, turn.is_none() && !since);
            }
            Err(e) => {
                // Git failed on a stuck folder before it changed anything.
                if after != before || refs() != points || folders(&dir) != empty || !faulted(&if own { recorded() } else { all(other) }) {
                    return Err(at(format!("{e}, among {before:?}, now {after:?}")));
                }
            }
        }
    }
    fs::remove_dir_all(&root).unwrap();
    Ok(())
}

/// I21 property (B740): whatever turns and the user leave, also after a rewind or undo that git could end only in part, what a rewind, another try of one or an undo takes off the disk is still held, as the same kind of thing at the same path, by a commit with a ref, or it is refused, names what is not and lies in the way, or what changed since, and moves nothing; a checkpoint has the tree a new index gives; where nothing was touched since and all is held, neither an undo nor another try is refused.
#[test]
fn i21_what_a_rewind_takes_away_can_be_found_again() {
    use Act::{Put, Rewind, Take, Undo};
    let shared = workdir("props-rule-inner");
    let repository = shared.join("inner");
    inner(&repository);
    // Root writes into read-only folders, so nothing gets stuck for it.
    let probe = shared.join("probe");
    fs::create_dir(&probe).unwrap();
    fs::write(probe.join("f"), "").unwrap();
    let stop = Stuck::new(vec![probe.clone()]);
    let sticks = fs::remove_file(probe.join("f")).is_err();
    drop(stop);
    let met = Kept { sticks, ..Kept::default() };
    const K: usize = 1 << 6;
    for (repo, acts) in [
        ([false, true, false], vec![Take, Put(3, 8), Rewind(0, 0), Undo(0)]),
        ([false, true, false], vec![Take, Put(3, 6), Rewind(0, 0)]),
        ([false, true, false], vec![Take, Put(3, 4), Rewind(0, 0)]),
        ([false, true, false], vec![Take, Put(3, 2), Rewind(0, 0), Put(5, 1), Undo(0)]),
        ([false, true, false], vec![Take, Put(5, 3), Rewind(0, 0), Put(3, 1), Undo(0)]),
        ([false, true, false], vec![Take, Put(3, 8), Put(6, 1), Rewind(0, K), Rewind(0, 0), Undo(0)]),
        ([false, true, false], vec![Take, Put(3, 8), Put(6, 1), Rewind(0, K), Undo(0)]),
        ([false, true, false], vec![Take, Put(3, 8), Put(6, 1), Rewind(0, K), Put(3, 1), Rewind(0, 0)]),
        ([false, true, false], vec![Take, Put(3, 8), Put(6, 1), Rewind(0, K), Put(3, 1), Undo(0)]),
        ([true, true, false], vec![Take, Put(3, 1), Put(6, 1), Rewind(0, K), Undo(K), Undo(0)]),
        ([false, true, false], vec![Take, Put(3, 1), Put(6, 1), Rewind(0, K), Put(3, 9), Undo(0)]),
        ([false, true, false], vec![Take, Put(3, 1), Put(6, 1), Rewind(0, K), Put(3, 10), Rewind(0, 0)]),
        // A file git could not delete stays though the rewind ends well; then a link where the turn had a folder.
        ([false, true, false], vec![Take, Put(5, 8), Rewind(0, 1 << 5), Undo(0)]),
        ([false, true, false], vec![Take, Put(5, 8), Rewind(0, 0), Put(5, 3), Undo(0)]),
        // An undo that fails once it took a file the rules ignore now is part way.
        ([false, true, false], vec![Put(0, 2), Take, Put(3, 0), Put(6, 1), Rewind(0, 0), Undo(K), Undo(0)]),
        ([false, true, false], vec![Put(0, 4), Take, Put(0, 0), Put(5, 11), Rewind(0, 0), Undo(0)]),
        // Another try where a link took a folder's place.
        ([false, true, false], vec![Take, Put(5, 8), Put(6, 1), Rewind(0, K), Put(5, 3), Rewind(0, 0), Undo(0)]),
        ([false, false, false], vec![Put(1, 9), Take, Put(5, 1), Rewind(0, 0), Undo(0)]),
        // Under core.ignoreStat a turn edits a file the checkpoint before it has.
        ([false, true, true], vec![Take, Put(1, 1), Rewind(0, 0), Undo(0)]),
        ([false, true, false], vec![Take, Put(1, 1), Take, Put(1, 1), Put(3, 8), Take, Put(1, 1), Take]),
    ] {
        obey(repo, &acts, &repository, &met).unwrap_or_else(|e| panic!("{e}"));
    }
    let put = || (0..SPOTS.len(), 0usize..12).prop_map(|(spot, what)| Put(spot, what));
    let bits = || prop_oneof![5 => Just(0usize), 1 => 1usize..128];
    let act = prop_oneof![7 => put(), 2 => Just(Take), 4 => (0usize..60, bits()).prop_map(|(k, b)| Rewind(k, b)), 3 => bits().prop_map(Undo)];
    // A rewind git ends in part, what the user does then, and another try or an undo.
    let half = (prop::collection::vec(put(), 0..3), 0usize..60, prop::sample::select(vec![4usize, 8, K, 4 | 8, 8 | K]), prop::collection::vec(put(), 0..3), any::<bool>(), bits()).prop_map(|(turn, k, stuck, user, again, b)| {
        [vec![Put(2, 1), Put(6, 1)], turn, vec![Rewind(k, stuck)], user, vec![if again { Rewind(k, b) } else { Undo(b) }]].concat()
    });
    // A turn that makes rules of a folder's own the checkpoint's rules ignore, or files to run, its rewind, the last one's, and an undo with little or nothing between.
    let calm = (prop::sample::select(vec![0usize, 1, 2, 3]), 3usize..6, prop::sample::select(vec![9usize, 11]), put(), prop::option::weighted(0.3, put())).prop_map(|(rules, spot, what, more, user)| {
        [vec![Put(0, 4), Put(1, 1), Put(1, 9), Take, Put(0, rules), Put(spot, what), more, Rewind(27719, 0)], user.into_iter().collect(), vec![Undo(0)]].concat()
    });
    let acts = prop::collection::vec(prop_oneof![2 => prop::collection::vec(act, 2..7), 2 => half, 1 => calm], 1..4).prop_map(|rounds| rounds.concat());
    std::thread::scope(|s| {
        for seed in 0..6u8 {
            let (met, repository, acts) = (&met, &repository, (any::<[bool; 3]>(), acts.clone()));
            s.spawn(move || {
                // Starting git costs far more on Windows.
                let config = Config { cases: if cfg!(windows) { 5 } else { 20 }, failure_persistence: None, max_shrink_iters: 300, ..Config::default() };
                let mut runner = TestRunner::new_with_rng(config, TestRng::from_seed(RngAlgorithm::ChaCha, &[seed; 32]));
                runner.run(&acts, |(repo, mut acts)| {
                    acts.insert(0, Take);
                    obey(repo, &acts, repository, met).map_err(TestCaseError::fail)
                }).unwrap_or_else(|e| panic!("{e}"));
            });
        }
    });
    fs::remove_dir_all(&shared).unwrap();
    let stuck = [("ended in part", &met.half), ("tried again", &met.retried), ("undone after that", &met.undone_half), ("another try refused", &met.refused_retry), ("an undo refused", &met.refused_undo)];
    let kinds = [("a link taken yet held", &met.link_taken), ("a program taken yet held", &met.program_taken), ("undone untouched with modes off", &met.modes_off)];
    let always = [("rewound", &met.rewound), ("undone after other work", &met.undone), ("undone untouched", &met.undone_untouched), ("a rewind refused", &met.refused_rewind), ("changed since", &met.changed), ("taken yet held", &met.taken_yet_held), ("an ignored file spared", &met.ignored_spared), ("a repository spared", &met.repository_spared), ("an ignored .gitignore undone untouched", &met.rules_back), ("an edit rewound with ignoreStat on", &met.blind), ("a later checkpoint with the tree a new index gives", &met.same_tree)];
    let met: Vec<_> = always.into_iter().chain(stuck.into_iter().filter(|_| sticks)).chain(kinds.into_iter().filter(|_| cfg!(unix))).map(|(what, n)| (what, n.load(Ordering::Relaxed))).collect();
    println!("{met:?}");
    assert!(met.iter().all(|(_, n)| *n > 0), "{met:?}");
}

/// I21 (B740): where a checkpoint has a repository of its own and the user leaves something else, a rewind, another try or an undo takes a file or link away only when it was recorded, else it is refused for it, and leaves a folder and what the user put in it.
#[test]
fn i21_what_took_a_repositorys_place_is_not_lost() {
    for (what, made) in [("nothing", false), ("a file", true), ("a link", true), ("an empty folder", false), ("a folder", false)] {
        if cfg!(windows) && what == "a link" {
            continue;
        }
        for work in ["rewind", "retry", "undo"] {
            let case = format!("{what}, {work}");
            let root = plain(&workdir("props-place"));
            let (dir, home) = (root.join("top"), root.join("home"));
            fs::create_dir(&dir).unwrap();
            fs::create_dir(&home).unwrap();
            git(&dir, &["init", "-q"]);
            fs::write(dir.join("a.txt"), "1").unwrap();
            inner(&dir.join("d"));
            git(&dir, &["add", "-A"]);
            git(&dir, &["commit", "-q", "-m", "init"]);
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            spot.take("1").unwrap();
            fs::write(dir.join("a.txt"), "2").unwrap();
            if work != "rewind" {
                assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
            }
            if work == "retry" {
                fs::write(dir.join("a.txt"), "2").unwrap();
            }
            fs::rename(dir.join("d"), root.join("moved")).unwrap();
            match what {
                "a file" => fs::write(dir.join("d"), "own").unwrap(),
                #[cfg(unix)]
                "a link" => std::os::unix::fs::symlink("a.txt", dir.join("d")).unwrap(),
                "an empty folder" => fs::create_dir(dir.join("d")).unwrap(),
                "a folder" => {
                    fs::create_dir(dir.join("d")).unwrap();
                    fs::write(dir.join("d/own"), "own").unwrap();
                }
                _ => {}
            }
            let before = disk(&dir, true);
            let done = match work {
                "undo" => spot.undo(true).map(|(partly, _)| partly),
                _ => spot.rewind("1", work == "retry"),
            };
            let after = disk(&dir, true);
            if made && work != "rewind" {
                assert!(matches!(&done, Err(FilesError::WouldDelete(names)) if names == &["d"]), "{case}: {:?}", done.err());
                assert_eq!(after, before, "{case}");
            } else {
                assert!(matches!(done, Ok(None)), "{case}: {:?}", done.err());
                assert_eq!(after["a.txt"], Lies::File(if work == "undo" { "2" } else { "1" }.into(), false), "{case}");
                // Only a rewind records what is there first, so only it may take it.
                for (path, lies) in before.iter().filter(|(p, _)| p.starts_with('d')) {
                    assert!(after.get(path) == Some(lies) || work == "rewind" && Held::new(&dir, true).holds("refs/ely/s/undo", path, lies), "{case}: {path} in {after:?}");
                }
                if work == "rewind" {
                    assert!(matches!(spot.undo(true), Ok((None, _))), "{case}: the undo");
                    assert_eq!(disk(&dir, true), before, "{case}: the undo");
                }
            }
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

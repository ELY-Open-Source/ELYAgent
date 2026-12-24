//! I23: the ignore files a listing meets, wherever they lie and whatever they are, with git and without; FIFOs and modes are Unix's.
#![cfg(unix)]

mod common;

use std::collections::BTreeSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use ely::files::{base, find, tree};

/// The 30 s Core lets git scan for untracked files, and the time to end it.
const LIMIT: Duration = Duration::from_secs(34);

#[derive(Debug, Clone, Copy, PartialEq)]
enum Repo {
    Real,
    /// A folder named .git that is no repository.
    Empty,
    None,
}

/// Where the ignore file lies; the session folder is `top/repo/app`.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Place {
    Session,
    Sub,
    Repo,
    Above,
    Exclude,
    Nested,
    NestedExclude,
    /// What the repository's own `core.excludesFile` names, which git reads.
    GitGlobal,
    /// What the user's git config names, which the walker reads, while the repository names another.
    WalkerGlobal,
    /// The same, in a repository that names none, so that git reads it too.
    Global,
    /// The `commondir` a .git file above the repository leads to.
    Pointer,
}
use Place::*;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Absent,
    /// A file that hides `*.zz`.
    Rules,
    Folder,
    Unreadable,
    Fifo,
}

#[derive(Debug, Clone, Copy)]
struct Case {
    git: bool,
    repo: Repo,
    base: bool,
    place: Place,
    kind: Kind,
}

#[derive(Debug)]
enum Fault {
    File,
    Limit,
}

/// The programs found before PATH goes.
struct Tools {
    git: PathBuf,
    mkfifo: PathBuf,
}

impl Tools {
    fn git(&self, dir: &Path, args: &[&str]) -> String {
        let out = ely::start::output(Command::new(&self.git).arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    }
}

/// The session folder's files, each with the folder it is in.
const FILES: [(&str, &str); 6] = [("a.txt", ""), ("a.zz", ""), ("sub/b.txt", "sub"), ("sub/b.zz", "sub"), ("nested/c.txt", "nested"), ("nested/c.zz", "nested")];

impl Case {
    /// Rules stop at the nearest .git: in a repository, or without git to ask, below any folder that holds one.
    fn bounded(&self) -> bool {
        // The checkout these tests run in is above every case.
        self.repo == Repo::Real || !self.git
    }

    /// Whether what lies at the place is read as rules for the session folder or below.
    fn read(&self) -> bool {
        match self.place {
            Above => !(self.bounded() && self.repo != Repo::None),
            GitGlobal => self.git && self.repo == Repo::Real,
            _ => true,
        }
    }

    /// Whether a listing of `folder` (None: all of them) must fail, and on git's limit rather than on the file.
    fn fails(&self, folder: Option<&str>) -> Option<Fault> {
        if matches!(self.kind, Kind::Absent | Kind::Rules) {
            return None;
        }
        // git's own scan goes below every folder, and ends at its limit.
        if self.base && self.place == Sub && self.kind == Kind::Fifo {
            return Some(Fault::Limit);
        }
        let opened = match self.place {
            Sub => folder.is_none_or(|f| f == "sub"),
            Nested | NestedExclude => folder.is_none_or(|f| f == "nested"),
            // One that is not read as rules may still hold the walker, which opens it.
            Above => self.read() || self.kind == Kind::Fifo,
            _ => self.read(),
        };
        opened.then_some(Fault::File)
    }

    /// Whether the rules hide a `*.zz` in `folder`.
    fn hides(&self, folder: &str) -> bool {
        let nested = folder == "nested";
        self.kind == Kind::Rules && self.read() && match self.place {
            Sub => folder == "sub",
            Nested | NestedExclude => nested,
            // The walker goes by the user's file alone, in every repository.
            Pointer | GitGlobal => false,
            WalkerGlobal | Global => true,
            // The nested repository's .git ends what comes from above it.
            _ => !(nested && self.bounded()),
        }
    }
}

/// Whether the listing of `folder` has the ignored `*.zz` in `at` back: the root's has what git calls changed since the base.
fn back(case: Case, folder: Option<&str>, at: &str) -> bool {
    case.base && case.place == WalkerGlobal && at != "nested" && folder.is_none_or(str::is_empty)
}

fn cases(git: bool) -> Vec<Case> {
    let mut out = Vec::new();
    for (repo, base) in [(Repo::Real, false), (Repo::Real, true), (Repo::Empty, false), (Repo::None, false)] {
        if base && !git {
            continue;
        }
        out.push(Case { git, repo, base, place: Session, kind: Kind::Absent });
        for place in [Session, Sub, Repo, Above, Exclude, Nested, NestedExclude, GitGlobal, WalkerGlobal, Global, Pointer] {
            let there = match place {
                Exclude => repo != Repo::None,
                GitGlobal | Global | Pointer => repo == Repo::Real,
                _ => true,
            };
            if there {
                out.extend([Kind::Rules, Kind::Folder, Kind::Unreadable, Kind::Fifo].map(|kind| Case { git, repo, base, place, kind }));
            }
        }
    }
    out
}

/// Fails unless the removal worked or there was nothing to remove.
fn gone(removed: std::io::Result<()>) {
    if let Err(e) = removed {
        assert_eq!(e.kind(), std::io::ErrorKind::NotFound, "{e}");
    }
}

fn put(tools: &Tools, file: &Path, kind: Kind, rules: &str) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    gone(fs::remove_file(file));
    match kind {
        Kind::Absent => {}
        Kind::Rules => fs::write(file, rules).unwrap(),
        Kind::Folder => fs::create_dir(file).unwrap(),
        Kind::Unreadable => {
            fs::write(file, rules).unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o000)).unwrap();
            assert!(fs::read(file).is_err(), "run as a user whom modes stop, not as root");
        }
        Kind::Fifo => assert!(Command::new(&tools.mkfifo).arg(file).status().unwrap().success()),
    }
}

/// What the cases met, counted from what the listings answered.
#[derive(Default)]
struct Met {
    failed: AtomicUsize,
    hidden: AtomicUsize,
    passed_over: AtomicUsize,
    ended: AtomicUsize,
    /// A listing never came back, which each case after it would wait for as long.
    held: AtomicBool,
}

/// Runs one case with everything of its own but the walker's file.
fn run(tools: &Tools, root: &Path, walker: &Path, n: usize, case: Case, met: &Met) -> Vec<String> {
    if met.held.load(Ordering::Relaxed) {
        return Vec::new();
    }
    let top = root.join(format!("{}-{n}", case.git));
    let (repo, app) = (top.join("repo"), top.join("repo/app"));
    for d in ["sub", "nested"] {
        fs::create_dir_all(app.join(d)).unwrap();
    }
    for (file, _) in FILES {
        fs::write(app.join(file), "x\n").unwrap();
    }
    tools.git(&app.join("nested"), &["init", "-q"]);
    match case.repo {
        Repo::Real => {
            tools.git(&repo, &["init", "-q"]);
            // Points git away from the walker's file.
            fs::write(top.join("git.ignore"), "").unwrap();
            if case.place != Global {
                tools.git(&repo, &["config", "core.excludesFile", top.join("git.ignore").to_str().unwrap()]);
            }
            tools.git(&repo, &["add", "app/a.txt", "app/sub/b.txt"]);
            tools.git(&repo, &["commit", "-q", "-m", "init"]);
        }
        Repo::Empty => fs::create_dir(repo.join(".git")).unwrap(),
        Repo::None => {}
    }
    let from = case.base.then(|| base(&app).unwrap().unwrap());
    let file = match case.place {
        Session => app.join(".gitignore"),
        Sub => app.join("sub/.gitignore"),
        Repo => repo.join(".gitignore"),
        Above => top.join(".gitignore"),
        Exclude => repo.join(".git/info/exclude"),
        Nested => app.join("nested/.gitignore"),
        NestedExclude => app.join("nested/.git/info/exclude"),
        GitGlobal => top.join("git.ignore"),
        WalkerGlobal | Global => walker.to_owned(),
        Pointer => {
            fs::create_dir(top.join("real")).unwrap();
            fs::write(top.join(".git"), format!("gitdir: {}\n", top.join("real").display())).unwrap();
            top.join("real/commondir")
        }
    };
    put(tools, &file, case.kind, if case.place == Pointer { "..\n" } else { "*.zz\n" });
    let mut wrong = Vec::new();
    let start = Instant::now();
    let answers: Vec<_> = [Some(""), Some("sub"), Some("nested"), None].map(|folder| {
        let (tx, rx) = mpsc::channel();
        let (app, from) = (app.clone(), from.clone());
        std::thread::spawn(move || {
            let listed = match folder {
                Some(f) => tree(&app, from.as_deref(), Some(f)),
                None => find(&app, from.as_deref(), ".").map(|m| m.entries),
            };
            // Of a folder only what is directly in it; the root also lists the changed files below.
            let names = listed.map(|l| l.into_iter().map(|e| e.path).filter(|p| FILES.iter().any(|(f, at)| f == p && folder.is_none_or(|x| x == *at))).collect::<BTreeSet<_>>());
            let _ = tx.send(names.map_err(|e| e.to_string()));
        });
        (folder, rx)
    }).into_iter().collect();
    for (folder, rx) in answers {
        let what = format!("{case:?}, listing {}", folder.unwrap_or("all"));
        let Ok(got) = rx.recv_timeout(LIMIT.saturating_sub(start.elapsed())) else {
            wrong.push(format!("{what}: held for {} s", LIMIT.as_secs()));
            met.held.store(true, Ordering::Relaxed);
            // Lets go of whoever reads the FIFO, so no process stays behind.
            for _ in 0..20 {
                drop(fs::OpenOptions::new().read(true).write(true).open(&file));
                std::thread::sleep(Duration::from_millis(50));
            }
            continue;
        };
        match (case.fails(folder), got) {
            // The file is named whole, with what is wrong with it.
            (Some(Fault::File), Err(e)) if e.contains(file.to_str().unwrap()) && e.contains(if case.kind == Kind::Unreadable { "denied" } else { "is not a regular file" }) => drop(met.failed.fetch_add(1, Ordering::Relaxed)),
            (Some(Fault::Limit), Err(e)) if e.contains("did not finish in 30 s") && start.elapsed() >= Duration::from_secs(30) => drop(met.ended.fetch_add(1, Ordering::Relaxed)),
            (None, Ok(names)) => {
                let want: BTreeSet<String> = FILES.iter().filter(|(f, at)| folder.is_none_or(|x| x == *at) && !(f.ends_with(".zz") && case.hides(at) && !back(case, folder, at))).map(|(f, _)| (*f).to_owned()).collect();
                if names != want {
                    wrong.push(format!("{what}: {names:?}, want {want:?}"));
                }
                let all = FILES.iter().filter(|(_, at)| folder.is_none_or(|x| x == *at)).count();
                met.hidden.fetch_add(usize::from(names.len() < all), Ordering::Relaxed);
                met.passed_over.fetch_add(usize::from(!matches!(case.kind, Kind::Absent | Kind::Rules)), Ordering::Relaxed);
                if folder.is_none() && case.repo == Repo::Real && matches!(case.kind, Kind::Absent | Kind::Rules) && !matches!(case.place, GitGlobal | WalkerGlobal) {
                    // The rule written above is git's own, asked in each repository, but where that names a global file of its own.
                    let ask = |dir: &Path, under: &str| -> Vec<String> { tools.git(dir, &["ls-files", "-co", "--exclude-standard"]).lines().filter(|l| !l.ends_with('/')).map(|l| format!("{under}{l}")).collect() };
                    let theirs: BTreeSet<String> = ask(&app, "").into_iter().chain(ask(&app.join("nested"), "nested/")).filter(|p| FILES.iter().any(|(f, _)| f == p)).collect();
                    if names != theirs {
                        wrong.push(format!("{what}: {names:?}, git lists {theirs:?}"));
                    }
                }
            }
            (want, got) => wrong.push(format!("{what}: {got:?}, want {want:?}")),
        }
    }
    // The walker's file is shared, so it goes before the next case.
    if matches!(case.place, WalkerGlobal | Global) {
        gone(if walker.is_dir() { fs::remove_dir(walker) } else { fs::remove_file(walker) });
    }
    fs::remove_dir_all(&top).unwrap();
    wrong
}

/// I23 (B400, B402, B410, B413, B602, B611, B624, B625): a listing that reads an ignore file it cannot use, or would be held by one, fails naming it, or after git's 30 s where git's own scan is held; a bad file it does not read is passed over; rules hide what they hide in git, with git gone up to the nearest .git; but where a repository names a core.excludesFile of its own, the listing still goes by the user's global one, and not by that.
#[test]
fn i23_ignore_files_are_obeyed_named_or_passed_over() {
    let root = PathBuf::from(common::workdir("ignore-props").to_str().unwrap());
    let which = |name: &str| PathBuf::from(String::from_utf8(Command::new("sh").args(["-c", &format!("command -v {name}")]).output().unwrap().stdout).unwrap().trim());
    let tools = Tools { git: which("git"), mkfifo: which("mkfifo") };
    let (home, walker) = (root.join("home"), root.join("walker.ignore"));
    fs::create_dir(&home).unwrap();
    fs::write(home.join(".gitconfig"), format!("[core]\n\texcludesFile = {}\n[init]\n\tdefaultBranch = main\n", walker.display())).unwrap();
    // SAFETY: the only test of this binary, before it starts a thread.
    unsafe {
        std::env::set_var("HOME", &home);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        std::env::set_var("GIT_CEILING_DIRECTORIES", &root);
        for name in ["XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"] {
            std::env::remove_var(name);
        }
    }
    let met = Met::default();
    let mut wrong = Vec::new();
    let mut count = 0;
    for git in [true, false] {
        if !git {
            // SAFETY: the threads of the first half have ended.
            unsafe { std::env::set_var("PATH", "") };
            assert!(Command::new("git").output().is_err(), "git is still found");
        }
        let all: Vec<(usize, Case)> = cases(git).into_iter().enumerate().collect();
        count += all.len();
        let (alone, together): (Vec<_>, Vec<_>) = all.into_iter().partition(|(_, c)| matches!(c.place, WalkerGlobal | Global));
        for (n, case) in alone {
            wrong.extend(run(&tools, &root, &walker, n, case, &met));
        }
        let next = AtomicUsize::new(0);
        wrong.extend(std::thread::scope(|s| {
            let work: Vec<_> = (0..8).map(|_| s.spawn(|| {
                let mut wrong = Vec::new();
                while let Some((n, case)) = together.get(next.fetch_add(1, Ordering::Relaxed)) {
                    wrong.extend(run(&tools, &root, &walker, *n, *case, &met));
                }
                wrong
            })).collect();
            work.into_iter().flat_map(|w| w.join().unwrap()).collect::<Vec<_>>()
        }));
    }
    assert!(wrong.is_empty(), "{} wrong: {:#?}", wrong.len(), &wrong[..wrong.len().min(8)]);
    let seen = [&met.failed, &met.hidden, &met.passed_over, &met.ended].map(|n| n.load(Ordering::Relaxed));
    println!("{count} cases: listings that named the file {}, that hid something {}, that passed a bad file over {}, ended at git's limit {}", seen[0], seen[1], seen[2], seen[3]);
    assert!(seen.iter().all(|n| *n > 0), "{seen:?}");
    // A repository has 11 places, a .git that is none 8, no .git 7; each of 4 kinds, and one case without the file.
    assert_eq!(count, 3 * (11 * 4 + 1) + 2 * (8 * 4 + 1) + 2 * (7 * 4 + 1));
    fs::remove_dir_all(&root).unwrap();
}

//! Property tests of what may start while something else runs in a session's folder, and of rewinds that fail at any point.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::files::FilesError;
use ely::session::{Meta, New, Permission, Rewound, SessionError, Sessions};
use ely::store::{self, Kind, Status};
use proptest::prelude::*;

fn case(name: &str) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    workdir(&format!("{name}-{}", N.fetch_add(1, Ordering::Relaxed)))
}

fn open(root: &Path, args: &[&str]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let command = std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect();
    let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.to_owned(), command, main: Params::default(), worker: Params::default() };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    Sessions::open(&root.join("data").join("sessions"), settings).unwrap()
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).expect("session listed")
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(30), "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn settled(sessions: &Sessions, id: &str) {
    until("the session settles", || meta(sessions, id).status != Status::Running).await;
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

/// I105: a work folder left by an earlier run whose process had this number fails no test.
#[test]
fn a_work_folder_left_behind_is_passed_over() {
    let dirs = [workdir("gate-left"), workdir("gate-left"), workdir("gate-left")];
    for (i, dir) in dirs.iter().enumerate() {
        assert!(!dirs[..i].contains(dir) && fs::read_dir(dir).unwrap().next().is_none(), "{}", dir.display());
    }
    dirs.iter().for_each(|d| fs::remove_dir(d).unwrap());
}

/// What a session's thread and count say of its turns: events, user messages, ends of a turn and the number of the last one.
fn turns(sessions: &Sessions, id: &str) -> [usize; 4] {
    let events = store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap();
    let count = |is: fn(&Kind) -> bool| events.iter().filter(|e| is(&e.kind)).count();
    let ends = count(|k| matches!(k, Kind::Status { status, .. } if *status != Status::Running));
    [events.len(), count(|k| matches!(k, Kind::User { .. })), ends, meta(sessions, id).run.turns as usize]
}

/// What session A does while another call comes.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Doing {
    Nothing,
    Turn,
    GitRead,
    GitWrite,
}

/// Where the other call's session lives.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Where {
    Itself,
    Same,
    Inside,
    Around,
    Beside,
}

/// I07, I08 (B314, B357, B360, B427, B429, B430), exhaustive over a session that does nothing, runs a turn, reads git or writes with git × the calling session being itself, in the same folder, inside, around or beside it × a rewind, a git write, a git read, a message and a new session: each is let in exactly when the table says, and the busy one's own delete is refused during its git write; a refused message adds no event to its thread and no turn, a refused new session leaves none, listed or on disk; an allowed one adds one user message, one turn and its end; Core agrees to quit only when nothing is done. Not tried: a session's second git write beside its own, and its own message during its own turn.
#[tokio::test(flavor = "multi_thread")]
async fn i08_what_may_start_beside_what_runs() {
    let mut wrong = Vec::new();
    let mut tried = 0;
    for doing in [Doing::Nothing, Doing::Turn, Doing::GitRead, Doing::GitWrite] {
        let root = case("gate-table");
        let top = root.join("repo");
        let dir = top.join("a");
        let places = [(Where::Itself, dir.clone()), (Where::Same, dir.clone()), (Where::Inside, dir.join("in")), (Where::Around, top.clone()), (Where::Beside, top.join("a2"))];
        for (_, d) in &places {
            fs::create_dir_all(d).unwrap();
        }
        git(&top, &["init", "-q"]);
        fs::write(top.join("keep.txt"), "keep").unwrap();
        git(&top, &["add", "-A"]);
        git(&top, &["commit", "-q", "-m", "init"]);
        let sessions = open(&root, &["--slow", "30"]);
        let mut ids = Vec::new();
        for (_, d) in &places {
            let id = sessions.create(new(d, "hi")).unwrap().id;
            settled(&sessions, &id).await;
            ids.push(id);
        }
        idle(&sessions).await;
        let a = ids[0].clone();
        let mut held = None;
        match doing {
            Doing::Nothing => {}
            Doing::Turn => sessions.send(&a, "SLOW".into(), Vec::new(), false).unwrap(),
            Doing::GitRead => held = Some(sessions.git_check(&a, false).unwrap()),
            Doing::GitWrite => held = Some(sessions.git_check(&a, true).unwrap()),
        }
        // Asked before the other calls, whose titles would hold Core open too.
        if doing != Doing::Nothing && sessions.close_if_idle() {
            wrong.push(format!("{doing:?}: Core closes"));
        }
        let stored = || fs::read_dir(root.join("data").join("sessions")).unwrap().count();
        let mut refused = Vec::new();
        for ((place, d), id) in places.iter().zip(&ids) {
            let itself = *place == Where::Itself;
            let near = *place != Where::Beside;
            let own = itself || *place == Where::Same;
            let (turn, write) = (doing == Doing::Turn, doing == Doing::GitWrite);
            let mut check = |call: &str, started: bool, not: bool| {
                tried += 1;
                if started == not {
                    wrong.push(format!("{doing:?}, {place:?}, {call}: started {started}"));
                }
            };
            check("a rewind", sessions.rewind(id, Some(1)).await.is_ok(), near && (turn || write));
            if !(itself && write) {
                // Two git calls of one session take turns by its git lock instead.
                check("a git write", sessions.git_check(id, true).map(drop).is_ok(), near && (turn || write));
            }
            check("a git read", sessions.git_check(id, false).map(drop).is_ok(), false);
            if !(itself && turn) {
                let (count, kept, had) = (sessions.list().len(), stored(), turns(&sessions, id));
                // A turn starts beside another only in a folder of its own; a git write holds off all that overlap.
                let sent = sessions.send(id, "again".into(), Vec::new(), false).is_ok();
                if sent {
                    settled(&sessions, id).await;
                    assert_ne!(meta(&sessions, id).status, Status::Stuck, "{doing:?}, {place:?}: the message's turn");
                }
                let now = turns(&sessions, id);
                match sent {
                    true => assert!(now[0] > had[0] && now[1..] == [had[1] + 1, had[2] + 1, had[3] + 1], "{doing:?}, {place:?}: the message let in took {had:?} to {now:?}"),
                    false => {
                        assert_eq!(now, had, "{doing:?}, {place:?}: the refused message");
                        refused.push((id, had));
                    }
                }
                check("a turn", sent, turn && own || write && near);
                let made = sessions.create(new(d, "more"));
                if let Ok(m) = &made {
                    settled(&sessions, &m.id).await;
                    assert_ne!(meta(&sessions, &m.id).status, Status::Stuck, "{doing:?}, {place:?}: the new session's turn");
                    assert_eq!(turns(&sessions, &m.id)[1..], [1, 1, 1], "{doing:?}, {place:?}: the new session let in");
                }
                let more = usize::from(made.is_ok());
                assert_eq!((sessions.list().len(), stored()), (count + more, kept + more), "{doing:?}, {place:?}: the sessions there are");
                check("a new session", made.is_ok(), turn && own || write && near);
            }
            if itself && write {
                check("its own delete", sessions.delete(id).await.is_ok(), true);
            }
            if meta(&sessions, id).status == Status::Running && !(itself && turn) {
                wrong.push(format!("{doing:?}, {place:?}: left running"));
            }
        }
        if doing == Doing::Nothing {
            idle(&sessions).await;
            if !sessions.close_if_idle() {
                wrong.push("an idle Core does not close".into());
            }
        }
        tried += 1;
        drop(held);
        if doing == Doing::Turn {
            sessions.stop(&a).await.unwrap();
        }
        idle(&sessions).await;
        // Nothing of a refused message starts later either.
        for (id, had) in refused {
            assert_eq!(turns(&sessions, id), had, "{doing:?}: a refused message, once all is over");
        }
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    assert_eq!(tried, 4 * 5 * 5 - 2 - 1 + 1 + 4);
}

/// I07 (B324): in 60 rounds of a quit and a message, one after the other either way round and then at the same moment, exactly one succeeds: once Core closed no turn starts, and with a turn started it does not close.
#[test]
fn i07_a_quit_and_a_message_never_both_win() {
    let root = case("gate-race");
    let project = root.join("p");
    fs::create_dir(&project).unwrap();
    let run = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    let id = run.block_on(async {
        let sessions = open(&root, &["--slow", "30"]);
        let id = sessions.create(new(&project, "hi")).unwrap().id;
        settled(&sessions, &id).await;
        idle(&sessions).await;
        id
    });
    let mut wins = [0; 2];
    for round in 0..60 {
        let sessions = run.block_on(async { open(&root, &["--slow", "30"]) });
        let gate = std::sync::Barrier::new(2);
        let message = || {
            let _in = run.enter();
            sessions.send(&id, "SLOW".into(), Vec::new(), false)
        };
        let (sent, closed) = match round {
            0 => (message(), sessions.close_if_idle()),
            1 => {
                let closed = sessions.close_if_idle();
                (message(), closed)
            }
            _ => std::thread::scope(|s| {
                let send = s.spawn(|| {
                    gate.wait();
                    for _ in 0..round % 7 {
                        std::hint::spin_loop();
                    }
                    message()
                });
                gate.wait();
                let closed = sessions.close_if_idle();
                (send.join().unwrap(), closed)
            }),
        };
        assert_eq!(sent.is_ok(), !closed, "round {round}: sent {sent:?}, closed {closed}");
        assert!(sent.is_ok() || matches!(sent, Err(SessionError::Closing)), "round {round}: {sent:?}");
        wins[usize::from(closed)] += 1;
        run.block_on(async {
            assert_eq!(meta(&sessions, &id).status == Status::Running, !closed, "round {round}");
            if !closed {
                sessions.stop(&id).await.unwrap();
            }
            idle(&sessions).await;
            drop(sessions);
        });
    }
    fs::remove_dir_all(&root).unwrap();
    eprintln!("the message won {}, the quit {}", wins[0], wins[1]);
    assert!(wins[0] > 0 && wins[1] > 0, "{wins:?}");
}

/// Files under `dir` outside `.git`.
fn files(dir: &Path) -> BTreeMap<PathBuf, String> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        for path in fs::read_dir(&d).unwrap().map(|e| e.unwrap().path()) {
            if path.file_name().is_some_and(|n| n == ".git") {
                continue;
            }
            match path.is_dir() {
                true => stack.push(path),
                false => drop(out.insert(path.strip_prefix(dir).unwrap().to_owned(), fs::read_to_string(&path).unwrap())),
            }
        }
    }
    out
}

/// Keeps `sub/b.txt` from being rewritten until dropped.
struct Hold {
    #[cfg(windows)]
    _file: fs::File,
    #[cfg(unix)]
    dir: PathBuf,
}

impl Hold {
    fn on(file: &Path) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            Self { _file: fs::OpenOptions::new().read(true).share_mode(1).open(file).unwrap() }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = file.parent().unwrap().to_owned();
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
            let held = Self { dir };
            assert!(fs::write(held.dir.join(".probe"), "").is_err(), "run as a user whom read-only folders stop, not as root");
            held
        }
    }
}

#[cfg(unix)]
impl Drop for Hold {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_file(self.dir.join(".probe"));
    }
}

/// What gets in a rewind's or an undo's way.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fault {
    None,
    /// `sub/b.txt` cannot be rewritten: the work ends half done.
    File,
    /// The undo point's ref is locked.
    Point,
}

#[derive(Debug, Clone)]
enum Step {
    /// The user edits both files.
    Edit,
    /// The next turn.
    Turn,
    /// To the given turn, counted round the turns there are.
    Rewind(usize, Fault),
    Undo(Fault),
    /// Something else removes the undo point.
    Lose,
    /// Core stops and starts again.
    Reopen,
}

fn steps() -> impl Strategy<Value = Vec<Step>> {
    let fault = || prop_oneof![3 => Just(Fault::None), 3 => Just(Fault::File), 2 => Just(Fault::Point)];
    prop::collection::vec(
        prop_oneof![
            3 => Just(Step::Edit),
            2 => Just(Step::Turn),
            5 => (0usize..60, fault()).prop_map(|(at, f)| Step::Rewind(at, f)),
            5 => fault().prop_map(Step::Undo),
            1 => Just(Step::Lose),
            1 => Just(Step::Reopen),
        ],
        6..16,
    )
}

/// The rewind on offer: its turn, the files from before its first try, and whether it or its undo is half done.
#[derive(Debug, Clone)]
struct Offer {
    turn: u64,
    was: BTreeMap<PathBuf, String>,
    partly: bool,
    /// The files as the finished rewind left them; an undo is refused once they changed.
    left: BTreeMap<PathBuf, String>,
    /// Its undo point is still there.
    point: bool,
}

/// Follows `steps` with a live session beside a model of the rewind on offer; counts the calls refused as not on offer, for a lost undo point, for files edited since, and for ones only the user has.
fn follow(steps: Vec<Step>) -> [usize; 4] {
    let run = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    run.block_on(async move {
        let root = case("gate-rewind");
        let project = root.join("repo");
        let (a, b) = (project.join("a.txt"), project.join("sub").join("b.txt"));
        fs::create_dir_all(b.parent().unwrap()).unwrap();
        let write = |v: usize| {
            fs::write(&a, format!("a{v}\n")).unwrap();
            fs::write(&b, format!("b{v}\n")).unwrap();
        };
        write(0);
        git(&project, &["init", "-q"]);
        git(&project, &["add", "-A"]);
        git(&project, &["commit", "-q", "-m", "init"]);
        let saved = root.join("agent");
        fs::create_dir(&saved).unwrap();
        // The agent resumes its session after a restart; a turn that cannot resume sends nothing and rightly keeps the offer.
        let args = ["--load", saved.to_str().unwrap()];
        let mut sessions = open(&root, &args);
        let mut before = vec![files(&project)];
        let id = sessions.create(new(&project, "hi")).unwrap().id;
        settled(&sessions, &id).await;
        let undo = format!("refs/ely/{id}/undo");
        let mut offer: Option<Offer> = None;
        let mut told = None;
        let mut met = [0; 4];
        for (n, step) in steps.into_iter().enumerate() {
            let now = files(&project);
            let point = || git(&project, &["for-each-ref", "--format=%(objectname)", &undo]).trim().to_owned();
            match &step {
                Step::Edit => write(n + 1),
                Step::Turn => {
                    before.push(now);
                    sessions.send(&id, format!("m{n}"), Vec::new(), false).unwrap();
                    settled(&sessions, &id).await;
                    assert_ne!(meta(&sessions, &id).status, Status::Stuck, "step {n}: the turn ran");
                    // The agent answers with the prompt it got, so its answer holds what it was told.
                    let got = store::read(&sessions.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().rev().find_map(|e| if let Kind::Text { text } = e.kind { Some(text) } else { None }).unwrap();
                    let note = told.map(|t| match t {
                        Rewound::Turn(k) => include_str!("../src/rewound.md").replace("{turn}", &format!("{k}")),
                        Rewound::Undone => include_str!("../src/rewound_undo.md").to_owned(),
                    });
                    let rest = got.strip_prefix(&format!("stub: m{n}")).unwrap_or_else(|| panic!("step {n}: the answer is {got}"));
                    match note {
                        Some(note) => assert!(rest.starts_with(&format!("\n\n{}", note.trim_end())), "step {n}: told {got}"),
                        None => assert!(!rest.starts_with("\n\nThe "), "step {n}: told of nothing that finished: {got}"),
                    }
                    (offer, told) = (None, None);
                }
                Step::Lose => {
                    if !point().is_empty() {
                        git(&project, &["update-ref", "-d", &undo]);
                    }
                    if let Some(o) = &mut offer {
                        o.point = false;
                    }
                }
                Step::Reopen => {
                    idle(&sessions).await;
                    drop(sessions);
                    sessions = open(&root, &args);
                }
                Step::Rewind(..) | Step::Undo(_) => 'call: {
                    let (turn, fault) = match &step {
                        Step::Rewind(at, f) => (Some(1 + (at % before.len()) as u64), *f),
                        Step::Undo(f) => (None, *f),
                        _ => unreachable!(),
                    };
                    // What the files should become; a rewind to where they are already changes none.
                    let goal = match (&turn, &offer) {
                        (Some(k), _) => Some(before[*k as usize - 1].clone()),
                        (None, Some(o)) => Some(o.was.clone()),
                        (None, None) => None,
                    };
                    let lock = project.join(".git").join(format!("{undo}.lock"));
                    let held = match fault {
                        Fault::None => None,
                        Fault::File => Some(Hold::on(&b)),
                        Fault::Point => {
                            fs::create_dir_all(lock.parent().unwrap()).unwrap();
                            fs::write(&lock, "").unwrap();
                            None
                        }
                    };
                    let had = point();
                    let thread = sessions.thread_path(&id, "main").unwrap();
                    let said = fs::read(&thread).unwrap();
                    let r = sessions.rewind(&id, turn).await;
                    drop(held);
                    if fault == Fault::Point {
                        fs::remove_file(&lock).unwrap();
                    }
                    let (after, m) = (files(&project), meta(&sessions, &id));
                    let same = after == now;
                    assert!(fs::read(&thread).unwrap() == said, "step {n} {step:?}: the thread changed");
                    // A refused call leaves the model as it is, so the check after the step finds offer, mark and note as they were.
                    let refused = match (&turn, &offer) {
                        (Some(k), Some(o)) => *k == o.turn && !o.partly,
                        (None, None) => true,
                        _ => false,
                    };
                    if refused {
                        assert!(matches!(r, Err(SessionError::Invalid(_))) && same && point() == had, "step {n} {step:?}: {r:?}");
                        met[0] += usize::from(r.is_err());
                        break 'call;
                    }
                    if let (None, Some(o)) = (&turn, &offer)
                        && !o.point
                    {
                        assert!(r.is_err() && same && m.undoable.is_none() && !m.partly, "step {n}: an undo without its point: {r:?}, {:?}", m.undoable);
                        met[1] += usize::from(r.is_err());
                        offer = None;
                        break 'call;
                    }
                    if let (None, Some(o)) = (&turn, &offer)
                        && !o.partly
                        && now != o.left
                    {
                        let edited: Vec<&str> = now.iter().filter(|(f, text)| o.left[*f] != **text).map(|(f, _)| f.to_str().unwrap()).collect();
                        assert!(matches!(&r, Err(SessionError::Files(FilesError::Changed(p))) if p.iter().map(|f| f.replace('/', std::path::MAIN_SEPARATOR_STR)).eq(edited.iter().copied())) && same && point() == had, "step {n}: an undo over edits of {edited:?}: {r:?}");
                        met[2] += usize::from(r.is_err());
                        break 'call;
                    }
                    let goal = goal.unwrap();
                    // One half done looks for no change, yet writes over nothing that neither of its two sides has.
                    if let Some(o) = offer.as_ref().filter(|o| o.partly && turn.is_none_or(|k| k == o.turn && o.point)) {
                        let sides = [&o.was, &before[o.turn as usize - 1]];
                        let lost: Vec<String> = now.iter().filter(|(f, text)| sides.iter().all(|s| s[*f] != **text)).map(|(f, _)| f.to_str().unwrap().replace('\\', "/")).collect();
                        if !lost.is_empty() {
                            assert!(matches!(&r, Err(SessionError::Files(FilesError::WouldDelete(p))) if *p == lost) && same && point() == had, "step {n} {step:?}: {r:?} for {lost:?}");
                            met[3] += 1;
                            break 'call;
                        }
                    }
                    // What must happen follows from the fault and the files alone, never from what Core says of it.
                    let again = turn.is_some_and(|k| offer.as_ref().is_some_and(|o| o.turn == k && o.partly && o.point));
                    // git may write a held file anew that holds the right text already, and fail: either end is right then.
                    let stuck = fault == Fault::File && (now[Path::new("sub/b.txt")] != goal[Path::new("sub/b.txt")] || r.is_err());
                    let moved = !same;
                    for (file, text) in &after {
                        assert!(*text == now[file] || *text == goal[file], "step {n}: {} is neither as before nor as asked", file.display());
                    }
                    let whole = !stuck && (turn.is_none() || fault != Fault::Point || again);
                    assert_eq!(r.is_ok(), whole && (turn.is_some() || fault != Fault::Point), "step {n} {step:?}: {r:?}");
                    if whole {
                        // An undo whose point cannot be removed is done all the same.
                        assert_eq!(after, goal, "step {n} {step:?}");
                        told = Some(turn.map_or(Rewound::Undone, Rewound::Turn));
                        let was = offer.take().filter(|_| again).map_or(now, |o| o.was);
                        offer = turn.map(|turn| Offer { turn, was, partly: false, left: after.clone(), point: true });
                    } else if let Some(turn) = turn {
                        assert!(stuck || same, "step {n}: a rewind that could not set its undo point changed files");
                        assert_eq!(point() != had, moved && !again, "step {n}: the undo point moves with the files");
                        if moved || again {
                            let was = offer.take().filter(|_| again).map_or(now, |o| o.was);
                            (offer, told) = (Some(Offer { turn, was, partly: true, left: after.clone(), point: true }), None);
                        }
                    } else if moved {
                        offer.as_mut().unwrap().partly = true;
                        told = None;
                    }
                }
            }
            let m = meta(&sessions, &id);
            assert_eq!((m.undoable, m.partly), (offer.as_ref().map(|o| o.turn), offer.as_ref().is_some_and(|o| o.partly)), "after step {n} {step:?}");
            assert_eq!(m.run.rewound, told, "what the agent is told after step {n} {step:?}");
            if offer.as_ref().is_some_and(|o| o.point) {
                assert!(!point().is_empty(), "offered without an undo point after step {n} {step:?}");
            }
        }
        idle(&sessions).await;
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
        met
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 10, failure_persistence: None, max_shrink_iters: 12, ..ProptestConfig::default() })]

    /// I21 (B211, B423, B432, B439, B554-B556, B561, B652): whichever rewinds and undos fail, before or half way through changing files or for the lock on the undo point, the session offers exactly the last rewind that moved the undo point, marked part way until it or its undo finishes; an undo brings back the files from before that rewind's first try, also after retries and restarts; the agent is told only of a rewind or undo that finished; a rewind to the turn on offer, an undo with none on offer and an undo over files edited since are refused and leave the files, the thread, the undo point, the offer, its mark and what the agent is told as they were; an undo whose point is gone changes no file and ends the offer.
    #[test]
    fn i21_a_failed_rewind_or_undo_stays_undoable_and_untold(steps in steps()) {
        follow(steps);
    }
}

/// I21: the same model over the orders random steps seldom give: another turn's rewind failing before its undo point stays, over one left half done; a half done rewind or undo tried again; an offer whose point is gone; each of the four refusals.
#[test]
fn i21_rewinds_over_a_half_done_one_keep_its_offer() {
    use Step::{Edit, Lose, Reopen, Rewind, Turn, Undo};
    let mut met = [0; 4];
    for steps in [
        vec![Edit, Rewind(0, Fault::None), Rewind(0, Fault::None), Edit, Undo(Fault::None), Turn, Undo(Fault::None), Turn],
        vec![Turn, Edit, Rewind(0, Fault::File), Rewind(1, Fault::Point), Undo(Fault::None)],
        vec![Turn, Edit, Rewind(0, Fault::File), Rewind(1, Fault::File), Undo(Fault::None)],
        vec![Edit, Rewind(0, Fault::File), Rewind(0, Fault::None), Undo(Fault::None)],
        vec![Edit, Rewind(0, Fault::File), Rewind(0, Fault::File), Reopen, Undo(Fault::File), Undo(Fault::None), Undo(Fault::None)],
        vec![Edit, Rewind(0, Fault::None), Lose, Undo(Fault::None), Undo(Fault::None)],
        vec![Edit, Rewind(0, Fault::None), Edit, Undo(Fault::None), Turn],
        vec![Edit, Rewind(0, Fault::File), Edit, Undo(Fault::None), Rewind(0, Fault::None), Turn],
        vec![Edit, Rewind(0, Fault::None), Turn, Edit, Rewind(1, Fault::None), Undo(Fault::Point), Turn, Turn],
    ] {
        follow(steps).iter().zip(&mut met).for_each(|(n, all)| *all += n);
    }
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
}

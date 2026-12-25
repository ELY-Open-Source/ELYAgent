//! Property tests over live sessions with the stub agent: random operation sequences against models of status, queue, revisions, folders, checkpoints, deletes and follow-ups.
mod common;

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::QueueAction;
use ely::session::{Meta, New, Note, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Status};
use futures_util::poll;
use proptest::prelude::*;
use proptest::sample::Index;
use common::{STUB, idle, workdir};

const WAIT: Duration = Duration::from_secs(30);

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, max_shrink_iters: 8, ..ProptestConfig::default() }
}

/// A fresh work directory per generated case.
fn case(name: &str) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    workdir(&format!("{name}-{}", N.fetch_add(1, Ordering::Relaxed)))
}

fn run<F: Future>(f: F) -> F::Output {
    tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap().block_on(f)
}

fn open(sessions: &Path, agents: &[(&str, &[&str])]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    for (id, args) in agents {
        let command = std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect();
        let decl = Decl { id: (*id).to_owned(), name: (*id).to_owned(), detect: STUB.to_owned(), command, main: Params::default(), worker: Params::default() };
        let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
        settings.add_custom(decl).unwrap();
        settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    }
    Sessions::open(sessions, settings).unwrap()
}

fn new(dir: &Path, agent: &str, text: &str, permission: Permission) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: agent.to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission, automation: None, remote: false }
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).expect("session listed")
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < WAIT, "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn settled(sessions: &Sessions, id: &str) -> Meta {
    until("the session settles", || meta(sessions, id).status != Status::Running).await;
    meta(sessions, id)
}

fn kinds(sessions: &Sessions, id: &str) -> Vec<Kind> {
    store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).collect()
}

fn users(kinds: &[Kind]) -> Vec<String> {
    kinds.iter().filter_map(|k| if let Kind::User { text, .. } = k { Some(text.clone()) } else { None }).collect()
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

/// A repository whose one commit holds `keep.txt`.
fn repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q"]);
    fs::write(dir.join("keep.txt"), "keep").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "init"]);
}

/// A repository whose `big.held` git hashes through the clean filter `hold` of `slow.gitconfig`, a global config, as Core's own git blanks a repository's filters: hashing it writes `.git/held` and waits for `.git/go`, here now.
fn holding(dir: &Path) {
    unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/slow.gitconfig")) };
    repo(dir);
    fs::write(dir.join(".git/go"), "").unwrap();
    fs::write(dir.join(".gitattributes"), "*.held filter=hold\n").unwrap();
    fs::write(dir.join("big.held"), "x").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "held"]);
}

/// Lets git go on when dropped, so a test that fails meanwhile still ends.
struct Held<'a>(&'a Path);

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let _ = fs::write(self.0.join(".git/go"), "");
    }
}

/// Changes `big.held`, so the next checkpoint or rewind waits until what this returns is dropped.
#[must_use]
fn hold<'a>(dir: &'a Path, text: &str) -> Held<'a> {
    for gate in ["go", "held"] {
        fs::remove_file(dir.join(".git").join(gate)).unwrap();
    }
    fs::write(dir.join("big.held"), text).unwrap();
    Held(dir)
}

async fn waits(dir: &Path) {
    until("git hashes big.held", || dir.join(".git/held").exists()).await;
}

/// Whether the agent logged the start of the prompt that asks to touch `name`.
fn reached(log: &Path, name: &str) -> bool {
    fs::read_to_string(log).unwrap().lines().any(|l| l.starts_with("start ") && l.contains(&format!("`touch {name}`")))
}

/// The names of session `id`'s checkpoint refs.
fn refs(dir: &Path, id: &str) -> Vec<String> {
    git(dir, &["for-each-ref", "--format=%(refname:lstrip=3)", &format!("refs/ely/{id}/")]).lines().map(str::to_owned).collect()
}

/// Every file under `dir` outside `.git`, with its bytes.
fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        for entry in fs::read_dir(&d).unwrap() {
            let path = entry.unwrap().path();
            if path.file_name().is_some_and(|n| n == ".git") {
                continue;
            }
            match path.is_dir() {
                true => stack.push(path),
                false => drop(out.insert(path.strip_prefix(dir).unwrap().to_owned(), fs::read(&path).unwrap())),
            }
        }
    }
    out
}

/// The Meta notes of session `id` from now on (None for its deletion), and whether any were lost.
type Published = Arc<Mutex<(Vec<Option<Meta>>, bool)>>;

fn notes(sessions: &Sessions, id: &str) -> Published {
    let mut rx = sessions.subscribe();
    let out: Published = Arc::default();
    let (seen, id) = (out.clone(), id.to_owned());
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(Note::Session { id: s, meta }) if s == id => seen.lock().unwrap().0.push(meta.map(|m| *m)),
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => seen.lock().unwrap().1 = true,
                Err(_) => return,
            }
        }
    });
    out
}

/// I09: no note was lost, each published Meta has a higher rev than the one before, and only the last note may be a deletion.
fn check_revs(published: &Published) {
    let (notes, lagged) = &*published.lock().unwrap();
    assert!(!lagged, "notes lagged");
    let revs: Vec<u64> = notes.iter().flatten().map(|m| m.rev).collect();
    assert!(revs.windows(2).all(|w| w[0] < w[1]), "revs do not grow: {revs:?}");
    assert!(notes.iter().rev().skip(1).all(Option::is_some), "a note after the deletion");
}

/// I09: once the notes catch up, the last published Meta is the one listed, as a client sees it.
async fn caught_up(sessions: &Sessions, id: &str, published: &Published) {
    let listed = meta(sessions, id);
    until("the notes catch up", || published.lock().unwrap().0.last().cloned().flatten().is_some_and(|m| m.rev >= listed.rev)).await;
    let last = published.lock().unwrap().0.last().cloned().flatten().unwrap();
    assert_eq!(serde_json::to_value(&last).unwrap(), serde_json::to_value(&listed).unwrap(), "the listed Meta was never published");
}

#[derive(Debug, Clone)]
enum Op {
    Send(bool),
    Stop,
    Edit(Index),
    Move(Index, Index),
    Cancel(Index),
    Now(Index),
    Pause(u64),
}

fn ops() -> impl Strategy<Value = Vec<Op>> {
    let op = prop_oneof![
        3 => any::<bool>().prop_map(Op::Send),
        2 => Just(Op::Stop),
        1 => any::<Index>().prop_map(Op::Edit),
        1 => (any::<Index>(), any::<Index>()).prop_map(|(i, to)| Op::Move(i, to)),
        1 => any::<Index>().prop_map(Op::Cancel),
        1 => any::<Index>().prop_map(Op::Now),
        2 => (0u64..400).prop_map(Op::Pause),
    ];
    prop::collection::vec(op, 1..9)
}

/// The queued message at `at`, if the queue holds any.
fn pick(sessions: &Sessions, id: &str, at: &Index) -> Option<(String, String, usize)> {
    let queue = meta(sessions, id).queue;
    (!queue.is_empty()).then(|| {
        let q = &queue[at.index(queue.len())];
        (q.id.clone(), q.text.clone(), queue.len())
    })
}

fn queued(meta: &Meta, item: &str) -> bool {
    meta.queue.iter().any(|q| q.id == item)
}

proptest! {
    #![proptest_config(config(8))]

    /// I06, I09, I11: under random sends, stops and queue actions a stop leaves the session not running with no message it held lost, session.json never says running after a stop, a cancelled or edited-away message never runs, every other message runs once or still waits, revs only grow, and the listed Meta is the last published.
    #[test]
    fn i06_i09_i11_sends_stops_and_queue_actions_keep_the_model(ops in ops()) {
        run(async move {
            let root = case("props-ops");
            let project = root.join("project");
            fs::create_dir(&project).unwrap();
            let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--slow", "1"])]);
            let id = sessions.create(new(&project, "stub", "SLOW m0", Permission::Auto)).unwrap().id;
            let published = notes(&sessions, &id);
            let (mut sent, mut dropped) = (vec!["SLOW m0".to_owned()], HashSet::new());
            for (i, op) in ops.into_iter().enumerate() {
                match op {
                    Op::Send(slow) => {
                        let text = if slow { format!("SLOW m{}", i + 1) } else { format!("m{}", i + 1) };
                        sessions.send(&id, text.clone(), Vec::new(), false).unwrap();
                        sent.push(text);
                    }
                    Op::Stop => {
                        let held = meta(&sessions, &id).queue;
                        sessions.stop(&id).await.unwrap();
                        let after = meta(&sessions, &id);
                        assert_ne!(after.status, Status::Running, "running after stop");
                        let ran = users(&kinds(&sessions, &id));
                        assert!(held.iter().all(|q| queued(&after, &q.id) || ran.contains(&q.text)), "stop lost a queued message: {held:?} -> {:?}", after.queue);
                        let disk: serde_json::Value = serde_json::from_slice(&fs::read(root.join("data").join("sessions").join(&id).join("session.json")).unwrap()).unwrap();
                        assert!(disk["status"] != "running" && disk.get("pending").is_none(), "session.json after stop: {disk}");
                    }
                    Op::Edit(at) => if let Some((item, old, _)) = pick(&sessions, &id, &at) {
                        let text = format!("e{}", i + 1);
                        match sessions.queue(&id, &item, QueueAction::Edit { text: text.clone() }, false).await {
                            Ok(m) => {
                                assert!(m.queue.iter().any(|q| q.id == item && q.text == text), "edit not applied");
                                dropped.insert(old);
                                sent.push(text);
                            }
                            Err(e) => assert!(!queued(&meta(&sessions, &id), &item), "edit of a waiting message failed: {e}"),
                        }
                    }
                    Op::Move(at, to) => if let Some((item, _, len)) = pick(&sessions, &id, &at) {
                        let to = to.index(len);
                        match sessions.queue(&id, &item, QueueAction::Move { to: to as u32 }, false).await {
                            Ok(m) => assert_eq!(m.queue.iter().position(|q| q.id == item), Some(to), "move not applied"),
                            Err(e) => assert!(!queued(&meta(&sessions, &id), &item), "move of a waiting message failed: {e}"),
                        }
                    }
                    Op::Cancel(at) => if let Some((item, text, _)) = pick(&sessions, &id, &at) {
                        match sessions.queue(&id, &item, QueueAction::Cancel, false).await {
                            Ok(m) => {
                                assert!(!queued(&m, &item), "cancel not applied");
                                dropped.insert(text);
                            }
                            Err(e) => assert!(!queued(&meta(&sessions, &id), &item), "cancel of a waiting message failed: {e}"),
                        }
                    }
                    Op::Now(at) => if let Some((item, text, _)) = pick(&sessions, &id, &at) {
                        let result = sessions.queue(&id, &item, QueueAction::Send, false).await;
                        assert!(!queued(&meta(&sessions, &id), &item), "send now left the message queued: {result:?}");
                        assert!(users(&kinds(&sessions, &id)).contains(&text), "send now did not start the message: {result:?}");
                    }
                    Op::Pause(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                }
            }
            let last = settled(&sessions, &id).await;
            caught_up(&sessions, &id, &published).await;
            let ran = users(&kinds(&sessions, &id));
            assert_eq!(ran.iter().collect::<HashSet<_>>().len(), ran.len(), "a message ran twice: {ran:?}");
            for text in &sent {
                let (did, waits) = (ran.contains(text), last.queue.iter().any(|q| &q.text == text));
                match dropped.contains(text) {
                    true => assert!(!did && !waits, "{text} was cancelled or edited away but ran {did} or waits {waits}"),
                    false => assert!(did ^ waits, "{text} ran {did}, waits {waits}"),
                }
            }
            sessions.delete(&id).await.unwrap();
            until("the deletion note", || published.lock().unwrap().0.last().is_some_and(Option::is_none)).await;
            check_revs(&published);
            drop(sessions);
            fs::remove_dir_all(&root).unwrap();
        });
    }
}

#[derive(Debug, Clone)]
enum Cp {
    Touch,
    Stopped,
    Lock,
    Edit,
    Rewind(Index),
    Undo,
}

fn cps() -> impl Strategy<Value = Vec<Cp>> {
    let cp = prop_oneof![
        3 => Just(Cp::Touch),
        2 => Just(Cp::Stopped),
        1 => Just(Cp::Lock),
        1 => Just(Cp::Edit),
        3 => any::<Index>().prop_map(Cp::Rewind),
        2 => Just(Cp::Undo),
    ];
    prop::collection::vec(cp, 1..7)
}

proptest! {
    #![proptest_config(config(6))]

    /// I21 (V04, V10): every started turn k has ref k, also when stopped at once or after killed gits left private indexes and locks, and its diff opens; no private index stays after the work; rewind(k) brings back the files from before turn k, undo the files from before the rewind and keeps new files the rewind did not bring, and undoable is set only between a rewind and the next undo or prompt the agent received, by the agent's own log.
    #[test]
    fn i21_every_turn_has_a_checkpoint_and_rewinds_restore_it(cps in cps()) {
        run(async move {
            let root = case("props-checkpoints");
            let project = root.join("repo");
            repo(&project);
            let log = root.join("agent.log");
            let logged = log.to_string_lossy().into_owned();
            let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--touch", "--log", &logged])]);
            let mut before = vec![files(&project)];
            let id = sessions.create(new(&project, "stub", "`touch f0`", Permission::Auto)).unwrap().id;
            settled(&sessions, &id).await;
            let mut undo = None;
            for (i, cp) in cps.into_iter().enumerate() {
                let m = meta(&sessions, &id);
                let was = m.undoable;
                match cp.clone() {
                    Cp::Touch | Cp::Lock | Cp::Stopped => {
                        if matches!(cp, Cp::Lock) {
                            for left in ["checkpoint.index", "checkpoint.2.index.lock", "checkpoint.dead.index", "checkpoint.dead.index.lock"] {
                                fs::write(root.join("data").join("sessions").join(&id).join(left), "").unwrap();
                            }
                        }
                        before.push(files(&project));
                        sessions.send(&id, format!("`touch f{}`", i + 1), Vec::new(), false).unwrap();
                        if matches!(cp, Cp::Stopped) {
                            sessions.stop(&id).await.unwrap();
                        }
                    }
                    Cp::Edit => fs::write(project.join(format!("u{i}.txt")), format!("user {i}")).unwrap(),
                    Cp::Rewind(at) => {
                        let k = 1 + at.index(m.run.turns as usize);
                        let pre = files(&project);
                        if m.undoable == Some(k as u64) {
                            let again = sessions.rewind(&id, Some(k as u64)).await;
                            assert!(matches!(again, Err(SessionError::Invalid(_))), "a second rewind of turn {k}: {again:?}");
                            assert_eq!(files(&project), pre, "a refused rewind moved files");
                            continue;
                        }
                        sessions.rewind(&id, Some(k as u64)).await.unwrap();
                        assert_eq!(files(&project), before[k - 1], "rewind to turn {k}");
                        assert_eq!(meta(&sessions, &id).undoable, Some(k as u64));
                        undo = Some((pre, k));
                    }
                    Cp::Undo => if let Some((pre, k)) = undo.take() {
                        assert!(m.undoable.is_some());
                        let mut want = pre;
                        let added: Vec<_> = files(&project).into_iter().filter(|(p, _)| !want.contains_key(p) && !before[k - 1].contains_key(p)).collect();
                        want.extend(added);
                        sessions.rewind(&id, None).await.unwrap();
                        assert_eq!(files(&project), want, "undo keeps files the rewind did not bring");
                        assert_eq!(meta(&sessions, &id).undoable, None);
                    }
                }
                let m = settled(&sessions, &id).await;
                assert_eq!(m.run.turns as usize, before.len());
                if matches!(cp, Cp::Touch | Cp::Lock | Cp::Stopped) {
                    let got = reached(&log, &format!("f{}", i + 1));
                    assert!(got || matches!(cp, Cp::Stopped), "the agent never got the prompt of {cp:?}");
                    assert_eq!(m.undoable, if got { None } else { was }, "undoable after {cp:?}, prompt received {got}");
                    if got {
                        undo = None;
                    }
                }
                let names = refs(&project, &id);
                for k in 1..=m.run.turns {
                    assert!(names.contains(&k.to_string()), "turn {k} has no checkpoint: {names:?}");
                    sessions.turn_diff(&id, k).await.unwrap();
                }
                let home = fs::read_dir(root.join("data").join("sessions").join(&id)).unwrap();
                let left: Vec<String> = home.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("checkpoint.") && n != "checkpoint.2.index").collect();
                assert!(left.is_empty(), "private indexes left after {cp:?}: {left:?}");
            }
            sessions.delete(&id).await.unwrap();
            assert!(refs(&project, &id).is_empty(), "refs left after delete");
            drop(sessions);
            fs::remove_dir_all(&root).unwrap();
        });
    }
}

/// I21 (V04, V10), over stop and a delete that then fails: a turn of a cold session ended while its checkpoint waits behind a diff held in git still takes it before the stop or delete returns, private indexes killed gits left are gone, and the rewind before it stays undoable, as its prompt never reached the agent.
#[tokio::test(flavor = "multi_thread")]
async fn i21_a_turn_ended_while_its_checkpoint_waits_still_takes_it() {
    let mut wrong = Vec::new();
    for delete in [false, true] {
        let root = case("props-waiting-checkpoint");
        let project = root.join("repo");
        holding(&project);
        let data = root.join("data").join("sessions");
        let sessions = open(&data, &[("stub", &[])]);
        let id = sessions.create(new(&project, "stub", "hi", Permission::Auto)).unwrap().id;
        settled(&sessions, &id).await;
        idle(&sessions).await;
        drop(sessions);
        fs::write(project.join("u.txt"), "user").unwrap();
        let sessions = open(&data, &[("stub", &[])]);
        sessions.rewind(&id, Some(1)).await.unwrap();
        assert!(!project.join("u.txt").exists(), "the rewind kept u.txt");
        for left in ["checkpoint.index", "checkpoint.2.index.lock", "checkpoint.dead.index", "checkpoint.dead.index.lock"] {
            fs::write(data.join(&id).join(left), "").unwrap();
        }
        let held = hold(&project, "changed");
        let (s, owned) = (sessions.clone(), id.clone());
        let diff = tokio::spawn(async move { s.turn_diff(&owned, 1).await.map(drop) });
        waits(&project).await;
        sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let behind = !diff.is_finished();
        // Let go only once the stop or delete is under way.
        let go = async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            drop(held);
        };
        let end = async { match delete {
            false => sessions.stop(&id).await,
            true => {
                let release = inject(Fault::Refs, &data.join(&id), &project, &id);
                let failed = sessions.delete(&id).await;
                release();
                match failed {
                    Ok(()) => Err(SessionError::Invalid("the delete did not fail".to_owned())),
                    Err(_) => Ok(()),
                }
            }
        } };
        let (ended, ()) = tokio::join!(end, go);
        let names = refs(&project, &id);
        let first = sessions.turn_diff(&id, 1).await.map(drop);
        let left: Vec<String> = fs::read_dir(data.join(&id)).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("checkpoint.") && n != "checkpoint.2.index").collect();
        let undoable = meta(&sessions, &id).undoable;
        let edited = matches!(sessions.rewind(&id, None).await, Err(SessionError::Files(ely::files::FilesError::Changed(p))) if p == ["big.held"]);
        fs::write(project.join("big.held"), "x").unwrap();
        let undone = sessions.rewind(&id, None).await.map(|()| project.join("u.txt").exists());
        if !behind || !edited || ended.is_err() || !names.contains(&"2".to_owned()) || first.is_err() || !left.is_empty() || undoable != Some(1) || !matches!(undone, Ok(true)) {
            wrong.push(format!("delete {delete}: behind the diff {behind}, undo over the edited big.held refused {edited}, ended {ended:?}, refs {names:?}, turn 1 diff {first:?}, private indexes {left:?}, undoable {undoable:?}, undo brought u.txt back {undone:?}"));
        }
        diff.await.unwrap().unwrap();
        sessions.delete(&id).await.unwrap();
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// I21 (V04): a cold session stopped while its checkpoint's git work runs and then fails (ref 2 locked) returns, leaves turn 2 without a ref and does not hold later turns back.
#[tokio::test(flavor = "multi_thread")]
async fn i21_a_checkpoint_failing_while_its_turn_stops_leaves_only_that_turn_without_a_ref() {
    let root = workdir("props-failed-checkpoint");
    let project = root.join("repo");
    holding(&project);
    let data = root.join("data").join("sessions");
    let sessions = open(&data, &[("stub", &[])]);
    let id = sessions.create(new(&project, "stub", "hi", Permission::Auto)).unwrap().id;
    settled(&sessions, &id).await;
    idle(&sessions).await;
    drop(sessions);
    let lock = project.join(".git").join("refs").join("ely").join(&id).join("2.lock");
    fs::write(&lock, "").unwrap();
    let sessions = open(&data, &[("stub", &[])]);
    let held = hold(&project, "changed");
    sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
    waits(&project).await;
    let mut stop = Box::pin(sessions.stop(&id));
    assert!(poll!(&mut stop).is_pending(), "the stop waits for the checkpoint");
    drop(held);
    stop.await.unwrap();
    let names = refs(&project, &id);
    let diffs = [sessions.turn_diff(&id, 1).await.map(drop), sessions.turn_diff(&id, 2).await.map(drop)];
    fs::remove_file(&lock).unwrap();
    sessions.send(&id, "again".into(), Vec::new(), false).unwrap();
    let m = settled(&sessions, &id).await;
    let later = (refs(&project, &id), sessions.turn_diff(&id, 3).await.map(drop));
    sessions.delete(&id).await.unwrap();
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(names, ["1"], "refs after the failed checkpoint");
    assert!(diffs.iter().all(|d| matches!(d, Err(SessionError::Files(ely::files::FilesError::NoCheckpoint(_))))), "{diffs:?}");
    assert_eq!(m.run.turns, 3);
    assert!(later.0.contains(&"3".to_owned()) && later.1.is_ok(), "turn 3: refs {:?}, diff {:?}", later.0, later.1);
}

/// I08 (V16), exhaustive over folder relations while A runs a turn: B's turn is refused only in A's folder, B's rewind and git write also in a folder containing A's or inside it, never in a sibling whose name A's extends, and each one not refused succeeds.
#[tokio::test(flavor = "multi_thread")]
async fn i08_nested_folders_refuse_rewinds_and_git_writes() {
    let root = workdir("props-nested");
    let top = root.join("repo");
    repo(&top);
    let a_dir = top.join("s");
    let dirs = [("same", a_dir.clone()), ("parent", top.clone()), ("child", a_dir.join("t")), ("prefix", top.join("s2")), ("sibling", top.join("x"))];
    for (_, d) in &dirs {
        fs::create_dir_all(d).unwrap();
    }
    let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--slow", "30"])]);
    let mut bs = Vec::new();
    for (name, d) in &dirs {
        let id = sessions.create(new(d, "stub", "hi", Permission::Auto)).unwrap().id;
        settled(&sessions, &id).await;
        bs.push((*name, id));
    }
    let a = sessions.create(new(&a_dir, "stub", "SLOW a", Permission::Auto)).unwrap().id;
    let mut wrong = Vec::new();
    for (name, b) in &bs {
        let near = matches!(*name, "same" | "parent" | "child");
        let rewind = sessions.rewind(b, Some(1)).await;
        let write = sessions.git_check(b, true).map(drop);
        let turn = sessions.send(b, "again".into(), Vec::new(), false);
        if turn.is_ok() {
            settled(&sessions, b).await;
        }
        for (what, result, refused) in [("rewind", &rewind, near), ("git write", &write, near), ("turn", &turn, *name == "same")] {
            let right = match result {
                Ok(()) => !refused,
                Err(SessionError::DirBusy { session, .. }) => refused && *session == a,
                Err(_) => false,
            };
            if !right {
                wrong.push(format!("{name} {what}: {result:?}"));
            }
        }
    }
    sessions.stop(&a).await.unwrap();
    for id in bs.iter().map(|(_, id)| id).chain([&a]) {
        sessions.delete(id).await.unwrap();
    }
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// I07 (V13, V94): Core does not close while a rewind, a delete (also once its session left memory) or a `session.git` call (also once its session is deleted) runs, closes once all is idle, and then starts no turn, rewind, delete or `session.git` work; calls that pass their other checks fail with Closing, a session inside the data directory fails its rewind and `session.git` earlier, and the files of both folders and the metadata of both sessions stay as they were.
#[tokio::test(flavor = "multi_thread")]
async fn i07_close_waits_for_rewinds_deletes_and_git_calls_and_then_refuses_them() {
    let root = workdir("props-close");
    let project = root.join("repo");
    holding(&project);
    let inside = root.join("data").join("inside");
    fs::create_dir_all(&inside).unwrap();
    let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--touch"]), ("linger", &["--linger", "5"])]);
    let id = sessions.create(new(&project, "stub", "`touch a`", Permission::Auto)).unwrap().id;
    settled(&sessions, &id).await;
    let mut more = Vec::new();
    for (agent, dir) in [("stub", &project), ("linger", &project), ("linger", &project), ("stub", &inside)] {
        let made = sessions.create(new(dir, agent, "hi", Permission::Auto)).unwrap().id;
        settled(&sessions, &made).await;
        more.push(made);
    }
    let [other, gone, lingering, kept] = <[String; 4]>::try_from(more).unwrap();
    let task = |f: fn(Arc<Sessions>, String) -> tokio::task::JoinHandle<Result<(), SessionError>>| f(sessions.clone(), id.clone());
    let held = hold(&project, "changed");
    let rewinding = task(|s, id| tokio::spawn(async move { s.rewind(&id, Some(1)).await }));
    waits(&project).await;
    let during_rewind = sessions.close_if_idle();
    drop(held);
    rewinding.await.unwrap().unwrap();
    let held = hold(&project, "changed again");
    let diff = task(|s, id| tokio::spawn(async move { s.turn_diff(&id, 1).await.map(drop) }));
    waits(&project).await;
    let mut deleting = Box::pin(sessions.delete(&id));
    assert!(poll!(&mut deleting).is_pending(), "the delete waits for the diff");
    let during_delete = sessions.close_if_idle();
    drop(held);
    diff.await.unwrap().unwrap();
    deleting.await.unwrap();
    let held = sessions.git_check(&other, false).unwrap();
    let during_git = sessions.close_if_idle();
    drop(held);
    let in_flight = sessions.git_check(&gone, false).unwrap();
    sessions.delete(&gone).await.unwrap();
    let git_after_delete = sessions.close_if_idle();
    drop(in_flight);
    let published = notes(&sessions, &lingering);
    let (s, l) = (sessions.clone(), lingering.clone());
    let erasing = tokio::spawn(async move { s.delete(&l).await });
    until("the deletion note", || published.lock().unwrap().0.last().is_some_and(Option::is_none)).await;
    let during_erase = sessions.close_if_idle();
    erasing.await.unwrap().unwrap();
    idle(&sessions).await;
    let closed = sessions.close_if_idle();
    let snapshot = || (files(&project), files(&inside), sessions.list().len(), [meta(&sessions, &other), meta(&sessions, &kept)]);
    let before = snapshot();
    let refused = [sessions.send(&other, "x".into(), Vec::new(), false), sessions.rewind(&other, Some(1)).await, sessions.delete(&other).await, sessions.git_check(&other, false).map(drop)];
    let inside_refused = [sessions.send(&kept, "x".into(), Vec::new(), false), sessions.rewind(&kept, Some(1)).await, sessions.delete(&kept).await, sessions.git_spot(&kept).map(drop)];
    let unchanged = snapshot() == before;
    drop(sessions);
    let reopened = open(&root.join("data").join("sessions"), &[("stub", &[])]);
    reopened.delete(&other).await.unwrap();
    reopened.delete(&kept).await.unwrap();
    drop(reopened);
    fs::remove_dir_all(&root).unwrap();
    assert!(
        !during_rewind && !during_delete && !during_git && !git_after_delete && !during_erase && closed,
        "closed during rewind {during_rewind}, delete {during_delete}, git {during_git}, git after its delete {git_after_delete}, delete out of memory {during_erase}; closed idle {closed}"
    );
    assert!(refused.iter().all(|r| matches!(r, Err(SessionError::Closing))), "{refused:?}");
    let [send, rewind, delete, spot] = &inside_refused;
    assert!(
        matches!((send, delete), (Err(SessionError::Closing), Err(SessionError::Closing))) && rewind.is_err() && spot.is_err(),
        "a session inside the data directory after closing: {inside_refused:?}"
    );
    assert!(unchanged, "a call after closing started work");
}

#[derive(Debug, Clone, Copy)]
enum Fault {
    None,
    Meta,
    Refs,
}

/// Makes the delete of session `id` fail where `fault` says; the returned call removes the fault.
fn inject(fault: Fault, home: &Path, project: &Path, id: &str) -> Box<dyn FnOnce()> {
    match fault {
        Fault::None => Box::new(|| {}),
        Fault::Meta => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                let held = fs::OpenOptions::new().read(true).share_mode(1).open(home.join("session.json")).unwrap();
                Box::new(move || drop(held))
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(home, fs::Permissions::from_mode(0o555)).unwrap();
                let home = home.to_owned();
                Box::new(move || fs::set_permissions(&home, fs::Permissions::from_mode(0o755)).unwrap())
            }
        }
        Fault::Refs => {
            let lock = project.join(".git").join("refs").join("ely").join(id).join("1.lock");
            fs::write(&lock, "").unwrap();
            Box::new(move || fs::remove_file(&lock).unwrap())
        }
    }
}

/// I05: a delete of an idle session dropped after its first poll has spawned the removal, which still removes the session and its refs.
#[tokio::test(flavor = "multi_thread")]
async fn i05_a_delete_dropped_after_its_removal_started_still_ends() {
    let root = workdir("props-dropped-delete");
    let project = root.join("repo");
    repo(&project);
    let data = root.join("data").join("sessions");
    let sessions = open(&data, &[("stub", &[])]);
    let id = sessions.create(new(&project, "stub", "hi", Permission::Auto)).unwrap().id;
    settled(&sessions, &id).await;
    idle(&sessions).await;
    let pending = {
        let mut delete = std::pin::pin!(sessions.delete(&id));
        std::future::poll_fn(|cx| Poll::Ready(delete.as_mut().poll(cx).is_pending())).await
    };
    until("the dropped delete removes the session", || !data.join(&id).exists()).await;
    let listed = sessions.list().iter().any(|m| m.id == id);
    let left = refs(&project, &id);
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(pending, "the delete finished in its first poll");
    assert!(!listed && left.is_empty(), "listed {listed}, refs {left:?}");
}

/// I05 (V12), exhaustive over where a delete fails: a failed delete keeps the session listed with session.json and its checkpoints, a new message runs and stops, and a delete after the fault is gone removes the home and every ref.
#[tokio::test(flavor = "multi_thread")]
async fn i05_a_failed_delete_keeps_the_whole_session() {
    let mut wrong = Vec::new();
    for fault in [Fault::None, Fault::Meta, Fault::Refs] {
        let root = case("props-delete");
        let project = root.join("repo");
        repo(&project);
        let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--touch", "--slow", "30"])]);
        let id = sessions.create(new(&project, "stub", "`touch a`", Permission::Auto)).unwrap().id;
        settled(&sessions, &id).await;
        let home = root.join("data").join("sessions").join(&id);
        let release = inject(fault, &home, &project, &id);
        let failed = sessions.delete(&id).await;
        release();
        if !matches!(fault, Fault::None) {
            let kept = (failed.is_err(), home.join("session.json").is_file(), refs(&project, &id), sessions.turn_diff(&id, 1).await.map(drop));
            if !(kept.0 && kept.1 && kept.2 == ["1"] && kept.3.is_ok()) {
                wrong.push(format!("{fault:?}: {kept:?}"));
            }
            sessions.send(&id, "SLOW b".into(), Vec::new(), false).unwrap();
            until("the new turn runs", || meta(&sessions, &id).status == Status::Running).await;
            sessions.stop(&id).await.unwrap();
            sessions.delete(&id).await.unwrap();
        }
        if home.exists() || !refs(&project, &id).is_empty() {
            wrong.push(format!("{fault:?}: home or refs left after delete"));
        }
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// I09 (V14), exhaustive over how a pending permission request closes: allow, reject or stop publishes a Meta without it while the turn still runs, revs grow, and the listed Meta is the last published.
#[tokio::test(flavor = "multi_thread")]
async fn i09_a_closed_permission_request_is_published_at_once() {
    let mut wrong = Vec::new();
    for answer in ["allow", "reject", "stop"] {
        let root = case("props-permit");
        let project = root.join("project");
        fs::create_dir(&project).unwrap();
        let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--touch"])]);
        let id = sessions.create(new(&project, "stub", "`touch f`", Permission::Ask)).unwrap().id;
        let published = notes(&sessions, &id);
        until("the request waits", || !meta(&sessions, &id).permits.is_empty()).await;
        let ask = meta(&sessions, &id).permits[0].clone();
        let mark = published.lock().unwrap().0.len();
        match answer {
            "stop" => sessions.stop(&id).await.unwrap(),
            option => drop(sessions.permit(&id, &ask, option, &[]).unwrap()),
        }
        settled(&sessions, &id).await;
        caught_up(&sessions, &id, &published).await;
        let first = published.lock().unwrap().0[mark..].iter().flatten().find(|m| m.permits.is_empty()).cloned();
        if first.as_ref().is_none_or(|m| m.status != Status::Running) {
            wrong.push(format!("{answer}: first Meta without the request {:?}", first.map(|m| (m.status, m.rev))));
        }
        sessions.delete(&id).await.unwrap();
        until("the deletion note", || published.lock().unwrap().0.last().is_some_and(Option::is_none)).await;
        check_revs(&published);
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

proptest! {
    #![proptest_config(config(4))]

    /// I20: follow-ups asked at random moments around main turns and stops never write the main thread, reach the agent one at a time in the order asked (its log shows each answered before the next starts), and all end in bounded time.
    #[test]
    fn i20_followups_stay_out_of_the_main_thread_and_answer_in_order(first in 0u64..300, steps in prop::collection::vec((0u8..3, 0u64..300), 0..5), at in any::<Index>()) {
        let mut steps = steps;
        steps.insert(at.index(steps.len() + 1), (0, first));
        run(async move {
            let root = case("props-followup");
            let project = root.join("project");
            fs::create_dir(&project).unwrap();
            let log = root.join("agent.log");
            let sessions = open(&root.join("data").join("sessions"), &[("stub", &["--fork", "--slow-fork", "--delay", "1", "--slow", "2", "--log", log.to_str().unwrap()])]);
            let id = sessions.create(new(&project, "stub", "hi", Permission::Auto)).unwrap().id;
            settled(&sessions, &id).await;
            let mut asked = Vec::new();
            for (i, (kind, pause)) in steps.into_iter().enumerate() {
                match kind {
                    0 => {
                        let (s, id) = (sessions.clone(), id.clone());
                        let mut ask = Box::pin(async move { s.followup(&id, format!("qq{i}x"), Vec::new()).await });
                        let early = std::future::poll_fn(|cx| Poll::Ready(ask.as_mut().poll(cx).is_ready())).await;
                        assert!(!early, "follow-up qq{i}x ended before it was queued");
                        asked.push((i, tokio::spawn(ask)));
                    }
                    1 => sessions.send(&id, format!("SLOW m{i}"), Vec::new(), false).unwrap(),
                    _ => sessions.stop(&id).await.unwrap(),
                }
                tokio::time::sleep(Duration::from_millis(pause)).await;
            }
            for (i, task) in asked.iter_mut() {
                let answer = tokio::time::timeout(WAIT, task).await.expect("follow-up never ended").unwrap().unwrap();
                assert!(answer.text.contains(&format!("qq{i}x")), "answer to qq{i}x: {}", answer.text);
            }
            settled(&sessions, &id).await;
            let seen: Vec<String> = fs::read_to_string(&log).unwrap().lines().filter(|l| l.contains("qq")).map(str::to_owned).collect();
            let order: Vec<String> = asked.iter().flat_map(|(i, _)| [format!("start stub: qq{i}x"), format!("end stub: qq{i}x")]).collect();
            assert_eq!(seen, order, "the agent did not get the follow-ups one at a time in ask order");
            let main = format!("{:?}", kinds(&sessions, &id));
            assert!(!main.contains("qq"), "a follow-up reached the main thread: {main}");
            sessions.delete(&id).await.unwrap();
            drop(sessions);
            fs::remove_dir_all(&root).unwrap();
        });
    }
}

proptest! {
    #![proptest_config(config(4))]

    /// I15: after one slow consult per role, consults of one role start in the order they were asked, at most 3 Worker turns of a session run at once, and every accepted ticket gets exactly one reply.
    #[test]
    fn i15_workers_take_consults_in_order_three_at_a_time(asks in prop::collection::vec((0usize..4, any::<bool>()), 0..8)) {
        let asks: Vec<(usize, bool)> = (0..4).map(|r| (r, true)).chain(asks).collect();
        run(async move {
            use ely::protocol::Role;
            use ely::session::{Asked, Swarm};
            let root = case("props-swarm");
            let project = root.join("project");
            fs::create_dir(&project).unwrap();
            let log = root.join("workers.log");
            let log_arg = log.to_string_lossy().into_owned();
            let mut settings = Settings::default();
            for (id, args) in [("main", vec!["--delay", "60"]), ("w", vec!["--slow", "1", "--log", &log_arg])] {
                let command = std::iter::once(STUB).chain(args).map(str::to_owned).collect();
                let decl = Decl { id: id.to_owned(), name: id.to_owned(), detect: STUB.to_owned(), command, main: Params::default(), worker: Params::default() };
                let found = Found { id: id.to_owned(), path: STUB.into(), version: Ok("stub".to_owned()) };
                settings.add_custom(decl.clone()).unwrap();
                settings.set_checks(&decl, ely::check::ITEMS.into_iter().map(|i| (i, ely::check::Outcome::Pass)).collect());
                settings.set_agent(id, true, std::slice::from_ref(&found)).unwrap();
            }
            let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
            let roles = ["r0", "r1", "r2", "r3"];
            let workers = roles.iter().map(|r| Role { name: (*r).to_owned(), agent: "w".to_owned(), model: None, level: None }).collect();
            let created = sessions.create(New { swarm: Some(Swarm { workflow: "wf".into(), workers, prompt: "P\n".into() }), ..new(&project, "main", "go", Permission::Auto) }).unwrap();
            let mut tickets = Vec::new();
            for (i, (role, slow)) in asks.iter().enumerate() {
                let ticket = format!("{i:032x}");
                let message = format!("{}q{i}r{role}", if *slow { "SLOW " } else { "" });
                sessions.ask(None, &project, roles[*role], &ticket, message).unwrap();
                tickets.push(ticket);
            }
            for (i, ticket) in tickets.iter().enumerate() {
                match sessions.wait(ticket, Duration::from_secs(60)).await {
                    Ok(Asked::Reply(r)) => assert!(r.contains(&format!("q{i}r")), "ticket {i} got {r:?}"),
                    Ok(Asked::Pending(_)) => panic!("ticket {i} still pending"),
                    Err(e) => panic!("ticket {i}: {e:?}"),
                }
            }
            sessions.stop(&created.id).await.unwrap();
            let lines = fs::read_to_string(&log).unwrap();
            let (mut running, mut most, mut started) = (0i32, 0i32, Vec::new());
            for line in lines.lines() {
                let Some(q) = line.split_whitespace().find_map(|w| w.strip_prefix('q')) else { continue };
                let (n, role) = q.split_once('r').map(|(n, r)| (n.parse::<usize>().unwrap(), r.parse::<usize>().unwrap())).unwrap();
                match line.split_whitespace().next() {
                    Some("start") => (running, started) = (running + 1, [started, vec![(role, n)]].concat()),
                    Some("end") => running -= 1,
                    other => panic!("log line {other:?}"),
                }
                most = most.max(running);
            }
            assert!(most <= 3, "{most} Worker turns at once:\n{lines}");
            assert_eq!(started.len(), asks.len(), "each consult starts once:\n{lines}");
            for role in 0..4 {
                let order: Vec<usize> = started.iter().filter(|(r, _)| *r == role).map(|(_, n)| *n).collect();
                let asked: Vec<usize> = asks.iter().enumerate().filter(|(_, (r, _))| *r == role).map(|(i, _)| i).collect();
                assert_eq!(order, asked, "role r{role} took its consults out of order:\n{lines}");
            }
            idle(&sessions).await;
            fs::remove_dir_all(&root).unwrap();
        });
    }
}

/// A Goal switch: on, off, or replace.
#[derive(Debug, Clone, Copy)]
enum Toggle {
    On,
    Off,
    Replace,
}

fn toggle() -> impl Strategy<Value = Toggle> {
    prop_oneof![Just(Toggle::On), Just(Toggle::Off), Just(Toggle::Replace)]
}

/// Applies `t` during a turn: replace is refused, the others bump the generation when they change the state.
fn switch(sessions: &Sessions, id: &str, t: Toggle, on: &mut bool, generation: &mut u32) -> Result<(), String> {
    let got = sessions.set_goal(id, !matches!(t, Toggle::Off), matches!(t, Toggle::Replace), None);
    match (t, got) {
        (Toggle::Replace, Err(SessionError::Running(_))) => Ok(()),
        (Toggle::On | Toggle::Off, Ok(_)) => {
            let want = matches!(t, Toggle::On);
            if *on != want {
                (*on, *generation) = (want, *generation + 1);
            }
            Ok(())
        }
        (t, got) => Err(format!("{t:?} during a turn gave {got:?}")),
    }
}

proptest! {
    #![proptest_config(config(8))]

    /// I13: around a turn, the prompt carries the Goal brief iff Goal is on when it goes out; ely tasks registers only for a Goal session whose running turn carried the current brief; the next prompt carries a brief only if the running turn did not carry the current one; replace is refused while the turn runs.
    #[test]
    fn i13_goal_switches_around_a_turn_reach_the_agent_as_the_model_says(start in any::<bool>(), connecting in prop::collection::vec(toggle(), 0..4), running in prop::collection::vec(toggle(), 0..4)) {
        run(async move {
            let root = case("props-goal-switches");
            let (project, gate) = (root.join("project"), root.join("gate"));
            fs::create_dir_all(&project).unwrap();
            fs::create_dir_all(&gate).unwrap();
            fs::write(project.join("T.md"), "- [ ] one\n").unwrap();
            let g = gate.to_string_lossy().into_owned();
            let sessions = open(&root.join("sessions"), &[("gated", &["--new-gate", &g, "--ack", "--slow", "1"])]);
            let id = sessions.create(New { goal: start, ..new(&project, "gated", "SLOW first", Permission::Auto) }).unwrap().id;
            until("the agent opens its session", || gate.join("new").exists()).await;
            let (mut on, mut generation, mut wrong) = (start, 0u32, Vec::new());
            for t in &connecting {
                wrong.extend(switch(&sessions, &id, *t, &mut on, &mut generation).err());
                wrong.extend(sessions.register(None, &project, Path::new("T.md")).ok().map(|_| "ely tasks registered before the prompt went out".to_owned()));
            }
            let (sent_on, sent) = (on, generation);
            fs::write(gate.join("release"), "").unwrap();
            until("the prompt goes out", || kinds(&sessions, &id).contains(&Kind::Text { text: "stub: started".into() })).await;
            for t in &running {
                wrong.extend(switch(&sessions, &id, *t, &mut on, &mut generation).err());
            }
            let registered = sessions.register(None, &project, Path::new("T.md")).is_ok();
            let want = if on { Status::Stuck } else { Status::Waiting };
            until("the session settles", || meta(&sessions, &id).status == want && !kinds(&sessions, &id).is_empty()).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            let texts: Vec<String> = kinds(&sessions, &id).into_iter().filter_map(|k| if let Kind::Text { text } = k { Some(text) } else { None }).filter(|t| t != "stub: started").collect();
            let briefed: Vec<bool> = texts.iter().map(|t| t.contains("Goal mode is enabled.")).collect();
            let pending = on && !(sent == generation && sent_on);
            if registered != (on && sent_on && sent == generation) {
                wrong.push(format!("ely tasks during the turn registered: {registered}"));
            }
            if meta(&sessions, &id).status != want || briefed.first() != Some(&sent_on) || (on && briefed.get(1) != Some(&pending)) || (!on && texts.len() != 1) || briefed.iter().skip(2).any(|b| *b) {
                wrong.push(format!("status {:?}, texts {texts:?}, want first brief {sent_on}, second {pending}", meta(&sessions, &id).status));
            }
            sessions.delete(&id).await.unwrap();
            idle(&sessions).await;
            drop(sessions);
            fs::remove_dir_all(&root).unwrap();
            assert!(wrong.is_empty(), "start {start}, connecting {connecting:?}, running {running:?}: {wrong:#?}");
        });
    }
}

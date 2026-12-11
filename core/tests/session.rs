mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::task::Poll;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::ErrorKind;
use ely::session::{Meta, New, SessionError, Sessions};
use ely::store::{self, Kind, Status, Thread};
use common::{STUB, workdir};

fn stub(id: &str, args: &[&str]) -> Decl {
    Decl {
        id: id.to_owned(),
        name: id.to_owned(),
        detect: STUB.to_owned(),
        command: std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect(),
        main: Params::default(),
        worker: Params::default(),
    }
}

/// Settings with these custom agents declared and enabled.
fn enabled(decls: Vec<Decl>) -> Settings {
    let mut settings = Settings::default();
    for decl in decls {
        let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
        settings.add_custom(decl).unwrap();
        settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    }
    settings
}

fn new(dir: &Path, agent: &str, text: &str) -> New {
    New { dir: dir.to_owned(), agent: agent.to_owned(), model: None, level: None, text: text.to_owned(), swarm: None }
}

fn status(sessions: &Sessions, id: &str) -> Status {
    sessions.list().into_iter().find(|m| m.id == id).map(|m| m.status).expect("session listed")
}

async fn wait_for(sessions: &Sessions, id: &str, want: Status) {
    let start = Instant::now();
    while status(sessions, id) != want {
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} stayed {:?}, want {want:?}", status(sessions, id));
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn kinds(sessions: &Sessions, id: &str) -> Vec<Kind> {
    store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap().into_iter().map(|e| e.kind).collect()
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[tokio::test]
async fn one_message_runs_one_turn_without_workers_then_waits() {
    let root = workdir("session-one");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--crash-on", "2"])])).unwrap();
    let meta = sessions.create(new(&project, "stub", "hi")).unwrap();
    assert_eq!(meta.status, Status::Running);
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let after = status(&sessions, &meta.id);
    let events = kinds(&sessions, &meta.id);
    let files = names(&root.join("sessions").join(&meta.id));
    sessions.delete(&meta.id).await.unwrap();
    let left = names(&root.join("sessions"));
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(after, Status::Waiting, "a second turn ran on its own");
    assert_eq!(
        events,
        [
            Kind::User { text: "hi".into() },
            Kind::Status { status: Status::Running },
            Kind::Text { text: "stub: hi".into() },
            Kind::Status { status: Status::Waiting },
        ]
    );
    assert_eq!(files, ["main.jsonl", "session.json"], "only the main thread exists");
    assert!(left.is_empty(), "delete left {left:?}");
}

#[tokio::test]
async fn one_running_session_per_directory_and_stop_waits() {
    let root = workdir("session-busy");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "60"]), stub("stub", &[])])).unwrap();
    let unknown = sessions.create(new(&project, "nope", "x")).err();
    let not_dir = sessions.create(new(&root.join("missing"), "stub", "x")).err();
    let slow = sessions.create(new(&project, "slow", "long")).unwrap();
    let busy = sessions.create(new(&project.join("."), "stub", "second")).err();
    let again = sessions.send(&slow.id, "more".into()).err();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let started = Instant::now();
    sessions.stop(&slow.id).await.unwrap();
    let stopped = (status(&sessions, &slow.id), started.elapsed());
    let quick = sessions.create(new(&project, "stub", "second")).unwrap();
    wait_for(&sessions, &quick.id, Status::Waiting).await;
    let slow_events = kinds(&sessions, &slow.id);
    for id in [&slow.id, &quick.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(unknown, Some(SessionError::UnknownAgent(_))), "{unknown:?}");
    assert!(matches!(not_dir, Some(SessionError::NotDir(_))), "{not_dir:?}");
    assert!(matches!(&busy, Some(SessionError::DirBusy { session, .. }) if *session == slow.id), "{busy:?}");
    assert!(matches!(again, Some(SessionError::Running(_))), "{again:?}");
    assert_eq!(stopped.0, Status::Waiting);
    assert!(stopped.1 < Duration::from_secs(5), "stop took {:?}", stopped.1);
    assert_eq!(slow_events.last(), Some(&Kind::Status { status: Status::Waiting }));
}

#[tokio::test]
async fn followup_answers_from_a_fork_while_the_main_turn_runs() {
    let root = workdir("session-followup");
    let (project, other) = (root.join("project"), root.join("other"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&other).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "3", "--fork", "--ack"]), stub("plain", &[])])).unwrap();
    let main = sessions.create(new(&project, "slow", "long")).unwrap();
    let start = Instant::now();
    while !kinds(&sessions, &main.id).contains(&Kind::Text { text: "stub: started".into() }) {
        assert!(start.elapsed() < Duration::from_secs(30), "the agent never got the main prompt");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let before = kinds(&sessions, &main.id);
    let first = sessions.followup(&main.id, "first?".into()).await.unwrap();
    let running = status(&sessions, &main.id);
    let (second, third) = tokio::join!(sessions.followup(&main.id, "second?".into()), sessions.followup(&main.id, "third?".into()));
    let (second, third) = (second.unwrap(), third.unwrap());
    let during = kinds(&sessions, &main.id);
    wait_for(&sessions, &main.id, Status::Waiting).await;
    let after = kinds(&sessions, &main.id);
    let plain = sessions.create(new(&other, "plain", "hi")).unwrap();
    wait_for(&sessions, &plain.id, Status::Waiting).await;
    let no_fork = sessions.followup(&plain.id, "why?".into()).await.err();
    let missing = sessions.followup(&"0".repeat(32), "q".into()).await.err();
    for id in [&main.id, &plain.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((first.text.as_str(), first.tokens), ("stub: first?", Some(12)));
    assert_eq!(running, Status::Running, "the main turn was interrupted");
    assert_eq!(second.text, "stub: Earlier follow-up questions and answers:\n\nQuestion: first?\nAnswer: stub: first?\n\nQuestion: second?");
    assert!(third.text.ends_with("Question: second?\nAnswer: stub: Earlier follow-up questions and answers:\n\nQuestion: first?\nAnswer: stub: first?\n\nQuestion: second?\n\nQuestion: third?"), "{}", third.text);
    assert_eq!(during, before, "the follow-up added events to the main thread");
    let finished = [Kind::Text { text: "stub: long".into() }, Kind::Status { status: Status::Waiting }];
    assert_eq!(after, [before.as_slice(), &finished].concat(), "the main turn did not finish on its own");
    assert!(matches!(&no_fork, Some(SessionError::Agent(e)) if ErrorKind::of(e) == Some(ErrorKind::NoFork)), "{no_fork:?}");
    assert!(matches!(missing, Some(SessionError::NotFound(_))), "{missing:?}");
}

#[tokio::test]
async fn agent_crash_records_the_error_and_marks_stuck() {
    let root = workdir("session-crash");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--crash-on", "1"])])).unwrap();
    let meta = sessions.create(new(&root, "stub", "boom")).unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(events.as_slice(), [Kind::User { .. }, Kind::Status { status: Status::Running }, Kind::Error { kind: Some(ErrorKind::Agent), .. }, Kind::Status { status: Status::Stuck }]), "{events:?}");
}

#[tokio::test]
async fn login_and_disabled_agents_leave_a_typed_error() {
    let root = workdir("session-typed");
    let agents = || enabled(vec![stub("login", &["--login"]), stub("crash", &["--crash-on", "1"])]);
    let sessions = Sessions::open(&root.join("sessions"), agents()).unwrap();
    let login = sessions.create(new(&root, "login", "hi")).unwrap();
    wait_for(&sessions, &login.id, Status::Stuck).await;
    let login_events = kinds(&sessions, &login.id);
    sessions.delete(&login.id).await.unwrap();
    let meta = sessions.create(new(&root, "crash", "first")).unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    let mut off = agents();
    off.set_agent("crash", false, &[]).unwrap();
    sessions.set_settings(off);
    sessions.send(&meta.id, "second".to_owned()).unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(login_events.iter().any(|k| matches!(k, Kind::Error { kind: Some(ErrorKind::NeedsLogin), message } if message.contains("Authentication required"))), "{login_events:?}");
    assert!(matches!(events.as_slice(), [.., Kind::Error { kind: Some(ErrorKind::AgentDisabled), .. }, Kind::Status { status: Status::Stuck }]), "{events:?}");
}

fn seed(root: &Path, id: &str, status: Status, events: &[Kind]) {
    let dir = root.join("sessions").join(id);
    let meta = Meta {
        id: id.into(),
        dir: root.to_owned(),
        agent: "stub".into(),
        model: None,
        level: None,
        title: "t".into(),
        status,
        acp: Some("stub-1".into()),
        base: None,
        workflow: None,
        workers: Vec::new(),
        created: 1,
        active: 1,
    };
    let mut thread = Thread::open(&dir.join("main.jsonl")).unwrap();
    for kind in events {
        thread.append(kind.clone()).unwrap();
    }
    drop(thread);
    fs::write(dir.join("session.json"), serde_json::to_vec(&meta).unwrap()).unwrap();
}

#[tokio::test]
async fn reopen_fixes_running_sessions_aligns_status_and_drops_half_created_and_empty_ones() {
    let root = workdir("session-restart");
    let (running, behind, half, empty) =
        ("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210", "00000000000000000000000000000000", "11111111111111111111111111111111");
    let user = Kind::User { text: "t".into() };
    seed(&root, running, Status::Running, &[user.clone(), Kind::Status { status: Status::Running }]);
    seed(&root, behind, Status::Waiting, &[user.clone(), Kind::Status { status: Status::Running }]);
    seed(&root, empty, Status::Waiting, &[]);
    fs::create_dir(root.join("sessions").join(half)).unwrap();
    fs::write(root.join("sessions").join(half).join("main.jsonl"), "").unwrap();
    let sessions: Arc<Sessions> = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let mut listed: Vec<(String, Status)> = sessions.list().into_iter().map(|m| (m.id, m.status)).collect();
    listed.sort_by(|a, b| a.0.cmp(&b.0));
    let lasts = [running, behind].map(|id| kinds(&sessions, id).last().cloned());
    let saved: Meta = serde_json::from_slice(&fs::read(root.join("sessions").join(running).join("session.json")).unwrap()).unwrap();
    let left = names(&root.join("sessions"));
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(listed, [(running.to_owned(), Status::Waiting), (behind.to_owned(), Status::Waiting)]);
    assert_eq!(lasts, [Some(Kind::Status { status: Status::Waiting }), Some(Kind::Status { status: Status::Waiting })]);
    assert_eq!(saved.status, Status::Waiting);
    assert_eq!(left, [running, behind]);
}

#[tokio::test]
async fn reopen_rejects_foreign_names_and_mismatched_ids() {
    let root = workdir("session-ids");
    let (name, other) = ("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210");
    seed(&root, name, Status::Waiting, &[]);
    let mut meta: Meta = serde_json::from_slice(&fs::read(root.join("sessions").join(name).join("session.json")).unwrap()).unwrap();
    meta.id = other.into();
    fs::write(root.join("sessions").join(name).join("session.json"), serde_json::to_vec(&meta).unwrap()).unwrap();
    let mismatched = Sessions::open(&root.join("sessions"), Settings::default()).err().map(|e| format!("{e:#}"));
    fs::remove_dir_all(root.join("sessions").join(name)).unwrap();
    fs::create_dir(root.join("sessions").join("..x")).unwrap();
    let foreign = Sessions::open(&root.join("sessions"), Settings::default()).err().map(|e| format!("{e:#}"));
    fs::remove_dir_all(root.join("sessions").join("..x")).unwrap();
    fs::create_dir_all(root.join("sessions").join(name).join("session.json")).unwrap();
    let not_file = Sessions::open(&root.join("sessions"), Settings::default()).err().map(|e| format!("{e:#}"));
    let kept = root.join("sessions").join(name).exists();
    fs::remove_dir_all(&root).unwrap();
    assert!(not_file.as_ref().is_some_and(|e| e.contains("not a regular file")), "{not_file:?}");
    assert!(kept, "a session whose session.json cannot be read was removed");
    assert!(mismatched.as_ref().is_some_and(|e| e.contains("holds session id")), "{mismatched:?}");
    assert!(foreign.as_ref().is_some_and(|e| e.contains("not a session directory name")), "{foreign:?}");
}

#[tokio::test]
async fn stop_and_delete_together_end_the_turn_and_remove_everything() {
    let root = workdir("session-race");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "60"])])).unwrap();
    let meta = sessions.create(new(&root.join("."), "slow", "long")).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (stopped, deleted) = tokio::join!(sessions.stop(&meta.id), sessions.delete(&meta.id));
    let again = sessions.send(&meta.id, "x".into()).err();
    let left = names(&root.join("sessions"));
    let listed = sessions.list();
    let resolved = fs::canonicalize(&meta.dir).unwrap() == fs::canonicalize(&root).unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(stopped.is_ok() || matches!(stopped, Err(SessionError::NotFound(_))), "{stopped:?}");
    deleted.unwrap();
    assert!(matches!(again, Some(SessionError::NotFound(_))), "{again:?}");
    assert!(left.is_empty() && listed.is_empty(), "{left:?} {listed:?}");
    assert!(resolved && !meta.dir.to_string_lossy().starts_with(r"\\?\") && !meta.dir.ends_with("."), "{}", meta.dir.display());
}

#[tokio::test]
async fn abandoned_delete_leaves_the_session_usable() {
    let root = workdir("session-abandon");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "60"])])).unwrap();
    let meta = sessions.create(new(&root, "slow", "long")).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let abandoned = {
        let mut delete = std::pin::pin!(sessions.delete(&meta.id));
        std::future::poll_fn(|cx| Poll::Ready(delete.as_mut().poll(cx).is_pending())).await
    };
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let resent = sessions.send(&meta.id, "again".into());
    tokio::time::sleep(Duration::from_millis(500)).await;
    let started = Instant::now();
    sessions.stop(&meta.id).await.unwrap();
    let stopped = started.elapsed();
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    let left = names(&root.join("sessions"));
    fs::remove_dir_all(&root).unwrap();
    assert!(abandoned, "delete finished in its first poll");
    resent.unwrap();
    assert!(stopped < Duration::from_secs(5), "second stop took {stopped:?}");
    assert_eq!(events.iter().filter(|k| matches!(k, Kind::User { .. })).count(), 2, "{events:?}");
    assert_eq!(events.last(), Some(&Kind::Status { status: Status::Waiting }));
    assert!(left.is_empty(), "{left:?}");
}

#[tokio::test]
async fn delete_ends_a_waiting_followup() {
    let root = workdir("session-followup-delete");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "60", "--fork", "--slow-fork"])])).unwrap();
    let main = sessions.create(new(&project, "slow", "long")).unwrap();
    let asking = tokio::spawn({
        let (sessions, id) = (sessions.clone(), main.id.clone());
        async move { sessions.followup(&id, "q".into()).await }
    });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let start = Instant::now();
    sessions.delete(&main.id).await.unwrap();
    let answer = asking.await.unwrap();
    assert!(start.elapsed() < Duration::from_secs(20), "delete waited for the follow-up");
    assert!(matches!(answer, Err(SessionError::NotFound(_))), "{answer:?}");
    assert!(!root.join("sessions").join(&main.id).exists());
    fs::remove_dir_all(&root).unwrap();
}

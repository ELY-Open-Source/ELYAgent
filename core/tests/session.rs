mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::task::Poll;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::{ErrorKind, FollowupTurn};
use ely::session::{Meta, New, Progress, Run, SessionError, Sessions};
use ely::text;
use ely::store::{self, Kind, Status, Thread};
use common::{STUB, idle, workdir};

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
    New { attach: Vec::new(), dir: dir.to_owned(), agent: agent.to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Default::default(), automation: None }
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
            Kind::User { text: "hi".into(), files: Vec::new(), turn: Some(1) },
            Kind::Status { status: Status::Running, turn: Some(1) },
            Kind::Text { text: "stub: hi".into() },
            Kind::Usage { tokens: 8 },
            Kind::Status { status: Status::Waiting, turn: None },
        ]
    );
    let threads: Vec<&String> = files.iter().filter(|f| f.ends_with(".jsonl")).collect();
    assert_eq!(threads, ["main.jsonl"], "only the main thread exists: {files:?}");
    assert!(left.is_empty(), "delete left {left:?}");
}

/// The session's metadata once `done` holds for it, waiting at most 10 seconds.
async fn meta_once(sessions: &Sessions, id: &str, done: impl Fn(&Meta) -> bool) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).expect("session listed");
        if done(&meta) {
            return meta;
        }
        assert!(start.elapsed() < Duration::from_secs(10), "session {id} metadata never matched: {meta:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn thoughts_plans_media_usage_and_commands_reach_the_thread_and_session_and_reset_with_a_new_agent() {
    let root = workdir("session-rich");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let load = root.join("load");
    fs::create_dir(&load).unwrap();
    let load = load.to_str().unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--rich", "--crash-on", "2", "--load", load])])).unwrap();
    let meta = sessions.create(new(&project, "stub", "hi")).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    let idle = meta_once(&sessions, &meta.id, |m| m.context.as_ref().map(|c| c.used) == Some(240)).await;
    let session_json = root.join("sessions").join(&meta.id).join("session.json");
    let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(&session_json).unwrap()).unwrap();
    sessions.set_settings(enabled(vec![stub("stub", &["--load", load])]));
    sessions.send(&meta.id, "crash".into(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    sessions.send(&meta.id, "again".into(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let fresh = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let resaved: serde_json::Value = serde_json::from_str(&fs::read_to_string(&session_json).unwrap()).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    let json: Vec<serde_json::Value> = events.iter().map(|k| serde_json::to_value(k).unwrap()).collect();
    let types: Vec<&str> = json.iter().map(|v| v["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["user", "status", "thought", "plan", "media", "text", "usage", "status"]);
    assert_eq!(json[2]["text"], "stub: thinking");
    assert_eq!(json[3]["steps"], serde_json::json!([{"content": "read", "priority": "high", "status": "completed"}, {"content": "reply", "priority": "medium", "status": "in_progress"}]));
    assert_eq!(json[4], serde_json::json!({"type": "media", "kind": "resource_link", "mime": "image/png", "uri": "file:///shot.png", "name": "shot.png"}));
    assert_eq!(json[6], serde_json::json!({"type": "usage", "tokens": "stub: hi".len()}));
    assert_eq!(idle.commands.iter().map(|c| (c.name.as_str(), c.description.as_str())).collect::<Vec<_>>(), [("review", "Review changes")]);
    assert_eq!(idle.context.as_ref().map(|c| (c.used, c.size)), Some((240, 1000)));
    assert_eq!(idle.context.and_then(|c| c.cost).map(|c| (c.amount, c.unit)), Some((0.5, "USD".to_owned())), "a later update without a cost keeps the cumulative one");
    assert_eq!(saved["commands"][0]["name"], "review", "commands are saved with the session");
    assert_eq!((fresh.commands.len(), fresh.context), (0, None), "the new agent kept the old agent's commands or context");
    assert!(resaved.get("commands").is_none() && resaved.get("context").is_none(), "{resaved}");
}

/// Acceptance 51: after a Core restart a session lists the commands its agent offered before, until a new agent connects.
#[tokio::test]
async fn commands_outlive_a_core_restart() {
    let root = workdir("session-commands-restart");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--rich"])])).unwrap();
    let meta = sessions.create(new(&project, "stub", "hi")).unwrap();
    meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting && !m.commands.is_empty()).await;
    idle(&sessions).await;
    drop(sessions);
    let reopened = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--rich"])])).unwrap();
    let after = reopened.list().into_iter().find(|m| m.id == meta.id).unwrap();
    reopened.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(after.commands.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["review"]);
}

#[tokio::test]
async fn the_title_is_the_first_30_characters_after_whitespace_collapses() {
    let root = workdir("session-title");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let meta = sessions.create(new(&project, "stub", " Fix auth\n                        refresh across devices")).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(meta.title, "Fix auth refresh across device");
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
    let queued = sessions.send(&slow.id, "more".into(), Vec::new());
    tokio::time::sleep(Duration::from_millis(500)).await;
    let refused_running = !sessions.close_if_idle();
    let started = Instant::now();
    sessions.stop(&slow.id).await.unwrap();
    let stopped = (status(&sessions, &slow.id), started.elapsed());
    let quick = sessions.create(new(&project, "stub", "second")).unwrap();
    wait_for(&sessions, &quick.id, Status::Waiting).await;
    let closed_idle = sessions.close_if_idle();
    let after_close = sessions.send(&quick.id, "third".into(), Vec::new()).err();
    let slow_events = kinds(&sessions, &slow.id);
    let delete_after_close = sessions.delete(&quick.id).await.err();
    idle(&sessions).await;
    drop(sessions);
    let reopened = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    for id in [&slow.id, &quick.id] {
        reopened.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(delete_after_close, Some(SessionError::Closing)), "a delete started after close: {delete_after_close:?}");
    assert!(matches!(unknown, Some(SessionError::UnknownAgent(_))), "{unknown:?}");
    assert!(matches!(not_dir, Some(SessionError::NotDir(_))), "{not_dir:?}");
    assert!(matches!(&busy, Some(SessionError::DirBusy { session, .. }) if *session == slow.id), "{busy:?}");
    queued.unwrap();
    assert!(refused_running && closed_idle, "close refused while running {refused_running}, closed after both ended {closed_idle}");
    assert!(matches!(after_close, Some(SessionError::Closing)), "a turn started after close: {after_close:?}");
    assert_eq!(slow_events.iter().filter(|k| matches!(k, Kind::User { .. })).count(), 1, "the queued message did not start after stop: {slow_events:?}");
    assert_eq!(stopped.0, Status::Waiting);
    assert!(stopped.1 < Duration::from_secs(5), "stop took {:?}", stopped.1);
    assert_eq!(slow_events.last(), Some(&Kind::Status { status: Status::Waiting, turn: None }));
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
    let first = sessions.followup(&main.id, "first?".into(), Vec::new()).await.unwrap();
    let running = status(&sessions, &main.id);
    let history = vec![FollowupTurn { question: "first?".into(), answer: first.text.clone() }];
    let second = sessions.followup(&main.id, "second?".into(), history).await.unwrap();
    let during = kinds(&sessions, &main.id);
    wait_for(&sessions, &main.id, Status::Waiting).await;
    let after = kinds(&sessions, &main.id);
    let plain = sessions.create(new(&other, "plain", "hi")).unwrap();
    wait_for(&sessions, &plain.id, Status::Waiting).await;
    let no_fork = sessions.followup(&plain.id, "why?".into(), Vec::new()).await.err();
    let missing = sessions.followup(&"0".repeat(32), "q".into(), Vec::new()).await.err();
    for id in [&main.id, &plain.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((first.text.as_str(), first.tokens), ("stub: first?", Some(12)));
    assert_eq!(running, Status::Running, "the main turn was interrupted");
    assert_eq!(second.text, "stub: Earlier follow-up questions and answers:\n\nQuestion: first?\nAnswer: stub: first?\n\nQuestion: second?");
    assert_eq!(during, before, "the follow-up added events to the main thread");
    let finished = [Kind::Text { text: "stub: long".into() }, Kind::Usage { tokens: 10 }, Kind::Status { status: Status::Waiting, turn: None }];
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
    assert!(matches!(events.as_slice(), [Kind::User { .. }, Kind::Status { status: Status::Running, .. }, Kind::Error { kind: Some(ErrorKind::Agent), .. }, Kind::Status { status: Status::Stuck, turn: None }]), "{events:?}");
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
    sessions.send(&meta.id, "second".to_owned(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(login_events.iter().any(|k| matches!(k, Kind::Error { kind: Some(ErrorKind::NeedsLogin), message } if message.contains("Authentication required"))), "{login_events:?}");
    assert!(matches!(events.as_slice(), [.., Kind::Error { kind: Some(ErrorKind::AgentDisabled), .. }, Kind::Status { status: Status::Stuck, turn: None }]), "{events:?}");
}

fn seed(root: &Path, id: &str, status: Status, goal: bool, events: &[Kind]) {
    let dir = root.join("sessions").join(id);
    let meta = Meta {
        id: id.into(),
        dir: root.to_owned(),
        agent: "stub".into(),
        model: None,
        level: None,
        title: "t".into(),
        status,
        retry_at: None,
        commands: Vec::new(),
        context: None,
        acp: Some("stub-1".into()),
        base: None,
        workflow: None,
        workers: Vec::new(),
        goal,
        tasks: None,
        progress: None,
        limit: None,
        run: Run::default(),
        created: 1,
        active: 1,
        rev: 1,
        permission: Default::default(),
        permits: Vec::new(),
        queue: Vec::new(),
        pinned: false,
        archived: false,
        seen: None,
        ended: None,
        attention: None,
        undoable: None,
        partly: false,
        pr: None,
        automation: None,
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
    let user = Kind::User { text: "t".into(), files: Vec::new(), turn: None };
    seed(&root, running, Status::Running, false, &[user.clone(), Kind::Status { status: Status::Running, turn: None }]);
    seed(&root, behind, Status::Waiting, false, &[user.clone(), Kind::Status { status: Status::Running, turn: None }]);
    seed(&root, empty, Status::Waiting, false, &[]);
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
    assert_eq!(lasts, [Some(Kind::Status { status: Status::Waiting, turn: None }), Some(Kind::Status { status: Status::Waiting, turn: None })]);
    assert_eq!(saved.status, Status::Waiting);
    assert_eq!(left, [running, behind]);
}

#[tokio::test]
async fn reopen_rebuilds_titles_saved_before_the_rule_from_the_first_message() {
    let root = workdir("session-old-title");
    let id = "0123456789abcdef0123456789abcdef";
    seed(&root, id, Status::Waiting, false, &[Kind::User { text: format!("{}Fix auth", " ".repeat(30)), files: Vec::new(), turn: None }]);
    let path = root.join("sessions").join(id).join("session.json");
    let mut meta: Meta = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    meta.title = " ".repeat(30);
    fs::write(&path, serde_json::to_vec(&meta).unwrap()).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let titles: Vec<String> = sessions.list().into_iter().map(|m| m.title).collect();
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(titles, ["Fix auth"]);
}

#[tokio::test]
async fn reopen_rejects_foreign_names_and_mismatched_ids() {
    let root = workdir("session-ids");
    let (name, other) = ("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210");
    seed(&root, name, Status::Waiting, false, &[]);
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
    let again = sessions.send(&meta.id, "x".into(), Vec::new()).err();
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
    let resent = sessions.send(&meta.id, "again".into(), Vec::new());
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
    assert_eq!(events.last(), Some(&Kind::Status { status: Status::Waiting, turn: None }));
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
        async move { sessions.followup(&id, "q".into(), Vec::new()).await }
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

fn goal(dir: &Path, agent: &str, text: &str) -> New {
    New { goal: true, ..new(dir, agent, text) }
}

/// A failed turn was followed by a retry, which records no message of its own.
fn retrying(events: &[Kind]) -> bool {
    events.windows(2).any(|w| matches!(w, [Kind::Error { .. }, Kind::Status { status: Status::Running, .. }]))
}

fn users(events: &[Kind]) -> Vec<&str> {
    events.iter().filter_map(|k| if let Kind::User { text, .. } = k { Some(text.as_str()) } else { None }).collect()
}

#[tokio::test]
async fn messages_sent_during_a_turn_go_out_together_when_it_ends_and_tasks_register_meanwhile() {
    let root = workdir("session-queue");
    let queue = root.join("queue");
    fs::create_dir(&queue).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "2"]), stub("acked", &["--ack", "--slow", "3"])])).unwrap();
    let meta = sessions.create(new(&queue, "slow", "first")).unwrap();
    sessions.send(&meta.id, "second".into(), Vec::new()).unwrap();
    sessions.send(&meta.id, "third".into(), Vec::new()).unwrap();
    let held = sessions.create(goal(&root, "acked", "SLOW goal")).unwrap();
    let start = Instant::now();
    while !kinds(&sessions, &held.id).contains(&Kind::Text { text: "stub: started".into() }) {
        assert!(start.elapsed() < Duration::from_secs(30), "the Goal prompt never went out");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    fs::write(root.join("list.md"), "- [ ] a\n  * [x] b\n+ [X] c\n- [!] d\n-[ ] no\n- [ x] no\n").unwrap();
    let missing = sessions.register(&root, Path::new("gone.md")).err().map(|e| e.to_string());
    let dir = sessions.register(&root, Path::new(".")).err().map(|e| e.to_string());
    let (file, progress) = sessions.register(&root.join("sessions"), Path::new("../list.md")).unwrap();
    let outside = sessions.register(root.parent().unwrap(), Path::new("list.md")).err().map(|e| e.to_string());
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    sessions.delete(&held.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(missing, Some(format!("Path {} does not exist or is not a regular file", root.join("gone.md").display())));
    assert_eq!(dir, Some(format!("Path {} does not exist or is not a regular file", root.join(".").display())));
    assert_eq!((file, progress), (held.dir.join("list.md"), Progress { open: 1, done: 2, failed: 1 }));
    assert!(outside.is_some_and(|e| e.starts_with("No Ely session found in")));
    let running = |turn| Kind::Status { status: Status::Running, turn: Some(turn) };
    assert_eq!(
        events,
        [
            Kind::User { text: "first".into(), files: Vec::new(), turn: Some(1) },
            running(1),
            Kind::Text { text: "stub: first".into() },
            Kind::Usage { tokens: 11 },
            Kind::User { text: "second".into(), files: Vec::new(), turn: Some(2) },
            Kind::User { text: "third".into(), files: Vec::new(), turn: Some(2) },
            running(2),
            Kind::Text { text: "stub: second\n\nthird".into() },
            Kind::Usage { tokens: 19 },
            Kind::Status { status: Status::Waiting, turn: None },
        ]
    );
}

#[tokio::test]
async fn goal_without_progress_is_stuck_after_the_third_turn() {
    let root = workdir("session-goal-stuck");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let meta = sessions.create(goal(&root, "stub", "hi")).unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let events = kinds(&sessions, &meta.id);
    let saved = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(users(&events), ["hi", text::CONTINUE, text::CONTINUE], "{events:?}");
    let first = events.iter().find_map(|k| if let Kind::Text { text } = k { Some(text.clone()) } else { None }).unwrap();
    assert!(first.starts_with("stub: hi\n\nGoal mode is enabled.") && first.contains("`ely tasks <path>`"), "{first}");
    assert!(events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text) } else { None }).skip(1).all(|t| t == "stub: Continue"), "{events:?}");
    assert!(matches!(events.as_slice(), [.., Kind::Error { kind: Some(ErrorKind::NoProgress), .. }, Kind::Status { status: Status::Stuck, turn: None }]), "{events:?}");
    assert_eq!((saved.status, saved.goal, saved.tasks), (Status::Stuck, true, None));
}

#[tokio::test]
async fn a_restarted_core_continues_running_goal_sessions_only() {
    let root = workdir("session-goal-restart");
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let (goal_id, plain) = ("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210");
    let begun = [Kind::User { text: "t".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Running, turn: None }, Kind::Text { text: "half".into() }];
    seed(&root, goal_id, Status::Running, true, &begun);
    seed(&root, plain, Status::Running, false, &begun);
    let agents = || enabled(vec![stub("stub", &["--load", state.to_str().unwrap()])]);
    drop(Sessions::open(&root.join("sessions"), agents()).unwrap());
    let marked = fs::read_to_string(root.join("sessions").join(goal_id).join("session.json")).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), agents()).unwrap();
    sessions.resume();
    wait_for(&sessions, goal_id, Status::Stuck).await;
    let seqs: Vec<u64> = store::read(&sessions.thread_path(goal_id, "main").unwrap(), 0, 1000).unwrap().into_iter().map(|e| e.seq).collect();
    let (resumed, untouched) = (kinds(&sessions, goal_id), kinds(&sessions, plain));
    let plain_status = status(&sessions, plain);
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(marked.contains("\"status\": \"waiting\"") && marked.contains("\"resume\": true"), "{marked}");
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>(), "{resumed:?}");
    assert_eq!(users(&resumed), ["t", text::CONTINUE, text::CONTINUE, text::CONTINUE], "{resumed:?}");
    assert_eq!(resumed[3], Kind::Status { status: Status::Waiting, turn: None }, "the restart marks the turn ended first");
    assert_eq!(plain_status, Status::Waiting);
    assert_eq!(untouched[3..], [Kind::Status { status: Status::Waiting, turn: None }]);
}

#[tokio::test]
async fn a_failed_goal_turn_waits_to_retry_and_stop_ends_the_wait() {
    let root = workdir("session-goal-retry");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--crash-on", "1"])])).unwrap();
    let meta = sessions.create(goal(&root, "stub", "hi")).unwrap();
    let start = Instant::now();
    while !retrying(&kinds(&sessions, &meta.id)) {
        assert!(start.elapsed() < Duration::from_secs(30), "no retry was scheduled");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let retrying = status(&sessions, &meta.id);
    let stopping = Instant::now();
    sessions.stop(&meta.id).await.unwrap();
    let stopped = stopping.elapsed();
    let events = kinds(&sessions, &meta.id);
    let after = status(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(retrying, Status::Running, "the retry wait keeps the session running");
    assert!(stopped < Duration::from_secs(2), "stop took {stopped:?}");
    assert_eq!(after, Status::Waiting);
    assert!(
        matches!(events.as_slice(), [Kind::User { .. }, Kind::Status { status: Status::Running, .. }, Kind::Error { .. }, Kind::Status { status: Status::Running, .. }, Kind::Status { status: Status::Waiting, turn: None }]),
        "{events:?}"
    );
}

#[tokio::test]
async fn a_retry_resends_the_failed_message_unrecorded_and_goal_off_ends_the_wait() {
    let root = workdir("session-goal-off");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("login", &["--login"])])).unwrap();
    let meta = sessions.create(goal(&root, "login", "the task")).unwrap();
    let start = Instant::now();
    while !retrying(&kinds(&sessions, &meta.id)) {
        assert!(start.elapsed() < Duration::from_secs(30), "no retry was scheduled");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let saved = fs::read_to_string(root.join("sessions").join(&meta.id).join("session.json")).unwrap();
    let listed = serde_json::to_value(sessions.list()).unwrap();
    let off = Instant::now();
    sessions.set_goal(&meta.id, false, false, None).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let ended = off.elapsed();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(users(&events), ["the task"], "the retry recorded its message again: {events:?}");
    assert!(saved.contains("\"pending\": [\n    \"the task\"\n  ]"), "{saved}");
    assert!(saved.contains("\"brief\": \"start\"") && saved.contains("\"failures\": 1"), "{saved}");
    let shown = &listed[0];
    assert!(["brief", "failures", "pending", "pending_seq", "run", "idle", "head", "resume"].iter().all(|k| shown.get(k).is_none()), "{shown}");
    assert!(ended < Duration::from_secs(2), "Goal off took {ended:?}");
    assert_eq!(events.last(), Some(&Kind::Status { status: Status::Waiting, turn: None }), "{events:?}");
}

#[tokio::test]
async fn send_immediately_followed_by_stop_does_not_run_orphaned_prompt() {
    let root = workdir("session-send-stop");
    // No `--load`: if any concurrent stop killed the warm agent, the final `"kept"` send would fail with NoLoad.
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--delay", "2"])])).unwrap();
    let meta = sessions.create(new(&root, "stub", "warm")).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    for i in 0..20 {
        sessions.send(&meta.id, format!("cancelled-{i}"), Vec::new()).unwrap();
        if i >= 10 {
            tokio::task::yield_now().await;
        }
        let started = Instant::now();
        sessions.stop(&meta.id).await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(2), "stop #{i} took {:?}", started.elapsed());
        assert_eq!(status(&sessions, &meta.id), Status::Waiting);
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    sessions.send(&meta.id, "kept".into(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    let errors: Vec<_> = events.iter().filter(|k| matches!(k, Kind::Error { .. })).collect();
    assert!(errors.is_empty(), "concurrent stop must not kill the warm agent or emit errors: {errors:?}");
    let texts: Vec<&str> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.as_str()) } else { None }).collect();
    assert_eq!(texts, ["stub: warm", "stub: kept"], "stopped prompts must not run: {events:?}");
}

/// T55: on a multi-thread runtime, a stop that lands while the turn takes its checkpoint (16 MB of fresh noise) ends the turn without an error and keeps the warm agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_during_a_slow_checkpoint_keeps_the_warm_agent() {
    let (root, work) = (workdir("session-stop-checkpoint"), workdir("session-stop-checkpoint-work"));
    let init = std::process::Command::new("git").args(["init", "-q"]).current_dir(&work).output().unwrap();
    assert!(init.status.success(), "{}", String::from_utf8_lossy(&init.stderr));
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let mut noise = |work: &Path| {
        for f in 0..8 {
            let bytes: Vec<u8> = (0..1 << 21).map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                seed as u8
            }).collect();
            fs::write(work.join(format!("f{f}.bin")), bytes).unwrap();
        }
    };
    noise(&work);
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let meta = sessions.create(new(&work, "stub", "warm")).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    for i in 0..5 {
        noise(&work);
        sessions.send(&meta.id, format!("cancelled-{i}"), Vec::new()).unwrap();
        tokio::time::sleep(Duration::from_millis(10 * i)).await;
        sessions.stop(&meta.id).await.unwrap();
        assert_eq!(status(&sessions, &meta.id), Status::Waiting);
    }
    sessions.send(&meta.id, "kept".into(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    fs::remove_dir_all(&work).unwrap();
    let errors: Vec<_> = events.iter().filter(|k| matches!(k, Kind::Error { .. })).collect();
    assert!(errors.is_empty(), "a stop during the checkpoint must not fail the turn or close the warm agent: {errors:?}");
    let texts: Vec<&str> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.as_str()) } else { None }).collect();
    assert_eq!(texts, ["stub: warm", "stub: kept"], "{events:?}");
}

#[tokio::test]
async fn failed_save_leaves_no_orphan_event_in_thread() {
    let root = workdir("session-save-commit-point");
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let meta = sessions.create(new(&root, "stub", "first")).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let before = kinds(&sessions, &meta.id);
    let mut sub = sessions.subscribe();
    let meta_path = root.join("sessions").join(&meta.id).join("session.json");
    let saved = fs::read(&meta_path).unwrap();
    fs::remove_file(&meta_path).unwrap();
    fs::create_dir(&meta_path).unwrap();

    let err = sessions.send(&meta.id, "rejected-save".into(), Vec::new()).err();
    assert!(matches!(err, Some(SessionError::Store(_))), "{err:?}");
    assert_eq!(kinds(&sessions, &meta.id), before, "failed save must leave no orphan event in main.jsonl");
    assert!(sub.try_recv().is_err(), "failed save must not publish any thread event");

    fs::remove_dir(&meta_path).unwrap();
    fs::write(&meta_path, &saved).unwrap();
    sessions.send(&meta.id, "after-restore".into(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    let seqs: Vec<u64> = store::read(&sessions.thread_path(&meta.id, "main").unwrap(), 0, 1000).unwrap().into_iter().map(|e| e.seq).collect();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(users(&events), ["first", "after-restore"], "{events:?}");
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>(), "seq gap after failed save");
}

#[tokio::test]
async fn delete_and_stop_do_not_deadlock_while_followup_connect_hangs() {
    let root = workdir("session-hung-connect");
    let id_del = "0123456789abcdef0123456789abcdef";
    let id_stop = "fedcba9876543210fedcba9876543210";
    let id_resume = "11223344556677889900aabbccddeeff";
    seed(&root, id_del, Status::Waiting, false, &[Kind::User { text: "t".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Waiting, turn: None }]);
    seed(&root, id_stop, Status::Waiting, false, &[Kind::User { text: "t".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Waiting, turn: None }]);
    seed(&root, id_resume, Status::Waiting, false, &[Kind::User { text: "t".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Waiting, turn: None }]);
    let resume_meta = root.join("sessions").join(id_resume).join("session.json");
    let mut rm: serde_json::Value = serde_json::from_slice(&fs::read(&resume_meta).unwrap()).unwrap();
    rm["agent"] = serde_json::json!("once");
    rm["acp"] = serde_json::Value::Null;
    fs::write(&resume_meta, serde_json::to_vec_pretty(&rm).unwrap()).unwrap();
    let marker = root.join("hung.once");
    let sessions = Sessions::open(
        &root.join("sessions"),
        enabled(vec![
            stub("stub", &["--hang-init", "--fork"]),
            stub("once", &["--hang-once", marker.to_str().unwrap(), "--fork"]),
        ]),
    )
    .unwrap();

    // Case 1: follow-up holds `link` inside hung `connect`, then `delete` arrives.
    let asking_del = tokio::spawn({
        let (sessions, id) = (sessions.clone(), id_del.to_owned());
        async move { sessions.followup(&id, "q".into(), Vec::new()).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    let start = Instant::now();
    tokio::time::timeout(Duration::from_secs(5), sessions.delete(id_del)).await.expect("delete deadlocked on hung followup connect").unwrap();
    let del_ans = tokio::time::timeout(Duration::from_secs(5), asking_del).await.expect("followup task hung after delete").unwrap();
    assert!(start.elapsed() < Duration::from_secs(5));
    assert!(matches!(del_ans, Err(SessionError::NotFound(_))), "{del_ans:?}");

    // Case 2a: always-hanging stub proves a queued second follow-up pauses during `stop` instead of grabbing `link`.
    let asking_stop_1 = tokio::spawn({
        let (sessions, id) = (sessions.clone(), id_stop.to_owned());
        async move { sessions.followup(&id, "q1".into(), Vec::new()).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let mut asking_stop_2 = Box::pin(sessions.followup(id_stop, "q2".into(), Vec::new()));
    assert!(std::future::poll_fn(|cx| Poll::Ready(asking_stop_2.as_mut().poll(cx).is_pending())).await);
    tokio::time::sleep(Duration::from_millis(200)).await;
    sessions.send(id_stop, "go".into(), Vec::new()).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    tokio::time::timeout(Duration::from_secs(5), sessions.stop(id_stop)).await.expect("stop deadlocked with queued second followup").unwrap();
    let stop_ans_1 = tokio::time::timeout(Duration::from_secs(5), asking_stop_1).await.expect("first followup hung after stop").unwrap();
    assert!(stop_ans_1.is_err(), "cancelled connect should fail first followup cleanly: {stop_ans_1:?}");
    assert_eq!(status(&sessions, id_stop), Status::Waiting);
    tokio::time::timeout(Duration::from_secs(5), sessions.delete(id_stop)).await.expect("delete deadlocked on resumed second followup").unwrap();
    let stop_ans_2 = tokio::time::timeout(Duration::from_secs(5), asking_stop_2).await.expect("second followup hung after delete");
    assert!(matches!(stop_ans_2, Err(SessionError::NotFound(_))), "{stop_ans_2:?}");

    // Case 2b: `--hang-once` proves `q1` fails after `stop` AND `q2` actually dequeues and answers `"stub: q2"`.
    let asking_r1 = tokio::spawn({
        let (sessions, id) = (sessions.clone(), id_resume.to_owned());
        async move { sessions.followup(&id, "q1".into(), Vec::new()).await }
    });
    let wait_mark = Instant::now();
    while !marker.exists() {
        assert!(wait_mark.elapsed() < Duration::from_secs(5), "q1 did not enter hung initialize");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mut asking_r2 = Box::pin(sessions.followup(id_resume, "q2".into(), Vec::new()));
    assert!(std::future::poll_fn(|cx| Poll::Ready(asking_r2.as_mut().poll(cx).is_pending())).await, "q2 must queue behind q1");
    sessions.send(id_resume, "go".into(), Vec::new()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), sessions.stop(id_resume)).await.expect("stop deadlocked on hang-once followup").unwrap();
    let r1 = tokio::time::timeout(Duration::from_secs(5), asking_r1).await.expect("q1 hung after stop").unwrap();
    assert!(r1.is_err(), "q1 must fail cleanly after stop: {r1:?}");
    let r2 = tokio::time::timeout(Duration::from_secs(5), asking_r2).await.expect("q2 did not dequeue and finish after stop").unwrap();
    assert_eq!(r2.text, "stub: q2");
    assert_eq!(status(&sessions, id_resume), Status::Waiting);
    sessions.delete(id_resume).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn goal_retry_wait_stop_and_goal_off_do_not_deadlock_on_hung_followup() {
    let root = workdir("session-goal-retry-hung-followup");
    let (d1, d2) = (root.join("p1"), root.join("p2"));
    fs::create_dir(&d1).unwrap();
    fs::create_dir(&d2).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("login", &["--login"])])).unwrap();
    let m_stop = sessions.create(goal(&d1, "login", "t1")).unwrap();
    let m_off = sessions.create(goal(&d2, "login", "t2")).unwrap();
    let start = Instant::now();
    while !retrying(&kinds(&sessions, &m_stop.id)) || !retrying(&kinds(&sessions, &m_off.id)) {
        assert!(start.elapsed() < Duration::from_secs(30), "retry wait was not entered");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.set_settings(enabled(vec![stub("login", &["--hang-init", "--fork"])]));

    // Subcase 1: follow-up grabs `link` during delayed retry wait, then `stop()` arrives.
    let f_stop = tokio::spawn({
        let (sessions, id) = (sessions.clone(), m_stop.id.clone());
        async move { sessions.followup(&id, "q".into(), Vec::new()).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    tokio::time::timeout(Duration::from_secs(5), sessions.stop(&m_stop.id)).await.expect("stop deadlocked during retry wait").unwrap();
    let r_stop = tokio::time::timeout(Duration::from_secs(5), f_stop).await.expect("followup hung after retry stop").unwrap();
    assert!(r_stop.is_err(), "{r_stop:?}");
    assert_eq!(status(&sessions, &m_stop.id), Status::Waiting);

    // Subcase 2: follow-up grabs `link` during delayed retry wait, then `set_goal(false)` arrives.
    let f_off = tokio::spawn({
        let (sessions, id) = (sessions.clone(), m_off.id.clone());
        async move { sessions.followup(&id, "q".into(), Vec::new()).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    sessions.set_goal(&m_off.id, false, false, None).unwrap();
    tokio::time::timeout(Duration::from_secs(5), wait_for(&sessions, &m_off.id, Status::Waiting))
        .await
        .expect("set_goal(false) deadlocked during retry wait");
    let r_off = tokio::time::timeout(Duration::from_secs(5), f_off).await.expect("followup hung after goal off").unwrap();
    assert!(r_off.is_err(), "{r_off:?}");

    sessions.delete(&m_stop.id).await.unwrap();
    sessions.delete(&m_off.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
}

/// T55: when saving the new agent's ACP session fails, that agent is closed rather than kept, and the next message starts one whose session is saved.
#[tokio::test]
async fn an_agent_whose_session_cannot_be_saved_is_not_kept() {
    let (root, work, gate) = (workdir("session-keep-fail"), workdir("session-keep-fail-work"), workdir("session-keep-fail-gate"));
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("gated", &["--new-gate", gate.to_str().unwrap()])])).unwrap();
    let meta = sessions.create(new(&work, "gated", "first")).unwrap();
    let start = Instant::now();
    while !gate.join("new").exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "session/new never reached the gate");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let meta_path = root.join("sessions").join(&meta.id).join("session.json");
    let saved = fs::read(&meta_path).unwrap();
    fs::remove_file(&meta_path).unwrap();
    fs::create_dir(&meta_path).unwrap();
    fs::write(gate.join("release"), "").unwrap();
    wait_for(&sessions, &meta.id, Status::Stuck).await;
    fs::remove_dir(&meta_path).unwrap();
    fs::write(&meta_path, &saved).unwrap();
    sessions.send(&meta.id, "second".into(), Vec::new()).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let stored: serde_json::Value = serde_json::from_slice(&fs::read(&meta_path).unwrap()).unwrap();
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    for dir in [&root, &work, &gate] {
        fs::remove_dir_all(dir).unwrap();
    }
    assert!(stored["acp"].is_string(), "the second agent's session is saved: {stored}");
    let texts: Vec<&str> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.as_str()) } else { None }).collect();
    assert!(texts == ["stub: second"] && events.iter().all(|k| !matches!(k, Kind::Error { message, .. } if !message.contains("session.json"))), "{events:?}");
}

/// T55: the session.json a real `start()` saved, with the thread cut back to before its messages (a crash between the two writes), reopens with the message written back once and the session waiting.
#[tokio::test]
async fn reopen_from_a_real_start_with_its_thread_cut_short_writes_the_message_back() {
    let (root, work) = (workdir("session-start-cut"), workdir("session-start-cut-work"));
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "1"])])).unwrap();
    let meta = sessions.create(new(&work, "slow", "first")).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    let (meta_path, thread) = (root.join("sessions").join(&meta.id).join("session.json"), sessions.thread_path(&meta.id, "main").unwrap());
    let cut = fs::metadata(&thread).unwrap().len();
    sessions.send(&meta.id, "second".into(), Vec::new()).unwrap();
    let saved = fs::read(&meta_path).unwrap();
    wait_for(&sessions, &meta.id, Status::Waiting).await;
    idle(&sessions).await;
    drop(sessions);
    fs::write(&meta_path, &saved).unwrap();
    fs::OpenOptions::new().write(true).open(&thread).unwrap().set_len(cut).unwrap();
    let reopened = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "1"])])).unwrap();
    let (events, after) = (kinds(&reopened, &meta.id), status(&reopened, &meta.id));
    let seqs: Vec<u64> = store::read(&thread, 0, 1000).unwrap().into_iter().map(|e| e.seq).collect();
    reopened.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    fs::remove_dir_all(&work).unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&saved).unwrap();
    assert!(saved["pending"] == serde_json::json!(["second"]) && saved["pending_seq"].is_u64(), "start() saved its commit point: {saved}");
    assert_eq!(users(&events), ["first", "second"], "{events:?}");
    assert_eq!((after, events.last()), (Status::Waiting, Some(&Kind::Status { status: Status::Waiting, turn: None })));
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>());
}

#[tokio::test]
async fn reopen_reconciles_first_turn_queued_partial_and_retry_crashes() {
    let root = workdir("session-reconcile-open");
    let (d_first, d_queued, d_partial, d_retry) = (root.join("p1"), root.join("p2"), root.join("p3"), root.join("p4"));
    for d in [&d_first, &d_queued, &d_partial, &d_retry] {
        fs::create_dir(d).unwrap();
    }
    let id_first = "0123456789abcdef0123456789abcdef";
    let id_queued = "fedcba9876543210fedcba9876543210";
    let id_partial = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let id_retry = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let patch = |id: &str, dir: &Path, extra: serde_json::Value| {
        let path = root.join("sessions").join(id).join("session.json");
        let mut v: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        v["dir"] = serde_json::json!(dir);
        v["acp"] = serde_json::Value::Null;
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        fs::write(&path, serde_json::to_vec_pretty(&v).unwrap()).unwrap();
    };

    // 1. First-turn crash after session.json save before main.jsonl append (empty thread): must NOT be deleted.
    seed(&root, id_first, Status::Running, false, &[]);
    patch(id_first, &d_first, serde_json::json!({ "pending": ["first"], "pending_seq": 1 }));

    // 2. Queued Goal turn B crash after save(pending=["B"], pending_seq=4, idle=0) before append_all: reconciles B and runs full 3 idle turns.
    seed(
        &root,
        id_queued,
        Status::Running,
        true,
        &[Kind::User { text: "A".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Running, turn: None }, Kind::Text { text: "stub: A".into() }],
    );
    patch(id_queued, &d_queued, serde_json::json!({ "pending": ["B"], "pending_seq": 4, "idle": 0, "failures": 0 }));

    // 3. Partial write crash: pending=["B","C"] starting at seq 4, thread already has seq 4 User("B") -> reconciles only "C".
    seed(
        &root,
        id_partial,
        Status::Running,
        false,
        &[
            Kind::User { text: "A".into(), files: Vec::new(), turn: None },
            Kind::Status { status: Status::Running, turn: None },
            Kind::Text { text: "stub: A".into() },
            Kind::User { text: "B".into(), files: Vec::new(), turn: None },
        ],
    );
    patch(id_partial, &d_partial, serde_json::json!({ "pending": ["B", "C"], "pending_seq": 4 }));

    // 4. Retry crash (pending_seq absent): must not duplicate existing User.
    seed(
        &root,
        id_retry,
        Status::Running,
        false,
        &[Kind::User { text: "A".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Running, turn: None }],
    );
    patch(id_retry, &d_retry, serde_json::json!({ "pending": ["A"], "idle": 2, "failures": 1 }));

    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &[])])).unwrap();
    let first_events = kinds(&sessions, id_first);
    assert_eq!(first_events, [Kind::User { text: "first".into(), files: Vec::new(), turn: None }, Kind::Status { status: Status::Waiting, turn: None }]);
    assert_eq!(status(&sessions, id_first), Status::Waiting);

    let partial_events = kinds(&sessions, id_partial);
    assert_eq!(users(&partial_events), ["A", "B", "C"], "{partial_events:?}");
    assert_eq!(partial_events.last(), Some(&Kind::Status { status: Status::Waiting, turn: None }));

    let retry_events = kinds(&sessions, id_retry);
    assert_eq!(users(&retry_events), ["A"], "{retry_events:?}");
    let retry_saved: serde_json::Value = serde_json::from_slice(&fs::read(root.join("sessions").join(id_retry).join("session.json")).unwrap()).unwrap();
    assert_eq!(retry_saved["idle"], 2);
    assert_eq!(retry_saved["failures"], 1);
    assert!(retry_saved.get("pending_seq").is_none());

    sessions.resume();
    wait_for(&sessions, id_queued, Status::Stuck).await;
    let queued_events = kinds(&sessions, id_queued);
    for id in [id_first, id_queued, id_partial, id_retry] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();

    let queued_texts: Vec<&str> = queued_events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.as_str()) } else { None }).collect();
    assert_eq!(users(&queued_events), ["A", "B", text::CONTINUE, text::CONTINUE], "{queued_events:?}");
    let resent = format!("stub: {}\n\nB", include_str!("../src/retry.md").trim_end());
    assert_eq!(queued_texts, ["stub: A", resent.as_str(), "stub: Continue", "stub: Continue"], "must resume B behind the retry note with full 3 idle turns: {queued_texts:?}");
}

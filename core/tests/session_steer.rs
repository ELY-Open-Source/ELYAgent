//! Queued messages offered to the running turn (`_session/steering`) through real sessions.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::{Attach, QueueAction};
use ely::session::{Meta, New, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Status};

fn setup(name: &str, args: &[&str]) -> (PathBuf, PathBuf, Arc<Sessions>) {
    let root = workdir(name);
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".into(),
        name: "stub".into(),
        detect: STUB.into(),
        command: std::iter::once(&STUB).chain(args).map(|a| (*a).to_owned()).collect(),
        main: Params::default(),
        worker: Params::default(),
    };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".into()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    (root, project, sessions)
}

/// A session whose first turn has its prompt with the agent, seen by the line in the agent's log.
async fn running(root: &Path, project: &Path, sessions: &Arc<Sessions>) -> String {
    let new = New { attach: Vec::new(), dir: project.to_owned(), agent: "stub".into(), model: None, level: None, text: "SLOW first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    let start = Instant::now();
    while !fs::read_to_string(root.join("log")).is_ok_and(|l| l.contains("start stub: SLOW first")) {
        assert!(start.elapsed() < Duration::from_secs(30), "the prompt never reached the agent");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    id
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).expect("session listed")
}

async fn until(sessions: &Sessions, id: &str, done: impl Fn(&Meta) -> bool) -> Meta {
    let start = Instant::now();
    loop {
        let m = meta(sessions, id);
        if done(&m) {
            return m;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never reached the state: {m:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The user's messages with their turns, and the agent's words.
fn talk(sessions: &Sessions, id: &str) -> Vec<String> {
    let events = store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap();
    let said = events.into_iter().filter_map(|e| match e.kind {
        Kind::User { text, files, turn, .. } => Some(format!("{}: {text} +{}", turn.unwrap(), files.len())),
        Kind::Text { text } => Some(text),
        _ => None,
    });
    said.collect()
}

fn texts(meta: &Meta) -> Vec<&str> {
    meta.queue.iter().map(|q| q.text.as_str()).collect()
}

#[tokio::test]
async fn a_message_the_agent_takes_joins_the_running_turn_and_leaves_the_queue() {
    let root = workdir("steer-log");
    let log = root.join("log");
    let (home, project, sessions) = setup("steer-taken", &["--slow", "60", "--steer", "injected", "--log", log.to_str().unwrap()]);
    fs::write(project.join("a.txt"), "a").unwrap();
    let id = running(&root, &project, &sessions).await;
    sessions.send(&id, "later".into(), Vec::new(), false).unwrap();
    sessions.send(&id, "by the way".into(), vec![Attach::File { path: "a.txt".into() }], true).unwrap();
    let item = meta(&sessions, &id).queue[1].id.clone();
    let taken = sessions.queue(&id, &item, QueueAction::Steer, false).await.unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(home.join("sessions").join(&id).join("session.json")).unwrap()).unwrap();
    // A message without attachments is saved as its text alone.
    let again_sent: Vec<&str> = saved["pending"].as_array().unwrap().iter().map(|m| m.as_str().or(m["text"].as_str()).unwrap()).collect();
    let again = sessions.queue(&id, &item, QueueAction::Steer, false).await;
    let done = until(&sessions, &id, |m| m.status == Status::Waiting).await;
    let talk = talk(&sessions, &id);
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&home).unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(texts(&taken), ["later"], "only the message taken leaves the queue");
    assert_eq!(again_sent, ["SLOW first", "by the way"], "a retry of the turn sends both");
    assert!(taken.run.remote, "a turn a remote message joined counts as remote");
    assert!(matches!(again, Err(SessionError::Invalid(_))), "{again:?}");
    assert!(done.queue.is_empty());
    assert_eq!(talk[..2], ["1: SLOW first +0", "1: by the way +1"], "it is part of the same turn");
    assert!(talk[2].starts_with("stub: SLOW first [joined stub: by the way [link a.txt file://"), "{talk:?}");
    assert_eq!(talk[3..], ["2: later +0", "stub: later"], "it is not sent again");
}

#[tokio::test]
async fn a_message_the_agent_does_not_take_stays_queued_and_follows_the_turn() {
    for outcome in ["promptRequired", "failed"] {
        let root = workdir("steer-refused-log");
        let log = root.join("log");
        let (home, project, sessions) = setup("steer-refused", &["--slow", "3", "--steer", outcome, "--log", log.to_str().unwrap()]);
        let id = running(&root, &project, &sessions).await;
        sessions.send(&id, "later".into(), Vec::new(), false).unwrap();
        let item = meta(&sessions, &id).queue[0].id.clone();
        let kept = sessions.queue(&id, &item, QueueAction::Steer, false).await.unwrap();
        until(&sessions, &id, |m| m.status == Status::Waiting).await;
        let talk = talk(&sessions, &id);
        sessions.delete(&id).await.unwrap();
        fs::remove_dir_all(&home).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!((kept.status, texts(&kept)), (Status::Running, vec!["later"]), "{outcome}");
        assert_eq!(talk, ["1: SLOW first +0", "stub: SLOW first", "2: later +0", "stub: later"], "{outcome}");
    }
}

#[tokio::test]
async fn steering_needs_a_running_turn_of_an_agent_that_declares_it() {
    let root = workdir("steer-none-log");
    let log = root.join("log");
    let (home, project, sessions) = setup("steer-none", &["--slow", "60", "--log", log.to_str().unwrap()]);
    let id = running(&root, &project, &sessions).await;
    sessions.send(&id, "later".into(), Vec::new(), false).unwrap();
    let item = meta(&sessions, &id).queue[0].id.clone();
    let undeclared = sessions.queue(&id, &item, QueueAction::Steer, false).await;
    sessions.stop(&id).await.unwrap();
    let idle = sessions.queue(&id, &item, QueueAction::Steer, false).await;
    let after = meta(&sessions, &id);
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&home).unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(undeclared, Err(SessionError::Invalid(_))), "{undeclared:?}");
    assert!(matches!(idle, Err(SessionError::Invalid(_))), "{idle:?}");
    assert_eq!((after.status, texts(&after)), (Status::Waiting, vec!["later"]), "a refused steer sends nothing");
}

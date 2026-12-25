//! "Allow for session": what one answer covers, and when it ends.

mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::PermissionOptionKind;
use common::{STUB, idle, workdir};
use ely::acp::{Permit, SESSION, Scope};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::{self, Kind, Resolution, Status};

fn open(root: &Path) -> Arc<Sessions> {
    let mut settings = Settings::default();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into(), "--touch".into(), "--load".into(), root.join("state").to_str().unwrap().into()], main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, text: text.into(), swarm: None, goal: false, permission: Permission::Ask, automation: None, remote: false }
}

/// The session once it asks or rests.
async fn next(sessions: &Sessions, id: &str) -> Meta {
    let start = Instant::now();
    loop {
        let m = sessions.list().into_iter().find(|m| m.id == id).unwrap();
        if !m.permits.is_empty() || m.status != Status::Running {
            return m;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "{m:?}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The options of the last request in the thread, and how each request ended.
fn asked(sessions: &Sessions, id: &str) -> (Vec<Permit>, Vec<Resolution>) {
    let events = store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap();
    let (mut last, mut ends) = (Vec::new(), Vec::new());
    for e in events {
        match e.kind {
            Kind::Permission { options, outcome: None, .. } => last = options,
            Kind::Permission { outcome: Some(o), .. } => ends.push(o),
            _ => {}
        }
    }
    (last, ends)
}

/// Sends a prompt that makes the agent ask to touch `name`; true when the user was asked, which is then rejected.
async fn asks(sessions: &Arc<Sessions>, id: &str, name: &str) -> bool {
    sessions.send(id, format!("`touch {name}`"), Vec::new(), false).unwrap();
    let m = next(sessions, id).await;
    if let Some(ask) = m.permits.first() {
        sessions.permit(id, ask, "reject", &[]).unwrap();
        next(sessions, id).await;
    }
    !m.permits.is_empty()
}

#[tokio::test]
async fn an_answer_for_the_session_covers_it_across_a_restart_until_the_permission_mode_changes() {
    let root = workdir("allow-session");
    let (one, two) = (root.join("one"), root.join("two"));
    for dir in [&one, &two, &root.join("state")] {
        fs::create_dir(dir).unwrap();
    }
    let sessions = open(&root);
    let id = sessions.create(new(&one, "`touch a`")).unwrap().id;
    let ask = next(&sessions, &id).await.permits[0].clone();
    let (options, _) = asked(&sessions, &id);
    sessions.permit(&id, &ask, SESSION, &[]).unwrap();
    next(&sessions, &id).await;
    let (_, ends) = asked(&sessions, &id);
    let covered = asks(&sessions, &id, "b").await;
    let risky = asks(&sessions, &id, "c && rm b").await;
    let (risky_options, _) = asked(&sessions, &id);
    let other = sessions.create(new(&two, "`touch a`")).unwrap().id;
    let elsewhere = !next(&sessions, &other).await.permits.is_empty();
    sessions.stop(&other).await.unwrap();
    idle(&sessions).await;
    drop(sessions);

    let sessions = open(&root);
    let restarted = asks(&sessions, &id, "d").await;
    sessions.set_config(&id, None, None, Some(Permission::Auto)).unwrap();
    sessions.set_config(&id, None, None, Some(Permission::Ask)).unwrap();
    let changed = asks(&sessions, &id, "e").await;
    let made: Vec<bool> = ["a", "b", "d", "e"].iter().map(|f| one.join(f).exists()).collect();
    for s in [&id, &other] {
        sessions.delete(s).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(options.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(), ["allow", "reject", SESSION]);
    assert_eq!(options[2], Permit { id: SESSION.into(), name: "Allow touch for session".into(), kind: PermissionOptionKind::AllowAlways, scope: Some(Scope::Session), covers: vec!["touch".into()] });
    assert_eq!(ends, [Resolution::Chosen(SESSION.into())]);
    assert!(!covered, "the next request of the kind is not asked");
    assert!(risky && risky_options.iter().all(|o| o.scope.is_none()), "one that may destroy is, and offers no such answer: {risky_options:?}");
    assert!(elsewhere, "another session asks");
    assert!(!restarted, "a restart keeps it");
    assert!(changed, "a change of permission mode takes it back");
    assert_eq!(made, [true, true, true, false], "the agent heard each allowance as its own allow option");
}

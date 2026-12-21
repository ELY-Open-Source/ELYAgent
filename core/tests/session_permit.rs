mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::PermissionOptionKind;
use ely::acp::Permit;
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Resolution, Status};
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

fn open(root: &Path) -> Arc<Sessions> {
    open_with(root, &[])
}

/// Sessions under `root` with a `stub` agent offering models m1 and m2, given `extra` arguments.
fn open_with(root: &Path, extra: &[&str]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let args: Vec<&str> = ["--touch", "--report-mode", "--config-models", "m1,m2"].into_iter().chain(extra.iter().copied()).collect();
    let decl = stub("stub", &args);
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    for m in ["m1", "m2"] {
        settings.add_model("stub", m).unwrap();
        settings.set_model("stub", m, true, &[]).unwrap();
    }
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn new(dir: &Path, text: &str, permission: Permission) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission, automation: None, remote: false }
}

fn kinds(sessions: &Sessions, id: &str) -> Vec<Kind> {
    store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap().into_iter().map(|e| e.kind).collect()
}

/// The session's metadata once `done` holds for it, waiting at most 30 seconds.
async fn meta_once(sessions: &Sessions, id: &str, done: impl Fn(&Meta) -> bool) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).expect("session listed");
        if done(&meta) {
            return meta;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never reached the state: {meta:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn texts(kinds: &[Kind]) -> Vec<String> {
    kinds.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.clone()) } else { None }).collect()
}

fn outcomes(kinds: &[Kind]) -> Vec<Option<Resolution>> {
    kinds.iter().filter_map(|k| if let Kind::Permission { outcome, .. } = k { Some(outcome.clone()) } else { None }).collect()
}

#[tokio::test]
async fn ask_mode_forwards_requests_and_the_users_choice_decides() {
    let root = workdir("permit-ask");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open(&root);
    let meta = sessions.create(new(&project, "make `touch a.txt`", Permission::Ask)).unwrap();
    let waiting = meta_once(&sessions, &meta.id, |m| !m.permits.is_empty()).await;
    let ask = waiting.permits[0].clone();
    assert!(ask.len() == 32 && ask.bytes().all(|b| b.is_ascii_hexdigit()), "random id {ask}");
    let asked = kinds(&sessions, &meta.id);
    let bad = sessions.permit(&meta.id, &ask, "nope");
    let unknown = sessions.permit(&meta.id, "p0", "allow");
    let after_allow = sessions.permit(&meta.id, &ask, "allow").unwrap();
    let done = meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let allowed = project.join("a.txt").is_file();
    sessions.send(&meta.id, "then `touch b.txt`".into(), Vec::new(), false).unwrap();
    let second = meta_once(&sessions, &meta.id, |m| !m.permits.is_empty()).await.permits[0].clone();
    sessions.permit(&meta.id, &second, "reject").unwrap();
    meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    let rejected = project.join("b.txt").exists();
    let saved: Meta = serde_json::from_slice(&fs::read(root.join("sessions").join(&meta.id).join("session.json")).unwrap()).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    let options = vec![
        Permit { id: "allow".into(), name: "Allow".into(), kind: PermissionOptionKind::AllowOnce },
        Permit { id: "reject".into(), name: "Reject".into(), kind: PermissionOptionKind::RejectOnce },
    ];
    assert!(
        matches!(asked.last(), Some(Kind::Permission { id, tool: Some(tool), options: o, outcome: None }) if *id == ask && tool.id == "touch" && *o == options),
        "{asked:?}"
    );
    assert!(matches!(bad, Err(SessionError::Agent(_))), "an option the agent did not offer is refused: {bad:?}");
    assert!(matches!(unknown, Err(SessionError::Agent(_))), "{unknown:?}");
    assert!(after_allow.permits.is_empty() && done.permits.is_empty() && saved.permits.is_empty());
    assert!(allowed, "allow lets the agent run the tool");
    assert!(!rejected, "reject keeps the agent from running the tool");
    assert_eq!(outcomes(&events), [None, Some(Resolution::Chosen("allow".into())), None, Some(Resolution::Chosen("reject".into()))]);
    assert_eq!(texts(&events), ["stub: make `touch a.txt` [mode: default]", "stub: then `touch b.txt` [mode: default]"]);
}

#[tokio::test]
async fn stop_cancels_a_waiting_request_and_a_restart_rejects_one() {
    let root = workdir("permit-stop");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open(&root);
    let meta = sessions.create(new(&project, "`touch c.txt`", Permission::Ask)).unwrap();
    let waiting = meta_once(&sessions, &meta.id, |m| !m.permits.is_empty()).await.permits[0].clone();
    let copy = root.join("copy");
    let (from, to) = (root.join("sessions").join(&meta.id), copy.join("sessions").join(&meta.id));
    fs::create_dir_all(&to).unwrap();
    for name in ["session.json", "main.jsonl"] {
        fs::copy(from.join(name), to.join(name)).unwrap();
    }
    sessions.stop(&meta.id).await.unwrap();
    let stopped = meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    let after_stop = sessions.permit(&meta.id, &waiting, "allow");
    let late = root.join("late").join("sessions").join(&meta.id);
    fs::create_dir_all(&late).unwrap();
    fs::copy(to.join("session.json"), late.join("session.json")).unwrap();
    fs::copy(from.join("main.jsonl"), late.join("main.jsonl")).unwrap();
    let created = project.join("c.txt").exists();
    sessions.delete(&meta.id).await.unwrap();
    let restarted = open(&copy);
    let reopened = restarted.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let after = kinds(&restarted, &meta.id);
    drop(restarted);
    let again = kinds(&open(&copy), &meta.id);
    let answered = open(&root.join("late"));
    let (kept, unlisted) = (kinds(&answered, &meta.id), answered.list()[0].permits.is_empty());
    drop(answered);
    fs::remove_dir_all(&root).unwrap();
    assert!(stopped.permits.is_empty());
    assert!(after_stop.is_err(), "a stopped request takes no answer: {after_stop:?}");
    assert!(!created, "a cancelled request runs nothing");
    assert_eq!(outcomes(&events), [None, Some(Resolution::Cancelled)]);
    assert!(reopened.permits.is_empty() && reopened.status == Status::Waiting, "{reopened:?}");
    assert_eq!(outcomes(&after), [None, Some(Resolution::Rejected)]);
    assert_eq!(outcomes(&again), outcomes(&after), "the rejection is recorded once");
    assert_eq!(outcomes(&kept), [None, Some(Resolution::Cancelled)], "a request the thread already ended is not rejected again");
    assert!(unlisted, "a saved list the thread contradicts is cleared");
}

#[tokio::test]
async fn plan_mode_uses_the_agents_plan_mode_and_read_only_rules_until_switched_back() {
    let root = workdir("permit-plan");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open(&root);
    let meta = sessions.create(New { model: Some("m1".into()), ..new(&project, "`touch d.txt`", Permission::Plan) }).unwrap();
    meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let planned = project.join("d.txt").exists();
    let switched = sessions.set_config(&meta.id, None, None, Some(Permission::Auto)).unwrap();
    sessions.send(&meta.id, "`touch e.txt`".into(), Vec::new(), false).unwrap();
    meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let events = kinds(&sessions, &meta.id);
    let auto = project.join("e.txt").is_file();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(!planned, "plan mode answers by read-only rules");
    assert_eq!((switched.permission, switched.model.as_deref()), (Permission::Auto, Some("m1")), "a permission-only change keeps the model");
    assert!(auto, "auto approves");
    assert_eq!(outcomes(&events), [], "nothing is forwarded outside ask mode");
    assert_eq!(texts(&events), ["stub: `touch d.txt` [mode: plan]", "stub: `touch e.txt` [mode: default]"]);
}

#[tokio::test]
async fn a_request_during_the_opening_config_is_answered_by_rules_and_later_ones_are_forwarded() {
    let root = workdir("permit-open");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open_with(&root, &["--ask-on-config"]);
    let meta = sessions.create(New { model: Some("m2".into()), ..new(&project, "`touch f.txt`", Permission::Ask) }).unwrap();
    let ask = meta_once(&sessions, &meta.id, |m| !m.permits.is_empty()).await.permits[0].clone();
    let asked = kinds(&sessions, &meta.id);
    sessions.permit(&meta.id, &ask, "allow").unwrap();
    meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let made = project.join("f.txt").is_file();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(
        matches!(asked.as_slice(), [.., Kind::Permission { tool: Some(tool), outcome: None, .. }] if tool.id == "touch"),
        "only the prompt's request is forwarded: {asked:?}"
    );
    assert_eq!(asked.iter().filter(|k| matches!(k, Kind::Permission { .. })).count(), 1, "{asked:?}");
    assert!(made);
}

#[tokio::test]
async fn a_permission_change_while_the_agent_starts_applies_when_it_is_kept() {
    let root = workdir("permit-start");
    let (project, gate) = (root.join("project"), root.join("gate"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&gate).unwrap();
    fs::write(gate.join("hold-m2"), b"1").unwrap();
    let sessions = open_with(&root, &["--config-gate", gate.to_str().unwrap()]);
    let meta = sessions.create(New { model: Some("m2".into()), ..new(&project, "`touch g.txt`", Permission::Auto) }).unwrap();
    let start = Instant::now();
    while !gate.join("entered-m2").exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "the opening config never reached the gate");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let switched = sessions.set_config(&meta.id, None, None, Some(Permission::Ask)).unwrap();
    fs::write(gate.join("release-m2"), b"1").unwrap();
    let ask = meta_once(&sessions, &meta.id, |m| !m.permits.is_empty()).await.permits[0].clone();
    let early = project.join("g.txt").exists();
    sessions.permit(&meta.id, &ask, "reject").unwrap();
    meta_once(&sessions, &meta.id, |m| m.status == Status::Waiting).await;
    let made = project.join("g.txt").exists();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((switched.permission, switched.model.as_deref()), (Permission::Ask, Some("m2")));
    assert!(!early && !made, "the request waits for the user and the rejection holds");
}

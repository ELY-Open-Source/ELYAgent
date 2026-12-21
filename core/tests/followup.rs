mod common;

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{New, SessionError, Sessions};
use ely::store::Status;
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
    New { attach: Vec::new(), dir: dir.to_owned(), agent: agent.to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Default::default(), automation: None, remote: false }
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

/// I43: a follow-up waiting for an agent that never opens its session fails after OPEN instead of waiting forever.
#[tokio::test(start_paused = true)]
async fn a_followup_whose_agent_never_starts_fails_after_open() {
    let root = workdir("session-followup-mute");
    let (project, gate) = (root.join("project"), root.join("gate"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&gate).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("gated", &["--fork", "--new-gate", gate.to_str().unwrap()])])).unwrap();
    let main = sessions.create(new(&project, "gated", "first")).unwrap();
    let began = tokio::time::Instant::now();
    let answer = sessions.followup(&main.id, "q".into(), Vec::new()).await;
    let waited = began.elapsed();
    fs::write(gate.join("release"), "").unwrap();
    sessions.delete(&main.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(&answer, Err(SessionError::Agent(e)) if e.to_string().contains("within 300 s")), "{answer:?}");
    assert!(waited >= ely::acp::OPEN, "{waited:?}");
}

/// I43: a follow-up whose agent never answers session/fork fails after OPEN instead of waiting forever; the clock pauses once the agent is up.
#[tokio::test]
async fn a_followup_whose_fork_never_answers_fails_after_open() {
    let root = workdir("session-followup-fork-mute");
    let (project, gate) = (root.join("project"), root.join("gate"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&gate).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("gated", &["--fork", "--fork-gate", gate.to_str().unwrap()])])).unwrap();
    let main = sessions.create(new(&project, "gated", "first")).unwrap();
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == main.id).map(|m| m.status) != Some(Status::Waiting) {
        assert!(start.elapsed() < Duration::from_secs(30), "the first turn did not end");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::pause();
    let began = tokio::time::Instant::now();
    let answer = sessions.followup(&main.id, "q".into(), Vec::new()).await;
    let waited = began.elapsed();
    tokio::time::resume();
    while !gate.join("fork").exists() && start.elapsed() < Duration::from_secs(40) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let asked = gate.join("fork").exists();
    fs::write(gate.join("release"), "").unwrap();
    sessions.delete(&main.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(asked, "the fork reached the agent");
    assert!(matches!(&answer, Err(SessionError::Agent(e)) if e.to_string().contains("session/fork within 300 s")), "{answer:?}");
    assert!(waited >= ely::acp::OPEN, "{waited:?}");
}

/// T155: a follow-up answers on the enabled model and level it picks without moving the main session's; a model the agent has not enabled is refused before any fork.
#[tokio::test]
async fn a_followup_answers_on_the_model_it_picks() {
    let root = workdir("session-followup-model");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let mut settings = enabled(vec![stub("cfg", &["--fork", "--config-models", "m1,m2", "--report-config"])]);
    for m in ["m1", "m2"] {
        settings.add_model("cfg", m).unwrap();
        settings.set_model("cfg", m, true, &[]).unwrap();
    }
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    let main = sessions.create(New { model: Some("m1".into()), ..new(&project, "cfg", "first") }).unwrap();
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == main.id).map(|m| m.status) != Some(Status::Waiting) {
        assert!(start.elapsed() < Duration::from_secs(30), "the first turn did not end");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let ask = |model: Option<&str>, level: Option<&str>| ely::protocol::Followup { session: main.id.clone(), question: "q".into(), earlier: Vec::new(), model: model.map(str::to_owned), level: level.map(str::to_owned) };
    let picked = sessions.queue_followup(ask(Some("m2"), Some("high"))).unwrap().await.map(|a| a.text);
    let own = sessions.queue_followup(ask(None, None)).unwrap().await.map(|a| a.text);
    let refused = sessions.queue_followup(ask(Some("nope"), None)).err().map(|e| e.to_string());
    sessions.delete(&main.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(picked.unwrap(), "stub: q [cfg: m2/high]");
    assert_eq!(own.unwrap(), "stub: q [cfg: m1/medium]", "the main session keeps its model");
    assert!(refused.as_deref().is_some_and(|e| e.contains("nope")), "{refused:?}");
}

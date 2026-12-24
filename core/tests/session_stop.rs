//! Stopping a turn before its prompt went out. No wait here has a deadline of its own, so a slow machine fails none of them; Core never ending one shows as a test that does not end.

mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use common::{Held, STUB, alive, idle, pid, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{New, Permission, Sessions};
use ely::store::{self, Kind, Status};
use futures_util::poll;

/// A session with one finished turn in `<root>/work`, a repository beside the data directory where a checkpoint that finds a changed `*.held` file writes `.git/held` and waits for `.git/go`.
async fn warm(root: &Path, args: &[&str]) -> (Arc<Sessions>, String) {
    unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/slow.gitconfig")) };
    let work = root.join("work");
    fs::create_dir(&work).unwrap();
    assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&work).status().unwrap().success());
    fs::write(work.join(".gitattributes"), "*.held filter=hold\n").unwrap();
    let mut settings = Settings::default();
    let command = std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    let sessions = Sessions::open(&root.join("data/sessions"), settings).unwrap();
    let new = New { attach: Vec::new(), dir: work, agent: "stub".into(), model: None, level: None, text: "warm".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    assert_eq!(settled(&sessions, &id).await, Status::Waiting);
    (sessions, id)
}

async fn settled(sessions: &Sessions, id: &str) -> Status {
    loop {
        match sessions.meta(id).unwrap().status {
            Status::Running => tokio::time::sleep(Duration::from_millis(10)).await,
            ended => return ended,
        }
    }
}

async fn appears(file: &Path) {
    while !file.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The errors and the replies in the main thread.
fn said(sessions: &Sessions, id: &str) -> (Vec<String>, Vec<String>) {
    let (mut errors, mut texts) = (Vec::new(), Vec::new());
    for event in store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap() {
        match event.kind {
            Kind::Error { message, .. } => errors.push(message),
            Kind::Text { text } => texts.push(text),
            _ => {}
        }
    }
    (errors, texts)
}

/// T55, V120: stops that land while a turn takes its checkpoint, on a multi-thread runtime and with the checkpoint let go ever later after the stop, end the turn without an error and keep the warm agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_during_a_slow_checkpoint_keeps_the_warm_agent() {
    let root = workdir("session-stop-checkpoint");
    let (sessions, id) = warm(&root, &[]).await;
    let (held, go) = (root.join("work/.git/held"), root.join("work/.git/go"));
    for i in 0..5 {
        let gate = Held(root.join("work"));
        fs::write(root.join("work/a.held"), format!("{i}\n")).unwrap();
        sessions.send(&id, format!("cancelled-{i}"), Vec::new(), false).unwrap();
        appears(&held).await;
        let stop = tokio::spawn({
            let (sessions, id) = (sessions.clone(), id.clone());
            async move { sessions.stop(&id).await }
        });
        tokio::time::sleep(Duration::from_millis(10 * i)).await;
        drop(gate);
        stop.await.unwrap().unwrap();
        assert_eq!(sessions.meta(&id).unwrap().status, Status::Waiting);
        fs::remove_file(&held).unwrap();
        fs::remove_file(&go).unwrap();
    }
    // git may hash a file as new as its index again, so the gate stays open from here.
    fs::write(&go, "").unwrap();
    sessions.send(&id, "kept".into(), Vec::new(), false).unwrap();
    let end = settled(&sessions, &id).await;
    let said = said(&sessions, &id);
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((end, said), (Status::Waiting, (Vec::new(), vec!["stub: warm".into(), "stub: kept".into()])));
}

/// V120: the time a checkpoint takes does not count toward the limit of a stop: one that outlasts it by far ends the turn without an error and the agent answers the next message.
#[tokio::test]
async fn a_checkpoint_longer_than_the_stop_limit_keeps_the_warm_agent() {
    let root = workdir("session-stop-long-checkpoint");
    let (sessions, id) = warm(&root, &[]).await;
    let gate = Held(root.join("work"));
    fs::write(root.join("work/a.held"), "x\n").unwrap();
    sessions.send(&id, "cancelled".into(), Vec::new(), false).unwrap();
    appears(&root.join("work/.git/held")).await;
    tokio::time::pause();
    let mut stop = Box::pin(sessions.stop(&id));
    let mut early = poll!(&mut stop).is_ready();
    for _ in 0..60 {
        tokio::time::advance(Duration::from_secs(1)).await;
        early |= poll!(&mut stop).is_ready();
    }
    tokio::time::resume();
    drop(gate);
    stop.await.unwrap();
    let stopped = sessions.meta(&id).unwrap().status;
    sessions.send(&id, "kept".into(), Vec::new(), false).unwrap();
    let end = settled(&sessions, &id).await;
    let said = said(&sessions, &id);
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(!early, "the stop returned while the checkpoint still ran");
    assert_eq!((stopped, end, said), (Status::Waiting, Status::Waiting, (Vec::new(), vec!["stub: warm".into(), "stub: kept".into()])));
}

/// V120: once the checkpoint is over the limit holds: an agent that never answers the mode set before the prompt is given up 10 s after the stop, no sooner.
#[tokio::test]
async fn an_agent_stuck_before_the_prompt_is_given_up_at_the_stop_limit() {
    let root = workdir("session-stop-stuck");
    let gate = root.join("gate");
    fs::create_dir(&gate).unwrap();
    let (sessions, id) = warm(&root, &["--config-models", "m1", "--modes", "default,agent", "--mode-option", "default", "--config-gate", gate.to_str().unwrap()]).await;
    idle(&sessions).await;
    fs::write(gate.join("hold-plan"), "").unwrap();
    sessions.set_config(&id, None, None, Some(Permission::Plan)).unwrap();
    sessions.send(&id, "cancelled".into(), Vec::new(), false).unwrap();
    appears(&gate.join("entered-plan")).await;
    tokio::time::pause();
    let mut stop = Box::pin(sessions.stop(&id));
    let mut early = poll!(&mut stop).is_ready();
    tokio::time::advance(Duration::from_millis(9_900)).await;
    early |= poll!(&mut stop).is_ready();
    let before = sessions.meta(&id).unwrap().status;
    tokio::time::advance(Duration::from_millis(200)).await;
    early |= poll!(&mut stop).is_ready();
    tokio::time::resume();
    stop.await.unwrap();
    let after = sessions.meta(&id).unwrap();
    // The stub answers by itself after 30 s, which would keep its process.
    let (given_up, said) = (!alive(pid(&after)), said(&sessions, &id));
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(!early, "the stop returned before its limit");
    assert!(given_up, "the stop waited for the agent's answer instead of its limit");
    assert_eq!((before, after.status, said.1), (Status::Running, Status::Waiting, vec!["stub: warm".to_owned()]));
}

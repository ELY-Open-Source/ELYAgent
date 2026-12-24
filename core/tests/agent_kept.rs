//! I06 across a failed save and a stop at once: which agent the next turn talks to.

mod common;

use std::fs;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::{Kind, Status};
use serde_json::Value;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

const WAIT: Duration = Duration::from_secs(30);

/// Holds the turn whose agent was not kept until a stop has reached it.
struct Gate {
    lines: Arc<Mutex<Vec<String>>>,
    refused: Mutex<Sender<()>>,
}

#[derive(Default)]
struct Message(String);

impl Visit for Message {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

fn stopped(lines: &Mutex<Vec<String>>) -> bool {
    lines.lock().unwrap().iter().any(|l| l.starts_with("turn aborted") || l.starts_with("stop marked"))
}

impl<S: tracing::Subscriber> Layer<S> for Gate {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Message::default();
        event.record(&mut line);
        let refused = line.0.starts_with("agent not kept");
        self.lines.lock().unwrap().push(line.0);
        if refused {
            self.refused.lock().unwrap().send(()).unwrap();
            let start = Instant::now();
            while !stopped(&self.lines) && start.elapsed() < WAIT {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }
}

async fn settled(sessions: &Sessions, id: &str) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).unwrap();
        if meta.status != Status::Running {
            return meta;
        }
        assert!(start.elapsed() < WAIT, "still running: {meta:?}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// I06 (B406): when a new agent's session cannot be saved and its turn is stopped just then, the next message is answered in another session, the one session.json names.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i06_an_agent_that_could_not_be_saved_is_not_used_after_a_stop() {
    let ((refused_tx, refused), lines) = (channel(), Arc::new(Mutex::new(Vec::new())));
    tracing_subscriber::registry().with(Gate { lines: lines.clone(), refused: Mutex::new(refused_tx) }).init();
    let dir = workdir("agent-kept");
    let (work, gate, opened, kept) = (dir.join("work"), dir.join("gate"), dir.join("opened"), dir.join("kept"));
    for d in [&work, &gate, &kept] {
        fs::create_dir_all(d).unwrap();
    }
    let mut settings = Settings::default();
    let command = [STUB, "--new-gate", gate.to_str().unwrap(), "--mcp-log", opened.to_str().unwrap(), "--load", kept.to_str().unwrap()].map(str::to_owned).to_vec();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    let sessions = Sessions::open(&dir.join("sessions"), settings).unwrap();
    let id = sessions.create(New { attach: Vec::new(), dir: work, agent: "stub".into(), model: None, level: None, text: "first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    let start = Instant::now();
    while !gate.join("new").exists() {
        assert!(start.elapsed() < WAIT, "session/new never reached the gate");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let file = dir.join("sessions").join(&id).join("session.json");
    let saved = fs::read(&file).unwrap();
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    fs::write(gate.join("release"), "").unwrap();
    tokio::task::block_in_place(|| refused.recv_timeout(WAIT)).expect("the agent was kept although session.json could not be saved");
    sessions.stop(&id).await.unwrap();
    let reached = stopped(&lines);
    settled(&sessions, &id).await;
    fs::remove_dir(&file).unwrap();
    fs::write(&file, &saved).unwrap();
    sessions.send(&id, "second".into(), Vec::new(), false).unwrap();
    let after = settled(&sessions, &id).await;
    let stored: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let events = ely::store::read(&sessions.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap();
    let answered = events.iter().any(|e| matches!(&e.kind, Kind::Text { text } if text == "stub: second"));
    let opened = fs::read_to_string(&opened).unwrap().lines().count();
    // The stub keeps each session's messages in a file of that session's id.
    let took: Vec<(String, String)> = fs::read_dir(&kept).unwrap().map(|f| f.unwrap()).map(|f| (f.file_name().into_string().unwrap(), fs::read_to_string(f.path()).unwrap())).collect();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&dir).unwrap();
    let lines = lines.lock().unwrap();
    assert!(reached, "the stop came after the turn had ended: {lines:#?}");
    assert!(after.status == Status::Waiting && answered, "{after:?}: {lines:#?}");
    assert_eq!(opened, 2, "agent sessions opened");
    let [(session, message)] = took.as_slice() else { panic!("sessions that took a message: {took:?}") };
    assert_eq!(message, "stub: second\n");
    assert_eq!((stored["acp"].as_str(), after.acp.as_deref()), (Some(session.as_str()), Some(session.as_str())), "the session in session.json, in memory");
}

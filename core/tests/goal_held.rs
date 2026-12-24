//! I12 through a whole turn: what becomes of a Goal turn held back at its limit when the limit or Goal changes before it ends.

mod common;

use std::fs;
use std::path::Path;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::{ErrorKind, GoalLimit};
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::{Kind, Status};
use serde_json::{Value, json};
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

const WAIT: Duration = Duration::from_secs(30);

/// Keeps the log lines and tells when a turn was held back, waiting with the session lock held so that a change made then is next in line for it.
struct Gate {
    lines: Arc<Mutex<Vec<String>>>,
    held: Mutex<Sender<()>>,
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

impl<S: tracing::Subscriber> Layer<S> for Gate {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Message::default();
        event.record(&mut line);
        let held = line.0.contains("held back at its limit");
        self.lines.lock().unwrap().push(line.0);
        if held {
            self.held.lock().unwrap().send(()).unwrap();
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

fn settings(log: &Path) -> Settings {
    let mut settings = Settings::default();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into(), "--log".into(), log.to_str().unwrap().into()], main: Params::default(), worker: Params { mode: None, args: Vec::new() } }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings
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

/// The prompts the agent took so far, as its own log has them.
fn taken(log: &Path) -> Vec<String> {
    fs::read_to_string(log).unwrap_or_default().lines().filter(|l| l.starts_with("start ")).map(str::to_owned).collect()
}

fn thread(root: &Path, id: &str) -> Vec<Kind> {
    ely::store::read(&root.join(id).join("main.jsonl"), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).collect()
}

/// Resumes a Goal at its limit and makes `change` once its turn is held back; None when the turn ended before the change, else what the session became and recorded since and the prompts the agent took.
async fn held(dir: &Path, change: &str, gate: &Receiver<()>, lines: &Mutex<Vec<String>>) -> Option<(Status, Vec<Kind>, Vec<String>)> {
    let (root, work) = (dir.join("sessions"), dir.join("work"));
    fs::create_dir_all(&work).unwrap();
    let log = dir.join("prompts.log");
    let sessions = Sessions::open(&root, settings(&log)).unwrap();
    let id = sessions.create(New { attach: Vec::new(), dir: work, agent: "stub".into(), model: None, level: None, text: "hi".into(), swarm: None, goal: false, permission: Permission::default(), automation: None, remote: false }).unwrap().id;
    settled(&sessions, &id).await;
    idle(&sessions).await;
    drop(sessions);
    let file = root.join(&id).join("session.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    for (key, value) in [("goal", json!(true)), ("resume", json!(true)), ("status", json!("running")), ("limit", json!({"turns": 1})), ("goal_turns", json!(1))] {
        saved[key] = value;
    }
    saved.as_object_mut().unwrap().remove("acp");
    fs::write(&file, saved.to_string()).unwrap();
    let (before, told) = (thread(&root, &id).len(), taken(&log).len());
    assert!(told > 0, "{change}: the agent logged no prompt of the first turn");
    let sessions = Sessions::open(&root, settings(&log)).unwrap();
    lines.lock().unwrap().clear();
    sessions.resume();
    tokio::task::block_in_place(|| gate.recv_timeout(WAIT)).unwrap_or_else(|_| panic!("{change}: no turn was held back: {:?}", thread(&root, &id)));
    let limit = GoalLimit { turns: (change == "raised").then_some(5), tokens: None };
    sessions.set_goal(&id, change != "Goal off", false, (change != "Goal off").then_some(limit)).unwrap();
    let status = settled(&sessions, &id).await.status;
    idle(&sessions).await;
    // A prompt sent just now is still on its way to the agent.
    tokio::time::sleep(Duration::from_millis(500)).await;
    drop(sessions);
    let lines = lines.lock().unwrap();
    let at = |texts: &[&str]| lines.iter().position(|l| texts.contains(&l.as_str()));
    let changed = at(&["Goal limit changed", "Goal switched"]).unwrap();
    at(&["turn ended"]).is_some_and(|end| changed < end).then(|| (status, thread(&root, &id).split_off(before), taken(&log).split_off(told)))
}

/// I12 (B203), each way to lift the limit: a Goal turn held back at its limit sends no prompt and ends stuck with the limit it was held at, although the limit was raised or cleared or Goal turned off before it ended.
#[tokio::test(flavor = "multi_thread")]
async fn i12_a_held_turn_ends_with_its_own_limit_whatever_changes_meanwhile() {
    let ((held_tx, gate), lines) = (channel(), Arc::new(Mutex::new(Vec::new())));
    tracing_subscriber::registry().with(Gate { lines: lines.clone(), held: Mutex::new(held_tx) }).init();
    let dir = workdir("goal-held");
    for change in ["raised", "cleared", "Goal off"] {
        let mut got = None;
        for n in 0..10 {
            got = held(&dir.join(format!("{change}-{n}")), change, &gate, &lines).await;
            if got.is_some() {
                break;
            }
        }
        let (status, after, prompts) = got.unwrap_or_else(|| panic!("{change}: the turn ended before the change 10 times"));
        assert_eq!(status, Status::Stuck, "{change}: {after:?}");
        assert_eq!(prompts, Vec::<String>::new(), "{change}: the agent took a prompt: {after:?}");
        let errors: Vec<_> = after.iter().filter_map(|k| if let Kind::Error { message, kind } = k { Some((message.as_str(), *kind)) } else { None }).collect();
        assert_eq!(errors, [("Goal limit of 1 turns reached", Some(ErrorKind::GoalLimit))], "{change}: {after:?}");
    }
    fs::remove_dir_all(&dir).unwrap();
}

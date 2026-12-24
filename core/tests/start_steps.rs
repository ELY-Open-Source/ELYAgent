//! I06, I20: a stop or a delete that comes while a turn waits for its agent, at each step the agent can be slow at.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::Followup;
use ely::session::{Meta, New, Permission, SessionError, Sessions};
use ely::store::{Kind, Status};
use serde_json::Value;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

const WAIT: Duration = Duration::from_secs(30);

/// The turns Core gave up on because they outlasted the limit of a stop.
#[derive(Clone, Default)]
struct GivenUp(Arc<Mutex<Vec<String>>>);

#[derive(Default)]
struct Line(String);

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.0 += &format!("{}={value:?} ", field.name());
    }
}

impl<S: tracing::Subscriber> Layer<S> for GivenUp {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Line::default();
        event.record(&mut line);
        if line.0.contains("turn did not end after cancel") {
            self.0.lock().unwrap().push(line.0);
        }
    }
}

/// Where the agent stops answering until it is let go.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Step {
    Initialize,
    NewSession,
    /// Setting the model of a session just opened.
    Model,
    /// Setting the plan mode on an agent kept from the turn before.
    Mode,
}

fn open(root: &Path) -> Arc<Sessions> {
    let gate = root.join("gate");
    let path = |p: PathBuf| p.to_str().unwrap().to_owned();
    let mut command: Vec<String> = [STUB, "--fork", "--config-models", "m1,m2", "--modes", "solo", "--mode-option", "default", "--log"].map(str::to_owned).to_vec();
    command.extend([path(root.join("prompts")), "--config-gate".into(), path(gate.clone()), "--load".into(), path(root.join("kept"))]);
    if gate.join("hang").exists() {
        command.extend(["--hang-once".into(), path(gate.join("hung"))]);
    }
    if gate.join("hold-new").exists() {
        command.extend(["--new-gate".into(), path(gate)]);
    }
    let mut settings = Settings::default();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params { args: Vec::new(), mode: Some("plan".into()) } }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings.add_model("stub", "m2").unwrap();
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).unwrap()
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < WAIT, "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// The main thread's prompts the agent read.
fn prompts(root: &Path) -> Vec<String> {
    fs::read_to_string(root.join("prompts")).unwrap_or_default().lines().filter_map(|l| l.strip_prefix("start stub: ")).filter(|p| p.starts_with('m')).map(str::to_owned).collect()
}

async fn case(root: PathBuf, step: Step, delete: bool, asking: bool) {
    let case = format!("{step:?}, delete {delete}, follow-up {asking}");
    let (work, gate) = (root.join("work"), root.join("gate"));
    for dir in [&work, &gate, &root.join("kept")] {
        fs::create_dir_all(dir).unwrap();
    }
    let (hold, reached, release) = match step {
        Step::Initialize => ("hang", "hung", "unused"),
        Step::NewSession => ("hold-new", "new", "release"),
        Step::Model => ("hold-m2", "entered-m2", "release-m2"),
        Step::Mode => ("hold-plan", "entered-plan", "release-plan"),
    };
    fs::write(gate.join(hold), "").unwrap();
    let sessions = open(&root);
    let first = if step == Step::Mode { "m-warm" } else { "m-ended" };
    let model = (step == Step::Model).then(|| "m2".to_owned());
    let id = sessions.create(New { attach: Vec::new(), dir: work, agent: "stub".into(), model, level: None, text: first.into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    if step == Step::Mode {
        until("the first turn ends", || meta(&sessions, &id).status != Status::Running).await;
        sessions.set_config(&id, None, None, Some(Permission::Plan)).unwrap();
        sessions.send(&id, "m-ended".into(), Vec::new(), false).unwrap();
    }
    until(&format!("the agent stands still: {case}"), || gate.join(reached).exists()).await;
    // Queued here, before the stop or delete is asked.
    let asked = asking.then(|| tokio::spawn(sessions.queue_followup(Followup { session: id.clone(), question: "q".into(), earlier: Vec::new(), model: None, level: None }).unwrap()));
    let ending = {
        let (sessions, id) = (sessions.clone(), id.clone());
        tokio::spawn(async move { if delete { sessions.delete(&id).await } else { sessions.stop(&id).await } })
    };
    // Only the mode is waited for; every other step is given up with the agent still standing still.
    if step == Step::Mode {
        let file = root.join("sessions").join(&id).join("session.json");
        until(&format!("the stop has come: {case}"), || fs::read(&file).is_ok_and(|saved| serde_json::from_slice::<Value>(&saved).unwrap()["status"] == "waiting")).await;
        assert!(!ending.is_finished(), "{case}: ended before the agent answered");
        fs::write(gate.join(release), "").unwrap();
    }
    tokio::time::timeout(WAIT, ending).await.unwrap_or_else(|_| panic!("{case}: never ended")).unwrap().unwrap_or_else(|e| panic!("{case}: {e}"));
    fs::write(gate.join(release), "").unwrap();
    if delete {
        assert!(sessions.list().is_empty() && !root.join("sessions").join(&id).exists(), "{case}");
    } else {
        let errors: Vec<Kind> = ely::store::read(&sessions.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).filter(|k| matches!(k, Kind::Error { .. })).collect();
        assert_eq!((meta(&sessions, &id).status, errors), (Status::Waiting, vec![]), "{case}");
        sessions.send(&id, "m-after".into(), Vec::new(), false).unwrap();
        until(&format!("the next turn ends: {case}"), || meta(&sessions, &id).status != Status::Running).await;
        assert_eq!(meta(&sessions, &id).status, Status::Waiting, "{case}: the next turn");
    }
    if let Some(asked) = asked {
        let answer = tokio::time::timeout(WAIT, asked).await.unwrap_or_else(|_| panic!("{case}: the follow-up never ended")).unwrap();
        assert!(!delete || matches!(answer, Err(SessionError::NotFound(_))), "{case}: {answer:?}");
    }
    idle(&sessions).await;
    let mut want = Vec::new();
    want.extend((step == Step::Mode).then_some("m-warm"));
    want.extend((!delete).then_some("m-after"));
    assert_eq!(prompts(&root), want, "{case}: the prompts the agent read");
}

/// I06 (B026): a turn stopped or deleted while it waits for its agent ends and its prompt never reaches the agent, and a follow-up queued before that ends too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i06_a_turn_ended_while_it_waits_for_its_agent_sends_no_prompt() {
    let given_up = GivenUp::default();
    tracing_subscriber::registry().with(given_up.clone()).init();
    let root = workdir("start-steps");
    let mut tasks = tokio::task::JoinSet::new();
    for step in [Step::Initialize, Step::NewSession, Step::Model, Step::Mode] {
        for delete in [false, true] {
            for asking in [false, true] {
                tasks.spawn(case(root.join(format!("{step:?}-{delete}-{asking}")), step, delete, asking));
            }
        }
    }
    let mut cases = 0;
    while let Some(done) = tasks.join_next().await {
        done.unwrap();
        cases += 1;
    }
    let start = Instant::now();
    // On Windows an agent's log is held until its process has ended.
    while let Err(e) = fs::remove_dir_all(&root) {
        assert!(start.elapsed() < WAIT, "{e}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(*given_up.0.lock().unwrap(), Vec::<String>::new(), "turns given up on at the limit of a stop");
    assert_eq!(cases, 16);
}

//! I43: a request that needs an agent gets an answer although the agent stops answering, at whichever step it does.

mod common;

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::acp::OPEN;
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::{Followup, Role};
use ely::session::{AskError, Asked, New, Permission, Sessions, Swarm};
use ely::store::{self, Kind, Status};
use tokio::task::JoinHandle;

const WAIT: Duration = Duration::from_secs(30);

fn agent(args: &[&str]) -> Decl {
    Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: std::iter::once(&STUB).chain(args).map(|a| (*a).to_owned()).collect(), main: Params::default(), worker: Params::default() }
}

fn settings(args: &[&str]) -> Settings {
    let mut settings = Settings::default();
    settings.add_custom(agent(args)).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings
}

/// Waits in real time for the file the agent writes when it stops at a step.
async fn at(file: &Path) {
    let start = Instant::now();
    while !file.exists() {
        assert!(start.elapsed() < WAIT, "the agent never came to {}", file.display());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// What `asked` ends with: the clock jumps to just before OPEN, when nothing may have ended, then past it; what is left to do gets some real time.
async fn past_open(asked: JoinHandle<String>, case: &str) -> String {
    tokio::time::pause();
    tokio::time::sleep(OPEN - Duration::from_secs(5)).await;
    assert!(!asked.is_finished(), "{case}: ended before {OPEN:?}");
    tokio::time::sleep(Duration::from_secs(10)).await;
    tokio::time::resume();
    tokio::time::timeout(Duration::from_secs(10), asked).await.unwrap_or_else(|_| panic!("{case}: still waits well past {OPEN:?}")).unwrap()
}

async fn followup(root: &Path, step: &str) -> String {
    let (work, gate, kept) = (root.join("work"), root.join("gate"), root.join("kept"));
    for dir in [&work, &gate, &kept] {
        fs::create_dir_all(dir).unwrap();
    }
    let gate_arg = gate.to_str().unwrap();
    let usual = ["--fork", "--load", kept.to_str().unwrap()];
    let open = |more: &[&str]| Sessions::open(&root.join("sessions"), settings(&[&usual[..], more].concat())).unwrap();
    let mut sessions = open(&[]);
    let id = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "stub".into(), model: None, level: None, text: "hi".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    let start = Instant::now();
    while sessions.list()[0].status == Status::Running {
        assert!(start.elapsed() < WAIT, "the first turn never ended");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    idle(&sessions).await;
    drop(sessions);
    let (args, mark): (&[&str], _) = match step {
        "initialize" => (&["--hang-init"], None),
        "session/fork" => (&["--fork-gate", gate_arg], Some("fork")),
        _ => panic!("{step}"),
    };
    sessions = open(args);
    let (asking, of) = (sessions.clone(), id.clone());
    let asked = tokio::spawn(async move { asking.followup(&of, "q".into(), Vec::new()).await.unwrap_err().to_string() });
    if let Some(mark) = mark {
        at(&gate.join(mark)).await;
    }
    let ended = past_open(asked, step).await;
    fs::write(gate.join("release"), "").unwrap();
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    ended
}

async fn catalog(root: &Path, step: &str) -> String {
    let gate = root.join("gate");
    fs::create_dir_all(&gate).unwrap();
    let args: &[&str] = if step == "initialize" { &["--hang-init"] } else { &["--new-gate", gate.to_str().unwrap()] };
    let (decl, cwd) = (agent(args), root.to_owned());
    let asked = tokio::spawn(async move { ely::agents::catalog(&decl, &cwd).await.1.unwrap_err().to_string() });
    if step == "session/new" {
        at(&gate.join("new")).await;
    }
    let ended = past_open(asked, step).await;
    fs::write(gate.join("release"), "").unwrap();
    ended
}

/// I43 (B379, B601): when an agent stops at initialize, session/new or session/fork, the request that waits for it fails in the end instead of waiting without a limit.
#[tokio::test]
async fn i43_an_agent_that_stops_answering_fails_the_request() {
    let root = workdir("hung-agents");
    for (entry, step) in [("catalog", "initialize"), ("catalog", "session/new"), ("followup", "initialize"), ("followup", "session/fork")] {
        let dir = root.join(format!("{entry}-{}", step.replace('/', "-")));
        fs::create_dir(&dir).unwrap();
        let said = if entry == "catalog" { catalog(&dir, step).await } else { followup(&dir, step).await };
        assert!(said.contains("within 300 s"), "{entry}, {step}: {said}");
    }
    fs::remove_dir_all(&root).unwrap();
}

/// I43 (B732): when an agent never answers the model or level set for a follow-up, that follow-up fails in the end instead of waiting without a limit, and the one behind it is answered.
#[tokio::test]
async fn i43_a_followup_whose_agent_never_takes_its_model_or_level_fails_and_the_next_is_answered() {
    let root = workdir("hung-config");
    // What is held, what the session waits to take, what the follow-up picks, and what the next one runs on.
    let cases = [
        ("model", "m2", [None, None], [Some("m2"), None], "m1/medium"),
        ("level", "high", [None, None], [None, Some("high")], "m1/medium"),
        ("model-then-level", "high", [None, None], [Some("m2"), Some("high")], "m1/medium"),
        ("own-model", "m2", [Some("m2"), None], [None, None], "m2/medium"),
        ("own-level", "high", [Some("m1"), Some("high")], [None, None], "m1/high"),
    ];
    for (case, held, own, [model, level], next) in cases {
        let (work, gate) = (root.join(format!("{case}-work")), root.join(format!("{case}-gate")));
        for dir in [&work, &gate] {
            fs::create_dir(dir).unwrap();
        }
        let mut settings = settings(&["--fork", "--config-models", "m1,m2", "--report-config", "--config-gate", gate.to_str().unwrap()]);
        for m in ["m1", "m2"] {
            settings.add_model("stub", m).unwrap();
            settings.set_model("stub", m, true, &[]).unwrap();
        }
        let sessions = Sessions::open(&root.join(format!("{case}-sessions")), settings).unwrap();
        let id = sessions.create(New { attach: Vec::new(), dir: work, agent: "stub".into(), model: Some("m1".into()), level: None, text: "hi".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
        let start = Instant::now();
        while sessions.list()[0].status == Status::Running {
            assert!(start.elapsed() < WAIT, "{case}: the first turn never ended");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        if own != [None, None] {
            let [model, level] = own.map(|o| o.map(str::to_owned));
            sessions.set_config(&id, model, level, None).unwrap();
        }
        fs::write(gate.join(format!("hold-{held}")), "").unwrap();
        let ask = |question: &str, model: Option<&str>, level: Option<&str>| {
            let ask = Followup { session: id.clone(), question: question.into(), earlier: Vec::new(), model: model.map(str::to_owned), level: level.map(str::to_owned) };
            let answer = sessions.queue_followup(ask).unwrap();
            tokio::spawn(async move { answer.await.map_or_else(|e| format!("failed: {e}"), |a| a.text) })
        };
        let (asked, behind) = (ask("held", model, level), ask("behind", None, None));
        at(&gate.join(format!("entered-{held}"))).await;
        // Only the request on its way is held; the same value set for the next follow-up is answered.
        fs::remove_file(gate.join(format!("hold-{held}"))).unwrap();
        let said = past_open(asked, case).await;
        assert!(said.starts_with("failed: ") && said.contains("session/set_config_option within 300 s"), "{case}: {said}");
        let answer = tokio::time::timeout(WAIT, behind).await.unwrap_or_else(|_| panic!("{case}: the next follow-up waits still")).unwrap();
        assert_eq!(answer, format!("stub: behind [cfg: {next}]"), "{case}");
        fs::write(gate.join(format!("release-{held}")), "").unwrap();
        sessions.delete(&id).await.unwrap();
        idle(&sessions).await;
    }
    fs::remove_dir_all(&root).unwrap();
}

/// What reading a consult gave: its reply, that it still runs, or why it failed.
fn heard(asked: Result<Asked, AskError>) -> String {
    match asked {
        Ok(Asked::Reply(text)) => text,
        Ok(Asked::Pending(_)) => "pending".into(),
        Err(e) => format!("failed: {e}"),
    }
}

/// Waits in real time until Core agrees to stop, as `/api/quit` asks it to.
async fn quits(sessions: &Sessions) {
    let start = Instant::now();
    while !sessions.close_if_idle() {
        assert!(start.elapsed() < WAIT, "Core never agreed to stop");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// I43 (B734): when a Worker's agent never starts, its consult fails in the end instead of waiting without a limit, a consult that waited for its slot is answered, and Core can stop again.
#[tokio::test]
async fn i43_a_worker_that_never_starts_fails_its_consult_and_frees_its_slot() {
    let root = workdir("hung-worker");
    let (work, gate) = (root.join("work"), root.join("gate"));
    for dir in [&work, &gate] {
        fs::create_dir(dir).unwrap();
    }
    let (once, gate_arg) = (gate.join("init"), gate.to_str().unwrap());
    let agents: [(&str, &[&str]); 5] = [
        ("main", &["--delay", "60"]),
        ("init", &["--hang-once", once.to_str().unwrap()]),
        ("open", &["--new-gate", gate_arg]),
        ("model", &["--config-models", "m1,m2", "--config-gate", gate_arg]),
        ("fast", &[]),
    ];
    let mut settings = Settings::default();
    for (id, args) in agents {
        let worker = Params { mode: (id == "model").then(|| "read-only".into()), ..Params::default() };
        let decl = Decl { id: id.into(), name: id.into(), worker, ..agent(args) };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent(id, true, &[Found { id: id.into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    }
    settings.add_model("model", "m2").unwrap();
    settings.set_model("model", "m2", true, &[]).unwrap();
    fs::write(gate.join("hold-m2"), "").unwrap();
    let held = ["init", "open", "model"];
    let workers = held.iter().chain(&["fast"]).map(|id| Role { name: (*id).into(), agent: (*id).into(), model: (*id == "model").then(|| "m2".into()), level: None }).collect();
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    let swarm = Swarm { workflow: "wf".into(), workers, prompt: "A\n".into() };
    let id = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "main".into(), model: None, level: None, text: "hi".into(), swarm: Some(swarm), goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    let ticket = |n: usize| format!("{n:032x}");
    for (n, role) in held.iter().enumerate() {
        sessions.ask(None, &work, role, &ticket(n), "first".into()).unwrap();
    }
    for mark in ["init", "new", "entered-m2"] {
        at(&gate.join(mark)).await;
    }
    for (n, role) in held.iter().chain(&["fast"]).enumerate() {
        sessions.ask(None, &work, role, &ticket(10 + n), "next".into()).unwrap();
    }
    fs::remove_file(gate.join("hold-m2")).unwrap();
    sessions.stop(&id).await.unwrap();
    assert!(!sessions.close_if_idle(), "Core agreed to stop while Workers started");
    tokio::time::pause();
    tokio::time::sleep(OPEN - Duration::from_secs(30)).await;
    for n in (0..3).chain(10..14) {
        assert_eq!(heard(sessions.wait(&ticket(n), Duration::ZERO).await), "pending", "consult {n} ended before {OPEN:?}");
    }
    tokio::time::sleep(Duration::from_secs(60)).await;
    for (n, role) in held.iter().enumerate() {
        let said = heard(sessions.wait(&ticket(n), Duration::ZERO).await);
        assert!(said.starts_with("failed: ") && said.contains("did not start within 300 s"), "{role}: {said}");
    }
    tokio::time::resume();
    fs::write(gate.join("release"), "").unwrap();
    for (n, role) in held.iter().chain(&["fast"]).enumerate() {
        assert_eq!(heard(sessions.wait(&ticket(10 + n), WAIT).await), "stub: next", "{role}");
        let thread: Vec<Kind> = store::read(&sessions.thread_path(&id, role).unwrap(), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).collect();
        let answers: Vec<&str> = thread.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.as_str()) } else { None }).collect();
        let failed = thread.iter().filter(|k| matches!(k, Kind::Error { .. })).count();
        assert_eq!((answers, failed), (vec!["stub: next"], usize::from(*role != "fast")), "{role}'s own thread");
    }
    quits(&sessions).await;
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

/// I43 (B735): when a first turn's title is never answered, it is given up in the end and the title stays, while the user's follow-up behind it is still waited for.
#[tokio::test]
async fn i43_a_title_that_never_comes_is_given_up_and_the_users_followup_is_not() {
    let root = workdir("hung-title");
    let (work, log) = (root.join("work"), root.join("prompts.log"));
    fs::create_dir(&work).unwrap();
    // Each answer takes 5 s of the agent's own time, which Core's clock, once paused, passes in no time.
    let sessions = Sessions::open(&root.join("sessions"), settings(&["--fork", "--slow-fork", "--delay", "5", "--log", log.to_str().unwrap()])).unwrap();
    let id = sessions.create(New { attach: Vec::new(), dir: work, agent: "stub".into(), model: None, level: None, text: "hi".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    let took = async |question: &str| {
        let start = Instant::now();
        while !fs::read_to_string(&log).unwrap_or_default().contains(&format!("start stub: {question}")) {
            assert!(start.elapsed() < WAIT, "the agent never took {question}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    took("Write a title").await;
    let ask = Followup { session: id.clone(), question: "behind".into(), earlier: Vec::new(), model: None, level: None };
    let answer = sessions.queue_followup(ask).unwrap();
    let behind = tokio::spawn(async move { answer.await.map_or_else(|e| format!("failed: {e}"), |a| a.text) });
    assert!(!sessions.close_if_idle(), "Core agreed to stop while a title was made");
    tokio::time::pause();
    tokio::time::sleep(OPEN - Duration::from_secs(30)).await;
    tokio::time::resume();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let early = fs::read_to_string(&log).unwrap();
    assert!(!early.contains("start stub: behind") && !early.contains("end stub: Write"), "the title was given up before {OPEN:?}, or came: {early}");
    tokio::time::pause();
    tokio::time::sleep(Duration::from_secs(60)).await;
    tokio::time::resume();
    took("behind").await;
    let given_up = fs::read_to_string(&log).unwrap();
    assert!(!given_up.contains("end stub: Write"), "the title was answered before it was given up: {given_up}");
    tokio::time::pause();
    tokio::time::sleep(3 * OPEN).await;
    assert!(!behind.is_finished(), "the user's follow-up was given up");
    tokio::time::resume();
    assert_eq!(tokio::time::timeout(WAIT, behind).await.expect("the user's follow-up is answered").unwrap(), "stub: behind");
    let starts: Vec<String> = fs::read_to_string(&log).unwrap().lines().filter_map(|l| l.strip_prefix("start stub: ")).map(|l| l.chars().take(6).collect()).collect();
    assert_eq!(starts, ["hi", "Write ", "behind"], "what the agent was asked, in order");
    quits(&sessions).await;
    assert_eq!(sessions.meta(&id).unwrap().title, "hi");
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

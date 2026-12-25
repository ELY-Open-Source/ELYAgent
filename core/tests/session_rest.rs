//! Agents nobody has used for 30 minutes end, and the session goes on in a new one.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, alive, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::Role;
use ely::session::{Asked, New, Permission, Sessions, Swarm};
use ely::store::{self, Kind, Status};

/// A resumed stub adds what it heard before to its answers, so this in one means a new process gave it.
const RESUMED: &str = "(earlier: ";

struct Rig {
    root: PathBuf,
    project: PathBuf,
    sessions: Arc<Sessions>,
    id: String,
}

/// The sessions under `root` with the stub run with `args`, resuming sessions if `load`.
fn open(root: &Path, args: &[&str], load: bool) -> Arc<Sessions> {
    let state = root.join("state");
    let mut settings = Settings::default();
    let load = if load { vec!["--load".to_owned(), state.to_str().unwrap().to_owned()] } else { Vec::new() };
    let command = std::iter::once(STUB.to_owned()).chain(args.iter().map(|a| (*a).to_owned())).chain(load).collect();
    let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() };
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    tokio::spawn(Sessions::rest(Arc::downgrade(&sessions)));
    sessions
}

async fn rig(name: &str, args: &[&str], load: bool, workers: Vec<Role>) -> Rig {
    let root = workdir(name);
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    fs::create_dir(root.join("state")).unwrap();
    let sessions = open(&root, args, load);
    let swarm = (!workers.is_empty()).then(|| Swarm { workflow: "w".into(), workers, prompt: "p".into() });
    let id = sessions.create(New { attach: Vec::new(), dir: project.clone(), agent: "stub".into(), model: None, level: None, text: "one".into(), swarm, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    Rig { root, project, sessions, id }
}

impl Rig {
    async fn settled(&self) {
        let start = Instant::now();
        while self.sessions.list()[0].status == Status::Running {
            assert!(start.elapsed() < Duration::from_secs(30));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// The agent's answer to `text`.
    async fn answer(&self, text: &str) -> String {
        self.sessions.send(&self.id, text.into(), Vec::new(), false).unwrap();
        self.settled().await;
        let events = store::read(&self.sessions.thread_path(&self.id, "main").unwrap(), 0, 1000).unwrap();
        // Only what follows this message; a turn that failed has none.
        let at = events.iter().rposition(|e| matches!(&e.kind, Kind::User { text: t, .. } if t == text)).unwrap();
        let said = events[at..].iter().find_map(|e| if let Kind::Text { text } = &e.kind { Some(text.clone()) } else { None });
        said.unwrap_or_else(|| panic!("no answer to {text:?}: {:?}", &events[at..]))
    }

    async fn close(self) {
        self.sessions.delete(&self.id).await.unwrap();
        idle(&self.sessions).await;
        fs::remove_dir_all(&self.root).unwrap();
    }
}

/// Lets `minutes` pass for Core, one at a time, then gives an ending agent real time to go.
async fn pass(minutes: u64) {
    pass_by(minutes, 60).await;
}

async fn pass_by(steps: u64, seconds: u64) {
    tokio::time::pause();
    for _ in 0..steps {
        tokio::time::advance(Duration::from_secs(seconds)).await;
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
    }
    tokio::time::resume();
    tokio::time::sleep(Duration::from_millis(300)).await;
}

#[tokio::test]
async fn an_agent_unused_for_half_an_hour_ends_and_the_next_message_resumes_the_session() {
    let rig = rig("rest-main", &["--fork"], true, Vec::new()).await;
    rig.settled().await;
    pass(29).await;
    let kept = rig.answer("two").await;
    pass(20).await;
    // A follow-up uses the agent too.
    rig.sessions.followup(&rig.id, "q".into(), Vec::new()).await.unwrap();
    pass(20).await;
    let still = rig.answer("three").await;
    pass(32).await;
    let resumed = rig.answer("four").await;
    rig.close().await;
    assert_eq!((kept.as_str(), still.as_str()), ("stub: two", "stub: three"));
    assert_eq!(resumed, "stub: four (earlier: stub: one | stub: two | stub: three)");
}

#[tokio::test]
async fn an_agent_at_work_or_one_that_cannot_resume_is_kept() {
    let gate = workdir("rest-gate");
    let busy = rig("rest-busy", &["--gate", gate.to_str().unwrap()], true, Vec::new()).await;
    let start = Instant::now();
    while !gate.join("heard").exists() {
        assert!(start.elapsed() < Duration::from_secs(30));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    pass(90).await;
    for n in 1..=2 {
        fs::write(gate.join(format!("end-{n}")), "1").unwrap();
    }
    busy.settled().await;
    // The time a turn took does not count as rest.
    pass(5).await;
    let after = busy.answer("two").await;
    assert!(after.starts_with("stub: two"), "{after}");
    busy.close().await;
    fs::remove_dir_all(&gate).unwrap();
    let fixed = rig("rest-fixed", &[], false, Vec::new()).await;
    fixed.settled().await;
    pass(90).await;
    let answer = fixed.answer("two").await;
    fixed.close().await;
    assert!(!after.contains(RESUMED), "{after}");
    assert_eq!(answer, "stub: two");
}

async fn consult(rig: &Rig, n: usize, text: &str) -> String {
    let ticket = format!("{n:032x}");
    rig.sessions.ask(Some(&rig.id), &rig.project, "w", &ticket, text.into()).unwrap();
    consulted(rig, &ticket).await
}

async fn consulted(rig: &Rig, ticket: &str) -> String {
    match rig.sessions.wait(ticket, Duration::from_secs(30)).await.unwrap_or_else(|e| panic!("{e}")) {
        Asked::Reply(reply) => reply,
        Asked::Pending(_) => panic!("no reply"),
    }
}

#[tokio::test]
async fn a_workers_agent_rests_too_and_its_next_consult_resumes_it() {
    let rig = rig("rest-worker", &["--slow", "600"], true, vec![Role { name: "w".into(), agent: "stub".into(), model: None, level: None }]).await;
    rig.settled().await;
    // Consults belong to a running turn, so the main agent stays while its Worker rests.
    rig.sessions.send(&rig.id, "SLOW".into(), Vec::new(), false).unwrap();
    let first = consult(&rig, 1, "look").await;
    pass(20).await;
    let same = consult(&rig, 2, "again").await;
    pass(20).await;
    let kept = consult(&rig, 3, "more").await;
    rig.sessions.stop(&rig.id).await.unwrap();
    pass(32).await;
    rig.sessions.send(&rig.id, "SLOW".into(), Vec::new(), false).unwrap();
    let resumed = consult(&rig, 4, "last").await;
    rig.sessions.stop(&rig.id).await.unwrap();
    rig.close().await;
    for reply in [&first, &same, &kept] {
        assert!(!reply.contains(RESUMED), "{reply}");
    }
    assert!(resumed.contains(RESUMED), "{resumed}");
}

#[tokio::test]
async fn a_worker_that_answered_for_longer_than_that_is_kept() {
    let gate = workdir("rest-worker-gate");
    let rig = rig("rest-worker-busy", &["--gate", gate.to_str().unwrap()], true, vec![Role { name: "w".into(), agent: "stub".into(), model: None, level: None }]).await;
    let ticket = format!("{:032x}", 1);
    rig.sessions.ask(Some(&rig.id), &rig.project, "w", &ticket, "look".into()).unwrap();
    let start = Instant::now();
    while fs::read_to_string(gate.join("heard")).unwrap_or_default().lines().count() < 2 {
        assert!(start.elapsed() < Duration::from_secs(30));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    pass(45).await;
    // Both agents wait for the same file: the main one ends its turn, the Worker answers.
    fs::write(gate.join("end-1"), "1").unwrap();
    let long = consulted(&rig, &ticket).await;
    rig.settled().await;
    pass(5).await;
    rig.sessions.send(&rig.id, "two".into(), Vec::new(), false).unwrap();
    fs::write(gate.join("end-2"), "1").unwrap();
    let after = consult(&rig, 2, "again").await;
    rig.settled().await;
    rig.close().await;
    fs::remove_dir_all(&gate).unwrap();
    assert!(!long.contains(RESUMED) && !after.contains(RESUMED), "{long}; {after}");
}

/// The half hour counts from the end of a turn, not from the last look before it.
#[tokio::test]
async fn rest_counts_from_the_moment_a_turn_ends() {
    let gate = workdir("rest-moment-gate");
    let rig = rig("rest-moment", &["--gate", gate.to_str().unwrap()], true, Vec::new()).await;
    let start = Instant::now();
    while !gate.join("heard").exists() {
        assert!(start.elapsed() < Duration::from_secs(30));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    pass(5).await;
    pass_by(1, 45).await;
    for n in 1..=2 {
        fs::write(gate.join(format!("end-{n}")), "1").unwrap();
    }
    rig.settled().await;
    // 29 min 30 s after the turn, 30 min 15 s after the last look that saw it run.
    pass_by(59, 30).await;
    let after = rig.answer("two").await;
    rig.close().await;
    fs::remove_dir_all(&gate).unwrap();
    assert_eq!(after, "stub: two");
}

/// A resume the agent never answers fails after OPEN like any failed turn: its process is gone, and sending again tries anew.
#[tokio::test]
async fn a_resume_that_is_never_answered_fails_the_turn() {
    let old = rig("rest-mute", &[], true, Vec::new()).await;
    old.settled().await;
    let Rig { root, project, sessions, id } = old;
    idle(&sessions).await;
    drop(sessions);
    let gate = root.join("gate");
    fs::create_dir(&gate).unwrap();
    let rig = Rig { sessions: open(&root, &["--load-gate", gate.to_str().unwrap()], true), root, project, id };
    rig.sessions.send(&rig.id, "two".into(), Vec::new(), false).unwrap();
    let start = Instant::now();
    let pid: u32 = loop {
        if let Some(pid) = fs::read_to_string(gate.join("load")).ok().and_then(|p| p.parse().ok()) {
            break pid;
        }
        assert!(start.elapsed() < Duration::from_secs(30));
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    pass(4).await;
    let waiting = rig.sessions.list()[0].status;
    pass(2).await;
    rig.settled().await;
    let failed = rig.sessions.list()[0].status;
    let events = store::read(&rig.sessions.thread_path(&rig.id, "main").unwrap(), 0, 1000).unwrap();
    let why = events.into_iter().rev().find_map(|e| if let Kind::Error { message, .. } = e.kind { Some(message) } else { None });
    let gone = !alive(pid);
    fs::write(gate.join("release"), "").unwrap();
    let again = rig.answer("three").await;
    rig.close().await;
    assert_eq!((waiting, failed), (Status::Running, Status::Stuck));
    assert!(why.as_deref().is_some_and(|w| w.contains("session/load within 300 s")), "{why:?}");
    assert!(gone, "its process still runs");
    assert!(again.starts_with("stub: three (earlier: "), "{again}");
}

/// While an idle Worker's agent takes its time to exit the session is not busy: Swarm can be changed and Core can be closed.
#[tokio::test]
async fn a_worker_on_its_way_out_does_not_make_the_session_busy() {
    let role = |name: &str| Role { name: name.into(), agent: "stub".into(), model: None, level: None };
    let rig = rig("rest-leaving", &["--slow", "600", "--linger", "4"], true, vec![role("w")]).await;
    rig.settled().await;
    rig.sessions.send(&rig.id, "SLOW".into(), Vec::new(), false).unwrap();
    consult(&rig, 1, "look").await;
    let acp = rig.sessions.list()[0].workers[0].acp.clone().unwrap();
    let pid: u32 = acp.split('-').nth(1).unwrap().parse().unwrap();
    pass(32).await;
    let leaving = alive(pid);
    let meanwhile = consult(&rig, 2, "again").await;
    let gone = !alive(pid);
    rig.sessions.stop(&rig.id).await.unwrap();
    pass(32).await;
    let changed = rig.sessions.set_swarm(&rig.id, Some(Swarm { workflow: "w".into(), workers: vec![role("w"), role("x")], prompt: "q".into() })).await;
    let closed = rig.sessions.close_if_idle();
    let Rig { root, sessions, .. } = rig;
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(leaving, "the Worker's agent had not exited yet");
    assert!(meanwhile.contains(RESUMED) && gone, "a consult asked meanwhile waits until that process is gone: {meanwhile}");
    assert!(changed.is_ok() && closed, "{changed:?}");
}

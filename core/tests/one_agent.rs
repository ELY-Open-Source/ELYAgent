//! I06, I20: which agent process and Worker mode a session uses while messages, follow-ups and changes of its settings come at once.

mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::session::{New, Permission, Sessions};
use ely::store::{Kind, Status};

const WAIT: Duration = Duration::from_secs(60);

fn settings(args: &[&str], worker: Option<&str>) -> Settings {
    let mut settings = Settings::default();
    let command = std::iter::once(&STUB).chain(args).map(|a| (*a).to_owned()).collect();
    let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params { args: Vec::new(), mode: worker.map(str::to_owned) } };
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings
}

fn new(dir: &Path) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, text: "first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

async fn settled(sessions: &Sessions, id: &str) -> Status {
    let start = Instant::now();
    loop {
        let status = sessions.list().into_iter().find(|m| m.id == id).unwrap().status;
        if status != Status::Running {
            return status;
        }
        assert!(start.elapsed() < WAIT, "still running");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// I06 (B032): when a message and follow-ups reach a session that has no agent process at once, each gets its own answer and one agent session is opened for them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i06_messages_and_followups_at_once_open_one_agent() {
    let root = workdir("one-agent");
    let (work, kept, log) = (root.join("work"), root.join("kept"), root.join("opened"));
    for dir in [&work, &kept] {
        fs::create_dir_all(dir).unwrap();
    }
    let args = ["--fork", "--load", kept.to_str().unwrap(), "--mcp-log", log.to_str().unwrap()];
    let open = || Sessions::open(&root.join("sessions"), settings(&args, None)).unwrap();
    let opened = || fs::read_to_string(&log).unwrap().lines().filter(|l| !l.contains(r#""method":"fork""#)).count();
    let sessions = open();
    let id = sessions.create(new(&work)).unwrap().id;
    settled(&sessions, &id).await;
    idle(&sessions).await;
    drop(sessions);
    let mut together = 0;
    for asks in 0..=3 {
        for message in [false, true] {
            if asks == 0 && !message {
                continue;
            }
            let (before, sessions) = (opened(), open());
            let start = Arc::new(tokio::sync::Barrier::new(asks + usize::from(message)));
            let mut tasks = Vec::new();
            for n in 0..asks + usize::from(message) {
                let (sessions, id, start) = (sessions.clone(), id.clone(), start.clone());
                tasks.push(tokio::spawn(async move {
                    start.wait().await;
                    if n < asks {
                        let answer = sessions.followup(&id, format!("q{n}"), Vec::new()).await.unwrap();
                        assert!(answer.text.contains(&format!("q{n}")), "{answer:?}");
                    } else {
                        sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
                        assert_eq!(settled(&sessions, &id).await, Status::Waiting);
                        let events = ely::store::read(&sessions.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap();
                        let after = events.iter().rev().take_while(|e| !matches!(e.kind, Kind::User { .. }));
                        assert!(after.into_iter().any(|e| matches!(&e.kind, Kind::Text { text } if text.starts_with("stub: next"))), "the message has no answer");
                    }
                }));
            }
            for task in tasks {
                task.await.unwrap();
            }
            idle(&sessions).await;
            drop(sessions);
            assert_eq!(opened() - before, 1, "agent sessions opened by {asks} follow-ups, message {message}");
            together += usize::from(asks > 0 && message);
        }
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(together, 3);
}

/// I20 (B034): after its declaration's Worker mode is replaced, a follow-up still runs in the mode its agent process was started with; a process started later uses the new one.
#[tokio::test(flavor = "multi_thread")]
async fn i20_a_followup_keeps_the_worker_mode_its_process_started_with() {
    let root = workdir("one-agent-modes");
    let kept = root.join("kept");
    fs::create_dir_all(&kept).unwrap();
    let args = ["--fork", "--report-mode", "--config-models", "m1", "--mode-option", "default", "--fork-mode", "--load", kept.to_str().unwrap()];
    let (mut old, mut fresh) = (0, 0);
    for first in ["plan", "read-only", "build"] {
        let work = root.join(first);
        fs::create_dir(&work).unwrap();
        let open = |mode| Sessions::open(&root.join("sessions"), settings(&args, mode)).unwrap();
        let sessions = open(Some(first));
        let id = sessions.create(new(&work)).unwrap().id;
        settled(&sessions, &id).await;
        for next in [Some("plan"), Some("read-only"), Some("build"), Some("gone"), None] {
            sessions.set_settings(settings(&args, next));
            let text = sessions.followup(&id, "q".into(), Vec::new()).await.unwrap_or_else(|e| panic!("{first} replaced by {next:?}: {e}")).text;
            assert!(text.contains(&format!("[mode: {first}]")), "{first} replaced by {next:?}: {text}");
            old += usize::from(next != Some(first));
        }
        idle(&sessions).await;
        drop(sessions);
        let next = if first == "plan" { "read-only" } else { "plan" };
        let sessions = open(Some(next));
        let text = sessions.followup(&id, "q".into(), Vec::new()).await.unwrap().text;
        assert!(text.contains(&format!("[mode: {next}]")), "a new process after {first}: {text}");
        fresh += 1;
        idle(&sessions).await;
        drop(sessions);
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((old, fresh), (12, 3));
}

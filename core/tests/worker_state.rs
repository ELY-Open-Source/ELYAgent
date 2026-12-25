//! What each Worker does, as pushed with its session.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::Role;
use ely::session::{New, Permission, Sessions, Swarm, WorkerState};

const ROLES: [&str; 4] = ["a", "b", "c", "d"];

fn settings(gates: &Path) -> Settings {
    let mut settings = Settings::default();
    for id in ROLES.into_iter().chain(["main"]) {
        let gate = gates.join(id);
        fs::create_dir_all(&gate).unwrap();
        let decl = Decl { id: id.into(), name: id.into(), detect: STUB.into(), command: vec![STUB.into(), "--gate".into(), gate.to_str().unwrap().into()], main: Params::default(), worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent(id, true, &[Found { id: id.into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    }
    settings
}

fn states(sessions: &Sessions) -> Vec<Option<WorkerState>> {
    sessions.list()[0].workers.iter().map(|w| w.state).collect()
}

async fn until(sessions: &Sessions, want: [Option<WorkerState>; 4]) {
    let start = Instant::now();
    while states(sessions) != want {
        assert!(start.elapsed() < Duration::from_secs(30), "never {want:?}: {:?}", states(sessions));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Four Workers share three slots: three run and the last waits; a second consult of one waits behind its first.
#[tokio::test]
async fn a_worker_shows_whether_it_runs_waits_or_rests() {
    use WorkerState::{Running, Waiting};
    let root = workdir("worker-state");
    let (gates, project): (PathBuf, PathBuf) = (root.join("gates"), root.join("project"));
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), settings(&gates)).unwrap();
    let workers = ROLES.map(|r| Role { name: r.into(), agent: r.into(), model: None, level: None }).to_vec();
    let swarm = Some(Swarm { workflow: "w".into(), workers, prompt: "p".into() });
    let new = New { attach: Vec::new(), dir: project.clone(), agent: "main".into(), model: None, level: None, text: "go".into(), swarm, goal: false, permission: Permission::Auto, automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    let mut pushed = sessions.subscribe();
    until(&sessions, [None; 4]).await;
    for (n, role) in ["a", "b", "c", "d", "a"].into_iter().enumerate() {
        sessions.ask(Some(&id), &project, role, &format!("{:032x}", n + 1), "hi".into()).unwrap();
        // Slots go in the order asked.
        if n == 2 {
            until(&sessions, [Some(Running), Some(Running), Some(Running), None]).await;
        }
    }
    until(&sessions, [Some(Running), Some(Running), Some(Running), Some(Waiting)]).await;
    let copy = root.join("copy");
    fs::create_dir_all(copy.join(&id)).unwrap();
    let end = |role: &str, n: usize| fs::write(gates.join(role).join(format!("end-{n}")), "1").unwrap();
    end("a", 1);
    until(&sessions, [Some(Waiting), Some(Running), Some(Running), Some(Running)]).await;
    // Anything saved meanwhile carries the states; a Core opened on it runs none of those consults.
    sessions.set_config(&id, None, None, Some(Permission::Ask)).unwrap();
    for name in fs::read_dir(root.join("sessions").join(&id)).unwrap().map(|e| e.unwrap().file_name()) {
        if root.join("sessions").join(&id).join(&name).is_file() {
            fs::copy(root.join("sessions").join(&id).join(&name), copy.join(&id).join(&name)).unwrap();
        }
    }
    let reopened = states(&Sessions::open(&copy, settings(&gates)).unwrap());
    end("b", 1);
    until(&sessions, [Some(Running), None, Some(Running), Some(Running)]).await;
    for (role, n) in [("a", 2), ("c", 1), ("d", 1)] {
        end(role, n);
    }
    until(&sessions, [None; 4]).await;
    let mut last = None;
    while let Ok(note) = pushed.try_recv() {
        if let ely::session::Note::Session { meta: Some(meta), .. } = note {
            last = Some(meta.workers.iter().map(|w| w.state).collect::<Vec<_>>());
        }
    }
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(reopened, [None; 4]);
    assert_eq!(last, Some(vec![None; 4]), "each change is pushed");
}

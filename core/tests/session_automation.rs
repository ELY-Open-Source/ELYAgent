mod common;

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::automations;
use ely::protocol::{Automation, Creator, Rule, Update};
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::Status;
use common::{STUB, idle, workdir};

const WAIT: Duration = Duration::from_secs(60);

fn open(root: &Path, args: &[&str]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".to_owned(),
        name: "stub".to_owned(),
        detect: STUB.to_owned(),
        command: std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect(),
        main: Params::default(),
        worker: Params::default(),
    };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    Sessions::open(&root.join("data").join("sessions"), settings).unwrap()
}

/// Saves an automation in Core's data directory and returns its id.
fn saved(root: &Path, dir: &Path) -> String {
    let a = Automation { id: String::new(), name: "a".into(), prompt: "p".into(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, permission: Permission::Auto, goal: false, rule: Rule::Every { minutes: 60 }, enabled: true, creator: Creator::Person {} };
    automations::save(&root.join("data"), &jiff::tz::TimeZone::UTC, 1_797_552_000_000, a, Creator::Person {}).unwrap().0.automation.id
}

fn new(dir: &Path, text: &str, automation: Option<&str>) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: automation.map(str::to_owned), remote: false }
}

async fn settled(sessions: &Sessions, id: &str) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.meta(id).unwrap();
        if meta.status != Status::Running {
            return meta;
        }
        assert!(start.elapsed() < WAIT, "session {id} never settled");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The stub agent's process id, which its ACP session ids carry as `stub-<pid>-...`.
fn pid(meta: &Meta) -> u32 {
    meta.acp.as_deref().and_then(|a| a.split('-').nth(1)).and_then(|p| p.parse().ok()).unwrap_or_else(|| panic!("no stub pid in {:?}", meta.acp))
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

fn alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill").args(["-0", &pid.to_string()]).stderr(std::process::Stdio::null()).status().unwrap().success()
    }
}

/// T112 (A84): an automation run's agent process ends once nothing follows its turn and the next message resumes the session in a new one, while a person's session keeps its agent; past the newest 20 runs of an automation the ended, read, unpinned runs are deleted, and a pinned one, one the user wrote in and an unread one stay.
#[tokio::test(flavor = "multi_thread")]
async fn t112_a_run_ends_its_agent_after_its_turn_and_only_the_newest_20_runs_stay() {
    let root = workdir("session-automation");
    let (project, mine, many, state) = (root.join("project"), root.join("mine"), root.join("many"), root.join("state"));
    for d in [&project, &mine, &many, &state] {
        std::fs::create_dir_all(d).unwrap();
    }
    let sessions = open(&root, &["--load", state.to_str().unwrap(), "--slow", "3"]);
    let (run_auto, many_auto) = (saved(&root, &project), saved(&root, &many));
    let run = sessions.create(new(&project, "first", Some(run_auto.as_str()))).unwrap();
    let person = sessions.create(new(&mine, "first", None)).unwrap();
    let (run, person) = (settled(&sessions, &run.id).await, settled(&sessions, &person.id).await);
    let start = Instant::now();
    while alive(pid(&run)) {
        assert!(start.elapsed() < WAIT, "the run's agent never ended");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let person_alive = alive(pid(&person));
    sessions.send(&run.id, "second".into(), Vec::new(), false).unwrap();
    settled(&sessions, &run.id).await;
    let resumed = std::fs::read_to_string(sessions.thread_path(&run.id, "main").unwrap()).unwrap();
    git(&many, &["init", "-q"]);
    std::fs::write(many.join("a.txt"), "a\n").unwrap();
    git(&many, &["add", "-A"]);
    git(&many, &["commit", "-q", "-m", "init"]);

    let mut ids = Vec::new();
    for i in 0..24 {
        let made = sessions.create(new(&many, &format!("run {i}"), Some(many_auto.as_str()))).unwrap();
        settled(&sessions, &made.id).await;
        match i {
            0 => drop(sessions.update(Update { session: made.id.clone(), title: None, pinned: Some(true), archived: None, seen: None }).unwrap()),
            1 => {
                sessions.send(&made.id, "follow up".into(), Vec::new(), false).unwrap();
                settled(&sessions, &made.id).await;
            }
            _ => {}
        }
        if i != 2 {
            let ended = sessions.meta(&made.id).unwrap().ended;
            sessions.update(Update { session: made.id.clone(), title: None, pinned: None, archived: None, seen: ended }).unwrap();
        }
        ids.push(made.id);
    }
    let start = Instant::now();
    let left = loop {
        let left: Vec<String> = sessions.list().into_iter().filter(|m| m.automation.as_deref() == Some(many_auto.as_str())).map(|m| m.id).collect();
        if left.len() == 23 || start.elapsed() > WAIT {
            break left;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let others = sessions.list().into_iter().filter(|m| m.automation.as_deref() != Some(many_auto.as_str())).count();
    let refs = |id: &str| git(&many, &["for-each-ref", "--format=%(refname)", &format!("refs/ely/{id}/")]);
    let (gone_refs, kept_refs) = (refs(&ids[3]), refs(&ids[4]));
    let late = sessions.create(new(&many, "SLOW late", Some(many_auto.as_str()))).unwrap();
    automations::delete(&root.join("data"), &jiff::tz::TimeZone::UTC, &many_auto).unwrap();
    let late = settled(&sessions, &late.id).await;
    sessions.send(&ids[4], "again".into(), Vec::new(), false).unwrap();
    settled(&sessions, &ids[4]).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let late_alive = alive(pid(&late));
    let after_delete = sessions.list().into_iter().filter(|m| m.automation.as_deref() == Some(many_auto.as_str())).count();
    idle(&sessions).await;
    std::fs::remove_dir_all(&root).unwrap();

    assert!(person_alive, "a person's session keeps its agent between turns");
    assert!(resumed.contains("(earlier: "), "the next message resumes the run in a new agent: {resumed}");
    assert_eq!(run.automation.as_deref(), Some(run_auto.as_str()));
    assert_eq!(left.len(), 23, "{left:?}");
    assert!(left.contains(&ids[0]), "a pinned run stays");
    assert!(left.contains(&ids[1]), "a run the user wrote in stays");
    assert!(left.contains(&ids[2]), "an unread run stays");
    assert!(!left.contains(&ids[3]), "the oldest ended, read, unpinned run past the newest 20 is deleted");
    assert!(gone_refs.is_empty() && !kept_refs.is_empty(), "a deleted run's checkpoints go with it and a kept run's stay: {gone_refs:?} {kept_refs:?}");
    assert!(ids[4..].iter().all(|id| left.contains(id)), "the newest 20 stay");
    assert_eq!(others, 2, "other sessions stay");
    assert!(late_alive, "a run whose automation was deleted while it ran keeps its agent");
    assert_eq!(after_delete, 24, "a deleted automation's runs are no longer pruned, after a run that was running or a new message to an old one");
}

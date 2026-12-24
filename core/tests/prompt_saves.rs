//! I04, I12, I21: what session.json, memory and the app hold when a turn is stopped before its prompt, never sends one, or cannot be saved after it.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::GoalLimit;
use ely::session::{Meta, New, Note, Permission, Sessions};
use ely::store::{Kind, Status};
use serde_json::Value;

const WAIT: Duration = Duration::from_secs(30);

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A repository where git waits for `.git/go`, here now, to hash a changed `b.held`, and takes 2 s for a changed `a.slow`.
fn repo(dir: &Path) {
    static FILTERS: Once = Once::new();
    // SAFETY: every test of this binary comes here before it starts a session or git, and only the first one writes.
    FILTERS.call_once(|| unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/slow.gitconfig")) });
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q"]);
    fs::write(dir.join(".git/go"), "").unwrap();
    fs::write(dir.join(".gitattributes"), "*.held filter=hold\n*.slow filter=slow\n").unwrap();
    fs::write(dir.join("a.slow"), "0").unwrap();
    fs::write(dir.join("b.held"), "0").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "init"]);
}

/// Changes `b.held` and closes the gate, so git's next look at the folder waits until `.git/go` is back.
fn hold(dir: &Path) {
    fs::remove_file(dir.join(".git/go")).unwrap();
    let _ = fs::remove_file(dir.join(".git/held"));
    fs::write(dir.join("b.held"), "changed").unwrap();
}

fn let_go(dir: &Path) {
    fs::write(dir.join(".git/go"), "").unwrap();
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < WAIT, "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn open(root: &Path, args: &[&str]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let command = std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    Sessions::open(&root.join("data/sessions"), settings).unwrap()
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).unwrap()
}

async fn settled(sessions: &Sessions, id: &str) -> Meta {
    until("the session settles", || meta(sessions, id).status != Status::Running).await;
    meta(sessions, id)
}

/// A session whose first turn is over, in a repository of its own, and its session.json.
async fn first(root: &Path, args: &[&str]) -> (Arc<Sessions>, String, PathBuf, PathBuf) {
    let project = root.join("repo");
    repo(&project);
    let sessions = open(root, args);
    let id = sessions.create(New { attach: Vec::new(), dir: project.clone(), agent: "stub".into(), model: None, level: None, text: "hi".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    settled(&sessions, &id).await;
    let file = root.join("data/sessions").join(&id).join("session.json");
    (sessions, id, project, file)
}

fn read(file: &Path) -> Value {
    serde_json::from_slice(&fs::read(file).unwrap()).unwrap()
}

fn kinds(sessions: &Sessions, id: &str) -> Vec<Kind> {
    ely::store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).collect()
}

/// I04 (B201): the repository a checkpoint notes in session.json while its turn is being stopped is saved without that turn: not running, and with no message to send again.
#[tokio::test(flavor = "multi_thread")]
async fn i04_a_repository_noted_while_a_turn_stops_does_not_save_the_turn_as_running() {
    let root = workdir("prompt-saves-stop");
    let (sessions, id, project, file) = first(&root, &[]).await;
    idle(&sessions).await;
    drop(sessions);
    // A session.json that does not know its repository yet, so the next checkpoint notes it.
    let mut saved = read(&file);
    assert!(saved.as_object_mut().unwrap().remove("git_dir").is_some(), "{saved}");
    fs::write(&file, saved.to_string()).unwrap();
    let sessions = open(&root, &[]);
    hold(&project);
    let (s, owned) = (sessions.clone(), id.clone());
    let diff = tokio::spawn(async move { s.turn_diff(&owned, 1).await.map(drop) });
    until("the diff waits in git", || project.join(".git/held").exists()).await;
    sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
    assert_eq!(read(&file)["status"], "running", "the turn started behind the diff");
    let (s, owned) = (sessions.clone(), id.clone());
    let stop = tokio::spawn(async move { s.stop(&owned).await });
    until("the stop is saved", || read(&file)["status"] == "waiting").await;
    // The turn's own checkpoint then takes 2 s, after it noted the repository.
    fs::write(project.join("a.slow"), "1").unwrap();
    let_go(&project);
    until("the repository is noted", || read(&file).get("git_dir").is_some()).await;
    let (noted, stopping) = (read(&file), !stop.is_finished());
    stop.await.unwrap().unwrap();
    diff.await.unwrap().unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(stopping, "the turn had already ended when session.json was read");
    assert_eq!((&noted["status"], noted.get("pending")), (&Value::from("waiting"), None), "{noted}");
}

/// I21 (B212): when session.json cannot be saved after a prompt went out, the rewind before that prompt is no longer on offer, in memory and for the app, and the turn fails with the reason.
#[tokio::test(flavor = "multi_thread")]
async fn i21_a_prompt_ends_the_undo_even_when_its_save_fails() {
    let root = workdir("prompt-saves-undo");
    let log = root.join("agent.log");
    let (sessions, id, project, file) = first(&root, &["--log", log.to_str().unwrap()]).await;
    sessions.rewind(&id, Some(1)).await.unwrap();
    assert_eq!(meta(&sessions, &id).undoable, Some(1));
    hold(&project);
    let mut notes = sessions.subscribe();
    sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
    until("the checkpoint waits in git", || project.join(".git/held").exists()).await;
    let saved = fs::read(&file).unwrap();
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    let_go(&project);
    let after = settled(&sessions, &id).await;
    let mut pushed = Vec::new();
    while let Ok(note) = notes.try_recv() {
        if let Note::Session { id: of, meta: Some(m) } = note
            && of == id
        {
            pushed.push(m.undoable);
        }
    }
    let errors: Vec<String> = kinds(&sessions, &id).into_iter().filter_map(|k| if let Kind::Error { message, .. } = k { Some(message) } else { None }).collect();
    let asked = fs::read_to_string(&log).unwrap();
    fs::remove_dir(&file).unwrap();
    fs::write(&file, &saved).unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(asked.lines().any(|l| l.starts_with("start ") && l.contains("next")), "the prompt went out: {asked}");
    assert!(after.status == Status::Stuck && errors.iter().any(|e| e.contains("session.json")), "the turn says that it could not be saved: {:?}, {errors:?}", after.status);
    assert_eq!(after.undoable, None, "still offered in memory");
    assert!(pushed.first() == Some(&Some(1)) && pushed.last() == Some(&None), "pushed {pushed:?}");
}

/// I12 (B202), each way a Goal turn ends before its prompt: only a turn whose prompt went out counts toward the Goal's limit.
#[tokio::test(flavor = "multi_thread")]
async fn i12_only_a_sent_prompt_counts_as_a_goal_turn() {
    let mut counted = Vec::new();
    for how in ["sent", "stopped", "no agent"] {
        let root = workdir(&format!("prompt-saves-goal-{}", how.replace(' ', "-")));
        let log = root.join("agent.log");
        fs::write(root.join("login"), "").unwrap();
        let args = ["--log", log.to_str().unwrap(), "--login-file", root.join("login").to_str().unwrap()].map(str::to_owned);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (sessions, id, project, file) = first(&root, &args).await;
        // Cold, so the next turn has to open the agent's session again.
        idle(&sessions).await;
        drop(sessions);
        let mut saved = read(&file);
        saved.as_object_mut().unwrap().remove("acp");
        fs::write(&file, saved.to_string()).unwrap();
        let sessions = open(&root, &args);
        sessions.set_goal(&id, true, false, Some(GoalLimit { turns: Some(1), tokens: None })).unwrap();
        if how == "no agent" {
            fs::remove_file(root.join("login")).unwrap();
        }
        if how == "stopped" {
            hold(&project);
        }
        sessions.send(&id, "work".into(), Vec::new(), false).unwrap();
        if how == "stopped" {
            until("the checkpoint waits in git", || project.join(".git/held").exists()).await;
            let (s, owned) = (sessions.clone(), id.clone());
            let stop = tokio::spawn(async move { s.stop(&owned).await });
            until("the stop is saved", || read(&file)["status"] == "waiting").await;
            let_go(&project);
            stop.await.unwrap().unwrap();
        }
        until("the turn ends", || {
            let m = meta(&sessions, &id);
            m.status != Status::Running || m.retry_at.is_some()
        })
        .await;
        let went_out = fs::read_to_string(&log).unwrap().lines().any(|l| l.starts_with("start ") && l.contains("work"));
        counted.push((how, went_out, meta(&sessions, &id).run.goal_turns, read(&file).get("goal_turns").and_then(Value::as_u64).unwrap_or(0)));
        sessions.stop(&id).await.unwrap();
        idle(&sessions).await;
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
    assert_eq!(counted, [("sent", true, 1, 1), ("stopped", false, 0, 0), ("no agent", false, 0, 0)], "how, whether the prompt went out, turns counted, turns saved");
}

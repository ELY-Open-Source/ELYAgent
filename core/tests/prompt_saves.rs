//! I04, I12, I16, I21: what session.json, memory and the app hold when a turn is stopped before its prompt, never sends one, or cannot be saved before or after it.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use common::{Held, STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::{GoalLimit, Role};
use ely::session::{Meta, New, Note, Permission, Sessions, Swarm};
use ely::store::{Kind, Status};
use serde_json::Value;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

const WAIT: Duration = Duration::from_secs(30);

fn git(dir: &Path, args: &[&str]) {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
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

/// Changes `b.held` and closes the gate, so git's next look at the folder waits until what this returns is dropped.
fn hold(dir: &Path) -> Held {
    fs::remove_file(dir.join(".git/go")).unwrap();
    let _ = fs::remove_file(dir.join(".git/held"));
    let held = Held(dir.to_owned());
    fs::write(dir.join("b.held"), "changed").unwrap();
    held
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
    let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() };
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings.add_model("stub", "m2").unwrap();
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

/// I04 (B201): when a checkpoint notes its repository in session.json while its turn is being stopped, the file neither calls the turn running nor holds a message to send again.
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
    let held = hold(&project);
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
    drop(held);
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
    let held = hold(&project);
    let mut notes = sessions.subscribe();
    sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
    until("the checkpoint waits in git", || project.join(".git/held").exists()).await;
    let saved = fs::read(&file).unwrap();
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    drop(held);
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

/// What Core says of a prompt it cannot hand to a connection that has ended.
const UNSENT: &str = r#"acp: Internal error: "send failed because receiver is gone""#;

/// The agent to end as Core has just set its model, and what became of it.
#[derive(Default)]
struct Doom {
    pid: Option<u32>,
    /// The system ended its process when asked to.
    killed: bool,
    /// Core has noticed since that the connection ended.
    ended: bool,
}

static DOOMED: Mutex<Doom> = Mutex::new(Doom { pid: None, killed: false, ended: false });

/// Ends the doomed agent from within Core's own log line, so that Core goes on to send it a prompt.
struct Reaper;

struct Message(String);

impl Visit for Message {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

impl<S: tracing::Subscriber> Layer<S> for Reaper {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Message(String::new());
        event.record(&mut line);
        if line.0.starts_with("agent connection ended on its own") {
            let mut doom = DOOMED.lock().unwrap();
            doom.ended = doom.pid.is_none();
            return;
        }
        let doomed = if line.0 == "hot agent reconfigured" { DOOMED.lock().unwrap().pid.take() } else { None };
        let Some(pid) = doomed else { return };
        // Hands the worker's other tasks over, or with one worker the connection could never end meanwhile.
        tokio::task::block_in_place(|| {
            let (tool, args) = if cfg!(windows) { ("taskkill", vec!["/F".to_owned(), "/PID".to_owned(), pid.to_string()]) } else { ("kill", vec!["-9".to_owned(), pid.to_string()]) };
            let killed = ely::start::output(Command::new(tool).args(args)).is_ok_and(|out| out.status.success());
            DOOMED.lock().unwrap().killed = killed;
            // What came of it is asserted by the test: a panic here would only fail the turn, as the lost prompt does.
            let start = Instant::now();
            while killed && !DOOMED.lock().unwrap().ended && start.elapsed() < WAIT {
                std::thread::sleep(Duration::from_millis(5));
            }
        });
    }
}

/// I16 (B172): a prompt that first tells the agent of a Swarm is not sent while session.json cannot record that it was told.
#[tokio::test(flavor = "multi_thread")]
async fn i16_a_first_swarm_notice_waits_for_its_record() {
    let root = workdir("prompt-saves-swarm");
    let (log, kept) = (root.join("agent.log"), root.join("kept"));
    fs::create_dir(&kept).unwrap();
    let (sessions, id, project, file) = first(&root, &["--log", log.to_str().unwrap(), "--load", kept.to_str().unwrap()]).await;
    let workers = vec![Role { name: "helper".into(), agent: "stub".into(), model: None, level: None }];
    sessions.set_swarm(&id, Some(Swarm { workflow: "wf".into(), workers, prompt: "PROMPT\n".into() })).await.unwrap();
    assert_eq!(read(&file).get("had_swarm"), None, "nothing told the agent of a Swarm yet");
    let told = || fs::read_to_string(&log).unwrap().matches("PROMPT").count();
    let held = hold(&project);
    sessions.send(&id, "next".into(), Vec::new(), false).unwrap();
    until("the checkpoint waits in git", || project.join(".git/held").exists()).await;
    let saved = fs::read(&file).unwrap();
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    drop(held);
    let after = settled(&sessions, &id).await;
    // A prompt that went out all the same is still on its way to the agent.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let early = told();
    let errors: Vec<String> = kinds(&sessions, &id).into_iter().filter_map(|k| if let Kind::Error { message, .. } = k { Some(message) } else { None }).collect();
    fs::remove_dir(&file).unwrap();
    fs::write(&file, &saved).unwrap();
    sessions.send(&id, "again".into(), Vec::new(), false).unwrap();
    let last = settled(&sessions, &id).await;
    let (late, had) = (told(), read(&file)["had_swarm"].clone());
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(after.status == Status::Stuck && errors.iter().any(|e| e.contains("session.json")), "{:?}, {errors:?}", after.status);
    assert_eq!(early, 0, "the agent was told although session.json does not say so");
    assert_eq!((last.status, late > 0, had), (Status::Waiting, true, Value::from(true)), "the next prompt");
}

/// I12 (B202): a Goal turn does not count when its prompt was not sent, as it was stopped, its agent opened no session or its agent died just before.
#[tokio::test(flavor = "multi_thread")]
async fn i12_only_a_sent_prompt_counts_as_a_goal_turn() {
    let mut counted = Vec::new();
    tracing_subscriber::registry().with(Reaper).init();
    for how in ["sent", "stopped", "no agent", "send fails"] {
        let root = workdir(&format!("prompt-saves-goal-{}", how.replace(' ', "-")));
        let log = root.join("agent.log");
        fs::write(root.join("login"), "").unwrap();
        let args = ["--log", log.to_str().unwrap(), "--login-file", root.join("login").to_str().unwrap(), "--config-models", "m1,m2"].map(str::to_owned);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (sessions, id, project, file) = first(&root, &args).await;
        let mut doomed = None;
        // Cold, so the next turn has to open the agent's session again, but where the agent is to die.
        let sessions = if how == "send fails" {
            // Warm instead, with a model to set before the prompt.
            sessions.set_config(&id, Some("m2".into()), None, None).unwrap();
            doomed = Some(common::pid(&meta(&sessions, &id)));
            *DOOMED.lock().unwrap() = Doom { pid: doomed, ..Doom::default() };
            sessions
        } else {
            idle(&sessions).await;
            drop(sessions);
            let mut saved = read(&file);
            saved.as_object_mut().unwrap().remove("acp");
            fs::write(&file, saved.to_string()).unwrap();
            open(&root, &args)
        };
        sessions.set_goal(&id, true, false, Some(GoalLimit { turns: Some(1), tokens: None })).unwrap();
        if how == "no agent" {
            fs::remove_file(root.join("login")).unwrap();
        }
        let held = (how == "stopped").then(|| hold(&project));
        sessions.send(&id, "work".into(), Vec::new(), false).unwrap();
        if how == "stopped" {
            until("the checkpoint waits in git", || project.join(".git/held").exists()).await;
            let (s, owned) = (sessions.clone(), id.clone());
            let stop = tokio::spawn(async move { s.stop(&owned).await });
            until("the stop is saved", || read(&file)["status"] == "waiting").await;
            drop(held);
            stop.await.unwrap().unwrap();
        }
        until("the turn ends", || {
            let m = meta(&sessions, &id);
            m.status != Status::Running || m.retry_at.is_some()
        })
        .await;
        let went_out = fs::read_to_string(&log).unwrap().lines().any(|l| l.starts_with("start ") && l.contains("work"));
        if let Some(pid) = doomed {
            let doom = std::mem::take(&mut *DOOMED.lock().unwrap());
            assert!(doom.killed && doom.ended, "agent {pid} was not ended just before the prompt: killed {}, its connection ended {}", doom.killed, doom.ended);
            let errors: Vec<String> = kinds(&sessions, &id).into_iter().filter_map(|k| if let Kind::Error { message, .. } = k { Some(message) } else { None }).collect();
            assert_eq!(errors, [UNSENT], "the turn failed at something else than sending its prompt");
        }
        counted.push((how, went_out, meta(&sessions, &id).run.goal_turns, read(&file).get("goal_turns").and_then(Value::as_u64).unwrap_or(0)));
        sessions.stop(&id).await.unwrap();
        idle(&sessions).await;
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
    assert_eq!(counted, [("sent", true, 1, 1), ("stopped", false, 0, 0), ("no agent", false, 0, 0), ("send fails", false, 0, 0)], "how, whether the prompt went out, turns counted, turns saved");
}

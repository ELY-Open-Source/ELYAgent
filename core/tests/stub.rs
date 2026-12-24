mod common;

use std::collections::HashSet;
use std::fs;
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::StopReason;
use ely::acp::{AcpError, Connection, Event, Modes, Policy};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

use common::{STUB, workdir};

async fn start(args: &[&str]) -> (Connection, UnboundedReceiver<(String, Event)>) {
    let (tx, rx) = unbounded_channel();
    let args: Vec<String> = args.iter().map(|&a| a.to_owned()).collect();
    (Connection::start(&[STUB.to_owned()], &args, tx).await.unwrap(), rx)
}

fn texts(rx: &mut UnboundedReceiver<(String, Event)>) -> Vec<(String, String)> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|(sid, e)| match e {
            Event::Text(t) => Some((sid, t)),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn stub_replies_without_touching_files_or_forking() {
    let dir = workdir("stub-reply");
    let (agent, mut rx) = start(&[]).await;
    assert!(!agent.can_fork());
    let session = agent.new_session(&dir, Policy::Approve, Modes::default(), Vec::new()).await.unwrap();
    let turn = agent.prompt(&session.id, "hello").await.unwrap();
    let forked = agent.fork(&session.id, &dir, None).await;
    agent.close().await.unwrap();
    let left: Vec<_> = fs::read_dir(&dir).unwrap().collect();
    fs::remove_dir(&dir).unwrap();
    assert_eq!(turn.stop_reason, StopReason::EndTurn);
    assert_eq!(texts(&mut rx), [(session.id.clone(), "stub: hello".to_owned())]);
    assert!(left.is_empty(), "stub wrote into the session directory: {left:?}");
    assert_eq!(forked.map(|s| s.id), Err(AcpError::NoFork));
}

#[tokio::test]
async fn stub_delays_replies_and_honours_cancel() {
    let dir = workdir("stub-delay");
    let (agent, mut rx) = start(&["--delay", "2"]).await;
    let session = agent.new_session(&dir, Policy::Approve, Modes::default(), Vec::new()).await.unwrap();
    let started = Instant::now();
    let slow = agent.prompt(&session.id, "wait").await.unwrap();
    let waited = started.elapsed();
    let started = Instant::now();
    let (cancelled, ()) = tokio::join!(agent.prompt(&session.id, "stop"), async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        agent.cancel(&session.id).unwrap();
    });
    let stopped = started.elapsed();
    agent.close().await.unwrap();
    fs::remove_dir(&dir).unwrap();
    assert_eq!(slow.stop_reason, StopReason::EndTurn);
    assert!(waited >= Duration::from_secs(2), "{waited:?}");
    assert_eq!(cancelled.unwrap().stop_reason, StopReason::Cancelled);
    assert!(stopped < Duration::from_secs(2), "{stopped:?}");
    assert_eq!(texts(&mut rx), [(session.id.clone(), "stub: wait".to_owned())]);
}

#[test]
fn stub_rejects_crash_on_zero() {
    let out = ely::start::output(std::process::Command::new(STUB).args(["--crash-on", "0"])).unwrap();
    assert_eq!(out.status.code(), Some(2), "{}", String::from_utf8_lossy(&out.stderr));
}

#[tokio::test]
async fn stub_crashes_on_the_scripted_prompt() {
    let dir = workdir("stub-crash");
    let (agent, _rx) = start(&["--crash-on", "2"]).await;
    let session = agent.new_session(&dir, Policy::Approve, Modes::default(), Vec::new()).await.unwrap();
    let first = agent.prompt(&session.id, "one").await;
    let second = agent.prompt(&session.id, "two").await;
    let closed = agent.close().await;
    fs::remove_dir(&dir).unwrap();
    assert_eq!(first.unwrap().stop_reason, StopReason::EndTurn);
    assert!(second.is_err(), "{second:?}");
    let exited = |e: &AcpError| ["exit code: 3", "exit status: 3"].iter().any(|code| e.to_string().contains(code));
    assert!(closed.as_ref().is_err_and(exited), "{closed:?}");
}

#[tokio::test]
async fn stub_forks_when_declared() {
    let dir = workdir("stub-fork");
    let (agent, mut rx) = start(&["--fork"]).await;
    assert!(agent.can_fork());
    let main = agent.new_session(&dir, Policy::Approve, Modes::default(), Vec::new()).await.unwrap();
    let fork = agent.fork(&main.id, &dir, None).await.unwrap();
    let turn = agent.prompt(&fork.id, "side").await.unwrap();
    agent.close().await.unwrap();
    fs::remove_dir(&dir).unwrap();
    assert_ne!(fork.id, main.id);
    assert_eq!(turn.stop_reason, StopReason::EndTurn);
    assert_eq!(texts(&mut rx), [(fork.id.clone(), "stub: side".to_owned())]);
}

/// I72 (B039): stub processes sharing a `--load` directory, side by side or one after another as process ids come back, never hand out the same session id.
#[tokio::test(flavor = "multi_thread")]
async fn stub_session_ids_never_repeat_across_processes() {
    let dir = workdir("stub-ids");
    let load = dir.join("load");
    fs::create_dir(&load).unwrap();
    let load = load.to_string_lossy().into_owned();
    let mut ids = Vec::new();
    for _ in 0..16 {
        let mut round = tokio::task::JoinSet::new();
        for _ in 0..4 {
            let (dir, load) = (dir.clone(), load.clone());
            round.spawn(async move {
                let (agent, _rx) = start(&["--load", &load]).await;
                let mut made = Vec::new();
                for _ in 0..2 {
                    made.push(agent.new_session(&dir, Policy::Approve, Modes::default(), Vec::new()).await.unwrap().id);
                }
                agent.close().await.unwrap();
                made
            });
        }
        while let Some(made) = round.join_next().await {
            ids.extend(made.unwrap());
        }
    }
    fs::remove_dir_all(&dir).unwrap();
    let unique: HashSet<&String> = ids.iter().collect();
    let repeated: Vec<&String> = ids.iter().filter(|id| ids.iter().filter(|x| x == id).count() > 1).collect();
    assert_eq!(unique.len(), ids.len(), "repeated session ids: {repeated:?}");
}

/// I72 (B039): stub processes one after another that all get the same process id, as on a host reusing ids, still hand out distinct session ids into a shared `--load` directory.
#[tokio::test(flavor = "multi_thread")]
async fn stub_session_ids_stay_distinct_when_a_process_id_comes_back() {
    let dir = workdir("stub-pid");
    let load = dir.join("load");
    fs::create_dir(&load).unwrap();
    let load = load.to_string_lossy().into_owned();
    let mut ids = Vec::new();
    for _ in 0..8 {
        let (agent, _rx) = start(&["--load", &load, "--pid", "4242"]).await;
        for _ in 0..2 {
            ids.push(agent.new_session(&dir, Policy::Approve, Modes::default(), Vec::new()).await.unwrap().id);
        }
        agent.close().await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    assert!(ids.iter().all(|id| id.starts_with("stub-4242-")), "{ids:?}");
    let unique: HashSet<&String> = ids.iter().collect();
    assert_eq!(unique.len(), ids.len(), "repeated session ids: {ids:?}");
}

/// I39 (V51): a Worker session whose agent answers a config change with its Mode option moved off or dropped loses its mode and takes no prompt; one that keeps it stays usable.
#[tokio::test]
async fn worker_config_answers_that_leave_the_mode_stop_the_session() {
    use agent_client_protocol::v1::schema::SessionConfigOptionValue;
    let dir = workdir("stub-worker-mode");
    let saved = dir.join("load");
    fs::create_dir_all(&saved).unwrap();
    let cases: [(&[&str], &str, bool); 6] = [
        (&["--mode-option", "plan"], "plan", true),
        (&["--mode-option", "build"], "plan", false),
        (&["--mode-option", "~plan"], "plan", false),
        (&["--modes", "solo", "--mode-option", "plan"], "plan", true),
        (&["--modes", "solo", "--mode-option", "-"], "plan", false),
        (&["--modes", "solo", "--mode-option", "build"], "solo", true),
    ];
    for (extra, mode, kept) in cases {
        let args: Vec<&str> = ["--config-models", "m1,m2", "--load", saved.to_str().unwrap()].into_iter().chain(extra.iter().copied()).collect();
        let (agent, _rx) = start(&args).await;
        let worker = agent.new_session(&dir, Policy::ReadOnly, Modes { main: Some(mode), ..Modes::default() }, Vec::new()).await.unwrap();
        agent.close().await.unwrap();
        for opened in ["new", "load"] {
            let (agent, _rx) = start(&args).await;
            let id = match opened {
                "new" => agent.new_session(&dir, Policy::ReadOnly, Modes { main: Some(mode), ..Modes::default() }, Vec::new()).await.unwrap().id,
                _ => agent.load_session(&worker.id, &dir, Policy::ReadOnly, Modes { main: Some(mode), ..Modes::default() }, Vec::new()).await.unwrap().id,
            };
            let changed = agent.set_config(&id, "model", SessionConfigOptionValue::from("m2")).await;
            let prompt = agent.prompt(&id, "hello").await;
            agent.close().await.unwrap();
            if kept {
                assert!(changed.is_ok() && prompt.is_ok(), "{opened} {args:?}: {changed:?} {prompt:?}");
            } else {
                assert!(matches!(&changed, Err(AcpError::ModeLost(s)) if *s == id), "{opened} {args:?}: {changed:?}");
                assert!(matches!(prompt, Err(AcpError::ModeLost(_))), "{opened} {args:?}: {prompt:?}");
            }
        }
    }
    let (agent, _rx) = start(&["--config-models", "m1,m2", "--modes", "solo", "--mode-option", "plan"]).await;
    let worker = agent.new_session(&dir, Policy::ReadOnly, Modes { main: Some("plan"), ..Modes::default() }, Vec::new()).await.unwrap();
    agent.prompt(&worker.id, "`leave to build`").await.unwrap();
    let after = agent.prompt(&worker.id, "hello").await;
    agent.close().await.unwrap();
    assert!(matches!(after, Err(AcpError::ModeLost(_))), "a mode set through the option is lost when session mode reports another: {after:?}");
    fs::remove_dir_all(&dir).unwrap();
}

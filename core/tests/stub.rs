use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::StopReason;
use ely::acp::{AcpError, Connection, Event, Policy};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

const STUB: &str = env!("CARGO_BIN_EXE_ely-stub");

/// A new, empty `<repo>/.tmp/stub-<name>-<pid>` directory; it must not exist yet and must resolve inside `.tmp`.
fn workdir(name: &str) -> PathBuf {
    let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    let tmp = repo.join(".tmp");
    fs::create_dir_all(&tmp).unwrap();
    let tmp = fs::canonicalize(&tmp).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    let dir = tmp.join(format!("stub-{name}-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let dir = fs::canonicalize(&dir).unwrap();
    assert_eq!(dir.parent(), Some(tmp.as_path()), "workdir resolves outside .tmp: {}", dir.display());
    dir
}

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
    let dir = workdir("reply");
    let (agent, mut rx) = start(&[]).await;
    assert!(!agent.can_fork());
    let session = agent.new_session(&dir, Policy::Approve, None).await.unwrap();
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
    let dir = workdir("delay");
    let (agent, mut rx) = start(&["--delay", "2"]).await;
    let session = agent.new_session(&dir, Policy::Approve, None).await.unwrap();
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
    let out = std::process::Command::new(STUB).args(["--crash-on", "0"]).output().unwrap();
    assert_eq!(out.status.code(), Some(2), "{}", String::from_utf8_lossy(&out.stderr));
}

#[tokio::test]
async fn stub_crashes_on_the_scripted_prompt() {
    let dir = workdir("crash");
    let (agent, _rx) = start(&["--crash-on", "2"]).await;
    let session = agent.new_session(&dir, Policy::Approve, None).await.unwrap();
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
    let dir = workdir("fork");
    let (agent, mut rx) = start(&["--fork"]).await;
    assert!(agent.can_fork());
    let main = agent.new_session(&dir, Policy::Approve, None).await.unwrap();
    let fork = agent.fork(&main.id, &dir, None).await.unwrap();
    let turn = agent.prompt(&fork.id, "side").await.unwrap();
    agent.close().await.unwrap();
    fs::remove_dir(&dir).unwrap();
    assert_ne!(fork.id, main.id);
    assert_eq!(turn.stop_reason, StopReason::EndTurn);
    assert_eq!(texts(&mut rx), [(fork.id.clone(), "stub: side".to_owned())]);
}

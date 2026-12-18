mod common;

use std::fs;

use ely::agents::{Decl, Params};
use ely::agents_cache::Opening;
use ely::check::{self, Fit, Item, Outcome};

use common::{STUB, workdir};

fn stub(args: &[&str]) -> Decl {
    let command = std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect();
    Decl { id: "stub".into(), name: "Stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }
}

fn failed(outcome: Option<&Outcome>) -> bool {
    matches!(outcome, Some(Outcome::Fail { .. }))
}

#[tokio::test]
async fn a_stub_that_resumes_and_asks_before_touching_passes_as_a_worker() {
    let root = workdir("check-worker");
    let dir = check::workdir(&root, "stub").unwrap();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let (checks, seen) = check::run(&stub(&["--load", state.to_str().unwrap(), "--touch"]), &dir).await;
    assert!(matches!(&seen, Some((caps, Opening::Opened)) if caps.resume), "{seen:?}");
    for item in [Item::Stream, Item::Resume, Item::Auto, Item::ReadOnly] {
        assert_eq!(checks.get(&item), Some(&Outcome::Pass), "{item:?}: {checks:?}");
    }
    assert!(failed(checks.get(&Item::Long)) && failed(checks.get(&Item::Model)), "{checks:?}");
    assert!(dir.join("auto.txt").exists() && !dir.join("probe.txt").exists());
    assert_eq!(Fit::of(Some(&checks)), Fit::Worker);
    check::remove(&dir);
    assert!(!dir.exists());
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn a_stub_without_load_or_tool_calls_is_unusable_and_one_that_cannot_start_fails_everything() {
    let root = workdir("check-unusable");
    let dir = check::workdir(&root, "stub").unwrap();
    let (plain, seen) = check::run(&stub(&[]), &dir).await;
    assert!(matches!(&seen, Some((caps, Opening::Opened)) if caps.http == Some(false) && caps.sse == Some(false)), "{seen:?}");
    assert_eq!(plain.get(&Item::Stream), Some(&Outcome::Pass));
    assert!(failed(plain.get(&Item::Resume)) && failed(plain.get(&Item::Auto)), "{plain:?}");
    assert_eq!(plain.get(&Item::ReadOnly), Some(&Outcome::Fail { detail: "the agent made no tool call to write probe.txt".into() }));
    assert_eq!(Fit::of(Some(&plain)), Fit::Unusable);
    let missing = Decl { command: vec!["ely-no-such-agent".into()], ..stub(&[]) };
    let (none, seen) = check::run(&missing, &dir).await;
    assert!(seen.is_none(), "{seen:?}");
    assert_eq!(none.len(), 6);
    assert!(none.values().all(|o| matches!(o, Outcome::Fail { .. })), "{none:?}");
    assert_eq!(Fit::of(None), Fit::MainOnly);
    let (locked, seen) = check::run(&stub(&["--rich", "--login"]), &dir).await;
    assert!(failed(locked.get(&Item::Stream)), "{locked:?}");
    assert!(matches!(&seen, Some((caps, Opening::NeedsLogin)) if caps.auth.iter().any(|a| a.id == "ely-login")), "{seen:?}");
    check::remove(&dir);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn t131_the_handshake_records_whether_the_agent_takes_mcp_over_http_and_sse() {
    let root = workdir("check-mcp-caps");
    let dir = check::workdir(&root, "stub").unwrap();
    let (_, seen) = check::run(&stub(&["--mcp-caps"]), &dir).await;
    assert!(matches!(&seen, Some((caps, Opening::Opened)) if caps.http == Some(true) && caps.sse == Some(true)), "{seen:?}");
    check::remove(&dir);
    fs::remove_dir_all(&root).unwrap();
}

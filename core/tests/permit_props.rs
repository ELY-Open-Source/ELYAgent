//! I40: a forwarded permission request ends once, with the user's recorded choice or Cancelled, whatever the order of answers, stop and the agent dying.
mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::ToolCallStatus;
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::{self, Kind, Resolution, Status};
use proptest::collection::vec;
use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};

use common::{STUB, workdir};

const WAIT: Duration = Duration::from_secs(30);

/// One act racing the others once the request is listed.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Act {
    Permit(&'static str),
    Stop,
    /// The agent process dies, so its connection closes.
    Kill,
}

fn act() -> impl Strategy<Value = (Act, u64)> {
    let act = prop_oneof![
        4 => prop_oneof![Just("allow"), Just("reject"), Just("nope")].prop_map(Act::Permit),
        2 => Just(Act::Stop),
        1 => Just(Act::Kill),
    ];
    (act, 0..2000u64)
}

/// Sessions with one stub agent per (id, arguments), each run from `agent`.
fn open(root: &Path, agent: &Path, agents: &[(String, Vec<String>)]) -> Arc<Sessions> {
    let exe = agent.to_string_lossy().into_owned();
    let mut settings = Settings::default();
    for (id, args) in agents {
        let command = std::iter::once(exe.clone()).chain(args.iter().cloned()).collect();
        let decl = Decl { id: id.clone(), name: id.clone(), detect: exe.clone(), command, main: Params::default(), worker: Params::default() };
        let found = Found { id: id.clone(), path: agent.to_path_buf(), version: Ok("stub".into()) };
        settings.add_custom(decl).unwrap();
        settings.set_agent(id, true, std::slice::from_ref(&found)).unwrap();
    }
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn new(project: &Path, agent: &str) -> New {
    New { attach: Vec::new(), dir: project.to_owned(), agent: agent.into(), model: None, level: None, text: "`touch a.txt`".into(), swarm: None, goal: false, permission: Permission::Ask }
}

fn kill(agent: &Path) -> Result<(), String> {
    let out = if cfg!(windows) {
        Command::new("taskkill").args(["/F", "/IM"]).arg(agent.file_name().unwrap()).output()
    } else {
        Command::new("pkill").args(["-9", "-f"]).arg(agent).output()
    };
    let out = out.map_err(|e| format!("run the kill command: {e}"))?;
    if !out.status.success() {
        return Err(format!("kill {}: {} {}", agent.display(), String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)));
    }
    Ok(())
}

async fn listed(sessions: &Sessions, id: &str, done: impl Fn(&Meta) -> bool) -> Result<Meta, String> {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).ok_or("session not listed")?;
        if done(&meta) {
            return Ok(meta);
        }
        if start.elapsed() > WAIT {
            return Err(format!("session never reached the state: {meta:?}"));
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// What one case saw: how the acts ended, the request's recorded ends, whether the agent ran the tool and reported it done, and whether the choice was recorded before that report.
#[derive(Debug)]
struct Seen {
    answered: Vec<Option<bool>>,
    ends: Vec<Resolution>,
    ran: bool,
    completed: bool,
    ordered: bool,
}

async fn case(sessions: &Arc<Sessions>, project: &Path, agent: &Path, acts: &[(Act, u64)]) -> Result<Seen, String> {
    fs::create_dir(project).map_err(|e| e.to_string())?;
    let id = sessions.create(new(project, "stub")).map_err(|e| e.to_string())?.id;
    let ask = listed(sessions, &id, |m| !m.permits.is_empty()).await?.permits[0].clone();
    let start = Instant::now() + Duration::from_millis(2);
    let handle = tokio::runtime::Handle::current();
    let threads: Vec<_> = acts
        .iter()
        .map(|&(act, delay)| {
            let (sessions, id, ask, agent, handle) = (sessions.clone(), id.clone(), ask.clone(), agent.to_path_buf(), handle.clone());
            std::thread::spawn(move || -> Result<Option<bool>, String> {
                let at = start + Duration::from_micros(delay);
                while Instant::now() < at {
                    std::hint::spin_loop();
                }
                match act {
                    Act::Permit(option) => Ok(Some(sessions.permit(&id, &ask, option).is_ok())),
                    Act::Stop => handle.block_on(sessions.stop(&id)).map(|()| None).map_err(|e| format!("stop: {e}")),
                    Act::Kill => kill(&agent).map(|()| None),
                }
            })
        })
        .collect();
    let joined = tokio::task::spawn_blocking(move || threads.into_iter().map(|t| t.join().expect("act thread")).collect::<Vec<_>>()).await.map_err(|e| e.to_string())?;
    let answered = joined.into_iter().collect::<Result<Vec<_>, _>>()?;
    if !listed(sessions, &id, |_| true).await?.permits.is_empty() {
        sessions.stop(&id).await.map_err(|e| format!("closing stop: {e}"))?;
    }
    let meta = listed(sessions, &id, |m| m.status != Status::Running).await?;
    if !meta.permits.is_empty() {
        return Err(format!("requests still listed after the turn: {meta:?}"));
    }
    let events = store::read(&sessions.thread_path(&id, "main").map_err(|e| e.to_string())?, 0, 10_000).map_err(|e| e.to_string())?;
    let at = |want: &dyn Fn(&Kind) -> bool| events.iter().position(|e| want(&e.kind));
    let chosen = at(&|k| matches!(k, Kind::Permission { id, outcome: Some(Resolution::Chosen(_)), .. } if *id == ask));
    let done = at(&|k| matches!(k, Kind::Tool(t) if t.status == Some(ToolCallStatus::Completed)));
    let ends = events.iter().filter_map(|e| match &e.kind {
        Kind::Permission { id, outcome: Some(r), .. } if *id == ask => Some(r.clone()),
        _ => None,
    });
    let seen = Seen { answered, ends: ends.collect(), ran: project.join("a.txt").exists(), completed: done.is_some(), ordered: done.is_none_or(|d| chosen.is_some_and(|c| c < d)) };
    sessions.delete(&id).await.map_err(|e| format!("delete: {e}"))?;
    Ok(seen)
}

/// I40: for any race of user answers (offered or not), stop and the agent dying against one waiting request, it ends exactly once: the one accepted answer, recorded before the agent hears it, or Cancelled; the agent runs the tool only after a recorded allow, and always does when nothing killed it.
#[test]
fn i40_a_permission_request_ends_once_whatever_races_it() {
    let root = workdir("permit-props");
    let agent = root.join(format!("permit-agent-{}{}", std::process::id(), std::env::consts::EXE_SUFFIX));
    common::copy_exec(Path::new(STUB), &agent);
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    let sessions = rt.block_on(async { open(&root, &agent, &[("stub".into(), vec!["--touch".into()])]) });
    let n = std::cell::Cell::new(0u32);
    let (mut allowed, mut cancelled) = (0, 0);
    let tally = std::cell::RefCell::new((&mut allowed, &mut cancelled));
    let mut runner = TestRunner::new(Config { cases: 60, failure_persistence: None, max_shrink_iters: 16, ..Config::default() });
    let acts = vec(act(), 1..4).prop_filter("one kill at most", |acts| acts.iter().filter(|(a, _)| *a == Act::Kill).count() <= 1);
    let result = runner.run(&acts, |acts| {
        n.set(n.get() + 1);
        let project: PathBuf = root.join(format!("p{}", n.get()));
        let seen = rt.block_on(case(&sessions, &project, &agent, &acts));
        let seen = match seen {
            Ok(seen) => seen,
            Err(e) => return Err(TestCaseError::fail(format!("{acts:?}: {e}"))),
        };
        let oks: Vec<&str> = acts.iter().zip(&seen.answered).filter_map(|((a, _), r)| if let (Act::Permit(o), Some(true)) = (a, r) { Some(*o) } else { None }).collect();
        prop_assert!(oks.len() <= 1 && !oks.contains(&"nope"), "{:?}: accepted {:?}", acts, oks);
        let want = oks.first().map_or(Resolution::Cancelled, |o| Resolution::Chosen((*o).to_owned()));
        prop_assert_eq!(&seen.ends, &vec![want.clone()], "{:?}: {:?}", acts, seen);
        prop_assert!(!seen.ran || want == Resolution::Chosen("allow".into()), "{:?}: the agent ran the tool without a recorded allow: {:?}", acts, seen);
        prop_assert!(seen.ordered, "{:?}: the tool finished before the choice was recorded: {:?}", acts, seen);
        if !acts.iter().any(|(a, _)| *a == Act::Kill) {
            prop_assert_eq!(seen.ran, want == Resolution::Chosen("allow".into()), "{:?}: {:?}", acts, seen);
            prop_assert_eq!(seen.completed, seen.ran, "{:?}: an allowed tool is reported done, after the recorded choice: {:?}", acts, seen);
        }
        let mut tally = tally.borrow_mut();
        match want {
            Resolution::Chosen(o) if o == "allow" => *tally.0 += 1,
            Resolution::Cancelled => *tally.1 += 1,
            _ => {}
        }
        Ok(())
    });
    rt.block_on(common::idle(&sessions));
    drop(sessions);
    drop(rt);
    result.unwrap();
    println!("allowed {allowed}, cancelled {cancelled}");
    assert!(allowed >= 3 && cancelled >= 3, "too few interesting cases: allowed {allowed}, cancelled {cancelled}");
    fs::remove_dir_all(&root).unwrap();
}

/// Answers `allow` without pause from `wait` after the session lists the request until accepted or the turn ends; also tells whether an answer was refused while the request was still listed.
fn hammer(sessions: &Sessions, id: &str, wait: Duration) -> Result<(bool, bool), String> {
    let start = Instant::now();
    let mut hit = false;
    let mut seen: Option<Instant> = None;
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).ok_or("session not listed")?;
        if let Some(ask) = meta.permits.first() {
            let at = *seen.get_or_insert_with(Instant::now);
            if at.elapsed() < wait {
                continue;
            }
            if sessions.permit(id, ask, "allow").is_ok() {
                return Ok((true, hit));
            }
            hit |= sessions.list().into_iter().any(|m| m.id == id && m.permits.contains(ask));
        } else if meta.status != Status::Running {
            return Ok((false, hit));
        }
        if start.elapsed() > WAIT {
            return Err(format!("turn never ended: {meta:?}"));
        }
    }
}

/// I40 (B197): answers racing the close of an agent that exits 1-8 ms after asking leave the request ended once: Chosen when one was accepted, else Cancelled; each agent's wait walks toward the window where answers are refused while the request is still listed, past 64 cases until 8 such races.
#[test]
fn i40_an_answer_racing_the_agent_exit_ends_the_request_once() {
    const DELAYS: [u64; 4] = [1, 2, 4, 8];
    let root = workdir("permit-exit");
    let agents: Vec<(String, Vec<String>)> = DELAYS.iter().map(|ms| (format!("die{ms}"), vec!["--touch".into(), "--exit-on-ask".into(), ms.to_string()])).collect();
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    let sessions = rt.block_on(async { open(&root, Path::new(STUB), &agents) });
    let (mut asked, mut accepted, mut window) = (0, 0, 0);
    let mut walk: Vec<(u64, u64, i8)> = DELAYS.iter().map(|ms| (ms * 1000, 500, 0)).collect();
    for n in 0..256usize {
        if n >= 64 && window >= 8 {
            break;
        }
        let k = n % DELAYS.len();
        let project = root.join(format!("p{n}"));
        fs::create_dir(&project).unwrap();
        let outcome = rt.block_on(async {
            let id = sessions.create(new(&project, &agents[k].0)).map_err(|e| e.to_string())?.id;
            let (ok, hit) = hammer(&sessions, &id, Duration::from_micros(walk[k].0))?;
            listed(&sessions, &id, |m| m.status != Status::Running && m.permits.is_empty()).await?;
            let events = store::read(&sessions.thread_path(&id, "main").map_err(|e| e.to_string())?, 0, 10_000).map_err(|e| e.to_string())?;
            sessions.delete(&id).await.map_err(|e| format!("delete: {e}"))?;
            Ok::<_, String>((ok, hit, events))
        });
        let (ok, hit, events) = outcome.unwrap_or_else(|e| panic!("case {n}: {e}"));
        let asks: Vec<&String> = events.iter().filter_map(|e| if let Kind::Permission { id, outcome: None, .. } = &e.kind { Some(id) } else { None }).collect();
        assert!(asks.len() <= 1, "case {n}: one request per turn: {asks:?}");
        let Some(ask) = asks.first() else {
            assert!(!ok, "case {n}: an answer accepted with no request recorded");
            continue;
        };
        let (wait, step, last) = walk[k];
        let dir: i8 = if hit { 0 } else if ok { 1 } else { -1 };
        if dir != 0 {
            let step = if last != 0 && dir != last { (step / 2).max(25) } else { step };
            walk[k] = (if dir > 0 { wait + step } else { wait.saturating_sub(step) }, step, dir);
        }
        let ends: Vec<&Resolution> = events.iter().filter_map(|e| if let Kind::Permission { id, outcome: Some(r), .. } = &e.kind { (id == *ask).then_some(r) } else { None }).collect();
        let want = if ok { Resolution::Chosen("allow".into()) } else { Resolution::Cancelled };
        assert_eq!(ends, [&want], "case {n}: the request ends once");
        assert!(ok || !project.join("a.txt").exists(), "case {n}: the agent ran the tool without a recorded allow");
        asked += 1;
        accepted += usize::from(ok);
        window += usize::from(hit);
    }
    rt.block_on(common::idle(&sessions));
    drop(sessions);
    drop(rt);
    println!("asked {asked}, accepted {accepted}, refused while listed {window}");
    assert!(asked >= 24 && window >= 3, "too few races: asked {asked}, accepted {accepted}, refused while listed {window}");
    fs::remove_dir_all(&root).unwrap();
}

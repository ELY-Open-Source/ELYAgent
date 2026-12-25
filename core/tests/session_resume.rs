//! What a session without Goal does by itself after a usage limit and after a Core restart.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Attention, Meta, New, Permission, Sessions};
use ely::store::{self, Kind, Status};
use serde_json::{Value, json};

const MINUTE: i64 = 60_000;

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

fn settings(dir: &Path, args: &[&str]) -> Settings {
    let state = dir.join("state");
    fs::create_dir_all(&state).unwrap();
    let mut settings = Settings::default();
    let args = args.iter().copied().chain(["--load", state.to_str().unwrap()]);
    let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: std::iter::once(STUB).chain(args).map(str::to_owned).collect(), main: Params::default(), worker: Params::default() };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".into()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    settings
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, text: text.into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

async fn until(sessions: &Sessions, id: &str, what: &str, done: impl Fn(&Meta) -> bool) -> Meta {
    let start = Instant::now();
    loop {
        let m = sessions.list().into_iter().find(|m| m.id == id).unwrap();
        if done(&m) {
            return m;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "{what}: {m:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The session's files as a Core that died `age` ms ago left them, with `edit` applied to session.json, opened by a new Core.
fn restart(from: &Path, to: PathBuf, id: &str, settings: &Settings, age: i64, edit: impl FnOnce(&mut Value)) -> Arc<Sessions> {
    let sessions = reopen(from, to, id, settings, age, edit);
    sessions.resume();
    sessions
}

/// `restart` cut off before it goes on with anything; a negative `age` is a clock that ran ahead.
fn reopen(from: &Path, to: PathBuf, id: &str, settings: &Settings, age: i64, edit: impl FnOnce(&mut Value)) -> Arc<Sessions> {
    fs::create_dir_all(to.join(id)).unwrap();
    let older = |v: &mut Value| *v = json!(v.as_u64().unwrap().saturating_add_signed(-age));
    let lines = fs::read_to_string(from.join(id).join("main.jsonl")).unwrap();
    let aged = lines.lines().map(|l| {
        let mut line: Value = serde_json::from_str(l).unwrap();
        older(&mut line["at"]);
        format!("{line}\n")
    });
    fs::write(to.join(id).join("main.jsonl"), aged.collect::<String>()).unwrap();
    let mut meta: Value = serde_json::from_slice(&fs::read(from.join(id).join("session.json")).unwrap()).unwrap();
    older(&mut meta["active"]);
    if meta.get("cut_at").is_some() {
        older(&mut meta["cut_at"]);
    }
    edit(&mut meta);
    fs::write(to.join(id).join("session.json"), serde_json::to_vec(&meta).unwrap()).unwrap();
    Sessions::open(&to, settings.clone()).unwrap()
}

fn said(sessions: &Sessions, id: &str) -> Vec<String> {
    let events = store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap();
    let texts = events.into_iter().filter_map(|e| if let Kind::Text { text } = e.kind { Some(text) } else { None });
    // A resumed stub adds what it heard before.
    texts.map(|t| t.split(" (earlier: ").next().unwrap().to_owned()).collect()
}

fn again(text: &str) -> String {
    format!("stub: {}\n\n{text}", include_str!("../src/retry.md").trim_end())
}

#[tokio::test]
async fn a_session_waits_out_a_usage_limit_then_sends_the_turn_again() {
    let dir = workdir("resume-limit");
    let (work, limit) = (dir.join("work"), dir.join("limit"));
    fs::create_dir(&work).unwrap();
    let reset = (now() / 1000 + 3600) * 1000;
    fs::write(&limit, format!("You've hit your usage limit|{}", reset / 1000)).unwrap();
    let settings = settings(&dir, &["--limit-file", limit.to_str().unwrap()]);
    let first = dir.join("s1");
    let sessions = Sessions::open(&first, settings.clone()).unwrap();
    let id = sessions.create(new(&work, "build it")).unwrap().id;
    let waiting = until(&sessions, &id, "never waited", |m| m.retry_at.is_some() || m.status != Status::Running).await;

    fs::remove_file(&limit).unwrap();
    // A Core that died 3 hours before the reset keeps the wait; one whose reset passed 3 hours ago leaves the session to the user.
    let kept = restart(&first, dir.join("s2"), &id, &settings, 180 * MINUTE, |_| {});
    let still = until(&kept, &id, "the wait was lost", |m| m.status == Status::Running || m.attention.is_some()).await;
    let past = restart(&first, dir.join("s3"), &id, &settings, 300 * MINUTE, |m| m["retry_at"] = json!(now() - 180 * 60_000));
    let left = past.list()[0].clone();
    let soon = restart(&first, dir.join("s4"), &id, &settings, 0, |m| m["retry_at"] = json!(now() + 1500));
    let woken = until(&soon, &id, "never woke", |m| m.retry_at.is_none()).await;
    let done = until(&soon, &id, "never sent again", |m| m.status != Status::Running).await;
    // Goal waits to retry a failure of another kind, too.
    fs::write(&limit, "the disk is on fire").unwrap();
    let failed = restart(&first, dir.join("s5"), &id, &settings, 0, |m| {
        m["retry_at"] = json!(1);
        m["goal"] = json!(true);
    });
    let failing = until(&failed, &id, "never waited to retry", |m| m.retry_at.is_some()).await;
    let heard = said(&soon, &id);

    sessions.stop(&id).await.unwrap();
    let stopped = sessions.list()[0].clone();
    for s in [&sessions, &kept, &past, &soon, &failed] {
        s.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    assert!(waiting.status == Status::Running && waiting.retry_at.is_some_and(|at| at.abs_diff(reset) < 1000), "{waiting:?}");
    assert_eq!((still.status, still.retry_at.map(|at| at.abs_diff(reset) < 2000)), (Status::Running, Some(true)), "{still:?}");
    assert_eq!((left.status, left.attention), (Status::Waiting, Some(Attention::Input)));
    assert_eq!((done.status, done.attention), (Status::Waiting, Some(Attention::Done)));
    assert_eq!(heard, [again("build it")], "sent once, behind the retry note");
    assert_eq!((stopped.status, stopped.retry_at), (Status::Waiting, None), "stop ends the wait");
    assert_eq!((waiting.limit_wait, still.limit_wait), (true, true), "the wait is for a usage limit, after a restart too");
    assert_eq!((left.limit_wait, woken.limit_wait, done.limit_wait, stopped.limit_wait), (false, false, false, false), "none left once the wait is over");
    assert!(!failing.limit_wait, "a retry after another failure is none: {failing:?}");
}

#[tokio::test]
async fn a_restart_continues_a_turn_cut_off_within_two_hours_at_most_twice_in_a_row() {
    let dir = workdir("resume-restart");
    let work = dir.join("work");
    fs::create_dir(&work).unwrap();
    let first = dir.join("s0");
    let sessions = Sessions::open(&first, settings(&dir, &["--slow", "120"])).unwrap();
    let id = sessions.create(new(&work, "SLOW build it")).unwrap().id;
    until(&sessions, &id, "never ran", |m| m.acp.is_some()).await;

    let quick = settings(&dir, &[]);
    let mut got = Vec::new();
    for (n, (age, edit)) in [(0, json!({})), (119, json!({})), (121, json!({})), (121, json!({"goal": true})), (0, json!({"resumes": 1})), (0, json!({"resumes": 2}))].into_iter().enumerate() {
        let to = dir.join(format!("r{n}"));
        let core = restart(&first, to.clone(), &id, &quick, age * MINUTE, |m| m.as_object_mut().unwrap().extend(edit.as_object().unwrap().clone()));
        if edit["goal"] == json!(true) {
            until(&core, &id, "Goal never went on", |_| !said(&core, &id).is_empty()).await;
            core.stop(&id).await.unwrap();
        }
        let after = until(&core, &id, "never settled", |m| m.status != Status::Running).await;
        let saved: Value = serde_json::from_slice(&fs::read(to.join(&id).join("session.json")).unwrap()).unwrap();
        got.push((said(&core, &id).first().cloned(), after.attention, saved.get("cut_at").cloned()));
        core.delete(&id).await.unwrap();
    }

    // Each restart that finds the same turn cut off again counts it; the third leaves it.
    let slow = settings(&dir, &["--slow", "120"]);
    let mut cores = vec![sessions];
    let mut ran = Vec::new();
    for n in 0..3 {
        let from = if n == 0 { first.clone() } else { dir.join(format!("c{}", n - 1)) };
        let core = restart(&from, dir.join(format!("c{n}")), &id, &slow, 0, |_| {});
        ran.push(core.list()[0].status);
        cores.push(core);
    }
    for core in &cores {
        core.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    let went = |attention| (Some(again("SLOW build it")), attention, None::<Value>);
    assert_eq!(got[0], went(Some(Attention::Done)));
    assert_eq!(got[1], went(Some(Attention::Done)));
    assert_eq!((&got[2].0, got[2].1), (&None, Some(Attention::Input)), "older than two hours");
    assert!(got[3].0.is_some(), "Goal goes on at any age");
    assert_eq!(got[4], went(Some(Attention::Done)), "a second restart goes on too");
    assert_eq!((&got[5].0, got[5].1), (&None, Some(Attention::Input)), "two restarts in a row are the most");
    assert_eq!(ran, [Status::Running, Status::Running, Status::Waiting]);
}

struct Cut {
    dir: PathBuf,
    /// The files of a session whose first turn runs, and the settings of an agent that answers at once.
    first: PathBuf,
    quick: Settings,
    id: String,
    sessions: Arc<Sessions>,
}

async fn cut(name: &str) -> Cut {
    let dir = workdir(name);
    fs::create_dir(dir.join("work")).unwrap();
    let first = dir.join("s0");
    let sessions = Sessions::open(&first, settings(&dir, &["--slow", "120"])).unwrap();
    let id = sessions.create(new(&dir.join("work"), "SLOW build it")).unwrap().id;
    until(&sessions, &id, "never ran", |m| m.acp.is_some()).await;
    let quick = settings(&dir, &[]);
    Cut { dir, first, quick, id, sessions }
}

impl Cut {
    async fn close(self, cores: Vec<Arc<Sessions>>) {
        for core in cores.iter().chain([&self.sessions]) {
            core.delete(&self.id).await.unwrap();
        }
        fs::remove_dir_all(&self.dir).unwrap();
    }
}

#[tokio::test]
async fn times_from_a_clock_that_ran_ahead_are_not_trusted() {
    let c = cut("resume-ahead").await;
    let core = restart(&c.first, c.dir.join("r0"), &c.id, &c.quick, -3 * 24 * 60 * MINUTE, |_| {});
    let left = core.list()[0].clone();
    let hours = |n: u64| now() + n * 3_600_000;
    let waits = restart(&c.first, c.dir.join("r1"), &c.id, &c.quick, -3 * 24 * 60 * MINUTE, |m| (m["retry_at"], m["limited"], m["limit_wait"]) = (json!(hours(77)), json!(hours(72)), json!(true)));
    let capped = waits.list()[0].clone();
    let (first, day) = (capped.retry_at, hours(24));
    // Two hours of the day are used up, so 22 are left however late the reset is said to be.
    let part = restart(&c.first, c.dir.join("r2"), &c.id, &c.quick, 0, |m| (m["retry_at"], m["limited"], m["limit_wait"]) = (json!(hours(72)), json!(now() - 2 * 3_600_000), json!(true)));
    let (rest, left_of_day) = (part.list()[0].retry_at, hours(22));
    c.close(vec![core, waits, part]).await;
    assert_eq!((left.status, left.attention), (Status::Waiting, Some(Attention::Input)));
    assert!(capped.limit_wait && first.is_some_and(|at| at <= day + 5000), "{capped:?}");
    assert!(rest.is_some_and(|at| at <= left_of_day + 5000), "{rest:?} of {left_of_day}");
}

/// Core cannot tell a power cut there from a send it reported as failed, so the user decides.
#[tokio::test]
async fn a_message_saved_but_never_in_the_thread_waits_in_the_queue_after_a_restart() {
    let dir = workdir("resume-unwritten");
    fs::create_dir(dir.join("work")).unwrap();
    let quick = settings(&dir, &[]);
    let first = dir.join("s0");
    let sessions = Sessions::open(&first, quick.clone()).unwrap();
    let id = sessions.create(new(&dir.join("work"), "first")).unwrap().id;
    until(&sessions, &id, "never ended", |m| m.status != Status::Running).await;
    let next = fs::read_to_string(first.join(&id).join("main.jsonl")).unwrap().lines().count() + 1;
    let mut left = Vec::new();
    let mut cores = vec![sessions];
    for goal in [false, true] {
        let core = restart(&first, dir.join(format!("r{goal}")), &id, &quick, 0, |m| {
            (m["status"], m["turns"], m["pending"], m["pending_seq"], m["goal"]) = (json!("running"), json!(2), json!(["second", "third"]), json!(next), json!(goal));
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let meta = core.list()[0].clone();
        left.push((meta.status, meta.attention, meta.queue.into_iter().map(|q| q.text).collect::<Vec<_>>(), said(&core, &id)));
        cores.push(core);
    }
    // The only message of a session keeps the session too.
    let to = dir.join("only");
    fs::create_dir_all(to.join(&id)).unwrap();
    let mut meta: Value = serde_json::from_slice(&fs::read(first.join(&id).join("session.json")).unwrap()).unwrap();
    (meta["status"], meta["turns"], meta["pending"], meta["pending_seq"]) = (json!("running"), json!(1), json!(["first"]), json!(1));
    fs::write(to.join(&id).join("session.json"), meta.to_string()).unwrap();
    fs::write(to.join(&id).join("main.jsonl"), "").unwrap();
    let only = Sessions::open(&to, quick.clone()).unwrap();
    only.resume();
    let kept: Vec<_> = only.list().into_iter().map(|m| (m.status, m.queue.into_iter().map(|q| q.text).collect::<Vec<_>>())).collect();
    for s in cores.iter().chain([&only]) {
        s.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    for l in left {
        assert_eq!(l, (Status::Waiting, Some(Attention::Input), vec!["second".to_owned(), "third".to_owned()], vec!["stub: first".to_owned()]));
    }
    assert_eq!(kept, [(Status::Waiting, vec!["first".to_owned()])]);
}

/// A user may write just what Core sends on its own; only what Core noted as its own is sent again unasked. A message too large for the queue goes to the thread instead, and the session still opens.
#[tokio::test]
async fn a_message_never_in_the_thread_is_the_users_unless_core_says_so_and_never_costs_the_session() {
    let dir = workdir("resume-own");
    fs::create_dir(dir.join("work")).unwrap();
    let quick = settings(&dir, &[]);
    let first = dir.join("s0");
    let sessions = Sessions::open(&first, quick.clone()).unwrap();
    let id = sessions.create(new(&dir.join("work"), "first")).unwrap().id;
    until(&sessions, &id, "never ended", |m| m.status != Status::Running).await;
    let next = fs::read_to_string(first.join(&id).join("main.jsonl")).unwrap().lines().count() + 1;
    let commands: Vec<Value> = (0..200).map(|i| json!({"name": format!("c{i}"), "description": "d".repeat(1000)})).collect();
    let long = "x".repeat(900 << 10);
    let mut cores = vec![sessions];
    let mut got = Vec::new();
    for (n, (text, extra)) in [("Continue", json!({"goal": true})), ("Continue", json!({"goal": true, "own": true})), (long.as_str(), json!({ "commands": commands }))].into_iter().enumerate() {
        let core = restart(&first, dir.join(format!("r{n}")), &id, &quick, 0, |m| {
            (m["status"], m["turns"], m["pending"], m["pending_seq"]) = (json!("running"), json!(2), json!([text]), json!(next));
            m.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        });
        assert_eq!(core.skipped(), []);
        if extra["own"] == json!(true) {
            until(&core, &id, "Goal never went on", |_| said(&core, &id).len() > 1).await;
            core.stop(&id).await.unwrap();
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let meta = core.list()[0].clone();
        let users = store::read(&core.thread_path(&id, "main").unwrap(), 0, 1000).unwrap().into_iter().filter(|e| matches!(&e.kind, Kind::User { text: t, .. } if t == text)).count();
        got.push((meta.status, meta.queue.len(), users.min(1), said(&core, &id).len() > 1));
        cores.push(core);
    }
    for s in &cores {
        s.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(got[0], (Status::Waiting, 1, 0, false), "the user's own");
    assert_eq!((got[1].1, got[1].2, got[1].3), (0, 1, true), "Core's");
    assert_eq!(got[2], (Status::Waiting, 0, 1, false), "too large for the queue");
}

/// A folder of mode 0300 takes the new session.json but cannot be flushed, so the send fails with the file in place.
#[cfg(unix)]
#[tokio::test]
async fn a_message_reported_as_failed_is_not_left_to_run_after_a_restart() {
    use std::os::unix::fs::PermissionsExt;
    let dir = workdir("resume-failed-send");
    fs::create_dir(dir.join("work")).unwrap();
    let agent = settings(&dir, &["--slow", "120"]);
    let first = dir.join("s0");
    let sessions = Sessions::open(&first, agent.clone()).unwrap();
    let id = sessions.create(new(&dir.join("work"), "first")).unwrap().id;
    until(&sessions, &id, "never ended", |m| m.status != Status::Running).await;
    let home = first.join(&id);
    let mode = |m| fs::set_permissions(&home, fs::Permissions::from_mode(m)).unwrap();
    mode(0o300);
    if fs::read_dir(&home).is_ok() {
        mode(0o700);
        eprintln!("SKIPPED: this user reads a folder of mode 0300");
        sessions.delete(&id).await.unwrap();
        return fs::remove_dir_all(&dir).unwrap();
    }
    let on_disk = || serde_json::from_slice::<Value>(&fs::read(home.join("session.json")).unwrap()).unwrap();
    let started = sessions.send(&id, "second".into(), Vec::new(), false);
    let after_start = on_disk();
    mode(0o700);
    let core = restart(&first, dir.join("r0"), &id, &agent, 0, |_| {});
    let left = core.list()[0].clone();
    let heard = said(&core, &id);
    // The same while a turn runs, when the message would join the queue.
    sessions.send(&id, "SLOW".into(), Vec::new(), false).unwrap();
    mode(0o300);
    let queued = sessions.send(&id, "third".into(), Vec::new(), false);
    let after_queue = on_disk();
    mode(0o700);
    for s in [&core, &sessions] {
        s.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    assert!(started.is_err() && queued.is_err(), "{started:?} {queued:?}");
    assert_eq!((&after_start["status"], after_start.get("pending_seq")), (&json!("waiting"), None), "{after_start}");
    assert_eq!((left.status, left.queue.len(), heard), (Status::Waiting, 0, vec!["stub: first".to_owned()]));
    assert_eq!(after_queue.get("queue").and_then(Value::as_array).map_or(0, Vec::len), 0, "{after_queue}");
}

#[tokio::test]
async fn goal_turned_on_during_a_usage_limit_keeps_the_wait_and_its_day() {
    let c = cut("resume-goal-on").await;
    let hours = |n: u64| now() + n * 3_600_000;
    let since = now() - 20 * 3_600_000;
    let waits = restart(&c.first, c.dir.join("r0"), &c.id, &c.quick, 0, |m| (m["retry_at"], m["limited"], m["limit_wait"]) = (json!(hours(3)), json!(since), json!(true)));
    let before = waits.list()[0].clone();
    let on = waits.set_goal(&c.id, true, false, None).unwrap();
    let again = restart(&c.dir.join("r0"), c.dir.join("r1"), &c.id, &c.quick, 0, |_| {});
    let after = again.list()[0].clone();
    // Off ends the wait, and with it the day.
    waits.set_goal(&c.id, false, false, None).unwrap();
    let off: Value = serde_json::from_slice(&fs::read(c.dir.join("r0").join(&c.id).join("session.json")).unwrap()).unwrap();
    c.close(vec![waits, again]).await;
    let three = |m: &Meta| m.retry_at.is_some_and(|at| at.abs_diff(before.retry_at.unwrap()) < 60_000);
    assert!(on.goal && on.limit_wait && three(&on), "{on:?}");
    assert!(after.goal && after.limit_wait && three(&after), "{after:?}");
    assert_eq!((on.run.limited, after.run.limited, off.get("limited")), (Some(since), Some(since), None));
}

#[tokio::test]
async fn a_core_that_opened_the_session_and_ended_does_not_renew_the_cut_turn() {
    let c = cut("resume-renewed").await;
    let opened = reopen(&c.first, c.dir.join("r0"), &c.id, &c.quick, 110 * MINUTE, |_| {});
    let core = restart(&c.dir.join("r0"), c.dir.join("r1"), &c.id, &c.quick, 70 * MINUTE, |_| {});
    let left = core.list()[0].clone();
    // Within the two hours the same detour changes nothing.
    let soon = restart(&c.dir.join("r0"), c.dir.join("r2"), &c.id, &c.quick, 5 * MINUTE, |_| {});
    until(&soon, &c.id, "never went on", |m| m.status != Status::Running).await;
    let heard = said(&soon, &c.id);
    c.close(vec![opened, core, soon]).await;
    assert_eq!((left.status, left.attention), (Status::Waiting, Some(Attention::Input)), "three hours after the turn was cut");
    assert_eq!(heard, [again("SLOW build it")]);
}

#[tokio::test]
async fn a_new_message_is_not_held_to_the_restarts_of_the_turn_before() {
    let c = cut("resume-count").await;
    // Two restarts continued the turn, then the user stopped it and Core died before the agent had ended.
    let stopped = restart(&c.first, c.dir.join("r0"), &c.id, &settings(&c.dir, &["--slow", "120"]), 0, |m| {
        (m["status"], m["resumes"]) = (json!("waiting"), json!(2));
        m.as_object_mut().unwrap().remove("pending");
    });
    stopped.send(&c.id, "SLOW another".into(), Vec::new(), false).unwrap();
    until(&stopped, &c.id, "never ran", |m| m.status == Status::Running).await;
    let core = restart(&c.dir.join("r0"), c.dir.join("r1"), &c.id, &c.quick, 0, |_| {});
    until(&core, &c.id, "never settled", |m| m.status != Status::Running).await;
    let heard = said(&core, &c.id);
    c.close(vec![stopped, core]).await;
    assert_eq!(heard.last(), Some(&again("SLOW another")), "{heard:?}");
}

/// A request the last Core was waiting on is recorded as rejected; the turn that goes on asks again, so the user still finds what to decide.
#[tokio::test]
async fn a_turn_cut_while_it_asked_goes_on_and_asks_again() {
    let dir = workdir("resume-asked");
    fs::create_dir(dir.join("work")).unwrap();
    let agent = settings(&dir, &["--touch"]);
    let first = dir.join("s0");
    let sessions = Sessions::open(&first, agent.clone()).unwrap();
    let id = sessions.create(New { permission: Permission::Ask, ..new(&dir.join("work"), "`touch a`") }).unwrap().id;
    let old = until(&sessions, &id, "never asked", |m| !m.permits.is_empty()).await.permits[0].clone();
    let core = restart(&first, dir.join("r0"), &id, &agent, 0, |_| {});
    let asked = until(&core, &id, "never asked again", |m| !m.permits.is_empty() && m.permits[0] != old).await;
    let events = store::read(&core.thread_path(&id, "main").unwrap(), 0, 1000).unwrap();
    let ends: Vec<_> = events.into_iter().filter_map(|e| if let Kind::Permission { id, outcome: Some(o), .. } = e.kind { Some((id, o)) } else { None }).collect();
    for s in [&core, &sessions] {
        s.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!((asked.status, asked.permits.len()), (Status::Running, 1));
    assert_eq!(ends, [(old, store::Resolution::Rejected)]);
}

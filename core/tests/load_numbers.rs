//! T214: a session opens and goes on whatever numbers its files hold.
mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::ErrorKind;
use ely::session::{Attention, Meta, Sessions};
use ely::store::{self, Kind, Status};
use serde_json::{Value, json};

use common::{STUB, idle, workdir};

/// Every panic since the last look, in tasks too, where one would only show as a session that never ends.
static PANICS: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn panicked() -> Vec<String> {
    std::mem::take(&mut PANICS.lock().unwrap())
}

/// session.json with every field it has, each number at its largest; `load.rs` keeps it so.
const SAMPLE: &str = include_str!("session.json");

/// Adds the path of every number in `value`, itself at `at`.
fn numbers(value: &Value, at: &str, paths: &mut Vec<String>) {
    match value {
        Value::Number(_) => paths.push(at.to_owned()),
        Value::Array(items) => items.iter().enumerate().for_each(|(i, v)| numbers(v, &format!("{at}/{i}"), paths)),
        Value::Object(fields) => fields.iter().for_each(|(k, v)| numbers(v, &format!("{at}/{k}"), paths)),
        _ => {}
    }
}

/// The number one step below `max`, its largest.
fn below(max: &Value) -> Value {
    max.as_u64().map_or_else(|| json!(max.as_f64().unwrap().next_down()), |n| json!(n - 1))
}

/// The session `n` under `root`: its folder, session.json from `body` over a plain one, and a thread of `lines`.
fn write(root: &Path, n: usize, body: &Value, lines: &str) -> (String, PathBuf) {
    let (id, dir) = (format!("{n:032x}"), root.join(format!("p{n}")));
    let home = root.join("sessions").join(&id);
    fs::create_dir_all(&home).unwrap();
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("TASKS.md"), "- [ ] a\n").unwrap();
    let mut meta = json!({"id": id, "dir": dir.to_str().unwrap().trim_start_matches(r"\\?\"), "agent": format!("a{n}"), "title": "t", "renamed": true, "status": "waiting", "created": 1, "active": 1});
    meta.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
    if meta.get("tasks").is_some() {
        meta["tasks"] = json!(dir.join("TASKS.md"));
    }
    fs::write(home.join("session.json"), meta.to_string()).unwrap();
    fs::write(home.join("main.jsonl"), lines).unwrap();
    (id, home)
}

fn status(seq: u64, status: &str) -> String {
    format!("{{\"seq\":{seq},\"at\":1,\"type\":\"status\",\"status\":\"{status}\"}}\n")
}

/// Opens the sessions under `root`, agent `a<n>` being the stub with the n-th arguments.
fn open(root: &Path, agents: &[Vec<String>]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    for (n, args) in agents.iter().enumerate() {
        let id = format!("a{n}");
        let command = std::iter::once(STUB.to_owned()).chain(args.iter().cloned()).collect();
        settings.add_custom(Decl { id: id.clone(), name: id.clone(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }).unwrap();
        settings.set_agent(&id, true, &[Found { id: id.clone(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    }
    let sessions = Sessions::open(&root.join("sessions"), settings);
    let panics = panicked();
    assert!(panics.is_empty(), "opening: {panics:?}");
    sessions.unwrap()
}

fn meta(sessions: &Sessions, id: &str) -> Option<Meta> {
    sessions.list().into_iter().find(|m| m.id == id)
}

/// Waits until the session runs no turn or waits to retry one.
async fn rested(sessions: &Sessions, id: &str, what: &str) -> Meta {
    let start = Instant::now();
    loop {
        let m = meta(sessions, id).unwrap();
        if m.status != Status::Running || m.retry_at.is_some() {
            return m;
        }
        let panics = panicked();
        assert!(panics.is_empty(), "{what}: {panics:?}");
        assert!(start.elapsed() < Duration::from_secs(300), "{what}: still running after 5 minutes: {m:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// What a second Core must read back as the first had it; the revision counts within one Core.
fn kept(sessions: &Sessions) -> Vec<Value> {
    sessions.list().iter().map(|m| {
        let mut m = serde_json::to_value(m).unwrap();
        m.as_object_mut().unwrap().remove("rev");
        m
    }).collect()
}

/// T214, exhaustive over the numbers session.json can hold, each at its largest value and one below, in a waiting, a running and a resumable Goal session: nothing panics; every session opens, the plain one beside them too; a message or the resume then prompts the agent, except that a retry time is waited for, that a resumed Goal with every turn of its limit spent ends stuck, and that with no turn number left a message is refused and a resumed session ends stuck; the Goal's turn and token counts stay at their largest; a second Core opens the same list and resumes nothing.
#[tokio::test(flavor = "multi_thread")]
async fn any_number_in_session_json_opens_and_goes_on() {
    let shown = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |p| {
        PANICS.lock().unwrap().push(p.to_string());
        shown(p);
    }));
    let whole = workdir("load-numbers");
    let sample: Value = serde_json::from_str(SAMPLE).unwrap();
    let mut fields = Vec::new();
    numbers(&sample, "", &mut fields);
    for field in &fields {
        let field = field.as_str();
        let max = sample.pointer(field).unwrap();
        // The top field it is in, and what makes Core compute with it.
        let top = field.split('/').nth(1).unwrap();
        let with = [top, match top { "progress" => "tasks", "goal_turns" => "limit", _ => top }];
        let root = whole.join(field.replace('/', "-"));
        fs::create_dir(&root).unwrap();
        let limit = root.join("limit");
        fs::write(&limit, "You've hit your usage limit").unwrap();
        let lines = format!("{{\"seq\":1,\"at\":1,\"type\":\"user\",\"text\":\"m\"}}\n{}{}", status(2, "running"), status(3, "waiting"));
        write(&root, 0, &json!({}), &lines);
        let (mut agents, mut cases) = (vec![Vec::new()], Vec::new());
        for value in [&below(max), max] {
            for state in ["waiting", "running", "resumable"] {
                let mut body: Value = with.iter().map(|k| ((*k).to_owned(), sample[*k].clone())).collect::<serde_json::Map<_, _>>().into();
                *body.pointer_mut(field).unwrap() = value.clone();
                body.as_object_mut().unwrap().extend([("goal".into(), json!(true)), ("resume".into(), json!(state == "resumable")), ("status".into(), json!(if state == "running" { state } else { "waiting" }))]);
                let n = agents.len();
                let (id, home) = write(&root, n, &body, &lines);
                let log = root.join(format!("log{n}"));
                let args = ["--log".into(), log.to_string_lossy().into_owned()].into_iter();
                agents.push(match field {
                    "/failures" => args.chain(["--crash-on".into(), "1".into()]).collect(),
                    "/limited" => args.chain(["--limit-file".into(), limit.to_string_lossy().into_owned()]).collect(),
                    _ => args.collect(),
                });
                cases.push((id, home, log, value.clone(), state));
            }
        }
        let sessions = open(&root, &agents);
        assert_eq!((sessions.list().len(), sessions.skipped()), (agents.len(), &[][..]), "{field}");
        sessions.resume();
        for (id, home, log, value, state) in &cases {
            let what = format!("{field} {value}, {state}");
            let last = value == max;
            let spent = field == "/turns" && last;
            let held = field == "/goal_turns" && last && *state != "waiting";
            if *state == "waiting" {
                let sent = sessions.send(id, "go".into(), Vec::new(), false);
                assert_eq!(sent.is_err(), spent, "{what}: {sent:?}");
            }
            let rest = rested(&sessions, id, &what).await;
            let waits = matches!((field, *state), ("/retry_at", "running") | ("/resume_at", "resumable"));
            let events = store::read(&home.join("main.jsonl"), 0, 1000).unwrap();
            let stuck = |kind| rest.status == Status::Stuck && events.iter().any(|e| matches!(&e.kind, Kind::Error { kind: k, .. } if *k == kind));
            let prompted = fs::read_to_string(log).is_ok_and(|l| !l.is_empty());
            assert_eq!(prompted, !(waits || spent || held), "{what}: {rest:?} {events:?}");
            match field {
                // A message from the user starts the count of failures again.
                "/failures" if *state == "waiting" => assert!(rest.retry_at.is_some(), "{what}: {rest:?}"),
                "/limited" => assert!(rest.retry_at.is_some(), "{what}: {rest:?}"),
                "/goal_turns" => assert!(stuck(Some(ErrorKind::GoalLimit)), "{what}: {rest:?} {events:?}"),
                _ if waits => assert!(rest.retry_at.is_some(), "{what}: {rest:?}"),
                _ if spent => {}
                _ => assert_eq!(rest.status, Status::Stuck, "{what}: {events:?}"),
            }
            if spent && *state != "waiting" {
                assert_eq!((rest.status, rest.attention), (Status::Stuck, Some(Attention::Failed)), "{what}");
            }
            sessions.stop(id).await.unwrap();
            let saved: Value = serde_json::from_slice(&fs::read(home.join("session.json")).unwrap()).unwrap();
            assert!(saved.get("resume").is_none(), "{what}: {saved}");
            if matches!(field, "/goal_turns" | "/goal_tokens") {
                assert_eq!(saved[&field[1..]], *max, "{what}");
            }
        }
        let first = kept(&sessions);
        idle(&sessions).await;
        drop(sessions);
        let again = open(&root, &agents);
        assert_eq!(kept(&again), first, "{field}");
        again.resume();
        assert_eq!(kept(&again), first, "{field}: nothing is left to resume");
        idle(&again).await;
        let panics = panicked();
        assert!(panics.is_empty(), "{field}: {panics:?}");
    }
    fs::remove_dir_all(&whole).unwrap();
}

/// T214: a session whose thread's last seq is as large as its file is long opens, runs a turn and opens again the same; one whose last seq is larger, by one or the largest there is, waiting or left running, is skipped with its files as they were; the plain one beside them opens.
#[tokio::test(flavor = "multi_thread")]
async fn a_seq_its_file_cannot_hold_skips_only_its_session() {
    let root = workdir("load-seqs");
    // Startup reads a page of 128 events from the end, which has to be whole.
    let thread = |last: u64, end: &str| (last - 200..last).map(|seq| status(seq, "running")).fold(String::new(), |all, l| all + &l) + &status(last, end);
    // `last` past the length of its file by `over`, the first line taking what is left.
    let around = |over: u64, end: &str| {
        let last = 30_000 + over;
        let rest = thread(last, end);
        let first = |text: &str| format!("{{\"seq\":1,\"at\":1,\"type\":\"user\",\"text\":\"{text}\"}}\n");
        let whole = first(&"m".repeat(30_000 - rest.len() - first("").len())) + &rest;
        assert_eq!(whole.len(), 30_000);
        whole
    };
    write(&root, 0, &json!({}), &(status(1, "waiting") + &status(2, "running") + &status(3, "waiting")));
    let (full, _) = write(&root, 1, &json!({}), &around(0, "waiting"));
    let largest = |end: &str| status(1, "waiting") + &thread(u64::MAX, end);
    let lines = [around(1, "waiting"), around(1, "running"), largest("waiting"), largest("running")];
    let bad: Vec<_> = lines.iter().enumerate().map(|(i, l)| write(&root, i + 2, &json!({"status": if i % 2 == 0 { "waiting" } else { "running" }}), l)).collect();
    #[cfg(unix)]
    let mode = |p: &Path| std::os::unix::fs::PermissionsExt::mode(&fs::metadata(p).unwrap().permissions());
    #[cfg(not(unix))]
    let mode = |_: &Path| 0;
    let files = || bad.iter().map(|(_, home)| ["session.json", "main.jsonl"].map(|f| (fs::read(home.join(f)).unwrap(), mode(&home.join(f))))).collect::<Vec<_>>();
    let before = files();
    let agents = vec![Vec::new(); 6];
    let sessions = open(&root, &agents);
    let skipped = |s: &Sessions| s.skipped().iter().map(|s| s.id.clone()).collect::<Vec<_>>();
    let ids: Vec<String> = bad.iter().map(|b| b.0.clone()).collect();
    assert_eq!((skipped(&sessions), sessions.list().len()), (ids.clone(), 2));
    sessions.send(&full, "go".into(), Vec::new(), false).unwrap();
    assert_eq!(rested(&sessions, &full, "the full file").await.status, Status::Waiting);
    let first = kept(&sessions);
    idle(&sessions).await;
    drop(sessions);
    let again = open(&root, &agents);
    assert_eq!((skipped(&again), kept(&again)), (ids, first));
    assert!(files() == before, "a skipped session's file changed");
    drop(again);
    fs::remove_dir_all(&root).unwrap();
}

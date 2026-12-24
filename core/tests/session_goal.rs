mod common;

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{Checks, ITEMS, Outcome};
use ely::server::{self, Core};
use ely::session::{New, Sessions};
use ely::store::{Kind, Status};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ELY: &str = env!("CARGO_BIN_EXE_ely");
const WAIT: Duration = Duration::from_secs(30);

fn stub_decl(id: &str, args: Vec<String>) -> Decl {
    Decl {
        id: id.to_owned(),
        name: id.to_owned(),
        command: vec![STUB.to_owned()],
        detect: STUB.to_owned(),
        main: Params { args, mode: None },
        worker: Params { args: Vec::new(), mode: Some("read-only".to_owned()) },
    }
}

fn pass_checks() -> Checks {
    let mut map = Checks::new();
    for item in ITEMS {
        map.insert(item, Outcome::Pass);
    }
    map
}

fn seed_agent(data: &Path, decl: Decl) {
    fs::create_dir_all(data).unwrap();
    let mut settings = Settings::load(data).unwrap();
    let id = decl.id.clone();
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, pass_checks());
    let found = [Found { id: id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
    settings.set_agent(&id, true, &found).unwrap();
    settings.save(data).unwrap();
}

async fn start_core(root: &Path) -> (u16, JoinHandle<std::io::Result<()>>, Weak<Core>) {
    let (data, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(root));
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();
    let core = Core::open(root, &data, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    let weak = Arc::downgrade(&core);
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(server::serve(listener, core));
    (port, handle, weak)
}

async fn stop_core(mut client: Client, handle: JoinHandle<std::io::Result<()>>, weak: Weak<Core>) {
    match client.ws.close(None).await {
        Ok(()) | Err(WsError::AlreadyClosed | WsError::ConnectionClosed) => {}
        Err(e) => panic!("unexpected ws close error: {e}"),
    }
    drop(client);
    handle.abort();
    match handle.await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => panic!("core server returned error: {e}"),
        Err(e) if e.is_cancelled() => {}
        Err(e) => panic!("core server task panicked or failed: {e}"),
    }
    let start = Instant::now();
    while weak.strong_count() > 0 {
        assert!(start.elapsed() < Duration::from_secs(5), "Core did not release Thread handles");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    next: u64,
    notes: Vec<Value>,
}

impl Client {
    async fn connect(port: u16) -> Self {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
        let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        let mut c = Self { ws, next: 1, notes: Vec::new() };
        assert_eq!(c.recv().await, json!({"type": "hello", "version": ely::protocol::VERSION}));
        c
    }

    async fn recv(&mut self) -> Value {
        loop {
            let msg = tokio::time::timeout(WAIT, self.ws.next()).await.expect("timed out reading ws").expect("ws ended").unwrap();
            if let Message::Text(text) = msg {
                return serde_json::from_str(&text).unwrap();
            }
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next;
        self.next += 1;
        let mut body = json!({"id": id, "method": method});
        if !params.is_null() {
            body["params"] = params;
        }
        self.ws.send(Message::Text(body.to_string().into())).await.unwrap();
        loop {
            let frame = self.recv().await;
            match frame["type"].as_str() {
                Some("reply") if frame["id"] == id => return Ok(frame["reply"]["result"].clone()),
                Some("fail") if frame["id"] == id => return Err(frame["error"].clone()),
                _ => self.notes.push(frame),
            }
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        self.call(method, params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
    }

    async fn err(&mut self, method: &str, params: Value) -> Value {
        self.call(method, params).await.expect_err(&format!("{method} unexpectedly succeeded"))
    }

    async fn wait_status(&mut self, sid: &str, want: &str) -> Value {
        let start = Instant::now();
        loop {
            let list = self.ok("sessions.list", json!({})).await["sessions"].clone();
            if let Some(m) = list.as_array().unwrap().iter().find(|m| m["id"] == sid)
                && m["status"] == want
            {
                return m.clone();
            }
            assert!(start.elapsed() < WAIT, "session {sid} never reached {want}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    async fn events(&mut self, sid: &str) -> Vec<Value> {
        self.ok("thread.read", json!({"session": sid, "thread": "main"})).await.as_array().unwrap().clone()
    }

    /// The answers, without `--ack`'s `stub: started`.
    async fn texts(&mut self, sid: &str) -> Vec<String> {
        self.events(sid).await.into_iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap().to_owned()).filter(|t| t != "stub: started").collect()
    }

    /// Waits until the agent has the turn's prompt (`--ack` answers `stub: started` first).
    async fn prompted(&mut self, sid: &str) {
        let start = std::time::Instant::now();
        while !self.events(sid).await.iter().any(|e| e["text"] == "stub: started") {
            assert!(start.elapsed() < Duration::from_secs(30), "the agent never got the prompt");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

fn tasker_args(root: &Path, load: &Path) -> Vec<String> {
    vec![
        "--tasks".into(),
        ELY.into(),
        "--home".into(),
        root.to_string_lossy().into_owned(),
        "--load".into(),
        load.to_string_lossy().into_owned(),
    ]
}

#[tokio::test(flavor = "multi_thread")]
async fn goal_reenable_clears_old_checklist_and_replace_sends_replace_brief_once() {
    let dir = workdir("goal-replace-flow");
    let (data, load, work_a, work_b) = (dir.join("data"), dir.join("load"), dir.join("work-a"), dir.join("work-b"));
    for d in [&load, &work_a, &work_b] {
        fs::create_dir_all(d).unwrap();
    }
    seed_agent(&data, stub_decl("tasker", tasker_args(&dir, &load)));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    // Session A: complete Goal #1 -> turn OFF (keeps status Done) -> turn ON again (clears tasks/progress, resets Done -> Waiting) -> Goal #2 runs all 5 items.
    let a = client.ok("session.create", json!({"dir": work_a, "agent": "tasker", "text": "goal one", "goal": true})).await;
    let sid_a = a["id"].as_str().unwrap().to_owned();
    let done_a1 = client.wait_status(&sid_a, "done").await;
    assert_eq!(done_a1["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    assert!(done_a1["tasks"].is_string());

    let off_a = client.ok("session.goal", json!({"session": &sid_a, "on": false})).await;
    assert_eq!(off_a["goal"], false);
    assert_eq!(off_a["status"], "done");
    assert!(off_a["rev"].as_u64().unwrap() > done_a1["rev"].as_u64().unwrap());

    let on_a = client.ok("session.goal", json!({"session": &sid_a, "on": true})).await;
    assert_eq!(on_a["goal"], true);
    assert_eq!(on_a["status"], "waiting");
    assert!(on_a["tasks"].is_null(), "re-enabling Goal must clear old tasks: {on_a}");
    assert!(on_a["progress"].is_null(), "re-enabling Goal must clear old progress: {on_a}");
    assert!(on_a["rev"].as_u64().unwrap() > off_a["rev"].as_u64().unwrap());
    let last_event = client.events(&sid_a).await.pop().unwrap();
    assert_eq!(last_event["type"], "status");
    assert_eq!(last_event["status"], "waiting");

    let texts_before_a2 = client.texts(&sid_a).await.len();
    client.ok("session.send", json!({"session": &sid_a, "text": "goal two"})).await;
    let done_a2 = client.wait_status(&sid_a, "done").await;
    assert_eq!(done_a2["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    let texts_a2 = &client.texts(&sid_a).await[texts_before_a2..];
    assert!(texts_a2[0].contains("Goal mode is enabled."), "re-enable should send standard goal.md: {:?}", texts_a2[0]);
    assert_eq!(texts_a2[1..].iter().filter(|t| t.ends_with("[tasks -> ticked]")).count(), 5, "{texts_a2:?}");
    assert!(texts_a2[1..].iter().all(|t| !t.contains("Goal mode is enabled.")), "brief repeated: {texts_a2:?}");

    // Session B: complete Goal #1 -> Replace Goal directly while Goal is ON -> sends goal_replace.md once and completes Goal #2.
    let b = client.ok("session.create", json!({"dir": work_b, "agent": "tasker", "text": "first goal", "goal": true})).await;
    let sid_b = b["id"].as_str().unwrap().to_owned();
    let done_b1 = client.wait_status(&sid_b, "done").await;
    assert_eq!(done_b1["progress"], json!({"open": 0, "done": 5, "failed": 0}));

    let bad = client.err("session.goal", json!({"session": &sid_b, "on": false, "replace": true})).await;
    assert_eq!(bad["kind"], "bad_request", "on=false with replace=true must be rejected: {bad}");

    let rep_b = client.ok("session.goal", json!({"session": &sid_b, "on": true, "replace": true})).await;
    assert_eq!(rep_b["goal"], true);
    assert_eq!(rep_b["status"], "waiting");
    assert!(rep_b["tasks"].is_null());
    assert!(rep_b["progress"].is_null());
    assert!(rep_b["rev"].as_u64().unwrap() > done_b1["rev"].as_u64().unwrap());

    let texts_before_b2 = client.texts(&sid_b).await.len();
    client.ok("session.send", json!({"session": &sid_b, "text": "second goal"})).await;
    let done_b2 = client.wait_status(&sid_b, "done").await;
    assert_eq!(done_b2["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    let texts_b2 = &client.texts(&sid_b).await[texts_before_b2..];
    assert!(texts_b2[0].contains("The previous Goal has been replaced."), "replace should send goal_replace.md: {:?}", texts_b2[0]);
    assert_eq!(texts_b2[1..].iter().filter(|t| t.ends_with("[tasks -> ticked]")).count(), 5, "{texts_b2:?}");
    assert!(texts_b2[1..].iter().all(|t| !t.contains("The previous Goal has been replaced.")), "replace brief repeated: {texts_b2:?}");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn replace_rejected_while_running_and_allowed_on_stuck_and_retry_wait() {
    let dir = workdir("goal-replace-states");
    let (data, work_run, work_retry, work_stuck) = (dir.join("data"), dir.join("work-run"), dir.join("work-retry"), dir.join("work-stuck"));
    for d in [&work_run, &work_retry, &work_stuck] {
        fs::create_dir_all(d).unwrap();
    }
    seed_agent(&data, stub_decl("slow", vec!["--delay".into(), "4".into()]));
    seed_agent(&data, stub_decl("login", vec!["--login".into()]));
    seed_agent(&data, stub_decl("fast", Vec::new()));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    // Active running turn rejects replace with Running and preserves Goal state.
    let r = client.ok("session.create", json!({"dir": work_run, "agent": "slow", "text": "busy", "goal": true})).await;
    let sid_run = r["id"].as_str().unwrap().to_owned();
    let err = client.err("session.goal", json!({"session": &sid_run, "on": true, "replace": true})).await;
    assert_eq!(err["kind"], "running", "active turn must reject replace: {err}");
    client.ok("session.stop", json!({"session": &sid_run})).await;
    client.wait_status(&sid_run, "waiting").await;

    // Delayed retry wait allows replace, cancels wait immediately, clears pending, and persists brief = "replace".
    let rt = client.ok("session.create", json!({"dir": work_retry, "agent": "login", "text": "old goal", "goal": true})).await;
    let sid_retry = rt["id"].as_str().unwrap().to_owned();
    let start = Instant::now();
    loop {
        let evs = client.events(&sid_retry).await;
        if evs.iter().any(|e| e["type"] == "error") && evs.last().is_some_and(|e| e["type"] == "status" && e["status"] == "running") {
            break;
        }
        assert!(start.elapsed() < WAIT, "login stub never entered delayed retry wait");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let waiting_meta = client.wait_status(&sid_retry, "running").await;
    assert!(waiting_meta["retry_at"].is_u64(), "retry wait must advertise its moment for the UI: {waiting_meta}");
    let t0 = Instant::now();
    let rep_rt = client.ok("session.goal", json!({"session": &sid_retry, "on": true, "replace": true})).await;
    assert_eq!(rep_rt["goal"], true);
    assert!(rep_rt.get("retry_at").is_none(), "replace must clear the retry moment: {rep_rt}");
    let done_rt = client.wait_status(&sid_retry, "waiting").await;
    assert!(done_rt.get("retry_at").is_none());
    assert!(t0.elapsed() < Duration::from_secs(3), "replace did not cancel 60s retry wait promptly: {:?}", t0.elapsed());
    let saved_rt: Value = serde_json::from_str(&fs::read_to_string(data.join("sessions").join(&sid_retry).join("session.json")).unwrap()).unwrap();
    assert_eq!(saved_rt["brief"], "replace", "replace brief not persisted: {saved_rt}");
    assert!(saved_rt.get("pending").is_none(), "stale retry pending was not cleared: {saved_rt}");

    // Stuck Goal session resets to Waiting on replace and sends goal_replace.md on next message.
    let st = client.ok("session.create", json!({"dir": work_stuck, "agent": "fast", "text": "no checklist", "goal": true})).await;
    let sid_stuck = st["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid_stuck, "stuck").await;
    let rep_st = client.ok("session.goal", json!({"session": &sid_stuck, "on": true, "replace": true})).await;
    assert_eq!(rep_st["status"], "waiting");
    let before_st = client.texts(&sid_stuck).await.len();
    client.ok("session.send", json!({"session": &sid_stuck, "text": "fresh stuck goal"})).await;
    client.wait_status(&sid_stuck, "stuck").await;
    let after_st = &client.texts(&sid_stuck).await[before_st..];
    assert!(after_st[0].contains("The previous Goal has been replaced."), "stuck replace brief missing: {:?}", after_st[0]);
    assert_eq!(after_st[1], "stub: Continue", "replace brief must not repeat: {after_st:?}");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn toggle_goal_off_then_on_mid_turn_does_not_wipe_new_brief() {
    let dir = workdir("goal-brief-gen");
    let (data, work) = (dir.join("data"), dir.join("work"));
    fs::create_dir_all(&work).unwrap();
    seed_agent(&data, stub_decl("slow", vec!["--ack".into(), "--slow".into(), "2".into()]));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    // Turn 1's prompt carries brief gen 0; toggling Goal OFF (gen 1) then ON (gen 2) after it went out must NOT let Turn 1 wipe gen 2's brief.
    let created = client.ok("session.create", json!({"dir": work, "agent": "slow", "text": "SLOW first", "goal": true})).await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.prompted(&sid).await;
    client.ok("session.goal", json!({"session": &sid, "on": false})).await;
    client.ok("session.goal", json!({"session": &sid, "on": true})).await;
    client.wait_status(&sid, "stuck").await;
    let texts = client.texts(&sid).await;
    assert!(texts[0].contains("Goal mode is enabled."), "turn 1 brief missing: {texts:?}");
    assert!(texts[1].contains("Goal mode is enabled."), "turn 1 wrongly cleared re-enabled brief: {texts:?}");
    assert_eq!(texts[2], "stub: Continue", "brief sent more than once after re-enable: {texts:?}");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn old_turn_ely_tasks_after_mid_turn_goal_reenable_cannot_complete_new_goal() {
    let dir = workdir("goal-old-turn-tasks");
    let (data, work) = (dir.join("data"), dir.join("work"));
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("OLD.md"), "- [x] already finished\n").unwrap();
    seed_agent(&data, stub_decl("slow", vec!["--ack".into(), "--slow".into(), "2".into()]));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    // Turn 1's prompt carries Goal ON; mid-turn Goal OFF -> ON invalidates Turn 1's brief generation so Turn 1's `ely tasks OLD.md` must fail and cannot mark the new Goal Done.
    let created = client.ok("session.create", json!({"dir": &work, "agent": "slow", "text": "SLOW first", "goal": true})).await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.prompted(&sid).await;
    client.ok("session.goal", json!({"session": &sid, "on": false})).await;
    client.ok("session.goal", json!({"session": &sid, "on": true})).await;
    let out = Command::new(ELY)
        .env_remove("ELY_SESSION")
        .args(["tasks", "OLD.md"])
        .current_dir(&work)
        .env("HOME", &dir)
        .env("USERPROFILE", &dir)
        .output()
        .unwrap();
    assert!(!out.status.success(), "old turn must not register checklist for newly enabled Goal: {out:?}");
    client.wait_status(&sid, "stuck").await;
    let texts = client.texts(&sid).await;
    assert!(texts.len() >= 2 && texts[1].contains("Goal mode is enabled."), "new Goal must still run Turn 2 with brief: {texts:?}");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

/// Goal turned on after the prompt went out sends the brief with the next prompt, once.
#[tokio::test(flavor = "multi_thread")]
async fn goal_turned_on_during_a_turn_sends_the_brief_with_the_next_prompt() {
    let dir = workdir("goal-late");
    let (data, work) = (dir.join("data"), dir.join("work"));
    fs::create_dir_all(&work).unwrap();
    seed_agent(&data, stub_decl("slow", vec!["--ack".into(), "--slow".into(), "1".into()]));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    let sid = client.ok("session.create", json!({"dir": &work, "agent": "slow", "text": "SLOW plain"})).await["id"].as_str().unwrap().to_owned();
    client.prompted(&sid).await;
    client.ok("session.goal", json!({"session": &sid, "on": true})).await;
    client.wait_status(&sid, "stuck").await;
    let texts = client.texts(&sid).await;
    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(texts[0], "stub: SLOW plain");
    assert!(texts[1].starts_with("stub: Continue\n\nGoal mode is enabled."), "{texts:?}");
    assert_eq!(texts[2], "stub: Continue", "the brief went out twice: {texts:?}");
}

/// V20 (B441): Goal turned off while the agent connects takes the brief out of the prompt, and ely tasks then registers nothing.
#[tokio::test(flavor = "multi_thread")]
async fn goal_off_before_the_prompt_goes_out_drops_the_brief_and_refuses_tasks() {
    let dir = workdir("goal-off-connecting");
    let (data, work, gate) = (dir.join("data"), dir.join("work"), dir.join("gate"));
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&gate).unwrap();
    fs::write(work.join("T.md"), "- [ ] one\n").unwrap();
    seed_agent(&data, stub_decl("gated", vec!["--new-gate".into(), gate.to_string_lossy().into_owned()]));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    let created = client.ok("session.create", json!({"dir": &work, "agent": "gated", "text": "first", "goal": true})).await;
    let sid = created["id"].as_str().unwrap().to_owned();
    let start = Instant::now();
    while !gate.join("new").exists() {
        assert!(start.elapsed() < WAIT, "the agent never opened its session");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    client.ok("session.goal", json!({"session": &sid, "on": false})).await;
    let out = Command::new(ELY).env_remove("ELY_SESSION").args(["tasks", "T.md"]).current_dir(&work).env("HOME", &dir).env("USERPROFILE", &dir).output().unwrap();
    fs::write(gate.join("release"), "").unwrap();
    client.wait_status(&sid, "waiting").await;
    let texts = client.texts(&sid).await;
    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
    assert!(!out.status.success(), "a Goal-off session registered a checklist: {out:?}");
    assert_eq!(texts, ["stub: first"], "the brief of the Goal turned off went out");
}

#[tokio::test]
async fn crash_right_after_retry_wait_replace_waits_for_new_goal_on_restart() {
    let dir = workdir("goal-replace-crash");
    let (s1, s2, work) = (dir.join("s1"), dir.join("s2"), dir.join("work"));
    fs::create_dir_all(&work).unwrap();
    let mut settings = Settings::load(&dir).unwrap();
    let login = stub_decl("login", vec!["--login".into()]);
    let fast = stub_decl("fast", Vec::new());
    for decl in [&login, &fast] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(decl, pass_checks());
        let found = [Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
        settings.set_agent(&decl.id, true, &found).unwrap();
    }
    let sessions = Sessions::open(&s1, settings.clone()).unwrap();
    let created = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "login".into(), model: None, level: None, text: "old goal".into(), swarm: None, goal: true, permission: Default::default(), automation: None, remote: false }).unwrap();
    let start = Instant::now();
    loop {
        let m = sessions.list().into_iter().find(|m| m.id == created.id).unwrap();
        if m.retry_at.is_some() {
            break;
        }
        assert!(start.elapsed() < WAIT, "session never entered retrying state");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Replace Goal during retry wait and snapshot disk immediately WITHOUT yielding (before supervise/finish runs).
    let replaced = sessions.set_goal(&created.id, true, true, None).unwrap();
    assert!(replaced.retry_at.is_none());
    let src = s1.join(&created.id);
    let dst = s2.join(&created.id);
    fs::create_dir_all(&dst).unwrap();
    for name in ["session.json", "main.jsonl"] {
        fs::copy(src.join(name), dst.join(name)).unwrap();
    }
    // Swap agent to `fast` in the restarted copy so a bogus auto-Continue would visibly execute and produce text.
    let mut snap: Value = serde_json::from_str(&fs::read_to_string(dst.join("session.json")).unwrap()).unwrap();
    assert_eq!(snap["status"], "waiting", "cancelled retry replace must commit status=waiting to disk immediately: {snap}");
    assert_eq!(snap["brief"], "replace");
    assert!(snap.get("pending").is_none());
    snap["agent"] = json!("fast");
    fs::write(dst.join("session.json"), serde_json::to_vec_pretty(&snap).unwrap()).unwrap();

    let reopened = Sessions::open(&s2, settings).unwrap();
    reopened.resume();
    tokio::time::sleep(Duration::from_millis(250)).await;
    let m2 = reopened.list().into_iter().find(|m| m.id == created.id).unwrap();
    assert_eq!(m2.status, Status::Waiting, "restarted replaced session must wait for user input, not auto-Continue");
    assert!(m2.retry_at.is_none());
    let evs_before = ely::store::read(&reopened.thread_path(&created.id, "main").unwrap(), 0, usize::MAX).unwrap();
    assert!(evs_before.iter().all(|e| !matches!(&e.kind, Kind::User { text, .. } if text == "Continue")), "unexpected auto-Continue: {evs_before:?}");

    // Sending a fresh user message after restart delivers goal_replace.md cleanly.
    reopened.send(&created.id, "brand new goal".into(), Vec::new(), false).unwrap();
    let t0 = Instant::now();
    loop {
        let m = reopened.list().into_iter().find(|m| m.id == created.id).unwrap();
        if m.status == Status::Stuck {
            break;
        }
        assert!(t0.elapsed() < WAIT, "fresh goal never settled");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let texts: Vec<String> = ely::store::read(&reopened.thread_path(&created.id, "main").unwrap(), 0, usize::MAX)
        .unwrap()
        .into_iter()
        .filter_map(|e| if let Kind::Text { text } = e.kind { Some(text) } else { None })
        .collect();
    assert!(texts[0].contains("The previous Goal has been replaced."), "replace brief lost across crash: {texts:?}");

    sessions.delete(&created.id).await.unwrap();
    reopened.delete(&created.id).await.unwrap();
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn retry_wait_off_then_on_and_stop_never_resurrect_running_on_disk() {
    use std::future::Future;
    let dir = workdir("goal-stopping-disk");
    let (s1, s2, s3, work1, work2) = (dir.join("s1"), dir.join("s2"), dir.join("s3"), dir.join("w1"), dir.join("w2"));
    for d in [&work1, &work2] {
        fs::create_dir_all(d).unwrap();
    }
    let mut settings = Settings::load(&dir).unwrap();
    let login = stub_decl("login", vec!["--login".into()]);
    let fast = stub_decl("fast", Vec::new());
    let slow = stub_decl("slow", vec!["--delay".into(), "2".into()]);
    for decl in [&login, &fast, &slow] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(decl, pass_checks());
        let found = [Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
        settings.set_agent(&decl.id, true, &found).unwrap();
    }
    settings.add_model("login", "m2").unwrap();
    let sessions = Sessions::open(&s1, settings.clone()).unwrap();

    // Case 1: retry wait -> set_goal(off) -> set_goal(on) -> set_config WITHOUT yielding must keep disk at Waiting/no pending.
    let c1 = sessions.create(New { attach: Vec::new(), dir: work1, agent: "login".into(), model: None, level: None, text: "old".into(), swarm: None, goal: true, permission: Default::default(), automation: None, remote: false }).unwrap();
    let t0 = Instant::now();
    loop {
        if sessions.list().into_iter().any(|m| m.id == c1.id && m.retry_at.is_some()) {
            break;
        }
        assert!(t0.elapsed() < WAIT, "c1 never entered retrying");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.set_goal(&c1.id, false, false, None).unwrap();
    sessions.set_goal(&c1.id, true, false, None).unwrap();
    sessions.set_config(&c1.id, Some("m2".into()), None, None).unwrap();
    let src1 = s1.join(&c1.id);
    let dst1 = s2.join(&c1.id);
    fs::create_dir_all(&dst1).unwrap();
    for name in ["session.json", "main.jsonl"] {
        fs::copy(src1.join(name), dst1.join(name)).unwrap();
    }
    let mut snap1: Value = serde_json::from_str(&fs::read_to_string(dst1.join("session.json")).unwrap()).unwrap();
    assert_eq!(snap1["status"], "waiting", "off->on->config while stopping must keep status=waiting on disk: {snap1}");
    assert_eq!(snap1["goal"], true);
    assert_eq!(snap1["brief"], "start");
    assert_eq!(snap1["model"], "m2");
    assert!(snap1.get("pending").is_none() && snap1.get("retry_at").is_none(), "{snap1}");
    snap1["agent"] = json!("fast");
    snap1["model"] = Value::Null;
    fs::write(dst1.join("session.json"), serde_json::to_vec_pretty(&snap1).unwrap()).unwrap();
    let re1 = Sessions::open(&s2, settings.clone()).unwrap();
    re1.resume();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let m1 = re1.list().into_iter().find(|m| m.id == c1.id).unwrap();
    assert_eq!(m1.status, Status::Waiting, "reopened off->on session must not auto-Continue");
    let evs1 = ely::store::read(&re1.thread_path(&c1.id, "main").unwrap(), 0, usize::MAX).unwrap();
    assert!(evs1.iter().all(|e| !matches!(&e.kind, Kind::User { text, .. } if text == "Continue")), "{evs1:?}");
    re1.delete(&c1.id).await.unwrap();

    // Case 2: normal stop() on a running Goal session commits Waiting/no pending to disk immediately before finish() completes.
    let c2 = sessions.create(New { attach: Vec::new(), dir: work2, agent: "slow".into(), model: None, level: None, text: "work".into(), swarm: None, goal: true, permission: Default::default(), automation: None, remote: false }).unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    let stop_fut = sessions.stop(&c2.id);
    tokio::pin!(stop_fut);
    assert!(std::future::poll_fn(|cx| std::task::Poll::Ready(stop_fut.as_mut().poll(cx).is_pending())).await);
    let src2 = s1.join(&c2.id);
    let dst2 = s3.join(&c2.id);
    fs::create_dir_all(&dst2).unwrap();
    for name in ["session.json", "main.jsonl"] {
        fs::copy(src2.join(name), dst2.join(name)).unwrap();
    }
    let snap2: Value = serde_json::from_str(&fs::read_to_string(dst2.join("session.json")).unwrap()).unwrap();
    assert_eq!(snap2["status"], "waiting", "stop() must commit status=waiting immediately before finish: {snap2}");
    assert!(snap2.get("pending").is_none(), "{snap2}");
    stop_fut.await.unwrap();
    let re2 = Sessions::open(&s3, settings).unwrap();
    re2.resume();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let m2 = re2.list().into_iter().find(|m| m.id == c2.id).unwrap();
    assert_eq!(m2.status, Status::Waiting, "stopped Goal session must not resume after restart");
    re2.delete(&c2.id).await.unwrap();

    sessions.delete(&c1.id).await.unwrap();
    sessions.delete(&c2.id).await.unwrap();
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn goal_stops_at_its_turn_or_token_limit() {
    let dir = workdir("goal-limit");
    let (data, load, work_a, work_b) = (dir.join("data"), dir.join("load"), dir.join("work-a"), dir.join("work-b"));
    for d in [&load, &work_a, &work_b] {
        fs::create_dir_all(d).unwrap();
    }
    seed_agent(&data, stub_decl("tasker", tasker_args(&dir, &load)));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let a = client.ok("session.create", json!({"dir": work_a, "agent": "tasker", "text": "hi"})).await;
    let sid_a = a["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid_a, "waiting").await;
    let zero = client.err("session.goal", json!({"session": &sid_a, "on": true, "limit": {"turns": 0}})).await;
    assert_eq!(zero["kind"], "bad_request", "{zero}");
    let on = client.ok("session.goal", json!({"session": &sid_a, "on": true, "limit": {"turns": 5}})).await;
    assert_eq!(on["limit"], json!({"turns": 5}));
    let changed = client.ok("session.goal", json!({"session": &sid_a, "on": true, "limit": {"turns": 3}})).await;
    assert_eq!((changed["goal"].clone(), changed["limit"].clone()), (json!(true), json!({"turns": 3})));
    client.ok("session.send", json!({"session": &sid_a, "text": "work"})).await;
    let stuck = client.wait_status(&sid_a, "stuck").await;
    let events = client.events(&sid_a).await;
    let users = events.iter().filter(|e| e["type"] == "user").count();
    let error = events.iter().rev().find(|e| e["type"] == "error").unwrap().clone();

    let b = client.ok("session.create", json!({"dir": work_b, "agent": "tasker", "text": "hi"})).await;
    let sid_b = b["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid_b, "waiting").await;
    client.ok("session.goal", json!({"session": &sid_b, "on": true, "limit": {"tokens": 1}})).await;
    client.ok("session.send", json!({"session": &sid_b, "text": "work"})).await;
    let spent = client.wait_status(&sid_b, "stuck").await;
    let b_error = client.events(&sid_b).await.into_iter().rev().find(|e| e["type"] == "error").unwrap();
    let cleared = client.ok("session.goal", json!({"session": &sid_b, "on": true, "limit": {}})).await;

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();

    assert_eq!((error["kind"].as_str(), error["message"].as_str()), (Some("goal_limit"), Some("Goal limit of 3 turns reached")));
    assert_eq!(users, 4, "the first message, the Goal message and 2 Continues: {events:?}");
    assert!(stuck["progress"]["open"].as_u64().unwrap() > 0, "{stuck}");
    assert_eq!(spent["attention"], "failed");
    assert_eq!(b_error["kind"], "goal_limit", "{b_error}");
    assert!(cleared["limit"].is_null(), "an empty limit clears it: {cleared}");
}

#[tokio::test]
async fn a_goal_turn_resumed_past_its_limit_is_held_back() {
    let dir = workdir("goal-limit-resume");
    let (root, work) = (dir.join("sessions"), dir.join("work"));
    fs::create_dir_all(&work).unwrap();
    let mut settings = Settings::load(&dir).unwrap();
    let fast = stub_decl("fast", Vec::new());
    settings.add_custom(fast.clone()).unwrap();
    settings.set_checks(&fast, pass_checks());
    settings.set_agent("fast", true, &[Found { id: "fast".into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    let sessions = Sessions::open(&root, settings.clone()).unwrap();
    let created = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "fast".into(), model: None, level: None, text: "hi".into(), swarm: None, goal: false, permission: Default::default(), automation: None, remote: false }).unwrap();
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == created.id).unwrap().status == Status::Running {
        assert!(start.elapsed() < WAIT, "first turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(sessions);
    let path = root.join(&created.id).join("session.json");
    let mut snap: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    for (key, value) in [("goal", json!(true)), ("resume", json!(true)), ("status", json!("running")), ("limit", json!({"turns": 1})), ("goal_turns", json!(1)), ("idle", json!(2))] {
        snap[key] = value;
    }
    snap.as_object_mut().unwrap().remove("acp");
    fs::write(&path, serde_json::to_vec_pretty(&snap).unwrap()).unwrap();
    let thread = root.join(&created.id).join("main.jsonl");
    let texts_before = ely::store::read(&thread, 0, usize::MAX).unwrap().iter().filter(|e| matches!(e.kind, Kind::Text { .. })).count();

    let reopened = Sessions::open(&root, settings).unwrap();
    reopened.resume();
    let t0 = Instant::now();
    let held = loop {
        let m = reopened.list().into_iter().find(|m| m.id == created.id).unwrap();
        if m.status == Status::Stuck {
            break m;
        }
        assert!(t0.elapsed() < WAIT, "resumed Goal never stopped at its limit");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let events = ely::store::read(&thread, 0, usize::MAX).unwrap();
    reopened.set_goal(&created.id, true, false, Some(ely::protocol::GoalLimit { turns: Some(3), tokens: None })).unwrap();
    reopened.send(&created.id, "more".into(), Vec::new(), false).unwrap();
    let t1 = Instant::now();
    while reopened.list().into_iter().find(|m| m.id == created.id).unwrap().status != Status::Stuck {
        assert!(t1.elapsed() < WAIT, "raised limit never reached: {:?} {:?}", reopened.list(), ely::store::read(&thread, 0, usize::MAX).unwrap());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let after = ely::store::read(&thread, events.len() as u64 + 1, usize::MAX).unwrap();
    reopened.delete(&created.id).await.unwrap();
    fs::remove_dir_all(&dir).unwrap();

    assert_eq!(events.iter().filter(|e| matches!(e.kind, Kind::Text { .. })).count(), texts_before, "the held turn sent no prompt: {events:?}");
    assert_eq!(events.iter().filter(|e| matches!(e.kind, Kind::Error { kind: Some(ely::protocol::ErrorKind::GoalLimit), .. })).count(), 1, "{events:?}");
    assert_eq!(events.iter().filter(|e| matches!(e.kind, Kind::Error { .. })).count(), 1, "only the limit, no no_progress and no failed prompt: {events:?}");
    assert_eq!(held.attention, Some(ely::session::Attention::Failed));
    assert_eq!(after.iter().filter(|e| matches!(e.kind, Kind::Text { .. })).count(), 2, "the held turn took no count, so the user turn and one Continue fit in 3: {after:?}");
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64
}

/// Copies the session's files to `root` with `edit` applied to its session.json and opens them there as a restarted Core would.
fn restart(from: &Path, root: &Path, id: &str, settings: &Settings, edit: impl FnOnce(&mut Value)) -> Arc<Sessions> {
    fs::create_dir_all(root.join(id)).unwrap();
    for name in ["session.json", "main.jsonl"] {
        fs::copy(from.join(id).join(name), root.join(id).join(name)).unwrap();
    }
    let mut snap: Value = serde_json::from_str(&fs::read_to_string(root.join(id).join("session.json")).unwrap()).unwrap();
    edit(&mut snap);
    fs::write(root.join(id).join("session.json"), serde_json::to_vec_pretty(&snap).unwrap()).unwrap();
    let sessions = Sessions::open(root, settings.clone()).unwrap();
    sessions.resume();
    sessions
}

async fn until(sessions: &Sessions, id: &str, what: &str, want: impl Fn(&ely::session::Meta) -> bool) -> ely::session::Meta {
    let t0 = Instant::now();
    loop {
        let m = sessions.list().into_iter().find(|m| m.id == id).unwrap();
        if want(&m) {
            return m;
        }
        assert!(t0.elapsed() < WAIT, "{what}: {m:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// T114 (A75, acceptance 34, 54): a Goal turn that hits a usage limit (before a login message) waits for the reset its error names (30 minutes when none) without spending a failure retry, holds queued messages, keeps waiting across a restart and wakes at its moment, yields to Goal's own limit (noted, queue sent), sends the queue and turns stuck after 24 hours of limits, and the retry sends the turn again behind the retry note.
#[tokio::test]
async fn t114_goal_waits_out_a_usage_limit_across_a_restart_and_retries_behind_the_note() {
    let dir = workdir("goal-usage-limit");
    let (work, limit, state, log) = (dir.join("work"), dir.join("limit"), dir.join("state"), dir.join("log"));
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&state).unwrap();
    let reset = unix_ms() / 1000 + 3600;
    fs::write(&limit, format!("You've hit your usage limit|{reset}")).unwrap();
    let mut settings = Settings::load(&dir).unwrap();
    let capped = stub_decl("capped", vec!["--limit-file".into(), limit.display().to_string(), "--load".into(), state.display().to_string(), "--log".into(), log.display().to_string()]);
    settings.add_custom(capped.clone()).unwrap();
    settings.set_checks(&capped, pass_checks());
    settings.set_agent("capped", true, &[Found { id: "capped".into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    let first = dir.join("s1");
    let sessions = Sessions::open(&first, settings.clone()).unwrap();
    let id = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "capped".into(), model: None, level: None, text: "build it".into(), swarm: None, goal: true, permission: Default::default(), automation: None, remote: false }).unwrap().id;
    let waiting = until(&sessions, &id, "never waited out the limit", |m| m.retry_at.is_some()).await;
    sessions.send(&id, "later".into(), Vec::new(), false).unwrap();
    let held = until(&sessions, &id, "the message never queued", |m| m.queue.len() == 1).await;
    let disk: Value = serde_json::from_str(&fs::read_to_string(first.join(&id).join("session.json")).unwrap()).unwrap();

    fs::remove_file(&limit).unwrap();
    let restarted = restart(&first, &dir.join("s2"), &id, &settings, |_| {});
    let resumed = until(&restarted, &id, "the restart never resumed the wait", |m| m.status == Status::Running).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let still = restarted.list().into_iter().find(|m| m.id == id).unwrap();
    let early = match fs::read_to_string(&log) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        read => read.unwrap(),
    };

    fs::write(&limit, "Rate limit exceeded").unwrap();
    let unknown = restart(&first, &dir.join("s3"), &id, &settings, |s| s["retry_at"] = json!(1));
    let before = unix_ms();
    let half_hour = until(&unknown, &id, "a limit without a reset never waited", |m| m.retry_at.is_some_and(|at| at > before + 60_000)).await;

    fs::write(&limit, "Rate limit reached. Please log in for a higher limit. Try again in 2 hours\n").unwrap();
    let mixed = restart(&first, &dir.join("s7"), &id, &settings, |s| s["retry_at"] = json!(1));
    let before_mixed = unix_ms();
    let two_hours = until(&mixed, &id, "a limit naming a login never waited", |m| m.retry_at.is_some_and(|at| at > before_mixed + 60_000)).await;

    let fourth = restart(&first, &dir.join("s8"), &id, &settings, |s| {
        s["retry_at"] = json!(1);
        s["limit"] = json!({"turns": 4});
        (s["goal_turns"], s["failures"], s["queue"]) = (json!(3), json!(3), json!([]));
    });
    let at_fourth = until(&fourth, &id, "the fourth turn's limit never settled", |m| m.status != Status::Running).await;
    let fourth_events = ely::store::read(&fourth.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap();

    let capped_goal = restart(&first, &dir.join("s6"), &id, &settings, |s| {
        s["retry_at"] = json!(1);
        s["limit"] = json!({"turns": 1});
        s["goal_turns"] = json!(0);
    });
    let at_cap = until(&capped_goal, &id, "Goal at its own limit kept the queued message", |m| m.queue.is_empty() && m.status != Status::Running).await;

    let day = restart(&first, &dir.join("s4"), &id, &settings, |s| {
        s["retry_at"] = json!(1);
        s["limited"] = json!(unix_ms() - 25 * 3600 * 1000);
        s["limit"] = json!({"turns": 2});
        s["goal_turns"] = json!(1);
    });
    let stuck = until(&day, &id, "24 hours of limits never sent the queue and turned stuck", |m| m.status == Status::Stuck && m.queue.is_empty()).await;

    fs::remove_file(&limit).unwrap();
    let wake = unix_ms() + 3000;
    let retried = restart(&first, &dir.join("s5"), &id, &settings, |s| s["retry_at"] = json!(wake));
    until(&retried, &id, "the restarted wait never woke", |m| m.retry_at.is_none()).await;
    let woke = unix_ms();
    until(&retried, &id, "the retry and the queued message never ran", |m| m.queue.is_empty() && m.status != Status::Running || m.status == Status::Stuck).await;
    retried.set_goal(&id, false, false, None).unwrap();
    let events = ely::store::read(&retried.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap();
    for s in [&sessions, &restarted, &unknown, &mixed, &fourth, &capped_goal, &day, &retried] {
        s.delete(&id).await.unwrap();
    }
    fs::remove_dir_all(&dir).unwrap();

    assert!(waiting.status == Status::Running && waiting.retry_at.is_some_and(|at| at.abs_diff(reset * 1000) < 1_000), "the wait ends at the reset the error names: {waiting:?}");
    assert!(disk["limited"].is_u64() && disk.get("failures").is_none(), "a usage limit spends no failure retry: {disk}");
    assert_eq!(held.retry_at, waiting.retry_at, "a message sent during the wait queues and does not end it");
    assert!(resumed.retry_at.is_some_and(|at| at.abs_diff(reset * 1000) < 2_000) && still.status == Status::Running && still.queue.len() == 1, "the restart waits on: {still:?}");
    assert!(still.retry_at == resumed.retry_at && !early.contains("start"), "nothing is sent before the reset, though the agent would answer: {early:?}");
    assert!(woke >= wake - 100 && woke < wake + 5_000, "the restarted wait wakes at its moment: woke {woke}, due {wake}");
    assert!(two_hours.retry_at.is_some_and(|at| at.abs_diff(before_mixed + 2 * 3_600_000) < 60_000), "a limit error that also asks to log in waits for its reset: {two_hours:?}");
    let noted = fourth_events.iter().any(|e| matches!(&e.kind, Kind::Error { kind: Some(ely::protocol::ErrorKind::GoalLimit), .. }));
    assert!(at_fourth.status == Status::Stuck && at_fourth.retry_at.is_none() && noted, "a limit on Goal's last allowed turn notes the Goal limit: {at_fourth:?}");
    assert!(half_hour.retry_at.is_some_and(|at| at.abs_diff(before + 30 * 60_000) < 60_000), "{half_hour:?}");
    assert_eq!((at_cap.status, at_cap.retry_at), (Status::Stuck, None), "Goal at its limit skips the usage-limit wait and sends the queue: {at_cap:?}");
    assert_eq!((stuck.retry_at, stuck.attention), (None, Some(ely::session::Attention::Failed)));
    let texts: Vec<&str> = events.iter().filter_map(|e| match &e.kind { Kind::Text { text } => Some(text.as_str()), _ => None }).collect();
    let note = include_str!("../src/retry.md").trim_end();
    assert!(texts.first().is_some_and(|t| t.starts_with(&format!("stub: {note}\n\nbuild it"))), "the retry sends the turn again behind the note: {texts:?}");
    assert!(texts.get(1).is_some_and(|t| t.starts_with("stub: later")), "the queued message goes after the retry: {texts:?}");
}

/// T206: `ely tasks` run by a session's agent inside a folder where another Goal session runs registers the checklist with the agent's own session; one whose session no longer runs registers it nowhere.
#[tokio::test(flavor = "multi_thread")]
async fn a_checklist_goes_to_the_session_whose_agent_registers_it() {
    let dir = workdir("goal-nested");
    let (data, work) = (dir.join("data"), dir.join("work"));
    let sub = work.join("sub");
    fs::create_dir_all(&sub).unwrap();
    let script = dir.join(if cfg!(windows) { "tasks.cmd" } else { "tasks.sh" });
    let body = if cfg!(windows) { format!("@cd sub && \"{ELY}\" tasks ..\\TASKS.md\r\n") } else { format!("#!/bin/sh\ncd sub && exec '{ELY}' tasks ../TASKS.md\n") };
    common::write_exec(&script, &body);
    seed_agent(&data, stub_decl("slow", vec!["--ack".into(), "--slow".into(), "60".into()]));
    seed_agent(&data, stub_decl("outer", vec!["--tasks".into(), script.to_string_lossy().into_owned(), "--home".into(), dir.to_string_lossy().into_owned()]));
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    let inner = client.ok("session.create", json!({"dir": &sub, "agent": "slow", "text": "SLOW inner", "goal": true})).await["id"].as_str().unwrap().to_owned();
    client.prompted(&inner).await;
    let outer = client.ok("session.create", json!({"dir": &work, "agent": "outer", "text": "go", "goal": true})).await["id"].as_str().unwrap().to_owned();
    let start = Instant::now();
    let (own, other) = loop {
        let all = client.ok("sessions.list", json!({})).await["sessions"].clone();
        let of = |id: &str| all.as_array().unwrap().iter().find(|s| s["id"] == id).unwrap().clone();
        if of(&outer)["status"] != "running" {
            break (of(&outer), of(&inner));
        }
        assert!(start.elapsed() < Duration::from_secs(50), "the outer session never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let late = Command::new(ELY).env("ELY_SESSION", &outer).args(["tasks", "../TASKS.md"]).current_dir(&sub).env("HOME", &dir).env("USERPROFILE", &dir).output().unwrap();
    let after = client.ok("sessions.list", json!({})).await["sessions"].as_array().unwrap().iter().find(|s| s["id"] == inner.as_str()).unwrap().clone();
    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!((&other["status"], &after["status"]), (&json!("running"), &json!("running")), "the inner session runs throughout");
    assert!(own["tasks"].as_str().is_some_and(|t| t.ends_with("TASKS.md")) && own["status"] == "done", "{own}");
    assert!(other["tasks"].is_null() && after["tasks"].is_null(), "registered with the inner session: {after}");
    assert!(!late.status.success(), "{late:?}");
}

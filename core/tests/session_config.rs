mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{Checks, ITEMS, Outcome};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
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

fn seed_agent(data: &Path, decl: Decl, models: &[&str]) {
    fs::create_dir_all(data).unwrap();
    let mut settings = Settings::load(data).unwrap();
    let id = decl.id.clone();
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, pass_checks());
    let found = [Found { id: id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
    settings.set_agent(&id, true, &found).unwrap();
    for m in models {
        settings.add_model(&id, m).unwrap();
        settings.set_model(&id, m, true, &[]).unwrap();
    }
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

async fn wait_for_file(path: &Path) {
    let start = Instant::now();
    while !path.exists() {
        assert!(start.elapsed() < WAIT, "file {} never appeared", path.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_cache_entry(data: &Path, agent_id: &str, pred: impl Fn(&Value) -> bool) -> Value {
    let path = data.join("catalog-cache.json");
    let start = Instant::now();
    let mut last = Value::Null;
    loop {
        if let Ok(raw) = fs::read_to_string(&path)
            && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
            && let Some(entry) = parsed["entries"].get(agent_id)
        {
            if pred(entry) {
                return entry.clone();
            }
            last = entry.clone();
        }
        assert!(start.elapsed() < Duration::from_secs(5), "catalog-cache.json for {agent_id} did not satisfy predicate; last={last}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn write_stub_wrapper(bin: &Path, name: &str, version: &str, models_spec: &str) -> PathBuf {
    fs::create_dir_all(bin).unwrap();
    #[cfg(windows)]
    let path = {
        let p = bin.join(format!("{name}.cmd"));
        let body = format!(
            "@echo off\r\nif \"%~1\"==\"--version\" (\r\n  echo {version}\r\n  exit /b 0\r\n)\r\n\"{STUB}\" --config-models \"{models_spec}\" --report-config %*\r\n"
        );
        fs::write(&p, body).unwrap();
        p
    };
    #[cfg(unix)]
    let path = {
        let p = bin.join(name);
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo {version}\n  exit 0\nfi\nexec \"{STUB}\" --config-models \"{models_spec}\" --report-config \"$@\"\n"
        );
        common::write_exec(&p, &body);
        p
    };
    path
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    next: u64,
    pushes: Vec<Value>,
    joined: std::collections::VecDeque<Value>,
}

impl Client {
    async fn connect(port: u16) -> Self {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
        let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        let mut client = Self { ws, next: 0, pushes: Vec::new(), joined: Default::default() };
        assert_eq!(client.frame().await, json!({"type": "hello", "version": ely::protocol::VERSION}));
        client
    }

    /// The next frame; events pushed together are given one by one, as single pushes.
    async fn frame(&mut self) -> Value {
        loop {
            if let Some(frame) = self.joined.pop_front() {
                return frame;
            }
            let msg = tokio::time::timeout(WAIT, self.ws.next()).await.expect("frame in time").expect("socket open").unwrap();
            if let Message::Text(text) = msg {
                self.joined.extend(common::singles(serde_json::from_str(&text).unwrap()));
            }
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        let payload = json!({"id": id, "method": method, "params": params});
        self.ws.send(Message::Text(payload.to_string().into())).await.unwrap();
        loop {
            let frame = self.frame().await;
            if frame["id"] == json!(id) {
                return frame;
            }
            self.pushes.push(frame);
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        let frame = self.call(method, params).await;
        assert_eq!(frame["type"], json!("reply"), "expected reply for {method}, got {frame}");
        frame["reply"]["result"].clone()
    }

    async fn fail(&mut self, method: &str, params: Value) -> Value {
        let frame = self.call(method, params).await;
        assert_eq!(frame["type"], json!("fail"), "expected fail for {method}, got {frame}");
        frame["error"].clone()
    }

    async fn send_and_wait(&mut self, session: &str, text: &str, want: &str) {
        self.pushes.clear();
        self.ok("session.send", json!({"session": session, "text": text})).await;
        // Drops the pushes up to `running`, stale ones of before the turn; what follows stays, as a short turn may end before the reply to its send.
        let running = loop {
            if let Some(i) = self.pushes.iter().position(|f| f["type"] == "session" && f["id"] == session && f["session"]["status"] == "running") {
                break i;
            }
            let frame = self.frame().await;
            self.pushes.push(frame);
        };
        self.pushes.drain(..=running);
        self.wait_status(session, want).await;
    }

    async fn wait_status(&mut self, session: &str, want: &str) -> Value {
        let start = Instant::now();
        loop {
            if let Some(i) = self.pushes.iter().position(|f| f["type"] == "session" && f["id"] == session && f["session"]["status"] == want) {
                return self.pushes.remove(i);
            }
            assert!(start.elapsed() < WAIT, "session {session} never reached status {want}");
            let frame = self.frame().await;
            if frame["type"] == "session" && frame["id"] == session && frame["session"]["status"] == want {
                return frame;
            }
            self.pushes.push(frame);
        }
    }

    async fn wait_text(&mut self, session: &str, needle: &str) {
        let start = Instant::now();
        loop {
            if self.pushes.iter().any(|f| {
                f["type"] == "event"
                    && f["session"] == session
                    && f["event"]["type"] == "text"
                    && f["event"]["text"].as_str().is_some_and(|t| t.contains(needle))
            }) {
                return;
            }
            assert!(start.elapsed() < WAIT, "never saw text containing {needle:?}");
            let frame = self.frame().await;
            self.pushes.push(frame);
        }
    }

    async fn texts(&mut self, session: &str) -> Vec<String> {
        let events = self.ok("thread.read", json!({"session": session, "thread": "main"})).await;
        events
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["type"] == "text")
            .map(|e| e["text"].as_str().unwrap().to_owned())
            .collect()
    }
}

#[tokio::test]
async fn mid_session_config_switches_hot_model_and_level_resets_default_and_rejects_invalid() {
    let dir = workdir("cfg-hot");
    let data = dir.join("data");
    let work = dir.join("work");
    fs::create_dir_all(&work).unwrap();
    let args = vec!["--config-models".into(), "m1,m2".into(), "--report-config".into()];
    seed_agent(&data, stub_decl("cfg", args), &["m1", "m2"]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let created = client
        .ok("session.create", json!({"dir": work, "agent": "cfg", "model": "m1", "level": "low", "text": "turn1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await, vec!["stub: turn1 [cfg: m1/low]"]);

    // Rejects unknown/disabled model, blank values, and unknown session without mutating state.
    let err = client.fail("session.config", json!({"session": &sid, "model": "disabled-m", "level": null})).await;
    assert_eq!(err["kind"], json!("model_disabled"));
    let err = client.fail("session.config", json!({"session": &sid, "model": "m1", "level": "   "})).await;
    assert_eq!(err["kind"], json!("bad_request"));
    let err = client.fail("session.config", json!({"session": "missing", "model": "m1"})).await;
    assert_eq!(err["kind"], json!("session_not_found"));

    // Level-only switch on same hot agent returns updated Session with strictly higher monotonic `rev`.
    let r1 = client.ok("session.config", json!({"session": &sid, "model": "m1", "level": "high"})).await;
    assert_eq!((&r1["model"], &r1["level"]), (&json!("m1"), &json!("high")));
    let rev1 = r1["rev"].as_u64().expect("session.config reply carries rev");
    client.send_and_wait(&sid, "turn2", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: turn2 [cfg: m1/high]");

    // Model switch with cleared level restores default level (medium) on hot agent, bumps rev, and persists.
    let r2 = client.ok("session.config", json!({"session": &sid, "model": "m2", "level": null})).await;
    assert_eq!(r2["model"], json!("m2"));
    assert!(r2.get("level").is_none() || r2["level"].is_null());
    assert!(r2["rev"].as_u64().expect("rev") > rev1);
    let list = client.ok("sessions.list", json!({})).await["sessions"].clone();
    let meta = list.as_array().unwrap().iter().find(|s| s["id"] == sid).unwrap();
    assert_eq!(meta["model"], json!("m2"));
    assert!(meta.get("level").is_none() || meta["level"].is_null());
    assert_eq!(meta["rev"], r2["rev"]);

    client.send_and_wait(&sid, "turn3", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: turn3 [cfg: m2/medium]");

    // Set level on m2, then reset level back to default (null) on same model.
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "low"})).await;
    client.send_and_wait(&sid, "turn4", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: turn4 [cfg: m2/low]");

    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": null})).await;
    client.send_and_wait(&sid, "turn5", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: turn5 [cfg: m2/medium]");

    // Backfilled catalog-cache.json records m2 as current and populates levels_by_model["m2"].
    let entry = wait_cache_entry(&data, "cfg", |e| {
        e["current"] == json!("m2") && e["levels_by_model"]["m2"].as_array().is_some_and(|lv| lv.len() == 3)
    })
    .await;
    assert_eq!(entry["current"], json!("m2"));
    let m2_ids: Vec<&str> = entry["levels_by_model"]["m2"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert_eq!(m2_ids, vec!["low", "medium", "high"]);

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn per_model_default_levels_and_unrestorable_default_rejection() {
    let dir = workdir("cfg-defaults");
    let data = dir.join("data");
    let work = dir.join("work");
    let load_dir = dir.join("load");
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&load_dir).unwrap();

    // Part A: each model has a distinct default level (`m1: medium`, `m2: low` without medium, `m3: low` with medium).
    let args = vec!["--config-models".into(), "m1:medium|low|high,m2:low|high,m3:low|medium|high".into(), "--report-config".into()];
    seed_agent(&data, stub_decl("cfg", args), &["m1", "m2", "m3"]);

    // Part B: sticky loadable agent whose `session/load` restores last override `m1/high` and `set_config(model, m1)` keeps `high`.
    let load_args = vec![
        "--load".into(),
        load_dir.to_string_lossy().into_owned(),
        "--sticky-level".into(),
        "--config-models".into(),
        "m1:medium|low|high".into(),
        "--report-config".into(),
    ];
    seed_agent(&data, stub_decl("sticky", load_args), &["m1"]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let created = client
        .ok("session.create", json!({"dir": work, "agent": "cfg", "model": "m1", "level": null, "text": "t1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: t1 [cfg: m1/medium]");

    // Switch to m2/high, then reset to default (null): must restore m2's own default `low` (never skip because m1's `medium` is absent).
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "high"})).await;
    client.send_and_wait(&sid, "t2", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: t2 [cfg: m2/high]");

    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": null})).await;
    client.send_and_wait(&sid, "t3", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: t3 [cfg: m2/low]");

    // Switch to m3/high (m3 also accepts `medium`), then reset to default: must restore m3's own `low`, not m1's `medium`.
    client.ok("session.config", json!({"session": &sid, "model": "m3", "level": "high"})).await;
    client.send_and_wait(&sid, "t4", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: t4 [cfg: m3/high]");

    client.ok("session.config", json!({"session": &sid, "model": "m3", "level": null})).await;
    client.send_and_wait(&sid, "t5", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: t5 [cfg: m3/low]");

    // Part B: create on `sticky` with explicit `level: high`, restart Core, clear `level` to `null` while cold, and verify cold `session/load` resets to `m1/medium`.
    let work_b = dir.join("work-b");
    fs::create_dir_all(&work_b).unwrap();
    let created_b = client
        .ok("session.create", json!({"dir": work_b, "agent": "sticky", "model": "m1", "level": "high", "text": "b1"}))
        .await;
    let sid_b = created_b["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid_b, "waiting").await;
    assert_eq!(client.texts(&sid_b).await.last().unwrap(), "stub: b1 [cfg: m1/high]");

    stop_core(client, handle, weak).await;
    let (port2, handle2, weak2) = start_core(&dir).await;
    let mut client2 = Client::connect(port2).await;

    client2.ok("session.config", json!({"session": &sid_b, "model": "m1", "level": null})).await;
    client2.send_and_wait(&sid_b, "b2-cold-default", "waiting").await;
    let b2 = client2.texts(&sid_b).await.pop().unwrap();
    assert!(b2.contains("b2-cold-default") && b2.contains("[cfg: m1/medium]"), "cold clear must restore persisted default medium, got: {b2}");

    // Part C: simulate a legacy pre-T60a session without persisted `default_levels` on `m1/high`: hot reset to null must fail with `config_rejected`.
    client2.ok("session.config", json!({"session": &sid_b, "model": "m1", "level": "high"})).await;
    client2.send_and_wait(&sid_b, "b3-high", "waiting").await;
    assert!(client2.texts(&sid_b).await.last().unwrap().contains("[cfg: m1/high]"));
    stop_core(client2, handle2, weak2).await;

    let meta_path = data.join("sessions").join(&sid_b).join("session.json");
    let mut stored: Value = serde_json::from_str(&fs::read_to_string(&meta_path).unwrap()).unwrap();
    stored.as_object_mut().unwrap().remove("default_levels");
    fs::write(&meta_path, serde_json::to_vec_pretty(&stored).unwrap()).unwrap();

    let (port3, handle3, weak3) = start_core(&dir).await;
    let mut client3 = Client::connect(port3).await;
    client3.send_and_wait(&sid_b, "b4-hot-legacy", "waiting").await;
    assert!(client3.texts(&sid_b).await.last().unwrap().contains("[cfg: m1/high]"));
    client3.ok("session.config", json!({"session": &sid_b, "model": "m1", "level": null})).await;
    client3.send_and_wait(&sid_b, "must-not-run-default", "stuck").await;
    let events = client3.ok("thread.read", json!({"session": &sid_b, "thread": "main"})).await;
    let arr = events.as_array().unwrap();
    assert!(!arr.iter().any(|e| e["type"] == "text" && e["text"].as_str().is_some_and(|t| t.contains("must-not-run-default"))));
    assert!(arr.iter().any(|e| e["type"] == "error" && e["kind"] == json!("config_rejected")));
    stop_core(client3, handle3, weak3).await;

    // Part D (T60a): the same legacy session with its `high` override, cleared while cold, is refused instead of loading with `high` kept.
    let mut stored: Value = serde_json::from_str(&fs::read_to_string(&meta_path).unwrap()).unwrap();
    stored.as_object_mut().unwrap().remove("default_levels");
    stored["level"] = json!("high");
    fs::write(&meta_path, serde_json::to_vec_pretty(&stored).unwrap()).unwrap();
    let (port4, handle4, weak4) = start_core(&dir).await;
    let mut client4 = Client::connect(port4).await;
    let refused = client4.fail("session.config", json!({"session": &sid_b, "model": "m1", "level": null})).await;
    assert_eq!(refused["kind"], json!("config_rejected"), "{refused}");
    stop_core(client4, handle4, weak4).await;
    fs::remove_dir_all(&dir).unwrap();
}

/// T60a: a cold switch away from an explicit level, on a sticky and a resetting agent, records the new model's default, so a later clear restores it instead of keeping the override or being refused; picking another model with no level, as the composer does, lands on its default.
#[tokio::test]
async fn a_cold_switch_away_from_an_override_learns_the_new_models_default() {
    for (name, sticky, models, want) in [("sticky", true, "m1:medium|high,m4:medium|high", "m4/medium"), ("plain", false, "m1:medium|high,m4:high|low", "m4/high")] {
        let dir = workdir(&format!("cfg-leave-{name}"));
        let (data, work, picked, load_dir) = (dir.join("data"), dir.join("work"), dir.join("picked"), dir.join("load"));
        for d in [&work, &picked, &load_dir] {
            fs::create_dir_all(d).unwrap();
        }
        let mut args: Vec<String> = vec!["--load".into(), load_dir.to_string_lossy().into_owned(), "--config-models".into(), models.into(), "--report-config".into()];
        if sticky {
            args.push("--sticky-level".into());
        }
        seed_agent(&data, stub_decl("leave", args), &["m1", "m4"]);
        let (port, handle, weak) = start_core(&dir).await;
        let mut client = Client::connect(port).await;
        let created = client.ok("session.create", json!({"dir": work, "agent": "leave", "model": "m1", "level": "high", "text": "l1"})).await;
        let sid = created["id"].as_str().unwrap().to_owned();
        client.wait_status(&sid, "waiting").await;
        let created = client.ok("session.create", json!({"dir": picked, "agent": "leave", "model": "m1", "level": "high", "text": "p1"})).await;
        let pid = created["id"].as_str().unwrap().to_owned();
        client.wait_status(&pid, "waiting").await;
        stop_core(client, handle, weak).await;
        let (port, handle, weak) = start_core(&dir).await;
        let mut client = Client::connect(port).await;
        client.ok("session.config", json!({"session": &pid, "model": "m4", "level": null})).await;
        client.send_and_wait(&pid, "p2", "waiting").await;
        let last = client.texts(&pid).await.pop().unwrap();
        assert!(last.ends_with(&format!("[cfg: {want}]")), "{name} composer pick: {last}");
        stop_core(client, handle, weak).await;
        let other = if sticky { "high" } else { "low" };
        for (step, level) in [("l2", Some(other)), ("l3", None)] {
            let (port, handle, weak) = start_core(&dir).await;
            let mut client = Client::connect(port).await;
            client.ok("session.config", json!({"session": &sid, "model": "m4", "level": level})).await;
            client.send_and_wait(&sid, step, "waiting").await;
            let last = client.texts(&sid).await.pop().unwrap();
            let expect = level.map_or(want.to_owned(), |l| format!("m4/{l}"));
            assert!(last.ends_with(&format!("[cfg: {expect}]")), "{name} {step}: {last}");
            stop_core(client, handle, weak).await;
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}

/// T60a: a cold switch to a model whose default level equals the current one records that default, so clearing a later override restores it.
#[tokio::test]
async fn cold_switch_to_a_model_with_the_same_default_level_records_it() {
    let dir = workdir("cfg-same-default");
    let (data, work, load_dir) = (dir.join("data"), dir.join("work"), dir.join("load"));
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&load_dir).unwrap();
    let args = vec!["--load".into(), load_dir.to_string_lossy().into_owned(), "--config-models".into(), "m1:medium|low|high,m4:medium|high".into(), "--report-config".into()];
    seed_agent(&data, stub_decl("pair", args), &["m1", "m4"]);
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    let created = client.ok("session.create", json!({"dir": work, "agent": "pair", "model": "m1", "level": null, "text": "p1"})).await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: p1 [cfg: m1/medium]");
    stop_core(client, handle, weak).await;

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    client.ok("session.config", json!({"session": &sid, "model": "m4", "level": null})).await;
    client.send_and_wait(&sid, "p2", "waiting").await;
    assert!(client.texts(&sid).await.last().unwrap().ends_with("[cfg: m4/medium]"));
    client.ok("session.config", json!({"session": &sid, "model": "m4", "level": "high"})).await;
    client.send_and_wait(&sid, "p3", "waiting").await;
    assert!(client.texts(&sid).await.last().unwrap().ends_with("[cfg: m4/high]"));
    client.ok("session.config", json!({"session": &sid, "model": "m4", "level": null})).await;
    client.send_and_wait(&sid, "p4", "waiting").await;
    let p4 = client.texts(&sid).await.pop().unwrap();
    assert!(p4.ends_with("[cfg: m4/medium]"), "the recorded m4 default comes back: {p4}");
    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

/// V28 (B443, B444): clearing the model after a restart goes back to the agent's own default model, a legacy session without it is refused, and a hot switch away from an explicit level equal to the old model's default learns the new model's default.
#[tokio::test]
async fn model_clears_after_restart_and_same_level_switches_land_on_defaults() {
    let dir = workdir("cfg-v28");
    let (data, work, same, load_dir) = (dir.join("data"), dir.join("work"), dir.join("same"), dir.join("load"));
    for d in [&work, &same, &load_dir] {
        fs::create_dir_all(d).unwrap();
    }
    let args = vec!["--load".into(), load_dir.to_string_lossy().into_owned(), "--config-models".into(), "m1:medium|high,m4:medium|high".into(), "--report-config".into()];
    seed_agent(&data, stub_decl("pair", args), &["m1", "m4"]);
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    let sid = client.ok("session.create", json!({"dir": work, "agent": "pair", "model": "m4", "level": null, "text": "a1"})).await["id"].as_str().unwrap().to_owned();
    let pid = client.ok("session.create", json!({"dir": same, "agent": "pair", "model": "m1", "level": "medium", "text": "b1"})).await["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    client.wait_status(&pid, "waiting").await;
    client.ok("session.config", json!({"session": &pid, "model": "m4", "level": null})).await;
    client.send_and_wait(&pid, "b2", "waiting").await;
    assert!(client.texts(&pid).await.last().unwrap().ends_with("[cfg: m4/medium]"));
    stop_core(client, handle, weak).await;
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    client.ok("session.config", json!({"session": &sid, "model": null, "level": null})).await;
    client.send_and_wait(&sid, "a2", "waiting").await;
    let a2 = client.texts(&sid).await.pop().unwrap();
    assert!(a2.ends_with("[cfg: m1/medium]"), "a cold model clear keeps the loaded model: {a2}");
    stop_core(client, handle, weak).await;
    let meta_path = data.join("sessions").join(&sid).join("session.json");
    let mut stored: Value = serde_json::from_str(&fs::read_to_string(&meta_path).unwrap()).unwrap();
    assert_eq!(stored["default_model"], json!("m1"));
    stored.as_object_mut().unwrap().remove("default_model");
    stored["model"] = json!("m4");
    fs::write(&meta_path, serde_json::to_vec_pretty(&stored).unwrap()).unwrap();
    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;
    let refused = client.fail("session.config", json!({"session": &sid, "model": null, "level": null})).await;
    assert_eq!(refused["kind"], json!("config_rejected"), "{refused}");
    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn live_config_drift_notification_forces_reapply_on_next_turn() {
    let dir = workdir("cfg-drift");
    let data = dir.join("data");
    let work_in = dir.join("work-in");
    let work_idle = dir.join("work-idle");
    let marker = dir.join("idle-drifted");
    fs::create_dir_all(&work_in).unwrap();
    fs::create_dir_all(&work_idle).unwrap();
    let in_args = vec!["--config-models".into(), "m1,m2".into(), "--report-config".into(), "--drift-on".into(), "1".into()];
    seed_agent(&data, stub_decl("cfg-in", in_args), &["m1", "m2"]);
    let idle_args = vec![
        "--config-models".into(),
        "m1,m2".into(),
        "--report-config".into(),
        "--idle-drift-marker".into(),
        marker.to_string_lossy().into_owned(),
    ];
    seed_agent(&data, stub_decl("cfg-idle", idle_args), &["m1", "m2"]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    // Case 1: in-turn ConfigOptionUpdate drift before Turn 1 finishes.
    let created = client
        .ok("session.create", json!({"dir": work_in, "agent": "cfg-in", "model": "m2", "level": "high", "text": "turn1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: turn1 [cfg: m2/high]");
    client.send_and_wait(&sid, "turn2", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: turn2 [cfg: m2/high]");

    // Case 2: idle-time ConfigOptionUpdate drift sent AFTER Core entered Waiting; queued notification must be drained before sync_config on Turn 2.
    let created2 = client
        .ok("session.create", json!({"dir": work_idle, "agent": "cfg-idle", "model": "m2", "level": "high", "text": "idle1"}))
        .await;
    let sid2 = created2["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid2, "waiting").await;
    assert_eq!(client.texts(&sid2).await.last().unwrap(), "stub: idle1 [cfg: m2/high]");
    wait_for_file(&marker).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    client.send_and_wait(&sid2, "idle2", "waiting").await;
    assert_eq!(client.texts(&sid2).await.last().unwrap(), "stub: idle2 [cfg: m2/high]");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn model_less_thought_level_only_agent_switches_and_resets_default() {
    let dir = workdir("cfg-levels-only");
    let data = dir.join("data");
    let work = dir.join("work");
    let load_dir = dir.join("load");
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&load_dir).unwrap();
    let args = vec![
        "--load".into(),
        load_dir.to_string_lossy().into_owned(),
        "--sticky-level".into(),
        "--levels-only".into(),
        "medium|low|high".into(),
        "--report-config".into(),
    ];
    seed_agent(&data, stub_decl("lvl", args), &[]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let created = client
        .ok("session.create", json!({"dir": work, "agent": "lvl", "model": null, "level": null, "text": "l1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: l1 [cfg: -/medium]");

    // Hot switch to high, then reset back to default (medium) with no `model` config option present.
    client.ok("session.config", json!({"session": &sid, "model": null, "level": "high"})).await;
    client.send_and_wait(&sid, "l2", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: l2 [cfg: -/high]");

    client.ok("session.config", json!({"session": &sid, "model": null, "level": null})).await;
    client.send_and_wait(&sid, "l3", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: l3 [cfg: -/medium]");

    // Set high, restart Core, clear level while cold: persisted default "" -> "medium" must restore cleanly.
    client.ok("session.config", json!({"session": &sid, "model": null, "level": "high"})).await;
    client.send_and_wait(&sid, "l4", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: l4 [cfg: -/high]");

    stop_core(client, handle, weak).await;
    let (port2, handle2, weak2) = start_core(&dir).await;
    let mut client2 = Client::connect(port2).await;
    client2.ok("session.config", json!({"session": &sid, "model": null, "level": null})).await;
    client2.send_and_wait(&sid, "l5", "waiting").await;
    let last = client2.texts(&sid).await.pop().unwrap();
    assert!(last.contains("l5") && last.contains("[cfg: -/medium]"), "expected restored medium on model-less agent, got: {last}");

    stop_core(client2, handle2, weak2).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn hot_config_rejection_fails_turn_instead_of_silently_using_old_model() {
    let dir = workdir("cfg-fail");
    let data = dir.join("data");
    let work = dir.join("work");
    let load_dir = dir.join("load");
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&load_dir).unwrap();
    let args = vec![
        "--config-models".into(),
        "m1,m2".into(),
        "--report-config".into(),
        "--load".into(),
        load_dir.to_string_lossy().into_owned(),
    ];
    seed_agent(&data, stub_decl("cfg", args), &["m1", "m2", "bogus"]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let created = client
        .ok("session.create", json!({"dir": work, "agent": "cfg", "model": "m1", "level": "low", "text": "turn1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await, vec!["stub: turn1 [cfg: m1/low]"]);

    // Switch to manual model not supported by ACP: next turn must fail with ConfigRejected and never run on m1.
    client.ok("session.config", json!({"session": &sid, "model": "bogus", "level": null})).await;
    client.send_and_wait(&sid, "must-not-run", "stuck").await;

    let events = client.ok("thread.read", json!({"session": &sid, "thread": "main"})).await;
    let arr = events.as_array().unwrap();
    assert!(!arr.iter().any(|e| e["type"] == "text" && e["text"].as_str().is_some_and(|t| t.contains("must-not-run"))));
    assert!(arr.iter().any(|e| e["type"] == "error" && e["kind"] == json!("config_rejected")));

    // Recover by switching to a valid model; cold reconnect via session/load applies m2/high cleanly.
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "high"})).await;
    client.send_and_wait(&sid, "recovered", "waiting").await;
    let last = client.texts(&sid).await.pop().unwrap();
    assert!(last.contains("recovered") && last.contains("[cfg: m2/high]") && last.contains("earlier: stub: turn1"), "{last}");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn stop_during_hot_reconfigure_closes_agent_blocking_late_writes_and_reapplies_cleanly() {
    let dir = workdir("cfg-stop-gate");
    let data = dir.join("data");
    let work = dir.join("work");
    let load_dir = dir.join("load");
    let gate_dir = dir.join("gate");
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&load_dir).unwrap();
    fs::create_dir_all(&gate_dir).unwrap();
    let args = vec![
        "--load".into(),
        load_dir.to_string_lossy().into_owned(),
        "--config-gate".into(),
        gate_dir.to_string_lossy().into_owned(),
        "--config-models".into(),
        "m1,m2".into(),
        "--report-config".into(),
    ];
    seed_agent(&data, stub_decl("cfg", args), &["m1", "m2"]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let created = client
        .ok("session.create", json!({"dir": work, "agent": "cfg", "model": "m1", "level": "low", "text": "turn1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await, vec!["stub: turn1 [cfg: m1/low]"]);

    // Deterministically gate `set_config(model, m2)`, start turn 2, wait until RPC is inside stub, then stop.
    fs::write(gate_dir.join("hold-m2"), b"1").unwrap();
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "high"})).await;
    client.pushes.clear();
    client.ok("session.send", json!({"session": &sid, "text": "interrupted"})).await;
    client.wait_status(&sid, "running").await;
    client.pushes.clear();
    wait_for_file(&gate_dir.join("entered-m2")).await;

    let t0 = Instant::now();
    client.ok("session.stop", json!({"session": &sid})).await;
    client.wait_status(&sid, "waiting").await;
    assert!(t0.elapsed() < Duration::from_secs(2), "stop must interrupt gated set_config promptly");
    let events = client.ok("thread.read", json!({"session": &sid, "thread": "main"})).await;
    assert!(!events.as_array().unwrap().iter().any(|e| e["type"] == "error"), "stop must not record an error");
    assert_eq!(client.texts(&sid).await.len(), 1, "stopped turn must not send prompt");

    // Switch back to m1/low and run turn 3, THEN release the old gate: because stop closed the old process, no late m2 write can mutate turn 3 or turn 4.
    client.ok("session.config", json!({"session": &sid, "model": "m1", "level": "low"})).await;
    client.send_and_wait(&sid, "back-to-m1", "waiting").await;
    let reply3 = client.texts(&sid).await.pop().unwrap();
    assert!(reply3.contains("back-to-m1") && reply3.contains("[cfg: m1/low]") && reply3.contains("earlier: stub: turn1"), "{reply3}");

    fs::write(gate_dir.join("release-m2"), b"1").unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    client.send_and_wait(&sid, "still-m1", "waiting").await;
    let reply4 = client.texts(&sid).await.pop().unwrap();
    assert!(reply4.contains("still-m1") && reply4.contains("[cfg: m1/low]"), "{reply4}");

    // Also verify switching forward to m2/high after releasing the gate works cleanly.
    fs::remove_file(gate_dir.join("hold-m2")).unwrap();
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "high"})).await;
    client.send_and_wait(&sid, "forward-m2", "waiting").await;
    let reply5 = client.texts(&sid).await.pop().unwrap();
    assert!(reply5.contains("forward-m2") && reply5.contains("[cfg: m2/high]"), "{reply5}");

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn hot_v1_reconfigure_does_not_pollute_upgraded_v2_catalog_cache() {
    let dir = workdir("cfg-upgrade");
    let data = dir.join("data");
    let bin = dir.join("bin");
    let work = dir.join("work");
    fs::create_dir_all(&work).unwrap();

    // Install v1 wrapper advertising `m1,m2` (m2 has low|high only).
    let wrapper = write_stub_wrapper(&bin, "cfg-wrap", "1.0.0", "m1:medium|low|high,m2:low|high");
    let decl = Decl {
        id: "cfg".to_owned(),
        name: "cfg".to_owned(),
        command: vec![wrapper.to_string_lossy().into_owned()],
        detect: "cfg-wrap".to_owned(),
        main: Params { args: Vec::new(), mode: None },
        worker: Params { args: Vec::new(), mode: Some("read-only".to_owned()) },
    };
    fs::create_dir_all(&data).unwrap();
    let mut settings = Settings::load(&data).unwrap();
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, pass_checks());
    let found_v1 = [Found { id: "cfg".into(), path: wrapper.clone(), version: Ok("1.0.0".into()) }];
    settings.set_agent("cfg", true, &found_v1).unwrap();
    for m in ["m1", "m2", "m3"] {
        settings.add_model("cfg", m).unwrap();
        settings.set_model("cfg", m, true, &[]).unwrap();
    }
    settings.save(&data).unwrap();

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    // Launch a hot v1 session on m1.
    let created = client
        .ok("session.create", json!({"dir": work, "agent": "cfg", "model": "m1", "level": "low", "text": "v1-turn1"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    client.wait_status(&sid, "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: v1-turn1 [cfg: m1/low]");
    wait_cache_entry(&data, "cfg", |e| e["found"]["version"] == json!({"Ok": "1.0.0"})).await;

    // Same CLI/version: run `agents.list(refresh: true)` to advance cache seq past spawn_seq, then hot-switch to m2 and verify `current` and `levels` update.
    client.ok("agents.list", json!({"catalog": "cfg", "refresh": true})).await;
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "high"})).await;
    client.send_and_wait(&sid, "v1-same-cli-m2", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: v1-same-cli-m2 [cfg: m2/high]");
    wait_cache_entry(&data, "cfg", |e| e["current"] == json!("m2") && e["levels_by_model"]["m2"].as_array().is_some_and(|l| l.len() == 2)).await;
    let after_same = client.ok("agents.list", json!({"catalog": "cfg"})).await;
    assert_eq!(after_same["catalog"]["current"], json!("m2"));
    let same_lvls: Vec<&str> = after_same["catalog"]["levels"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert_eq!(same_lvls, vec!["low", "high"]);

    // Upgrade CLI in-place to v2 advertising `m1,m2,m3` with different m2 levels (`low|medium|high`), then refresh catalog.
    write_stub_wrapper(&bin, "cfg-wrap", "2.0.0", "m1:medium|low|high,m2:medium|low|high,m3:high|low");
    let refreshed = client.ok("agents.list", json!({"catalog": "cfg", "refresh": true})).await;
    let v2_models: Vec<&str> = refreshed["catalog"]["models"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert_eq!(v2_models, vec!["m1", "m2", "m3"]);
    let v2_before = wait_cache_entry(&data, "cfg", |e| {
        e["found"]["version"] == json!({"Ok": "2.0.0"}) && e["models"].as_array().is_some_and(|ms| ms.len() == 3)
    })
    .await;

    // Reconfigure the still-hot v1 process back to m1 then to m2: v1 must NOT overwrite v2's cache entry.
    client.ok("session.config", json!({"session": &sid, "model": "m1", "level": "low"})).await;
    client.send_and_wait(&sid, "v1-turn2", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: v1-turn2 [cfg: m1/low]");
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "low"})).await;
    client.send_and_wait(&sid, "v1-turn3", "waiting").await;
    assert_eq!(client.texts(&sid).await.last().unwrap(), "stub: v1-turn3 [cfg: m2/low]");

    // Give any background catalog task a brief window, then confirm v2's cache signature and models were NOT overwritten by the v1 process.
    tokio::time::sleep(Duration::from_millis(150)).await;
    let raw = fs::read_to_string(data.join("catalog-cache.json")).unwrap();
    let parsed: Value = serde_json::from_str(&raw).unwrap();
    let v2_after = &parsed["entries"]["cfg"];
    assert_eq!(v2_after["found"]["version"], json!({"Ok": "2.0.0"}), "v1 hot process overwrote v2 cache version: {v2_after}");
    assert_eq!(v2_after["models"], v2_before["models"], "v1 hot process overwrote v2 model list: {v2_after}");
    assert!(
        v2_after["levels_by_model"].get("m2").is_none(),
        "v1 hot process polluted v2 levels_by_model[m2]: {v2_after}"
    );

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn config_changed_during_running_turn_applies_to_next_turn_and_survives_restart() {
    let dir = workdir("cfg-live-restart");
    let data = dir.join("data");
    let work = dir.join("work");
    let load_dir = dir.join("load");
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&load_dir).unwrap();
    let args = vec![
        "--delay".into(),
        "1".into(),
        "--ack".into(),
        "--config-models".into(),
        "m1,m2".into(),
        "--report-config".into(),
        "--load".into(),
        load_dir.to_string_lossy().into_owned(),
    ];
    seed_agent(&data, stub_decl("cfg", args), &["m1", "m2"]);

    let (port, handle, weak) = start_core(&dir).await;
    let mut client = Client::connect(port).await;

    let created = client
        .ok("session.create", json!({"dir": work, "agent": "cfg", "model": "m1", "level": "low", "text": "running-turn"}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    let read = client.ok("thread.read", json!({"session": &sid, "thread": "main"})).await;
    if !read.as_array().unwrap().iter().any(|e| e["text"] == "stub: started") {
        client.wait_text(&sid, "stub: started").await;
    }

    // Change config while turn 1 is still running: turn 1 finishes on m1/low, turn 2 applies m2/high.
    client.ok("session.config", json!({"session": &sid, "model": "m2", "level": "high"})).await;
    client.wait_status(&sid, "waiting").await;
    assert!(client.texts(&sid).await.iter().any(|t| t.contains("running-turn") && t.contains("[cfg: m1/low]")));

    client.send_and_wait(&sid, "next-turn", "waiting").await;
    assert!(client.texts(&sid).await.iter().any(|t| t.contains("next-turn") && t.contains("[cfg: m2/high]")));

    // Restart Core, update config while cold, and verify session/load applies new config while preserving context.
    stop_core(client, handle, weak).await;
    let (port2, handle2, weak2) = start_core(&dir).await;
    let mut client2 = Client::connect(port2).await;
    client2.ok("session.config", json!({"session": &sid, "model": "m1", "level": "low"})).await;
    client2.send_and_wait(&sid, "after-restart", "waiting").await;
    let last = client2.texts(&sid).await.pop().unwrap();
    assert!(last.contains("after-restart") && last.contains("[cfg: m1/low]") && last.contains("earlier:"), "{last}");

    stop_core(client2, handle2, weak2).await;
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
#[ignore = "runs real installed codex CLI mid-session session.config switch"]
async fn real_codex_mid_session_config_switch() {
    let dir = workdir("cfg-real-codex");
    let (data, config, work) = (dir.join("data"), ely::home::data_dir(&dir), dir.join("work"));
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&config).unwrap();
    fs::create_dir_all(&work).unwrap();
    let path = std::env::var_os("PATH").expect("PATH");
    let core = Core::open(&dir, &data, TOKEN.to_owned(), path).unwrap();
    let weak = Arc::downgrade(&core);
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(server::serve(listener, core));
    let mut client = Client::connect(port).await;

    // Enable builtin codex and probe its real model catalog over ACP.
    client.ok("agents.update", json!({"op": "enable", "id": "codex", "on": true})).await;
    let listed = client.ok("agents.list", json!({"catalog": "codex", "refresh": true})).await;
    let catalog = listed["catalog"].as_object().expect("codex catalog");
    let models: Vec<String> = catalog["models"]
        .as_array()
        .expect("codex models")
        .iter()
        .filter_map(|m| m["id"].as_str().map(str::to_owned))
        // Ids with a slash come from the user's own Codex settings and may be refused by whatever serves them.
        .filter(|m| !m.contains('/'))
        .collect();
    assert!(models.len() >= 2, "need at least 2 real codex models, got {models:?}");
    let m1 = catalog["current"].as_str().filter(|c| models.iter().any(|m| m == c)).unwrap_or(&models[0]).to_owned();
    let m2 = models.iter().find(|m| **m != m1).expect("second codex model").clone();
    client.ok("agents.update", json!({"op": "model", "agent": "codex", "model": &m1, "on": true})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "codex", "model": &m2, "on": true})).await;

    async fn wait_done(client: &mut Client, sid: &str) -> (String, Value) {
        let start = Instant::now();
        loop {
            let list = client.ok("sessions.list", json!({})).await["sessions"].clone();
            let meta = list.as_array().unwrap().iter().find(|s| s["id"] == sid).expect("session").clone();
            let status = meta["status"].as_str().unwrap().to_owned();
            if status != "running" {
                return (status, meta);
            }
            assert!(start.elapsed() < Duration::from_secs(120), "real codex turn timed out");
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    // Turn 1 on model 1.
    let created = client
        .ok("session.create", json!({"dir": work, "agent": "codex", "model": &m1, "text": "Reply with ONLY the word READY."}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    let (s1, meta1) = wait_done(&mut client, &sid).await;
    let t1 = client.texts(&sid).await;
    assert_eq!(s1, "waiting", "turn 1 failed: meta={meta1} texts={t1:?}");
    assert!(!t1.is_empty(), "turn 1 produced no reply");

    // Mid-session switch to model 2 + level=low while the hot codex process stays alive.
    let switched = client
        .ok("session.config", json!({"session": &sid, "model": &m2, "level": "low"}))
        .await;
    assert_eq!(switched["model"], m2);
    assert_eq!(switched["level"], "low");

    // Turn 2 on hot-switched model 2 + level=low.
    client.ok("session.send", json!({"session": &sid, "text": "Reply with ONLY the word SWITCHED."})).await;
    let (s2, meta2) = wait_done(&mut client, &sid).await;
    let t2 = client.texts(&sid).await;
    assert_eq!(s2, "waiting", "turn 2 after hot switch failed: meta={meta2} texts={t2:?}");
    assert!(t2.len() > t1.len(), "turn 2 produced no new reply: before={} after={}", t1.len(), t2.len());
    let cache_entry = wait_cache_entry(&data, "codex", |e| e["levels_by_model"].get(&m2).is_some()).await;
    eprintln!(
        "REAL CODEX SWITCH OK: m1={m1} -> m2={m2}/low rev={} t1={:?} t2={:?} cached_m2_levels={}",
        meta2["rev"],
        t1.last(),
        t2.last(),
        cache_entry["levels_by_model"][&m2]
    );

    stop_core(client, handle, weak).await;
    fs::remove_dir_all(&dir).unwrap();
}

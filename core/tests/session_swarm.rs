mod common;

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::{Call, Request, Role, SessionsPage, SwarmSwitch};
use ely::server::{Core, serve};
use ely::session::{New, Sessions, Swarm};
use ely::store::{Kind, Status};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Error as WsError;
use tokio_tungstenite::{connect_async, tungstenite::Message, tungstenite::client::IntoClientRequest};

const ELY: &str = env!("CARGO_BIN_EXE_ely");

const TOKEN: &str = "t60c-swarm-token";
const WAIT: Duration = Duration::from_secs(30);

fn pass_checks() -> std::collections::BTreeMap<ely::check::Item, Outcome> {
    ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect()
}

fn stub_decl(id: &str, args: Vec<String>) -> Decl {
    let mut command = vec![STUB.to_owned()];
    command.extend(args);
    Decl { id: id.into(), name: id.into(), detect: STUB.into(), command, main: Default::default(), worker: Default::default() }
}

struct Ws {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    next_id: u64,
    pushes: Vec<Value>,
}

impl Ws {
    async fn connect(port: u16) -> Self {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
        let (ws, _) = connect_async(req).await.unwrap();
        let mut c = Self { ws, next_id: 1, pushes: Vec::new() };
        assert_eq!(c.recv().await, json!({"type": "hello", "version": ely::protocol::VERSION}));
        c
    }

    async fn recv(&mut self) -> Value {
        loop {
            let msg = tokio::time::timeout(WAIT, self.ws.next()).await.expect("ws frame timeout").unwrap().unwrap();
            if let Message::Text(t) = msg {
                return serde_json::from_str(&t).unwrap();
            }
        }
    }

    async fn call_raw(&mut self, call: Call) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let text = serde_json::to_string(&Request { id, call }).unwrap();
        self.ws.send(Message::Text(text.into())).await.unwrap();
        loop {
            let f = self.recv().await;
            if f["id"] == id {
                return f;
            }
            self.pushes.push(f);
        }
    }

    async fn ok(&mut self, call: Call) -> Value {
        let f = self.call_raw(call).await;
        assert_eq!(f["type"], "reply", "expected reply, got {f}");
        f["reply"]["result"].clone()
    }

    async fn fail_kind(&mut self, call: Call) -> String {
        let f = self.call_raw(call).await;
        assert_eq!(f["type"], "fail", "expected fail, got {f}");
        f["error"]["kind"].as_str().unwrap().to_owned()
    }

    async fn send(&mut self, sid: &str, text: &str) {
        self.ok(Call::SessionSend(ely::protocol::Send { attach: Vec::new(), session: sid.into(), text: text.into() })).await;
    }

    async fn wait_status(&mut self, sid: &str, want: &str) -> Value {
        let t0 = Instant::now();
        loop {
            let list = self.ok(Call::SessionsList(SessionsPage { after: None, lean: false })).await;
            if let Some(m) = list["sessions"].as_array().unwrap().iter().find(|m| m["id"] == sid && m["status"] == want) {
                return m.clone();
            }
            assert!(t0.elapsed() < WAIT, "session {sid} never reached {want}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    async fn events(&mut self, sid: &str, thread: &str) -> Vec<Value> {
        self.ok(Call::ThreadRead(ely::protocol::ThreadRead {
            session: sid.into(),
            thread: thread.into(),
            after: None,
            before: None,
            unwatch: None,
        }))
        .await
        .as_array()
        .unwrap()
        .clone()
    }
}

fn texts_of(events: &[Value]) -> Vec<String> {
    events.iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap().to_owned()).collect()
}

fn users_of(events: &[Value]) -> Vec<String> {
    events.iter().filter(|e| e["type"] == "user").map(|e| e["text"].as_str().unwrap().to_owned()).collect()
}

async fn start_core(root: &Path, decls: Vec<Decl>, models: &[(&str, &str)]) -> (u16, JoinHandle<std::io::Result<()>>, std::sync::Weak<Core>) {
    let data = root.join(".config").join("ely");
    fs::create_dir_all(&data).unwrap();
    let mut settings = Settings::load(&data).unwrap();
    for decl in decls {
        let id = decl.id.clone();
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, pass_checks());
        let found = [Found { id: id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
        settings.set_agent(&id, true, &found).unwrap();
    }
    for (agent, model) in models {
        settings.add_model(agent, model).unwrap();
    }
    settings.save(&data).unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    fs::write(data.join("core.json"), json!({"port": port, "token": TOKEN}).to_string()).unwrap();
    let core = Core::open(root, &data, TOKEN.into(), std::ffi::OsString::new()).unwrap();
    let weak = std::sync::Arc::downgrade(&core);
    let handle = tokio::spawn(serve(listener, core));
    (port, handle, weak)
}

async fn stop_core(mut client: Ws, handle: JoinHandle<std::io::Result<()>>, weak: std::sync::Weak<Core>) {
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
    let t0 = Instant::now();
    while weak.strong_count() > 0 {
        assert!(t0.elapsed() < Duration::from_secs(5), "Core did not release Thread handles");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn write_workflow(root: &Path, name: &str, body: &str) {
    let dir = root.join(".config").join("ely").join("workflows");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(format!("{name}.md")), body).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn mid_session_swarm_enable_switch_and_disable_preserve_main_and_deliver_exact_notices() {
    let root = workdir("swarm-mid-lifecycle");
    let (state, work) = (root.join("state"), root.join("work"));
    fs::create_dir_all(&state).unwrap();
    fs::create_dir_all(&work).unwrap();
    let main = stub_decl(
        "main",
        vec![
            "--load".into(),
            state.to_string_lossy().into_owned(),
            "--config-models".into(),
            "m1".into(),
            "--ask".into(),
            ELY.into(),
            "--home".into(),
            root.to_string_lossy().into_owned(),
        ],
    );
    let mut quick = stub_decl(
        "quick",
        vec![
            "--load".into(),
            state.to_string_lossy().into_owned(),
            "--config-models".into(),
            "w1,w2".into(),
            "--report-config".into(),
        ],
    );
    quick.worker.mode = Some("read-only".into());
    let (port, handle, weak) = start_core(&root, vec![main, quick], &[("main", "m1"), ("quick", "w1"), ("quick", "w2")]).await;

    // Workflow A names an uninstalled/unknown `main` agent (`ghost-main`), proving mid-session Swarm ignores `main`.
    write_workflow(&root, "wf-a", "---\nmain: ghost-main\nkeep: quick w1\nswap: quick w1\ndrop: quick w1\n---\nPROMPT-A\n");
    write_workflow(&root, "wf-b", "---\nmain: ghost-main\nkeep: quick w1\nswap: quick w2\nfresh: quick w1\n---\nPROMPT-B\n");

    let mut c = Ws::connect(port).await;
    let created = c
        .ok(Call::SessionCreate(ely::protocol::Create { attach: Vec::new(),
            dir: work.clone(),
            agent: Some("main".into()),
            model: Some("m1".into()),
            level: None,
            workflow: None,
            text: "turn-1".into(),
            goal: false,
            permission: Default::default(),
        }))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    let m1 = c.wait_status(&sid, "waiting").await;
    let orig_acp = m1["acp"].as_str().unwrap().to_owned();
    assert!(m1["workflow"].is_null());

    // 1. Enable then immediately disable before sending any message -> clears notice so next turn stays completely plain.
    let en0 = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: Some("wf-a".into()) })).await;
    assert_eq!(en0["workflow"], "wf-a");
    assert_eq!(en0["agent"], "main");
    assert_eq!(en0["model"], "m1");
    assert_eq!(en0["acp"], orig_acp);
    let dis0 = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: None })).await;
    assert!(dis0["workflow"].is_null());
    assert!(dis0.get("workers").is_none() || dis0["workers"].as_array().unwrap().is_empty());
    c.send(&sid, "still-plain").await;
    c.wait_status(&sid, "waiting").await;
    let t_plain = texts_of(&c.events(&sid, "main").await);
    assert!(!t_plain.last().unwrap().contains("PROMPT-A") && !t_plain.last().unwrap().contains("Swarm mode is disabled"), "{t_plain:?}");

    // 2. Enable wf-a mid-session -> delivers PROMPT-A once (not recorded as Kind::User) and all 3 Workers answer via ely ask.
    let en = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: Some("wf-a".into()) })).await;
    assert_eq!(en["workflow"], "wf-a");
    assert_eq!(en["agent"], "main");
    assert_eq!(en["model"], "m1");
    assert_eq!(en["acp"], orig_acp);
    c.send(&sid, "use `ask keep: k1` `ask swap: s1` `ask drop: d1`").await;
    let after_a = c.wait_status(&sid, "waiting").await;
    let ev_a = c.events(&sid, "main").await;
    assert_eq!(users_of(&ev_a), ["turn-1", "still-plain", "use `ask keep: k1` `ask swap: s1` `ask drop: d1`"]);
    let last_a = texts_of(&ev_a).pop().unwrap();
    assert!(last_a.contains("PROMPT-A"), "wf-a prompt missing: {last_a}");
    assert!(last_a.contains("stub: k1") && last_a.contains("stub: s1") && last_a.contains("stub: d1"), "{last_a}");

    // Capture opened Worker ACP ids before switching to wf-b.
    let worker_acp = |meta: &Value, role: &str| {
        meta["workers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["role"]["name"] == role)
            .and_then(|w| w["acp"].as_str())
            .map(str::to_owned)
    };
    let keep_acp = worker_acp(&after_a, "keep").expect("keep acp");
    let swap_acp = worker_acp(&after_a, "swap").expect("swap acp");
    assert!(worker_acp(&after_a, "drop").is_some());

    // Turn 2 on wf-a does NOT resend PROMPT-A.
    c.send(&sid, "wf-a-second").await;
    c.wait_status(&sid, "waiting").await;
    let last_a2 = texts_of(&c.events(&sid, "main").await).pop().unwrap();
    assert!(!last_a2.contains("PROMPT-A"), "PROMPT-A resent: {last_a2}");

    // 3. Switch wf-a -> wf-b: `keep` keeps acp, `swap` resets acp (model changed), `drop` removed (file kept on disk), `fresh` added.
    let sw = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: Some("wf-b".into()) })).await;
    assert_eq!(sw["workflow"], "wf-b");
    assert_eq!(worker_acp(&sw, "keep").as_deref(), Some(keep_acp.as_str()));
    assert_eq!(worker_acp(&sw, "swap"), None, "changed role config must reset Worker acp");
    assert!(worker_acp(&sw, "drop").is_none());
    assert_eq!(c.fail_kind(Call::ThreadRead(ely::protocol::ThreadRead { session: sid.clone(), thread: "drop".into(), after: None, before: None, unwatch: None })).await, "thread_not_found");
    assert!(root.join(".config").join("ely").join("sessions").join(&sid).join("drop.jsonl").is_file(), "removed Worker jsonl must stay on disk");

    c.send(&sid, "check `ask keep: k2` `ask swap: s2` `ask fresh: f2`").await;
    let after_b = c.wait_status(&sid, "waiting").await;
    let ev_b = c.events(&sid, "main").await;
    assert_eq!(users_of(&ev_b).last().map(String::as_str), Some("check `ask keep: k2` `ask swap: s2` `ask fresh: f2`"));
    let last_b = texts_of(&ev_b).pop().unwrap();
    assert!(last_b.contains("Available Worker roles are now: keep, swap, fresh."), "changed notice missing: {last_b}");
    assert!(last_b.contains("PROMPT-B"), "wf-b prompt missing: {last_b}");
    // `keep` kept its hot ACP session and `w1` config; `swap` opened a fresh ACP session with `w2`.
    assert_eq!(worker_acp(&after_b, "keep").as_deref(), Some(keep_acp.as_str()));
    assert_ne!(worker_acp(&after_b, "swap").as_deref(), Some(swap_acp.as_str()));
    assert!(worker_acp(&after_b, "swap").is_some());
    let keep_ev = texts_of(&c.events(&sid, "keep").await);
    assert!(keep_ev.last().unwrap().contains("k2") && keep_ev.last().unwrap().contains("[cfg: w1/"), "keep reply: {keep_ev:?}");
    let swap_ev = texts_of(&c.events(&sid, "swap").await);
    assert!(swap_ev.last().unwrap().contains("s2") && swap_ev.last().unwrap().contains("[cfg: w2/"), "swap reply: {swap_ev:?}");
    assert!(texts_of(&c.events(&sid, "fresh").await).last().unwrap().contains("f2"));

    // 3b. Re-selecting same-named wf-b after editing its prompt and `swap` back to `w1` keeps `keep`'s hot ACP while applying the edited prompt/role.
    write_workflow(&root, "wf-b", "---\nmain: ghost-main\nkeep: quick w1\nswap: quick w1\nfresh: quick w1\n---\nPROMPT-B-V2\n");
    let sw_same = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: Some("wf-b".into()) })).await;
    assert_eq!(worker_acp(&sw_same, "keep").as_deref(), Some(keep_acp.as_str()));
    assert_eq!(worker_acp(&sw_same, "swap"), None);
    c.send(&sid, "recheck `ask swap: s3`").await;
    c.wait_status(&sid, "waiting").await;
    let last_b2 = texts_of(&c.events(&sid, "main").await).pop().unwrap();
    assert!(last_b2.contains("PROMPT-B-V2"), "edited same-name workflow prompt missing: {last_b2}");
    assert!(texts_of(&c.events(&sid, "swap").await).last().unwrap().contains("[cfg: w1/"));

    // 4. Disable Swarm after running Swarm -> delivers swarm_off.md once (not recorded as Kind::User), then stops sending it.
    let off = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: None })).await;
    assert!(off["workflow"].is_null());
    let sdir = root.join(".config").join("ely").join("sessions").join(&sid);
    let leftover_prompts: Vec<_> = fs::read_dir(&sdir)
        .unwrap()
        .map(|e| e.unwrap())
        .filter(|e| e.file_name().to_str().is_some_and(|n| n.starts_with("prompt") && n.ends_with(".md")))
        .collect();
    assert!(leftover_prompts.is_empty(), "prompt snapshots left after disable: {leftover_prompts:?}");
    c.send(&sid, "solo-1").await;
    c.wait_status(&sid, "waiting").await;
    let ev_off1 = c.events(&sid, "main").await;
    assert_eq!(users_of(&ev_off1).last().map(String::as_str), Some("solo-1"));
    assert!(texts_of(&ev_off1).last().unwrap().contains("Swarm mode is disabled for this session."));
    c.send(&sid, "solo-2").await;
    c.wait_status(&sid, "waiting").await;
    assert!(!texts_of(&c.events(&sid, "main").await).last().unwrap().contains("Swarm mode is disabled"));

    // 5. Re-enable Swarm after Off with an empty-body workflow -> still delivers Changed role notice once so main overrides the prior Off instruction.
    write_workflow(&root, "wf-empty", "---\nmain: ghost-main\ntester: quick w1\n---\n   \n");
    let re = c.ok(Call::SessionSwarm(SwarmSwitch { session: sid.clone(), workflow: Some("wf-empty".into()) })).await;
    assert_eq!(re["workflow"], "wf-empty");
    c.send(&sid, "resume `ask tester: t1`").await;
    c.wait_status(&sid, "waiting").await;
    let ev_re = c.events(&sid, "main").await;
    assert_eq!(users_of(&ev_re).last().map(String::as_str), Some("resume `ask tester: t1`"));
    let last_re = texts_of(&ev_re).pop().unwrap();
    assert!(last_re.contains("Available Worker roles are now: tester."), "re-enable empty workflow missing role notice: {last_re}");
    assert!(last_re.contains("stub: t1"), "tester worker did not answer: {last_re}");
    c.send(&sid, "resume-2").await;
    c.wait_status(&sid, "waiting").await;
    assert!(!texts_of(&c.events(&sid, "main").await).last().unwrap().contains("Available Worker roles are now: tester."));

    stop_core(c, handle, weak).await;
    fs::remove_dir_all(&root).unwrap();
}

/// V25 (B442): a Swarm switch while idle keeps the replies of finished consults readable; only turning Swarm off drops them.
#[tokio::test(flavor = "multi_thread")]
async fn a_swarm_switch_keeps_ready_replies_and_off_drops_them() {
    let dir = workdir("swarm-switch-tickets");
    let (root, work) = (dir.join("sessions"), dir.join("w"));
    fs::create_dir_all(&work).unwrap();
    let mut settings = Settings::load(&dir).unwrap();
    for decl in [stub_decl("slow-main", vec!["--delay".into(), "60".into()]), stub_decl("fast", vec!["--slow".into(), "1".into()])] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, pass_checks());
        settings.set_agent(&decl.id, true, &[Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    }
    let sessions = Sessions::open(&root, settings).unwrap();
    let swarm = |prompt: &str| Swarm { workflow: "wf".into(), workers: vec![Role { name: "helper".into(), agent: "fast".into(), model: None, level: None }], prompt: prompt.into() };
    let new = New { attach: Vec::new(), dir: work.clone(), agent: "slow-main".into(), model: None, level: None, text: "go".into(), swarm: Some(swarm("A\n")), goal: false, permission: Default::default(), automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    let ticket = "abcdefabcdefabcdefabcdefabcdef01";
    sessions.ask(None, &work, "helper", ticket, "SLOW hello".into()).unwrap();
    sessions.stop(&id).await.unwrap();
    assert!(matches!(sessions.wait(ticket, WAIT).await, Ok(ely::session::Asked::Reply(_))));
    let start = Instant::now();
    while let Err(e) = sessions.set_swarm(&id, Some(swarm("B\n"))).await {
        assert!(matches!(e, ely::session::SessionError::Running(_)) && start.elapsed() < WAIT, "{e:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(matches!(sessions.wait(ticket, Duration::from_secs(1)).await, Ok(ely::session::Asked::Reply(_))), "a switch dropped a ready reply");
    sessions.set_swarm(&id, None).await.unwrap();
    assert!(matches!(sessions.wait(ticket, Duration::from_secs(1)).await, Err(ely::session::AskError::NoTicket(_))), "Swarm off kept the ticket");
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&dir).unwrap();
}

/// T21 (B450): a Worker that finishes starting while a delete is pending keeps its consult, so the reply stays readable when the delete is abandoned; the main agent ignores cancel so the delete stays in its stop.
#[tokio::test(flavor = "multi_thread")]
async fn a_consult_survives_a_delete_abandoned_while_its_worker_starts() {
    let dir = workdir("swarm-abandon-start");
    let (root, work, gate) = (dir.join("sessions"), dir.join("w"), dir.join("gate"));
    for d in [&work, &gate] {
        fs::create_dir_all(d).unwrap();
    }
    let mut settings = Settings::load(&dir).unwrap();
    for decl in [stub_decl("slow-main", vec!["--delay".into(), "60".into(), "--ack".into(), "--ignore-cancel".into()]), stub_decl("gated", vec!["--new-gate".into(), gate.to_string_lossy().into_owned()])] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, pass_checks());
        settings.set_agent(&decl.id, true, &[Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    }
    let sessions = Sessions::open(&root, settings).unwrap();
    let swarm = Swarm { workflow: "wf".into(), workers: vec![Role { name: "helper".into(), agent: "gated".into(), model: None, level: None }], prompt: "A\n".into() };
    let new = New { attach: Vec::new(), dir: work.clone(), agent: "slow-main".into(), model: None, level: None, text: "go".into(), swarm: Some(swarm), goal: false, permission: Default::default(), automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    let ticket = "abcdefabcdefabcdefabcdefabcdef02";
    sessions.ask(None, &work, "helper", ticket, "hello".into()).unwrap();
    let start = Instant::now();
    let prompted = || ely::store::read(&sessions.thread_path(&id, "main").unwrap(), 0, 100).unwrap().iter().any(|e| e.kind == Kind::Text { text: "stub: started".into() });
    while !gate.join("new").exists() || !prompted() {
        assert!(start.elapsed() < WAIT, "the Worker never opened its session or the main agent never took its prompt");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let reply = {
        let mut delete = std::pin::pin!(sessions.delete(&id));
        let pending = std::future::poll_fn(|cx| std::task::Poll::Ready(delete.as_mut().poll(cx).is_pending())).await;
        assert!(pending, "delete finished in its first poll");
        fs::write(gate.join("release"), b"1").unwrap();
        sessions.wait(ticket, WAIT).await
    };
    let kept = sessions.list().iter().any(|m| m.id == id);
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&dir).unwrap();
    let reply = match reply {
        Ok(ely::session::Asked::Reply(r)) => r,
        Ok(ely::session::Asked::Pending(t)) => panic!("still pending: {t}"),
        Err(e) => panic!("consult lost: {e}"),
    };
    assert!(reply.contains("hello"), "{reply}");
    assert!(kept, "the abandoned delete removed the session");
}

/// T120 (B450, B455): a consult whose Worker starts while a delete that fails runs still replies, and its ACP id is saved and pushed; the order against the removal of session.json is not forced (the unit test in swarm.rs takes the erased branch).
#[tokio::test(flavor = "multi_thread")]
async fn a_consult_survives_a_delete_that_writes_session_json_back() {
    let dir = workdir("swarm-written-back");
    let (data, work, gate) = (dir.join("data"), dir.join("w"), dir.join("gate"));
    let root = data.join("sessions");
    fs::create_dir_all(&gate).unwrap();
    fs::create_dir_all(&work).unwrap();
    let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&work).status().unwrap().success(), "git {args:?}");
    git(&["init", "-q"]);
    fs::write(work.join("keep.txt"), "keep").unwrap();
    git(&["add", "-A"]);
    git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
    fs::create_dir_all(&data).unwrap();
    let mut settings = Settings::load(&data).unwrap();
    for decl in [stub_decl("slow-main", vec!["--delay".into(), "60".into()]), stub_decl("gated", vec!["--new-gate".into(), gate.to_string_lossy().into_owned()])] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, pass_checks());
        settings.set_agent(&decl.id, true, &[Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    }
    let sessions = Sessions::open(&root, settings).unwrap();
    let swarm = Swarm { workflow: "wf".into(), workers: vec![Role { name: "helper".into(), agent: "gated".into(), model: None, level: None }], prompt: "A\n".into() };
    let new = New { attach: Vec::new(), dir: work.clone(), agent: "slow-main".into(), model: None, level: None, text: "go".into(), swarm: Some(swarm), goal: false, permission: Default::default(), automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    let refs = work.join(".git").join("refs").join("ely").join(&id);
    let start = Instant::now();
    while !refs.join("1").exists() {
        assert!(start.elapsed() < WAIT, "the turn never made its checkpoint");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    fs::write(refs.join("1.lock"), "").unwrap();
    let ticket = "abcdefabcdefabcdefabcdefabcdef03";
    sessions.ask(None, &work, "helper", ticket, "hello".into()).unwrap();
    while !gate.join("new").exists() {
        assert!(start.elapsed() < WAIT, "the Worker never opened its session");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let meta = root.join(&id).join("session.json");
    let mut notes = sessions.subscribe();
    let release = async {
        let start = Instant::now();
        while meta.exists() && start.elapsed() < WAIT {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        fs::write(gate.join("release"), b"1").unwrap();
    };
    let (deleted, ()) = tokio::join!(sessions.delete(&id), release);
    let reply = sessions.wait(ticket, WAIT).await;
    let kept = meta.exists() && sessions.list().iter().any(|m| m.id == id);
    let saved: Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
    let mut pushed = false;
    loop {
        match notes.try_recv() {
            Ok(ely::session::Note::Session { id: n, meta: Some(m) }) => pushed |= n == id && m.workers[0].acp.is_some(),
            Ok(_) | Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(_) => break,
        }
    }
    fs::remove_file(refs.join("1.lock")).unwrap();
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&dir).unwrap();
    assert!(deleted.is_err() && kept, "the failed delete keeps the session: {deleted:?}");
    assert!(saved["workers"][0]["acp"].is_string() && pushed, "the Worker's ACP id is saved and pushed: {saved}");
    match reply {
        Ok(ely::session::Asked::Reply(r)) => assert!(r.contains("hello"), "{r}"),
        Ok(ely::session::Asked::Pending(t)) => panic!("still pending: {t}"),
        Err(e) => panic!("consult lost: {e}"),
    }
}

/// T21 (B451, B458): a Worker role name read back from session.json is checked before it names a thread file; a 65-character one an older Core accepted still opens.
#[tokio::test(flavor = "multi_thread")]
async fn a_worker_role_in_session_json_must_be_a_role_name() {
    let dir = workdir("swarm-role-name");
    let (root, work) = (dir.join("sessions"), dir.join("w"));
    fs::create_dir_all(&work).unwrap();
    let mut settings = Settings::load(&dir).unwrap();
    let decl = stub_decl("fast", Vec::new());
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, pass_checks());
    settings.set_agent("fast", true, &[Found { id: "fast".into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    let sessions = Sessions::open(&root, settings.clone()).unwrap();
    let swarm = Swarm { workflow: "wf".into(), workers: vec![Role { name: "helper".into(), agent: "fast".into(), model: None, level: None }], prompt: "A\n".into() };
    let new = New { attach: Vec::new(), dir: work.clone(), agent: "fast".into(), model: None, level: None, text: "go".into(), swarm: Some(swarm), goal: false, permission: Default::default(), automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    let start = Instant::now();
    while sessions.list().iter().any(|m| m.id == id && m.status == Status::Running) {
        assert!(start.elapsed() < WAIT, "the first turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let bad = Swarm { workflow: "wf".into(), workers: vec![Role { name: "fine".into(), agent: "fast".into(), model: None, level: None }, Role { name: "Bad_Name".into(), agent: "fast".into(), model: None, level: None }], prompt: "B\n".into() };
    let refused = sessions.set_swarm(&id, Some(bad)).await.map(drop);
    let made = ["Bad_Name.jsonl", "fine.jsonl"].iter().any(|f| root.join(&id).join(f).exists());
    idle(&sessions).await;
    drop(sessions);
    let meta = root.join(&id).join("session.json");
    let text = fs::read_to_string(&meta).unwrap();
    let long = "a".repeat(65);
    fs::write(&meta, text.replace("\"helper\"", &format!("\"{long}\""))).unwrap();
    let kept = Sessions::open(&root, settings.clone()).map(|s| s.list().iter().any(|m| m.id == id));
    fs::write(&meta, text.replace("\"helper\"", "\"../escape\"")).unwrap();
    let reopened = Sessions::open(&root, settings).unwrap().skipped().to_vec();
    let escaped = dir.join("sessions").join("escape.jsonl").exists();
    fs::remove_dir_all(&dir).unwrap();
    assert!(refused.is_err_and(|e| format!("{e:?}").contains("not a role name")) && !made, "set_swarm checks role names before making a thread");
    assert!(text.contains("\"helper\"") && !text.contains("Bad_Name"), "the refused switch leaves session.json: {text}");
    assert!(matches!(kept, Ok(true)), "a 65-character role an older Core accepted still opens: {kept:?}");
    assert!(reopened.len() == 1 && reopened[0].reason.contains("not a role name"), "{reopened:?}");
    assert!(!escaped, "a thread file was made outside the session home");
}

#[tokio::test(flavor = "multi_thread")]
async fn mid_session_swarm_admission_rejects_running_main_retry_wait_and_running_worker_and_survives_restart() {
    let dir = workdir("swarm-admission");
    let (s1, w1, w2, w3) = (dir.join("sessions"), dir.join("w1"), dir.join("w2"), dir.join("w3"));
    for d in [&w1, &w2, &w3] {
        fs::create_dir_all(d).unwrap();
    }
    let mut settings = Settings::load(&dir).unwrap();
    let state = dir.join("state");
    fs::create_dir_all(&state).unwrap();
    let slow_main = stub_decl("slow-main", vec!["--delay".into(), "2".into()]);
    let login = stub_decl("login", vec!["--login".into()]);
    let slow_worker = stub_decl("slow-worker", vec!["--slow".into(), "2".into()]);
    let fast = stub_decl("fast", vec!["--load".into(), state.to_string_lossy().into_owned()]);
    for decl in [&slow_main, &login, &slow_worker, &fast] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(decl, pass_checks());
        let found = [Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
        settings.set_agent(&decl.id, true, &found).unwrap();
    }
    let sessions = Sessions::open(&s1, settings.clone()).unwrap();

    let mk_swarm = |wf: &str, worker_agent: &str| Swarm {
        workflow: wf.into(),
        workers: vec![Role { name: "helper".into(), agent: worker_agent.into(), model: None, level: None }],
        prompt: format!("PROMPT-{wf}\n"),
    };

    // 1. Active main turn -> Running.
    let m_main = sessions
        .create(New { attach: Vec::new(), dir: w1.clone(), agent: "slow-main".into(), model: None, level: None, text: "busy".into(), swarm: None, goal: false, permission: Default::default(), automation: None, remote: false })
        .unwrap();
    let err = sessions.set_swarm(&m_main.id, Some(mk_swarm("wf", "fast"))).await.unwrap_err();
    assert!(matches!(err, ely::session::SessionError::Running(_)), "{err:?}");
    sessions.stop(&m_main.id).await.unwrap();

    // 2. Goal retry wait -> Running.
    let m_retry = sessions
        .create(New { attach: Vec::new(), dir: w2.clone(), agent: "login".into(), model: None, level: None, text: "retry".into(), swarm: None, goal: true, permission: Default::default(), automation: None, remote: false })
        .unwrap();
    let t0 = Instant::now();
    while !sessions.list().into_iter().any(|m| m.id == m_retry.id && m.retry_at.is_some()) {
        assert!(t0.elapsed() < WAIT, "never entered retrying");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let err = sessions.set_swarm(&m_retry.id, Some(mk_swarm("wf", "fast"))).await.unwrap_err();
    assert!(matches!(err, ely::session::SessionError::Running(_)), "{err:?}");
    assert!(!sessions.close_if_idle(), "a Goal retry wait must keep Core open");
    sessions.stop(&m_retry.id).await.unwrap();

    // 3. Idle main turn BUT a Worker is still running -> Running; once Worker finishes, disable succeeds and drops tickets.
    let m_wk = sessions
        .create(New { attach: Vec::new(),
            dir: w3.clone(),
            agent: "slow-main".into(),
            model: None,
            level: None,
            text: "start".into(),
            swarm: Some(mk_swarm("wf", "slow-worker")),
            goal: false,
            permission: Default::default(),
            automation: None,
            remote: false,
        })
        .unwrap();
    let ticket = "0123456789abcdef0123456789abcdef";
    sessions.ask(None, &w3, "helper", ticket, "SLOW work".into()).unwrap();
    sessions.stop(&m_wk.id).await.unwrap();
    // Main is Waiting (`turn.is_none()`), yet Worker `helper` is still running its 2 s turn.
    let err = sessions.set_swarm(&m_wk.id, None).await.unwrap_err();
    assert!(matches!(err, ely::session::SessionError::Running(_)), "running Worker must block set_swarm: {err:?}");
    assert!(!sessions.close_if_idle(), "a running Worker must keep Core open");
    let reply = sessions.wait(ticket, Duration::from_secs(10)).await.unwrap();
    assert!(matches!(reply, ely::session::Asked::Reply(_)));
    // Wait briefly for runner loop to mark seat.running = false after delivering watch outcome.
    let t1 = Instant::now();
    loop {
        match sessions.set_swarm(&m_wk.id, None).await {
            Ok(_) => break,
            Err(ely::session::SessionError::Running(_)) if t1.elapsed() < Duration::from_secs(3) => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(e) => panic!("unexpected error after Worker finished: {e:?}"),
        }
    }
    // Ticket dropped by set_swarm.
    assert!(matches!(sessions.wait(ticket, Duration::from_secs(1)).await, Err(ely::session::AskError::NoTicket(_))));

    // 4. Persisted swarm_notice (Off) survives Core restart and delivers once on the next turn.
    let m_persist = sessions
        .create(New { attach: Vec::new(),
            dir: w1.clone(),
            agent: "fast".into(),
            model: None,
            level: None,
            text: "first".into(),
            swarm: Some(mk_swarm("wf", "fast")),
            goal: false,
            permission: Default::default(),
            automation: None,
            remote: false,
        })
        .unwrap();
    let t2 = Instant::now();
    while sessions.list().into_iter().any(|m| m.id == m_persist.id && m.status != Status::Waiting) {
        assert!(t2.elapsed() < WAIT);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.set_swarm(&m_persist.id, None).await.unwrap();
    // The first turn's title is a follow-up, which Core waits for.
    idle(&sessions).await;
    assert!(sessions.close_if_idle(), "Core stayed open with every session idle");
    idle(&sessions).await;
    drop(sessions);

    let reopened = Sessions::open(&s1, settings).unwrap();
    reopened.send(&m_persist.id, "after-restart".into(), Vec::new(), false).unwrap();
    let t3 = Instant::now();
    while reopened.list().into_iter().any(|m| m.id == m_persist.id && m.status != Status::Waiting) {
        assert!(t3.elapsed() < WAIT);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let evs = ely::store::read(&reopened.thread_path(&m_persist.id, "main").unwrap(), 0, usize::MAX).unwrap();
    let texts: Vec<&str> = evs.iter().filter_map(|e| if let Kind::Text { text } = &e.kind { Some(text.as_str()) } else { None }).collect();
    assert!(texts.last().unwrap().contains("Swarm mode is disabled for this session."), "persisted Off notice lost on restart: {texts:?}");

    reopened.delete(&m_main.id).await.unwrap();
    reopened.delete(&m_retry.id).await.unwrap();
    reopened.delete(&m_wk.id).await.unwrap();
    reopened.delete(&m_persist.id).await.unwrap();
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn swarm_prompt_crash_recovery_stopped_delivery_and_agent_self_cancel_keep_notices_accurate() {
    let dir = workdir("swarm-crash-stop-cancel");
    let (s1, w1, w2, w3, w4) = (dir.join("sessions"), dir.join("w1"), dir.join("w2"), dir.join("w3"), dir.join("w4"));
    for d in [&w1, &w2, &w3, &w4] {
        fs::create_dir_all(d).unwrap();
    }
    let state = dir.join("state");
    fs::create_dir_all(&state).unwrap();
    let mut settings = Settings::load(&dir).unwrap();
    let ack_slow = stub_decl("ack-slow", vec!["--ack".into(), "--delay".into(), "2".into(), "--load".into(), state.to_string_lossy().into_owned()]);
    let self_cancel = stub_decl("self-cancel", vec!["--cancel-on".into(), "2".into(), "--load".into(), state.to_string_lossy().into_owned()]);
    let fast = stub_decl("fast", vec!["--load".into(), state.to_string_lossy().into_owned()]);
    for decl in [&ack_slow, &self_cancel, &fast] {
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(decl, pass_checks());
        let found = [Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
        settings.set_agent(&decl.id, true, &found).unwrap();
    }
    let mk_swarm = |wf: &str, prompt: &str| Swarm {
        workflow: wf.into(),
        workers: vec![Role { name: "helper".into(), agent: "fast".into(), model: None, level: None }],
        prompt: format!("{prompt}\n"),
    };
    async fn wait_idle(sessions: &Sessions, id: &str) {
        let t0 = Instant::now();
        while sessions.list().into_iter().any(|m| m.id == id && m.status != Status::Waiting) {
            assert!(t0.elapsed() < WAIT, "session {id} did not settle");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    let main_texts = |sessions: &Sessions, id: &str| -> Vec<String> {
        ely::store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX)
            .unwrap()
            .into_iter()
            .filter_map(|e| if let Kind::Text { text } = e.kind { Some(text) } else { None })
            .collect()
    };

    // 1. Crash windows: (a) orphan prompt.<hex>.md written before session.json commit; (b) leftover prompt file after disable commit.
    {
        let sessions = Sessions::open(&s1, settings.clone()).unwrap();
        let m_a = sessions
            .create(New { attach: Vec::new(), dir: w1.clone(), agent: "fast".into(), model: None, level: None, text: "seed-a".into(), swarm: None, goal: false, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        wait_idle(&sessions, &m_a.id).await;
        sessions.set_swarm(&m_a.id, Some(mk_swarm("wf-a", "PROMPT-COMMITTED-A"))).await.unwrap();
        let orphan = s1.join(&m_a.id).join("prompt.0123456789abcdef0123456789abcdef.md");
        fs::write(&orphan, "PROMPT-UNCOMMITTED-B\n").unwrap();

        let m_b = sessions
            .create(New { attach: Vec::new(), dir: w2.clone(), agent: "fast".into(), model: None, level: None, text: "seed-b".into(), swarm: Some(mk_swarm("wf-b", "PROMPT-B")), goal: false, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        wait_idle(&sessions, &m_b.id).await;
        sessions.set_swarm(&m_b.id, None).await.unwrap();
        let leftover = s1.join(&m_b.id).join("prompt.md");
        fs::write(&leftover, "STALE-AFTER-DISABLE\n").unwrap();
        idle(&sessions).await;
        drop(sessions);

        let reopened = Sessions::open(&s1, settings.clone()).unwrap();
        assert!(!orphan.exists(), "orphan uncommitted prompt snapshot must be pruned on open");
        assert!(!leftover.exists(), "leftover disabled prompt snapshot must be pruned on open");

        reopened.send(&m_a.id, "after-crash-a".into(), Vec::new(), false).unwrap();
        wait_idle(&reopened, &m_a.id).await;
        let t_a = main_texts(&reopened, &m_a.id).pop().unwrap();
        assert!(t_a.contains("PROMPT-COMMITTED-A") && !t_a.contains("PROMPT-UNCOMMITTED-B"), "{t_a}");

        reopened.send(&m_b.id, "after-crash-b".into(), Vec::new(), false).unwrap();
        wait_idle(&reopened, &m_b.id).await;
        let t_b = main_texts(&reopened, &m_b.id).pop().unwrap();
        assert!(t_b.contains("Swarm mode is disabled for this session."), "{t_b}");

        reopened.delete(&m_a.id).await.unwrap();
        reopened.delete(&m_b.id).await.unwrap();
    }

    // 2. Prompt dispatched (`stub: started`) then locally stopped -> `had_swarm` already persisted, so disabling emits Off and switching emits Changed.
    {
        let sessions = Sessions::open(&s1, settings.clone()).unwrap();
        let m_off = sessions
            .create(New { attach: Vec::new(), dir: w3.clone(), agent: "ack-slow".into(), model: None, level: None, text: "boot-off".into(), swarm: Some(mk_swarm("wf-a", "PROMPT-A")), goal: false, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        let t0 = Instant::now();
        while !main_texts(&sessions, &m_off.id).iter().any(|t| t.contains("stub: started")) {
            assert!(t0.elapsed() < WAIT, "never saw stub: started");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        sessions.stop(&m_off.id).await.unwrap();
        sessions.set_swarm(&m_off.id, None).await.unwrap();
        let m_chg = sessions
            .create(New { attach: Vec::new(), dir: w4.clone(), agent: "ack-slow".into(), model: None, level: None, text: "boot-chg".into(), swarm: Some(mk_swarm("wf-a", "PROMPT-A")), goal: false, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        let t1 = Instant::now();
        while !main_texts(&sessions, &m_chg.id).iter().any(|t| t.contains("stub: started")) {
            assert!(t1.elapsed() < WAIT, "never saw stub: started on m_chg");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        sessions.stop(&m_chg.id).await.unwrap();
        sessions.set_swarm(&m_chg.id, Some(mk_swarm("wf-b", "PROMPT-B"))).await.unwrap();
        // Verify both persisted run flags AND actual live turn delivery of Off / Changed after the stopped first turn.
        let disk_off: Value = serde_json::from_slice(&fs::read(s1.join(&m_off.id).join("session.json")).unwrap()).unwrap();
        assert_eq!(disk_off["swarm_notice"], "off", "stopped Swarm turn must set Off on disable: {disk_off}");
        assert_eq!(disk_off["had_swarm"], true);
        let disk_chg: Value = serde_json::from_slice(&fs::read(s1.join(&m_chg.id).join("session.json")).unwrap()).unwrap();
        assert_eq!(disk_chg["swarm_notice"], "changed", "stopped Swarm turn must set Changed on switch: {disk_chg}");
        assert_eq!(disk_chg["had_swarm"], true);
        sessions.send(&m_off.id, "after-stop-off".into(), Vec::new(), false).unwrap();
        sessions.send(&m_chg.id, "after-stop-chg".into(), Vec::new(), false).unwrap();
        wait_idle(&sessions, &m_off.id).await;
        wait_idle(&sessions, &m_chg.id).await;
        let off_reply = main_texts(&sessions, &m_off.id).pop().unwrap();
        assert!(off_reply.contains("Swarm mode is disabled for this session."), "stopped Swarm turn lost Off notice: {off_reply}");
        let chg_reply = main_texts(&sessions, &m_chg.id).pop().unwrap();
        assert!(chg_reply.contains("Available Worker roles are now: helper.") && chg_reply.contains("PROMPT-B"), "stopped Swarm turn lost Changed notice: {chg_reply}");
        sessions.delete(&m_off.id).await.unwrap();
        sessions.delete(&m_chg.id).await.unwrap();
    }

    // 3. Agent self-cancelled (`StopReason::Cancelled` without local stop) must NOT clear pending Workflow notice, so the next normal turn still delivers it.
    {
        let sessions = Sessions::open(&s1, settings.clone()).unwrap();
        let m_sc = sessions
            .create(New { attach: Vec::new(), dir: w1.clone(), agent: "self-cancel".into(), model: None, level: None, text: "plain-1".into(), swarm: None, goal: false, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        wait_idle(&sessions, &m_sc.id).await;
        sessions.set_swarm(&m_sc.id, Some(mk_swarm("wf-sc", "PROMPT-SC"))).await.unwrap();
        // Prompt #2 triggers stub `--cancel-on 2` (returns StopReason::Cancelled without local stop).
        sessions.send(&m_sc.id, "will-self-cancel".into(), Vec::new(), false).unwrap();
        wait_idle(&sessions, &m_sc.id).await;
        // Prompt #3 completes normally and must still receive PROMPT-SC!
        sessions.send(&m_sc.id, "after-self-cancel".into(), Vec::new(), false).unwrap();
        wait_idle(&sessions, &m_sc.id).await;
        let last = main_texts(&sessions, &m_sc.id).pop().unwrap();
        assert!(last.contains("PROMPT-SC"), "agent self-cancel must not clear pending Swarm notice: {last}");
        // Idle `ask` must fail with NoSession (single-lock owner check).
        assert!(matches!(sessions.ask(None, &w1, "helper", "abcdef0123456789abcdef0123456789", "late".into()), Err(ely::session::AskError::NoSession(_))));
        sessions.delete(&m_sc.id).await.unwrap();
    }

    // 4. Mismatched session.json id inside directory A must fail Sessions::open WITHOUT deleting A's committed prompt snapshot.
    {
        let bad_root = dir.join("sessions-bad-id");
        let id_a = "11111111111111111111111111111111";
        let id_b = "22222222222222222222222222222222";
        let dir_a = bad_root.join(id_a);
        fs::create_dir_all(&dir_a).unwrap();
        let snap = dir_a.join("prompt.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.md");
        fs::write(&snap, "PRECIOUS-A\n").unwrap();
        fs::write(
            dir_a.join("session.json"),
            json!({
                "id": id_b,
                "dir": w1,
                "agent": "fast",
                "title": "wrong",
                "status": "waiting",
                "created": 1,
                "active": 1
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(Sessions::open(&bad_root, settings.clone()).unwrap().skipped().len(), 1, "a mismatched session id is skipped");
        assert!(snap.is_file(), "Sessions::open must never delete prompt snapshots before verifying session id and writer lock");
    }

    // 5. Goal + Swarm with repeated agent StopReason::Cancelled must be bounded (3 turns -> Stuck/NoProgress), while MaxTurnRequests continues immediately on the same hot agent.
    {
        let mut s_goal = settings.clone();
        let cancel_all = stub_decl("cancel-all", vec!["--cancel-from".into(), "1".into()]);
        // Without `--load`, closing the hot agent on turn 1 would fail turn 2 with NoLoad, proving the hot process stays alive.
        let max_turn = stub_decl("max-turn", vec!["--max-turn-on".into(), "1".into()]);
        for decl in [&cancel_all, &max_turn] {
            s_goal.add_custom(decl.clone()).unwrap();
            s_goal.set_checks(decl, pass_checks());
            let found = [Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }];
            s_goal.set_agent(&decl.id, true, &found).unwrap();
        }
        let sessions = Sessions::open(&s1, s_goal).unwrap();

        let m_loop = sessions
            .create(New { attach: Vec::new(), dir: w1.clone(), agent: "cancel-all".into(), model: None, level: None, text: "goal-cancel".into(), swarm: Some(mk_swarm("wf-c", "PROMPT-C")), goal: true, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        let t0 = Instant::now();
        while !sessions.list().into_iter().any(|m| m.id == m_loop.id && m.status == Status::Stuck) {
            assert!(t0.elapsed() < WAIT, "repeated Cancelled on Goal+Swarm never settled to Stuck");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let evs = ely::store::read(&sessions.thread_path(&m_loop.id, "main").unwrap(), 0, usize::MAX).unwrap();
        let user_count = evs.iter().filter(|e| matches!(e.kind, Kind::User { .. })).count();
        assert_eq!(user_count, 3, "Goal+Swarm repeated Cancelled must stop after IDLE_LIMIT (3) turns, got {user_count}");
        assert!(evs.iter().any(|e| matches!(e.kind, Kind::Error { kind: Some(ely::protocol::ErrorKind::NoProgress), .. })));

        // Single MaxTurnRequests in Goal continues immediately without 60 s retry wait or closing the hot agent.
        let m_mt = sessions
            .create(New { attach: Vec::new(), dir: w2.clone(), agent: "max-turn".into(), model: None, level: None, text: "goal-mt".into(), swarm: None, goal: true, permission: Default::default(), automation: None, remote: false })
            .unwrap();
        let mt_start = Instant::now();
        while !sessions.list().into_iter().any(|m| m.id == m_mt.id && m.status == Status::Stuck) {
            assert!(mt_start.elapsed() < Duration::from_secs(10), "MaxTurnRequests must continue without 60 s retry wait");
            assert!(!sessions.list().into_iter().any(|m| m.id == m_mt.id && m.retry_at.is_some()), "MaxTurnRequests must not enter retry delay");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mt_meta = sessions.list().into_iter().find(|m| m.id == m_mt.id).unwrap();
        assert!(mt_meta.acp.is_some());
        let mt_evs = ely::store::read(&sessions.thread_path(&m_mt.id, "main").unwrap(), 0, usize::MAX).unwrap();
        let mt_texts: Vec<&str> = mt_evs.iter().filter_map(|e| if let Kind::Text { text } = &e.kind { Some(text.as_str()) } else { None }).collect();
        assert!(mt_texts.iter().any(|t| t.contains("max-turn-1")) && mt_texts.iter().any(|t| t.contains("Continue")), "{mt_texts:?}");
        // Only the final NoProgress error exists; turn 1 MaxTurnRequests recorded no agent error and kept the same hot process.
        let non_np_errors = mt_evs.iter().filter(|e| matches!(e.kind, Kind::Error { kind, .. } if kind != Some(ely::protocol::ErrorKind::NoProgress))).count();
        assert_eq!(non_np_errors, 0, "MaxTurnRequests must not record a turn failure error");

        sessions.delete(&m_loop.id).await.unwrap();
        sessions.delete(&m_mt.id).await.unwrap();
    }

    fs::remove_dir_all(&dir).unwrap();
}

/// A Swarm setting: workflow name, roles and prompt, or off.
type Setting = Option<(&'static str, Vec<&'static str>, &'static str)>;

fn setting() -> impl proptest::strategy::Strategy<Value = Setting> {
    use proptest::prelude::*;
    let roles = prop::sample::subsequence(vec!["r1", "r2"], 1..=2);
    prop::option::weighted(0.75, (prop::sample::select(vec!["wa", "wb"]), roles, prop::sample::select(vec!["PA", "PB"])))
}

fn swarm_of(s: &Setting) -> Option<Swarm> {
    s.as_ref().map(|(w, roles, prompt)| Swarm { workflow: (*w).into(), workers: roles.iter().map(|r| Role { name: (*r).into(), agent: "fast".into(), model: None, level: None }).collect(), prompt: format!("{prompt}\n") })
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig { cases: 8, failure_persistence: None, max_shrink_iters: 8, ..Default::default() })]

    /// I16: across random idle Swarm switches each followed by a turn, the next prompt carries the workflow prompt at creation, the changed notice with the new roles and prompt after a change, the off notice after turning off a Swarm the agent was told about, and nothing after a no-op.
    #[test]
    fn i16_swarm_switches_reach_the_next_prompt_as_the_model_says(first in setting(), steps in proptest::collection::vec(setting(), 1..6)) {
        tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap().block_on(async move {
            static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let dir = workdir(&format!("props-swarm-switch-{}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
            let work = dir.join("w");
            fs::create_dir_all(&work).unwrap();
            let mut settings = Settings::load(&dir).unwrap();
            for decl in [stub_decl("main", Vec::new()), stub_decl("fast", Vec::new())] {
                settings.add_custom(decl.clone()).unwrap();
                settings.set_checks(&decl, pass_checks());
                settings.set_agent(&decl.id, true, &[Found { id: decl.id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
            }
            let sessions = Sessions::open(&dir.join("sessions"), settings).unwrap();
            let new = New { attach: Vec::new(), dir: work.clone(), agent: "main".into(), model: None, level: None, text: "m0".into(), swarm: swarm_of(&first), goal: false, permission: Default::default(), automation: None, remote: false };
            let id = sessions.create(new).unwrap().id;
            let reply = |n: usize| {
                let sessions = sessions.clone();
                let id = id.clone();
                async move {
                    let start = Instant::now();
                    loop {
                        let events = ely::store::read(&sessions.thread_path(&id, "main").unwrap(), 0, 10_000).unwrap();
                        let done = sessions.list().into_iter().any(|m| m.id == id && m.status == Status::Waiting);
                        let text = events.iter().rev().find_map(|e| if let Kind::Text { text } = &e.kind { Some(text.clone()) } else { None });
                        if let Some(t) = text.filter(|t| done && t.ends_with(&format!("m{n}"))) {
                            return t;
                        }
                        assert!(start.elapsed() < WAIT, "turn m{n} never ended");
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                }
            };
            let mut wrong = Vec::new();
            let got = reply(0).await;
            if let Some((_, _, prompt)) = &first && (!got.contains(prompt) || got.contains("has changed")) {
                wrong.push(format!("creation: {got}"));
            }
            let (mut cur, mut told) = (first.clone(), first.is_some());
            for (i, step) in steps.iter().enumerate() {
                let n = i + 1;
                sessions.set_swarm(&id, swarm_of(step)).await.unwrap();
                sessions.send(&id, format!("m{n}"), Vec::new(), false).unwrap();
                let got = reply(n).await;
                let fine = match (&cur, step) {
                    (a, b) if a == b => got == format!("stub: m{n}"),
                    (_, None) => {
                        let fine = if told { got.contains("Swarm mode is disabled") } else { got == format!("stub: m{n}") };
                        told = false;
                        fine
                    }
                    (_, Some((_, roles, prompt))) => {
                        told = true;
                        got.contains(&format!("Available Worker roles are now: {}.", roles.join(", "))) && got.contains(prompt)
                    }
                };
                if !fine {
                    wrong.push(format!("step {n} {cur:?} -> {step:?}: {got}"));
                }
                cur = step.clone();
            }
            sessions.delete(&id).await.unwrap();
            idle(&sessions).await;
            drop(sessions);
            fs::remove_dir_all(&dir).unwrap();
            assert!(wrong.is_empty(), "first {first:?}, steps {steps:?}: {wrong:#?}");
        });
    }
}

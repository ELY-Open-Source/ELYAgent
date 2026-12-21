mod common;

use std::ffi::OsString;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::link::{HubFrame, decode_hub_frame, encode_text};
use ely::server::{self, Core};

const TOKEN: &str = "remote-tier-token";
const WAIT: Duration = Duration::from_secs(30);

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A hub that pairs any code and relays one uplink: text sent in `to_core` reaches Core as connection `c1`, Core's frames come out of `from_core`.
struct Hub {
    url: String,
    to_core: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    from_core: mpsc::UnboundedReceiver<HubFrame>,
}

async fn hub() -> Hub {
    let (frames, from_core) = mpsc::unbounded_channel::<HubFrame>();
    let to_core = Arc::new(Mutex::new(None));
    let state = (to_core.clone(), frames);
    let app = Router::new()
        .route("/api/pair", post(|| async { Json(json!({ "id": "m_self0001", "kind": "machine", "name": "Self", "token": "tok_remote_tier" })) }))
        .route("/api/machines", get(|| async { Json(json!([])) }))
        .route("/api/uplink", get(uplink))
        .with_state(state);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Hub { url, to_core, from_core }
}

type HubState = (Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>, mpsc::UnboundedSender<HubFrame>);

async fn uplink(State((to_core, frames)): State<HubState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| relay(socket, to_core, frames)).into_response()
}

async fn relay(mut socket: WebSocket, to_core: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>, frames: mpsc::UnboundedSender<HubFrame>) {
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    socket.send(Message::Text("O c1".into())).await.unwrap();
    *to_core.lock().unwrap() = Some(tx);
    loop {
        tokio::select! {
            Some(text) = rx.recv() => if socket.send(Message::Text(encode_text("c1", &text).into())).await.is_err() { break },
            msg = socket.recv() => match msg {
                Some(Ok(Message::Text(t))) if t.as_str() == "ping" => { let _ = socket.send(Message::Text("pong".into())).await; }
                Some(Ok(Message::Text(t))) => if let Some(f) = decode_hub_frame(&WsMsg::Text(t.as_str().into())) { let _ = frames.send(f); },
                Some(Ok(_)) => {}
                _ => break,
            },
        }
    }
}

impl Hub {
    /// Sends one request over the remote connection and returns its answer frame.
    async fn call(&mut self, id: u64, method: &str, params: Value) -> Value {
        let text = json!({ "id": id, "method": method, "params": params }).to_string();
        self.to_core.lock().unwrap().as_ref().expect("uplink connected").send(text).unwrap();
        loop {
            let frame = timeout(WAIT, self.from_core.recv()).await.expect("remote answer").unwrap();
            if let HubFrame::Text { data, .. } = frame {
                let v: Value = serde_json::from_str(&data).unwrap();
                if v["id"] == id {
                    return v;
                }
            }
        }
    }
}

async fn local(port: u16) -> Ws {
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
    let (mut ws, _) = connect_async(req).await.unwrap();
    timeout(WAIT, ws.next()).await.unwrap().unwrap().unwrap();
    ws
}

async fn call_local(ws: &mut Ws, id: u64, method: &str, params: Value) -> Value {
    ws.send(WsMsg::Text(json!({ "id": id, "method": method, "params": params }).to_string().into())).await.unwrap();
    loop {
        if let WsMsg::Text(t) = timeout(WAIT, ws.next()).await.expect("local answer").unwrap().unwrap() {
            let v: Value = serde_json::from_str(t.as_str()).unwrap();
            if v["id"] == id {
                return v;
            }
        }
    }
}

async fn settled(ws: &mut Ws, id: u64, session: &str) {
    let start = Instant::now();
    loop {
        let list = call_local(ws, id, "sessions.list", json!({})).await;
        if list["reply"]["result"]["sessions"].as_array().unwrap().iter().any(|m| m["id"] == session && m["status"] != "running") {
            return;
        }
        assert!(start.elapsed() < WAIT, "session {session} never settled");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

async fn create_from_session(port: u16, session: &str) -> Value {
    from_session(port, json!({ "op": "create", "session": session, "name": "n", "prompt": "p", "rule": { "kind": "every", "minutes": 5 } })).await
}

async fn from_session(port: u16, body: Value) -> Value {
    let res = reqwest::Client::new().post(format!("http://127.0.0.1:{port}/api/automations")).bearer_auth(TOKEN).json(&body).send().await.unwrap();
    res.json().await.unwrap()
}

/// T145 (A89): calls that change this machine's Ely settings are refused over a remote connection and served on loopback; a session prompted remotely cannot create or delete automations until a local prompt follows.
#[tokio::test(flavor = "multi_thread")]
async fn a_remote_device_cannot_change_this_machines_ely_settings() {
    let dir = workdir("remote-tier");
    let work = dir.join("w");
    std::fs::create_dir_all(&work).unwrap();
    let mut settings = Settings::default();
    let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into()], main: Params::default(), worker: Params::default() };
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    settings.save(&dir).unwrap();
    let core = Core::open(&dir, &dir, TOKEN.into(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut hub = hub().await;
    let mut ws = local(port).await;
    let linked = call_local(&mut ws, 1, "link.set", json!({ "via": "cloudflare", "url": hub.url, "code": "ABCD2345" })).await;
    assert_eq!(linked["type"], "reply", "{linked}");
    let start = Instant::now();
    while hub.to_core.lock().unwrap().is_none() {
        assert!(start.elapsed() < WAIT, "the uplink never connected");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    timeout(WAIT, hub.from_core.recv()).await.unwrap().unwrap();

    let dirs = work.display().to_string();
    let restricted = [
        ("agents.update", json!({ "op": "enable", "id": "stub", "on": true })),
        ("agents.login", json!({ "agent": "stub", "method": "m" })),
        ("workflows.save", json!({ "workflow": { "name": "w", "roles": [], "prompt": "p", "default": false, "builtin": false } })),
        ("workflows.delete", json!({ "name": "w" })),
        ("mcp.save", json!({ "revision": "", "servers": { "mcpServers": {} } })),
        ("mcp.check", json!({ "name": "s", "revision": "0" })),
        ("automations.save", json!({ "id": "", "name": "n", "prompt": "p", "dir": dirs, "agent": "stub", "goal": false, "rule": { "kind": "every", "minutes": 5 }, "enabled": true })),
        ("automations.delete", json!({ "id": "i" })),
        ("link.get", Value::Null),
        ("link.set", json!({ "via": "cloudflare", "url": "https://x.test", "code": "ABCD2345" })),
        ("link.deploy", Value::Null),
        ("link.deploy.cancel", Value::Null),
    ];
    let mut remote = Vec::new();
    for (n, (method, params)) in restricted.iter().enumerate() {
        remote.push((method, hub.call(10 + n as u64, method, params.clone()).await));
    }
    let mut here = Vec::new();
    for (n, (method, params)) in restricted.iter().enumerate().filter(|(_, (m, _))| !["link.set", "agents.login", "link.deploy"].contains(m)) {
        here.push((method, call_local(&mut ws, 30 + n as u64, method, params.clone()).await));
    }

    let created = hub.call(50, "session.create", json!({ "dir": dirs, "agent": "stub", "text": "from the phone", "goal": false })).await;
    let session = created["reply"]["result"]["id"].as_str().expect("remote session.create").to_owned();
    settled(&mut ws, 51, &session).await;
    let from_remote = create_from_session(port, &session).await;
    call_local(&mut ws, 52, "session.send", json!({ "session": session, "text": "from this machine" })).await;
    settled(&mut ws, 53, &session).await;
    let from_local = create_from_session(port, &session).await;
    hub.call(54, "session.send", json!({ "session": session, "text": "from the phone again" })).await;
    settled(&mut ws, 55, &session).await;
    let again = create_from_session(port, &session).await;
    let made = from_local["saved"]["automation"]["id"].as_str().unwrap_or_default().to_owned();
    let delete = from_session(port, json!({ "op": "delete", "session": session, "id": made })).await;
    call_local(&mut ws, 56, "session.send", json!({ "session": session, "text": "from this machine again" })).await;
    settled(&mut ws, 57, &session).await;
    let delete_local = from_session(port, json!({ "op": "delete", "session": session, "id": made })).await;

    drop(ws);
    core.stop_link();
    served.abort();
    let weak = Arc::downgrade(&core);
    drop(core);
    let start = Instant::now();
    while weak.strong_count() > 0 {
        assert!(start.elapsed() < WAIT, "Core tasks still hold Core");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    std::fs::remove_dir_all(&dir).unwrap();

    for (method, answer) in &remote {
        assert_eq!(answer["error"]["kind"], "forbidden", "{method} over a remote connection: {answer}");
    }
    for (method, answer) in &here {
        assert_ne!(answer["error"]["kind"], "forbidden", "{method} on loopback: {answer}");
    }
    assert!(from_remote["error"].as_str().is_some_and(|e| e.contains("remote device")), "{from_remote}");
    assert!(from_local["saved"].is_object(), "a local prompt lets the session create automations: {from_local}");
    assert!(again["error"].as_str().is_some_and(|e| e.contains("remote device")), "{again}");
    assert!(delete["error"].as_str().is_some_and(|e| e.contains("remote device")), "{delete}");
    assert!(!made.is_empty() && delete_local["deleted"] == made.as_str(), "a local prompt lets the session delete it: {delete_local}");
}

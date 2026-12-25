mod common;

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, File};
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};

use ely::agents::{Decl, Settings};
use ely::link::{
    HubFrame, SavedLink, cli_cloudflare_in, decode_hub_frame, encode_binary, encode_close, encode_text,
    normalize_code, valid_conn_id,
};
use ely::protocol::{Call, Create, ErrorKind, LinkChoice, Machine, Request, Send as SendMsg, SessionsPage, ThreadRead};
use ely::server::{self, Core};
use ely::text;

struct HubState {
    valid_codes: Mutex<HashMap<String, (String, String)>>,
    rate_limit_code: Mutex<Option<String>>,
    reject_tokens: Mutex<HashSet<String>>,
    pair_delay: Mutex<Duration>,
    pair_hits: Mutex<usize>,
    pair_names: Mutex<Vec<String>>,
    machines_hits: Mutex<usize>,
    peers: Mutex<Vec<Machine>>,
    uplink_count: Mutex<usize>,
    replace_uplinks: Mutex<bool>,
    replaced: Mutex<usize>,
    forbid_uplinks: Mutex<bool>,
    /// Sends incoming hub-side uplink control commands: (open/send/close/revoke).
    uplink_tx: Mutex<Option<mpsc::UnboundedSender<HubCmd>>>,
    /// Receives frames emitted by the machine's `/api/uplink` connection.
    uplink_rx_tx: mpsc::UnboundedSender<HubFrame>,
    connected_tx: Mutex<Option<oneshot::Sender<String>>>,
}

enum HubCmd {
    Open(String),
    Text(String, String),
    Close(String),
    Revoke,
}

struct MockHub {
    base_url: String,
    state: Arc<HubState>,
    uplink_frames: mpsc::UnboundedReceiver<HubFrame>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockHub {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockHub {
    async fn start() -> Self {
        let (uplink_rx_tx, uplink_frames) = mpsc::unbounded_channel();
        let state = Arc::new(HubState {
            valid_codes: Mutex::default(),
            rate_limit_code: Mutex::default(),
            reject_tokens: Mutex::default(),
            pair_delay: Mutex::new(Duration::ZERO),
            pair_hits: Mutex::default(),
            pair_names: Mutex::default(),
            machines_hits: Mutex::default(),
            peers: Mutex::default(),
            uplink_count: Mutex::default(),
            replace_uplinks: Mutex::default(),
            replaced: Mutex::default(),
            forbid_uplinks: Mutex::default(),
            uplink_tx: Mutex::default(),
            uplink_rx_tx,
            connected_tx: Mutex::default(),
        });
        let app = Router::new()
            .route("/api/pair", post(hub_pair))
            .route("/api/machines", get(hub_machines))
            .route("/api/uplink", get(hub_uplink))
            .route("/api/m/{id}", get(hub_tunnel))
            .with_state(state.clone());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self { base_url: format!("http://127.0.0.1:{port}"), state, uplink_frames, task }
    }

    fn allow_code(&self, code: &str, id: &str, token: &str) {
        self.state.valid_codes.lock().unwrap().insert(code.to_owned(), (id.to_owned(), token.to_owned()));
    }

    fn set_peers(&self, peers: Vec<Machine>) {
        *self.state.peers.lock().unwrap() = peers;
    }

    fn arm_connected(&self) -> oneshot::Receiver<String> {
        let (tx, rx) = oneshot::channel();
        *self.state.connected_tx.lock().unwrap() = Some(tx);
        rx
    }

    fn send_cmd(&self, cmd: HubCmd) {
        self.state.uplink_tx.lock().unwrap().as_ref().expect("uplink connected").send(cmd).unwrap();
    }

    async fn next_uplink_frame(&mut self) -> HubFrame {
        timeout(Duration::from_secs(5), self.uplink_frames.recv()).await.expect("timed out waiting for uplink frame").expect("uplink channel closed")
    }
}

async fn hub_pair(State(state): State<Arc<HubState>>, Json(body): Json<Value>) -> Response {
    *state.pair_hits.lock().unwrap() += 1;
    let delay = *state.pair_delay.lock().unwrap();
    if !delay.is_zero() {
        sleep(delay).await;
    }
    let name = body["name"].as_str().unwrap_or("machine").to_owned();
    state.pair_names.lock().unwrap().push(name.clone());
    let kept = name.trim_matches(js_space);
    if kept.is_empty() || kept.encode_utf16().count() > 64 {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request" }))).into_response();
    }
    let code = body["code"].as_str().unwrap_or("");
    if state.rate_limit_code.lock().unwrap().as_deref() == Some(code) {
        return (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": "rate_limited" }))).into_response();
    }
    let entry = state.valid_codes.lock().unwrap().remove(code);
    let Some((id, token)) = entry else {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "invalid_code" }))).into_response();
    };
    Json(json!({ "id": id, "kind": "machine", "name": name, "token": token })).into_response()
}

async fn hub_machines(State(state): State<Arc<HubState>>, headers: HeaderMap) -> Response {
    *state.machines_hits.lock().unwrap() += 1;
    if headers.get(header::AUTHORIZATION).is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(state.peers.lock().unwrap().clone()).into_response()
}

async fn hub_tunnel(UrlPath(_id): UrlPath<String>) -> Response {
    StatusCode::SERVICE_UNAVAILABLE.into_response()
}

async fn hub_uplink(State(state): State<Arc<HubState>>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let token = auth.to_owned();
    *state.uplink_count.lock().unwrap() += 1;
    if state.reject_tokens.lock().unwrap().contains(&token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if *state.forbid_uplinks.lock().unwrap() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if *state.replace_uplinks.lock().unwrap() {
        return upgrade.on_upgrade(move |mut socket| async move {
            socket.send(Message::Close(Some(CloseFrame { code: 1000, reason: "replaced".into() }))).await.expect("send the replacing Close");
            *state.replaced.lock().unwrap() += 1;
        });
    }
    upgrade.on_upgrade(move |socket| drive_mock_uplink(state, token, socket))
}

async fn drive_mock_uplink(state: Arc<HubState>, token: String, mut socket: WebSocket) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    *state.uplink_tx.lock().unwrap() = Some(tx);
    if let Some(waiter) = state.connected_tx.lock().unwrap().take() {
        let _ = waiter.send(token);
    }
    loop {
        tokio::select! {
            cmd = rx.recv() => match cmd {
                Some(HubCmd::Open(c)) => {
                    if socket.send(Message::Text(format!("O {c}").into())).await.is_err() { break; }
                }
                Some(HubCmd::Text(c, data)) => {
                    if socket.send(Message::Text(encode_text(&c, &data).into())).await.is_err() { break; }
                }
                Some(HubCmd::Close(c)) => {
                    if socket.send(Message::Text(encode_close(&c).into())).await.is_err() { break; }
                }
                Some(HubCmd::Revoke) => {
                    let _ = socket.send(Message::Close(Some(CloseFrame { code: 4001, reason: "revoked".into() }))).await;
                    break;
                }
                None => break,
            },
            msg = socket.recv() => match msg {
                Some(Ok(Message::Text(text))) => {
                    if text.as_str() == "ping" {
                        let _ = socket.send(Message::Text("pong".into())).await;
                        continue;
                    }
                    if let Some(frame) = decode_hub_frame(&WsMsg::Text(text.as_str().into())) {
                        let _ = state.uplink_rx_tx.send(frame);
                    }
                }
                Some(Ok(Message::Binary(bin))) => {
                    if let Some(frame) = decode_hub_frame(&WsMsg::Binary(bin)) {
                        let _ = state.uplink_rx_tx.send(frame);
                    }
                }
                Some(Ok(Message::Close(_))) | None => break,
                _ => {}
            }
        }
    }
}

async fn connect_local_ws(port: u16, token: &str) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert(AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {token}")).unwrap());
    let (mut ws, _) = connect_async(req).await.unwrap();
    let hello: Value = match ws.next().await.unwrap().unwrap() {
        WsMsg::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
        other => panic!("expected hello, got {other:?}"),
    };
    assert_eq!(hello["type"], "hello");
    ws
}

async fn call_ws(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    id: u64,
    call: Call,
) -> Value {
    let raw = serde_json::to_string(&Request { id, call }).unwrap();
    ws.send(WsMsg::Text(raw.into())).await.unwrap();
    loop {
        let msg = timeout(Duration::from_secs(5), ws.next()).await.unwrap().unwrap().unwrap();
        let WsMsg::Text(t) = msg else { continue };
        let v: Value = serde_json::from_str(t.as_str()).unwrap();
        if v["id"].as_u64() == Some(id) {
            return v;
        }
    }
}

fn enable_stub_agent(dir: &std::path::Path) {
    let mut settings = Settings::load(dir).unwrap();
    let decl = Decl {
        id: "stub".into(),
        name: "Stub".into(),
        detect: common::STUB.into(),
        command: vec![common::STUB.into()],
        main: ely::agents::Params::default(),
        worker: ely::agents::Params::default(),
    };
    settings.add_custom(decl).unwrap();
    let found = vec![ely::agents::Found { id: "stub".into(), path: common::STUB.into(), version: Ok("0.1".into()) }];
    settings.set_checks(
        &settings.custom[0].clone(),
        ely::check::ITEMS.into_iter().map(|i| (i, ely::check::Outcome::Pass)).collect(),
    );
    settings.set_agent("stub", true, &found).unwrap();
    settings.save(dir).unwrap();
}

#[tokio::test]
async fn link_set_persists_connects_uplink_coalesces_watched_events_and_stops_on_revoke() {
    let dir = common::workdir("link-e2e");
    let mut hub = MockHub::start().await;
    hub.allow_code("ABCD2345", "m_self0001", "tok_machine_secret_1");
    *hub.state.rate_limit_code.lock().unwrap() = Some("99999999".to_owned());
    hub.set_peers(vec![
        Machine { id: "m_self0001".into(), name: "Self".into(), online: true, login: None },
        Machine { id: "m_peer0002".into(), name: "MacBook".into(), online: true, login: None },
    ]);

    let core = Core::open(&dir, &dir, "local_tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_task = tokio::spawn(server::serve(listener, core.clone()));

    let mut ws = connect_local_ws(port, "local_tok").await;

    // 1. Initial unlinked state + error mapping (invalid URL, invalid code, 429).
    let initial = call_ws(&mut ws, 1, Call::LinkGet).await;
    assert_eq!(initial["reply"]["result"], json!({ "via": null, "online": false, "revoked": false, "expired": false }));

    let bad_url = call_ws(&mut ws, 3, Call::LinkSet(LinkChoice::Cloudflare { url: "ftp://bad".into(), code: "ABCD2345".into() })).await;
    assert_eq!(bad_url["error"]["kind"], serde_json::to_value(ErrorKind::BadRequest).unwrap());

    let wrong_code = call_ws(&mut ws, 4, Call::LinkSet(LinkChoice::Cloudflare { url: hub.base_url.clone(), code: "22222222".into() })).await;
    assert_eq!(wrong_code["error"]["kind"], serde_json::to_value(ErrorKind::InvalidCode).unwrap());

    let limited = call_ws(&mut ws, 5, Call::LinkSet(LinkChoice::Cloudflare { url: hub.base_url.clone(), code: "99999999".into() })).await;
    assert_eq!(limited["error"]["kind"], serde_json::to_value(ErrorKind::RateLimited).unwrap());

    // 2. Valid pairing saves link.json, connects /api/uplink, exposes peer machine (filtering self), and keeps token private.
    let connected = hub.arm_connected();
    let linked = call_ws(&mut ws, 6, Call::LinkSet(LinkChoice::Cloudflare { url: hub.base_url.clone(), code: "abcd-2345".into() })).await;
    assert_eq!(linked["type"], "reply");
    assert_eq!(timeout(Duration::from_secs(5), connected).await.unwrap().unwrap(), "tok_machine_secret_1");

    let saved = SavedLink::load(&dir).unwrap().unwrap();
    assert_eq!(saved, SavedLink::Cloudflare { url: hub.base_url.clone(), id: "m_self0001".into(), token: "tok_machine_secret_1".into() });
    // The hub hears of the connection a moment before Core marks itself online.
    let mut status = call_ws(&mut ws, 7, Call::LinkGet).await;
    for _ in 0..100 {
        if status["reply"]["result"]["online"] == true {
            break;
        }
        sleep(Duration::from_millis(20)).await;
        status = call_ws(&mut ws, 7, Call::LinkGet).await;
    }
    assert_eq!(status["reply"]["result"], json!({ "via": { "via": "cloudflare", "url": hub.base_url }, "online": true, "revoked": false, "expired": false }));
    assert!(!status.to_string().contains("tok_machine_secret_1"));

    let http = reqwest::Client::new();
    let machines: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(machines.len(), 2);
    assert_eq!(machines[0].id, "local");
    assert_eq!(machines[1], Machine { id: "m_peer0002".into(), name: "MacBook".into(), online: true, login: None });

    // 3. Remote tunnel through /api/uplink: hello arrives, loopback-only link.get/link.set are forbidden, sessions.list works.
    hub.send_cmd(HubCmd::Open("c_remote_1".into()));
    let HubFrame::Text { conn_id, data } = hub.next_uplink_frame().await else { panic!("expected hello text") };
    assert_eq!(conn_id, "c_remote_1");
    assert_eq!(serde_json::from_str::<Value>(&data).unwrap()["type"], "hello");

    hub.send_cmd(HubCmd::Text("c_remote_1".into(), r#"{"id":1,"method":"link.get"}"#.into()));
    let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { panic!("expected fail") };
    assert_eq!(serde_json::from_str::<Value>(&data).unwrap()["error"]["kind"], "forbidden");

    hub.send_cmd(HubCmd::Text(
        "c_remote_1".into(),
        r#"{"id":2,"method":"link.set","params":{"via":"cloudflare","url":"https://x.test","code":"ABCD2345"}}"#.into(),
    ));
    let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { panic!("expected fail") };
    assert_eq!(serde_json::from_str::<Value>(&data).unwrap()["error"]["kind"], "forbidden");

    hub.send_cmd(HubCmd::Text("c_remote_1".into(), r#"{"id":3,"method":"sessions.list","params":{}}"#.into()));
    let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { panic!("expected reply") };
    assert_eq!(serde_json::from_str::<Value>(&data).unwrap()["reply"]["method"], "sessions.list");

    // 4. Revocation (Close 4001) sets online=false, revoked=true, stops reconnecting, and clears HttpRemote so /api/machines stops hitting Hub.
    let count_before = *hub.state.uplink_count.lock().unwrap();
    let hits_before_revoke = *hub.state.machines_hits.lock().unwrap();
    assert_eq!(hits_before_revoke, 1);
    hub.send_cmd(HubCmd::Revoke);
    sleep(Duration::from_millis(800)).await;
    assert_eq!(*hub.state.uplink_count.lock().unwrap(), count_before, "revoked uplink must not reconnect");
    let after_revoke = call_ws(&mut ws, 8, Call::LinkGet).await;
    assert_eq!(after_revoke["reply"]["result"]["online"], false);
    assert_eq!(after_revoke["reply"]["result"]["revoked"], true);
    let local_only: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(local_only.len(), 1);
    assert_eq!(local_only[0].id, "local");
    assert_eq!(*hub.state.machines_hits.lock().unwrap(), hits_before_revoke, "revoked Core must not keep querying Hub /api/machines");

    // 4b. Re-pairing after revocation restores a live uplink and /api/machines remote listing.
    hub.allow_code("FFFF2345", "m_self0001", "tok_machine_secret_2");
    let re_paired = hub.arm_connected();
    let linked2 = call_ws(&mut ws, 9, Call::LinkSet(LinkChoice::Cloudflare { url: hub.base_url.clone(), code: "ffff-2345".into() })).await;
    assert_eq!(linked2["type"], "reply");
    assert_eq!(timeout(Duration::from_secs(5), re_paired).await.unwrap().unwrap(), "tok_machine_secret_2");
    let restored: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(restored.len(), 2);
    assert_eq!(*hub.state.machines_hits.lock().unwrap(), hits_before_revoke + 1);

    // 5. Restarting Core loads link.json and reconnects automatically; HTTP 401 dial rejection also revokes and clears HttpRemote.
    drop(ws);
    core.stop_link();
    server_task.abort();
    drop(core);

    let reconnected = hub.arm_connected();
    let core2 = Core::open(&dir, &dir, "local_tok_2".into(), OsString::new()).unwrap();
    core2.start_link();
    assert_eq!(timeout(Duration::from_secs(5), reconnected).await.unwrap().unwrap(), "tok_machine_secret_2");
    core2.stop_link();
    drop(core2);

    hub.state.reject_tokens.lock().unwrap().insert("tok_machine_secret_2".to_owned());
    let hits_before_401 = *hub.state.machines_hits.lock().unwrap();
    let core3 = Core::open(&dir, &dir, "local_tok_3".into(), OsString::new()).unwrap();
    let listener3 = core3.listen(&dir).await.unwrap();
    let port3 = listener3.local_addr().unwrap().port();
    let server3 = tokio::spawn(server::serve(listener3, core3.clone()));
    core3.start_link();
    let mut ws3 = connect_local_ws(port3, "local_tok_3").await;
    for _ in 0..40 {
        let st = call_ws(&mut ws3, 1, Call::LinkGet).await;
        if st["reply"]["result"]["revoked"] == true {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    let st3 = call_ws(&mut ws3, 2, Call::LinkGet).await;
    assert_eq!(st3["reply"]["result"]["revoked"], true);
    assert_eq!(st3["reply"]["result"]["online"], false);
    let m3: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port3}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok_3")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(m3.len(), 1);
    assert_eq!(m3[0].id, "local");
    assert_eq!(*hub.state.machines_hits.lock().unwrap(), hits_before_401, "401-revoked Core must clear HttpRemote");

    drop(ws3);
    core3.stop_link();
    server3.abort();
    drop(core3);
    fs::remove_dir_all(&dir).unwrap();
}

/// A second less what a busy machine may delay one frame on its way here: Core spaces them as it sends.
const RATE_SECOND: Duration = Duration::from_millis(950);

#[tokio::test]
async fn uplink_coalesces_watched_thread_to_at_most_4_fps_and_drops_unwatched_threads() {
    let dir = common::workdir("link-coalesce");
    let work_watch = dir.join("work-watch");
    let work_quiet = dir.join("work-quiet");
    fs::create_dir_all(&work_watch).unwrap();
    fs::create_dir_all(&work_quiet).unwrap();
    enable_stub_agent(&dir);

    let mut hub = MockHub::start().await;
    hub.allow_code("WXYZ2345", "m_coal0001", "tok_coal_1");

    let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_task = tokio::spawn(server::serve(listener, core.clone()));

    let connected = hub.arm_connected();
    let mut ws = connect_local_ws(port, "tok").await;
    let res = call_ws(&mut ws, 1, Call::LinkSet(LinkChoice::Cloudflare { url: hub.base_url.clone(), code: "WXYZ2345".into() })).await;
    assert_eq!(res["type"], "reply");
    timeout(Duration::from_secs(5), connected).await.unwrap().unwrap();

    // Create two real stub sessions locally and wait for both initial turns to settle.
    let s_watch = call_ws(
        &mut ws,
        2,
        Call::SessionCreate(Create { attach: Vec::new(), dir: work_watch, agent: Some("stub".into()), workflow: None, model: None, level: None, text: "init watch".into(), goal: false, permission: Default::default() }),
    )
    .await["reply"]["result"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let s_quiet = call_ws(
        &mut ws,
        3,
        Call::SessionCreate(Create { attach: Vec::new(), dir: work_quiet, agent: Some("stub".into()), workflow: None, model: None, level: None, text: "init quiet".into(), goal: false, permission: Default::default() }),
    )
    .await["reply"]["result"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for _ in 0..40 {
        let list = call_ws(&mut ws, 4, Call::SessionsList(SessionsPage { after: None, lean: false })).await;
        let all_waiting = list["reply"]["result"]["sessions"].as_array().unwrap().iter().all(|s| s["status"] == "waiting");
        if all_waiting {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }

    // Open remote tunnel without watching any thread yet.
    hub.send_cmd(HubCmd::Open("c_watch".into()));
    let _ = hub.next_uplink_frame().await; // hello

    // Run a real turn on unwatched s_quiet: 0 event/events frames may traverse /api/uplink.
    let send_q = call_ws(&mut ws, 5, Call::SessionSend(SendMsg { attach: Vec::new(), session: s_quiet.clone(), text: "unwatched turn".into() })).await;
    assert_eq!(send_q["type"], "reply");
    sleep(Duration::from_millis(450)).await;
    while let Ok(frame) = hub.uplink_frames.try_recv() {
        if let HubFrame::Text { data, .. } = frame {
            let v: Value = serde_json::from_str(&data).unwrap();
            assert_ne!(v["type"], "event", "unwatched thread must not emit event frames: {v}");
            assert_ne!(v["type"], "events", "unwatched thread must not emit events frames: {v}");
        }
    }

    // Watch s_watch/main via thread.read.
    hub.send_cmd(HubCmd::Text(
        "c_watch".into(),
        json!({"id": 10, "method": "thread.read", "params": {"session": s_watch, "thread": "main"}}).to_string(),
    ));
    let initial_last_seq = loop {
        let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { continue };
        let v: Value = serde_json::from_str(&data).unwrap();
        if v["id"] == 10 {
            break v["reply"]["result"].as_array().unwrap().last().unwrap()["seq"].as_u64().unwrap();
        }
    };

    // Run a real turn on watched s_watch: stub emits 5 rapid events (User, Status, Text, Usage, Status) coalesced into 1 `events` frame.
    let start = Instant::now();
    let send_w = call_ws(&mut ws, 6, Call::SessionSend(SendMsg { attach: Vec::new(), session: s_watch.clone(), text: "watched burst".into() })).await;
    assert_eq!(send_w["type"], "reply");

    let mut event_frames = 0usize;
    let mut saw_coalesced = false;
    let mut seqs = Vec::new();
    let mut done_waiting = false;
    while !done_waiting {
        let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { continue };
        let v: Value = serde_json::from_str(&data).unwrap();
        match v["type"].as_str() {
            Some("event") => {
                assert_eq!(v["session"], s_watch);
                event_frames += 1;
                seqs.push(v["event"]["seq"].as_u64().unwrap());
                if v["event"]["status"] == "waiting" {
                    done_waiting = true;
                }
            }
            Some("events") => {
                assert_eq!(v["session"], s_watch);
                event_frames += 1;
                let arr = v["events"].as_array().unwrap();
                if arr.len() >= 2 {
                    saw_coalesced = true;
                }
                for ev in arr {
                    seqs.push(ev["seq"].as_u64().unwrap());
                    if ev["status"] == "waiting" {
                        done_waiting = true;
                    }
                }
            }
            Some("session") => {}
            other => panic!("unexpected frame type {other:?}: {v}"),
        }
    }
    let elapsed_secs = start.elapsed().as_secs_f64();
    assert!(saw_coalesced, "rapid turn events must coalesce into a batched events frame");
    assert!(seqs.len() >= 4, "expected full turn events, got {seqs:?}");
    let expected: Vec<u64> = ((initial_last_seq + 1)..=(initial_last_seq + seqs.len() as u64)).collect();
    assert_eq!(seqs, expected, "coalesced events must preserve exact contiguous seq");
    assert!(event_frames <= ((elapsed_secs * 4.0).ceil() as usize).max(2), "got {event_frames} frames in {elapsed_secs:.2}s");

    // V55: a failed thread.read of another session leaves c_watch watching nothing; reading s_watch again from the last seen seq gives every event of the turn run meanwhile.
    let before_fail_seq = *seqs.last().unwrap();
    let bad_read = serde_json::to_string(&Request {
        id: 11,
        call: Call::ThreadRead(ThreadRead { session: "missing-session".into(), thread: "main".into(), after: None, before: None, unwatch: None }),
    })
    .unwrap();
    hub.send_cmd(HubCmd::Text("c_watch".into(), bad_read));
    loop {
        let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { continue };
        let v: Value = serde_json::from_str(&data).unwrap();
        if v["type"] == "fail" && v["id"] == 11 {
            assert_eq!(v["error"]["kind"], "session_not_found");
            break;
        }
    }
    let send_w2 = call_ws(&mut ws, 7, Call::SessionSend(SendMsg { attach: Vec::new(), session: s_watch.clone(), text: "after failed read".into() })).await;
    assert_eq!(send_w2["type"], "reply");
    sleep(Duration::from_secs(1)).await;
    while let Ok(frame) = hub.uplink_frames.try_recv() {
        if let HubFrame::Text { data, .. } = frame {
            let v: Value = serde_json::from_str(&data).unwrap();
            assert!(v["type"] != "event" && v["type"] != "events", "pushed after a failed read of another session: {v}");
        }
    }
    let mut seqs2: Vec<u64> = Vec::new();
    let mut read_id = 100;
    let mut done_waiting2 = false;
    let fill_by = tokio::time::Instant::now() + Duration::from_secs(30);
    while !done_waiting2 {
        assert!(tokio::time::Instant::now() < fill_by, "reading again never reached the turn's end; got {seqs2:?}");
        let after = seqs2.last().copied().unwrap_or(before_fail_seq);
        let read = json!({"id": read_id, "method": "thread.read", "params": {"session": s_watch, "thread": "main", "after": after}});
        hub.send_cmd(HubCmd::Text("c_watch".into(), read.to_string()));
        loop {
            let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { continue };
            let v: Value = serde_json::from_str(&data).unwrap();
            if v["type"] == "reply" && v["id"] == read_id {
                for ev in v["reply"]["result"].as_array().unwrap() {
                    seqs2.push(ev["seq"].as_u64().unwrap());
                    done_waiting2 |= ev["status"] == "waiting";
                }
                break;
            }
        }
        read_id += 1;
        if !done_waiting2 {
            sleep(Duration::from_millis(200)).await;
        }
    }
    let expected2: Vec<u64> = ((before_fail_seq + 1)..=(before_fail_seq + seqs2.len() as u64)).collect();
    assert_eq!(seqs2, expected2, "reading again after a failed read must give every event since the last seen seq");
    sleep(Duration::from_millis(450)).await;
    while hub.uplink_frames.try_recv().is_ok() {}

    // Two concurrent remote watchers on the same thread must stay <= 4 frames/s combined across the uplink.
    hub.send_cmd(HubCmd::Open("c_watch_2".into()));
    let _ = hub.next_uplink_frame().await;
    let watch_req2 = serde_json::to_string(&Request {
        id: 12,
        call: Call::ThreadRead(ThreadRead { session: s_watch.clone(), thread: "main".into(), after: None, before: None, unwatch: None }),
    })
    .unwrap();
    hub.send_cmd(HubCmd::Text("c_watch_2".into(), watch_req2));
    loop {
        let HubFrame::Text { conn_id, data } = hub.next_uplink_frame().await else { continue };
        let v: Value = serde_json::from_str(&data).unwrap();
        if conn_id == "c_watch_2" && v["id"] == 12 {
            break;
        }
    }
    let multi_start = Instant::now();
    let mut multi_times = Vec::new();
    let mut saw_c1 = Vec::new();
    let mut saw_c2 = Vec::new();
    let base_seq = *seqs2.last().unwrap();
    for round in 0..4u64 {
        let r = call_ws(&mut ws, 20 + round, Call::SessionSend(SendMsg { attach: Vec::new(), session: s_watch.clone(), text: format!("multi {round}") })).await;
        assert_eq!(r["type"], "reply");
        let mut waiting_c1 = false;
        let mut waiting_c2 = false;
        while !waiting_c1 || !waiting_c2 {
            let HubFrame::Text { conn_id, data } = hub.next_uplink_frame().await else { continue };
            let v: Value = serde_json::from_str(&data).unwrap();
            let target = match conn_id.as_str() {
                "c_watch" => (&mut saw_c1, &mut waiting_c1),
                "c_watch_2" => (&mut saw_c2, &mut waiting_c2),
                _ => continue,
            };
            match v["type"].as_str() {
                Some("event") => {
                    multi_times.push(multi_start.elapsed());
                    target.0.push(v["event"]["seq"].as_u64().unwrap());
                    if v["event"]["status"] == "waiting" {
                        *target.1 = true;
                    }
                }
                Some("events") => {
                    multi_times.push(multi_start.elapsed());
                    for ev in v["events"].as_array().unwrap() {
                        target.0.push(ev["seq"].as_u64().unwrap());
                        if ev["status"] == "waiting" {
                            *target.1 = true;
                        }
                    }
                }
                Some("session") => {}
                other => panic!("unexpected frame during multi-watcher check {other:?}: {v}"),
            }
        }
    }
    assert_eq!(saw_c1, saw_c2, "both watchers must receive the exact same contiguous sequence");
    let expected_multi: Vec<u64> = ((base_seq + 1)..=(base_seq + saw_c1.len() as u64)).collect();
    assert_eq!(saw_c1, expected_multi);
    for (i, t) in multi_times.iter().enumerate() {
        let in_sec = multi_times[i..].iter().take_while(|u| **u < *t + RATE_SECOND).count();
        assert!(in_sec <= 4, "two watchers exceeded 4 uplink frames/s for one thread: {multi_times:?}");
    }

    // Leaving a watched thread via thread.read(unwatch: true) stops all further uplink event frames for it.
    let unwatch = serde_json::to_string(&Request {
        id: 13,
        call: Call::ThreadRead(ThreadRead { session: String::new(), thread: String::new(), after: None, before: None, unwatch: Some(true) }),
    })
    .unwrap();
    hub.send_cmd(HubCmd::Text("c_watch".into(), unwatch.clone()));
    hub.send_cmd(HubCmd::Text("c_watch_2".into(), unwatch));
    let mut unwatched = 0;
    while unwatched < 2 {
        let HubFrame::Text { data, .. } = hub.next_uplink_frame().await else { continue };
        let v: Value = serde_json::from_str(&data).unwrap();
        if v["id"] == 13 && v["type"] == "reply" {
            unwatched += 1;
        }
    }
    let after_unwatch = call_ws(&mut ws, 30, Call::SessionSend(SendMsg { attach: Vec::new(), session: s_watch.clone(), text: "after unwatch".into() })).await;
    assert_eq!(after_unwatch["type"], "reply");
    sleep(Duration::from_millis(450)).await;
    while let Ok(frame) = hub.uplink_frames.try_recv() {
        if let HubFrame::Text { data, .. } = frame {
            let v: Value = serde_json::from_str(&data).unwrap();
            assert_ne!(v["type"], "event", "unwatched thread must emit 0 event frames after leave: {v}");
            assert_ne!(v["type"], "events", "unwatched thread must emit 0 events frames after leave: {v}");
        }
    }

    hub.send_cmd(HubCmd::Close("c_watch".into()));
    hub.send_cmd(HubCmd::Close("c_watch_2".into()));
    drop(ws);
    core.stop_link();
    server_task.abort();
    drop(core);
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
async fn cli_cloudflare_pairs_offline_and_live_and_respects_core_lock() {
    let dir = common::workdir("link-cli");
    let hub = MockHub::start().await;
    hub.allow_code("CCCC2345", "m_offline1", "tok_off_1");
    hub.allow_code("DDDD2345", "m_online02", "tok_on_2");
    hub.allow_code("EEEE2345", "m_online03", "tok_on_3");

    // 1. Stale core.json pointing at an unrelated local HTTP server must be ignored when core.lock is free.
    let decoy_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let decoy_counter = decoy_hits.clone();
    let decoy_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let decoy_port = decoy_listener.local_addr().unwrap().port();
    let decoy_app = Router::new().fallback(move || {
        let c = decoy_counter.clone();
        async move {
            c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            StatusCode::NOT_FOUND
        }
    });
    let decoy_task = tokio::spawn(async move {
        let _ = axum::serve(decoy_listener, decoy_app).await;
    });
    fs::write(dir.join("core.json"), format!(r#"{{"port":{decoy_port},"token":"stale_secret"}}"#)).unwrap();

    let msg = cli_cloudflare_in(&dir, &hub.base_url, "cccc-2345", "Workstation").await.unwrap();
    assert_eq!(msg, text::LINK_CLOUDFLARE_SAVED.replace("{url}", &hub.base_url).replace("{id}", "m_offline1"));
    assert_eq!(decoy_hits.load(std::sync::atomic::Ordering::SeqCst), 0, "CLI must never send stale token when core.lock is free");
    assert_eq!(
        SavedLink::load(&dir).unwrap(),
        Some(SavedLink::Cloudflare { url: hub.base_url.clone(), id: "m_offline1".into(), token: "tok_off_1".into() })
    );

    // 2. When core.lock is held (e.g., offline CLI or Core startup) and core.live.lock is free, CLI fails with ERR_LINK_BUSY and never reads stale core.json.
    let lock = File::options().read(true).write(true).create(true).truncate(false).open(dir.join("core.lock")).unwrap();
    lock.try_lock().unwrap();
    let busy = cli_cloudflare_in(&dir, &hub.base_url, "dddd-2345", "Workstation").await.unwrap_err();
    assert_eq!(busy.to_string(), text::ERR_LINK_BUSY);
    assert_eq!(decoy_hits.load(std::sync::atomic::Ordering::SeqCst), 0, "CLI must never read stale core.json while core.live.lock is free");
    decoy_task.abort();
    fs::remove_file(dir.join("core.json")).unwrap();

    // 2b. When both core.lock and core.live.lock are held but core.json is absent, CLI returns ERR_LINK_LOCKED.
    let live_lock = File::options().read(true).write(true).create(true).truncate(false).open(dir.join("core.live.lock")).unwrap();
    live_lock.try_lock().unwrap();
    let missing = cli_cloudflare_in(&dir, &hub.base_url, "dddd-2345", "Workstation").await.unwrap_err();
    assert_eq!(missing.to_string(), text::ERR_LINK_LOCKED);

    // 3. When both locks are held and Core is live, concurrent CLI calls fail fast on the second call instead of queueing a second hub pair.
    let core = Core::open(&dir, &dir, "cli_tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let server_task = tokio::spawn(server::serve(listener, core.clone()));
    *hub.state.pair_delay.lock().unwrap() = Duration::from_millis(250);
    *hub.state.pair_hits.lock().unwrap() = 0;
    let connected = hub.arm_connected();
    let (res1, res2) = tokio::join!(
        cli_cloudflare_in(&dir, &hub.base_url, "dddd-2345", "Workstation"),
        cli_cloudflare_in(&dir, &hub.base_url, "eeee-2345", "Workstation"),
    );
    let (ok_line, err) = match (res1, res2) {
        (Ok(ok), Err(e)) | (Err(e), Ok(ok)) => (ok, e),
        other => panic!("expected exactly one success and one ERR_LINK_IN_PROGRESS, got {other:?}"),
    };
    assert_eq!(err.to_string(), text::ERR_LINK_IN_PROGRESS);
    assert_eq!(*hub.state.pair_hits.lock().unwrap(), 1, "rejected concurrent link.set must not call Hub /api/pair");
    let tok = timeout(Duration::from_secs(5), connected).await.unwrap().unwrap();
    let expected_id = if tok == "tok_on_2" { "m_online02" } else { "m_online03" };
    assert_eq!(ok_line, text::LINK_CLOUDFLARE_OK.replace("{url}", &hub.base_url).replace("{id}", expected_id));

    drop(live_lock);
    drop(lock);
    core.stop_link();
    server_task.abort();
    drop(core);
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn wire_roundtrips_and_saved_link_persists_with_0600_on_unix() {
    assert_eq!(normalize_code(" abcd-2345 "), Some("ABCD2345".to_owned()));
    assert_eq!(normalize_code("00001111"), None);
    assert_eq!(normalize_code("ABC"), None);
    assert!(valid_conn_id("c_0123456789abcdef"));
    assert!(!valid_conn_id(""));
    assert!(!valid_conn_id("bad id"));
    assert!(!valid_conn_id(&"a".repeat(65)));

    assert_eq!(decode_hub_frame(&WsMsg::Text("pong".into())), Some(HubFrame::Pong));
    assert_eq!(decode_hub_frame(&WsMsg::Text("O c_1".into())), Some(HubFrame::Open("c_1".into())));
    assert_eq!(decode_hub_frame(&WsMsg::Text(encode_close("c_1").into())), Some(HubFrame::Close("c_1".into())));
    let text_payload = "{\"type\":\"hello\",\"version\":1}\nextra";
    assert_eq!(
        decode_hub_frame(&WsMsg::Text(encode_text("c_1", text_payload).into())),
        Some(HubFrame::Text { conn_id: "c_1".into(), data: text_payload.into() })
    );
    let bin_payload = vec![0u8, 1, 2, 254, 255];
    assert_eq!(
        decode_hub_frame(&WsMsg::Binary(encode_binary("c_bin", &bin_payload).into())),
        Some(HubFrame::Binary { conn_id: "c_bin".into(), data: bin_payload })
    );
    assert_eq!(decode_hub_frame(&WsMsg::Text(format!("M {}\npayload", "a".repeat(65)).into())), None);
    assert_eq!(decode_hub_frame(&WsMsg::Text("X bad".into())), None);

    let dir = common::workdir("link-save");
    assert_eq!(SavedLink::load(&dir).unwrap(), None);
    let saved = SavedLink::Cloudflare {
        url: "https://hub.example.com".into(),
        id: "m_0123456789abcdef".into(),
        token: "tok_secret_value".into(),
    };
    saved.save(&dir).unwrap();
    assert_eq!(SavedLink::load(&dir).unwrap(), Some(saved));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(dir.join("link.json")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    fs::remove_dir_all(&dir).unwrap();
}

/// V60: an uplink the hub closes at once (another Core with the same link.json replaced it) backs off as a failed dial does, instead of redialling twice a second.
#[tokio::test]
async fn an_uplink_closed_at_once_backs_off() {
    let dir = common::workdir("link-replaced");
    let hub = MockHub::start().await;
    *hub.state.replace_uplinks.lock().unwrap() = true;
    SavedLink::Cloudflare { url: hub.base_url.clone(), id: "m_twin0001".into(), token: "tok_twin".into() }.save(&dir).unwrap();
    let core = Core::open(&dir, &dir, "local_tok".into(), OsString::new()).unwrap();
    core.start_link();
    tokio::time::sleep(Duration::from_secs(4)).await;
    let dials = *hub.state.uplink_count.lock().unwrap();
    let replaced = *hub.state.replaced.lock().unwrap();
    core.stop_link();
    assert!((2..=4).contains(&dials), "{dials} dials in 4 s (backoff 0.5, 1, 2 s allows 4)");
    assert!(replaced + 1 >= dials, "the hub closed {replaced} of {dials} uplinks with a Close frame");
    drop(core);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// V62: a 403 on dial (a proxy or firewall in front of the hub) is a failed dial that backs off and retries, not a revocation; only the hub's 401 revokes.
#[tokio::test]
async fn a_forbidden_dial_retries_and_does_not_revoke() {
    let dir = common::workdir("link-forbidden");
    let hub = MockHub::start().await;
    *hub.state.forbid_uplinks.lock().unwrap() = true;
    SavedLink::Cloudflare { url: hub.base_url.clone(), id: "m_waf00001".into(), token: "tok_waf".into() }.save(&dir).unwrap();
    let core = Core::open(&dir, &dir, "local_tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_task = tokio::spawn(server::serve(listener, core.clone()));
    core.start_link();
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut ws = connect_local_ws(port, "local_tok").await;
    let status = call_ws(&mut ws, 1, Call::LinkGet).await;
    assert_eq!(status["reply"]["result"]["revoked"], false, "{status}");
    assert!(*hub.state.uplink_count.lock().unwrap() >= 2, "a forbidden dial was not retried");
    *hub.state.forbid_uplinks.lock().unwrap() = false;
    let connected = hub.arm_connected();
    assert_eq!(timeout(Duration::from_secs(10), connected).await.unwrap().unwrap(), "tok_waf");
    core.stop_link();
    server_task.abort();
    drop(core);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// What JavaScript's `trim` drops: White_Space but U+0085, and U+FEFF.
fn js_space(c: char) -> bool {
    c == '\u{feff}' || c.is_whitespace() && c != '\u{85}'
}

/// V67: for seeded host names (padding, wide and astral characters, up to 90 symbols), pairing succeeds against a hub that refuses names over 64 UTF-16 units and sends the name trimmed as JavaScript trims, cut to 64 units without splitting a pair; a blank name fails before the hub is asked.
#[tokio::test]
async fn v67_pairing_sends_a_name_the_hub_takes() {
    let hub = MockHub::start().await;
    let parts = [" ", "\u{3000}", "\u{feff}", "\u{85}", "a", "Z", "-", "\u{e9}", "\u{4e2d}", "\u{1f600}"];
    let alphabet: Vec<char> = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ".chars().collect();
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut pick = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    for case in 0..160 {
        let len = [0, 2, 40, 63, 64, 65, 90][pick(7)];
        let name: String = (0..len).map(|_| parts[pick(parts.len())]).collect();
        let mut units = 0;
        let cut: String = name.trim_matches(js_space).chars().take_while(|c| {
            units += c.len_utf16();
            units <= 64
        }).collect();
        let want = cut.trim_matches(js_space);
        let code: String = (0..8).map(|_| alphabet[pick(32)]).collect();
        hub.allow_code(&code, "m_1", "tok");
        let asked = hub.state.pair_names.lock().unwrap().len();
        let got = ely::link::pair_cloudflare(&hub.base_url, &code, &name).await;
        let names = hub.state.pair_names.lock().unwrap().clone();
        if want.is_empty() {
            assert!(got.is_err() && names.len() == asked, "case {case}: blank {name:?} went to the hub");
        } else {
            assert!(got.is_ok(), "case {case}: {name:?} failed: {got:?}");
            assert_eq!(names.last().map(String::as_str), Some(want), "case {case}: sent for {name:?}");
        }
    }
}

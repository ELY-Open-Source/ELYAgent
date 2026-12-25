mod common;

use std::collections::HashMap;
use std::ffi::OsString;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use ely::protocol::Machine;
use ely::remote::HttpRemote;
use ely::server::{Core, serve};

const LOCAL_TOKEN: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const REMOTE_TOKEN: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const HUB_TOKEN: &str = "hub-secret-token";

struct HubState {
    token: String,
    fail_dir: bool,
    peers: Vec<Machine>,
    targets: HashMap<String, (u16, String)>,
}

async fn start_hub(state: Arc<Mutex<HubState>>) -> u16 {
    let app = Router::new()
        .route("/api/machines", get(hub_machines))
        .route("/api/m/{id}", get(hub_tunnel))
        .with_state(state);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    port
}

fn hub_auth(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        == Some(expected)
}

async fn hub_machines(State(state): State<Arc<Mutex<HubState>>>, headers: HeaderMap) -> Response {
    let (expected, fail, peers) = {
        let g = state.lock().unwrap();
        (g.token.clone(), g.fail_dir, g.peers.clone())
    };
    if !hub_auth(&headers, &expected) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if fail {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    Json(peers).into_response()
}

async fn hub_tunnel(
    State(state): State<Arc<Mutex<HubState>>>,
    UrlPath(id): UrlPath<String>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let (expected, peer, target) = {
        let g = state.lock().unwrap();
        (g.token.clone(), g.peers.iter().find(|m| m.id == id).cloned(), g.targets.get(&id).cloned())
    };
    if !hub_auth(&headers, &expected) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(peer) = peer else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.online {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let Some((port, core_token)) = target else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let url = format!("ws://127.0.0.1:{port}/api/m/local");
    let mut req = url.into_client_request().unwrap();
    req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {core_token}").parse().unwrap());
    let (upstream, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    upgrade.on_upgrade(move |client| pump(client, upstream))
}

async fn pump(
    client: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) {
    let (mut c_tx, mut c_rx) = client.split();
    let (mut u_tx, mut u_rx) = upstream.split();
    let c2u = async {
        while let Some(Ok(msg)) = c_rx.next().await {
            match msg {
                Message::Text(t) if u_tx.send(WsMsg::Text(t.as_str().into())).await.is_err() => break,
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    let u2c = async {
        while let Some(Ok(msg)) = u_rx.next().await {
            match msg {
                WsMsg::Text(t) if c_tx.send(Message::Text(t.as_str().into())).await.is_err() => break,
                WsMsg::Close(_) => break,
                _ => {}
            }
        }
    };
    tokio::select! { _ = c2u => {}, _ = u2c => {} }
}

async fn start_core(root: &Path, token: &str) -> (u16, Arc<Core>) {
    let dir = root.join(".config").join("ely");
    let core = Core::open(root, &dir, token.to_owned(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = core.clone();
    tokio::spawn(async move {
        let _ = serve(listener, served).await;
    });
    (port, core)
}

async fn get_machines(port: u16, token: Option<&str>) -> (StatusCode, Vec<Machine>) {
    let client = reqwest::Client::new();
    let mut req = client.get(format!("http://127.0.0.1:{port}/api/machines"));
    if let Some(t) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    let list = if status.is_success() { res.json::<Vec<Machine>>().await.unwrap() } else { Vec::new() };
    (status, list)
}

async fn dial_ws(
    port: u16,
    id: &str,
    token: Option<&str>,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    u16,
> {
    let mut req = format!("ws://127.0.0.1:{port}/api/m/{id}").into_client_request().unwrap();
    if let Some(t) = token {
        req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {t}").parse().unwrap());
    }
    match tokio_tungstenite::connect_async(req).await {
        Ok((ws, _)) => Ok(ws),
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => Err(resp.status().as_u16()),
        Err(e) => panic!("unexpected ws error: {e}"),
    }
}

async fn next_frame(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> WsMsg {
    tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await
        .expect("timed out waiting for frame")
        .expect("stream closed")
        .expect("ws frame error")
}

async fn next_json(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Value {
    serde_json::from_str(next_frame(ws).await.to_text().unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn core_proxies_remote_machine_directory_and_protocol_tunnels() {
    let root = common::workdir("remote-proxy");
    let home_a = root.join("core-a");
    let home_b = root.join("core-b");
    let project_b = root.join("project-b");
    std::fs::create_dir_all(&home_a).unwrap();
    std::fs::create_dir_all(&home_b).unwrap();
    std::fs::create_dir_all(&project_b).unwrap();

    let (port_a, core_a) = start_core(&home_a, LOCAL_TOKEN).await;
    let (port_b, _core_b) = start_core(&home_b, REMOTE_TOKEN).await;

    // Without remote backend configured, Core A lists only `local` and rejects remote tunnels with 404.
    assert_eq!(get_machines(port_a, None).await.0, StatusCode::UNAUTHORIZED);
    let (status, only_local) = get_machines(port_a, Some(LOCAL_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(only_local.len(), 1);
    assert_eq!(only_local[0].id, "local");
    assert_eq!(dial_ws(port_a, "mac-b", Some(LOCAL_TOKEN)).await.unwrap_err(), 404);

    // Start mock hub backed by Core B, plus an offline machine and Core A's own self ID (which must be filtered out).
    let mut targets = HashMap::new();
    targets.insert("mac-b".to_owned(), (port_b, REMOTE_TOKEN.to_owned()));
    let hub_state = Arc::new(Mutex::new(HubState {
        token: HUB_TOKEN.to_owned(),
        fail_dir: false,
        peers: vec![
            Machine { id: "self-a".into(), name: "SelfA".into(), online: true, login: None },
            Machine { id: "mac-b".into(), name: "MacB".into(), online: true, login: None },
            Machine { id: "linux-c".into(), name: "LinuxC".into(), online: false, login: None },
        ],
        targets,
    }));
    let hub_port = start_hub(hub_state.clone()).await;

    let remote = HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), Some("self-a".to_owned())).unwrap();
    core_a.set_remote(Some(Arc::new(remote)));

    // Core A directory returns `local` + remote peers (excluding `self-a`).
    let (status, list) = get_machines(port_a, Some(LOCAL_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    let ids: Vec<&str> = list.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["local", "mac-b", "linux-c"]);
    assert!(list[1].online);
    assert!(!list[2].online);

    // Error status mapping: missing local token -> 401, unknown peer -> 404, self id -> 404, offline peer -> 503, bad id -> 400.
    assert_eq!(dial_ws(port_a, "mac-b", None).await.unwrap_err(), 401);
    assert_eq!(dial_ws(port_a, "ghost", Some(LOCAL_TOKEN)).await.unwrap_err(), 404);
    assert_eq!(dial_ws(port_a, "self-a", Some(LOCAL_TOKEN)).await.unwrap_err(), 404);
    assert_eq!(dial_ws(port_a, "linux-c", Some(LOCAL_TOKEN)).await.unwrap_err(), 503);
    assert_eq!(dial_ws(port_a, "..", Some(LOCAL_TOKEN)).await.unwrap_err(), 400);

    // Open a tunnel to Core B THROUGH Core A using only Core A's local token, and run a full ACP session round on Core B.
    let mut ws = dial_ws(port_a, "mac-b", Some(LOCAL_TOKEN)).await.unwrap();
    assert_eq!(next_json(&mut ws).await, json!({"type": "hello", "version": ely::protocol::VERSION}));

    let state_b = root.join("state-b");
    std::fs::create_dir_all(&state_b).unwrap();
    // Core B's own user adds and enables the stub on Core B's loopback; a remote device cannot change B's agents.
    let decl = json!({"id": "stub", "name": "Stub", "detect": common::STUB, "command": [common::STUB, "--load", state_b, "--touch"]});
    let mut b = dial_ws(port_b, "local", Some(REMOTE_TOKEN)).await.unwrap();
    assert_eq!(next_json(&mut b).await["type"], "hello");
    b.send(WsMsg::Text(json!({"id": 1, "method": "agents.update", "params": {"op": "add", "decl": decl}}).to_string().into())).await.unwrap();
    let added = next_json(&mut b).await;
    assert_eq!(added["type"], "reply", "unexpected add reply: {added}");
    for id in 2..120u64 {
        b.send(WsMsg::Text(json!({"id": id, "method": "agents.list", "params": {}}).to_string().into())).await.unwrap();
        let reply = next_json(&mut b).await;
        assert_eq!(reply["type"], "reply", "unexpected list reply: {reply}");
        let stub = reply["reply"]["result"]["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "stub").unwrap();
        if stub["checking"] == json!(false) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    b.send(WsMsg::Text(json!({"id": 200, "method": "agents.update", "params": {"op": "enable", "id": "stub", "on": true}}).to_string().into())).await.unwrap();
    let enabled = next_json(&mut b).await;
    assert_eq!(enabled["type"], "reply", "unexpected enable reply: {enabled}");
    drop(b);

    ws.send(WsMsg::Text(json!({"id": 201, "method": "session.create", "params": {"dir": project_b, "agent": "stub", "text": "hello remote"}}).to_string().into())).await.unwrap();
    let mut early = Vec::new();
    let (session_id, initial_status) = loop {
        let f = next_json(&mut ws).await;
        if f["type"] == "reply" && f["id"] == 201 {
            let res = &f["reply"]["result"];
            break (res["id"].as_str().unwrap().to_owned(), res["status"].as_str().unwrap_or("").to_owned());
        }
        early.push(f);
    };

    // Wait for stub reply push through the proxied tunnel, including any push that arrived before the create reply.
    let mut saw_waiting = initial_status == "waiting"
        || early.iter().any(|f| f["type"] == "session" && f["id"] == session_id && f["session"]["status"] == "waiting");
    for _ in 0..20 {
        if saw_waiting {
            break;
        }
        let f = next_json(&mut ws).await;
        if f["type"] == "session" && f["id"] == session_id && f["session"]["status"] == "waiting" {
            saw_waiting = true;
            break;
        }
    }
    assert!(saw_waiting, "expected remote session to reach waiting via Core A tunnel");

    // Verify Core A itself has 0 sessions while Core B has the created session.
    let mut local_ws = dial_ws(port_a, "local", Some(LOCAL_TOKEN)).await.unwrap();
    assert_eq!(next_json(&mut local_ws).await["type"], "hello");
    local_ws.send(WsMsg::Text(json!({"id": 1, "method": "sessions.list", "params": {}}).to_string().into())).await.unwrap();
    assert_eq!(next_json(&mut local_ws).await["reply"]["result"]["sessions"].as_array().unwrap().len(), 0);

    // When the hub temporarily errors on /api/machines, Core A still returns local + last known peers marked offline.
    hub_state.lock().unwrap().fail_dir = true;
    let (status, degraded) = get_machines(port_a, Some(LOCAL_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(degraded.len(), 3);
    assert!(degraded[0].online);
    assert!(!degraded[1].online);
    assert!(!degraded[2].online);

    // Upstream auth rejection maps to 502 (never 401 so local client auth is distinct).
    hub_state.lock().unwrap().token = "rotated-token".to_owned();
    assert_eq!(dial_ws(port_a, "mac-b", Some(LOCAL_TOKEN)).await.unwrap_err(), 502);

    // Clearing remote backend closes the active remote tunnel promptly and reverts directory to `local` only.
    core_a.set_remote(None);
    let closed = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(item) = ws.next().await {
            if matches!(item, Ok(WsMsg::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .expect("active remote tunnel did not close after set_remote(None)");
    assert!(closed);

    let (status, after_clear) = get_machines(port_a, Some(LOCAL_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_clear.len(), 1);
    assert_eq!(after_clear[0].id, "local");

    drop(ws);
    drop(local_ws);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_set_remote_keeps_watch_epoch_synchronized() {
    let root = common::workdir("remote-epoch");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;

    let app = Router::new().route(
        "/api/m/{id}",
        get(|upgrade: WebSocketUpgrade| async move {
            upgrade.on_upgrade(|mut ws| async move {
                let _ = ws.send(Message::Text("ok".into())).await;
            })
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let hub_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let remote: Arc<dyn ely::remote::Remote> =
        Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap());

    // Run independent Barrier-synchronized rounds without any trailing serial set_remote.
    for round in 0..40 {
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let (c1, r1, b1) = (core.clone(), remote.clone(), barrier.clone());
        let (c2, r2, b2) = (core.clone(), remote.clone(), barrier);
        let t1 = std::thread::spawn(move || {
            b1.wait();
            c1.set_remote(Some(r1));
        });
        let t2 = std::thread::spawn(move || {
            b2.wait();
            c2.set_remote(Some(r2));
        });
        t1.join().unwrap();
        t2.join().unwrap();

        let mut ws = dial_ws(port, "peer-1", Some(LOCAL_TOKEN))
            .await
            .unwrap_or_else(|code| panic!("round {round}: tunnel failed with HTTP {code}"));
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(frame, WsMsg::Text("ok".into()));
        drop(ws);
    }
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_drains_client_frames_after_client_closes_even_when_upstream_replies_early() {
    let root = common::workdir("remote-drain");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    const COUNT: usize = 48;
    const PAYLOAD_BYTES: usize = 512 * 1024;
    let received = Arc::new(Mutex::new(Vec::<usize>::new()));
    let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
    let gate_rx = Arc::new(tokio::sync::Mutex::new(Some(gate_rx)));
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));

    let rec = received.clone();
    let app = Router::new().route(
        "/api/m/{id}",
        get(move |upgrade: WebSocketUpgrade| {
            let rec = rec.clone();
            let gate_rx = gate_rx.clone();
            let done_tx = done_tx.clone();
            async move {
                upgrade.on_upgrade(move |mut ws| async move {
                    // Holds off reading until relay has queued the client's burst and read its Close.
                    if let Some(rx) = gate_rx.lock().await.take() {
                        let _ = rx.await;
                    }
                    // Replies before reading, so relay writes to a client that already sent Close while frames are still queued.
                    for i in 0..4 {
                        let _ = ws.send(Message::Text(format!("ack-{i}").into())).await;
                    }
                    while let Some(Ok(msg)) = ws.next().await {
                        match msg {
                            Message::Text(t) => {
                                let idx: usize = t[..4].parse().unwrap();
                                assert_eq!(t.len(), PAYLOAD_BYTES);
                                rec.lock().unwrap().push(idx);
                            }
                            Message::Close(_) => break,
                            _ => {}
                        }
                    }
                    if let Some(tx) = done_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                })
            }
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let hub_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    core.set_remote(Some(Arc::new(
        HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap(),
    )));

    let mut ws = dial_ws(port, "peer-drain", Some(LOCAL_TOKEN)).await.unwrap();
    let pad = "x".repeat(PAYLOAD_BYTES - 4);
    for i in 0..COUNT {
        ws.send(WsMsg::Text(format!("{i:04}{pad}").into())).await.unwrap();
    }
    // Relay answers the Ping only after reading every frame before it, so the Close is all it has left to read.
    ws.send(WsMsg::Ping(Vec::new().into())).await.unwrap();
    match next_frame(&mut ws).await {
        WsMsg::Pong(_) => {}
        other => panic!("expected the relay's Pong, got {other:?}"),
    }
    ws.send(WsMsg::Close(None)).await.unwrap();
    // Gives relay time to read the Close before the upstream replies; the test passes in either order.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let _ = gate_tx.send(());
    // The client stays connected, so a failed write to it comes from its Close, not from a reset socket.
    let client = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws.next().await {
            if matches!(msg, WsMsg::Close(_)) {
                break;
            }
        }
    });
    tokio::time::timeout(Duration::from_secs(10), done_rx)
        .await
        .expect("upstream did not observe EOF after drain")
        .unwrap();
    let expected: Vec<usize> = (0..COUNT).collect();
    assert_eq!(*received.lock().unwrap(), expected);
    tokio::time::timeout(Duration::from_secs(5), client).await.expect("relay did not close the client").unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_times_out_drain_when_upstream_stops_reading_after_client_close() {
    let root = common::workdir("remote-drain-timeout");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    const COUNT: usize = 40;
    const PAYLOAD_BYTES: usize = 512 * 1024;
    let received = Arc::new(Mutex::new(0usize));
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));

    let rec = received.clone();
    let app = Router::new().route(
        "/api/m/{id}",
        get(move |upgrade: WebSocketUpgrade| {
            let rec = rec.clone();
            let done_tx = done_tx.clone();
            async move {
                upgrade.on_upgrade(move |mut ws| async move {
                    // Never read or write for 6s so relay's 5s post-close drain timeout must close upstream.
                    tokio::time::sleep(Duration::from_secs(6)).await;
                    while let Some(item) = ws.next().await {
                        match item {
                            Ok(Message::Text(_)) => *rec.lock().unwrap() += 1,
                            Ok(Message::Close(_)) | Err(_) => break,
                            _ => {}
                        }
                    }
                    if let Some(tx) = done_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                })
            }
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let hub_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    core.set_remote(Some(Arc::new(
        HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap(),
    )));

    let mut ws = dial_ws(port, "peer-stall", Some(LOCAL_TOKEN)).await.unwrap();
    let pad = "y".repeat(PAYLOAD_BYTES - 4);
    for i in 0..COUNT {
        ws.send(WsMsg::Text(format!("{i:04}{pad}").into())).await.unwrap();
    }
    let _ = ws.send(WsMsg::Close(None)).await;
    drop(ws);

    tokio::time::timeout(Duration::from_secs(12), done_rx)
        .await
        .expect("stalled upstream should hit EOF after relay 5s drain timeout")
        .unwrap();
    let got = *received.lock().unwrap();
    assert!(got < COUNT, "expected relay 5s drain timeout to abort stalled upstream, but all {got}/{COUNT} frames arrived");
    std::fs::remove_dir_all(&root).unwrap();
}

/// I45: for seeded runs of text and binary frames of random sizes and a client that leaves by Close or by dropping its socket, an upstream that starts reading within 4.3 s of the client leaving gets every frame in send order and kind; one that starts 5.8 s after it, behind 20 MiB, gets a strict prefix and no Close, as the relay gives up 5 s after the client left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i45_relay_keeps_send_order_and_drains_after_the_client_leaves() {
    let root = common::workdir("remote-order");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    let delays = Arc::new(Mutex::new(std::collections::VecDeque::<tokio::sync::oneshot::Receiver<tokio::time::Instant>>::new()));
    let (got_tx, mut got_rx) = tokio::sync::mpsc::unbounded_channel::<(Vec<(bool, Vec<u8>)>, String)>();
    let (d, tx) = (delays.clone(), got_tx.clone());
    let app = Router::new().route(
        "/api/m/{id}",
        get(move |upgrade: WebSocketUpgrade| {
            let (delays, tx) = (d.clone(), tx.clone());
            async move {
                upgrade.on_upgrade(move |mut ws| async move {
                    let start = delays.lock().unwrap().pop_front().unwrap();
                    tokio::time::sleep_until(start.await.unwrap()).await;
                    let mut got = Vec::new();
                    let end = loop {
                        match ws.next().await {
                            Some(Ok(Message::Text(t))) => got.push((false, t.as_str().as_bytes().to_vec())),
                            Some(Ok(Message::Binary(b))) => got.push((true, b.to_vec())),
                            Some(Ok(Message::Close(_))) => break "close".to_owned(),
                            Some(Ok(_)) => {}
                            Some(Err(e)) => break format!("error: {e}"),
                            None => break "eof".to_owned(),
                        }
                    };
                    tx.send((got, end)).unwrap();
                })
            }
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let hub_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    core.set_remote(Some(Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap())));
    for seed in 1..=10u64 {
        let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        let mut pick = |n: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % n
        };
        let wait = Duration::from_millis(match seed {
            9 => 4300,
            10 => 5800,
            _ => [0, 50, 400, 1500, 3000][pick(5) as usize],
        });
        let big = wait.as_millis() > 4000;
        let count = if big { 40 } else { 1 + pick(60) as usize };
        let close = pick(2) == 0;
        let (start_tx, start_rx) = tokio::sync::oneshot::channel();
        delays.lock().unwrap().push_back(start_rx);
        let mut ws = dial_ws(port, "peer-order", Some(LOCAL_TOKEN)).await.unwrap();
        let mut sent = Vec::new();
        for i in 0..count {
            let size = if big { 512 * 1024 } else if pick(8) == 0 { 200_000 + pick(300_000) as usize } else { 4 + pick(2000) as usize };
            let binary = pick(3) == 0;
            let fill = if binary { [0xff, 0x00, 0xc3][i % 3] } else { b'a' + (i % 26) as u8 };
            let body: Vec<u8> = format!("{seed:02}{i:04}").bytes().chain(std::iter::repeat_n(fill, size)).collect();
            let msg = if binary { WsMsg::Binary(body.clone().into()) } else { WsMsg::Text(String::from_utf8(body.clone()).unwrap().into()) };
            ws.send(msg).await.unwrap();
            sent.push((binary, body));
        }
        if close {
            ws.send(WsMsg::Close(None)).await.unwrap();
            tokio::spawn(async move { while let Some(Ok(_)) = ws.next().await {} });
        } else {
            ws.flush().await.unwrap();
            drop(ws);
        }
        start_tx.send(tokio::time::Instant::now() + wait).unwrap();
        let (got, end) = tokio::time::timeout(Duration::from_secs(15), got_rx.recv()).await.unwrap_or_else(|_| panic!("seed {seed}: upstream never ended")).unwrap();
        let heads = |frames: &[(bool, Vec<u8>)]| frames.iter().map(|(b, f)| format!("{}{}", if *b { "b" } else { "t" }, String::from_utf8_lossy(&f[..6]))).collect::<Vec<_>>();
        let how = format!("seed {seed}: {count} frames, upstream waited {wait:?}, client {}", if close { "sent Close" } else { "dropped" });
        if wait.as_millis() > 5000 {
            assert!(!got.is_empty() && got.len() < sent.len() && heads(&got) == heads(&sent[..got.len()]), "{how}: got {:?}", heads(&got));
            assert_ne!(end, "close", "{how}: the relay closed cleanly after giving up");
        } else {
            assert_eq!(heads(&got), heads(&sent), "{how}, upstream ended by {end}");
        }
        assert!(got.iter().zip(&sent).all(|(a, b)| a == b), "{how}: a frame changed on the way");
    }
    drop(got_tx);
    std::fs::remove_dir_all(&root).unwrap();
}

/// V58: a client that sends 120 frames of 400 KB, past the relay's 64-frame queue, to an upstream that is not reading, then leaves, is read to the end at once; the relay gives up 5 s after it left, so an upstream that starts reading 6.5 s later gets a strict prefix and no Close.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v58_a_client_leaving_behind_a_full_queue_starts_the_drain() {
    let root = common::workdir("remote-full-queue");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    let (start_tx, start_rx) = tokio::sync::oneshot::channel::<tokio::time::Instant>();
    let start_rx = Arc::new(Mutex::new(Some(start_rx)));
    let (got_tx, mut got_rx) = tokio::sync::mpsc::unbounded_channel::<(Vec<usize>, bool)>();
    let app = Router::new().route(
        "/api/m/{id}",
        get(move |upgrade: WebSocketUpgrade| {
            let (start_rx, got_tx) = (start_rx.clone(), got_tx.clone());
            async move {
                upgrade.on_upgrade(move |mut ws| async move {
                    let start = start_rx.lock().unwrap().take().unwrap();
                    tokio::time::sleep_until(start.await.unwrap()).await;
                    let mut got = Vec::new();
                    let closed = loop {
                        match ws.next().await {
                            Some(Ok(Message::Text(text))) => got.push(text[..4].parse().unwrap()),
                            Some(Ok(Message::Close(_))) => break true,
                            Some(Ok(_)) => {}
                            Some(Err(_)) | None => break false,
                        }
                    };
                    got_tx.send((got, closed)).unwrap();
                })
            }
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let hub_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    core.set_remote(Some(Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap())));
    const COUNT: usize = 120;
    let mut ws = dial_ws(port, "peer-full", Some(LOCAL_TOKEN)).await.unwrap();
    let client = tokio::spawn(async move {
        let pad = "z".repeat(400 * 1024);
        for i in 0..COUNT {
            ws.send(WsMsg::Text(format!("{i:04}{pad}").into())).await.unwrap();
        }
        ws.send(WsMsg::Close(None)).await.unwrap();
        ws
    });
    let ws = tokio::time::timeout(Duration::from_secs(10), client)
        .await
        .expect("the relay stopped reading the client behind its full queue (V58)")
        .unwrap();
    tokio::spawn(async move {
        let mut ws = ws;
        while let Some(Ok(_)) = ws.next().await {}
    });
    start_tx.send(tokio::time::Instant::now() + Duration::from_millis(6500)).unwrap();
    let (got, closed) = tokio::time::timeout(Duration::from_secs(20), got_rx.recv()).await.expect("upstream never ended").unwrap();
    assert!(!got.is_empty() && got.len() < COUNT && !closed, "upstream got {} of {COUNT} frames, closed cleanly: {closed}", got.len());
    assert!(got.iter().copied().eq(0..got.len()), "upstream got {got:?}, not a strict prefix");
    std::fs::remove_dir_all(&root).unwrap();
}

/// V58: a client that keeps sending 1 MiB frames to an upstream that never reads stops being read once the relay holds 64 MiB past its 64-frame queue, and is cut off 5 s later instead of buffering without bound.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v58_a_client_flooding_a_stalled_upstream_is_cut_off() {
    let root = common::workdir("remote-flood");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    let (hub_port, _got) = hub(None).await;
    core.set_remote(Some(Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap())));
    let mut ws = dial_ws(port, "peer-flood", Some(LOCAL_TOKEN)).await.unwrap();
    let pad = "f".repeat(1 << 20);
    let began = std::time::Instant::now();
    let sent = tokio::time::timeout(Duration::from_secs(60), async {
        for i in 0..400usize {
            if ws.send(WsMsg::Text(format!("{i:04}{pad}").into())).await.is_err() {
                return i;
            }
        }
        400
    })
    .await
    .expect("the client was neither read nor cut off");
    assert!(sent < 400, "the relay took all {sent} MiB");
    let end = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match ws.next().await {
                Some(Ok(WsMsg::Close(_))) | Some(Err(_)) | None => return,
                Some(Ok(_)) => {}
            }
        }
    })
    .await;
    let took = began.elapsed();
    // The relay holds 128 MiB; Linux lets the sockets of both connections hold up to 72 more.
    assert!((129..=200).contains(&sent) && end.is_ok() && took >= Duration::from_secs(5), "cut off after {sent} MiB in {took:?}; tunnel ended: {}", end.is_ok());
    std::fs::remove_dir_all(&root).unwrap();
}

/// Serves a hub whose tunnel never reads and never closes (`None`), so only the relay can end it, or reads every frame, waiting `pause` after each, and reports the count when the tunnel ends.
async fn hub(read: Option<Duration>) -> (u16, tokio::sync::mpsc::UnboundedReceiver<usize>) {
    let (got_tx, got_rx) = tokio::sync::mpsc::unbounded_channel::<usize>();
    let app = Router::new().route(
        "/api/m/{id}",
        get(move |upgrade: WebSocketUpgrade| {
            let got_tx = got_tx.clone();
            async move {
                upgrade.on_upgrade(move |mut ws| async move {
                    let Some(pause) = read else {
                        let _held = ws;
                        return std::future::pending().await;
                    };
                    let mut got = 0;
                    while let Some(Ok(msg)) = ws.next().await {
                        if let Message::Text(_) | Message::Binary(_) = msg {
                            got += 1;
                            tokio::time::sleep(pause).await;
                        }
                    }
                    let _ = got_tx.send(got);
                })
            }
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (port, got_rx)
}

/// V58: empty frames count toward the held cap by their queue slot, so a client flooding them at a stalled upstream is cut off instead of growing the queue without bound.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v58_empty_frames_flooding_a_stalled_upstream_are_cut_off() {
    let root = common::workdir("remote-empty-flood");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    let (hub_port, _got) = hub(None).await;
    core.set_remote(Some(Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap())));
    let mut ws = dial_ws(port, "peer-empty", Some(LOCAL_TOKEN)).await.unwrap();
    let cut = tokio::time::timeout(Duration::from_secs(120), async {
        for i in 0..8_000_000usize {
            if ws.feed(WsMsg::Text("".into())).await.is_err() || (i % 4096 == 0 && ws.flush().await.is_err()) {
                return Some(i);
            }
        }
        ws.flush().await.err().map(|_| 8_000_000)
    })
    .await
    .expect("the client was neither read nor cut off");
    assert!(cut.is_some(), "the relay held 8,000,000 empty frames");
    std::fs::remove_dir_all(&root).unwrap();
}

/// V58: a client sending 256 MiB without pause to an upstream that reads everything is relayed whole and not cut off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v58_a_busy_client_does_not_starve_a_reading_upstream() {
    let root = common::workdir("remote-busy");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    let (hub_port, mut got) = hub(Some(Duration::ZERO)).await;
    core.set_remote(Some(Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap())));
    let mut ws = dial_ws(port, "peer-busy", Some(LOCAL_TOKEN)).await.unwrap();
    let pad = "b".repeat(1 << 20);
    for i in 0..256usize {
        ws.send(WsMsg::Text(format!("{i:04}{pad}").into())).await.unwrap_or_else(|e| panic!("cut off after {i} MiB: {e}"));
    }
    ws.send(WsMsg::Close(None)).await.unwrap();
    let got = tokio::time::timeout(Duration::from_secs(60), got.recv()).await.expect("upstream never ended").unwrap();
    assert_eq!(got, 256, "upstream read {got} of 256 frames");
    std::fs::remove_dir_all(&root).unwrap();
}

/// V58: an upstream that reads more slowly than the client sends holds the client back at the cap instead of cutting it off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v58_a_slow_reading_upstream_holds_the_client_back_without_cutting_it_off() {
    let root = common::workdir("remote-slow");
    let (port, core) = start_core(&root.join("core"), LOCAL_TOKEN).await;
    let (hub_port, mut got) = hub(Some(Duration::from_millis(30))).await;
    core.set_remote(Some(Arc::new(HttpRemote::new(&format!("http://127.0.0.1:{hub_port}"), Some(HUB_TOKEN.to_owned()), None).unwrap())));
    let mut ws = dial_ws(port, "peer-slow", Some(LOCAL_TOKEN)).await.unwrap();
    let pad = "s".repeat(1 << 20);
    for i in 0..400usize {
        ws.send(WsMsg::Text(format!("{i:04}{pad}").into())).await.unwrap_or_else(|e| panic!("cut off after {i} MiB: {e}"));
    }
    tokio::time::sleep(Duration::from_secs(8)).await;
    ws.send(WsMsg::Close(None)).await.unwrap();
    let got = tokio::time::timeout(Duration::from_secs(60), got.recv()).await.expect("upstream never ended").unwrap();
    assert_eq!(got, 400, "upstream read {got} of 400 frames");
    std::fs::remove_dir_all(&root).unwrap();
}

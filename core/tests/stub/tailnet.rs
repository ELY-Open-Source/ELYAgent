use std::fs;
use std::io::{BufRead, Read};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

#[derive(Deserialize)]
struct Cfg {
    dir: PathBuf,
    core_port: u16,
    helper_token: String,
}

#[derive(Default, Deserialize)]
struct MockState {
    #[serde(default)]
    online: bool,
    #[serde(default)]
    expired: bool,
    #[serde(default)]
    login: String,
    #[serde(default)]
    auth_url: Option<String>,
    #[serde(default)]
    machines: Vec<serde_json::Value>,
    #[serde(default)]
    peer_reply: Option<String>,
    #[serde(default)]
    status_error: bool,
    #[serde(default)]
    status_hang: bool,
    #[serde(default)]
    gate: bool,
    #[serde(default)]
    status_delay_ms: u64,
    #[serde(default)]
    fail_login: bool,
    /// Exit as soon as the port is reported, after noting the start in `starts`.
    #[serde(default)]
    exit_once_started: bool,
}

#[derive(Serialize)]
struct Started {
    pid: u32,
    port: u16,
    core_port: u16,
    helper_token: String,
}

struct AppState {
    dir: PathBuf,
    token: String,
    polls: AtomicUsize,
}

impl AppState {
    fn read(&self) -> MockState {
        fs::read_to_string(self.dir.join("mock_state.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn auth(&self, headers: &HeaderMap) -> bool {
        headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            == Some(self.token.as_str())
    }
}

async fn status(State(s): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !s.auth(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if s.read().gate {
        let n = s.polls.fetch_add(1, Ordering::SeqCst);
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
        let mut log = fs::OpenOptions::new().create(true).append(true).open(s.dir.join("status_log")).unwrap();
        std::io::Write::write_all(&mut log, format!("{n} {at}\n").as_bytes()).unwrap();
        while !s.dir.join(format!("go{n}")).exists() {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
    }
    let st = s.read();
    tokio::time::sleep(std::time::Duration::from_millis(if st.status_hang { 30_000 } else { st.status_delay_ms })).await;
    if st.status_error {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    Json(json!({
        "state": if st.online { "Running" } else { "NeedsLogin" },
        "online": st.online,
        "expired": st.expired,
        "login": st.login,
        "auth_url": st.auth_url.unwrap_or_default(),
        "self_id": "ely-stub",
    }))
    .into_response()
}

async fn login(State(s): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !s.auth(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let st = s.read();
    if st.fail_login {
        return (StatusCode::BAD_GATEWAY, "simulated login failure").into_response();
    }
    if st.online && !st.expired {
        return Json(json!({ "login": null, "user": st.login, "online": true })).into_response();
    }
    Json(json!({ "login": st.auth_url, "user": st.login, "online": false })).into_response()
}

async fn machines(State(s): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !s.auth(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let st = s.read();
    if st.expired {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !st.online {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    Json(st.machines).into_response()
}

async fn tunnel(State(s): State<Arc<AppState>>, UrlPath(id): UrlPath<String>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    if !s.auth(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let st = s.read();
    if !st.online || st.expired {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let found = st.machines.iter().find(|m| m["id"].as_str() == Some(id.as_str()));
    let Some(m) = found else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if m["online"].as_bool() != Some(true) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let reply = st.peer_reply.unwrap_or_else(|| r#"{"type":"hello","version":4}"#.to_owned());
    upgrade.on_upgrade(move |ws| echo_peer(ws, reply))
}

async fn echo_peer(mut ws: WebSocket, reply: String) {
    if ws.send(Message::Text(reply.into())).await.is_err() {
        return;
    }
    while let Some(Ok(msg)) = ws.next().await {
        if let Message::Text(t) = msg {
            if ws.send(Message::Text(t)).await.is_err() {
                break;
            }
        } else if matches!(msg, Message::Close(_)) {
            break;
        }
    }
}

#[tokio::main]
async fn main() {
    let mut stdin = std::io::BufReader::new(std::io::stdin());
    let mut line = String::new();
    if stdin.read_line(&mut line).unwrap_or(0) == 0 {
        std::process::exit(2);
    }
    let cfg: Cfg = serde_json::from_str(line.trim()).expect("valid config json");
    fs::create_dir_all(&cfg.dir).expect("create state dir");

    let (eof_tx, eof_rx) = oneshot::channel::<()>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 64];
        while stdin.read(&mut buf).is_ok_and(|n| n > 0) {}
        let _ = eof_tx.send(());
    });

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.expect("bind");
    let port = listener.local_addr().unwrap().port();
    let started = Started { pid: std::process::id(), port, core_port: cfg.core_port, helper_token: cfg.helper_token.clone() };
    fs::write(cfg.dir.join("mock_started.json"), serde_json::to_vec(&started).unwrap()).unwrap();

    let state = Arc::new(AppState { dir: cfg.dir, token: cfg.helper_token, polls: AtomicUsize::new(0) });
    let app = Router::new()
        .route("/status", get(status))
        .route("/login", post(login))
        .route("/api/machines", get(machines))
        .route("/api/m/{id}", get(tunnel))
        .with_state(state.clone());

    println!("{}", json!({ "port": port, "host": "ely-stub" }));

    if state.read().exit_once_started {
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
        let mut starts = fs::OpenOptions::new().create(true).append(true).open(state.dir.join("starts")).unwrap();
        std::io::Write::write_all(&mut starts, format!("{at}\n").as_bytes()).unwrap();
        return;
    }
    tokio::select! {
        _ = axum::serve(listener, app) => {}
        _ = eof_rx => {}
    }
}

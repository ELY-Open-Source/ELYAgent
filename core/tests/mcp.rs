//! T109: `mcp.check` against a stdio server (the stub), a streamable HTTP server and a legacy SSE server.

mod common;

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use common::workdir;
use ely::mcp::{McpError, TIMEOUT, listed};
use serde_json::{Value, json};
use tokio::sync::mpsc;

fn write(dir: &Path, servers: Value) {
    fs::write(dir.join("mcp.json"), json!({ "mcpServers": servers }).to_string()).unwrap();
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

/// Checks `name` on the file's current revision.
async fn check(dir: &Path, name: &str) -> Result<Vec<String>, McpError> {
    ely::mcp::check(dir, name, &listed(dir).unwrap().revision).await
}

fn reply(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

#[tokio::test]
async fn a_stdio_server_lists_every_page_of_tools_with_its_variables_filled_in() {
    let dir = workdir("mcp-stdio");
    let stub = env!("CARGO_BIN_EXE_ely-stub");
    write(
        &dir,
        json!({
            "ok": {"command": stub, "args": ["--mcp-serve"], "env": {"ELY_STUB_MCP_TOOL": "x${CARGO_PKG_NAME}"}},
            "fails": {"command": stub, "args": ["--mcp-serve"], "env": {"ELY_STUB_MCP_FAIL": "test-key"}},
            "gap": {"command": stub, "args": ["${ELY_TEST_SURELY_UNSET_9F3}"]},
            "absent": {"command": "ely-no-such-command-9f3"}
        }),
    );
    let ok = check(&dir, "ok").await;
    let fails = check(&dir, "fails").await;
    let gap = check(&dir, "gap").await;
    let absent = check(&dir, "absent").await;
    let unknown = check(&dir, "nope").await;
    let stale = ely::mcp::check(&dir, "ok", "0").await;
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(ok.unwrap(), ["echo", "time", "xely"], "a line that is not JSON is skipped and both pages are read");
    assert!(matches!(&fails, Err(McpError::Check(m)) if m.contains("boom: ••••••") && !m.contains("test-key")), "the server's stderr is in the error, env values masked: {fails:?}");
    assert!(matches!(&gap, Err(McpError::Check(m)) if m.contains("ELY_TEST_SURELY_UNSET_9F3")), "{gap:?}");
    assert!(matches!(&absent, Err(McpError::Check(m)) if m.contains("ely-no-such-command-9f3")), "{absent:?}");
    assert!(matches!(unknown, Err(McpError::NotFound(_))));
    assert!(matches!(stale, Err(McpError::Changed)), "T131: a check on a revision the file has left starts nothing: {stale:?}");
    assert_eq!(TIMEOUT.as_secs(), 60);
}

#[tokio::test]
async fn an_http_server_answers_in_json_or_events_and_keeps_its_session() {
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let log = seen.clone();
    let app = Router::new()
        .route(
            "/mcp",
            post(move |headers: HeaderMap, body: String| {
                let log = log.clone();
                async move {
                    let message: Value = serde_json::from_str(&body).unwrap();
                    let method = message["method"].as_str().unwrap_or_default().to_owned();
                    let header = |name: &str| headers.get(name).map_or("-", |v| v.to_str().unwrap()).to_owned();
                    log.lock().unwrap().push(format!("{method} {} {}", header("mcp-session-id"), header("mcp-protocol-version")));
                    let token = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
                    if token != "Bearer t" {
                        return (StatusCode::UNAUTHORIZED, format!("no token for {token}")).into_response();
                    }
                    match method.as_str() {
                        "initialize" => ([("mcp-session-id", "s1")], axum::Json(reply(&message["id"], json!({"protocolVersion": "2025-06-18", "capabilities": {}})))).into_response(),
                        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                        _ => {
                            let event = format!("event: message\ndata: {}\n\n", reply(&message["id"], json!({"tools": [{"name": "h1"}, {"name": "h2"}]})));
                            ([("content-type", "text/event-stream")], format!(": comment\n\n{event}")).into_response()
                        }
                    }
                }
            }),
        )
        .route("/down", post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "nope") }))
        .route(
            "/stateless",
            post(|headers: HeaderMap, body: String| async move {
                let message: Value = serde_json::from_str(&body).unwrap();
                let versioned = headers.get("mcp-protocol-version").is_some_and(|v| v == "2025-03-26");
                match message["method"].as_str() {
                    Some("initialize") => axum::Json(reply(&message["id"], json!({"protocolVersion": "2025-03-26", "capabilities": {}}))).into_response(),
                    _ if !versioned => (StatusCode::BAD_REQUEST, "no protocol version").into_response(),
                    Some("notifications/initialized") => StatusCode::ACCEPTED.into_response(),
                    _ => axum::Json(reply(&message["id"], json!({"tools": [{"name": "工具"}]}))).into_response(),
                }
            }),
        )
        .route(
            "/bare",
            post(|body: String| async move {
                let message: Value = serde_json::from_str(&body).unwrap();
                match message["method"].as_str() {
                    Some("notifications/initialized") => StatusCode::ACCEPTED.into_response(),
                    _ => axum::Json(json!({"jsonrpc": "2.0", "id": message["id"]})).into_response(),
                }
            }),
        )
        .route(
            "/unnamed",
            post(|body: String| async move {
                let message: Value = serde_json::from_str(&body).unwrap();
                match message["method"].as_str() {
                    Some("initialize") => axum::Json(reply(&message["id"], json!({"protocolVersion": "2025-06-18", "capabilities": {}}))).into_response(),
                    Some("notifications/initialized") => StatusCode::ACCEPTED.into_response(),
                    _ => axum::Json(reply(&message["id"], json!({"tools": [{"name": "a"}, {}]}))).into_response(),
                }
            }),
        )
        .route("/unversioned", post(|body: String| async move { axum::Json(reply(&serde_json::from_str::<Value>(&body).unwrap()["id"], json!({"capabilities": {}}))) }))
        .route("/moved", post(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "http://localhost:1/mcp")]) }))
        .route(
            "/echo",
            post(|headers: HeaderMap, body: String| async move {
                let key = headers.get("x-key").unwrap().to_str().unwrap().to_owned();
                axum::Json(json!({"jsonrpc": "2.0", "id": serde_json::from_str::<Value>(&body).unwrap()["id"], "error": {"code": -1, "message": format!("bad key {key}")}}))
            }),
        );
    let base = serve(app).await;
    let dir = workdir("mcp-http");
    write(
        &dir,
        json!({
            "ok": {"type": "http", "url": format!("{base}/mcp"), "headers": {"Authorization": "Bearer t"}},
            "denied": {"type": "http", "url": format!("{base}/mcp"), "headers": {"Authorization": "Bearer secret-x"}},
            "down": {"type": "http", "url": format!("{base}/down")},
            "stateless": {"type": "http", "url": format!("{base}/stateless")},
            "bare": {"type": "http", "url": format!("{base}/bare")},
            "unnamed": {"type": "http", "url": format!("{base}/unnamed")},
            "nothttp": {"type": "http", "url": "${CARGO_PKG_NAME}"},
            "unversioned": {"type": "http", "url": format!("{base}/unversioned")},
            "moved": {"type": "http", "url": format!("{base}/moved"), "headers": {"X-Api-Key": "k"}},
            "echo": {"type": "http", "url": format!("{base}/echo"), "headers": {"X-Key": " a\"b-secret "}}
        }),
    );
    let unversioned = check(&dir, "unversioned").await;
    let moved = check(&dir, "moved").await;
    let echo = check(&dir, "echo").await;
    let ok = check(&dir, "ok").await;
    let denied = check(&dir, "denied").await;
    let down = check(&dir, "down").await;
    let stateless = check(&dir, "stateless").await;
    let bare = check(&dir, "bare").await;
    let unnamed = check(&dir, "unnamed").await;
    let nothttp = check(&dir, "nothttp").await;
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(ok.unwrap(), ["h1", "h2"]);
    let later = ["notifications/initialized s1 2025-06-18", "tools/list s1 2025-06-18"];
    assert_eq!(seen.lock().unwrap()[..3], ["initialize - -", later[0], later[1]], "the session id and protocol version go on every later request");
    assert!(matches!(&denied, Err(McpError::Check(m)) if m.contains("401") && m.contains("no token for ••••••") && !m.contains("secret-x")), "header values are masked: {denied:?}");
    assert_eq!(stateless.unwrap(), ["工具"], "a server without a session gets the version initialize agreed on");
    assert!(matches!(&unversioned, Err(McpError::Check(m)) if m.contains("without a protocolVersion")), "{unversioned:?}");
    assert!(matches!(&moved, Err(McpError::Check(m)) if m.contains("307")), "a redirect is not followed: {moved:?}");
    assert!(matches!(&echo, Err(McpError::Check(m)) if m.contains("bad key ••••••") && !m.contains("secret")), "a JSON-escaped value is masked: {echo:?}");
    assert!(matches!(&bare, Err(McpError::Check(m)) if m.contains("neither result nor error")), "{bare:?}");
    assert!(matches!(&unnamed, Err(McpError::Check(m)) if m.contains("without a name")), "{unnamed:?}");
    assert!(matches!(&nothttp, Err(McpError::Check(m)) if m.contains("not an http or https URL")), "{nothttp:?}");
    assert!(matches!(&down, Err(McpError::Check(m)) if m.contains("500") && m.contains("nope")), "{down:?}");
}

#[tokio::test]
async fn an_sse_server_names_its_endpoint_and_answers_on_the_stream() {
    let stream: Arc<Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>> = Arc::default();
    let (open, push) = (stream.clone(), stream.clone());
    let app = Router::new()
        .route(
            "/sse",
            get(move || {
                let open = open.clone();
                async move {
                    let (tx, rx) = mpsc::unbounded_channel::<Vec<u8>>();
                    tx.send(b"event: endpoint\ndata: /messages?session=1\n\n".to_vec()).unwrap();
                    *open.lock().unwrap() = Some(tx);
                    let body = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|s| (Ok::<_, std::io::Error>(s), rx)) });
                    Response::builder().header("content-type", "text/event-stream").body(Body::from_stream(body)).unwrap()
                }
            }),
        )
        .route(
            "/away",
            get(|| async { ([("content-type", "text/event-stream")], "event: endpoint\ndata: http://localhost:1/messages\n\n") }),
        )
        .route(
            "/messages",
            post(move |body: String| {
                let push = push.clone();
                async move {
                    let message: Value = serde_json::from_str(&body).unwrap();
                    let result = match message["method"].as_str() {
                        Some("initialize") => json!({"protocolVersion": "2024-11-05", "capabilities": {}}),
                        Some("tools/list") => json!({"tools": [{"name": "s1"}, {"name": "工具"}]}),
                        _ => return StatusCode::ACCEPTED,
                    };
                    let tx = push.lock().unwrap().clone().unwrap();
                    let event = format!("event: message\r\ndata: {}\r\n\r\n", reply(&message["id"], result)).into_bytes();
                    let cuts = [event.windows(3).position(|w| w == "工".as_bytes()).map_or(event.len() / 2, |at| at + 1), event.len() - 1];
                    tokio::spawn(async move {
                        let mut from = 0;
                        for cut in cuts.into_iter().chain([event.len()]) {
                            tx.send(event[from..cut].to_vec()).unwrap();
                            from = cut;
                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        }
                    });
                    StatusCode::ACCEPTED
                }
            }),
        );
    let base = serve(app).await;
    let dir = workdir("mcp-sse");
    write(&dir, json!({"ok": {"type": "sse", "url": format!("{base}/sse")}, "missing": {"type": "sse", "url": format!("{base}/none")}, "away": {"type": "sse", "url": format!("{base}/away"), "headers": {"Authorization": "Bearer a"}}}));
    let ok = check(&dir, "ok").await;
    let missing = check(&dir, "missing").await;
    let away = check(&dir, "away").await;
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(ok.unwrap(), ["s1", "工具"], "an event cut inside a character and inside its CRLF CRLF still arrives");
    assert!(matches!(&away, Err(McpError::Check(m)) if m.contains("another origin")), "{away:?}");
    assert!(matches!(&missing, Err(McpError::Check(m)) if m.contains("404")), "{missing:?}");
}

#[path = "../common/mod.rs"]
mod common;

use std::fs;
use std::path::Path;
use std::time::Duration;

use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

mod agents;
mod automations;
mod conn;
mod goal;
mod lean;
mod mcp;
mod socket;
mod swarm;

const ELY: &str = env!("CARGO_BIN_EXE_ely");
const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WAIT: Duration = Duration::from_secs(30);

/// Starts Core with its automation scheduler as `ely up` does, writing `<root>/.config/ely/core.json` for `ely` run with `root` as home. Core looks agents up on an empty directory, so agents.list runs no installed CLI; the stub is used by absolute path.
async fn start(root: &Path) -> u16 {
    let (dir, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(root));
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();
    let core = Core::open(root, &dir, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    core.resume_checks().await;
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(core.clone().schedule());
    tokio::spawn(server::serve(listener, core));
    port
}

/// A raw HTTP/1.1 GET; returns the status code and body.
async fn get(port: u16, path: &str, token: Option<&str>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let auth = token.map(|t| format!("Authorization: Bearer {t}\r\n")).unwrap_or_default();
    let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}Connection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    (response[9..12].parse().unwrap(), response.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default())
}

async fn open(port: u16, machine: &str, token: Option<&str>) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, WsError> {
    let mut request = format!("ws://127.0.0.1:{port}/api/m/{machine}").into_client_request().unwrap();
    if let Some(t) = token {
        request.headers_mut().insert("authorization", format!("Bearer {t}").parse().unwrap());
    }
    tokio_tungstenite::connect_async(request).await.map(|(ws, _)| ws)
}

fn refused(result: Result<WebSocketStream<MaybeTlsStream<TcpStream>>, WsError>) -> u16 {
    match result {
        Err(WsError::Http(response)) => response.status().as_u16(),
        other => panic!("handshake not refused: {:?}", other.map(|_| ())),
    }
}

/// The agent's entry once its self-check has ended.
async fn checked(client: &mut Client, id: &str) -> Value {
    let start = std::time::Instant::now();
    loop {
        let agents = client.ok("agents.list", json!({})).await;
        let agent = agents["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == id).unwrap().clone();
        if agent["checking"] == json!(false) {
            return agent;
        }
        assert!(start.elapsed() < Duration::from_secs(120), "self-check of {id} did not end");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next: u64,
    pushes: Vec<Value>,
    joined: std::collections::VecDeque<Value>,
}

impl Client {
    async fn connect(port: u16) -> Self {
        let mut client = Self { ws: open(port, "local", Some(TOKEN)).await.unwrap(), next: 0, pushes: Vec::new(), joined: Default::default() };
        assert_eq!(client.frame().await, json!({"type": "hello", "version": ely::protocol::VERSION}));
        client
    }

    /// The next frame; events pushed together are given one by one, as single pushes.
    async fn frame(&mut self) -> Value {
        loop {
            if let Some(frame) = self.joined.pop_front() {
                return frame;
            }
            let message = tokio::time::timeout(WAIT, self.ws.next()).await.expect("frame in time").expect("socket open").unwrap();
            if let Message::Text(text) = message {
                self.joined.extend(common::singles(serde_json::from_str(&text).unwrap()));
            }
        }
    }

    async fn send(&mut self, text: String) {
        self.ws.send(Message::Text(text.into())).await.unwrap();
    }

    /// Sends one request and returns its reply or fail frame; pushes that arrive first are kept.
    async fn call(&mut self, method: &str, params: Option<Value>) -> Value {
        self.next += 1;
        let id = self.next;
        let request = params.map_or_else(|| json!({"id": id, "method": method}), |p| json!({"id": id, "method": method, "params": p}));
        self.send(request.to_string()).await;
        self.answer(id).await
    }

    async fn answer(&mut self, id: u64) -> Value {
        loop {
            let frame = self.frame().await;
            match frame["type"].as_str() {
                Some("reply" | "fail") => {
                    assert_eq!(frame["id"], id, "{frame}");
                    return frame;
                }
                _ => self.pushes.push(frame),
            }
        }
    }

    /// The reply or fail frames for `ids`, in the order of `ids`, whatever order they arrive in.
    async fn answers(&mut self, ids: std::ops::RangeInclusive<u64>) -> Vec<Value> {
        let mut got = std::collections::BTreeMap::new();
        while got.len() < ids.clone().count() {
            let frame = self.frame().await;
            match frame["type"].as_str() {
                Some("reply" | "fail") => {
                    let id = frame["id"].as_u64().unwrap();
                    assert!(ids.contains(&id) && got.insert(id, frame.clone()).is_none(), "{frame}");
                }
                _ => self.pushes.push(frame),
            }
        }
        got.into_values().collect()
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        let frame = self.call(method, Some(params)).await;
        assert_eq!(frame["type"], "reply", "{method}: {frame}");
        assert_eq!(frame["reply"]["method"], method);
        frame["reply"]["result"].clone()
    }

    async fn fails(&mut self, method: &str, params: Option<Value>) -> String {
        let frame = self.call(method, params).await;
        assert_eq!(frame["type"], "fail", "{method}: {frame}");
        assert!(frame["error"]["message"].as_str().is_some_and(|m| !m.is_empty()), "{frame}");
        frame["error"]["kind"].as_str().unwrap().to_owned()
    }

    /// The first push, kept or new, that `want` accepts; earlier non-matching pushes stay kept.
    async fn push(&mut self, want: impl Fn(&Value) -> bool) -> Value {
        if let Some(i) = self.pushes.iter().position(&want) {
            return self.pushes.remove(i);
        }
        loop {
            let frame = self.frame().await;
            if want(&frame) {
                return frame;
            }
            self.pushes.push(frame);
        }
    }
}

fn session_push(id: &str, status: Option<&str>) -> impl Fn(&Value) -> bool {
    let id = id.to_owned();
    let status = status.map(str::to_owned);
    move |f| {
        f["type"] == "session"
            && f["id"] == id.as_str()
            && match &status {
                Some(s) => f["session"]["status"] == s.as_str(),
                None => f["session"].is_null(),
            }
    }
}

fn git(dir: &Path, args: &[&str]) {
    let local = ely::start::output(std::process::Command::new("git").args(["rev-parse", "--local-env-vars"])).unwrap().stdout;
    let mut cmd = std::process::Command::new("git");
    for name in String::from_utf8(local).unwrap().lines() {
        cmd.env_remove(name);
    }
    cmd.args(["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=no-hooks"])
        .args(args)
        .current_dir(dir);
    let out = ely::start::output(&mut cmd).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn types(events: &Value) -> Vec<String> {
    events.as_array().unwrap().iter().map(|e| format!("{}:{}", e["seq"], e["type"].as_str().unwrap())).collect()
}

fn auth() -> Value {
    json!([{"id": "ely-login", "name": "Log in"}, {"id": "ely-terminal", "name": "Terminal", "terminal": {"args": ["login"], "env": {}}}])
}

/// A raw HTTP/1.1 POST of JSON; returns the status code and body.
async fn post(port: u16, path: &str, token: Option<&str>, body: &Value) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let auth = token.map(|t| format!("Authorization: Bearer {t}\r\n")).unwrap_or_default();
    let body = body.to_string();
    let request = format!("POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    (response[9..12].parse().unwrap(), response.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default())
}

/// Runs `ely <args>` with `home` as home directory in `dir`; blocks a runtime thread, so callers use the multi-thread runtime.
fn ely(home: &Path, dir: &Path, args: &[&str], stdin: &str) -> (bool, String, String) {
    use std::io::Write;
    let mut cmd = std::process::Command::new(ELY);
    cmd.env_remove("ELY_SESSION")
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .current_dir(dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = ely::start::spawn(&mut cmd).unwrap();
    child.stdin.take().unwrap().write_all(stdin.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
}

/// Polls until the session is waiting; pushes may be minutes apart, longer than one frame wait.
async fn waiting(client: &mut Client, id: &str, limit: Duration) {
    let start = std::time::Instant::now();
    loop {
        let list = client.ok("sessions.list", json!({})).await["sessions"].clone();
        if list.as_array().unwrap().iter().any(|m| m["id"] == id && m["status"] == "waiting") {
            return;
        }
        assert!(start.elapsed() < limit, "session {id} still running");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

async fn thread(client: &mut Client, id: &str, thread: &str) -> Vec<Value> {
    client.ok("thread.read", json!({"session": id, "thread": thread})).await.as_array().unwrap().clone()
}

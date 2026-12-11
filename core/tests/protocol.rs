mod common;

use std::fs;
use std::path::Path;
use std::time::Duration;

use common::{STUB, workdir};
use ely::agents::Settings;
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WAIT: Duration = Duration::from_secs(30);

/// Core looks agents up on an empty directory, so agents.list runs no installed CLI; the stub is used by absolute path.
async fn start(root: &Path) -> u16 {
    let (dir, bin) = (root.join("data"), root.join("bin"));
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir(&bin).unwrap();
    let core = Core::open(root, &dir, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    core.resume_checks().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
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
    let status = response[9..12].parse().unwrap();
    let body = response.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
    (status, body)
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
}

impl Client {
    async fn connect(port: u16) -> Self {
        let mut client = Self { ws: open(port, "local", Some(TOKEN)).await.unwrap(), next: 0, pushes: Vec::new() };
        assert_eq!(client.frame().await, json!({"type": "hello", "version": 1}));
        client
    }

    async fn frame(&mut self) -> Value {
        loop {
            let message = tokio::time::timeout(WAIT, self.ws.next()).await.expect("frame in time").expect("socket open").unwrap();
            if let Message::Text(text) = message {
                return serde_json::from_str(&text).unwrap();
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
        let mut request = json!({"id": id, "method": method});
        if let Some(p) = params {
            request["params"] = p;
        }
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
    let local = std::process::Command::new("git").args(["rev-parse", "--local-env-vars"]).output().unwrap().stdout;
    let mut cmd = std::process::Command::new("git");
    for name in String::from_utf8(local).unwrap().lines() {
        cmd.env_remove(name);
    }
    let out = cmd
        .args(["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=no-hooks"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn types(events: &Value) -> Vec<String> {
    events.as_array().unwrap().iter().map(|e| format!("{}:{}", e["seq"], e["type"].as_str().unwrap())).collect()
}

#[tokio::test]
async fn machine_directory_and_tunnel_need_the_local_token() {
    let root = workdir("protocol-auth");
    let port = start(&root).await;
    assert_eq!(get(port, "/api/machines", None).await.0, 401);
    assert_eq!(get(port, "/api/machines", Some(&TOKEN.replace('0', "1"))).await.0, 401);
    assert_eq!(get(port, "/api/machines", Some(&TOKEN[1..])).await.0, 401);
    let (status, body) = get(port, "/api/machines", Some(TOKEN)).await;
    assert_eq!(status, 200);
    let machines: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(machines.as_array().unwrap().len(), 1, "{body}");
    assert_eq!((&machines[0]["id"], &machines[0]["online"]), (&json!("local"), &json!(true)));
    assert!(machines[0]["name"].as_str().is_some_and(|n| !n.is_empty()));
    assert_eq!(get(port, "/elsewhere", Some(TOKEN)).await.0, 404);

    assert_eq!(refused(open(port, "local", None).await), 401);
    assert_eq!(refused(open(port, "local", Some("wrong")).await), 401);
    assert_eq!(refused(open(port, "elsewhere", Some(TOKEN)).await), 404);
    let mut client = Client::connect(port).await;
    assert_eq!(client.ok("sessions.list", Value::Null).await, json!([]));
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn bad_frames_and_later_methods_fail_with_a_kind() {
    let root = workdir("protocol-bad");
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    client.send("not json".to_owned()).await;
    let frame = client.answer(0).await;
    assert_eq!((&frame["type"], &frame["error"]["kind"]), (&json!("fail"), &json!("bad_request")));
    assert_eq!(client.fails("session.teleport", None).await, "bad_request");
    assert_eq!(client.fails("session.send", Some(json!({"session": 1}))).await, "bad_request");
    client.ws.send(Message::Binary(vec![1, 2].into())).await.unwrap();
    assert_eq!(client.answer(0).await["error"]["kind"], "bad_request");
    let later = [
        ("workflows.list", None),
        ("workflows.save", Some(json!({"workflow": {"name": "w", "roles": [], "prompt": "", "default": false, "builtin": false}}))),
        ("workflows.delete", Some(json!({"name": "w"}))),
        ("link.get", None),
        ("link.set", Some(json!({"via": "tailscale"}))),
    ];
    for (method, params) in later {
        assert_eq!(client.fails(method, params).await, "unavailable", "{method}");
    }
    assert_eq!(client.fails("session.send", Some(json!({"session": "0".repeat(32), "text": "hi"}))).await, "session_not_found");
    assert_eq!(client.fails("thread.read", Some(json!({"session": "0".repeat(32), "thread": "main"}))).await, "session_not_found");
    assert_eq!(client.fails("files.tree", Some(json!({"session": "0".repeat(32)}))).await, "session_not_found");
    assert_eq!(client.fails("followup.ask", Some(json!({"session": "0".repeat(32), "question": "q"}))).await, "session_not_found");
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn sessions_threads_and_agents_over_the_socket() {
    let root = workdir("protocol-flow");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    fs::write(project.join("kept.txt"), "kept\n").unwrap();
    git(&project, &["init", "-q"]);
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-qm", "init"]);
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let mut other = Client::connect(port).await;

    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let decl = json!({"id": "stub", "name": "Stub", "detect": STUB, "command": [STUB, "--delay", "2", "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    let fresh = client.ok("agents.list", json!({})).await;
    let fresh = fresh["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "stub").unwrap().clone();
    assert_eq!((&fresh["checking"], &fresh["fit"], &fresh["checks"]), (&json!(true), &json!("main_only"), &Value::Null), "{fresh}");
    assert_eq!(client.fails("agents.update", Some(json!({"op": "add", "decl": decl}))).await, "duplicate");
    assert_eq!(client.fails("agents.update", Some(json!({"op": "remove", "id": "claude"}))).await, "builtin");
    let agents = client.ok("agents.list", json!({})).await;
    let list = agents["agents"].as_array().unwrap();
    assert_eq!(list.len(), 11);
    assert!(agents["catalog"].is_null());
    let stub = list.iter().find(|a| a["decl"]["id"] == "stub").unwrap();
    assert_eq!((&stub["builtin"], &stub["enabled"]["on"]), (&json!(false), &json!(false)));
    assert!(stub["found"]["path"].as_str().is_some());
    let claude = list.iter().find(|a| a["decl"]["id"] == "claude").unwrap();
    assert_eq!((&claude["builtin"], &claude["found"]), (&json!(true), &Value::Null));
    let odd = json!({"id": "odd", "name": "Odd", "detect": STUB, "command": [STUB], "main": {"mode": "nope"}});
    client.ok("agents.update", json!({"op": "add", "decl": odd})).await;
    assert_eq!(client.fails("agents.list", Some(json!({"catalog": "odd"}))).await, "mode_missing");
    assert_eq!(client.fails("agents.update", Some(json!({"op": "model", "agent": "odd", "model": "m", "on": true}))).await, "agent_disabled");
    client.ok("agents.update", json!({"op": "remove", "id": "odd"})).await;
    let again = json!({"id": "plain", "name": "Plain", "detect": STUB, "command": [STUB, "--delay", "2", "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": again})).await;
    client.ok("agents.update", json!({"op": "remove", "id": "plain"})).await;
    let plain = json!({"id": "plain", "name": "Plain", "detect": STUB, "command": [STUB]});
    client.ok("agents.update", json!({"op": "add", "decl": plain})).await;
    let stub = checked(&mut client, "stub").await;
    assert_eq!(stub["fit"], "worker", "{stub}");
    assert_eq!((&stub["checks"]["auto"]["result"], &stub["checks"]["long"]["result"]), (&json!("pass"), &json!("fail")));
    let plain = checked(&mut client, "plain").await;
    assert_eq!(plain["fit"], "unusable", "{plain}");
    assert_eq!(client.fails("agents.update", Some(json!({"op": "enable", "id": "plain", "on": true}))).await, "unusable");
    client.ok("agents.update", json!({"op": "remove", "id": "plain"})).await;
    let pi = list.iter().find(|a| a["decl"]["id"] == "pi").unwrap();
    assert_eq!((&pi["fit"], &pi["checks"]), (&json!("main_only"), &Value::Null));

    let create = |agent: &str, model: Option<&str>| {
        let mut p = json!({"dir": project, "agent": agent, "text": "hello there"});
        if let Some(m) = model {
            p["model"] = json!(m);
        }
        Some(p)
    };
    assert_eq!(client.fails("session.create", create("stub", None)).await, "agent_disabled");
    assert_eq!(client.fails("session.create", create("ghost", None)).await, "unknown_agent");
    client.ok("agents.update", json!({"op": "enable", "id": "stub", "on": true})).await;
    assert_eq!(client.fails("session.create", create("stub", Some("big"))).await, "model_disabled");
    let mut bad = create("stub", None).unwrap();
    bad["dir"] = json!(project.join("missing"));
    assert_eq!(client.fails("session.create", Some(bad)).await, "not_dir");

    let meta = client.ok("session.create", create("stub", None).unwrap()).await;
    let id = meta["id"].as_str().unwrap().to_owned();
    assert_eq!((&meta["status"], &meta["title"], &meta["agent"]), (&json!("running"), &json!("hello there"), &json!("stub")));
    assert_eq!(client.fails("session.send", Some(json!({"session": id, "text": "again"}))).await, "running");
    assert_eq!(client.fails("session.create", create("stub", None)).await, "dir_busy");

    let read = json!({"session": id, "thread": "main"});
    let events = client.ok("thread.read", read.clone()).await;
    assert_eq!(types(&events)[..2], ["1:user", "2:status"]);
    let text = client.push(|f| f["type"] == "event" && f["event"]["type"] == "text").await;
    assert_eq!((&text["session"], &text["thread"], &text["event"]["text"]), (&json!(id), &json!("main"), &json!("stub: hello there")));
    client.push(session_push(&id, Some("waiting"))).await;
    other.push(session_push(&id, Some("waiting"))).await;
    assert_eq!(types(&client.ok("thread.read", read.clone()).await), ["1:user", "2:status", "3:text", "4:status"]);
    assert_eq!(types(&client.ok("thread.read", json!({"session": id, "thread": "main", "after": 2})).await), ["3:text", "4:status"]);
    assert_eq!(types(&client.ok("thread.read", json!({"session": id, "thread": "main", "before": 3})).await), ["1:user", "2:status"]);
    assert_eq!(types(&client.ok("thread.read", json!({"session": id, "thread": "main", "before": 1000})).await).len(), 4);
    assert_eq!(client.fails("thread.read", Some(json!({"session": id, "thread": "main", "after": 1, "before": 3}))).await, "bad_request");
    assert_eq!(client.fails("thread.read", Some(json!({"session": id, "thread": "reviewer"}))).await, "thread_not_found");
    fs::write(project.join("made.txt"), "made\n").unwrap();
    let tree = client.ok("files.tree", json!({"session": id})).await;
    assert_eq!(tree, json!([{"path": "made.txt", "dir": false, "changed": true}, {"path": "kept.txt", "dir": false, "changed": false}]));
    assert_eq!(client.ok("files.read", json!({"session": id, "path": "kept.txt"})).await, json!({"text": "kept\n"}));
    assert_eq!(client.fails("files.read", Some(json!({"session": id, "path": "../data/agents.json"}))).await, "outside_dir");
    assert_eq!(client.fails("files.read", Some(json!({"session": id, "path": "gone.txt"}))).await, "file_not_found");
    let diff = client.ok("files.diff", json!({"session": id})).await;
    assert!(diff["text"].as_str().is_some_and(|d| d.contains("+++ b/made.txt") && !d.contains("kept.txt")), "{diff}");
    let listed = client.ok("sessions.list", Value::Null).await;
    assert_eq!((listed.as_array().unwrap().len(), &listed[0]["id"]), (1, &json!(id)));

    client.ok("session.send", json!({"session": id, "text": "stop me"})).await;
    client.push(session_push(&id, Some("running"))).await;
    client.push(|f| f["type"] == "event" && f["event"]["type"] == "user" && f["event"]["text"] == "stop me").await;
    client.ok("session.stop", json!({"session": id})).await;
    client.push(session_push(&id, Some("waiting"))).await;
    let events = client.ok("thread.read", json!({"session": id, "thread": "main", "after": 4})).await;
    assert_eq!(types(&events), ["5:user", "6:status", "7:status"]);
    assert_eq!(events[2]["status"], "waiting");
    assert!(other.pushes.iter().chain(client.pushes.iter()).all(|f| f["type"] != "event" || f["session"] == id.as_str()));
    assert!(other.pushes.iter().all(|f| f["type"] != "event"), "a connection that read no thread got event pushes");

    client.ok("session.delete", json!({"session": id})).await;
    other.push(session_push(&id, None)).await;
    assert_eq!(client.ok("sessions.list", Value::Null).await, json!([]));

    client.ok("agents.update", json!({"op": "enable", "id": "stub", "on": false})).await;
    client.ok("agents.update", json!({"op": "remove", "id": "stub"})).await;
    assert_eq!(client.fails("agents.update", Some(json!({"op": "enable", "id": "stub", "on": true}))).await, "unknown_agent");
    assert!(Settings::load(&root.join("data")).unwrap().custom.is_empty());
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn an_added_agent_without_results_is_checked_when_core_starts() {
    let root = workdir("protocol-recheck");
    let data = root.join("data");
    fs::create_dir(&data).unwrap();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let settings = json!({"custom": [{"id": "stub", "name": "Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]}]});
    fs::write(data.join("agents.json"), settings.to_string()).unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let stub = checked(&mut client, "stub").await;
    assert_eq!(stub["fit"], "worker", "{stub}");
    let saved: Value = serde_json::from_slice(&fs::read(data.join("agents.json")).unwrap()).unwrap();
    assert_eq!(saved["checks"]["stub"]["read_only"]["result"], "pass");
    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

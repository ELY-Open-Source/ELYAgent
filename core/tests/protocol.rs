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
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const ELY: &str = env!("CARGO_BIN_EXE_ely");
const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WAIT: Duration = Duration::from_secs(30);

/// Starts Core as `ely up` does, writing `<root>/.config/ely/core.json` for `ely` run with `root` as home. Core looks agents up on an empty directory, so agents.list runs no installed CLI; the stub is used by absolute path.
async fn start(root: &Path) -> u16 {
    let (dir, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(root));
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();
    let core = Core::open(root, &dir, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    core.resume_checks().await;
    let listener = core.listen(&config).await.unwrap();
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
}

impl Client {
    async fn connect(port: u16) -> Self {
        let mut client = Self { ws: open(port, "local", Some(TOKEN)).await.unwrap(), next: 0, pushes: Vec::new() };
        assert_eq!(client.frame().await, json!({"type": "hello", "version": 2}));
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
    assert_eq!(client.ok("link.get", Value::Null).await, json!({"via": null, "online": false, "revoked": false, "expired": false}));
    assert_eq!(client.fails("session.send", Some(json!({"session": "0".repeat(32), "text": "hi"}))).await, "session_not_found");
    assert_eq!(client.fails("thread.read", Some(json!({"session": "0".repeat(32), "thread": "main"}))).await, "session_not_found");
    assert_eq!(client.fails("files.tree", Some(json!({"session": "0".repeat(32)}))).await, "session_not_found");
    assert_eq!(client.fails("followup.ask", Some(json!({"session": "0".repeat(32), "question": "q"}))).await, "session_not_found");
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn dirs_list_answers_with_subfolders_over_the_socket() {
    let root = workdir("protocol-dirs");
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let listed = client.ok("dirs.list", json!({"path": root.to_str().unwrap()})).await;
    let names: Vec<&str> = listed["dirs"].as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap()).collect();
    assert_eq!(names, [".config", "bin", "data"], "{listed}");
    let path = Path::new(listed["path"].as_str().unwrap());
    assert_eq!(listed["dirs"][1]["path"], path.join("bin").to_str().unwrap());
    assert_eq!(client.fails("dirs.list", Some(json!({"path": "relative"}))).await, "bad_request");
    assert!(client.ok("dirs.list", json!({})).await["path"].as_str().is_some_and(|p| !p.is_empty()));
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
    let mut blank = create("stub", None).unwrap();
    blank["text"] = json!(" \n\t ");
    assert_eq!(client.fails("session.create", Some(blank)).await, "bad_request");

    let meta = client.ok("session.create", create("stub", None).unwrap()).await;
    let id = meta["id"].as_str().unwrap().to_owned();
    assert_eq!((&meta["status"], &meta["title"], &meta["agent"]), (&json!("running"), &json!("hello there"), &json!("stub")));
    assert_eq!(client.fails("session.create", create("stub", None)).await, "dir_busy");

    let read = json!({"session": id, "thread": "main"});
    let events = client.ok("thread.read", read.clone()).await;
    assert_eq!(types(&events)[..2], ["1:user", "2:status"]);
    let text = client.push(|f| f["type"] == "event" && f["event"]["type"] == "text").await;
    assert_eq!((&text["session"], &text["thread"], &text["event"]["text"]), (&json!(id), &json!("main"), &json!("stub: hello there")));
    client.push(session_push(&id, Some("waiting"))).await;
    other.push(session_push(&id, Some("waiting"))).await;
    assert_eq!(types(&client.ok("thread.read", read.clone()).await), ["1:user", "2:status", "3:text", "4:usage", "5:status"]);
    assert_eq!(types(&client.ok("thread.read", json!({"session": id, "thread": "main", "after": 2})).await), ["3:text", "4:usage", "5:status"]);
    assert_eq!(types(&client.ok("thread.read", json!({"session": id, "thread": "main", "before": 3})).await), ["1:user", "2:status"]);
    assert_eq!(types(&client.ok("thread.read", json!({"session": id, "thread": "main", "before": 1000})).await).len(), 5);
    assert_eq!(client.fails("thread.read", Some(json!({"session": id, "thread": "main", "after": 1, "before": 3}))).await, "bad_request");
    assert_eq!(client.fails("thread.read", Some(json!({"session": id, "thread": "reviewer"}))).await, "thread_not_found");
    fs::write(project.join("made.txt"), "made\n").unwrap();
    let tree = client.ok("files.tree", json!({"session": id})).await;
    assert_eq!(tree, json!([{"path": "made.txt", "dir": false, "changed": true}, {"path": "kept.txt", "dir": false, "changed": false}]));
    assert_eq!((client.ok("files.find", json!({"session": id})).await, client.fails("files.tree", Some(json!({"session": id, "path": "../data"}))).await), (tree.clone(), "outside_dir".to_owned()));
    assert_eq!(client.ok("files.read", json!({"session": id, "path": "kept.txt"})).await, json!({"text": "kept\n"}));
    assert_eq!(client.fails("files.read", Some(json!({"session": id, "path": "../data/agents.json"}))).await, "outside_dir");
    assert_eq!(client.fails("files.read", Some(json!({"session": id, "path": "gone.txt"}))).await, "file_not_found");
    let diff = client.ok("files.diff", json!({"session": id})).await;
    assert!(diff["text"].as_str().is_some_and(|d| d.contains("+++ b/made.txt") && !d.contains("kept.txt")), "{diff}");
    // 2.5 MiB of quotes fits raw PAGE_BYTES but JSON-escapes to > 5 MiB, exercising server.rs's unified reply size guard without closing the socket.
    fs::write(project.join("quotes.txt"), format!("{}\n", "\"".repeat(200)).repeat(13_000)).unwrap();
    assert_eq!(client.fails("files.diff", Some(json!({"session": id}))).await, "too_large");
    fs::remove_file(project.join("quotes.txt")).unwrap();
    let listed = client.ok("sessions.list", Value::Null).await;
    assert_eq!((listed.as_array().unwrap().len(), &listed[0]["id"]), (1, &json!(id)));

    client.ok("session.send", json!({"session": id, "text": "stop me"})).await;
    client.push(session_push(&id, Some("running"))).await;
    client.push(|f| f["type"] == "event" && f["event"]["type"] == "user" && f["event"]["text"] == "stop me").await;
    client.ok("session.stop", json!({"session": id})).await;
    client.push(session_push(&id, Some("waiting"))).await;
    let events = client.ok("thread.read", json!({"session": id, "thread": "main", "after": 5})).await;
    assert_eq!(types(&events), ["6:user", "7:status", "8:status"]);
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

#[tokio::test]
async fn re_enabling_a_manual_model_does_not_probe_the_acp_catalog() {
    let root = workdir("protocol-manual-model");
    let data = root.join("data");
    fs::create_dir(&data).unwrap();
    // Seed a login-gated agent with passing checks; its catalog fails with needs_login, manual models need no probe.
    let pass = json!({"result": "pass"});
    let settings = json!({
        "custom": [{"id": "gated", "name": "Gated", "detect": STUB, "command": [STUB, "--login", "--rich"]}],
        "agents": {"gated": {"on": true, "models": [], "manual": []}},
        "checks": {"gated": {"stream": pass, "resume": pass, "auto": pass, "read_only": pass, "long": pass, "model": pass}}
    });
    fs::write(data.join("agents.json"), settings.to_string()).unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;

    assert_eq!(client.fails("agents.list", Some(json!({"catalog": "gated"}))).await, "needs_login");
    client.ok("agents.update", json!({"op": "add_model", "agent": "gated", "model": "manual-1"})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "gated", "model": "manual-1", "on": false})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "gated", "model": "manual-1", "on": true})).await;

    let listed = client.ok("agents.list", json!({})).await;
    let gated = listed["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "gated").unwrap();
    assert_eq!(gated["enabled"]["models"], json!(["manual-1"]));
    assert_eq!(gated["caps"]["auth"], auth(), "a session needing login keeps the handshake's auth methods");
    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

fn auth() -> Value {
    json!([{"id": "ely-login", "name": "Log in"}, {"id": "ely-terminal", "name": "Terminal", "terminal": {"args": ["login"], "env": {}}}])
}

/// A Core that `ely` finds through `<root>/.config/ely/core.json`, with two checked and enabled stub agents: `main` runs `ely ask` for each `` `ask <role>: <message>` `` it is sent, `quick` waits `slow` seconds on a message starting with SLOW.
async fn swarm(root: &Path, slow: u64) -> (u16, Client) {
    let port = start(root).await;
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let mut client = Client::connect(port).await;
    let main = json!({"id": "main", "name": "Main", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--ask", ELY, "--home", root]});
    let quick = json!({"id": "quick", "name": "Quick", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--slow", slow.to_string()]});
    for decl in [main, quick] {
        let id = decl["id"].as_str().unwrap().to_owned();
        client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
        assert_eq!(checked(&mut client, &id).await["fit"], "worker");
        client.ok("agents.update", json!({"op": "enable", "id": id, "on": true})).await;
    }
    (port, client)
}

fn workflow(name: &str, roles: &[(&str, &str)], default: bool) -> Value {
    let roles: Vec<Value> = roles.iter().map(|(role, agent)| json!({"name": role, "agent": agent})).collect();
    json!({"name": name, "roles": roles, "prompt": "PROMPT-MARK\n", "default": default, "builtin": false})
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
    let mut child = std::process::Command::new(ELY)
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .current_dir(dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(stdin.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
}

/// Polls until the session is waiting; pushes may be minutes apart, longer than one frame wait.
async fn waiting(client: &mut Client, id: &str, limit: Duration) {
    let start = std::time::Instant::now();
    loop {
        let list = client.ok("sessions.list", Value::Null).await;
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

#[tokio::test(flavor = "multi_thread")]
async fn swarm_sessions_consult_workers_with_ely_ask() {
    let root = workdir("protocol-swarm");
    let project = root.join("project");
    fs::create_dir_all(project.join("sub")).unwrap();
    let (port, mut client) = swarm(&root, 3).await;

    let list = client.ok("workflows.list", Value::Null).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!((&list[0]["name"], &list[0]["default"], &list[0]["builtin"]), (&json!("ely"), &json!(true), &json!(true)));
    let mut ely_flow = list[0].clone();
    ely_flow["prompt"] = json!("changed");
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": ely_flow}))).await, "builtin");
    assert_eq!(client.fails("workflows.delete", Some(json!({"name": "ely"}))).await, "builtin");
    let pair = workflow("pair", &[("main", "main"), ("tester", "quick")], true);
    client.ok("workflows.save", json!({"workflow": pair})).await;
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": pair}))).await, "duplicate");
    let helper = workflow("bad", &[("main", "main"), ("helper", "pi")], false);
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": helper}))).await, "not_worker");
    let nine: Vec<(String, &str)> = (0..9).map(|i| (format!("w{i}"), "quick")).collect();
    let mut roles: Vec<(&str, &str)> = nine.iter().map(|(r, a)| (r.as_str(), *a)).collect();
    roles.push(("main", "main"));
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": workflow("big", &roles, false)}))).await, "invalid");
    client.ok("workflows.save", json!({"workflow": workflow("trio", &[("main", "main"), ("a", "quick"), ("b", "quick")], false)})).await;
    let list = client.ok("workflows.list", Value::Null).await;
    let default = list.as_array().unwrap().iter().find(|w| w["default"] == true).unwrap()["name"].as_str().unwrap().to_owned();
    assert_eq!(default, "pair");

    let start = |workflow: &str, text: &str| json!({"dir": project, "workflow": workflow, "text": text});
    assert_eq!(client.fails("session.create", Some(json!({"dir": project, "agent": "main", "workflow": "pair", "text": "x"}))).await, "bad_request");
    assert_eq!(client.fails("session.create", Some(start("ghost", "x"))).await, "workflow_not_found");
    let meta = client.ok("session.create", start(&default, "`ask tester: hello`")).await;
    let id = meta["id"].as_str().unwrap().to_owned();
    assert_eq!((&meta["agent"], &meta["workflow"], &meta["workers"][0]["role"]["name"]), (&json!("main"), &json!("pair"), &json!("tester")));
    assert_eq!(meta["workers"].as_array().unwrap().len(), 1);
    waiting(&mut client, &id, WAIT).await;
    let main = thread(&mut client, &id, "main").await;
    assert_eq!(types(&json!(main)), ["1:user", "2:status", "3:consult", "4:text", "5:usage", "6:status"]);
    assert_eq!((&main[0]["text"], &main[2]["role"]), (&json!("`ask tester: hello`"), &json!("tester")));
    let said = main[3]["text"].as_str().unwrap();
    assert!(said.starts_with("stub: PROMPT-MARK") && said.ends_with("[ask tester -> stub: hello]"), "{said}");
    let tester = thread(&mut client, &id, "tester").await;
    assert_eq!(types(&json!(tester)), ["1:user", "2:status", "3:text", "4:usage", "5:status"]);
    assert_eq!((&tester[0]["text"], &tester[2]["text"]), (&json!("hello"), &json!("stub: hello")));
    assert_eq!(client.fails("thread.read", Some(json!({"session": id, "thread": "a"}))).await, "thread_not_found");

    client.ok("session.send", json!({"session": id, "text": "`ask ghost: hi` `ask tester: again`"})).await;
    waiting(&mut client, &id, WAIT).await;
    let main = thread(&mut client, &id, "main").await;
    let said = main.iter().rev().find(|e| e["type"] == "text").unwrap()["text"].as_str().unwrap();
    let no_role = ely::text::ERR_NO_ROLE.replace("{role}", "ghost");
    assert!(!said.contains("PROMPT-MARK") && said.contains(&format!("[ask ghost -> failed: Error: {no_role}]")) && said.ends_with("[ask tester -> stub: again]"), "{said}");
    let users: Vec<&Value> = main.iter().filter(|e| e["type"] == "user").collect();
    assert_eq!(users.len(), 2, "user messages are the two sent");
    assert!(users.iter().all(|u| !u["text"].as_str().unwrap().contains("stub:")));
    assert_eq!(main.iter().filter(|e| e["type"] == "consult").count(), 2);
    assert_eq!(thread(&mut client, &id, "tester").await.len(), 10);

    let (ok, _, err) = ely(&root, &project.join("sub"), &["ask", "tester"], "hi");
    assert!(!ok && err.contains(&ely::text::ERR_NO_SESSION.replace("{path}", "")[..17]), "{err}");
    let (ok, _, err) = ely(&root, &project, &["ask", "tester"], " \n");
    assert!(!ok && err.contains(ely::text::ERR_EMPTY_MESSAGE), "{err}");
    let (ok, _, err) = ely(&root, &project, &["wait", "0123"], "");
    assert!(!ok && err.contains(&ely::text::ERR_NO_TICKET.replace("{ticket}", "0123")), "{err}");
    let nobody = root.join("nobody");
    fs::create_dir(&nobody).unwrap();
    let (ok, _, err) = ely(&nobody, &project, &["ask", "tester"], "hi");
    assert!(!ok && err.contains(ely::text::ERR_CORE_DOWN), "{err}");
    assert_eq!(post(port, "/api/ask", None, &json!({"ticket": "0".repeat(32), "cwd": project, "role": "tester", "message": "hi"})).await.0, 401);

    client.ok("workflows.save", json!({"previous": "trio", "workflow": workflow("trio", &[("main", "main"), ("a", "quick"), ("b", "quick")], true)})).await;
    let list = client.ok("workflows.list", Value::Null).await;
    let default = list.as_array().unwrap().iter().find(|w| w["default"] == true).unwrap()["name"].as_str().unwrap().to_owned();
    assert_eq!(default, "trio");
    let trio = client.ok("session.create", start(&default, "plain")).await;
    let names: Vec<&Value> = trio["workers"].as_array().unwrap().iter().map(|w| &w["role"]["name"]).collect();
    assert_eq!(names, [&json!("a"), &json!("b")]);
    waiting(&mut client, trio["id"].as_str().unwrap(), WAIT).await;

    let five: Vec<(String, &str)> = (1..=5).map(|i| (format!("w{i}"), "quick")).collect();
    let mut roles: Vec<(&str, &str)> = five.iter().map(|(r, a)| (r.as_str(), *a)).collect();
    roles.insert(0, ("main", "main"));
    client.ok("workflows.save", json!({"workflow": workflow("five", &roles, false)})).await;
    let busy = client.ok("session.create", start("five", "`ask w1: SLOW first`")).await["id"].as_str().unwrap().to_owned();
    let asked = std::time::Instant::now();
    while !thread(&mut client, &busy, "w1").await.iter().any(|e| e["type"] == "user" && e["text"] == "SLOW first") {
        assert!(asked.elapsed() < WAIT, "the main turn never asked w1");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let submit = |role: &str, message: &str, ticket: String| {
        let body = json!({"ticket": ticket, "cwd": project.join("sub"), "role": role, "message": message});
        async move { serde_json::from_str::<Value>(&post(port, "/api/ask", Some(TOKEN), &body).await.1).unwrap() }
    };
    let read = |ticket: String| async move { serde_json::from_str::<Value>(&post(port, "/api/wait", Some(TOKEN), &json!({"ticket": ticket, "ms": 60_000})).await.1).unwrap() };
    let mut asks = Vec::new();
    for (n, (role, message)) in [("w2", "SLOW 2"), ("w1", "SLOW 1"), ("w3", "SLOW 3"), ("w1", "SLOW 1b"), ("w4", "SLOW 4"), ("w1", "SLOW 1c"), ("w5", "SLOW 5")].into_iter().enumerate() {
        let ticket = format!("{n:032x}");
        assert_eq!(submit(role, message, ticket.clone()).await, json!("accepted"));
        asks.push((message, tokio::spawn(read(ticket))));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(post(port, "/api/quit", Some(TOKEN), &json!({})).await.0, 409, "/api/quit accepted while Workers run");
    let bad_ticket = ely::text::ERR_BAD_TICKET.replace("{ticket}", &format!("{:032x}", 0));
    assert_eq!(submit("w2", "again", format!("{:032x}", 0)).await, json!({"error": bad_ticket}));
    assert!(submit("w2", "again", "../x".to_owned()).await["error"].is_string());
    for (message, ask) in asks {
        assert_eq!(ask.await.unwrap(), json!({"reply": format!("stub: {message}")}));
    }
    waiting(&mut client, &busy, WAIT).await;
    let last = format!("{:032x}", 6);
    assert_eq!(read(last.clone()).await, json!({"reply": "stub: SLOW 5"}), "a result can be read again");
    client.ok("session.send", json!({"session": busy, "text": "plain"})).await;
    waiting(&mut client, &busy, WAIT).await;
    assert_eq!(read(last.clone()).await, json!({"no_ticket": ely::text::ERR_NO_TICKET.replace("{ticket}", &last)}), "finished tickets end with the next main turn");
    let w1: Vec<Value> = thread(&mut client, &busy, "w1").await.into_iter().filter(|e| e["type"] == "user" && e["text"] != "SLOW first").map(|e| e["text"].clone()).collect();
    assert_eq!(w1, [json!("SLOW 1"), json!("SLOW 1b"), json!("SLOW 1c")], "one role runs its consults in the order asked");
    let mut spans = Vec::new();
    for i in 1..=5 {
        let events = thread(&mut client, &busy, &format!("w{i}")).await;
        let at: Vec<u64> = events.iter().filter(|e| e["type"] == "status").map(|e| e["at"].as_u64().unwrap()).collect();
        assert_eq!(at.len(), if i == 1 { 8 } else { 2 }, "w{i}: {events:?}");
        assert!(at.windows(2).all(|w| w[0] <= w[1]), "w{i} turns overlap: {at:?}");
        spans.extend(at.chunks(2).map(|c| (c[0], c[1])));
    }
    let most = spans.iter().map(|(s, _)| spans.iter().filter(|(a, b)| a <= s && s < b).count()).max().unwrap();
    assert_eq!(most, 3, "{spans:?}");

    for s in client.ok("sessions.list", Value::Null).await.as_array().unwrap().clone() {
        client.ok("session.delete", json!({"session": s["id"]})).await;
    }
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "takes 12 minutes; run with --ignored"]
async fn a_slow_worker_is_waited_for_through_pending_and_ely_wait() {
    let root = workdir("protocol-slow");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let (_port, mut client) = swarm(&root, 720).await;
    client.ok("workflows.save", json!({"workflow": workflow("slow", &[("main", "main"), ("reviewer", "quick")], true)})).await;
    let meta = client.ok("session.create", json!({"dir": project, "workflow": "slow", "text": "`ask reviewer: SLOW review`"})).await;
    let id = meta["id"].as_str().unwrap().to_owned();
    waiting(&mut client, &id, Duration::from_secs(900)).await;
    let main = thread(&mut client, &id, "main").await;
    let said = main.iter().find(|e| e["type"] == "text").unwrap()["text"].as_str().unwrap();
    assert!(said.ends_with("[ask reviewer -> PENDING; wait -> stub: SLOW review]"), "{said}");
    let consult = main.iter().find(|e| e["type"] == "consult").unwrap();
    assert!(consult["ms"].as_u64().unwrap() >= 720_000, "{consult}");
    let reviewer = thread(&mut client, &id, "reviewer").await;
    assert_eq!(reviewer.iter().filter(|e| e["type"] == "user").count(), 1, "the request was sent once");
    client.ok("session.delete", json!({"session": id})).await;
    fs::remove_dir_all(&root).unwrap();
}

/// Polls until the session has `status`.
async fn reaches(client: &mut Client, id: &str, status: &str) -> Value {
    let start = std::time::Instant::now();
    loop {
        let list = client.ok("sessions.list", Value::Null).await;
        if let Some(meta) = list.as_array().unwrap().iter().find(|m| m["id"] == id && m["status"] == status) {
            return meta.clone();
        }
        assert!(start.elapsed() < Duration::from_secs(60), "session {id} never became {status}: {list}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn goal_runs_a_registered_checklist_to_done() {
    let root = workdir("protocol-goal");
    let (first, second) = (root.join("first"), root.join("second"));
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    let port = start(&root).await;
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let mut client = Client::connect(port).await;
    let decl = json!({"id": "tasker", "name": "Tasker", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--tasks", ELY, "--home", root]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "tasker").await;
    client.ok("agents.update", json!({"op": "enable", "id": "tasker", "on": true})).await;

    let outside = ely(&root, &root, &["tasks", "TASKS.md"], "");
    let a = client.ok("session.create", json!({"dir": first, "agent": "tasker", "text": "five steps", "goal": true})).await;
    assert_eq!(a["goal"], true);
    let done = reaches(&mut client, a["id"].as_str().unwrap(), "done").await;
    let a_users: Vec<Value> = thread(&mut client, a["id"].as_str().unwrap(), "main").await.into_iter().filter(|e| e["type"] == "user").map(|e| e["text"].clone()).collect();
    let a_texts: Vec<Value> = thread(&mut client, a["id"].as_str().unwrap(), "main").await.into_iter().filter(|e| e["type"] == "text").map(|e| e["text"].clone()).collect();

    let b = client.ok("session.create", json!({"dir": second, "agent": "tasker", "text": "plain"})).await;
    let b_id = b["id"].as_str().unwrap().to_owned();
    reaches(&mut client, &b_id, "waiting").await;
    client.ok("session.goal", json!({"session": b_id, "on": true})).await;
    client.ok("session.send", json!({"session": b_id, "text": "now with goal"})).await;
    let b_done = reaches(&mut client, &b_id, "done").await;
    client.ok("session.goal", json!({"session": b_id, "on": false})).await;
    let b_off = client.ok("sessions.list", Value::Null).await.as_array().unwrap().iter().find(|m| m["id"] == b_id).unwrap().clone();
    let lists = [&first, &second].map(|d| fs::read_to_string(d.join("TASKS.md")).unwrap());
    drop(client);
    fs::remove_dir_all(&root).unwrap();

    assert!(!outside.0 && outside.2.contains("No Ely session found in"), "{outside:?}");
    assert_eq!(done["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    assert_eq!(a_users, [json!("five steps"), json!("Continue"), json!("Continue"), json!("Continue"), json!("Continue"), json!("Continue")]);
    let registered = format!(" [tasks -> Registered {} (5 open, 0 done, 0 failed)]", Path::new(a["dir"].as_str().unwrap()).join("TASKS.md").display());
    assert!(a_texts[0].as_str().unwrap().ends_with(&registered), "{}", a_texts[0]);
    assert_eq!(a_texts[1..].iter().filter(|t| t.as_str().unwrap().ends_with("[tasks -> ticked]")).count(), 5, "{a_texts:?}");
    assert_eq!(b_done["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    assert_eq!((&b_off["goal"], &b_off["status"]), (&json!(false), &json!("done")));
    for list in lists {
        assert!(!list.contains("[ ]") && list.matches("- [x]").count() == 5, "{list}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restarted_core_resumes_goal_sessions_with_their_unfinished_turn() {
    let root = workdir("protocol-restart");
    let (before, after, project, state) = (root.join("before"), root.join("after"), root.join("project"), root.join("state"));
    for dir in [&project, &state, &after.join("data").join("sessions")] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut client = Client::connect(start(&before).await).await;
    let decl = json!({"id": "stub", "name": "Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "stub").await;
    client.ok("agents.update", json!({"op": "enable", "id": "stub", "on": true})).await;
    drop(client);
    fs::copy(before.join("data").join("agents.json"), after.join("data").join("agents.json")).unwrap();
    let (goal_id, plain) = ("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210");
    for (id, goal) in [(goal_id, true), (plain, false)] {
        let dir = after.join("data").join("sessions").join(id);
        fs::create_dir(&dir).unwrap();
        let mut thread = ely::store::Thread::open(&dir.join("main.jsonl")).unwrap();
        thread.append_all(vec![ely::store::Kind::User { text: "the task".into(), files: Vec::new(), turn: None }, ely::store::Kind::Status { status: ely::store::Status::Running, turn: None }]).unwrap();
        drop(thread);
        let meta = json!({"id": id, "dir": project, "agent": "stub", "title": "t", "status": "running", "goal": goal, "created": 1, "active": 1, "brief": goal, "pending": ["the task"]});
        fs::write(dir.join("session.json"), meta.to_string()).unwrap();
    }

    let mut client = Client::connect(start(&after).await).await;
    reaches(&mut client, goal_id, "stuck").await;
    let events = thread(&mut client, goal_id, "main").await;
    let untouched = thread(&mut client, plain, "main").await;
    let plain_meta = client.ok("sessions.list", Value::Null).await.as_array().unwrap().iter().find(|m| m["id"] == plain).unwrap().clone();
    drop(client);
    fs::remove_dir_all(&root).unwrap();

    let seqs: Vec<u64> = events.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>(), "{events:?}");
    let pick = |kind: &str| events.iter().filter(|e| e["type"] == kind).map(|e| e["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(pick("user"), ["the task", "Continue", "Continue"], "{events:?}");
    let texts = pick("text");
    assert!(texts[0].starts_with("stub: the task\n\nGoal mode is enabled."), "{texts:?}");
    assert_eq!(texts[1..], ["stub: Continue", "stub: Continue"]);
    assert_eq!(events[2]["status"], "waiting", "the restart ends the cut turn first: {events:?}");
    assert_eq!(plain_meta["status"], "waiting");
    assert_eq!(untouched.len(), 3, "{untouched:?}");
}

/// Acceptance 17: with `root` as home and Core started there, the app's end-to-end test connects with no setup and sends one message to the `stub` agent.
#[tokio::test(flavor = "multi_thread")]
async fn the_desktop_app_connects_with_no_setup() {
    let root = workdir("desktop");
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let decl = json!({"id": "stub", "name": "Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--delay", "1"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    assert_eq!(checked(&mut client, "stub").await["fit"], "worker");
    client.ok("agents.update", json!({"op": "enable", "id": "stub", "on": true})).await;
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(std::path::PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(home.join(".cargo"), std::path::PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(home.join(".rustup"), std::path::PathBuf::from);
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new("nsh");
    nsh.args(["test", "src/.e2e/desktop.test.tsx"]).current_dir(app);
    for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR")) {
        nsh.env_remove(key);
    }
    let cfg = ely::home::data_dir(&root);
    fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();
    let home_dir = root.to_str().unwrap().trim_start_matches(r"\\?\");
    let run = nsh.env("HOME", home_dir).env("USERPROFILE", home_dir).env("CARGO_HOME", cargo).env("RUSTUP_HOME", rustup).output().await.unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh test failed:\n{out}");
    let list = client.ok("sessions.list", Value::Null).await;
    assert_eq!(list.as_array().unwrap().len(), 1, "{list}");
    let prompts = fs::read_to_string(state.join(list[0]["acp"].as_str().unwrap())).unwrap();
    assert_eq!(prompts, "stub: hello\n", "the stub got one prompt");
    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn workflow_default_only_preserves_edits_and_save_checks_usable_under_lock() {
    let root = workdir("protocol-workflow-default-only");
    let (_port, mut client) = swarm(&root, 1).await;

    let initial = workflow("mine", &[("main", "main"), ("tester", "quick")], false);
    client.ok("workflows.save", json!({"workflow": initial})).await;

    // Client B updates `mine`'s prompt while Client A still holds the old `initial` copy.
    let mut updated = initial.clone();
    updated["prompt"] = json!("Updated by B.\n");
    client.ok("workflows.save", json!({"previous": "mine", "workflow": updated})).await;

    // Client A sets `mine` as default with `default_only: true` using its stale copy; Core must preserve B's prompt.
    let mut stale = initial.clone();
    stale["default"] = json!(true);
    client.ok("workflows.save", json!({"previous": "mine", "workflow": stale, "default_only": true})).await;

    let list = client.ok("workflows.list", Value::Null).await;
    let mine = list.as_array().unwrap().iter().find(|w| w["name"] == "mine").unwrap();
    assert_eq!(mine["default"], json!(true));
    assert_eq!(mine["prompt"], json!("Updated by B.\n"));

    // Built-in `ely` also switches default via `default_only: true`, and missing workflows return `workflow_not_found`.
    let ely = list.as_array().unwrap().iter().find(|w| w["name"] == "ely").unwrap().clone();
    let mut ely_default = ely.clone();
    ely_default["default"] = json!(true);
    client.ok("workflows.save", json!({"previous": "ely", "workflow": ely_default, "default_only": true})).await;
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": workflow("ghost", &[("main", "main")], true), "default_only": true}))).await, "workflow_not_found");

    // Disabling a manual model or an agent causes `workflows.save` to reject atomically under Core's settings lock.
    client.ok("agents.update", json!({"op": "add_model", "agent": "main", "model": "m-temp"})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "main", "model": "m-temp", "on": false})).await;
    let with_disabled_model = json!({
        "name": "bad-model",
        "roles": [{"name": "main", "agent": "main", "model": "m-temp", "level": null}],
        "prompt": "Go.\n",
        "default": false,
        "builtin": false
    });
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": with_disabled_model}))).await, "model_disabled");

    client.ok("agents.update", json!({"op": "enable", "id": "quick", "on": false})).await;
    assert_eq!(client.fails("workflows.save", Some(json!({"workflow": workflow("bad-agent", &[("main", "main"), ("tester", "quick")], false)}))).await, "agent_disabled");

    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_list_uses_scan_and_catalog_caches_and_honors_refresh() {
    let root = workdir("protocol-agents-cache");
    let (dir, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root));
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();

    let ver_hits = root.join("ver-hits.txt");
    let acp_hits = root.join("acp-hits.txt");
    let load = root.join("load");
    fs::create_dir_all(&load).unwrap();
    #[cfg(windows)]
    let wrapper = {
        let p = bin.join("fast.cmd");
        let body = format!(
            "@echo off\r\nif \"%~1\"==\"--version\" (\r\n  echo x>>\"{}\"\r\n  echo 1.2.3\r\n  exit /b 0\r\n)\r\necho x>>\"{}\"\r\n\"{}\" --config-models alpha,beta --rich --fork --load \"{}\" %*\r\n",
            ver_hits.display(),
            acp_hits.display(),
            STUB,
            load.display(),
        );
        fs::write(&p, body).unwrap();
        p
    };
    #[cfg(unix)]
    let wrapper = {
        use std::os::unix::fs::PermissionsExt;
        let p = bin.join("fast");
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo x >> \"{}\"\n  echo 1.2.3\n  exit 0\nfi\necho x >> \"{}\"\nexec \"{}\" --config-models alpha,beta --rich --fork --load \"{}\" \"$@\"\n",
            ver_hits.display(),
            acp_hits.display(),
            STUB,
            load.display(),
        );
        fs::write(&p, body).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    let hits = |p: &Path| fs::read_to_string(p).map(|s| s.lines().count()).unwrap_or(0);

    // Seed agents.json with passing checks so background self-check does not race with acp_hits.
    let mut settings = Settings::default();
    let decl = ely::agents::Decl {
        id: "fast".to_owned(),
        name: "Fast".to_owned(),
        detect: "fast".to_owned(),
        command: vec![wrapper.to_string_lossy().into_owned()],
        main: Default::default(),
        worker: Default::default(),
    };
    settings.add_custom(decl.clone()).unwrap();
    let passed = ely::check::ITEMS.into_iter().map(|i| (i, ely::check::Outcome::Pass)).collect();
    settings.set_checks(&decl, passed);
    settings.save(&dir).unwrap();

    let spawn_core = |dir: &Path, bin: &Path, config: &Path| {
        let (root, dir, bin, config) = (root.clone(), dir.to_path_buf(), bin.to_path_buf(), config.to_path_buf());
        async move {
            let core = Core::open(&root, &dir, TOKEN.to_owned(), bin.into_os_string()).unwrap();
            let listener = core.listen(&config).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let task = tokio::spawn(server::serve(listener, core));
            (port, task)
        }
    };

    let (port1, task1) = spawn_core(&dir, &bin, &config).await;
    let mut client = Client::connect(port1).await;

    let first = client.ok("agents.list", json!({})).await;
    let info = first["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "fast").unwrap();
    assert_eq!(info["found"]["version"], json!({"Ok": "1.2.3"}));
    assert_eq!(hits(&ver_hits), 1);

    client.ok("agents.list", json!({})).await;
    assert_eq!(hits(&ver_hits), 1, "cached agents.list must reuse scan cache");

    client.ok("agents.list", json!({"refresh": true})).await;
    assert_eq!(hits(&ver_hits), 2, "refresh=true must re-probe --version");

    let cat1 = client.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!(cat1["catalog"]["models"].as_array().unwrap().len(), 2);
    assert_eq!(cat1["catalog"]["levels"].as_array().unwrap().len(), 3);
    assert!(dir.join("catalog-cache.json").is_file(), "catalog-cache.json must be written");
    assert_eq!(hits(&acp_hits), 1);
    let caps = |list: &Value| list["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "fast").unwrap()["caps"].clone();
    let modes = json!([{"id": "default", "name": "Default"}, {"id": "read-only", "name": "Read-Only"}, {"id": "plan", "name": "Plan"}, {"id": "agent", "name": "Agent"}]);
    let want = json!({"resume": true, "fork": true, "image": true, "resource": true, "modes": modes, "auth": auth()});
    assert_eq!(caps(&cat1), want);

    client.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!(hits(&acp_hits), 1, "second catalog read must hit cache");

    // Enabling agent and enabling a model from the cached catalog must not re-run --version or ACP.
    client.ok("agents.update", json!({"op": "enable", "id": "fast", "on": true})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "fast", "model": "alpha", "on": true})).await;
    assert_eq!(hits(&ver_hits), 2);
    assert_eq!(hits(&acp_hits), 1);

    // Restart Core against the same data dir: persisted catalog-cache.json still avoids an ACP probe.
    drop(client);
    task1.abort();
    let (port2, task2) = spawn_core(&dir, &bin, &config).await;
    let mut client2 = Client::connect(port2).await;
    let cat2 = client2.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!((&cat2["catalog"], caps(&cat2)), (&cat1["catalog"], want), "caps survive a Core restart");
    assert_eq!(hits(&acp_hits), 1, "persisted catalog-cache.json must survive Core restart");

    client2.ok("agents.list", json!({"catalog": "fast", "refresh": true})).await;
    assert_eq!(hits(&acp_hits), 2, "catalog refresh=true must re-probe ACP");

    // Remove catalog-cache.json and restart Core WITHOUT pre-warming scan cache: cold session.create must still populate catalog-cache.json via the single writer.
    drop(client2);
    task2.abort();
    fs::remove_file(dir.join("catalog-cache.json")).unwrap();
    let project = root.join("proj");
    fs::create_dir_all(&project).unwrap();
    let (port3, task3) = spawn_core(&dir, &bin, &config).await;
    let mut client3 = Client::connect(port3).await;
    let acp_before_session = hits(&acp_hits);
    let sess = client3.ok("session.create", json!({"dir": project, "agent": "fast", "model": "alpha", "text": "hello"})).await;
    let sid = sess["id"].as_str().unwrap().to_owned();
    waiting(&mut client3, &sid, WAIT).await;
    for _ in 0..50 {
        if dir.join("catalog-cache.json").is_file() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(dir.join("catalog-cache.json").is_file(), "cold open_session must opportunistically write catalog-cache.json without prior scan");
    let acp_after_session = hits(&acp_hits);
    assert_eq!(acp_after_session, acp_before_session + 1);
    let cat3 = client3.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!(cat3["catalog"]["current"], json!("alpha"));
    assert_eq!(hits(&acp_hits), acp_after_session, "catalog read after live session must hit opportunistically populated cache");
    client3.ok("session.delete", json!({"session": sid})).await;

    // Even when set_config fails on an invalid thought_level after model succeeds, the newly observed model config is still recorded.
    client3.ok("agents.update", json!({"op": "model", "agent": "fast", "model": "beta", "on": true})).await;
    let sess_bad = client3.ok("session.create", json!({"dir": project, "agent": "fast", "model": "beta", "level": "invalid-level", "text": "hi"})).await;
    let sid_bad = sess_bad["id"].as_str().unwrap().to_owned();
    let deadline = std::time::Instant::now() + WAIT;
    loop {
        let meta = client3.ok("sessions.list", Value::Null).await;
        if meta.as_array().unwrap().iter().find(|s| s["id"] == sid_bad).is_some_and(|s| s["status"] == "stuck") {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "session {sid_bad} never became stuck: {meta}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let cat_deadline = std::time::Instant::now() + WAIT;
    let cat4 = loop {
        let cat = client3.ok("agents.list", json!({"catalog": "fast"})).await;
        if cat["catalog"]["current"] == json!("beta") {
            break cat;
        }
        assert!(std::time::Instant::now() < cat_deadline, "partial open_session failure never updated catalog to beta: {cat}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(cat4["catalog"]["levels"].as_array().unwrap().len(), 3);
    client3.ok("session.delete", json!({"session": sid_bad})).await;

    drop(client3);
    task3.abort();
    fs::remove_dir_all(&root).unwrap();
}

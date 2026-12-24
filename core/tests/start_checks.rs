//! I06: an agent or model turned off while a start of that agent waits for its version is not started. This binary has a single test, since the stub's version gate is set in its environment.

mod common;

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant, UNIX_EPOCH};

use common::{STUB, copy_exec, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const WAIT: Duration = Duration::from_secs(60);

async fn call(ws: &mut Ws, id: &mut u64, method: &str, params: Value) -> Value {
    *id += 1;
    ws.send(Message::text(json!({"id": *id, "method": method, "params": params}).to_string())).await.unwrap();
    loop {
        let msg = tokio::time::timeout(WAIT, ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        let Message::Text(text) = msg else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == json!(*id) {
            assert!(frame.get("error").is_none(), "{method}: {frame}");
            return frame["reply"]["result"].clone();
        }
    }
}

fn stamp(exe: &Path) -> String {
    fs::metadata(exe).unwrap().modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos().to_string()
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < WAIT, "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Removes a file the case before may have left.
fn gone(file: &Path) {
    match fs::remove_file(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => panic!("remove {}: {e}", file.display()),
        _ => {}
    }
}

/// What happened to a start: every error of its thread, and how often the agent opened a session.
async fn started(root: &Path, main: &Path, worker: bool, change: Option<Value>, log: &Path, gate: &Path) -> (Vec<String>, usize) {
    let (data, work, opened) = (root.join("data"), root.join("work"), root.join("opened"));
    for dir in [&work, &data.join("workflows")] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(data.join("workflows/wf.md"), "---\nhelper: agent m2\n---\nprompt\n").unwrap();
    let mut settings = Settings::load(&data).unwrap();
    let extra = ["--config-models", "m1,m2", "--mcp-log", opened.to_str().unwrap()].map(str::to_owned);
    for (id, exe, args) in [("agent", STUB, extra.to_vec()), ("main", main.to_str().unwrap(), vec!["--delay".into(), "600".into()])] {
        let decl = Decl { id: id.into(), name: id.into(), detect: exe.into(), command: std::iter::once(exe.to_owned()).chain(args).collect(), main: Params::default(), worker: Params { args: Vec::new(), mode: Some("plan".into()) } };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent(id, true, &[Found { id: id.into(), path: exe.into(), version: Ok("1.0.0".into()) }]).unwrap();
    }
    settings.add_model("agent", "m2").unwrap();
    settings.save(&data).unwrap();
    let core = Core::open(root, &data, "tok".into(), Default::default()).unwrap();
    let listener = core.listen(&data).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    let mut ws = tokio_tungstenite::connect_async(req).await.unwrap().0;
    let mut n = 0;
    gone(&gate.join(stamp(Path::new(STUB))));
    gone(log);
    let probing = format!("start {}", stamp(Path::new(STUB)));
    let waits = || fs::read_to_string(log).is_ok_and(|l| l.contains(&probing));
    let create = if worker { json!({"dir": work, "agent": "main", "workflow": "wf", "text": "go"}) } else { json!({"dir": work, "agent": "agent", "model": "m2", "text": "go"}) };
    let id = call(&mut ws, &mut n, "session.create", create).await["id"].as_str().unwrap().to_owned();
    if worker {
        let body = json!({"ticket": "abcdefabcdefabcdefabcdefabcdef01", "cwd": work, "role": "helper", "message": "q"}).to_string();
        let mut http = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        http.write_all(format!("POST /api/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        let mut said = String::new();
        http.read_to_string(&mut said).await.unwrap();
        assert!(said.starts_with("HTTP/1.1 200"), "{said}");
    }
    until("the start asks the agent's version", waits).await;
    if let Some(change) = change {
        call(&mut ws, &mut n, "agents.update", change).await;
    }
    assert!(!opened.exists(), "the agent opened a session before its version was known");
    fs::write(gate.join(stamp(Path::new(STUB))), "").unwrap();
    let thread = data.join("sessions").join(&id).join(if worker { "helper.jsonl" } else { "main.jsonl" });
    let mut events: Vec<Value> = Vec::new();
    until("the start ends", || {
        events = fs::read_to_string(&thread).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        events.iter().any(|e| e["type"] == "status" && e["status"] != "running")
    }).await;
    let errors = events.iter().filter(|e| e["type"] == "error").map(|e| e["message"].as_str().unwrap().to_owned()).collect();
    let ran = if opened.exists() { fs::read_to_string(&opened).unwrap().lines().filter(|l| l.contains(r#""method":"new""#)).count() } else { 0 };
    // Ends the agents, whose program is removed with the rest.
    call(&mut ws, &mut n, "session.delete", json!({"session": id})).await;
    ws.close(None).await.unwrap();
    served.abort();
    drop(core);
    (errors, ran)
}

/// I06 (B149): an agent turned off, removed or left without its model while its start waits for `--version` opens no session, and the thread says which it was.
#[tokio::test(flavor = "multi_thread")]
async fn i06_an_agent_turned_off_while_its_version_is_asked_is_not_started() {
    let root = workdir("start-checks");
    let (log, gate, main) = (root.join("version.log"), root.join("gate"), root.join("bin").join(Path::new(STUB).file_name().unwrap()));
    for dir in [&gate, &root.join("bin")] {
        fs::create_dir_all(dir).unwrap();
    }
    copy_exec(Path::new(STUB), &main);
    fs::File::options().append(true).open(&main).unwrap().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000)).unwrap();
    fs::write(gate.join(stamp(&main)), "").unwrap();
    // SAFETY: the only test of this binary, before any Core starts a probe.
    unsafe {
        std::env::set_var("ELY_STUB_VERSION_LOG", &log);
        std::env::set_var("ELY_STUB_GATE", &gate);
    }
    let changes = [
        ("off", Some(json!({"op": "enable", "id": "agent", "on": false})), Some("agent agent is not enabled")),
        ("model off", Some(json!({"op": "model", "agent": "agent", "model": "m2", "on": false})), Some("model m2 of agent agent is not enabled")),
        ("removed", Some(json!({"op": "remove", "id": "agent"})), Some("no agent declared with id agent")),
        ("left alone", None, None),
    ];
    let (mut kept_out, mut ran) = (0, 0);
    for worker in [false, true] {
        for (n, (name, change, why)) in changes.iter().enumerate() {
            let case = format!("{name}, worker {worker}");
            let (errors, opened) = started(&root.join(format!("{worker}-{n}")), &main, worker, change.clone(), &log, &gate).await;
            assert_eq!(opened, usize::from(why.is_none()), "{case}: sessions opened; {errors:?}");
            assert_eq!(errors, why.iter().map(|w| (*w).to_owned()).collect::<Vec<_>>(), "{case}");
            kept_out += usize::from(opened == 0);
            ran += opened;
        }
    }
    let start = Instant::now();
    // On Windows a program is held until its last process has ended.
    while let Err(e) = fs::remove_dir_all(&root) {
        assert!(start.elapsed() < WAIT, "{e}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!((kept_out, ran), (6, 2));
}

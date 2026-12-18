mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use common::{STUB, copy_exec, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn send(ws: &mut Ws, id: u64, method: &str, params: Value) {
    ws.send(Message::Text(json!({"id": id, "method": method, "params": params}).to_string().into())).await.unwrap();
}

async fn reply(ws: &mut Ws, id: u64) -> Value {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(60), ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        if let Message::Text(text) = msg {
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == json!(id) {
                return frame;
            }
        }
    }
}

async fn call(ws: &mut Ws, id: u64, method: &str, params: Value) -> Value {
    send(ws, id, method, params).await;
    reply(ws, id).await
}

fn decl(id: &str, exe: &str, args: &[&str]) -> Decl {
    let args = args.iter().map(|a| (*a).to_owned()).collect();
    Decl { id: id.into(), name: id.into(), command: vec![exe.to_owned()], detect: exe.to_owned(), main: Params { args, mode: None }, worker: Params::default() }
}

/// Sets `exe`'s modification time to `secs` and returns the stamp its gated `--version` waits for.
fn stamp_at(exe: &Path, secs: u64) -> String {
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().access_mode(0x100).open(exe).unwrap()
    };
    #[cfg(unix)]
    let file = fs::File::open(exe).unwrap();
    file.set_modified(UNIX_EPOCH + Duration::from_secs(secs)).unwrap();
    (u128::from(secs) * 1_000_000_000).to_string()
}

/// Waits until `file` exists.
fn wait_file(file: &Path, what: &str) {
    let until = Instant::now() + Duration::from_secs(30);
    while !file.exists() {
        assert!(Instant::now() < until, "{what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Waits until the gated `--version` of the stub has started.
fn wait_start(log: &Path) {
    let until = Instant::now() + Duration::from_secs(30);
    while !fs::read_to_string(log).is_ok_and(|l| l.contains("start ")) {
        assert!(Instant::now() < until, "no --version probe started");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Opens a Core over `root` whose settings hold one checked, enabled agent `a` that runs `exe` with `args`.
async fn open(root: &Path, exe: &str, args: &[&str]) -> (std::sync::Arc<Core>, Ws, Ws) {
    let (data, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(root));
    for dir in [&data, &bin, &config] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut settings = Settings::load(&data).unwrap();
    let a = decl("a", exe, args);
    settings.add_custom(a.clone()).unwrap();
    settings.set_checks(&a, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    settings.set_agent("a", true, &[Found { id: "a".into(), path: exe.into(), version: Ok("1.0.0".into()) }]).unwrap();
    settings.save(&data).unwrap();
    let core = Core::open(root, &data, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(server::serve(listener, core.clone()));
    let mut clients = Vec::new();
    for _ in 0..2 {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
        clients.push(tokio_tungstenite::connect_async(req).await.unwrap().0);
    }
    let second = clients.pop().unwrap();
    (core, clients.pop().unwrap(), second)
}

/// T59: a change whose agent is disabled or replaced while its `--version` probe runs neither probes the old catalog nor lands on the new declaration, and one whose agent is upgraded in place during its catalog probe probes again. Its own test binary: the stub's version gate is process-wide.
#[tokio::test(flavor = "multi_thread")]
async fn agent_changes_racing_their_version_probe_act_on_the_declaration_they_named() {
    let root = workdir("agents-update-race");
    let stamp = fs::metadata(STUB).unwrap().modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos().to_string();
    let (log, gates) = (root.join("version.log"), [root.join("gate-1"), root.join("gate-2"), root.join("gate-3")]);
    for gate in &gates {
        fs::create_dir_all(gate).unwrap();
    }
    // SAFETY: this binary runs one test and sets the gate before any Core starts a probe.
    unsafe {
        std::env::set_var("ELY_STUB_VERSION_LOG", &log);
        std::env::set_var("ELY_STUB_GATE", &gates[0]);
    }

    let sessions = root.join("catalog.jsonl");
    let first = root.join("first");
    let (core, mut ws, mut other) = open(&first, STUB, &["--config-models", "m1,m2", "--mcp-log", sessions.to_str().unwrap()]).await;
    send(&mut ws, 1, "agents.update", json!({"op": "model", "agent": "a", "model": "m2", "on": true})).await;
    wait_start(&log);
    assert!(call(&mut other, 2, "agents.update", json!({"op": "enable", "id": "a", "on": false})).await.get("error").is_none());
    fs::write(gates[0].join(&stamp), "").unwrap();
    let model = reply(&mut ws, 1).await;
    assert_eq!(model["error"]["kind"], json!("agent_disabled"), "{model}");
    assert!(!sessions.exists(), "no catalog probe runs for an agent disabled during its version probe");
    drop((core, ws, other));

    fs::remove_file(&log).unwrap();
    unsafe { std::env::set_var("ELY_STUB_GATE", &gates[1]) };
    let second: PathBuf = root.join("second");
    let (core, mut ws, mut other) = open(&second, STUB, &["--config-models", "m1,m2"]).await;
    assert!(call(&mut other, 3, "agents.update", json!({"op": "enable", "id": "a", "on": false})).await.get("error").is_none());
    send(&mut ws, 4, "agents.update", json!({"op": "enable", "id": "a", "on": true})).await;
    wait_start(&log);
    assert!(call(&mut other, 5, "agents.update", json!({"op": "remove", "id": "a"})).await.get("error").is_none());
    let b = decl("a", STUB, &["--config-models", "m3"]);
    assert!(call(&mut other, 6, "agents.update", json!({"op": "add", "decl": b})).await.get("error").is_none());
    fs::write(gates[1].join(&stamp), "").unwrap();
    let enable = reply(&mut ws, 4).await;
    assert_eq!(enable["error"]["kind"], json!("unknown_agent"), "{enable}");
    let saved = Settings::load(&second.join("data")).unwrap();
    assert!(!saved.agents.get("a").is_some_and(|e| e.on), "the replacement declaration stays off");
    let until = Instant::now() + Duration::from_secs(120);
    let mut n = 100;
    loop {
        n += 1;
        let list = call(&mut other, n, "agents.list", json!({})).await;
        let checking = list["reply"]["result"]["agents"].as_array().unwrap().iter().any(|a| a["checking"] == json!(true));
        if !checking {
            break;
        }
        assert!(Instant::now() < until, "the added agent's self-check did not end");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    drop((core, ws, other));

    let third = root.join("third");
    let (exe, new_gate, probes) = (root.join("upgrade").join(STUB.rsplit(['/', '\\']).next().unwrap()), root.join("new-gate"), root.join("probes.jsonl"));
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    fs::create_dir_all(&new_gate).unwrap();
    copy_exec(Path::new(STUB), &exe);
    let (v1, v2) = (stamp_at(&exe, 1_700_000_000), (u128::from(1_700_000_100u64) * 1_000_000_000).to_string());
    for v in [&v1, &v2] {
        fs::write(gates[2].join(v), "").unwrap();
    }
    unsafe { std::env::set_var("ELY_STUB_GATE", &gates[2]) };
    let exe_str = exe.to_str().unwrap();
    let (core, mut ws, other) = open(&third, exe_str, &["--config-models", "m1,m2", "--new-gate", new_gate.to_str().unwrap(), "--mcp-log", probes.to_str().unwrap()]).await;
    send(&mut ws, 7, "agents.update", json!({"op": "model", "agent": "a", "model": "m2", "on": true})).await;
    wait_file(&new_gate.join("new"), "no catalog probe opened a session");
    assert_eq!(stamp_at(&exe, 1_700_000_100), v2);
    fs::write(new_gate.join("release"), "").unwrap();
    let model = reply(&mut ws, 7).await;
    assert!(model.get("error").is_none(), "{model}");
    let opened = fs::read_to_string(&probes).unwrap().lines().count();
    assert_eq!(opened, 2, "the catalog is probed again for the upgraded agent");
    drop((core, ws, other));
    fs::remove_dir_all(&root).unwrap();
}

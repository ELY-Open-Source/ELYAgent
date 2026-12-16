mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{Checks, ITEMS, Outcome};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn call(ws: &mut Ws, id: u64, method: &str, params: Value) -> Value {
    ws.send(Message::Text(json!({"id": id, "method": method, "params": params}).to_string().into())).await.unwrap();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(30), ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        if let Message::Text(text) = msg {
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == json!(id) {
                return frame;
            }
        }
    }
}

fn seed(data: &Path, marker: &Path) {
    fs::create_dir_all(data).unwrap();
    let mut settings = Settings::load(data).unwrap();
    for (id, args) in [("stub", vec!["--rich", "--config-models", "m1,m2", "--login-file", marker.to_str().unwrap()]), ("locked", vec!["--rich", "--login"])] {
        let args = args.into_iter().map(str::to_owned).collect();
        let decl = Decl { id: id.into(), name: id.into(), command: vec![STUB.to_owned()], detect: STUB.to_owned(), main: Params { args, mode: None }, worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        let mut checks: Checks = ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect();
        if id == "stub" {
            checks.insert(ITEMS[0], Outcome::Fail { detail: "agent needs login".into() });
        }
        settings.set_checks(&decl, checks);
        if id == "locked" {
            let found = [Found { id: id.into(), path: STUB.into(), version: Ok("1.0.0".into()) }];
            settings.set_agent(id, true, &found).unwrap();
        }
    }
    settings.save(data).unwrap();
}

fn agent<'a>(agents: &'a Value, id: &str) -> &'a Value {
    agents["reply"]["result"]["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == json!(id)).unwrap()
}

#[tokio::test]
async fn login_runs_authenticate_and_reads_the_catalog_again() {
    let root = workdir("agents-login");
    let (data, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root));
    let marker = root.join("logged-in");
    seed(&data, &marker);
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();
    let core = Core::open(&root, &data, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    let weak = Arc::downgrade(&core);
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(server::serve(listener, core));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();

    let before = call(&mut ws, 1, "agents.list", json!({"catalog": "stub", "refresh": true})).await;
    let listed = call(&mut ws, 2, "agents.list", json!({})).await;
    let terminal = call(&mut ws, 3, "agents.login", json!({"agent": "stub", "method": "ely-terminal"})).await;
    let unknown = call(&mut ws, 4, "agents.login", json!({"agent": "stub", "method": "nope"})).await;
    let missing = call(&mut ws, 5, "agents.login", json!({"agent": "ghost", "method": "ely-login"})).await;
    let marked_early = marker.exists();
    let login = call(&mut ws, 6, "agents.login", json!({"agent": "stub", "method": "ely-login"})).await;
    let project = root.join("project");
    fs::create_dir_all(&project).unwrap();
    let created = call(&mut ws, 7, "session.create", json!({"dir": project, "agent": "locked", "text": "hi"})).await;
    let mut locked = Value::Null;
    for n in 0..300 {
        let list = call(&mut ws, 100 + n, "agents.list", json!({})).await;
        locked = agent(&list, "locked").clone();
        if locked["login"] == json!(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let decl = json!({"id": "fresh", "name": "Fresh", "detect": STUB, "command": [STUB, "--rich", "--login"]});
    let added = call(&mut ws, 8, "agents.update", json!({"op": "add", "decl": decl})).await;
    let mut fresh = Value::Null;
    for n in 0..300 {
        let list = call(&mut ws, 1000 + n, "agents.list", json!({})).await;
        fresh = agent(&list, "fresh").clone();
        if fresh["checking"] == json!(false) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    ws.close(None).await.unwrap();
    handle.abort();
    let _ = handle.await;
    while weak.strong_count() > 0 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    fs::remove_dir_all(&root).unwrap();

    assert_eq!(before["error"]["kind"], json!("needs_login"), "{before}");
    let stub = agent(&listed, "stub");
    assert_eq!(stub["login"], json!(true), "a needs_login probe marks the agent");
    let auth = &stub["caps"]["auth"];
    assert_eq!(auth[0]["id"], json!("ely-login"), "{listed}");
    assert_eq!(auth[1]["terminal"]["args"], json!(["login"]), "{listed}");
    assert_eq!(terminal["error"]["kind"], json!("bad_request"), "{terminal}");
    assert_eq!(unknown["error"]["kind"], json!("bad_request"), "{unknown}");
    assert_eq!(missing["error"]["kind"], json!("unknown_agent"), "{missing}");
    assert!(!marked_early, "refused methods never reach authenticate");
    assert_eq!(login["type"], json!("reply"), "{login}");
    let models: Vec<&str> = login["reply"]["result"]["catalog"]["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(models, ["m1", "m2"], "{login}");
    let after = agent(&login, "stub");
    assert_eq!(after["login"], json!(false), "{login}");
    assert_eq!(after["checking"], json!(true), "a failed self-check runs again after login: {login}");
    assert_eq!(created["type"], json!("reply"), "{created}");
    assert_eq!(locked["login"], json!(true), "a session that fails with needs_login marks the agent: {locked}");
    assert_eq!(added["type"], json!("reply"), "{added}");
    assert_eq!(fresh["fit"], json!("unusable"), "{fresh}");
    assert_eq!(fresh["login"], json!(true), "a self-check that needs a login records it with the methods: {fresh}");
    assert_eq!(fresh["caps"]["auth"][0]["id"], json!("ely-login"), "{fresh}");
}

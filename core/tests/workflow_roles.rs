//! I26: a session whose workflow has a role that cannot run is refused with that role's name.

mod common;

use std::fs;
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Item, Outcome};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn call(ws: &mut Ws, id: &mut u64, method: &str, params: Value) -> Value {
    *id += 1;
    ws.send(Message::text(json!({"id": *id, "method": method, "params": params}).to_string())).await.unwrap();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(60), ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        let Message::Text(text) = msg else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == json!(*id) {
            return frame;
        }
    }
}

/// I26 (B116): when a role of its workflow cannot run, a session is refused with the name of that role.
#[tokio::test(flavor = "multi_thread")]
async fn i26_a_refused_workflow_names_the_role_that_cannot_run() {
    let root = workdir("workflow-roles");
    let (data, work, flows) = (root.join("data"), root.join("work"), root.join("data/workflows"));
    for dir in [&work, &flows] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut settings = Settings::load(&data).unwrap();
    for (id, on, worker) in [("good", true, true), ("off", false, true), ("weak", true, false)] {
        let decl = Decl { id: id.into(), name: id.into(), detect: STUB.into(), command: vec![STUB.into()], main: Params::default(), worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().filter(|i| worker || *i != Item::ReadOnly).map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent(id, on, &[Found { id: id.into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    }
    settings.save(&data).unwrap();
    let core = Core::open(&root, &data, "tok".into(), Default::default()).unwrap();
    let listener = core.listen(&data).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    let mut ws = tokio_tungstenite::connect_async(req).await.unwrap().0;
    let mut n = 0;
    let made = call(&mut ws, &mut n, "session.create", json!({"dir": work, "agent": "good", "text": "hi"})).await;
    let id = made["reply"]["result"]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    let start = Instant::now();
    while call(&mut ws, &mut n, "sessions.list", json!({})).await["reply"]["result"]["sessions"][0]["status"] == "running" {
        assert!(start.elapsed() < Duration::from_secs(60), "the first turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let names = ["alpha", "beta", "gamma"];
    // Why a role cannot run: its agent is off, its model is not enabled, its agent did not pass the check for Workers, there is no such agent.
    let faults = ["off", "good m-9", "weak", "ghost"];
    let mut refused = 0;
    for fault in faults {
        for count in 1..=names.len() {
            for bad in 0..=count {
                // Position `count` is the main line, which a weak agent may hold and only a session from the workflow alone reads.
                let on_main = bad == count;
                if on_main && fault == "weak" {
                    continue;
                }
                let line = |name: &str, broken: bool| format!("{name}: {}\n", if broken { fault } else { "good" });
                let lines: String = names[..count].iter().enumerate().map(|(i, name)| line(name, i == bad)).collect();
                fs::write(flows.join("wf.md"), format!("---\n{}{lines}---\nprompt\n", line("main", on_main))).unwrap();
                let role = if on_main { "main" } else { names[bad] };
                let ways = [
                    ("session.create", json!({"dir": work, "workflow": "wf", "text": "t"})),
                    ("session.create", json!({"dir": work, "agent": "good", "workflow": "wf", "text": "t"})),
                    ("session.swarm", json!({"session": id, "workflow": "wf"})),
                ];
                for (method, params) in ways.into_iter().take(if on_main { 1 } else { 3 }) {
                    let got = call(&mut ws, &mut n, method, params).await;
                    let case = format!("{fault} as {role} of {count}, {method}: {got}");
                    let message = got["error"]["message"].as_str().unwrap_or_else(|| panic!("not refused: {case}"));
                    assert!(message.contains(&format!("role {role}: ")), "{case}");
                    assert!(["main", "alpha", "beta", "gamma"].iter().filter(|r| message.contains(&format!("role {r}"))).count() == 1, "{case}");
                    refused += 1;
                }
            }
        }
    }
    let list = call(&mut ws, &mut n, "sessions.list", json!({})).await["reply"]["result"]["sessions"].clone();
    assert_eq!(list.as_array().map(Vec::len), Some(1), "{list}");
    ws.close(None).await.unwrap();
    served.abort();
    drop(core);
    fs::remove_dir_all(&root).unwrap();
    // 4 faults × 6 positions × 3 ways, and 3 faults on the main line × 3 counts.
    assert_eq!(refused, 72 + 9);
}

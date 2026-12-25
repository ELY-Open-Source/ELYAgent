//! T226 end to end: the real app on a real Core of its own with the stub agent exports a session as Markdown.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::{STUB, workdir};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

/// Adds the stub as agent `id` with `args` and enables it once its own check is over.
async fn agent(address: std::net::SocketAddr, state: &Path, id: &str, args: &[&str]) {
    let mut request = format!("ws://{address}/api/m/local").into_client_request().unwrap();
    request.headers_mut().insert("Authorization", "Bearer secret".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    let command: Vec<String> = [STUB, "--load", state.to_str().unwrap(), "--touch", "--ack"].iter().chain(args).map(|a| (*a).to_owned()).collect();
    let mut calls = vec![("agents.update", json!({"op": "add", "decl": {"id": id, "name": id, "detect": STUB, "command": command}}))];
    for n in 1.. {
        let Some((method, params)) = calls.pop() else { return };
        ws.send(Message::Text(json!({"id": n, "method": method, "params": params}).to_string().into())).await.unwrap();
        let reply = loop {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(60), ws.next()).await.expect("the core answers in time").unwrap().unwrap();
            let Message::Text(text) = frame else { continue };
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == n {
                assert_eq!(frame["type"], "reply", "{method}: {frame}");
                break frame["reply"]["result"].clone();
            }
        };
        let checking = reply["agents"].as_array().is_some_and(|all| all.iter().any(|a| a["decl"]["id"] == id && a["checking"] == true));
        match method {
            "agents.list" if !checking => calls.push(("agents.update", json!({"op": "enable", "id": id, "on": true}))),
            "agents.update" if params["op"] == "enable" => {}
            _ => {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                calls.push(("agents.list", json!({})));
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_session_is_exported_whole_while_another_runs_in_view() {
    let root = workdir("acc-export");
    let (data, state) = (ely::home::data_dir(&root), root.join("state"));
    for dir in [&data, &state, &root.join("talk"), &root.join("watched")] {
        fs::create_dir_all(dir).unwrap();
    }
    let core = Core::open(&root, &data, "secret".into(), std::env::var_os("PATH").unwrap_or_default()).unwrap();
    let listener = core.listen(&data).await.unwrap();
    let address = listener.local_addr().unwrap();
    let serving = tokio::spawn(server::serve(listener, core));
    agent(address, &state, "talker", &["--slow", "60", "--steer", "injected"]).await;
    agent(address, &state, "watcher", &["--slow", "12"]).await;

    fs::copy(data.join("core.json"), data.join("e2e.json")).unwrap();
    let own = |var: &str, dir: &str| std::env::var_os(var).map_or_else(|| PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap()).join(dir), PathBuf::from);
    let (cargo, rustup, home) = (own("CARGO_HOME", ".cargo"), own("RUSTUP_HOME", ".rustup"), common::plain(&root));
    let mut nsh = Command::new(common::nsh());
    nsh.args(["test", "src/.e2e/export.test.tsx"]).current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../app"));
    for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR")) {
        nsh.env_remove(key);
    }
    nsh.env("HOME", &home).env("USERPROFILE", &home).env("CARGO_HOME", cargo).env("RUSTUP_HOME", rustup);
    let run = tokio::task::spawn_blocking(move || ely::start::output(&mut nsh)).await.unwrap().unwrap();
    let said = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success() && said.contains("1 passed"), "nsh test src/.e2e/export.test.tsx:\n{said}");
    serving.abort();

    let text = fs::read_to_string(root.join("out.md")).unwrap();
    println!("{text}");
    let mut rest = text.as_str();
    for part in [
        "# please ", "talk\n", "talker", "\n## Message · ", "please `touch made.txt`\n```\nleft open\n```\n", "\n## talker\n", "- touch made.txt · Completed\n", "stub: please",
        "\n## Message · ", "form {", "Which color?", "**Answered**", "- Color: Red", "\"color\":\"Red\"", "\n## Message · ", "\nSLOW build it\n", "\n## Message · ", "\nby the way\n", "stub: SLOW build it",
    ] {
        let at = rest.find(part).unwrap_or_else(|| panic!("{part:?} is missing or out of order in:\n{text}"));
        rest = &rest[at + part.len()..];
    }
    assert_eq!((text.matches("\n## Message · ").count(), text.contains("SLOW go")), (4, false), "{text}");
    let left: Vec<_> = fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n.ends_with(".part")).collect();
    assert!(left.is_empty(), "{left:?}");
    fs::remove_dir_all(&root).unwrap();
}

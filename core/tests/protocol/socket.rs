use std::fs;
use std::path::Path;
use std::time::Duration;

use ely::agents::Settings;
use futures_util::SinkExt;
use proptest::prelude::*;
use proptest::strategy::ValueTree;
use proptest::test_runner::TestRunner;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;

use crate::common::{STUB, workdir};
use crate::{Client, TOKEN, checked, get, git, open, post, refused, session_push, start, types, waiting};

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
    assert_eq!(client.ok("sessions.list", json!({})).await["sessions"].clone(), json!([]));
    fs::remove_dir_all(&root).unwrap();
}

/// I44 (V57): a command request with a missing or wrong token gets 401 whatever its body, before the body arrives; only an authorized one has its body read.
#[tokio::test]
async fn command_requests_check_the_token_before_the_body() {
    let root = workdir("protocol-auth-body");
    let port = start(&root).await;
    let bodies = [json!({}), json!("x"), json!(null), json!({"role": 1}), json!({"cwd": "/", "role": "r", "ticket": "t", "message": "m"})];
    for path in ["/api/ask", "/api/wait", "/api/tasks", "/api/automations", "/api/skills", "/api/quit"] {
        for body in &bodies {
            for token in [None, Some("wrong"), Some(&TOKEN[1..])] {
                assert_eq!(post(port, path, token, body).await.0, 401, "{path} {body} {token:?}");
            }
        }
    }
    for path in ["/api/ask", "/api/wait", "/api/tasks", "/api/automations", "/api/skills"] {
        for body in &bodies[..4] {
            let (status, _) = post(port, path, Some(TOKEN), body).await;
            assert!((400..500).contains(&status) && status != 401, "{path} {body} {status}");
        }
    }
    let json = prop_oneof![Just(Value::Null), any::<bool>().prop_map(Value::from), any::<i64>().prop_map(Value::from), "[ -~]{0,12}".prop_map(Value::from)];
    let cases = ("[!-~]{0,40}", prop::collection::btree_map("[a-z]{1,8}", json, 0..5), 0usize..6);
    let mut runner = TestRunner::deterministic();
    for _ in 0..64 {
        let (token, fields, path) = cases.new_tree(&mut runner).unwrap().current();
        let path = ["/api/ask", "/api/wait", "/api/tasks", "/api/automations", "/api/skills", "/api/quit"][path];
        let body = Value::Object(fields.into_iter().collect());
        let token = if token == TOKEN { format!("{token}x") } else { token };
        assert_eq!(post(port, path, Some(&token), &body).await.0, 401, "{path} {body} {token:?}");
    }
    for path in ["/api/ask", "/api/wait", "/api/tasks", "/api/automations", "/api/skills"] {
        for token in [None, Some("wrong")] {
            assert_eq!(partial(port, path, token).await.as_deref(), Some("401"), "{path} {token:?}");
        }
        assert_eq!(partial(port, path, Some(TOKEN)).await, None, "{path} answered before its body arrived");
    }
    assert_eq!(get(port, "/api/machines", Some(TOKEN)).await.0, 200);
    fs::remove_dir_all(&root).unwrap();
}

/// The status of a request whose body never arrives past its first byte, or None if none comes within a second.
async fn partial(port: u16, path: &str, token: Option<&str>) -> Option<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let auth = token.map(|t| format!("Authorization: Bearer {t}\r\n")).unwrap_or_default();
    let request = format!("POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{{");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut head = [0u8; 12];
    match tokio::time::timeout(Duration::from_secs(1), stream.read_exact(&mut head)).await {
        Ok(read) => {
            read.unwrap();
            Some(String::from_utf8_lossy(&head[9..12]).into_owned())
        }
        Err(_) => None,
    }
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
    assert_eq!(types(&client.ok("thread.read", read.clone()).await).len(), 5, "a failed read of another thread drops the watch (V55); reading main again restores it");
    let turns = client.ok("thread.turns", read.clone()).await;
    assert_eq!((&turns["turns"][0]["seq"], &turns["turns"][0]["text"], &turns["turns"][1], &turns["more"]), (&json!(1), &json!("hello there"), &json!(null), &json!(false)));
    assert_eq!(client.ok("thread.turns", json!({"session": id, "thread": "main", "after": 1})).await["turns"], json!([]));
    assert_eq!(client.fails("thread.turns", Some(json!({"session": id, "thread": "reviewer"}))).await, "thread_not_found");
    fs::write(project.join("made.txt"), "made\n").unwrap();
    let tree = client.ok("files.tree", json!({"session": id})).await;
    assert_eq!(tree, json!([{"path": "made.txt", "dir": false, "changed": true}, {"path": "kept.txt", "dir": false, "changed": false}]));
    let found = (client.ok("files.find", json!({"session": id, "query": "txt"})).await, client.ok("files.find", json!({"session": id, "query": ""})).await);
    assert_eq!(found, (json!({"entries": tree, "truncated": false}), json!({"entries": [tree[0]], "truncated": false})));
    assert_eq!((client.fails("files.find", Some(json!({"session": id}))).await, client.fails("files.tree", Some(json!({"session": id, "path": "../data"}))).await), ("bad_request".to_owned(), "outside_dir".to_owned()));
    assert_eq!(client.ok("files.read", json!({"session": id, "path": "kept.txt"})).await, json!({"text": "kept\n"}));
    assert_eq!(client.fails("files.read", Some(json!({"session": id, "path": "../data/agents.json"}))).await, "outside_dir");
    assert_eq!(client.fails("files.read", Some(json!({"session": id, "path": "gone.txt"}))).await, "file_not_found");
    let diff = client.ok("files.diff", json!({"session": id})).await;
    assert!(diff["text"].as_str().is_some_and(|d| d.contains("+++ b/made.txt") && !d.contains("kept.txt")), "{diff}");
    // 2.5 MiB of quotes fits raw PAGE_BYTES but JSON-escapes to > 5 MiB, exercising server.rs's unified reply size guard without closing the socket.
    fs::write(project.join("quotes.txt"), format!("{}\n", "\"".repeat(200)).repeat(13_000)).unwrap();
    assert_eq!(client.fails("files.diff", Some(json!({"session": id}))).await, "too_large");
    fs::remove_file(project.join("quotes.txt")).unwrap();
    let listed = client.ok("sessions.list", json!({})).await["sessions"].clone();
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
    assert_eq!(client.ok("sessions.list", json!({})).await["sessions"].clone(), json!([]));

    client.ok("agents.update", json!({"op": "enable", "id": "stub", "on": false})).await;
    client.ok("agents.update", json!({"op": "remove", "id": "stub"})).await;
    assert_eq!(client.fails("agents.update", Some(json!({"op": "enable", "id": "stub", "on": true}))).await, "unknown_agent");
    assert!(Settings::load(&root.join("data")).unwrap().custom.is_empty());
    fs::remove_dir_all(&root).unwrap();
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
    let mut nsh = tokio::process::Command::new(crate::common::nsh());
    nsh.args(["test", "src/.e2e/desktop.test.tsx"]).current_dir(app);
    for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR")) {
        nsh.env_remove(key);
    }
    let cfg = ely::home::data_dir(&root);
    fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();
    let home_dir = root.to_str().unwrap().trim_start_matches(r"\\?\");
    nsh.env("HOME", home_dir).env("USERPROFILE", home_dir).env("CARGO_HOME", cargo).env("RUSTUP_HOME", rustup).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let run = ely::start::spawn_async(&mut nsh).unwrap().wait_with_output().await.unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh test failed:\n{out}");
    let list = client.ok("sessions.list", json!({})).await["sessions"].clone();
    assert_eq!(list.as_array().unwrap().len(), 1, "{list}");
    let prompts = fs::read_to_string(state.join(list[0]["acp"].as_str().unwrap())).unwrap();
    assert_eq!(prompts, "stub: hello\n", "the stub got one prompt");
    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn t111_automations_save_list_and_delete_push_the_list_to_every_frontend() {
    let root = workdir("protocol-automations");
    let port = start(&root).await;
    let (mut a, mut b) = (Client::connect(port).await, Client::connect(port).await);
    let dir = root.to_str().unwrap();
    let new = json!({"name": "nightly", "prompt": "run the tests", "dir": dir, "agent": "stub", "rule": {"kind": "every", "minutes": 30}, "enabled": true, "creator": {"kind": "session", "id": "forged"}});
    let saved = a.ok("automations.save", new).await;
    let id = saved["automation"]["id"].as_str().unwrap().to_owned();
    let pushed = b.push(|f| f["type"] == "automations").await;
    let listed = b.ok("automations.list", Value::Null).await;
    assert_eq!(saved["automation"]["creator"], json!({"kind": "person"}), "a frontend save is a person's");
    assert!(saved["next"].as_u64().is_some(), "{saved}");
    assert_eq!(pushed["automations"], json!([saved]));
    assert_eq!(listed, json!([saved]));
    assert_eq!(a.fails("automations.save", Some(json!({"name": "x", "prompt": "p", "dir": dir, "agent": "stub", "rule": {"kind": "every", "minutes": 4}, "enabled": true}))).await, "invalid");
    assert_eq!(a.fails("automations.delete", Some(json!({"id": "nope"}))).await, "automation_not_found");
    a.ok("automations.delete", json!({"id": id})).await;
    assert_eq!(b.push(|f| f["type"] == "automations" && f["automations"] == json!([])).await["automations"], json!([]));
    assert_eq!(b.ok("automations.list", Value::Null).await, json!([]));
    assert!(root.join("data").join("automations.json").exists(), "the list lives in the data directory");
    fs::remove_dir_all(&root).unwrap();
}

/// T19 (B447): follow-ups sent back to back on one connection are answered in the order they arrived.
#[tokio::test(flavor = "multi_thread")]
async fn followups_on_one_connection_keep_their_order() {
    let root = workdir("protocol-followup-order");
    let dir = root.join("work");
    fs::create_dir(&dir).unwrap();
    let (log, state) = (root.join("prompts.log"), root.join("state"));
    fs::create_dir(&state).unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let decl = json!({"id": "forker", "name": "Forker", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--fork", "--log", log]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "forker").await;
    client.ok("agents.update", json!({"op": "enable", "id": "forker", "on": true})).await;
    let id = client.ok("session.create", json!({"dir": dir, "agent": "forker", "text": "hi"})).await["id"].as_str().unwrap().to_owned();
    waiting(&mut client, &id, Duration::from_secs(30)).await;
    let first = client.next + 1;
    for i in 0..12 {
        client.next += 1;
        let request = json!({"id": client.next, "method": "followup.ask", "params": {"session": id, "question": format!("q{i}")}});
        client.send(request.to_string()).await;
    }
    let answers: Vec<Value> = client.answers(first..=client.next).await.iter().map(|f| f["reply"]["result"]["text"].clone()).collect();
    let asked: Vec<String> = fs::read_to_string(&log).unwrap().lines().filter_map(|l| l.strip_prefix("start stub: q")).map(|q| format!("q{q}")).collect();
    drop(client);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(answers, (0..12).map(|i| json!(format!("stub: q{i}"))).collect::<Vec<_>>());
    assert_eq!(asked, (0..12).map(|i| format!("q{i}")).collect::<Vec<_>>());
}

/// T19 (V54): session.update requests sent back to back on one connection apply and are answered in the order they arrived.
#[tokio::test(flavor = "multi_thread")]
async fn updates_on_one_connection_apply_in_order() {
    let root = workdir("protocol-update-order");
    let dir = root.join("work");
    fs::create_dir(&dir).unwrap();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let decl = json!({"id": "pinner", "name": "Pinner", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "pinner").await;
    client.ok("agents.update", json!({"op": "enable", "id": "pinner", "on": true})).await;
    let id = client.ok("session.create", json!({"dir": dir, "agent": "pinner", "text": "hi"})).await["id"].as_str().unwrap().to_owned();
    waiting(&mut client, &id, Duration::from_secs(30)).await;
    let first = client.next + 1;
    for i in 0..400 {
        client.next += 1;
        let request = json!({"id": client.next, "method": "session.update", "params": {"session": id, "pinned": i % 2 == 0}});
        client.send(request.to_string()).await;
    }
    let mut replies = Vec::new();
    for n in first..=client.next {
        replies.push(client.answer(n).await);
    }
    let listed = client.ok("sessions.list", json!({})).await;
    drop(client);
    fs::remove_dir_all(&root).unwrap();
    let pinned: Vec<bool> = replies.iter().map(|f| f["reply"]["result"]["pinned"].as_bool().unwrap_or(false)).collect();
    assert_eq!(pinned, (0..400).map(|i| i % 2 == 0).collect::<Vec<_>>(), "each reply shows its own update applied last");
    assert_eq!(listed["sessions"].as_array().unwrap().iter().find(|m| m["id"] == id.as_str()).unwrap()["pinned"].as_bool(), None, "the last update unpinned");
}

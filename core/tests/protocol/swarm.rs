use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::common::{STUB, workdir};
use crate::{Client, ELY, TOKEN, WAIT, checked, ely, post, start, thread, types, waiting};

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
    client.ok("workflows.save", json!({"workflow": pair, "default_only": true})).await;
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
    assert_eq!(client.fails("session.create", Some(json!({"dir": project, "model": "m", "workflow": "pair", "text": "x"}))).await, "bad_request");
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

    client.ok("workflows.save", json!({"previous": "trio", "workflow": workflow("trio", &[("main", "main"), ("a", "quick"), ("b", "quick")], true), "default_only": true})).await;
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

    for s in client.ok("sessions.list", json!({})).await["sessions"].clone().as_array().unwrap().clone() {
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

/// T218: the app reads the role and its model or agent out of these sentences (`refusedRole` in app/src/session/model.ts); a refusal of the main agent or its model names no role.
#[tokio::test(flavor = "multi_thread")]
async fn role_refusals_name_the_role_and_its_model_or_agent() {
    let root = workdir("protocol-role-refusals");
    let (idle, fresh) = (root.join("idle"), root.join("fresh"));
    fs::create_dir(&idle).unwrap();
    fs::create_dir(&fresh).unwrap();
    let (_port, mut client) = swarm(&root, 1).await;
    let session = client.ok("session.create", json!({"dir": idle, "agent": "main", "text": "hello"})).await["id"].clone();
    waiting(&mut client, session.as_str().unwrap(), WAIT).await;
    let off = json!({"id": "off", "name": "Off", "detect": STUB, "command": [STUB, "--load", root.join("state"), "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": off})).await;
    assert_eq!(checked(&mut client, "off").await["fit"], "worker");
    let files = root.join("data/workflows");
    fs::create_dir_all(&files).unwrap();
    for (name, agent, kind, message) in [
        ("undeclared", "ghost", "invalid", "workflow undeclared: role dev: no agent ghost"),
        ("unchecked", "pi", "not_worker", "role dev: agent pi has not passed the self-check for Worker use"),
        ("off", "off", "agent_disabled", "role dev: agent off is not enabled"),
        ("model", "quick x/m:9[1m]", "model_disabled", "role dev: model x/m:9[1m] of agent quick is not enabled"),
    ] {
        fs::write(files.join(format!("{name}.md")), format!("---\ntester: quick\ndev: {agent}\n---\n")).unwrap();
        for (method, params) in [
            ("session.create", json!({"dir": fresh, "agent": "main", "workflow": name, "text": "x"})),
            ("session.swarm", json!({"session": session, "workflow": name})),
        ] {
            assert_eq!(client.call(method, Some(params)).await["error"], json!({"kind": kind, "message": message}), "{method} {name}");
        }
    }
    for (agent, model, message) in [("main", Some("m9"), "model m9 of agent main is not enabled"), ("off", None, "agent off is not enabled")] {
        let refused = client.call("session.create", Some(json!({"dir": fresh, "agent": agent, "model": model, "workflow": "off", "text": "x"}))).await;
        assert_eq!(refused["error"]["message"], message);
    }
    client.ok("session.delete", json!({"session": session})).await;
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
    // T120 (B457): Client A's plain save of `mine` still carries its stale `default: true`; the default set after it stays.
    client.ok("workflows.save", json!({"previous": "mine", "workflow": stale})).await;
    let list = client.ok("workflows.list", Value::Null).await;
    assert_eq!(list.as_array().unwrap().iter().find(|w| w["default"] == true).unwrap()["name"], "ely");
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

/// Runs `ely ask critic` against a fake Core that answers /api/ask with `ask` and /api/wait with `wait`; gives the command's result and the paths asked.
async fn fake_core(ask: &'static [u8], wait: &'static str) -> ((bool, String, String), Vec<String>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let root = workdir("protocol-ask-cut");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let data = root.join(".config").join("ely");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("core.json"), json!({"port": port, "token": TOKEN}).to_string()).unwrap();
    let server = tokio::spawn(async move {
        let mut paths = Vec::new();
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            while !String::from_utf8_lossy(&request).contains("\"ticket\"") {
                let n = stream.read(&mut chunk).await.unwrap();
                request.extend_from_slice(&chunk[..n]);
            }
            let path = String::from_utf8_lossy(&request).split_whitespace().nth(1).unwrap().to_owned();
            let body = if path == "/api/ask" { ask } else { wait.as_bytes() };
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len()).as_bytes()).await.unwrap();
            stream.write_all(body).await.unwrap();
            stream.shutdown().await.unwrap();
            paths.push(path);
        }
        paths
    });
    let home = root.clone();
    let out = tokio::task::spawn_blocking(move || ely(&home, &home, &["ask", "critic"], "hello")).await.unwrap();
    let paths = tokio::time::timeout(Duration::from_secs(5), server).await;
    fs::remove_dir_all(&root).unwrap();
    (out, paths.expect("ely asked by ticket").unwrap())
}

/// T21 (B448): a confirmation cut off in its JSON or inside a UTF-8 character is checked by ticket instead of failing `ely ask`, and a pending answer for another ticket is no proof that Core holds this one.
#[tokio::test(flavor = "multi_thread")]
async fn ely_ask_checks_its_ticket_when_the_confirmation_is_cut_off() {
    for cut in [&b"{\"acc"[..], &b"{\"accepted\xc3"[..]] {
        let (out, paths) = fake_core(cut, "{\"reply\":\"hi\"}").await;
        assert!(out.0 && out.1 == "hi\n", "{out:?}");
        assert_eq!(paths, ["/api/ask", "/api/wait"]);
    }
    let (out, _) = fake_core(b"{\"acc", "{\"pending\":\"0123456789abcdef0123456789abcdef\"}").await;
    assert!(!out.0 && !out.1.contains("PENDING") && out.2.contains("instead of"), "{out:?}");
}

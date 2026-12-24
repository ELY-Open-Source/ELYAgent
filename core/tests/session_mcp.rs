mod common;

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::Role;
use ely::session::{New, Sessions, Swarm};
use ely::store::Status;
use serde_json::{Value, json};

fn settings(agents: &[(&str, Vec<String>)]) -> Settings {
    let mut settings = Settings::default();
    for (id, args) in agents {
        let command = std::iter::once(STUB.to_owned()).chain(args.iter().cloned()).collect();
        let decl = Decl { id: (*id).to_owned(), name: (*id).to_owned(), detect: STUB.to_owned(), command, main: Params::default(), worker: Params::default() };
        let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    }
    settings
}

fn new(dir: &Path, agent: &str, swarm: Option<Swarm>) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: agent.to_owned(), model: None, level: None, text: "hi".to_owned(), swarm, goal: false, permission: Default::default(), automation: None, remote: false }
}

async fn waiting(sessions: &Sessions, id: &str) {
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == id).unwrap().status != Status::Waiting {
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never finished its turn");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The `(method, server names)` lines the stub logged, once there are `count` of them.
async fn logged(path: &Path, count: usize) -> Vec<Value> {
    let start = Instant::now();
    loop {
        let text = match fs::read_to_string(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            read => read.unwrap(),
        };
        let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        if lines.len() >= count {
            return lines;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "{} holds {lines:?}, want {count} lines", path.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn t109_t113_main_sessions_get_ely_mcp_and_the_enabled_servers_the_agent_takes_and_workers_and_forks_get_none() {
    let root = workdir("session-mcp");
    let (a, b, state) = (root.join("a"), root.join("b"), root.join("state"));
    for d in [&a, &b, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let config = json!({"mcpServers": {
        "files": {"command": "tool", "args": ["-v"], "env": {"K": "x${CARGO_PKG_NAME}"}},
        "web": {"type": "http", "url": "https://example.com/mcp", "headers": {"A": "b"}},
        "events": {"type": "sse", "url": "https://example.com/sse"},
        "off": {"command": "x", "disabled": true},
        "need": {"command": "y", "env": {"Z": "${ELY_T109_NEVER_SET}"}}
    }});
    fs::write(root.join("mcp.json"), config.to_string()).unwrap();
    let (main_log, plain_log, worker_log) = (root.join("main.log"), root.join("plain.log"), root.join("worker.log"));
    let path = |p: &Path| p.display().to_string();
    let agents = [
        ("caps", vec!["--mcp-caps".into(), "--delay".into(), "2".into(), "--fork".into(), "--load".into(), path(&state), "--mcp-log".into(), path(&main_log)]),
        ("plain", vec!["--mcp-log".into(), path(&plain_log)]),
        ("worker", vec!["--mcp-log".into(), path(&worker_log)]),
    ];
    let sessions = Sessions::open(&root.join("sessions"), settings(&agents)).unwrap();
    let swarm = Swarm { workflow: "wf".into(), workers: vec![Role { name: "helper".into(), agent: "worker".into(), model: None, level: None }], prompt: "P\n".into() };
    let main = sessions.create(new(&a, "caps", Some(swarm))).unwrap();
    sessions.ask(None, &a, "helper", "0123456789abcdef0123456789abcdef", "work".into()).unwrap();
    waiting(&sessions, &main.id).await;
    sessions.followup(&main.id, "why?".into(), Vec::new()).await.unwrap();
    let plain = sessions.create(new(&b, "plain", None)).unwrap();
    waiting(&sessions, &plain.id).await;
    let workers = logged(&worker_log, 1).await;
    let plains = logged(&plain_log, 1).await;
    idle(&sessions).await;
    drop(sessions);
    let sessions = Sessions::open(&root.join("sessions"), settings(&agents)).unwrap();
    sessions.send(&main.id, "again".into(), Vec::new(), false).unwrap();
    waiting(&sessions, &main.id).await;
    let mains = logged(&main_log, 4).await;
    for id in [&main.id, &plain.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();

    let stdio = json!({"name": "files", "command": "tool", "args": ["-v"], "env": [{"name": "K", "value": "xely"}]});
    let http = json!({"type": "http", "name": "web", "url": "https://example.com/mcp", "headers": [{"name": "A", "value": "b"}]});
    let sse = json!({"type": "sse", "name": "events", "url": "https://example.com/sse", "headers": []});
    let own = |id: &str| json!({"name": "ely", "command": std::env::current_exe().unwrap(), "args": ["mcp"], "env": [{"name": "ELY_SESSION", "value": id}]});
    let every = json!([own(&main.id), sse, stdio, http]);
    let fork = json!({"method": "fork", "servers": []});
    assert_eq!(mains, [json!({"method": "new", "servers": every}), fork.clone(), fork, json!({"method": "load", "servers": every})], "the title and the follow-up fork without servers");
    assert_eq!(plains, [json!({"method": "new", "servers": [own(&plain.id), stdio]})], "an agent without mcpCapabilities gets stdio servers only, Ely's own first");
    assert_eq!(workers, [json!({"method": "new", "servers": []})], "a Worker gets no MCP servers");
}

#[tokio::test]
async fn t109_a_broken_mcp_json_stops_the_session_from_starting_and_says_why() {
    let root = workdir("session-mcp-broken");
    let a = root.join("a");
    fs::create_dir_all(&a).unwrap();
    fs::write(root.join("mcp.json"), r#"{"mcpServers": {"x": {"url": "https://example.com"}}}"#).unwrap();
    let log = root.join("plain.log");
    let sessions = Sessions::open(&root.join("sessions"), settings(&[("plain", vec!["--mcp-log".into(), log.display().to_string()])])).unwrap();
    let main = sessions.create(new(&a, "plain", None)).unwrap();
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == main.id).unwrap().status == Status::Running {
        assert!(start.elapsed() < Duration::from_secs(30), "the session kept running");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let status = sessions.list().into_iter().find(|m| m.id == main.id).unwrap().status;
    let thread = fs::read_to_string(sessions.thread_path(&main.id, "main").unwrap()).unwrap();
    sessions.delete(&main.id).await.unwrap();
    let opened = log.exists();
    fs::remove_dir_all(&root).unwrap();

    assert_eq!(status, Status::Stuck);
    assert!(thread.contains("mcp.json") && thread.contains("x"), "{thread}");
    assert!(!opened, "the agent opened a session without the configured servers");
}

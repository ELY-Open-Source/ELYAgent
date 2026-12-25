//! T229 end to end: the real app on a real Core of its own with the stub agent, for what only fake Cores had answered: an agent's questions, and a queued message put into the running turn.

mod common;

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const LIMIT: Duration = Duration::from_secs(60);

/// A Core in a process of its own, with `root` as its home; killed when dropped, so a failed test leaves none.
struct ChildCore {
    child: Child,
    port: u16,
    token: String,
}

impl Drop for ChildCore {
    fn drop(&mut self) {
        if let Err(e) = self.child.kill().and_then(|()| self.child.wait()) {
            eprintln!("acceptance_t229: stop the child core: {e}");
        }
    }
}

fn start(root: &Path) -> ChildCore {
    let data = ely::home::data_dir(root);
    fs::create_dir_all(&data).unwrap();
    let git = which::which("git").expect("find git on PATH");
    let path: OsString = git.parent().expect("git's folder").into();
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", "serve_t229_helper", "--ignored", "--nocapture"]).env("ELY_T229_ROOT", root).env("HOME", root).env("USERPROFILE", root).env("PATH", path);
    let child = ely::start::spawn(cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit())).expect("start the child core");
    let mut core = ChildCore { child, port: 0, token: String::new() };
    let begun = Instant::now();
    loop {
        if let Ok(raw) = fs::read_to_string(data.join("core.json"))
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
            && let (Some(port), Some(token)) = (v["port"].as_u64(), v["token"].as_str())
        {
            (core.port, core.token) = (u16::try_from(port).unwrap(), token.to_owned());
            return core;
        }
        if let Some(status) = core.child.try_wait().unwrap() {
            panic!("the child core ended early with {status}");
        }
        assert!(begun.elapsed() < LIMIT, "the child core wrote no core.json");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
#[ignore = "the child core of acceptance_t229"]
fn serve_t229_helper() {
    let Some(root) = std::env::var_os("ELY_T229_ROOT").map(PathBuf::from) else { return };
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random test token");
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let data = ely::home::data_dir(&root);
    tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap().block_on(async move {
        let core = Core::open(&root, &data, token, std::env::var_os("PATH").unwrap_or_default()).unwrap();
        core.resume_checks().await;
        let listener = core.listen(&data).await.unwrap();
        if let Err(e) = server::serve(listener, core).await {
            eprintln!("acceptance_t229: the child core stopped serving: {e}");
        }
    });
}

/// Asks the child core one thing over a connection of its own.
async fn ask(core: &ChildCore, method: &str, params: Value) -> Value {
    let mut request = format!("ws://127.0.0.1:{}/api/m/local", core.port).into_client_request().unwrap();
    request.headers_mut().insert("Authorization", format!("Bearer {}", core.token).parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    ws.send(Message::Text(json!({"id": 1, "method": method, "params": params}).to_string().into())).await.unwrap();
    loop {
        let frame = tokio::time::timeout(LIMIT, ws.next()).await.expect("the core answers in time").expect("the core stays connected").unwrap();
        let Message::Text(text) = frame else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == 1 {
            assert_eq!(frame["type"], "reply", "{method} failed: {frame}");
            return frame["reply"]["result"].clone();
        }
    }
}

/// Adds the stub as agent `name` with `args` and enables it once its own check is over.
async fn agent(core: &ChildCore, root: &Path, name: &str, args: &[&str]) {
    let state = root.join("state");
    fs::create_dir_all(&state).unwrap();
    let command: Vec<String> = [STUB, "--load", state.to_str().unwrap(), "--touch", "--modes", "default,plan"].iter().chain(args).map(|a| (*a).to_owned()).collect();
    let id = name.to_lowercase();
    ask(core, "agents.update", json!({"op": "add", "decl": {"id": id, "name": name, "detect": STUB, "command": command}})).await;
    let begun = Instant::now();
    loop {
        let list = ask(core, "agents.list", json!({})).await;
        let checking = list["agents"].as_array().unwrap().iter().any(|a| a["decl"]["id"] == *id && a["checking"] == true);
        if !checking {
            break;
        }
        assert!(begun.elapsed() < LIMIT, "agent {id} is still checked");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    ask(core, "agents.update", json!({"op": "enable", "id": id, "on": true})).await;
}

/// Runs the tests of `file` whose name holds `only` in the app, its home `root`.
async fn app(root: &Path, file: &str, only: &str) {
    let data = ely::home::data_dir(root);
    fs::copy(data.join("core.json"), data.join("e2e.json")).unwrap();
    let own = |var: &str, dir: &str| std::env::var_os(var).map_or_else(|| PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap()).join(dir), PathBuf::from);
    let (cargo, rustup) = (own("CARGO_HOME", ".cargo"), own("RUSTUP_HOME", ".rustup"));
    let mut nsh = Command::new(common::nsh());
    nsh.args(["test", file, "--filter", only]).current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../app"));
    for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR")) {
        nsh.env_remove(key);
    }
    let home = common::plain(root);
    nsh.env("HOME", &home).env("USERPROFILE", &home).env("CARGO_HOME", cargo).env("RUSTUP_HOME", rustup);
    let run = tokio::task::spawn_blocking(move || ely::start::output(&mut nsh)).await.unwrap().unwrap();
    let said = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success() && said.contains("1 passed"), "nsh test {file} --filter {only}:\n{said}");
}

/// A git repository with one commit, so that turns can be rewound.
fn repository(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    for args in [&["init"][..], &["-c", "user.name=Ely Test", "-c", "user.email=ely@test.local", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "init"]] {
        let out = ely::start::output(Command::new("git").args(args).current_dir(dir)).unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }
}

/// The main thread of the one session.
async fn thread(core: &ChildCore) -> Vec<Value> {
    let list = ask(core, "sessions.list", json!({})).await;
    let sessions = list["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1, "{sessions:?}");
    assert_eq!((&sessions[0]["status"], sessions[0].get("permits")), (&json!("waiting"), None), "nothing runs or waits any more: {}", sessions[0]);
    ask(core, "thread.read", json!({"session": sessions[0]["id"], "thread": "main"})).await.as_array().unwrap().clone()
}

fn texts<'a>(events: &'a [Value], kind: &str) -> Vec<&'a str> {
    events.iter().filter(|e| e["type"] == kind).map(|e| e["text"].as_str().unwrap()).collect()
}

/// The user answers, skips and stops an agent's forms in the app, in each of three permission modes; the agent gets exactly that, and the thread keeps the questions with what was answered.
#[tokio::test(flavor = "multi_thread")]
async fn an_agents_questions_are_answered_skipped_and_stopped_in_the_app_in_every_mode() {
    let root = workdir("acc-t229-asks");
    repository(&root.join("project"));
    let core = start(&root);
    agent(&core, &root, "Asker", &[]).await;
    app(&root, "src/.e2e/t229_asks.test.tsx", "questions").await;
    let events = thread(&core).await;
    drop(core);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(texts(&events, "text"), [
        r#"stub: form {"action":"accept","content":{"color":"Red","name":"Ada","sizes":["S","L"]}}"#,
        r#"stub: form {"action":"accept","content":{"color_custom":"Teal","name":"Bo"}}"#,
        r#"stub: form {"action":"decline"}"#,
        r#"stub: form {"action":"cancel"}"#,
    ]);
    let ended: Vec<Value> = events.iter().filter(|e| e["type"] == "permission" && !e["outcome"].is_null()).map(|e| json!([e["outcome"], e["answers"]])).collect();
    assert_eq!(ended, [
        json!([{"chosen": "accept"}, [{"id": "color", "picked": ["Red"]}, {"id": "name", "text": "Ada"}, {"id": "sizes", "picked": ["S", "L"]}]]),
        json!([{"chosen": "accept"}, [{"id": "color", "text": "Teal"}, {"id": "name", "text": "Bo"}]]),
        json!([{"chosen": "decline"}, null]),
        json!(["cancelled", null]),
    ]);
}

/// A queued message put into the running turn joins it, with no turn and no rewind of its own; one the agent does not take stays queued and goes out after the turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_queued_message_joins_the_running_turn_from_the_app_or_waits_for_its_end() {
    for (name, args, only, talk) in [
        ("Taker", &["--ack", "--slow", "60", "--steer", "injected"][..], "takes", vec!["1: SLOW build it", "1: by the way"]),
        ("Refuser", &["--ack", "--slow", "12", "--steer", "promptRequired"][..], "refuses", vec!["1: SLOW build it", "2: by the way"]),
    ] {
        let root = workdir(&format!("acc-t229-{only}"));
        repository(&root.join("project"));
        let core = start(&root);
        agent(&core, &root, name, args).await;
        app(&root, "src/.e2e/t229_asks.test.tsx", only).await;
        let events = thread(&core).await;
        drop(core);
        fs::remove_dir_all(&root).unwrap();
        let said: Vec<String> = events.iter().filter(|e| e["type"] == "user").map(|e| format!("{}: {}", e["turn"], e["text"].as_str().unwrap())).collect();
        assert_eq!(said, talk, "{only}");
        let joined: Vec<bool> = events.iter().filter(|e| e["type"] == "user").map(|e| e["joined"] == true).collect();
        assert_eq!(joined, [false, only == "takes"], "{only}");
    }
}

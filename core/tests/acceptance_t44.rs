mod common;

use std::ffi::OsString;
use std::fs;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const ELY: &str = env!("CARGO_BIN_EXE_ely");
const FRAME_TIMEOUT: Duration = Duration::from_secs(30);

struct TempRoot(PathBuf);

impl TempRoot {
    fn new(name: &str) -> Self {
        Self(workdir(name))
    }
}

impl Deref for TempRoot {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        if !self.0.exists() {
            return;
        }
        let mut last = None;
        for _ in 0..10 {
            match fs::remove_dir_all(&self.0) {
                Ok(()) => return,
                Err(e) => {
                    last = Some(e);
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        if let Some(e) = last {
            if std::thread::panicking() {
                eprintln!("acceptance_t44: failed to remove {}: {e}", self.0.display());
            } else {
                panic!("acceptance_t44: failed to remove {}: {e}", self.0.display());
            }
        }
    }
}

fn git_local_env_vars() -> Vec<String> {
    let out = Command::new("git").args(["rev-parse", "--local-env-vars"]).output().expect("git rev-parse --local-env-vars");
    assert!(out.status.success(), "git rev-parse failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().lines().map(str::to_owned).collect()
}

fn git(dir: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    for var in git_local_env_vars() {
        cmd.env_remove(var);
    }
    let out = cmd
        .args([
            "-c",
            "user.name=Ely Test",
            "-c",
            "user.email=ely@test.local",
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.hooksPath=no-hooks",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("run git");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[cfg(unix)]
fn write_exec(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn git_only_path(bin: &Path) -> OsString {
    let git_exe = which::which("git").expect("find git on PATH");
    #[cfg(windows)]
    {
        let _ = bin;
        git_exe.parent().expect("git parent dir").as_os_str().to_os_string()
    }
    #[cfg(unix)]
    {
        fs::create_dir_all(bin).unwrap();
        write_exec(&bin.join("git"), &format!("#!/bin/sh\nexec \"{}\" \"$@\"\n", git_exe.display()));
        bin.as_os_str().to_os_string()
    }
}

struct ChildCore {
    child: Child,
    port: u16,
    token: String,
    exited: bool,
}

impl ChildCore {
    fn spawn(root: &Path, path: OsString) -> Self {
        let data = ely::home::data_dir(root);
        fs::create_dir_all(&data).unwrap();
        let core_json = data.join("core.json");
        if core_json.exists() {
            fs::remove_file(&core_json).unwrap();
        }
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        for var in git_local_env_vars() {
            cmd.env_remove(var);
        }
        let child = cmd
            .args(["--exact", "serve_t44_helper", "--ignored", "--nocapture"])
            .env("ELY_T44_ROOT", root)
            .env("HOME", root)
            .env("USERPROFILE", root)
            .env("PATH", path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn child core");
        let mut guard = Self { child, port: 0, token: String::new(), exited: false };
        let start = Instant::now();
        loop {
            if let Ok(raw) = fs::read_to_string(&core_json)
                && let Ok(v) = serde_json::from_str::<Value>(&raw)
                && let Some(p) = v["port"].as_u64()
                && let Some(t) = v["token"].as_str()
                && t.len() == 64
            {
                guard.port = p as u16;
                guard.token = t.to_owned();
                return guard;
            }
            if let Some(status) = guard.child.try_wait().unwrap() {
                guard.exited = true;
                panic!("child core exited early with {status}");
            }
            assert!(start.elapsed() < Duration::from_secs(20), "child core did not write core.json");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn stop(&mut self) -> Result<(), String> {
        if self.exited {
            return Ok(());
        }
        match self.child.try_wait() {
            Ok(Some(_)) => {
                self.exited = true;
                return Ok(());
            }
            Ok(None) => {}
            Err(e) => return Err(format!("try_wait child core: {e}")),
        }
        if let Err(e) = self.child.kill() {
            match self.child.try_wait() {
                Ok(Some(_)) => {
                    self.exited = true;
                    return Ok(());
                }
                _ => return Err(format!("kill child core: {e}")),
            }
        }
        self.child.wait().map_err(|e| format!("wait child core: {e}"))?;
        self.exited = true;
        Ok(())
    }

    fn kill_now(mut self) {
        self.stop().unwrap();
    }
}

impl Drop for ChildCore {
    fn drop(&mut self) {
        if let Err(e) = self.stop() {
            if std::thread::panicking() {
                eprintln!("acceptance_t44: {e}");
            } else {
                panic!("acceptance_t44: {e}");
            }
        }
    }
}

#[test]
#[ignore = "internal child-process helper invoked by acceptance_t44"]
fn serve_t44_helper() {
    let Some(root) = std::env::var_os("ELY_T44_ROOT").map(PathBuf::from) else { return };
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random test token");
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let data = ely::home::data_dir(&root);
    fs::create_dir_all(&data).unwrap();
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .try_init();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let core = Core::open(&root, &data, token, path).unwrap();
        core.resume_checks().await;
        let listener = core.listen(&data).await.unwrap();
        let _ = server::serve(listener, core).await;
    });
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next: u64,
}

impl Client {
    async fn connect(port: u16, token: &str) -> Self {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("Authorization", format!("Bearer {token}").parse().unwrap());
        let (ws, _) = tokio::time::timeout(FRAME_TIMEOUT, tokio_tungstenite::connect_async(req))
            .await
            .expect("ws connect timed out")
            .unwrap();
        let mut c = Self { ws, next: 0 };
        assert_eq!(c.frame().await["type"], "hello");
        c
    }

    async fn frame(&mut self) -> Value {
        loop {
            let next = tokio::time::timeout(FRAME_TIMEOUT, self.ws.next()).await.expect("ws read timed out");
            match next.expect("socket closed").expect("ws read") {
                Message::Text(t) => return serde_json::from_str(&t).unwrap(),
                Message::Ping(p) => {
                    tokio::time::timeout(FRAME_TIMEOUT, self.ws.send(Message::Pong(p)))
                        .await
                        .expect("ws pong timed out")
                        .unwrap();
                }
                other => panic!("unexpected ws frame: {other:?}"),
            }
        }
    }

    async fn call(&mut self, method: &str, params: Option<Value>) -> Value {
        self.next += 1;
        let id = self.next;
        let mut body = json!({"id": id, "method": method});
        if let Some(p) = params {
            body["params"] = p;
        }
        tokio::time::timeout(FRAME_TIMEOUT, self.ws.send(Message::Text(body.to_string().into())))
            .await
            .expect("ws send timed out")
            .unwrap();
        loop {
            let f = self.frame().await;
            if f["id"] == id {
                return f;
            }
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        let f = self.call(method, (!params.is_null()).then_some(params)).await;
        assert_eq!(f["type"], "reply", "{method} failed: {f}");
        f["reply"]["result"].clone()
    }

    async fn fails(&mut self, method: &str, params: Value) -> String {
        let f = self.call(method, (!params.is_null()).then_some(params)).await;
        assert_eq!(f["type"], "fail", "{method} succeeded: {f}");
        f["error"]["kind"].as_str().unwrap().to_owned()
    }
}

async fn wait_checked(client: &mut Client, id: &str) -> Value {
    let start = Instant::now();
    loop {
        let list = client.ok("agents.list", json!({})).await;
        let agent = list["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == id).unwrap().clone();
        if agent["checking"] == false {
            return agent;
        }
        assert!(start.elapsed() < Duration::from_secs(60), "agent {id} self-check timed out");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn reaches(client: &mut Client, id: &str, status: &str, limit: Duration) -> Value {
    let start = Instant::now();
    loop {
        let list = client.ok("sessions.list", Value::Null).await;
        if let Some(meta) = list.as_array().unwrap().iter().find(|m| m["id"] == id && m["status"] == status) {
            return meta.clone();
        }
        assert!(start.elapsed() < limit, "session {id} never reached {status}: {list}");
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn run_nsh_e2e(root: &Path, test_file: &str) {
    let cfg = ely::home::data_dir(root);
    fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(home.join(".cargo"), PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(home.join(".rustup"), PathBuf::from);
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new("nsh");
    nsh.args(["test", test_file]).current_dir(app);
    for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR")) {
        nsh.env_remove(key);
    }
    let home_dir = root.to_str().unwrap().trim_start_matches(r"\\?\");
    let run = nsh
        .env("HOME", home_dir)
        .env("USERPROFILE", home_dir)
        .env("CARGO_HOME", cargo)
        .env("RUSTUP_HOME", rustup)
        .output()
        .await
        .unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh test {test_file} failed:\n{out}");
}

/// Acceptance 12 & 13: UI workflow creation with custom `tester` role set as default, Swarm session sidebar/reply check, and main-thread user message count across both Swarm-only and Goal+Swarm sessions.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_12_and_13_custom_tester_workflow_and_main_user_counts() {
    let root = TempRoot::new("acc12-13");
    let (swarm_dir, goal_dir, state, git_bin) = (root.join("project-swarm"), root.join("project-goal"), root.join("state"), root.join("git-bin"));
    for d in [&swarm_dir, &goal_dir, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let git_path = git_only_path(&git_bin);
    git(&goal_dir, &["init"]);
    fs::write(goal_dir.join("PRD.md"), "# PRD\n\n1. One\n2. Two\n3. Three\n4. Four\n5. Five\n").unwrap();
    git(&goal_dir, &["add", "PRD.md"]);
    git(&goal_dir, &["commit", "-m", "init"]);

    let core = ChildCore::spawn(&root, git_path);
    let mut client = Client::connect(core.port, &core.token).await;
    for (id, name, args) in [
        (
            "main-stub",
            "Main Stub",
            vec![STUB.to_owned(), "--load".into(), state.display().to_string(), "--touch".into(), "--tasks".into(), ELY.to_owned(), "--ask".into(), ELY.to_owned(), "--commit".into(), "--home".into(), root.display().to_string()],
        ),
        (
            "tester-stub",
            "Tester Stub",
            vec![STUB.to_owned(), "--load".into(), state.display().to_string(), "--touch".into()],
        ),
    ] {
        let decl = json!({"id": id, "name": name, "detect": STUB, "command": args});
        client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
        assert_eq!(wait_checked(&mut client, id).await["fit"], "worker");
        client.ok("agents.update", json!({"op": "enable", "id": id, "on": true})).await;
    }

    // Drive real App.tsx UI for Acceptance 12 + Swarm-only part of Acceptance 13.
    run_nsh_e2e(&root, "src/.e2e/t44_workflow.test.tsx").await;

    // Verify Acceptance 12 & 13 on the UI-created Swarm session (2 manual sends + 0 Continue = 2 user messages, 1 main text per turn, no standalone Worker reply events).
    let list = client.ok("sessions.list", Value::Null).await;
    let s1 = &list.as_array().unwrap()[0];
    let sid1 = s1["id"].as_str().unwrap();
    assert_eq!(s1["workflow"], "qa-tester");
    let main1 = client.ok("thread.read", json!({"session": sid1, "thread": "main"})).await;
    let main1_arr = main1.as_array().unwrap();
    let types1: Vec<&str> = main1_arr.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(types1, ["user", "status", "consult", "text", "usage", "status", "user", "status", "consult", "text", "usage", "status"]);
    let users1: Vec<&str> = main1_arr.iter().filter(|e| e["type"] == "user").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(users1, ["`ask tester: verify login flow`", "`ask tester: verify checkout flow`"]);
    let texts1: Vec<&str> = main1_arr.iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(texts1.len(), 2, "expected exactly 1 main text per turn: {texts1:?}");
    assert!(texts1[0].ends_with("[ask tester -> stub: verify login flow]"), "{texts1:?}");
    assert!(texts1[1].ends_with("[ask tester -> stub: verify checkout flow]"), "{texts1:?}");
    assert!(texts1.iter().all(|t| *t != "stub: verify login flow" && *t != "stub: verify checkout flow"));
    let tester1 = client.ok("thread.read", json!({"session": sid1, "thread": "tester"})).await;
    let tester1_texts: Vec<&str> = tester1.as_array().unwrap().iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(tester1_texts, ["stub: verify login flow", "stub: verify checkout flow"]);

    // Verify Acceptance 13 on a full Goal + Swarm session (2 manual sends + 5 auto Continues = 7 user messages, 1 main text per turn, no standalone Worker replies).
    let full_flow = json!({
        "name": "goal-swarm",
        "roles": [
            {"name": "main", "agent": "main-stub"},
            {"name": "advisor", "agent": "tester-stub"},
            {"name": "writer", "agent": "tester-stub"},
            {"name": "reviewer", "agent": "tester-stub"}
        ],
        "prompt": "Use ely ask advisor, writer, and reviewer.",
        "default": false,
        "builtin": false
    });
    client.ok("workflows.save", json!({"workflow": full_flow})).await;
    let s2 = client
        .ok("session.create", json!({"dir": goal_dir, "workflow": "goal-swarm", "goal": true, "text": "Finish all 5 tasks"}))
        .await;
    let sid2 = s2["id"].as_str().unwrap();
    reaches(&mut client, sid2, "done", Duration::from_secs(60)).await;
    // Send a 2nd manual message after completion (still consulting a Worker).
    client.ok("session.send", json!({"session": sid2, "text": "`ask reviewer: final sanity check`"})).await;
    reaches(&mut client, sid2, "done", Duration::from_secs(30)).await;
    let main2 = client.ok("thread.read", json!({"session": sid2, "thread": "main"})).await;
    let main2_arr = main2.as_array().unwrap();
    let users2: Vec<&str> = main2_arr.iter().filter(|e| e["type"] == "user").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(
        users2,
        ["Finish all 5 tasks", "Continue", "Continue", "Continue", "Continue", "Continue", "`ask reviewer: final sanity check`"],
        "main user count must equal manual sends (2) + auto Continues (5): {users2:?}"
    );
    // Verify per-turn main structure: exactly 7 turns, 1 main text per turn, zero extra standalone Worker text/user events, zero consult failures.
    let texts2: Vec<&str> = main2_arr.iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(texts2.len(), 7, "expected exactly 1 main text per turn (7 turns): {texts2:?}");
    assert!(!texts2.iter().any(|t| t.contains("failed:")), "unexpected Worker consult failure in main: {texts2:?}");
    assert!(texts2[6].ends_with("[ask reviewer -> stub: final sanity check]"), "last consult did not succeed: {}", texts2[6]);
    let mut turn_texts = 0usize;
    let mut seen_turns = 0usize;
    for ev in main2_arr {
        match ev["type"].as_str().unwrap() {
            "user" => {
                if seen_turns > 0 {
                    assert_eq!(turn_texts, 1, "turn {seen_turns} had {turn_texts} text events in main: {main2_arr:?}");
                }
                seen_turns += 1;
                turn_texts = 0;
            }
            "text" => turn_texts += 1,
            "status" | "consult" | "usage" => {}
            other => panic!("unexpected event type in main thread: {other}: {ev}"),
        }
    }
    assert_eq!((seen_turns, turn_texts), (7, 1));
    // Verify each Worker thread recorded its own replies, including the final 7th-turn reviewer consult.
    let adv = client.ok("thread.read", json!({"session": sid2, "thread": "advisor"})).await;
    let adv_texts: Vec<&str> = adv.as_array().unwrap().iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(adv_texts, ["stub: Review plan for 5 tasks"]);
    let wri = client.ok("thread.read", json!({"session": sid2, "thread": "writer"})).await;
    let wri_texts: Vec<&str> = wri.as_array().unwrap().iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(wri_texts, ["stub: Copy for One"]);
    let rev = client.ok("thread.read", json!({"session": sid2, "thread": "reviewer"})).await;
    let rev_texts: Vec<&str> = rev.as_array().unwrap().iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(rev_texts, ["stub: Review One", "stub: Review Two", "stub: Review Three", "stub: Review Four", "stub: Review Five", "stub: final sanity check"]);
    assert!(texts2.iter().all(|t| !rev_texts.contains(t) && !wri_texts.contains(t) && !adv_texts.contains(t)));

    drop(client);
    core.kill_now();
}

/// Acceptance 15 & 16: live follow-up during running main turn via real UI without interrupting or adding main events, and Files overlay changed-first sorting + outside-dir path rejection.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_15_and_16_live_followup_and_files_overlay_security() {
    let root = TempRoot::new("acc15-16");
    let (project, state, git_bin) = (root.join("project"), root.join("state"), root.join("git-bin"));
    for d in [&project, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let git_path = git_only_path(&git_bin);
    git(&project, &["init"]);
    fs::write(project.join("a-clean.txt"), "clean a\n").unwrap();
    fs::write(project.join("m-clean.txt"), "clean m\n").unwrap();
    git(&project, &["add", "a-clean.txt", "m-clean.txt"]);
    git(&project, &["commit", "-m", "clean base"]);
    fs::write(project.join("z-changed.txt"), "modified line\n").unwrap();
    fs::write(root.join("outside-secret.txt"), "TOP SECRET\n").unwrap();

    let core = ChildCore::spawn(&root, git_path);
    let mut client = Client::connect(core.port, &core.token).await;
    let decl = json!({"id": "fork-slow", "name": "Fork Slow", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--fork", "--delay", "5", "--ack"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    assert_eq!(wait_checked(&mut client, "fork-slow").await["fit"], "worker");
    client.ok("agents.update", json!({"op": "enable", "id": "fork-slow", "on": true})).await;

    // Drive real App.tsx UI for Acceptance 15 (live follow-up) and Acceptance 16 (Files overlay changed-first).
    run_nsh_e2e(&root, "src/.e2e/t44_panel.test.tsx").await;

    // Verify Acceptance 16 security over real Core WS: outside-dir paths (relative traversal & absolute) are rejected with `outside_dir`.
    let list = client.ok("sessions.list", Value::Null).await;
    let sid = list.as_array().unwrap()[0]["id"].as_str().unwrap();
    assert_eq!(client.fails("files.read", json!({"session": sid, "path": "../outside-secret.txt"})).await, "outside_dir");
    assert_eq!(
        client.fails("files.read", json!({"session": sid, "path": root.join("outside-secret.txt").to_str().unwrap()})).await,
        "outside_dir"
    );
    assert_eq!(client.fails("files.read", json!({"session": sid, "path": "sub/../../outside-secret.txt"})).await, "outside_dir");
    // In-dir read still succeeds.
    assert_eq!(client.ok("files.read", json!({"session": sid, "path": "z-changed.txt"})).await, json!({"text": "modified line\n"}));

    drop(client);
    core.kill_now();
}

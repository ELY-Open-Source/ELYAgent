mod common;

use std::ffi::OsString;
use std::fs;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::server::{self, Core};
use ely::store::{self, Kind, Status};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const ELY: &str = env!("CARGO_BIN_EXE_ely");
const FRAME_TIMEOUT: Duration = Duration::from_secs(30);

/// Removes the test scratch directory on drop (including panics); declare before `ChildCore` so children exit first.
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
        // Retry briefly on Windows in case a child process handle is still draining.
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
                eprintln!("acceptance: failed to remove {}: {e}", self.0.display());
            } else {
                panic!("acceptance: failed to remove {}: {e}", self.0.display());
            }
        }
    }
}

fn git_local_env_vars() -> Vec<String> {
    let out = Command::new("git").args(["rev-parse", "--local-env-vars"]).output().expect("git rev-parse --local-env-vars");
    assert!(out.status.success(), "git rev-parse failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().lines().map(str::to_owned).collect()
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
            .args(["--exact", "serve_child_helper", "--ignored", "--nocapture"])
            .env("ELY_ACCEPTANCE_ROOT", root)
            .env("HOME", root)
            .env("USERPROFILE", root)
            .env("PATH", path)
            .stdin(Stdio::piped())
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

    /// Ends Core by closing its stdin and waits for it: it ends the agents it started, which live in process groups of their own and would outlive a kill.
    fn close(mut self) {
        drop(self.child.stdin.take());
        let start = Instant::now();
        while self.child.try_wait().unwrap().is_none() {
            assert!(start.elapsed() < Duration::from_secs(20), "child core did not end after its stdin closed");
            std::thread::sleep(Duration::from_millis(50));
        }
        self.exited = true;
    }
}

impl Drop for ChildCore {
    fn drop(&mut self) {
        if let Err(e) = self.stop() {
            if std::thread::panicking() {
                eprintln!("acceptance: {e}");
            } else {
                panic!("acceptance: {e}");
            }
        }
    }
}

#[test]
#[ignore = "internal child-process helper invoked by acceptance tests"]
fn serve_child_helper() {
    let Some(root) = std::env::var_os("ELY_ACCEPTANCE_ROOT").map(PathBuf::from) else { return };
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
    let (closed, on_close) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        std::io::copy(&mut std::io::stdin(), &mut std::io::sink()).expect("read stdin");
        closed.send(()).ok();
    });
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let core = Core::open(&root, &data, token, path).unwrap();
        core.resume_checks().await;
        let listener = core.listen(&data).await.unwrap();
        tokio::select! {
            _ = server::serve(listener, core) => {}
            _ = on_close => {}
        }
    });
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next: u64,
    pushes: Vec<Value>,
}

impl Client {
    async fn connect(port: u16, token: &str) -> Self {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("Authorization", format!("Bearer {token}").parse().unwrap());
        let (ws, _) = tokio::time::timeout(FRAME_TIMEOUT, tokio_tungstenite::connect_async(req))
            .await
            .expect("ws connect timed out")
            .unwrap();
        let mut c = Self { ws, next: 0, pushes: Vec::new() };
        let hello = c.frame().await;
        assert_eq!(hello["type"], "hello");
        c
    }

    async fn frame(&mut self) -> Value {
        loop {
            let next = tokio::time::timeout(FRAME_TIMEOUT, self.ws.next()).await.expect("ws frame read timed out");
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
            self.pushes.push(f);
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        let f = self.call(method, (!params.is_null()).then_some(params)).await;
        assert_eq!(f["type"], "reply", "{method} failed: {f}");
        assert_eq!(f["reply"]["method"], method, "{f}");
        f["reply"]["result"].clone()
    }

    async fn fails(&mut self, method: &str, params: Value) -> String {
        let f = self.call(method, (!params.is_null()).then_some(params)).await;
        assert_eq!(f["type"], "fail", "{method} succeeded: {f}");
        f["error"]["kind"].as_str().unwrap().to_owned()
    }
}

async fn reaches(client: &mut Client, id: &str, status: &str, limit: Duration) -> Value {
    let start = Instant::now();
    loop {
        let list = client.ok("sessions.list", json!({})).await["sessions"].clone();
        if let Some(meta) = list.as_array().unwrap().iter().find(|m| m["id"] == id && m["status"] == status) {
            return meta.clone();
        }
        assert!(start.elapsed() < limit, "session {id} never reached {status}: {list}");
        tokio::time::sleep(Duration::from_millis(150)).await;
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

async fn read_thread(client: &mut Client, session: &str, thread: &str) -> Vec<Value> {
    client.ok("thread.read", json!({"session": session, "thread": thread})).await.as_array().unwrap().clone()
}

fn assert_contiguous_seqs(label: &str, events: &[Value]) {
    assert!(!events.is_empty(), "{label} thread is empty");
    let seqs: Vec<u64> = events.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    let want: Vec<u64> = (1..=seqs.len() as u64).collect();
    assert_eq!(seqs, want, "{label} seqs not contiguous: {events:?}");
}

fn prepend_path(dir: &Path) -> OsString {
    let mut paths = vec![dir.to_path_buf()];
    if let Some(sys) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&sys));
    }
    std::env::join_paths(paths).unwrap()
}

#[cfg(unix)]
use common::write_exec;

/// Writes cross-platform shims for `claude`, `codex`, `agy`, and `npx` backed by `ely-stub` so unmodified built-in `ely` workflow runs deterministically.
fn write_builtin_shims(bin: &Path, root: &Path, state: &Path, with_commit: bool) {
    fs::create_dir_all(bin).unwrap();
    fs::create_dir_all(state).unwrap();
    let commit = if with_commit { " --commit" } else { "" };
    #[cfg(windows)]
    {
        fs::write(bin.join("claude.cmd"), "@echo off\r\nif \"%~1\"==\"--version\" (echo 2.1.0 ^(stub^)& exit /b 0)\r\nexit /b 0\r\n").unwrap();
        fs::write(bin.join("codex.cmd"), "@echo off\r\nif \"%~1\"==\"--version\" (echo codex-cli 0.1.0 ^(stub^)& exit /b 0)\r\nexit /b 0\r\n").unwrap();
        let agy = format!(
            "@echo off\r\nif \"%~1\"==\"--version\" (echo 1.5.0 ^(stub^)& exit /b 0)\r\n\"{STUB}\" --load \"{}\" --touch --config-models gemini-4-neon\r\nexit /b %ERRORLEVEL%\r\n",
            state.display()
        );
        fs::write(bin.join("agy.cmd"), agy).unwrap();
        let npx = format!(
            "@echo off\r\nif \"%~2\"==\"@agentclientprotocol/claude-agent-acp\" goto claude\r\nif \"%~2\"==\"@agentclientprotocol/codex-acp\" goto codex\r\nexit /b 2\r\n:claude\r\n\"{STUB}\" --load \"{}\" --touch --tasks \"{ELY}\" --ask \"{ELY}\"{commit} --home \"{}\" --config-models opus,fable\r\nexit /b %ERRORLEVEL%\r\n:codex\r\n\"{STUB}\" --load \"{}\" --touch --config-models gpt-6.2-sol\r\nexit /b %ERRORLEVEL%\r\n",
            state.display(),
            root.display(),
            state.display()
        );
        fs::write(bin.join("npx.cmd"), npx).unwrap();
    }
    #[cfg(unix)]
    {
        write_exec(&bin.join("claude"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '2.1.0 (stub)'; exit 0; fi\nexit 0\n");
        write_exec(&bin.join("codex"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'codex-cli 0.1.0 (stub)'; exit 0; fi\nexit 0\n");
        let agy = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '1.5.0 (stub)'; exit 0; fi\nexec \"{STUB}\" --load \"{}\" --touch --config-models gemini-4-neon\n",
            state.display()
        );
        write_exec(&bin.join("agy"), &agy);
        let npx = format!(
            "#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    *claude-agent-acp*) exec \"{STUB}\" --load \"{}\" --touch --tasks \"{ELY}\" --ask \"{ELY}\"{commit} --home \"{}\" --config-models opus,fable ;;\n    *codex-acp*) exec \"{STUB}\" --load \"{}\" --touch --config-models gpt-6.2-sol ;;\n  esac\ndone\nexit 2\n",
            state.display(),
            root.display(),
            state.display()
        );
        write_exec(&bin.join("npx"), &npx);
    }
}

async fn enable_builtin_flagships(client: &mut Client) {
    for (id, models) in [
        ("claude", &["opus", "fable"][..]),
        ("codex", &["gpt-6.2-sol"][..]),
        ("agy", &["gemini-4-neon"][..]),
    ] {
        client.ok("agents.update", json!({"op": "enable", "id": id, "on": true})).await;
        client.ok("agents.list", json!({"catalog": id})).await;
        for m in models {
            client.ok("agents.update", json!({"op": "model", "agent": id, "model": m, "on": true})).await;
        }
    }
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

/// Acceptance 1: closing the frontend while a turn runs does not interrupt Core; it finishes on disk with zero clients connected and reconnecting shows all events.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_1_session_continues_after_frontend_disconnects() {
    let root = TempRoot::new("acc1");
    let (project, state, empty_bin) = (root.join("project"), root.join("state"), root.join("empty-bin"));
    for d in [&project, &state, &empty_bin] {
        fs::create_dir_all(d).unwrap();
    }
    let core = ChildCore::spawn(&root, empty_bin.into_os_string());
    let mut c1 = Client::connect(core.port, &core.token).await;
    let decl = json!({"id": "slow", "name": "Slow", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--delay", "2", "--ack"]});
    c1.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    wait_checked(&mut c1, "slow").await;
    c1.ok("agents.update", json!({"op": "enable", "id": "slow", "on": true})).await;

    let meta = c1.ok("session.create", json!({"dir": project, "agent": "slow", "text": "run while disconnected"})).await;
    let id = meta["id"].as_str().unwrap().to_owned();
    let start = Instant::now();
    loop {
        let evs = read_thread(&mut c1, &id, "main").await;
        if evs.iter().any(|e| e["type"] == "text" && e["text"] == "stub: started") {
            let list = c1.ok("sessions.list", json!({})).await["sessions"].clone();
            let live = list.as_array().unwrap().iter().find(|m| m["id"] == id).unwrap();
            assert_eq!(live["status"], "running", "turn already finished before disconnect: {live}");
            assert!(!evs.iter().any(|e| e["type"] == "status" && e["status"] == "waiting"), "already waiting: {evs:?}");
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(10), "never saw stub: started: {evs:?}");
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    // Disconnect the only frontend client while Core is still mid-turn.
    c1.ws.close(None).await.unwrap();
    drop(c1);

    // Verify on disk (with zero clients connected) that Core completes the turn autonomously.
    let sdir = ely::home::data_dir(&root).join("sessions").join(&id);
    let wait_disk = Instant::now();
    loop {
        let meta_disk = fs::read_to_string(sdir.join("session.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        let log_disk = fs::read_to_string(sdir.join("main.jsonl")).unwrap_or_default();
        if meta_disk.as_ref().is_some_and(|m| m["status"] == "waiting")
            && log_disk.contains("stub: run while disconnected")
        {
            break;
        }
        assert!(wait_disk.elapsed() < Duration::from_secs(15), "Core did not finish while disconnected: meta={meta_disk:?}, log={log_disk}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Reconnect a brand new frontend client and verify immediately (no wait loop) that every event is present.
    let mut c2 = Client::connect(core.port, &core.token).await;
    let list = c2.ok("sessions.list", json!({})).await["sessions"].clone();
    let final_meta = list.as_array().unwrap().iter().find(|m| m["id"] == id).unwrap();
    assert_eq!(final_meta["status"], "waiting", "{final_meta}");
    let evs = read_thread(&mut c2, &id, "main").await;
    assert_eq!(evs.len(), 6, "expected exact 6 events: {evs:?}");
    assert_contiguous_seqs("acc1 main", &evs);
    assert_eq!(evs[0]["type"], "user");
    assert_eq!(evs[0]["text"], "run while disconnected");
    assert_eq!(evs[1]["type"], "status");
    assert_eq!(evs[1]["status"], "running");
    assert_eq!(evs[2]["type"], "text");
    assert_eq!(evs[2]["text"], "stub: started");
    assert_eq!(evs[3]["type"], "text");
    assert_eq!(evs[3]["text"], "stub: run while disconnected");
    assert_eq!(evs[4]["type"], "usage");
    assert_eq!(evs[5]["type"], "status");
    assert_eq!(evs[5]["status"], "waiting");

    drop(c2);
    core.kill_now();
}

/// Acceptance 4: Swarm-only creates all roles of the default workflow (`ely`), and changing the default workflow changes new sessions' roles.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_4_swarm_default_workflow_and_switching_default() {
    let root = TempRoot::new("acc4");
    let (p1, p2, p3, bin, state) = (root.join("p1"), root.join("p2"), root.join("p3"), root.join("shims"), root.join("state"));
    for p in [&p1, &p2, &p3] {
        fs::create_dir_all(p).unwrap();
    }
    write_builtin_shims(&bin, &root, &state, false);
    let core = ChildCore::spawn(&root, prepend_path(&bin));
    let mut client = Client::connect(core.port, &core.token).await;
    enable_builtin_flagships(&mut client).await;

    let flows = client.ok("workflows.list", Value::Null).await;
    let def1 = flows.as_array().unwrap().iter().find(|w| w["default"] == true).unwrap()["name"].as_str().unwrap().to_owned();
    assert_eq!(def1, "ely");

    let s1 = client.ok("session.create", json!({"dir": p1, "agent": "claude", "model": "opus", "level": "medium", "workflow": def1, "text": "swarm only default"})).await;
    assert_eq!((&s1["goal"], &s1["agent"], &s1["model"], &s1["level"]), (&json!(false), &json!("claude"), &json!("opus"), &json!("medium")), "the composer's choice is main: {s1}");
    let roles1: Vec<&str> = s1["workers"].as_array().unwrap().iter().map(|w| w["role"]["name"].as_str().unwrap()).collect();
    assert_eq!(roles1, ["advisor", "reviewer", "writer"]);
    reaches(&mut client, s1["id"].as_str().unwrap(), "waiting", Duration::from_secs(15)).await;

    let custom = json!({
        "name": "qa-flow",
        "roles": [
            {"name": "main", "agent": "claude", "model": "opus", "level": "medium"},
            {"name": "tester", "agent": "codex", "model": "gpt-6.2-sol", "level": "high"}
        ],
        "prompt": "Consult tester.",
        "default": true,
        "builtin": false
    });
    client.ok("workflows.save", json!({"workflow": custom})).await;
    client.ok("workflows.save", json!({"workflow": custom, "default_only": true})).await;
    let flows2 = client.ok("workflows.list", Value::Null).await;
    let def2 = flows2.as_array().unwrap().iter().find(|w| w["default"] == true).unwrap()["name"].as_str().unwrap().to_owned();
    assert_eq!(def2, "qa-flow");

    let s2 = client.ok("session.create", json!({"dir": p2, "workflow": def2, "text": "swarm custom default"})).await;
    let roles2: Vec<&str> = s2["workers"].as_array().unwrap().iter().map(|w| w["role"]["name"].as_str().unwrap()).collect();
    assert_eq!(roles2, ["tester"]);
    assert_eq!((&s2["agent"], &s2["model"]), (&json!("claude"), &json!("opus")), "a workflow alone (older clients) takes its main line: {s2}");
    reaches(&mut client, s2["id"].as_str().unwrap(), "waiting", Duration::from_secs(15)).await;

    // A request naming main wins over the workflow's older main line.
    let s3 = client.ok("session.create", json!({"dir": p3, "agent": "codex", "model": "gpt-6.2-sol", "level": "high", "workflow": def2, "text": "swarm request main"})).await;
    assert_eq!((&s3["agent"], &s3["model"], &s3["level"]), (&json!("codex"), &json!("gpt-6.2-sol"), &json!("high")), "{s3}");
    let roles3: Vec<&str> = s3["workers"].as_array().unwrap().iter().map(|w| w["role"]["name"].as_str().unwrap()).collect();
    assert_eq!(roles3, ["tester"]);
    reaches(&mut client, s3["id"].as_str().unwrap(), "waiting", Duration::from_secs(15)).await;

    drop(client);
    core.kill_now();
}

/// Acceptance 5 (and 24 Core): Goal + Swarm with unmodified built-in `ely` workflow and a 5-task PRD runs unattended to done with 1 verified git commit per PRD task.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_5_goal_and_swarm_builtin_workflow_five_tasks_with_commits() {
    let root = TempRoot::new("acc5");
    let (project, bin, state) = (root.join("project"), root.join("shims"), root.join("state"));
    fs::create_dir_all(&project).unwrap();
    git(&project, &["init"]);
    let prd_tasks = ["Alpha ledger", "Beta ledger", "Gamma ledger", "Delta ledger", "Epsilon ledger"];
    let prd_body: String = prd_tasks.iter().enumerate().map(|(i, t)| format!("{}. {t}\n", i + 1)).collect();
    fs::write(project.join("PRD.md"), format!("# Sample PRD\n\n{prd_body}")).unwrap();
    git(&project, &["add", "PRD.md"]);
    git(&project, &["commit", "-m", "initial prd"]);
    let base_head = git(&project, &["rev-parse", "HEAD"]);

    write_builtin_shims(&bin, &root, &state, true);
    let core = ChildCore::spawn(&root, prepend_path(&bin));
    let mut client = Client::connect(core.port, &core.token).await;
    enable_builtin_flagships(&mut client).await;

    let meta = client
        .ok("session.create", json!({"dir": project, "agent": "claude", "model": "opus", "level": "medium", "workflow": "ely", "goal": true, "text": "Complete all 5 tasks from PRD.md"}))
        .await;
    let id = meta["id"].as_str().unwrap().to_owned();
    assert_eq!((&meta["goal"], &meta["workflow"]), (&json!(true), &json!("ely")));
    assert_eq!((&meta["agent"], &meta["model"], &meta["level"]), (&json!("claude"), &json!("opus"), &json!("medium")), "{meta}");
    let workers: Vec<&str> = meta["workers"].as_array().unwrap().iter().map(|w| w["role"]["name"].as_str().unwrap()).collect();
    assert_eq!(workers, ["advisor", "reviewer", "writer"]);

    let done = reaches(&mut client, &id, "done", Duration::from_secs(60)).await;
    assert_eq!(done["progress"], json!({"open": 0, "done": 5, "failed": 0}));

    // Verify TASKS.md came from PRD.md and every item is checked off.
    let tasks_md = fs::read_to_string(project.join("TASKS.md")).unwrap();
    assert!(!tasks_md.contains("[ ]"), "{tasks_md}");
    for title in &prd_tasks {
        assert!(tasks_md.contains(&format!("- [x] {title}")), "missing PRD task `{title}` in TASKS.md:\n{tasks_md}");
    }

    // Verify every single commit individually: subject, staged task file content, and incremental TASKS.md progress.
    let shas: Vec<String> = git(&project, &["rev-list", "--reverse", &format!("{base_head}..HEAD")])
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(shas.len(), 5, "expected 1 commit per PRD task, got {shas:?}");
    for (idx, sha) in shas.iter().enumerate() {
        let step = idx + 1;
        let title = prd_tasks[idx];
        let subject = git(&project, &["show", "-s", "--format=%s", sha]);
        assert_eq!(subject, format!("task {step}: {title}"), "commit {sha} subject mismatch");
        let files: Vec<String> = git(&project, &["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
            .lines()
            .map(str::to_owned)
            .collect();
        let task_file = format!("task-{step}.txt");
        assert!(files.contains(&task_file) && files.contains(&"TASKS.md".to_owned()), "commit {sha} files={files:?}");
        assert_eq!(git(&project, &["show", &format!("{sha}:{task_file}")]), title);
        let snap_tasks = git(&project, &["show", &format!("{sha}:TASKS.md")]);
        assert_eq!(snap_tasks.matches("- [x]").count(), step, "commit {sha} TASKS.md:\n{snap_tasks}");
    }

    // Verify main thread got workflow guidance, consulted all 3 Workers successfully, and every Worker thread holds real replies without errors.
    let main = read_thread(&mut client, &id, "main").await;
    assert_contiguous_seqs("acc5 main", &main);
    let users: Vec<&str> = main.iter().filter(|e| e["type"] == "user").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(users, ["Complete all 5 tasks from PRD.md", "Continue", "Continue", "Continue", "Continue", "Continue"]);
    let main_texts: Vec<&str> = main.iter().filter(|e| e["type"] == "text").map(|e| e["text"].as_str().unwrap()).collect();
    assert!(main_texts[0].contains("ely ask"), "initial turn did not carry workflow prompt: {}", main_texts[0]);
    assert!(!main_texts.iter().any(|t| t.contains("failed:")), "unexpected Worker failure in main replies: {main_texts:?}");
    let consulted: Vec<&str> = main.iter().filter(|e| e["type"] == "consult").map(|e| e["role"].as_str().unwrap()).collect();
    assert!(consulted.contains(&"advisor") && consulted.contains(&"writer") && consulted.contains(&"reviewer"), "{consulted:?}");
    for (role, expected_substr) in [
        ("advisor", "stub: Review plan for 5 tasks"),
        ("writer", "stub: Copy for Alpha ledger"),
        ("reviewer", "stub: Review Epsilon ledger"),
    ] {
        let evs = read_thread(&mut client, &id, role).await;
        assert_contiguous_seqs(&format!("acc5 {role}"), &evs);
        assert!(!evs.iter().any(|e| e["type"] == "error" || e["status"] == "stuck"), "worker {role} errored: {evs:?}");
        assert!(
            evs.iter().any(|e| e["type"] == "text" && e["text"].as_str().unwrap_or("").contains(expected_substr)),
            "worker {role} missing reply `{expected_substr}`: {evs:?}"
        );
    }

    drop(client);
    core.kill_now();
}

fn last_status(events: &[store::Event]) -> Option<Status> {
    events.iter().rev().find_map(|e| match e.kind {
        Kind::Status { status, .. } => Some(status),
        _ => None,
    })
}

fn store_as_values(events: &[store::Event]) -> Vec<Value> {
    events.iter().map(|e| serde_json::to_value(e).unwrap()).collect()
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

/// Acceptance 7: killing Core mid-Goal+Swarm-turn and restarting preserves pre-crash prefixes across main and every Worker thread (including closing a crashed Running Worker) with contiguous non-duplicate seqs.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_7_kill_real_core_process_and_restart_resumes_goal() {
    let root = TempRoot::new("acc7");
    let (project, state, git_bin) = (root.join("project"), root.join("state"), root.join("git-bin"));
    for d in [&project, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let git_path = git_only_path(&git_bin);
    git(&project, &["init"]);
    let prd_tasks = ["Alpha ledger", "Beta ledger", "Gamma ledger", "Delta ledger", "Epsilon ledger"];
    let prd_body: String = prd_tasks.iter().enumerate().map(|(i, t)| format!("{}. {t}\n", i + 1)).collect();
    fs::write(project.join("PRD.md"), format!("# Sample PRD\n\n{prd_body}")).unwrap();
    git(&project, &["add", "PRD.md"]);
    git(&project, &["commit", "-m", "initial prd"]);

    let core1 = ChildCore::spawn(&root, git_path.clone());
    let mut c1 = Client::connect(core1.port, &core1.token).await;
    for (id, args) in [
        ("main-stub", vec![STUB.to_owned(), "--load".into(), state.display().to_string(), "--touch".into(), "--tasks".into(), ELY.to_owned(), "--ask".into(), ELY.to_owned(), "--commit".into(), "--home".into(), root.display().to_string()]),
        ("fast-worker", vec![STUB.to_owned(), "--load".into(), state.display().to_string(), "--touch".into()]),
        ("slow-reviewer", vec![STUB.to_owned(), "--load".into(), state.display().to_string(), "--touch".into(), "--delay".into(), "3".into()]),
    ] {
        let decl = json!({"id": id, "name": id, "detect": STUB, "command": args});
        c1.ok("agents.update", json!({"op": "add", "decl": decl})).await;
        assert_eq!(wait_checked(&mut c1, id).await["fit"], "worker");
        c1.ok("agents.update", json!({"op": "enable", "id": id, "on": true})).await;
    }
    let flow = json!({
        "name": "crash-flow",
        "roles": [
            {"name": "main", "agent": "main-stub"},
            {"name": "advisor", "agent": "fast-worker"},
            {"name": "writer", "agent": "fast-worker"},
            {"name": "reviewer", "agent": "slow-reviewer"}
        ],
        "prompt": "Use ely ask advisor, writer, and reviewer.",
        "default": false,
        "builtin": false
    });
    c1.ok("workflows.save", json!({"workflow": flow})).await;

    let meta = c1
        .ok("session.create", json!({"dir": project, "workflow": "crash-flow", "goal": true, "text": "Complete all 5 tasks from PRD.md"}))
        .await;
    let id = meta["id"].as_str().unwrap().to_owned();
    let sdir = ely::home::data_dir(&root).join("sessions").join(&id);
    let rev_path = sdir.join("reviewer.jsonl");
    let start = Instant::now();
    loop {
        if let Ok(evs) = store::read(&rev_path, 0, usize::MAX)
            && last_status(&evs) == Some(Status::Running)
        {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "reviewer never entered Running before kill");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Hard-kill Core immediately while both main and reviewer are Running, then snapshot every thread AFTER exit.
    drop(c1);
    core1.kill_now();

    let before_main = store::read(&sdir.join("main.jsonl"), 0, usize::MAX).unwrap();
    let before_advisor = store::read(&sdir.join("advisor.jsonl"), 0, usize::MAX).unwrap();
    let before_writer = store::read(&sdir.join("writer.jsonl"), 0, usize::MAX).unwrap();
    let before_reviewer = store::read(&rev_path, 0, usize::MAX).unwrap();

    let before_main_v = store_as_values(&before_main);
    let before_advisor_v = store_as_values(&before_advisor);
    let before_writer_v = store_as_values(&before_writer);
    let before_reviewer_v = store_as_values(&before_reviewer);

    assert_contiguous_seqs("acc7 pre-kill main", &before_main_v);
    assert_contiguous_seqs("acc7 pre-kill advisor", &before_advisor_v);
    assert_contiguous_seqs("acc7 pre-kill writer", &before_writer_v);
    assert_contiguous_seqs("acc7 pre-kill reviewer", &before_reviewer_v);
    assert_eq!(last_status(&before_main), Some(Status::Running), "precondition failed: main not Running: {before_main:?}");
    assert_eq!(last_status(&before_advisor), Some(Status::Waiting), "precondition failed: advisor not Waiting: {before_advisor:?}");
    assert_eq!(last_status(&before_writer), Some(Status::Waiting), "precondition failed: writer not Waiting: {before_writer:?}");
    assert_eq!(last_status(&before_reviewer), Some(Status::Running), "precondition failed: reviewer not Running: {before_reviewer:?}");

    // Restart a brand-new Core OS process against the same data directory and verify every thread's prefix and contiguous seqs.
    let core2 = ChildCore::spawn(&root, git_path);
    let mut c2 = Client::connect(core2.port, &core2.token).await;
    let done = reaches(&mut c2, &id, "done", Duration::from_secs(90)).await;
    assert_eq!(done["progress"], json!({"open": 0, "done": 5, "failed": 0}));

    let after_main = read_thread(&mut c2, &id, "main").await;
    let after_advisor = read_thread(&mut c2, &id, "advisor").await;
    let after_writer = read_thread(&mut c2, &id, "writer").await;
    let after_reviewer = read_thread(&mut c2, &id, "reviewer").await;

    for (name, before, after) in [
        ("main", &before_main_v, &after_main),
        ("advisor", &before_advisor_v, &after_advisor),
        ("writer", &before_writer_v, &after_writer),
        ("reviewer", &before_reviewer_v, &after_reviewer),
    ] {
        assert_contiguous_seqs(&format!("acc7 post-restart {name}"), after);
        assert!(after.len() >= before.len(), "{name} shrank after restart: before={} after={}", before.len(), after.len());
        assert_eq!(&after[..before.len()], before.as_slice(), "{name} pre-kill prefix was lost or rewritten");
    }

    assert!(after_main.len() > before_main_v.len(), "main made no progress after restart");
    assert_eq!((&after_main[before_main_v.len()]["type"], &after_main[before_main_v.len()]["status"]), (&json!("status"), &json!("waiting")));
    let users: Vec<&str> = after_main.iter().filter(|e| e["type"] == "user").map(|e| e["text"].as_str().unwrap()).collect();
    assert_eq!(users, ["Complete all 5 tasks from PRD.md", "Continue", "Continue", "Continue", "Continue", "Continue"]);

    assert_eq!(
        (&after_reviewer[before_reviewer_v.len()]["type"], &after_reviewer[before_reviewer_v.len()]["status"]),
        (&json!("status"), &json!("waiting")),
        "crashed Running reviewer thread was not marked Waiting on restart: {after_reviewer:?}"
    );
    assert!(after_reviewer.len() > before_reviewer_v.len() + 1, "reviewer did not record post-restart consults: {after_reviewer:?}");
    assert!(after_writer.len() > before_writer_v.len(), "writer did not record post-restart consult: {after_writer:?}");

    let tasks_md = fs::read_to_string(project.join("TASKS.md")).unwrap();
    assert!(!tasks_md.contains("[ ]") && tasks_md.matches("- [x]").count() == 5, "{tasks_md}");

    drop(c2);
    core2.kill_now();
}

/// Acceptance 8 (live 10-CLI host): real Core scans system PATH with zero shims, and real Settings UI lists all 10 CLIs + versions and hides disabled agent/model from composer and workflow editor.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires all 10 real CLIs installed on PATH"]
async fn acceptance_8_real_ten_clis_in_settings_ui() {
    let root = TempRoot::new("acc8");
    let sys_path = std::env::var_os("PATH").unwrap_or_default();
    let core = ChildCore::spawn(&root, sys_path);
    let cfg = ely::home::data_dir(&root);
    fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();

    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(home.join(".cargo"), PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(home.join(".rustup"), PathBuf::from);
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new(common::nsh());
    nsh.args(["test", "src/.e2e/agents.test.tsx"]).current_dir(app);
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
    core.close();
    assert!(run.status.success(), "nsh test src/.e2e/agents.test.tsx failed:\n{out}");
    println!("{out}");
}

/// Acceptance 11: a newly added custom ACP agent cannot be used as a Worker before its self-check passes, and can once it passes.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_11_custom_agent_blocked_as_worker_before_self_check_and_allowed_after() {
    let root = TempRoot::new("acc11");
    let (state, empty_bin) = (root.join("state"), root.join("empty-bin"));
    fs::create_dir_all(&state).unwrap();
    fs::create_dir_all(&empty_bin).unwrap();
    let core = ChildCore::spawn(&root, empty_bin.into_os_string());
    let mut client = Client::connect(core.port, &core.token).await;

    let main_decl = json!({"id": "main-stub", "name": "Main Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": main_decl})).await;
    wait_checked(&mut client, "main-stub").await;
    client.ok("agents.update", json!({"op": "enable", "id": "main-stub", "on": true})).await;

    // Delay each turn by 1 s so the background self-check is actively in-flight right after `agents.update add`.
    let custom = json!({"id": "custom-acp", "name": "Custom ACP", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--delay", "1"]});
    client.ok("agents.update", json!({"op": "add", "decl": custom})).await;

    let flow = json!({
        "name": "custom-worker",
        "roles": [
            {"name": "main", "agent": "main-stub"},
            {"name": "tester", "agent": "custom-acp"}
        ],
        "prompt": "Use custom-acp.",
        "default": false,
        "builtin": false
    });
    assert_eq!(client.fails("workflows.save", json!({"workflow": flow})).await, "not_worker");

    let checked = wait_checked(&mut client, "custom-acp").await;
    assert_eq!(checked["fit"], "worker", "{checked}");
    client.ok("agents.update", json!({"op": "enable", "id": "custom-acp", "on": true})).await;
    client.ok("workflows.save", json!({"workflow": flow})).await;

    drop(client);
    core.kill_now();
}

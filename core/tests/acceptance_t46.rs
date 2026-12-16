mod common;

use std::ffi::OsString;
use std::fs::{self, File};
use std::net::{Ipv4Addr, TcpListener as StdTcpListener};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::extract::ws::{Message as AxumMsg, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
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
        for _ in 0..20 {
            match fs::remove_dir_all(&self.0) {
                Ok(()) => return,
                Err(e) => {
                    last = Some(e);
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
        if let Some(e) = last {
            eprintln!("acceptance_t46: failed to remove {}: {e}", self.0.display());
        }
    }
}

fn open_lock(path: &Path) -> std::io::Result<File> {
    File::options().read(true).write(true).create(true).truncate(false).open(path)
}

fn free_port() -> u16 {
    StdTcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind ephemeral port").local_addr().unwrap().port()
}

fn git_local_env_vars() -> Vec<String> {
    let out = Command::new("git").args(["rev-parse", "--local-env-vars"]).output().expect("git rev-parse --local-env-vars");
    assert!(out.status.success(), "git rev-parse failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().lines().map(str::to_owned).collect()
}

#[cfg(unix)]
fn write_exec(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(windows)]
fn git_only_path() -> OsString {
    which::which("git").expect("find git on PATH").parent().expect("git parent dir").as_os_str().to_os_string()
}

#[cfg(unix)]
fn git_only_path(root: &Path) -> OsString {
    let git_exe = which::which("git").expect("find git on PATH");
    let bin = root.join("git-bin");
    fs::create_dir_all(&bin).unwrap();
    write_exec(&bin.join("git"), &format!("#!/bin/sh\nexec \"{}\" \"$@\"\n", git_exe.display()));
    bin.as_os_str().to_os_string()
}

struct ManagedTree {
    child: Child,
    #[cfg(windows)]
    job: Option<ely::job::Tree>,
    exited: bool,
}

impl ManagedTree {
    fn spawn(mut cmd: Command) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0000_0004);
            let mut child = cmd.spawn().expect("spawn suspended process tree");
            let job = match ely::job::adopt(child.as_raw_handle(), child.id()) {
                Ok(j) => j,
                Err(e) => {
                    let kill_err = child.kill().err();
                    let wait_err = child.wait().err();
                    panic!("adopt process tree failed: {e} (kill_err={kill_err:?}, wait_err={wait_err:?})");
                }
            };
            Self { child, job: Some(job), exited: false }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
            Self { child: cmd.spawn().expect("spawn process group"), exited: false }
        }
    }

    fn stop(&mut self) -> Result<(), String> {
        if self.exited {
            return Ok(());
        }
        #[cfg(windows)]
        {
            drop(self.job.take());
            self.child.wait().map_err(|e| format!("wait tree leader: {e}"))?;
            self.exited = true;
            Ok(())
        }
        #[cfg(unix)]
        {
            let pgid = self.child.id() as libc::pid_t;
            let rc = unsafe { libc::killpg(pgid, libc::SIGKILL) };
            if rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                self.child.wait().map_err(|e| format!("wait group leader: {e}"))?;
                self.exited = true;
                return Ok(());
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EPERM) {
                self.child.wait().map_err(|e| format!("wait zombie leader: {e}"))?;
                self.exited = true;
                let probe = unsafe { libc::killpg(pgid, 0) };
                if probe != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                    return Ok(());
                }
                return Err(format!("killpg({pgid}, SIGKILL) EPERM and group still alive"));
            }
            let wait_err = self.child.wait().err();
            self.exited = true;
            Err(format!("killpg({pgid}, SIGKILL): {err} (wait_err={wait_err:?})"))
        }
    }
}

impl Drop for ManagedTree {
    fn drop(&mut self) {
        if let Err(e) = self.stop() {
            eprintln!("acceptance_t46: ManagedTree cleanup failed: {e}");
        }
    }
}

struct ChildCore {
    child: Child,
    port: u16,
    token: String,
    exited: bool,
}

impl ChildCore {
    fn spawn(root: &Path) -> Self {
        #[cfg(windows)]
        let path = git_only_path();
        #[cfg(unix)]
        let path = git_only_path(root);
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
            .args(["--exact", "serve_t46_helper", "--ignored", "--nocapture"])
            .env("ELY_T46_ROOT", root)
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
                && let Ok(live) = open_lock(&data.join("core.live.lock"))
                && matches!(live.try_lock_shared(), Err(fs::TryLockError::WouldBlock))
            {
                guard.port = p as u16;
                guard.token = t.to_owned();
                return guard;
            }
            if let Some(status) = guard.child.try_wait().unwrap() {
                guard.exited = true;
                panic!("child core exited early with {status}");
            }
            assert!(start.elapsed() < Duration::from_secs(20), "child core did not start");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn stop(&mut self) -> Result<(), String> {
        if self.exited {
            return Ok(());
        }
        if let Ok(Some(_)) = self.child.try_wait() {
            self.exited = true;
            return Ok(());
        }
        if let Err(e) = self.child.kill()
            && self.child.try_wait().map_err(|w| format!("try_wait core: {w}"))?.is_none()
        {
            return Err(format!("kill core: {e}"));
        }
        self.child.wait().map_err(|e| format!("wait core: {e}"))?;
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
            eprintln!("acceptance_t46: {e}");
        }
    }
}

#[test]
#[ignore = "internal child-process helper invoked by acceptance_t46"]
fn serve_t46_helper() {
    let Some(root) = std::env::var_os("ELY_T46_ROOT").map(PathBuf::from) else { return };
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random token");
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let data = ely::home::data_dir(&root);
    fs::create_dir_all(&data).unwrap();
    let lock_file = open_lock(&data.join("core.lock")).expect("open core.lock");
    lock_file.lock().expect("lock core.lock");
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).with_ansi(false).with_writer(std::io::stderr).init();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let _core_lock = lock_file;
        let core = Core::open(&root, &data, token, path).unwrap();
        core.resume_checks().await;
        let listener = core.listen(&data).await.unwrap();
        let live_path = data.join("core.live.lock");
        let _live_lock: File = tokio::task::spawn_blocking(move || {
            let f = open_lock(&live_path)?;
            f.lock()?;
            Ok::<File, std::io::Error>(f)
        })
        .await
        .unwrap()
        .unwrap();
        core.start_link();
        let res = server::serve(listener, core.clone()).await;
        core.stop_link();
        res.expect("serve_t46_helper axum::serve failed");
    });
}

struct WranglerHub {
    tree: ManagedTree,
    base_url: String,
    secret: String,
}

impl WranglerHub {
    async fn start_on_port(persist_dir: &Path, secret: &str, port: u16) -> Self {
        fs::create_dir_all(persist_dir).unwrap();
        let persist_clean = PathBuf::from(persist_dir.to_str().unwrap().trim_start_matches(r"\\?\"));
        let hub_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../hub-cloudflare");
        let wrangler = hub_dir.join("node_modules/wrangler/bin/wrangler.js");
        let inspector_port = free_port();
        let mut cmd = Command::new("node");
        cmd.arg(&wrangler)
            .args(["dev", "--local", "--ip", "127.0.0.1", "--port", &port.to_string(), "--inspector-port", &inspector_port.to_string(), "--persist-to"])
            .arg(&persist_clean)
            .args(["--log-level", "log", "--var", &format!("HUB_SECRET:{secret}")])
            .current_dir(&hub_dir)
            .envs([("CI", "1"), ("WRANGLER_SEND_METRICS", "false")])
            .env("XDG_CONFIG_HOME", persist_clean.join("xdg"))
            .env("WRANGLER_LOG_PATH", persist_clean.join("logs"))
            .env("WRANGLER_REGISTRY_PATH", persist_clean.join("registry"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        let tree = ManagedTree::spawn(cmd);
        let base_url = format!("http://127.0.0.1:{port}");
        let hub = Self { tree, base_url: base_url.clone(), secret: secret.to_owned() };
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(2)).build().unwrap();
        let start = Instant::now();
        loop {
            if let Ok(res) = http.get(format!("{base_url}/")).send().await
                && res.status().as_u16() >= 200
            {
                return hub;
            }
            assert!(start.elapsed() < Duration::from_secs(30), "wrangler did not become ready at {base_url}");
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    async fn generate_code(&self) -> String {
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build().unwrap();
        let res = http
            .post(format!("{}/", self.base_url))
            .header("Authorization", format!("Bearer {}", self.secret))
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body("action=code")
            .send()
            .await
            .expect("POST / action=code");
        assert_eq!(res.status(), 200);
        let html = res.text().await.unwrap();
        let marker = "data-code=\"";
        let start = html.find(marker).expect("pairing code in HTML") + marker.len();
        html[start..start + 8].to_owned()
    }

    fn stop_now(mut self) {
        self.tree.stop().unwrap();
    }
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next: u64,
}

impl Client {
    async fn connect(port: u16, token: &str) -> Self {
        let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
        req.headers_mut().insert("Authorization", format!("Bearer {token}").parse().unwrap());
        let (ws, _) = tokio::time::timeout(FRAME_TIMEOUT, tokio_tungstenite::connect_async(req)).await.expect("ws connect").unwrap();
        let mut c = Self { ws, next: 0 };
        assert_eq!(c.frame().await["type"], "hello");
        c
    }

    async fn frame(&mut self) -> Value {
        loop {
            let next = tokio::time::timeout(FRAME_TIMEOUT, self.ws.next()).await.expect("ws read");
            match next.expect("closed").expect("ws err") {
                Message::Text(t) => return serde_json::from_str(&t).unwrap(),
                Message::Ping(p) => {
                    tokio::time::timeout(FRAME_TIMEOUT, self.ws.send(Message::Pong(p))).await.expect("ws pong").unwrap();
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        let mut body = json!({"id": id, "method": method});
        if !params.is_null() {
            body["params"] = params;
        }
        tokio::time::timeout(FRAME_TIMEOUT, self.ws.send(Message::Text(body.to_string().into()))).await.expect("ws send").unwrap();
        loop {
            let f = self.frame().await;
            if f["id"] == id {
                assert_eq!(f["type"], "reply", "{method} failed: {f}");
                return f["reply"]["result"].clone();
            }
        }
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

async fn run_nsh_desktop(root: &Path, args: &[&str]) {
    let cfg = ely::home::data_dir(root);
    fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(home.join(".cargo"), PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(home.join(".rustup"), PathBuf::from);
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new("nsh");
    nsh.args(args).current_dir(app);
    for (key, _) in std::env::vars_os().filter(|(k, _)| {
        k.to_str().is_some_and(|k| (k.starts_with("CARGO") && k != "CARGO_HOME") || (k.starts_with("RUST") && k != "RUSTUP_HOME") || k == "OUT_DIR")
    }) {
        nsh.env_remove(key);
    }
    let home_dir = root.to_str().unwrap().trim_start_matches(r"\\?\");
    let run = nsh.env("HOME", home_dir).env("USERPROFILE", home_dir).env("CARGO_HOME", cargo).env("RUSTUP_HOME", rustup).output().await.unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh {args:?} failed:\n{out}");
}

async fn run_nsh_mobile(phone_root: &Path, args: &[&str], adb_port: Option<&str>) {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(home.join(".cargo"), PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(home.join(".rustup"), PathBuf::from);
    let gradle = std::env::var_os("GRADLE_USER_HOME").map_or(home.join(".gradle"), PathBuf::from);
    let android_home = std::env::var_os("ANDROID_USER_HOME").map_or(home.join(".android"), PathBuf::from);
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new("nsh");
    nsh.args(args).current_dir(app);
    for (key, _) in std::env::vars_os().filter(|(k, _)| {
        k.to_str().is_some_and(|k| (k.starts_with("CARGO") && k != "CARGO_HOME") || (k.starts_with("RUST") && k != "RUSTUP_HOME") || k == "OUT_DIR")
    }) {
        nsh.env_remove(key);
    }
    if let Some(port) = adb_port {
        nsh.env("ANDROID_ADB_SERVER_PORT", port);
    }
    let home_dir = phone_root.to_str().unwrap().trim_start_matches(r"\\?\");
    let run = nsh
        .env("HOME", home_dir)
        .env("USERPROFILE", home_dir)
        .env("CARGO_HOME", cargo)
        .env("RUSTUP_HOME", rustup)
        .env("GRADLE_USER_HOME", gradle)
        .env("ANDROID_USER_HOME", android_home)
        .output()
        .await
        .unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh {args:?} failed:\n{out}");
}

#[derive(Clone)]
struct MobileHubProxyState {
    core_port: u16,
    core_token: String,
    machine_id: String,
}

async fn start_mobile_hub_proxy(core_port: u16, core_token: String, machine_id: &str) -> (String, tokio::task::JoinHandle<()>) {
    let state = MobileHubProxyState { core_port, core_token, machine_id: machine_id.to_owned() };
    let app = Router::new()
        .route(
            "/api/machines",
            get(|State(s): State<MobileHubProxyState>, headers: HeaderMap| async move {
                let want = format!("Bearer {}", s.core_token);
                if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some(want.as_str()) {
                    return (StatusCode::UNAUTHORIZED, Json(json!([]))).into_response();
                }
                Json(json!([{"id": s.machine_id, "name": "Workstation", "online": true}])).into_response()
            }),
        )
        .route(
            "/api/m/{id}",
            get(|State(s): State<MobileHubProxyState>, headers: HeaderMap, ws: WebSocketUpgrade| async move {
                let want = format!("Bearer {}", s.core_token);
                if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some(want.as_str()) {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                ws.on_upgrade(move |socket| proxy_ws_to_core(socket, s.core_port, s.core_token))
            }),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("acceptance_t46: mobile hub proxy failed: {e}");
        }
    });
    (format!("http://127.0.0.1:{port}"), task)
}

async fn proxy_ws_to_core(mut client: WebSocket, core_port: u16, core_token: String) {
    let mut req = format!("ws://127.0.0.1:{core_port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("Authorization", format!("Bearer {core_token}").parse().unwrap());
    let (mut upstream, _) = match tokio_tungstenite::connect_async(req).await {
        Ok(ok) => ok,
        Err(e) => {
            eprintln!("acceptance_t46: mobile hub proxy upstream handshake failed (core_port={core_port}): {e}");
            if let Err(ce) = client.close().await {
                eprintln!("acceptance_t46: mobile hub proxy client close after handshake error failed: {ce}");
            }
            return;
        }
    };
    loop {
        tokio::select! {
            c = client.recv() => match c {
                Some(Ok(AxumMsg::Text(t))) => {
                    if let Err(e) = upstream.send(Message::Text(t.to_string().into())).await {
                        eprintln!("acceptance_t46: proxy client->core text send failed: {e}");
                        break;
                    }
                }
                Some(Ok(AxumMsg::Binary(b))) => {
                    if let Err(e) = upstream.send(Message::Binary(b)).await {
                        eprintln!("acceptance_t46: proxy client->core binary send failed: {e}");
                        break;
                    }
                }
                Some(Ok(AxumMsg::Ping(p))) => {
                    if let Err(e) = upstream.send(Message::Ping(p)).await {
                        eprintln!("acceptance_t46: proxy client->core ping send failed: {e}");
                        break;
                    }
                }
                Some(Ok(AxumMsg::Pong(p))) => {
                    if let Err(e) = upstream.send(Message::Pong(p)).await {
                        eprintln!("acceptance_t46: proxy client->core pong send failed: {e}");
                        break;
                    }
                }
                Some(Ok(AxumMsg::Close(_))) | None => break,
                Some(Err(e)) => {
                    eprintln!("acceptance_t46: proxy client->core recv failed: {e}");
                    break;
                }
            },
            u = upstream.next() => match u {
                Some(Ok(Message::Text(t))) => {
                    if let Err(e) = client.send(AxumMsg::Text(t.to_string().into())).await {
                        eprintln!("acceptance_t46: proxy core->client text send failed: {e}");
                        break;
                    }
                }
                Some(Ok(Message::Binary(b))) => {
                    if let Err(e) = client.send(AxumMsg::Binary(b)).await {
                        eprintln!("acceptance_t46: proxy core->client binary send failed: {e}");
                        break;
                    }
                }
                Some(Ok(Message::Ping(p))) => {
                    if let Err(e) = client.send(AxumMsg::Ping(p)).await {
                        eprintln!("acceptance_t46: proxy core->client ping send failed: {e}");
                        break;
                    }
                }
                Some(Ok(Message::Pong(p))) => {
                    if let Err(e) = client.send(AxumMsg::Pong(p)).await {
                        eprintln!("acceptance_t46: proxy core->client pong send failed: {e}");
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) | None => break,
                Some(Ok(Message::Frame(_))) => {}
                Some(Err(e)) => {
                    eprintln!("acceptance_t46: proxy core->client recv failed: {e}");
                    break;
                }
            },
        }
    }
}

async fn latest_text_block_key(client: &mut Client, sid: &str, thread: &str, expected_text: &str) -> String {
    let events = client.ok("thread.read", json!({"session": sid, "thread": thread})).await;
    let list = events.as_array().unwrap();
    let last = list.iter().rev().find(|e| e["type"] == "text").expect("worker thread text event");
    assert_eq!(last["text"].as_str(), Some(expected_text), "latest worker text mismatch: {list:?}");
    format!("text:{}", last["seq"].as_u64().unwrap())
}

/// Acceptance 23 (real mobile App portrait 390x844 & landscape 812x375): <= 2 taps directly to Worker latest reply in visible viewport.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_23_mobile_two_taps_to_worker_latest_reply() {
    let root = TempRoot::new("acc23-mobile");
    let (swarm_dir, state, phone_root) = (root.join("project-swarm"), root.join("state"), root.join("phone"));
    for d in [&swarm_dir, &state, &phone_root] {
        fs::create_dir_all(d).unwrap();
    }
    let core = ChildCore::spawn(&root);
    let mut client = Client::connect(core.port, &core.token).await;

    let main_decl = json!({"id": "m23-stub", "name": "M23 Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--ask", ELY, "--home", root.display().to_string()]});
    let worker_decl = json!({"id": "m23-worker", "name": "M23 Worker", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    for (id, decl) in [("m23-stub", main_decl), ("m23-worker", worker_decl)] {
        client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
        assert_eq!(wait_checked(&mut client, id).await["fit"], "worker");
        client.ok("agents.update", json!({"op": "enable", "id": id, "on": true})).await;
    }

    let flow = json!({
        "name": "m23-swarm",
        "roles": [{"name": "main", "agent": "m23-stub"}, {"name": "reviewer", "agent": "m23-worker"}],
        "prompt": "Use ely ask reviewer.",
        "default": false,
        "builtin": false
    });
    client.ok("workflows.save", json!({"workflow": flow})).await;
    let sw = client.ok("session.create", json!({"dir": swarm_dir, "workflow": "m23-swarm", "goal": false, "text": "`ask reviewer: earlier review 01`"})).await;
    let sw_sid = sw["id"].as_str().unwrap().to_owned();
    reaches(&mut client, &sw_sid, "waiting", Duration::from_secs(30)).await;
    for msg in ["`ask reviewer: earlier review 02`", "`ask reviewer: earlier review 03`", "`ask reviewer: earlier review 04`", "`ask reviewer: latest review 99`"] {
        client.ok("session.send", json!({"session": sw_sid, "text": msg})).await;
        reaches(&mut client, &sw_sid, "waiting", Duration::from_secs(30)).await;
    }
    let latest_key = latest_text_block_key(&mut client, &sw_sid, "reviewer", "stub: latest review 99").await;

    let machine_id = "m-acc23";
    let (hub_url, proxy_task) = start_mobile_hub_proxy(core.port, core.token.clone(), machine_id).await;
    let phone_cfg = ely::home::data_dir(&phone_root);
    fs::create_dir_all(&phone_cfg).unwrap();
    fs::write(
        phone_cfg.join("t46_mobile_acc23.json"),
        serde_json::to_string(&json!({
            "hubUrl": hub_url,
            "token": core.token,
            "machineId": machine_id,
            "swarmSid": sw_sid,
            "workerRole": "reviewer",
            "earlierReply": "stub: earlier review 01",
            "latestReply": "stub: latest review 99",
            "latestBlockKey": latest_key
        }))
        .unwrap(),
    )
    .unwrap();
    run_nsh_mobile(&phone_root, &["test", "src/.e2e/t46_mobile_worker_2taps.test.tsx"], None).await;

    proxy_task.abort();
    drop(client);
    core.kill_now();
}

/// Acceptance 23 (Desktop <= 2 clicks to Worker latest reply) + Acceptance 24 (real native desktop window: windows/macos/linux).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires native display / desktop window host; run explicitly per platform"]
async fn acceptance_23_and_24_desktop_native_target() {
    let target = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    let root = TempRoot::new(&format!("acc24-{target}"));
    let (project, swarm_dir, state) = (root.join("project-p24"), root.join("project-swarm"), root.join("state"));
    for d in [&project, &swarm_dir, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let core = ChildCore::spawn(&root);
    let mut client = Client::connect(core.port, &core.token).await;

    let main_decl = json!({"id": "p24-stub", "name": "P24 Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--ask", ELY, "--home", root.display().to_string()]});
    let worker_decl = json!({"id": "p24-worker", "name": "P24 Worker", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    for (id, decl) in [("p24-stub", main_decl), ("p24-worker", worker_decl)] {
        client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
        assert_eq!(wait_checked(&mut client, id).await["fit"], "worker");
        client.ok("agents.update", json!({"op": "enable", "id": id, "on": true})).await;
    }

    let flow = json!({
        "name": "p24-swarm",
        "roles": [{"name": "main", "agent": "p24-stub"}, {"name": "reviewer", "agent": "p24-worker"}],
        "prompt": "Use ely ask reviewer.",
        "default": false,
        "builtin": false
    });
    client.ok("workflows.save", json!({"workflow": flow})).await;
    let sw = client.ok("session.create", json!({"dir": swarm_dir, "workflow": "p24-swarm", "goal": false, "text": "`ask reviewer: earlier check 01`"})).await;
    let sw_sid = sw["id"].as_str().unwrap().to_owned();
    reaches(&mut client, &sw_sid, "waiting", Duration::from_secs(30)).await;
    client.ok("session.send", json!({"session": sw_sid, "text": "`ask reviewer: latest check 99`"})).await;
    reaches(&mut client, &sw_sid, "waiting", Duration::from_secs(30)).await;
    let latest_key = latest_text_block_key(&mut client, &sw_sid, "reviewer", "stub: latest check 99").await;

    let cfg_dir = ely::home::data_dir(&root);
    fs::write(
        cfg_dir.join("t46_desktop.json"),
        serde_json::to_string(&json!({
            "folder": "project-p24",
            "prompt": format!("hello {target} acc2"),
            "swarmSid": sw_sid,
            "workerRole": "reviewer",
            "earlierReply": "stub: earlier check 01",
            "workerReply": "stub: latest check 99",
            "workerBlockKey": latest_key
        }))
        .unwrap(),
    )
    .unwrap();
    run_nsh_desktop(&root, &["test", "src/.e2e/t46_platform_desktop.test.tsx", "--target", target]).await;

    drop(client);
    core.kill_now();
}

#[cfg(not(target_os = "macos"))]
fn android_adb_target() -> (String, String) {
    let adb_port = std::env::var("ANDROID_ADB_SERVER_PORT").unwrap_or_else(|_| "5039".to_owned());
    let device = std::env::var("ELY_ANDROID_DEVICE").unwrap_or_else(|_| "emulator-5554".to_owned());
    (adb_port, device)
}

#[cfg(not(target_os = "macos"))]
struct AdbReverse {
    adb_port: String,
    device: String,
    port: u16,
}

#[cfg(not(target_os = "macos"))]
impl AdbReverse {
    fn bind(adb_port: &str, device: &str) -> Self {
        for _ in 0..16 {
            let port = free_port();
            let spec = format!("tcp:{port}");
            let out = Command::new("adb")
                .env("ANDROID_ADB_SERVER_PORT", adb_port)
                .args(["-s", device, "reverse", "--no-rebind", &spec, &spec])
                .output()
                .expect("run adb reverse --no-rebind");
            if out.status.success() {
                return Self { adb_port: adb_port.to_owned(), device: device.to_owned(), port };
            }
            let stderr = String::from_utf8_lossy(&out.stderr);
            let low = stderr.to_ascii_lowercase();
            if low.contains("rebind") || low.contains("already") {
                continue;
            }
            panic!("adb -P {adb_port} -s {device} reverse --no-rebind {spec} failed: {stderr}");
        }
        panic!("adb -P {adb_port} -s {device} reverse --no-rebind conflicted on 16 ports");
    }
}

#[cfg(not(target_os = "macos"))]
impl Drop for AdbReverse {
    fn drop(&mut self) {
        let spec = format!("tcp:{}", self.port);
        match Command::new("adb")
            .env("ANDROID_ADB_SERVER_PORT", &self.adb_port)
            .args(["-s", &self.device, "reverse", "--remove", &spec])
            .status()
        {
            Ok(s) if s.success() => {}
            Ok(s) => eprintln!("acceptance_t46: adb -P {} -s {} reverse --remove {spec} exited with {s}", self.adb_port, self.device),
            Err(e) => eprintln!("acceptance_t46: adb -P {} -s {} reverse --remove {spec} failed: {e}", self.adb_port, self.device),
        }
    }
}

/// Acceptance 24 (real Android emulator / iOS simulator via Cloudflare Hub): Acceptance 2 one-turn without Workers.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires Android emulator (default port 5039 / ANDROID_ADB_SERVER_PORT) or booted iOS simulator (macOS)"]
async fn acceptance_24_mobile_native_target_via_cloudflare() {
    let target = if cfg!(target_os = "macos") { "ios" } else { "android" };
    let root = TempRoot::new(&format!("acc24-{target}"));
    let (hub_dir, core_root, phone_root) = (root.join("hub"), root.join("core"), root.join("phone"));
    let (project, state) = (core_root.join("project-m24"), core_root.join("state"));
    for d in [&hub_dir, &project, &state, &phone_root] {
        fs::create_dir_all(d).unwrap();
    }
    let secret = "acc24-mobile-cf-secret-0123456789ab";
    #[cfg(not(target_os = "macos"))]
    let (adb_port, android_device, _reverse, hub_port) = {
        let (adb_port, device) = android_adb_target();
        let rev = AdbReverse::bind(&adb_port, &device);
        let p = rev.port;
        (adb_port, device, rev, p)
    };
    #[cfg(target_os = "macos")]
    let hub_port = free_port();
    let hub = WranglerHub::start_on_port(&hub_dir, secret, hub_port).await;
    let core = ChildCore::spawn(&core_root);
    let mut client = Client::connect(core.port, &core.token).await;

    let decl = json!({"id": "m24-stub", "name": "M24 Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    assert_eq!(wait_checked(&mut client, "m24-stub").await["fit"], "worker");
    client.ok("agents.update", json!({"op": "enable", "id": "m24-stub", "on": true})).await;

    let machine_code = hub.generate_code().await;
    let link_out = Command::new(ELY)
        .args(["link", "cloudflare", &hub.base_url, &machine_code])
        .env("HOME", &core_root)
        .env("USERPROFILE", &core_root)
        .output()
        .expect("run ely link cloudflare");
    assert!(link_out.status.success(), "ely link cloudflare failed: {}", String::from_utf8_lossy(&link_out.stderr));

    // Wait until machine uplink is online on the Hub.
    let link_json: Value = serde_json::from_str(&fs::read_to_string(ely::home::data_dir(&core_root).join("link.json")).unwrap()).unwrap();
    let machine_id = link_json["id"].as_str().unwrap().to_owned();
    let machine_tok = link_json["token"].as_str().unwrap().to_owned();
    let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
    let wait_up = Instant::now();
    loop {
        let machines: Vec<Value> = http
            .get(format!("{}/api/machines", hub.base_url))
            .header("Authorization", format!("Bearer {machine_tok}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if machines.iter().any(|m| m["id"] == machine_id && m["online"] == true) {
            break;
        }
        assert!(wait_up.elapsed() < Duration::from_secs(20), "machine never came online on hub: {machines:?}");
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    let phone_code = hub.generate_code().await;
    let prompt = "Hello phone test";
    let phone_cfg = ely::home::data_dir(&phone_root);
    fs::create_dir_all(&phone_cfg).unwrap();
    fs::write(
        phone_cfg.join("t46_mobile.json"),
        serde_json::to_string(&json!({"hubUrl": hub.base_url, "code": phone_code, "folder": "project-m24", "prompt": prompt})).unwrap(),
    )
    .unwrap();

    #[cfg(target_os = "macos")]
    run_nsh_mobile(&phone_root, &["test", "src/.e2e/t46_platform_mobile.test.tsx", "--target", "ios"], None).await;
    #[cfg(not(target_os = "macos"))]
    run_nsh_mobile(
        &phone_root,
        &["test", "src/.e2e/t46_platform_mobile.test.tsx", "--target", "android", "--device", &android_device],
        Some(&adb_port),
    )
    .await;

    // Verify Acceptance 2 on Core: 1 turn, no Workers, status waiting, exact 4 events.
    let sessions = client.ok("sessions.list", Value::Null).await;
    let s = sessions.as_array().unwrap().iter().find(|s| s["title"] == prompt).expect("mobile-created session on Core");
    assert_eq!(s["status"], "waiting");
    assert_eq!(s["goal"], false);
    assert!(s["workflow"].is_null());
    assert_eq!(s["workers"].as_array().map_or(0, Vec::len), 0);
    let events = client.ok("thread.read", json!({"session": s["id"], "thread": "main"})).await;
    let summary: Vec<String> = events
        .as_array()
        .unwrap()
        .iter()
        .map(|e| match e["type"].as_str().unwrap() {
            "user" => format!("user:{}", e["text"].as_str().unwrap()),
            "status" => format!("status:{}", e["status"].as_str().unwrap()),
            "text" => format!("text:{}", e["text"].as_str().unwrap()),
            other => other.to_owned(),
        })
        .collect();
    assert_eq!(summary, [format!("user:{prompt}"), "status:running".into(), format!("text:stub: {prompt}"), "usage".into(), "status:waiting".into()]);

    drop(client);
    core.kill_now();
    hub.stop_now();
}

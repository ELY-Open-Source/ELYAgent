mod common;

use std::ffi::OsString;
use std::fs::{self, File};
use std::net::{Ipv4Addr, TcpListener as StdTcpListener};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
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
            if std::thread::panicking() {
                eprintln!("acceptance_t45: failed to remove {}: {e}", self.0.display());
            } else {
                panic!("acceptance_t45: failed to remove {}: {e}", self.0.display());
            }
        }
    }
}

fn open_lock(path: &Path) -> std::io::Result<File> {
    File::options().read(true).write(true).create(true).truncate(false).open(path)
}

fn free_port() -> u16 {
    let listener = StdTcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind ephemeral port");
    listener.local_addr().unwrap().port()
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
            .args(["--exact", "serve_t45_helper", "--ignored", "--nocapture"])
            .env("ELY_T45_ROOT", root)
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
                let live_path = data.join("core.live.lock");
                if let Ok(live) = open_lock(&live_path)
                    && matches!(live.try_lock_shared(), Err(fs::TryLockError::WouldBlock))
                {
                    guard.port = p as u16;
                    guard.token = t.to_owned();
                    return guard;
                }
            }
            if let Some(status) = guard.child.try_wait().unwrap() {
                guard.exited = true;
                panic!("child core exited early with {status}");
            }
            assert!(start.elapsed() < Duration::from_secs(20), "child core did not write core.json & core.live.lock");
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
                eprintln!("acceptance_t45: {e}");
            } else {
                panic!("acceptance_t45: {e}");
            }
        }
    }
}

#[test]
#[ignore = "internal child-process helper invoked by acceptance_t45"]
fn serve_t45_helper() {
    let Some(root) = std::env::var_os("ELY_T45_ROOT").map(PathBuf::from) else { return };
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random test token");
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let data = ely::home::data_dir(&root);
    fs::create_dir_all(&data).unwrap();
    let lock_file = open_lock(&data.join("core.lock")).expect("open core.lock");
    lock_file.lock().expect("lock core.lock");
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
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
        res.expect("serve_t45_helper axum::serve failed");
    });
}

/// Spawns a child in its own process tree (Windows Job Object / Unix process group) and kills the whole tree before reaping the leader.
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
            const CREATE_SUSPENDED: u32 = 0x0000_0004;
            cmd.creation_flags(CREATE_SUSPENDED);
            let mut child = cmd.spawn().expect("spawn suspended process tree");
            let job = match ely::job::adopt(child.as_raw_handle(), child.id()) {
                Ok(j) => j,
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("adopt process tree into job object failed: {e}");
                }
            };
            Self { child, job: Some(job), exited: false }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
            let child = cmd.spawn().expect("spawn process group");
            Self { child, exited: false }
        }
    }

    fn stop(&mut self) -> Result<(), String> {
        if self.exited {
            return Ok(());
        }
        #[cfg(windows)]
        {
            drop(self.job.take());
            self.child.wait().map_err(|e| format!("wait process tree leader: {e}"))?;
            self.exited = true;
            Ok(())
        }
        #[cfg(unix)]
        {
            let pgid = self.child.id() as libc::pid_t;
            // Signal the whole group BEFORE reaping the leader so PGID stays pinned and cannot be reused.
            let rc = unsafe { libc::killpg(pgid, libc::SIGKILL) };
            if rc == 0 {
                self.child.wait().map_err(|e| format!("wait process group leader: {e}"))?;
                self.exited = true;
                return Ok(());
            }
            let err = std::io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::ESRCH) => {
                    self.child.wait().map_err(|e| format!("wait process group leader: {e}"))?;
                    self.exited = true;
                    Ok(())
                }
                Some(libc::EPERM) => {
                    // macOS returns EPERM when only a zombie leader remains in the group; reap it then confirm group is empty.
                    self.child.wait().map_err(|e| format!("wait zombie leader: {e}"))?;
                    self.exited = true;
                    let probe = unsafe { libc::killpg(pgid, 0) };
                    if probe != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                        Ok(())
                    } else {
                        Err(format!("killpg({pgid}, SIGKILL) returned EPERM and process group still exists"))
                    }
                }
                _ => {
                    let _ = self.child.wait();
                    self.exited = true;
                    Err(format!("killpg({pgid}, SIGKILL) failed: {err}"))
                }
            }
        }
    }
}

impl Drop for ManagedTree {
    fn drop(&mut self) {
        if let Err(e) = self.stop() {
            eprintln!("acceptance_t45: ManagedTree cleanup failed: {e}");
        }
    }
}

struct WranglerHub {
    tree: ManagedTree,
    base_url: String,
    secret: String,
}

impl WranglerHub {
    async fn start(persist_dir: &Path, secret: &str) -> Self {
        fs::create_dir_all(persist_dir).unwrap();
        let persist_clean = PathBuf::from(persist_dir.to_str().unwrap().trim_start_matches(r"\\?\"));
        let hub_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../hub-cloudflare");
        let wrangler = hub_dir.join("node_modules/wrangler/bin/wrangler.js");
        let port = free_port();
        let inspector_port = free_port();
        let mut cmd = Command::new("node");
        cmd.arg(&wrangler)
            .args(["dev", "--local", "--ip", "127.0.0.1", "--port", &port.to_string(), "--inspector-port", &inspector_port.to_string(), "--persist-to"])
            .arg(&persist_clean)
            .args(["--log-level", "log", "--var", &format!("HUB_SECRET:{secret}")])
            .current_dir(&hub_dir)
            .envs([
                ("CI", "1"),
                ("WRANGLER_SEND_METRICS", "false"),
            ])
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
        let code = &html[start..start + 8];
        assert_eq!(code.len(), 8);
        code.to_owned()
    }

    async fn find_single_device_id(&self) -> String {
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build().unwrap();
        let res = http
            .get(format!("{}/", self.base_url))
            .header("Authorization", format!("Bearer {}", self.secret))
            .send()
            .await
            .expect("GET / admin page");
        assert_eq!(res.status(), 200);
        let html = res.text().await.unwrap();
        let kind_marker = "\" data-kind=\"device\"";
        let end = html.find(kind_marker).expect("paired device row in hub admin page");
        let id_marker = "data-id=\"";
        let start = html[..end].rfind(id_marker).expect("data-id before data-kind=device") + id_marker.len();
        html[start..end].to_owned()
    }

    async fn revoke(&self, id: &str) {
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build().unwrap();
        let res = http
            .post(format!("{}/", self.base_url))
            .header("Authorization", format!("Bearer {}", self.secret))
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(format!("action=revoke&id={id}"))
            .send()
            .await
            .expect("POST / action=revoke");
        assert_eq!(res.status(), 200);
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

fn spawn_nsh_e2e(root: &Path, test_file: &str, copy_core_guard: bool) -> tokio::process::Child {
    let cfg = ely::home::data_dir(root);
    if copy_core_guard {
        fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(home.join(".cargo"), PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(home.join(".rustup"), PathBuf::from);
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new("nsh");
    nsh.args(["test", test_file]).current_dir(app).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    for (key, _) in std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR")) {
        nsh.env_remove(key);
    }
    let home_dir = root.to_str().unwrap().trim_start_matches(r"\\?\");
    nsh.env("HOME", home_dir)
        .env("USERPROFILE", home_dir)
        .env("CARGO_HOME", cargo)
        .env("RUSTUP_HOME", rustup)
        .spawn()
        .expect("spawn nsh test")
}

async fn run_nsh_e2e(root: &Path, test_file: &str, copy_core_guard: bool) {
    let run = spawn_nsh_e2e(root, test_file, copy_core_guard).wait_with_output().await.unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh test {test_file} failed:\n{out}");
}

fn run_ely_link_cloudflare(root: &Path, hub_url: &str, code: &str) -> String {
    let out = Command::new(ELY)
        .args(["link", "cloudflare", hub_url, code])
        .env("HOME", root)
        .env("USERPROFILE", root)
        .output()
        .expect("run ely link cloudflare");
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    assert!(out.status.success(), "ely link cloudflare failed: stdout={stdout} stderr={stderr}");
    stdout
}

/// Copies bytes one-way between two TCP stream halves using only `tokio::net`, returning `Ok(())` on normal EOF and `Err` on unexpected I/O failure.
async fn pump(src: &TcpStream, dst: &TcpStream) -> std::io::Result<()> {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        src.readable().await?;
        let n = match src.try_read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
            Err(e) => return Err(e),
        };
        let mut off = 0;
        while off < n {
            dst.writable().await?;
            match dst.try_write(&buf[off..n]) {
                Ok(0) => return Ok(()),
                Ok(w) => off += w,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(e) => return Err(e),
            }
        }
    }
}

fn is_expected_close(e: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::BrokenPipe | ErrorKind::UnexpectedEof)
}

struct CuttableProxy {
    port: u16,
    gate: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    cut_tx: watch::Sender<u64>,
    errors: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl CuttableProxy {
    async fn start(upstream_port: u16) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let gate = Arc::new(AtomicBool::new(true));
        let stopped = Arc::new(AtomicBool::new(false));
        let (cut_tx, _cut_rx) = watch::channel(0u64);
        let errors = Arc::new(Mutex::new(Vec::new()));
        let gate_bg = gate.clone();
        let stopped_bg = stopped.clone();
        let cut_bg = cut_tx.clone();
        let errors_bg = errors.clone();
        let task = tokio::spawn(async move {
            loop {
                let (client, _) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(e) => {
                        if !stopped_bg.load(Ordering::Acquire) {
                            let msg = format!("proxy accept failed: {e}");
                            eprintln!("acceptance_t45: {msg}");
                            errors_bg.lock().unwrap().push(msg);
                        }
                        break;
                    }
                };
                if !gate_bg.load(Ordering::Acquire) {
                    drop(client);
                    continue;
                }
                let mut rx = cut_bg.subscribe();
                let gate_conn = gate_bg.clone();
                let stopped_conn = stopped_bg.clone();
                let errors_conn = errors_bg.clone();
                tokio::spawn(async move {
                    let upstream = match TcpStream::connect((Ipv4Addr::LOCALHOST, upstream_port)).await {
                        Ok(s) => s,
                        Err(e) => {
                            let msg = format!("proxy connect upstream 127.0.0.1:{upstream_port} failed: {e}");
                            eprintln!("acceptance_t45: {msg}");
                            errors_conn.lock().unwrap().push(msg);
                            return;
                        }
                    };
                    let client = Arc::new(client);
                    let upstream = Arc::new(upstream);
                    let res = tokio::select! {
                        r = pump(&client, &upstream) => Some(("client->upstream", r)),
                        r = pump(&upstream, &client) => Some(("upstream->client", r)),
                        _ = rx.changed() => None,
                    };
                    if let Some((dir, Err(e))) = res
                        && gate_conn.load(Ordering::Acquire)
                        && !stopped_conn.load(Ordering::Acquire)
                        && !is_expected_close(&e)
                    {
                        let msg = format!("proxy {dir} failed: {e}");
                        eprintln!("acceptance_t45: {msg}");
                        errors_conn.lock().unwrap().push(msg);
                    }
                });
            }
        });
        Self { port, gate, stopped, cut_tx, errors, task }
    }

    fn cut(&self) {
        self.gate.store(false, Ordering::Release);
        let next = *self.cut_tx.borrow() + 1;
        let _ = self.cut_tx.send(next);
    }

    fn restore(&self) {
        self.gate.store(true, Ordering::Release);
    }

    fn assert_no_errors(&self) {
        let errs = self.errors.lock().unwrap();
        assert!(errs.is_empty(), "CuttableProxy recorded unexpected errors: {errs:?}");
    }
}

impl Drop for CuttableProxy {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.cut();
        self.task.abort();
    }
}

/// Acceptance 17 & 2: zero-setup desktop App connects to local Core automatically and runs one Composer turn with no toggles.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_17_desktop_zero_setup_via_ui_composer() {
    let root = TempRoot::new("acc17-zero");
    let (project, state, git_bin) = (root.join("project-zero"), root.join("state"), root.join("git-bin"));
    for d in [&project, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let core = ChildCore::spawn(&root, git_only_path(&git_bin));
    let mut client = Client::connect(core.port, &core.token).await;
    let decl = json!({"id": "zero-stub", "name": "Zero Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    assert_eq!(wait_checked(&mut client, "zero-stub").await["fit"], "worker");
    client.ok("agents.update", json!({"op": "enable", "id": "zero-stub", "on": true})).await;
    assert!(!ely::home::data_dir(&root).join("link.json").exists(), "zero-setup test must not have link.json");

    run_nsh_e2e(&root, "src/.e2e/t45_zero_setup.test.tsx", true).await;

    drop(client);
    core.kill_now();
}

/// Acceptance 18 (Cloudflare 2 machines + 1 phone) & Acceptance 19 (unpaired/revoked/loopback auth & <= 5s phone disconnect).
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_18_and_19_cloudflare_two_machines_and_one_phone() {
    let root = TempRoot::new("acc18-cf");
    let (hub_dir, root_a, root_b, root_phone, git_bin) = (
        root.join("hub"),
        root.join("machine-a"),
        root.join("machine-b"),
        root.join("phone"),
        root.join("git-bin"),
    );
    let (proj_a, proj_b, state_a, state_b) =
        (root_a.join("proj-a"), root_b.join("proj-b"), root_a.join("state"), root_b.join("state"));
    for d in [&hub_dir, &proj_a, &proj_b, &state_a, &state_b, &root_phone] {
        fs::create_dir_all(d).unwrap();
    }
    let git_path = git_only_path(&git_bin);
    let secret = "acc18-cf-hub-secret-0123456789abcdef";
    let hub = WranglerHub::start(&hub_dir, secret).await;

    let core_a = ChildCore::spawn(&root_a, git_path.clone());
    let core_b = ChildCore::spawn(&root_b, git_path);

    let mut cli_a = Client::connect(core_a.port, &core_a.token).await;
    let mut cli_b = Client::connect(core_b.port, &core_b.token).await;
    for (cli, state) in [(&mut cli_a, &state_a), (&mut cli_b, &state_b)] {
        let decl = json!({"id": "slow-stub", "name": "Slow Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--slow", "10", "--ack"]});
        cli.ok("agents.update", json!({"op": "add", "decl": decl})).await;
        assert_eq!(wait_checked(cli, "slow-stub").await["fit"], "worker");
        cli.ok("agents.update", json!({"op": "enable", "id": "slow-stub", "on": true})).await;
    }

    // Pair both live Core processes via real `ely link cloudflare` CLI.
    let code_a = hub.generate_code().await;
    let code_b = hub.generate_code().await;
    let out_a = run_ely_link_cloudflare(&root_a, &hub.base_url, &code_a);
    let out_b = run_ely_link_cloudflare(&root_b, &hub.base_url, &code_b);
    assert!(out_a.contains(&hub.base_url), "unexpected ely link output A: {out_a}");
    assert!(out_b.contains(&hub.base_url), "unexpected ely link output B: {out_b}");

    let link_a: Value = serde_json::from_str(&fs::read_to_string(ely::home::data_dir(&root_a).join("link.json")).unwrap()).unwrap();
    let link_b: Value = serde_json::from_str(&fs::read_to_string(ely::home::data_dir(&root_b).join("link.json")).unwrap()).unwrap();
    let machine_a_id = link_a["id"].as_str().unwrap().to_owned();
    let machine_b_id = link_b["id"].as_str().unwrap().to_owned();
    assert_ne!(machine_a_id, machine_b_id);

    // Wait until Machine A sees Machine B online in its merged `/api/machines` directory.
    let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
    let start = Instant::now();
    loop {
        let res = http
            .get(format!("http://127.0.0.1:{}/api/machines", core_a.port))
            .header("Authorization", format!("Bearer {}", core_a.token))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let machines: Vec<Value> = res.json().await.unwrap();
        let has_local = machines.iter().any(|m| m["id"] == "local" && m["online"] == true);
        let has_b = machines.iter().any(|m| m["id"] == machine_b_id && m["online"] == true);
        if has_local && has_b {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(20), "Machine B never came online via hub: {machines:?}");
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    // Acceptance 19 spot-check: unpaired hub request and unauthenticated loopback requests both get 401.
    assert_eq!(http.get(format!("{}/api/machines", hub.base_url)).send().await.unwrap().status(), 401);
    assert_eq!(http.get(format!("http://127.0.0.1:{}/api/machines", core_a.port)).send().await.unwrap().status(), 401);

    // Create one session on Machine A and one on Machine B.
    let s_a = cli_a.ok("session.create", json!({"dir": proj_a, "agent": "slow-stub", "text": "init on machine A", "goal": false})).await;
    let s_b = cli_b.ok("session.create", json!({"dir": proj_b, "agent": "slow-stub", "text": "init on machine B", "goal": false})).await;
    let sid_a = s_a["id"].as_str().unwrap().to_owned();
    let sid_b = s_b["id"].as_str().unwrap().to_owned();
    reaches(&mut cli_a, &sid_a, "waiting", Duration::from_secs(20)).await;
    reaches(&mut cli_b, &sid_b, "waiting", Duration::from_secs(20)).await;

    // Desktop UI on Machine A: sees both sessions, stops & sends on Machine B and Machine A.
    fs::write(
        ely::home::data_dir(&root_a).join("t45_desktop.json"),
        serde_json::to_string(&json!({"machineBId": machine_b_id, "sidA": sid_a, "sidB": sid_b})).unwrap(),
    )
    .unwrap();
    run_nsh_e2e(&root_a, "src/.e2e/t45_cloudflare_desktop.test.tsx", true).await;

    // Mobile UI: pairs via Cloudflare onboarding, checks Tailscale has no URL field, sees both machines, stops & sends on both, and revokes <= 5s.
    let code_phone = hub.generate_code().await;
    let phone_cfg_dir = ely::home::data_dir(&root_phone);
    fs::create_dir_all(&phone_cfg_dir).unwrap();
    fs::write(
        phone_cfg_dir.join("t45_mobile.json"),
        serde_json::to_string(&json!({
            "hubUrl": hub.base_url,
            "code": code_phone,
            "machineAId": machine_a_id,
            "machineBId": machine_b_id,
            "sidA": sid_a,
            "sidB": sid_b
        }))
        .unwrap(),
    )
    .unwrap();
    let mobile_nsh = spawn_nsh_e2e(&root_phone, "src/.e2e/t45_cloudflare_mobile.test.tsx", false);

    // Wait until Mobile finishes sending `phone live B` on Machine B, then revoke the phone device on the Hub and time disconnect <= 5s.
    let wait_phone = Instant::now();
    loop {
        let evs = cli_b.ok("thread.read", json!({"session": sid_b, "thread": "main"})).await;
        let arr = evs.as_array().unwrap();
        let done = arr.iter().any(|e| e["type"] == "text" && e["text"].as_str().is_some_and(|t| t.contains("stub: phone live B")))
            && arr.last().is_some_and(|e| e["type"] == "status" && e["status"] == "waiting");
        if done {
            break;
        }
        assert!(wait_phone.elapsed() < Duration::from_secs(60), "mobile never completed `phone live B`");
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    tokio::time::sleep(Duration::from_millis(800)).await;
    let phone_id = hub.find_single_device_id().await;
    let revoked_at = Instant::now();
    hub.revoke(&phone_id).await;

    let mobile_run = mobile_nsh.wait_with_output().await.unwrap();
    let revoke_elapsed = revoked_at.elapsed();
    let mobile_out = format!("{}{}", String::from_utf8_lossy(&mobile_run.stdout), String::from_utf8_lossy(&mobile_run.stderr));
    assert!(mobile_run.status.success(), "nsh test t45_cloudflare_mobile failed:\n{mobile_out}");
    assert!(
        revoke_elapsed <= Duration::from_secs(5),
        "mobile UI revocation took {:?} (> 5s)",
        revoke_elapsed
    );
    eprintln!("acceptance 18/19: phone UI disconnected on revoke in {:?}", revoke_elapsed);

    // Verify both machines recorded the exact 5-turn structure: init, desktop stop (started -> waiting, no final reply), desktop live, phone stop (started -> waiting, no final reply), phone live.
    for (cli, sid, init_p, d_stop, d_live, p_stop, p_live) in [
        (&mut cli_a, &sid_a, "init on machine A", "SLOW desktop stop A", "desktop live A", "SLOW phone stop A", "phone live A"),
        (&mut cli_b, &sid_b, "init on machine B", "SLOW desktop stop B", "desktop live B", "SLOW phone stop B", "phone live B"),
    ] {
        let events = cli.ok("thread.read", json!({"session": sid, "thread": "main"})).await;
        let arr = events.as_array().unwrap();
        let summary: Vec<String> = arr
            .iter()
            .map(|e| match e["type"].as_str().unwrap() {
                "user" => format!("user:{}", e["text"].as_str().unwrap()),
                "status" => format!("status:{}", e["status"].as_str().unwrap()),
                "text" => format!("text:{}", e["text"].as_str().unwrap()),
                other => other.to_owned(),
            })
            .collect();
        let mut expected = Vec::with_capacity(26);
        for (prompt, completed) in [(init_p, true), (d_stop, false), (d_live, true), (p_stop, false), (p_live, true)] {
            expected.push(format!("user:{prompt}"));
            expected.push("status:running".to_owned());
            expected.push("text:stub: started".to_owned());
            if completed {
                expected.extend([format!("text:stub: {prompt}"), "usage".to_owned()]);
            }
            expected.push("status:waiting".to_owned());
        }
        assert_eq!(summary, expected, "unexpected event sequence for session {sid}: {summary:#?}");
    }

    drop(cli_a);
    drop(cli_b);
    core_a.kill_now();
    core_b.kill_now();
    hub.stop_now();
}

/// Verifies `ManagedTree::stop` kills surviving children holding a port even after the leader exits (and handles zombie-only group on macOS).
#[test]
fn process_tree_cleanup_kills_surviving_child_after_leader_exits() {
    // Case 1: leader spawns a child holding a TCP port in the same job/group, then leader exits immediately.
    let port = free_port();
    let child_js = format!("require('net').createServer().listen({port},'127.0.0.1');setInterval(()=>{{}},60000);");
    let leader_js = format!(
        "const cp=require('child_process'),net=require('net');\
         const c=cp.spawn(process.execPath,['-e',process.env.ELY_CHILD_JS],{{detached:process.platform==='win32',stdio:['ignore','ignore','inherit']}});\
         c.on('error',e=>{{console.error(e);process.exit(2);}});c.unref();\
         const poll=()=>{{const s=net.connect({port},'127.0.0.1',()=>{{s.destroy();process.exit(0);}});s.on('error',()=>setTimeout(poll,50));}};\
         poll();"
    );
    let mut cmd = Command::new("node");
    cmd.args(["-e", &leader_js]).env("ELY_CHILD_JS", &child_js).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit());
    let mut tree = ManagedTree::spawn(cmd);
    let wait_bind = Instant::now();
    while std::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_err() {
        assert!(wait_bind.elapsed() < Duration::from_secs(10), "child never bound port {port}");
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_millis(250));
    tree.stop().unwrap();
    let wait_free = Instant::now();
    loop {
        if StdTcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok() {
            break;
        }
        assert!(wait_free.elapsed() < Duration::from_secs(5), "port {port} still held after ManagedTree::stop");
        std::thread::sleep(Duration::from_millis(50));
    }

    // Case 2: leader exits immediately with zero children (exercises macOS EPERM zombie-only group path).
    let mut solo = Command::new("node");
    solo.args(["-e", ""]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit());
    let mut solo_tree = ManagedTree::spawn(solo);
    std::thread::sleep(Duration::from_millis(250));
    solo_tree.stop().unwrap();
}

/// Acceptance 21: cut frontend network for 61 real seconds while Core runs 3 turns; verify automatic reconnect with zero duplicates or gaps.
#[tokio::test(flavor = "multi_thread")]
async fn acceptance_21_real_60s_disconnect_and_reconnect() {
    let root = TempRoot::new("acc21-60s");
    let (project, state, git_bin) = (root.join("proj-21"), root.join("state"), root.join("git-bin"));
    for d in [&project, &state] {
        fs::create_dir_all(d).unwrap();
    }
    let core = ChildCore::spawn(&root, git_only_path(&git_bin));
    let mut direct = Client::connect(core.port, &core.token).await;

    let decl = json!({"id": "plain-stub", "name": "Plain Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    direct.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    assert_eq!(wait_checked(&mut direct, "plain-stub").await["fit"], "worker");
    direct.ok("agents.update", json!({"op": "enable", "id": "plain-stub", "on": true})).await;

    let created = direct
        .ok("session.create", json!({"dir": project, "agent": "plain-stub", "text": "before-outage-1", "goal": false}))
        .await;
    let sid = created["id"].as_str().unwrap().to_owned();
    reaches(&mut direct, &sid, "waiting", Duration::from_secs(20)).await;

    // Route frontend through a cuttable TCP proxy instead of direct Core port.
    let proxy = CuttableProxy::start(core.port).await;
    let cfg_dir = ely::home::data_dir(&root);
    let proxied = serde_json::to_string(&json!({"port": proxy.port, "token": core.token})).unwrap();
    fs::write(cfg_dir.join("core.json"), &proxied).unwrap();
    fs::write(cfg_dir.join("e2e.json"), &proxied).unwrap();
    fs::write(cfg_dir.join("t45_reconnect.json"), serde_json::to_string(&json!({"sid": sid})).unwrap()).unwrap();

    let nsh = spawn_nsh_e2e(&root, "src/.e2e/t45_reconnect.test.tsx", false);

    // Wait until frontend sends `trigger-outage` and Core finishes that turn.
    let wait_trigger = Instant::now();
    loop {
        let evs = direct.ok("thread.read", json!({"session": sid, "thread": "main"})).await;
        let arr = evs.as_array().unwrap();
        let done = arr.iter().any(|e| e["type"] == "text" && e["text"] == "stub: trigger-outage")
            && arr.last().is_some_and(|e| e["type"] == "status" && e["status"] == "waiting");
        if done {
            break;
        }
        assert!(wait_trigger.elapsed() < Duration::from_secs(45), "frontend never sent trigger-outage");
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    tokio::time::sleep(Duration::from_millis(800)).await;

    // Cut the proxy for a real >= 61 second network outage while Core executes 3 turns.
    let cut_at = Instant::now();
    proxy.cut();
    for msg in ["during-outage-1", "during-outage-2", "during-outage-3"] {
        direct.ok("session.send", json!({"session": sid, "text": msg})).await;
        reaches(&mut direct, &sid, "waiting", Duration::from_secs(20)).await;
    }
    let min_outage = Duration::from_secs(61);
    if let Some(rem) = min_outage.checked_sub(cut_at.elapsed()) {
        tokio::time::sleep(rem).await;
    }
    assert!(cut_at.elapsed() >= Duration::from_secs(60));
    proxy.restore();

    // Wait for frontend E2E to reconnect, backfill all 3 outage turns, run `after-reconnect`, and verify zero duplicates/gaps.
    let run = nsh.wait_with_output().await.unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "nsh test t45_reconnect failed:\n{out}");

    // Also verify on-disk main thread has contiguous 1..=N sequence numbers and exact 6 turns (30 events).
    let disk_events = ely::store::read(&cfg_dir.join("sessions").join(&sid).join("main.jsonl"), 0, 200).unwrap();
    assert_eq!(disk_events.len(), 30, "expected 6 turns x 5 events = 30 events, got {}", disk_events.len());
    for (i, ev) in disk_events.iter().enumerate() {
        assert_eq!(ev.seq, (i as u64) + 1);
    }
    proxy.assert_no_errors();

    drop(direct);
    drop(proxy);
    core.kill_now();
}

//! Supervision, HTTP control, and CLI flow for the bundled Go `ely-tailnet` tsnet helper.

use std::fs::{self, TryLockError};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, bail};
use reqwest::header::AUTHORIZATION;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::watch;
use tokio::time::{Instant, interval, sleep, timeout};
use tracing::{debug, info, warn};

use crate::link::{SavedLink, live_link_set_call, lock, open_lock, wait_backoff};
use crate::protocol::{Call, ErrorKind, Failure, LinkChoice};
use crate::server::Core;
use crate::{home, text};

pub(crate) const HELPER_START_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const HELPER_LOGIN_TIMEOUT: Duration = Duration::from_secs(16);
const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const STATUS_POLL_INTERVAL: Duration = Duration::from_secs(1);
const OFFLINE_LOGIN_WAIT: Duration = Duration::from_secs(300);
const HELPER_NAME: &str = if cfg!(windows) { "ely-tailnet.exe" } else { "ely-tailnet" };

#[derive(Serialize)]
struct HelperConfig<'a> {
    dir: &'a Path,
    hostname: &'a str,
    core_port: u16,
    helper_token: &'a str,
    control_url: &'a str,
    auth_key: &'a str,
    port: u16,
}

#[derive(Deserialize)]
struct HelperReady {
    port: u16,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct HelperStatus {
    pub(crate) online: bool,
    pub(crate) expired: bool,
    #[serde(default)]
    pub(crate) login: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct HelperLoginReply {
    pub(crate) login: Option<String>,
    #[serde(default)]
    pub(crate) user: String,
    pub(crate) online: bool,
}

/// Shared state for one Tailscale activation, matched by thin-pointer identity on `online`.
#[derive(Clone)]
pub(crate) struct TailscaleRuntime {
    pub(crate) online: Arc<AtomicBool>,
    pub(crate) expired: Arc<AtomicBool>,
    pub(crate) login: Arc<Mutex<String>>,
    pub(crate) helper_token: Arc<Mutex<Option<String>>>,
    pub(crate) helper_port: Arc<AtomicU16>,
}

impl TailscaleRuntime {
    pub(crate) fn new() -> Self {
        Self {
            online: Arc::new(AtomicBool::new(false)),
            expired: Arc::new(AtomicBool::new(false)),
            login: Arc::new(Mutex::new(String::new())),
            helper_token: Arc::new(Mutex::new(None)),
            helper_port: Arc::new(AtomicU16::new(0)),
        }
    }
}

/// Resolves the `ely-tailnet` binary: `ELY_TAILNET_BIN`, sibling of `ely`, then PATH.
pub fn helper_binary() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("ELY_TAILNET_BIN")
        && !raw.is_empty()
    {
        let p = PathBuf::from(raw);
        return p.is_file().then_some(p);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(HELPER_NAME);
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    which::which("ely-tailnet").ok().filter(|p| p.is_file())
}

fn generate_helper_token() -> anyhow::Result<String> {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|e| anyhow::anyhow!("generate helper token: {e}"))?;
    Ok(raw.iter().map(|b| format!("{b:02x}")).collect())
}

fn helper_port_env() -> u16 {
    std::env::var("ELY_TAILNET_PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(0)
}

pub(crate) struct RunningHelper {
    child: Child,
    stdin: Option<ChildStdin>,
    pub(crate) port: u16,
    pub(crate) token: String,
}

impl RunningHelper {
    pub(crate) async fn shutdown(mut self) {
        drop(self.stdin.take());
        match timeout(Duration::from_secs(2), self.child.wait()).await {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => debug!(error = %e, "waiting on ely-tailnet exit failed"),
            Err(_) => {
                if let Err(e) = self.child.kill().await {
                    debug!(error = %e, "killing ely-tailnet failed");
                }
                let _ = self.child.wait().await;
            }
        }
    }
}

pub(crate) async fn spawn_helper(bin: &Path, state_dir: &Path, hostname: &str, core_port: u16) -> anyhow::Result<RunningHelper> {
    #[cfg(windows)]
    crate::job::contain().map_err(anyhow::Error::msg)?;
    let token = generate_helper_token()?;
    let control_url = std::env::var("ELY_TAILSCALE_CONTROL_URL").unwrap_or_default();
    let auth_key = std::env::var("TS_AUTHKEY").unwrap_or_default();
    let cfg = HelperConfig {
        dir: state_dir,
        hostname,
        core_port,
        helper_token: &token,
        control_url: &control_url,
        auth_key: &auth_key,
        port: helper_port_env(),
    };
    let mut line = serde_json::to_string(&cfg)?;
    line.push('\n');

    let mut cmd = Command::new(bin);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().with_context(|| format!("spawn {}", bin.display()))?;
    let mut stdin = child.stdin.take().context("missing ely-tailnet stdin")?;
    let stdout = child.stdout.take().context("missing ely-tailnet stdout")?;
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                info!(target: "tailnet", "{}", redact_urls(&l));
            }
        });
    }

    stdin.write_all(line.as_bytes()).await.context("write config to ely-tailnet")?;
    stdin.flush().await.context("flush config to ely-tailnet")?;

    let mut reader = BufReader::new(stdout);
    let mut ready_line = String::new();
    let n = match timeout(HELPER_START_TIMEOUT, reader.read_line(&mut ready_line)).await {
        Ok(Ok(n)) => n,
        Ok(Err(e)) => {
            let _ = child.kill().await;
            return Err(anyhow::Error::new(e).context("read ely-tailnet ready line"));
        }
        Err(_) => {
            let _ = child.kill().await;
            bail!("timed out waiting for ely-tailnet to start");
        }
    };
    if n == 0 {
        let status = child.wait().await.ok();
        bail!("ely-tailnet exited before ready ({status:?})");
    }
    let ready: HelperReady = serde_json::from_str(ready_line.trim()).with_context(|| format!("invalid ely-tailnet ready line: {ready_line:?}"))?;
    if ready.port == 0 {
        let _ = child.kill().await;
        bail!("ely-tailnet reported invalid port 0");
    }
    tokio::spawn(async move {
        let mut sink = String::new();
        while reader.read_line(&mut sink).await.is_ok_and(|k| k > 0) {
            sink.clear();
        }
    });
    Ok(RunningHelper { child, stdin: Some(stdin), port: ready.port, token })
}

fn redact_urls(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    let mut rest = msg;
    while let Some(idx) = match (rest.to_ascii_lowercase().find("https://"), rest.to_ascii_lowercase().find("http://")) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    } {
        out.push_str(&rest[..idx]);
        out.push_str("<redacted-url>");
        let after = &rest[idx..];
        let end = after.find(char::is_whitespace).unwrap_or(after.len());
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn build_http(req_timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(req_timeout)
        .timeout(req_timeout)
        .build()
        .map_err(|e| e.to_string())
}

async fn fetch_status(http: &reqwest::Client, port: u16, token: &str) -> Result<HelperStatus, String> {
    let url = format!("http://127.0.0.1:{port}/status");
    let res = http
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status()));
    }
    res.json::<HelperStatus>().await.map_err(|e| e.to_string())
}

pub(crate) async fn request_helper_login(port: u16, token: &str) -> Result<HelperLoginReply, Failure> {
    let http = build_http(HELPER_LOGIN_TIMEOUT).map_err(|e| Failure { kind: ErrorKind::Upstream, message: text::ERR_TAILNET_START.replace("{error}", &e) })?;
    let url = format!("http://127.0.0.1:{port}/login");
    let res = http
        .post(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| Failure { kind: ErrorKind::Upstream, message: text::ERR_TAILNET_START.replace("{error}", &e.to_string()) })?;
    if !res.status().is_success() {
        let detail = res.text().await.unwrap_or_default();
        return Err(Failure { kind: ErrorKind::Upstream, message: text::ERR_TAILNET_START.replace("{error}", detail.trim()) });
    }
    res.json::<HelperLoginReply>()
        .await
        .map_err(|e| Failure { kind: ErrorKind::Upstream, message: text::ERR_TAILNET_START.replace("{error}", &e.to_string()) })
}

pub(crate) struct Supervisor {
    pub(crate) core: Arc<Core>,
    pub(crate) dir: PathBuf,
    pub(crate) hostname: String,
    pub(crate) bin: PathBuf,
    pub(crate) rt: TailscaleRuntime,
    pub(crate) initial: Option<RunningHelper>,
    pub(crate) stop_rx: watch::Receiver<bool>,
}

/// Supervises the `ely-tailnet` helper process, syncing its online/expired/login state into Core and restarting on crash.
pub(crate) async fn run_tailnet(mut sup: Supervisor) {
    let state_dir = sup.dir.join("tailnet");
    let http = match build_http(STATUS_POLL_INTERVAL) {
        Ok(c) => c,
        Err(e) => {
            warn!(error = %e, "cannot build HTTP client for ely-tailnet");
            if let Some(h) = sup.initial.take() {
                h.shutdown().await;
            }
            sup.core.clear_tailscale_runtime(&sup.rt);
            return;
        }
    };
    let mut attempt = 0usize;
    loop {
        if *sup.stop_rx.borrow() {
            if let Some(h) = sup.initial.take() {
                h.shutdown().await;
            }
            break;
        }
        let mut helper = if let Some(h) = sup.initial.take() {
            attempt = 0;
            h
        } else {
            match spawn_helper(&sup.bin, &state_dir, &sup.hostname, sup.core.listen_port()).await {
                Ok(h) => {
                    attempt = 0;
                    info!(port = h.port, "ely-tailnet helper started");
                    h
                }
                Err(e) => {
                    warn!(error = %format!("{e:#}"), "ely-tailnet helper start failed");
                    if !wait_backoff(&mut attempt, &mut sup.stop_rx).await {
                        break;
                    }
                    continue;
                }
            }
        };

        {
            *lock(&sup.rt.helper_token) = Some(helper.token.clone());
            sup.rt.helper_port.store(helper.port, Ordering::Release);
        }

        let mut poll = interval(STATUS_POLL_INTERVAL);
        let mut status_failures = 0u32;
        let stopped = loop {
            tokio::select! {
                biased;
                _ = sup.stop_rx.changed() => break true,
                status = helper.child.wait() => {
                    warn!(?status, "ely-tailnet exited unexpectedly; restarting");
                    break false;
                }
                _ = poll.tick() => {
                    match fetch_status(&http, helper.port, &helper.token).await {
                        Ok(st) => {
                            status_failures = 0;
                            sup.core.update_tailscale_status(&sup.rt, st, helper.port, &helper.token);
                        }
                        Err(e) => {
                            status_failures = status_failures.saturating_add(1);
                            warn!(error = %e, failures = status_failures, "ely-tailnet status poll failed");
                            if status_failures >= 3 {
                                sup.core.mark_tailscale_offline(&sup.rt);
                            }
                        }
                    }
                }
            }
        };

        sup.core.clear_tailscale_runtime(&sup.rt);
        helper.shutdown().await;
        if stopped || *sup.stop_rx.borrow() {
            info!("ely-tailnet supervisor stopped");
            return;
        }
        if !wait_backoff(&mut attempt, &mut sup.stop_rx).await {
            return;
        }
    }
    sup.core.clear_tailscale_runtime(&sup.rt);
}

/// Entry point for `ely link tailscale`.
pub fn cli_tailscale() -> anyhow::Result<()> {
    let home = home::home()?;
    let dir = home::data_dir(&home);
    let name = gethostname::gethostname().to_string_lossy().into_owned();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let line = rt.block_on(cli_tailscale_in(&dir, &name))?;
    println!("{line}");
    Ok(())
}

/// Uses `core.lock` + `core.live.lock` to route `ely link tailscale` to offline helper sign-in or live Core `link.set`.
pub async fn cli_tailscale_in(dir: &Path, hostname: &str) -> anyhow::Result<String> {
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let lock_path = dir.join("core.lock");
    let lock_file = open_lock(&lock_path).with_context(|| lock_path.display().to_string())?;
    match lock_file.try_lock() {
        Ok(()) => cli_tailscale_offline(dir, hostname).await,
        Err(TryLockError::WouldBlock) => {
            drop(lock_file);
            let live_path = dir.join("core.live.lock");
            let live_file = open_lock(&live_path).with_context(|| live_path.display().to_string())?;
            let core_ready = match live_file.try_lock_shared() {
                Ok(()) => false,
                Err(TryLockError::WouldBlock) => true,
                Err(TryLockError::Error(e)) => return Err(e).with_context(|| live_path.display().to_string()),
            };
            drop(live_file);
            if !core_ready {
                bail!(text::ERR_LINK_BUSY);
            }
            let reply = live_link_set_call(dir, Call::LinkSet(LinkChoice::Tailscale)).await?;
            if let Some(url) = reply.login {
                Ok(text::LINK_TAILSCALE_LOGIN.replace("{url}", &url))
            } else {
                Ok(text::LINK_TAILSCALE_OK.to_owned())
            }
        }
        Err(TryLockError::Error(e)) => Err(e).with_context(|| lock_path.display().to_string()),
    }
}

async fn cli_tailscale_offline(dir: &Path, hostname: &str) -> anyhow::Result<String> {
    let Some(bin) = helper_binary() else {
        bail!(text::ERR_TAILNET_MISSING);
    };
    let state_dir = dir.join("tailnet");
    let mut helper = spawn_helper(&bin, &state_dir, hostname, 0)
        .await
        .map_err(|e| anyhow::anyhow!(text::ERR_TAILNET_START.replace("{error}", &format!("{e:#}"))))?;
    let res = async {
        let reply = request_helper_login(helper.port, &helper.token).await.map_err(|f| anyhow::anyhow!(f.message))?;
        let login = if reply.online && !reply.user.is_empty() {
            reply.user
        } else {
            let Some(url) = reply.login else {
                bail!(text::ERR_TAILNET_START.replace("{error}", "helper returned neither online status nor login URL"));
            };
            println!("{}", text::LINK_TAILSCALE_LOGIN.replace("{url}", &url));
            let _ = io::stdout().flush();
            let http = build_http(STATUS_TIMEOUT).map_err(|e| anyhow::anyhow!(e))?;
            let deadline = Instant::now() + OFFLINE_LOGIN_WAIT;
            loop {
                if Instant::now() >= deadline {
                    bail!(text::ERR_TAILSCALE_LOGIN_TIMEOUT);
                }
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => bail!("cancelled"),
                    status = helper.child.wait() => bail!(text::ERR_TAILNET_START.replace("{error}", &format!("exited ({status:?})"))),
                    _ = sleep(Duration::from_millis(500)) => {
                        match fetch_status(&http, helper.port, &helper.token).await {
                            Ok(st) if st.online && !st.expired && !st.login.is_empty() => break st.login,
                            Ok(_) => {}
                            Err(e) => warn!(error = %e, "offline tailscale status poll failed"),
                        }
                    }
                }
            }
        };
        SavedLink::Tailscale.save(dir)?;
        Ok(text::LINK_TAILSCALE_SAVED.replace("{login}", &login))
    }
    .await;
    helper.shutdown().await;
    res
}

#[cfg(test)]
mod tests {
    use super::redact_urls;

    #[test]
    fn redact_urls_strips_tailscale_auth_links() {
        let line = "tsnet: go to https://login.tailscale.com/a/secret123 or http://127.0.0.1:8080/register?k=1 done";
        let got = redact_urls(line);
        assert_eq!(got, "tsnet: go to <redacted-url> or <redacted-url> done");
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 512, failure_persistence: None, ..Default::default() })]

        /// I50 (B585): a helper log line of words and http or https URLs in any letter case comes out with no scheme and no token, and every other word kept.
        #[test]
        fn i50_redaction_leaves_no_url_token(parts in proptest::collection::vec((proptest::bool::ANY, "[hH][tT][tT][pP][sS]?://", "[A-Za-z0-9]{12}", "w[0-9]{1,3}\u{e9}", "[ \t]{1,2}"), 1..8)) {
            let line: String = parts.iter().map(|(url, scheme, token, word, sep)| if *url { format!("{scheme}login.example.com/a/{token}{sep}") } else { format!("{word}{sep}") }).collect();
            let out = redact_urls(&line);
            let lower = out.to_ascii_lowercase();
            proptest::prop_assert!(!lower.contains("http://") && !lower.contains("https://"), "{:?} -> {:?}", line, out);
            for (url, _, token, word, _) in &parts {
                if *url {
                    proptest::prop_assert!(!out.contains(token.as_str()), "{:?} keeps {}", out, token);
                } else {
                    proptest::prop_assert!(out.contains(word.as_str()), "{:?} loses {}", out, word);
                }
            }
        }
    }
}

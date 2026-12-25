//! Remote link credentials (`link.json`), Cloudflare `/api/uplink` multiplexing, Tailscale helper supervision, and `ely link`.

mod cli;
mod cloudflare;
mod coalesce;
mod deploy;
mod tailscale;
pub use cli::{cli_cloudflare, cli_cloudflare_in};
pub(crate) use cli::{live_link_set_call, offline, open_lock};
pub use cloudflare::{HubFrame, decode_hub_frame, encode_binary, encode_close, encode_text, normalize_code, pair_cloudflare, uplink_url, valid_conn_id};
pub(crate) use coalesce::{EventCoalescer, PushError};
pub use deploy::{Deployed, HUB_NAME, deploy_hub, issue_code, pair_hub, settled};
use deploy::cancel_failure;
pub use tailscale::{cli_tailscale, cli_tailscale_in, helper_binary};
pub(crate) use tailscale::{HelperStatus, TailscaleRuntime};

use std::fs;
use std::io::ErrorKind as IoErrorKind;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tracing::{error, info, warn};

use crate::protocol::{DeployState, DeployStep, ErrorKind, Failure, Link, LinkChoice, LinkVia};
use crate::remote::{HttpRemote, MAX_WS_BYTES, Remote, RemoteError, normalize_base, valid_machine_id};
use crate::server::{self, Core};
use crate::{home, lock, text};

/// Coalescing interval per watched thread over Cloudflare uplink (at most 4 frames/s/thread).
pub const COALESCE_WINDOW: Duration = Duration::from_millis(250);
/// Outer WebSocket message cap on `/api/uplink` (8 MiB inner payload + 3-byte header + 64-byte connId).
pub const MAX_UPLINK_WS_BYTES: usize = MAX_WS_BYTES + 3 + 64;

pub(crate) const PAIR_TIMEOUT: Duration = Duration::from_secs(10);
const BACKOFF_MS: &[u64] = &[500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/// Persisted remote link credentials stored at `<dir>/link.json` with 0600 permissions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum SavedLink {
    Cloudflare { url: String, id: String, token: String },
    Tailscale,
}

impl SavedLink {
    pub fn load(dir: &Path) -> anyhow::Result<Option<Self>> {
        let path = dir.join("link.json");
        let raw = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == IoErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
        };
        let saved: Self = serde_json::from_str(&raw).with_context(|| format!("parse {}", path.display()))?;
        match saved {
            Self::Cloudflare { url, id, token } => {
                let url = normalize_base(&url).map_err(|e| anyhow::anyhow!("invalid url in {}: {e}", path.display()))?;
                if !valid_machine_id(&id) || token.trim().is_empty() {
                    bail!("invalid credentials in {}", path.display());
                }
                Ok(Some(Self::Cloudflare { url, id, token }))
            }
            Self::Tailscale => Ok(Some(Self::Tailscale)),
        }
    }

    pub fn save(&self, dir: &Path) -> anyhow::Result<()> {
        fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        let path = dir.join("link.json");
        let body = serde_json::to_vec(self).context("encode link.json")?;
        home::write_file(&path, &body).with_context(|| format!("write {}", path.display()))
    }

    pub fn to_via(&self, ts_login: &str) -> LinkVia {
        match self {
            Self::Cloudflare { url, .. } => LinkVia::Cloudflare { url: url.clone() },
            Self::Tailscale => LinkVia::Tailscale { login: ts_login.to_owned() },
        }
    }
}

#[derive(Debug)]
pub enum LinkError {
    BadUrl(String),
    BadCode,
    InvalidCode,
    RateLimited,
    Upstream(String),
    Io(String),
}

impl LinkError {
    pub fn into_failure(self) -> Failure {
        match self {
            Self::BadUrl(m) => Failure { kind: ErrorKind::BadRequest, message: m },
            Self::BadCode => Failure { kind: ErrorKind::BadRequest, message: "invalid pairing code format".to_owned() },
            Self::InvalidCode => Failure { kind: ErrorKind::InvalidCode, message: text::ERR_LINK_CODE.to_owned() },
            Self::RateLimited => Failure { kind: ErrorKind::RateLimited, message: text::ERR_LINK_RATE_LIMITED.to_owned() },
            Self::Upstream(m) => Failure { kind: ErrorKind::Upstream, message: m },
            Self::Io(m) => Failure { kind: ErrorKind::Io, message: m },
        }
    }

    pub fn into_cli_error(self) -> anyhow::Error {
        match self {
            Self::BadUrl(url) => anyhow::anyhow!(text::ERR_LINK_URL.replace("{url}", &url)),
            Self::BadCode | Self::InvalidCode => anyhow::anyhow!(text::ERR_LINK_CODE),
            Self::RateLimited => anyhow::anyhow!(text::ERR_LINK_RATE_LIMITED),
            Self::Upstream(e) => anyhow::anyhow!(text::ERR_LINK_HUB.replace("{error}", &e)),
            Self::Io(e) => anyhow::anyhow!(e),
        }
    }
}

/// A claimed deploy: when it started, its cancel signal, and the link lock it holds.
type Claim = (u64, watch::Receiver<bool>, tokio::sync::OwnedMutexGuard<()>);

pub(crate) enum TunnelIn {
    Text(String),
    Binary,
}

pub(crate) enum UplinkOut {
    Text { conn_id: String, generation: u64, text: String },
    Event { conn_id: String, generation: u64, thread: (String, String), text: String, ack: oneshot::Sender<()> },
    Closed { conn_id: String, generation: u64 },
}

struct LinkState {
    saved: Option<SavedLink>,
    /// Why the pairing in `link.json` is not used, until another one replaces it.
    unusable: Option<String>,
    online: Arc<AtomicBool>,
    revoked: Arc<AtomicBool>,
    expired: Arc<AtomicBool>,
    ts: Option<TailscaleRuntime>,
    ts_remote_port: Option<u16>,
    stop: Option<watch::Sender<bool>>,
    task: Option<JoinHandle<()>>,
}

/// Manages this machine's active remote link credentials and Cloudflare/Tailscale supervisors.
pub(crate) struct LinkManager {
    op: Arc<tokio::sync::Mutex<()>>,
    state: Mutex<LinkState>,
    /// Cancels the running `link.deploy`.
    deploying: Mutex<Option<watch::Sender<bool>>>,
}

impl LinkManager {
    /// Reads the saved link; one that cannot be used is left on disk and out of use, so Core still starts.
    pub(crate) fn open(dir: &Path) -> Self {
        let (saved, unusable) = match SavedLink::load(dir) {
            Ok(saved) => (saved, None),
            Err(e) => {
                error!(error = %format!("{e:#}"), "the saved remote link cannot be used; Core starts without it");
                (None, Some(format!("{e:#}")))
            }
        };
        Self {
            op: Arc::new(tokio::sync::Mutex::new(())),
            state: Mutex::new(LinkState {
                saved,
                unusable,
                online: Arc::new(AtomicBool::new(false)),
                revoked: Arc::new(AtomicBool::new(false)),
                expired: Arc::new(AtomicBool::new(false)),
                ts: None,
                ts_remote_port: None,
                stop: None,
                task: None,
            }),
            deploying: Mutex::new(None),
        }
    }

    pub(crate) fn get(&self) -> Result<Link, Failure> {
        let s = lock(&self.state);
        if let Some(why) = &s.unusable {
            return Err(Failure { kind: ErrorKind::Invalid, message: why.clone() });
        }
        let ts_login = s.ts.as_ref().map(|t| lock(&t.login).clone()).unwrap_or_default();
        Ok(Link {
            via: s.saved.as_ref().map(|saved| saved.to_via(&ts_login)),
            online: s.online.load(Ordering::Relaxed),
            revoked: s.revoked.load(Ordering::Relaxed),
            expired: s.expired.load(Ordering::Relaxed),
        })
    }

    pub(crate) fn start(&self, core: &Arc<Core>, dir: &Path, name: &str) {
        let saved = lock(&self.state).saved.clone();
        match saved {
            Some(saved @ SavedLink::Cloudflare { .. }) => match cloudflare::build_remote(&saved) {
                Ok(remote) => {
                    let (old_stop, old_task) = self.activate_cloudflare(core, saved, remote);
                    abort_task(old_stop, old_task);
                }
                Err(e) => error!(error = %e, "cannot build Cloudflare HttpRemote"),
            },
            Some(SavedLink::Tailscale) => match helper_binary() {
                Some(bin) => {
                    let (old_stop, old_task) = self.activate_tailscale(core, dir, name, bin, None, None);
                    abort_task(old_stop, old_task);
                }
                None => error!("{}", text::ERR_TAILNET_MISSING),
            },
            None => {}
        }
    }

    pub(crate) fn stop(&self, core: &Core) {
        let (stop, task) = {
            let mut s = lock(&self.state);
            s.online.store(false, Ordering::Relaxed);
            if let Some(ts) = s.ts.take() {
                *lock(&ts.helper_token) = None;
                ts.helper_port.store(0, Ordering::Release);
            }
            s.online = Arc::new(AtomicBool::new(false));
            s.revoked = Arc::new(AtomicBool::new(false));
            s.ts_remote_port = None;
            core.set_remote(None);
            (s.stop.take(), s.task.take())
        };
        abort_task(stop, task);
    }

    /// Links as chosen and clears the outcome of a deploy before it, under the link lock, so a deploy started next keeps its own.
    pub(crate) async fn set(&self, core: &Arc<Core>, dir: &Path, name: &str, choice: LinkChoice) -> Result<(Option<String>, Option<String>), Failure> {
        let Ok(_guard) = self.op.try_lock() else {
            return Err(Failure { kind: ErrorKind::Unavailable, message: text::ERR_LINK_IN_PROGRESS.to_owned() });
        };
        let set = self.switch(core, dir, name, choice).await?;
        core.clear_deploy(|_| false);
        Ok(set)
    }

    /// Switches to the chosen link; the caller holds `op`.
    async fn switch(&self, core: &Arc<Core>, dir: &Path, name: &str, choice: LinkChoice) -> Result<(Option<String>, Option<String>), Failure> {
        match choice {
            LinkChoice::Cloudflare { url, code } => Ok((None, Some(self.pair(core, dir, name, &url, &code).await?))),
            LinkChoice::Tailscale => {
                let Some(bin) = helper_binary() else {
                    return Err(Failure { kind: ErrorKind::Unavailable, message: text::ERR_TAILNET_MISSING.to_owned() });
                };
                enum ExistingTs {
                    Ready(u16, String, TailscaleRuntime),
                    Retrying(Option<watch::Sender<bool>>, Option<JoinHandle<()>>),
                    None,
                }
                let existing = {
                    let mut s = lock(&self.state);
                    match (&s.saved, &s.ts) {
                        (Some(SavedLink::Tailscale), Some(ts)) if s.task.is_some() => {
                            let port = ts.helper_port.load(Ordering::Acquire);
                            let token = lock(&ts.helper_token).clone();
                            if let (true, Some(tok)) = (port > 0, token) {
                                ExistingTs::Ready(port, tok, ts.clone())
                            } else {
                                ExistingTs::Retrying(s.stop.take(), s.task.take())
                            }
                        }
                        _ => ExistingTs::None,
                    }
                };
                match existing {
                    ExistingTs::Ready(port, token, rt) => {
                        let reply = tailscale::request_helper_login(port, &token).await?;
                        if reply.online {
                            let st = HelperStatus { online: true, expired: false, login: reply.user };
                            self.update_tailscale_status(core, &rt, st, port, &token);
                            return Ok((None, None));
                        }
                        Ok((reply.login, None))
                    }
                    other => {
                        let was_retrying = matches!(other, ExistingTs::Retrying(..));
                        if let ExistingTs::Retrying(old_stop, old_task) = other {
                            stop_task_gracefully(old_stop, old_task).await;
                        }
                        let rearm = || {
                            if was_retrying {
                                let (s, t) = self.activate_tailscale(core, dir, name, bin.clone(), None, None);
                                abort_task(s, t);
                            }
                        };
                        let state_dir = dir.join("tailnet");
                        let helper = match tailscale::spawn_helper(&bin, &state_dir, name, core.listen_port()).await {
                            Ok(h) => h,
                            Err(e) => {
                                rearm();
                                return Err(Failure { kind: ErrorKind::Upstream, message: text::ERR_TAILNET_START.replace("{error}", &format!("{e:#}")) });
                            }
                        };
                        let reply = match tailscale::request_helper_login(helper.port, &helper.token).await {
                            Ok(r) => r,
                            Err(f) => {
                                helper.shutdown().await;
                                rearm();
                                return Err(f);
                            }
                        };
                        if let Err(e) = SavedLink::Tailscale.save(dir) {
                            helper.shutdown().await;
                            rearm();
                            return Err(LinkError::Io(format!("{e:#}")).into_failure());
                        }
                        let initial_st = reply.online.then(|| HelperStatus { online: true, expired: false, login: reply.user.clone() });
                        let (old_stop, old_task) = self.activate_tailscale(core, dir, name, bin, Some(helper), initial_st);
                        stop_task_gracefully(old_stop, old_task).await;
                        Ok((if reply.online { None } else { reply.login }, None))
                    }
                }
            }
        }
    }

    /// Pairs with a Cloudflare hub, saves the link and switches to it; the caller holds `op`.
    async fn pair(&self, core: &Arc<Core>, dir: &Path, name: &str, url: &str, code: &str) -> Result<String, Failure> {
        let saved = pair_cloudflare(url, code, name).await.map_err(LinkError::into_failure)?;
        self.commit(core, dir, saved).await
    }

    /// Saves a paired Cloudflare link and switches to it; returns this machine's id.
    async fn commit(&self, core: &Arc<Core>, dir: &Path, saved: SavedLink) -> Result<String, Failure> {
        let SavedLink::Cloudflare { ref id, .. } = saved else {
            return Err(Failure { kind: ErrorKind::Io, message: "unexpected link variant".to_owned() });
        };
        let committed_id = id.clone();
        let remote = cloudflare::build_remote(&saved).map_err(|e| LinkError::Upstream(e.to_string()).into_failure())?;
        saved.save(dir).map_err(|e| LinkError::Io(format!("{e:#}")).into_failure())?;
        let (old_stop, old_task) = self.activate_cloudflare(core, saved, remote);
        stop_task_gracefully(old_stop, old_task).await;
        Ok(committed_id)
    }

    /// This machine's id when it is already paired, unrevoked, with the hub at `url`.
    fn paired_with(&self, url: &str) -> Option<String> {
        let s = lock(&self.state);
        match &s.saved {
            Some(SavedLink::Cloudflare { url: saved, id, .. }) if saved == url && !s.revoked.load(Ordering::Relaxed) => Some(id.clone()),
            _ => None,
        }
    }

    /// Ends the cancellable part of a deploy: fails if a cancel already came, else later cancels find nothing to cancel.
    fn past_cancel(&self, cancelled: &watch::Receiver<bool>) -> Result<(), Failure> {
        let mut slot = lock(&self.deploying);
        if *cancelled.borrow() {
            return Err(cancel_failure());
        }
        slot.take();
        Ok(())
    }

    /// Starts deploying the bundled hub in the background unless a deploy already runs; its steps and outcome go out through `Core::announce_deploy`.
    pub(crate) fn start_deploy(&self, core: &Arc<Core>) -> Result<(), Failure> {
        let Some((started, cancelled, guard)) = self.claim(core)? else {
            return Ok(());
        };
        let core = core.clone();
        tokio::spawn(async move {
            let (link, dir, name) = core.link_home();
            let state = match link.deploy(&core, &dir, &name, started, cancelled).await {
                Ok((url, code, expires)) => Some(DeployState::Done { started, url, code, expires }),
                Err(e) if e.kind == ErrorKind::Cancelled => {
                    info!("deploy: cancelled");
                    None
                }
                Err(e) => {
                    warn!(kind = ?e.kind, error = %e.message, "deploy: failed");
                    Some(DeployState::Failed { started, message: e.message })
                }
            };
            link.finish(&core, state, guard);
        });
        Ok(())
    }

    /// Takes the deploy slot and the link lock and announces a deploy started now; None when one already runs.
    fn claim(&self, core: &Core) -> Result<Option<Claim>, Failure> {
        let mut slot = lock(&self.deploying);
        if slot.is_some() {
            info!("deploy: already running");
            return Ok(None);
        }
        let Ok(guard) = self.op.clone().try_lock_owned() else {
            return Err(Failure { kind: ErrorKind::Unavailable, message: text::ERR_LINK_IN_PROGRESS.to_owned() });
        };
        let (cancel, cancelled) = watch::channel(false);
        *slot = Some(cancel);
        let started = crate::server::unix_ms();
        core.announce_deploy(Some(DeployState::Running { started, step: DeployStep::Deploy }));
        Ok(Some((started, cancelled, guard)))
    }

    /// Publishes a deploy's outcome and frees its slot and the link lock under the slot's lock, so the next deploy announces after it; its phone code is cleared at expiry unless another deploy replaced it.
    fn finish(&self, core: &Arc<Core>, state: Option<DeployState>, guard: tokio::sync::OwnedMutexGuard<()>) {
        let mut slot = lock(&self.deploying);
        core.announce_deploy(state.clone());
        *slot = None;
        drop(guard);
        drop(slot);
        if let Some(DeployState::Done { started, expires, .. }) = state {
            let core = core.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(expires.saturating_sub(crate::server::unix_ms()))).await;
                core.clear_deploy(|s| !matches!(s, DeployState::Done { started: shown, .. } if *shown == started));
            });
        }
    }

    /// Deploys the bundled hub under `<dir>/hub`, pairs this machine with it unless it already is, and returns its URL and a phone pairing code with when it expires (Unix ms).
    async fn deploy(&self, core: &Arc<Core>, dir: &Path, name: &str, started: u64, mut cancelled: watch::Receiver<bool>) -> Result<(String, String, u64), Failure> {
        let step = |s: DeployStep| core.announce_deploy(Some(DeployState::Running { started, step: s }));
        let hub = deploy_hub(&dir.join("hub"), HUB_NAME, cancelled.clone(), &step).await?;
        step(DeployStep::Pair);
        let (url, secret) = (hub.url.as_str(), hub.secret.as_str());
        let (phone, expires) = settled(hub.fresh, &mut cancelled, || issue_code(url, secret)).await?;
        let id = match self.paired_with(url) {
            Some(id) => {
                self.past_cancel(&cancelled)?;
                info!(%url, %id, "deploy: already paired with this hub; keeping the pairing");
                id
            }
            None => {
                let saved = pair_hub(url, secret, hub.code.0.clone(), name, hub.fresh, &mut cancelled).await?;
                self.past_cancel(&cancelled)?;
                self.commit(core, dir, saved).await?
            }
        };
        info!(%url, %id, "deploy: hub deployed and this machine paired");
        Ok((hub.url, phone, expires))
    }

    /// Cancels the running `link.deploy`, if any.
    pub(crate) fn cancel_deploy(&self) {
        match lock(&self.deploying).as_ref() {
            Some(cancel) => {
                info!("deploy: cancel requested");
                cancel.send_replace(true);
            }
            None => info!("deploy: cancel requested with no deploy running"),
        }
    }

    pub(crate) fn mark_revoked(&self, core: &Core, flag: &Arc<AtomicBool>) {
        let s = lock(&self.state);
        flag.store(true, Ordering::Relaxed);
        if Arc::ptr_eq(&s.revoked, flag) {
            s.online.store(false, Ordering::Relaxed);
            core.set_remote(None);
        }
    }

    pub(crate) fn update_tailscale_status(&self, core: &Core, rt: &TailscaleRuntime, st: HelperStatus, port: u16, token: &str) {
        let mut s = lock(&self.state);
        if !Arc::ptr_eq(&s.online, &rt.online) {
            return;
        }
        if rt.helper_port.load(Ordering::Acquire) != port || lock(&rt.helper_token).as_deref() != Some(token) {
            warn!(port, "dropping a Tailscale status read from a helper since restarted");
            return;
        }
        let login_changed = if !st.login.is_empty() {
            let mut login = lock(&rt.login);
            let changed = *login != st.login;
            *login = st.login;
            changed
        } else {
            false
        };
        let online = st.online && !st.expired && !lock(&rt.login).is_empty();
        let forget = login_changed || (st.expired && !rt.expired.load(Ordering::Relaxed));
        rt.expired.store(st.expired, Ordering::Relaxed);
        rt.online.store(online, Ordering::Relaxed);
        if online {
            if s.ts_remote_port != Some(port) || login_changed {
                install(core, &mut s, port, HttpRemote::new_local(&format!("http://127.0.0.1:{port}"), Some(token.to_owned())), !login_changed);
            }
        } else if s.ts_remote_port.take().is_some() || forget {
            core.swap_remote(None, !forget);
        }
    }

    pub(crate) fn mark_tailscale_offline(&self, core: &Core, rt: &TailscaleRuntime) {
        let mut s = lock(&self.state);
        if !Arc::ptr_eq(&s.online, &rt.online) {
            return;
        }
        rt.online.store(false, Ordering::Relaxed);
        if s.ts_remote_port.take().is_some() {
            core.swap_remote(None, true);
        }
    }

    pub(crate) fn clear_tailscale_runtime(&self, core: &Core, rt: &TailscaleRuntime) {
        let mut s = lock(&self.state);
        rt.online.store(false, Ordering::Relaxed);
        *lock(&rt.helper_token) = None;
        rt.helper_port.store(0, Ordering::Release);
        if Arc::ptr_eq(&s.online, &rt.online) && s.ts_remote_port.take().is_some() {
            core.swap_remote(None, true);
        }
    }

    /// Validates an incoming loopback `/api/tailnet` connection under `self.state` and subscribes to epoch changes atomically.
    pub(crate) fn authorize_tailnet(
        &self,
        core: &Core,
        token: &str,
        peer_login: &str,
        self_login_hdr: Option<&str>,
    ) -> Result<watch::Receiver<u64>, axum::http::StatusCode> {
        let s = lock(&self.state);
        let Some(ts) = &s.ts else {
            return Err(axum::http::StatusCode::UNAUTHORIZED);
        };
        let active_tok = lock(&ts.helper_token);
        let Some(expected) = active_tok.as_deref() else {
            return Err(axum::http::StatusCode::UNAUTHORIZED);
        };
        if !server::same(token.as_bytes(), expected.as_bytes()) {
            return Err(axum::http::StatusCode::UNAUTHORIZED);
        }
        drop(active_tok);
        if !matches!(s.saved, Some(SavedLink::Tailscale))
            || !s.online.load(Ordering::Relaxed)
            || s.expired.load(Ordering::Relaxed)
            || s.ts_remote_port.is_none()
        {
            return Err(axum::http::StatusCode::FORBIDDEN);
        }
        let self_login = lock(&ts.login);
        if self_login.is_empty() || peer_login != self_login.as_str() {
            return Err(axum::http::StatusCode::FORBIDDEN);
        }
        if let Some(reported) = self_login_hdr
            && reported != self_login.as_str()
        {
            return Err(axum::http::StatusCode::FORBIDDEN);
        }
        Ok(core.subscribe_remote_epoch())
    }

    fn activate_cloudflare(
        &self,
        core: &Arc<Core>,
        saved: SavedLink,
        remote: Arc<HttpRemote>,
    ) -> (Option<watch::Sender<bool>>, Option<JoinHandle<()>>) {
        let SavedLink::Cloudflare { ref url, ref id, ref token } = saved else {
            return (None, None);
        };
        let (url, id, token) = (url.clone(), id.clone(), token.clone());
        let (stop_tx, stop_rx) = watch::channel(false);
        let online = Arc::new(AtomicBool::new(false));
        let revoked = Arc::new(AtomicBool::new(false));
        let expired = Arc::new(AtomicBool::new(false));
        let mut s = lock(&self.state);
        s.online.store(false, Ordering::Relaxed);
        if let Some(ts) = s.ts.take() {
            *lock(&ts.helper_token) = None;
            ts.helper_port.store(0, Ordering::Release);
        }
        s.ts_remote_port = None;
        s.saved = Some(saved);
        s.unusable = None;
        s.online = online.clone();
        s.revoked = revoked.clone();
        s.expired = expired;
        core.set_remote(Some(remote));
        let handle = tokio::spawn(cloudflare::run_uplink(core.clone(), url, token, id, online, revoked, stop_rx));
        (s.stop.replace(stop_tx), s.task.replace(handle))
    }

    fn activate_tailscale(
        &self,
        core: &Arc<Core>,
        dir: &Path,
        name: &str,
        bin: std::path::PathBuf,
        initial: Option<tailscale::RunningHelper>,
        initial_status: Option<HelperStatus>,
    ) -> (Option<watch::Sender<bool>>, Option<JoinHandle<()>>) {
        let (stop_tx, stop_rx) = watch::channel(false);
        let rt = TailscaleRuntime::new();
        let revoked = Arc::new(AtomicBool::new(false));
        let mut s = lock(&self.state);
        s.online.store(false, Ordering::Relaxed);
        if let Some(prev_ts) = s.ts.take() {
            *lock(&prev_ts.helper_token) = None;
            prev_ts.helper_port.store(0, Ordering::Release);
            // The machines known stay while the login does.
            *lock(&rt.login) = lock(&prev_ts.login).clone();
        }
        let mut keep = !lock(&rt.login).is_empty();
        s.ts_remote_port = None;
        s.saved = Some(SavedLink::Tailscale);
        s.unusable = None;
        s.online = rt.online.clone();
        s.revoked = revoked;
        s.expired = rt.expired.clone();
        s.ts = Some(rt.clone());
        if let Some(h) = &initial {
            *lock(&rt.helper_token) = Some(h.token.clone());
            rt.helper_port.store(h.port, Ordering::Release);
            if let Some(st) = initial_status
                && st.online
                && !st.expired
                && !st.login.is_empty()
            {
                keep = *lock(&rt.login) == st.login;
                *lock(&rt.login) = st.login;
                rt.online.store(true, Ordering::Relaxed);
                install(core, &mut s, h.port, HttpRemote::new_local(&format!("http://127.0.0.1:{}", h.port), Some(h.token.clone())), keep);
            } else {
                core.swap_remote(None, keep);
            }
        } else {
            core.swap_remote(None, keep);
        }
        let sup = tailscale::Supervisor {
            core: core.clone(),
            dir: dir.to_owned(),
            hostname: name.to_owned(),
            bin,
            rt,
            initial,
            stop_rx,
        };
        let handle = tokio::spawn(tailscale::run_tailnet(sup));
        (s.stop.replace(stop_tx), s.task.replace(handle))
    }
}

/// Has Core reach the helper at `port` through `remote`, or nothing when that could not be built; the machines known stay only with `keep`.
fn install(core: &Core, s: &mut LinkState, port: u16, remote: Result<HttpRemote, RemoteError>, keep: bool) {
    let remote = remote.inspect_err(|e| error!(error = %e, "cannot build Tailscale HttpRemote")).ok();
    s.ts_remote_port = remote.is_some().then_some(port);
    core.swap_remote(remote.map(|r| Arc::new(r) as Arc<dyn Remote>), keep);
}

fn abort_task(stop: Option<watch::Sender<bool>>, task: Option<JoinHandle<()>>) {
    if let Some(tx) = stop {
        tx.send_replace(true);
    }
    if let Some(handle) = task {
        handle.abort();
    }
}

async fn stop_task_gracefully(stop: Option<watch::Sender<bool>>, task: Option<JoinHandle<()>>) {
    if let Some(tx) = stop {
        tx.send_replace(true);
    }
    if let Some(mut handle) = task
        && timeout(Duration::from_secs(3), &mut handle).await.is_err()
    {
        handle.abort();
    }
}

pub(crate) async fn wait_backoff(attempt: &mut usize, stop_rx: &mut watch::Receiver<bool>) -> bool {
    let delay = Duration::from_millis(BACKOFF_MS[(*attempt).min(BACKOFF_MS.len() - 1)]);
    *attempt = attempt.saturating_add(1);
    tokio::select! {
        _ = sleep(delay) => true,
        _ = stop_rx.changed() => false,
    }
}

#[cfg(test)]
mod props;

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[tokio::test]
    async fn stale_revoke_does_not_clear_replacement_remote_binding() {
        let dir = crate::repo_tmp("unit-link-revoke");
        let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
        let mgr = LinkManager::open(&dir);
        let first = SavedLink::Cloudflare { url: "http://127.0.0.1:1".into(), id: "m_old1".into(), token: "tok1".into() };
        let second = SavedLink::Cloudflare { url: "http://127.0.0.1:1".into(), id: "m_new2".into(), token: "tok2".into() };
        let (s1, t1) = mgr.activate_cloudflare(&core, first.clone(), cloudflare::build_remote(&first).unwrap());
        abort_task(s1, t1);
        let old_flag = lock(&mgr.state).revoked.clone();
        let (s2, t2) = mgr.activate_cloudflare(&core, second.clone(), cloudflare::build_remote(&second).unwrap());
        abort_task(s2, t2);
        let new_flag = lock(&mgr.state).revoked.clone();
        assert!(core.has_remote());

        // Stale revocation from the replaced binding must leave the new remote and status intact.
        mgr.mark_revoked(&core, &old_flag);
        assert!(core.has_remote());
        assert!(!mgr.get().unwrap().revoked);

        // Revocation matching the current binding clears remote and marks revoked=true.
        mgr.mark_revoked(&core, &new_flag);
        assert!(!core.has_remote());
        assert!(mgr.get().unwrap().revoked);
        assert!(!mgr.get().unwrap().online);

        mgr.stop(&core);
        drop(mgr);
        drop(core);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A deploy's slot stays taken until its outcome is published, so a deploy started next announces after it and is never refused as in progress.
    #[tokio::test]
    async fn a_deploy_holds_its_slot_until_its_outcome_is_published() {
        let dir = crate::repo_tmp("unit-link-deploy-finish");
        let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
        let (old, _cancel, guard) = core.link_home().0.claim(&core).unwrap().unwrap();
        let held = core.deploy_lock();
        let ending = {
            let core = core.clone();
            std::thread::spawn(move || core.link_home().0.finish(&core, Some(DeployState::Failed { started: old, message: "m".into() }), guard))
        };
        let taken = || match core.link_home().0.deploying.try_lock() {
            Err(std::sync::TryLockError::WouldBlock) => None,
            Ok(slot) => Some(slot.is_some()),
            Err(e) => panic!("{e}"),
        };
        while taken() == Some(true) {
            std::thread::yield_now();
        }
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(taken(), None, "the slot was freed before the outcome was published");
        drop(held);
        ending.join().unwrap();
        assert_eq!(core.deploy_state(), Some(DeployState::Failed { started: old, message: "m".into() }));
        let (new, _cancel, guard) = core.link_home().0.claim(&core).unwrap().unwrap();
        assert_eq!(core.deploy_state(), Some(DeployState::Running { started: new, step: DeployStep::Deploy }));
        core.link_home().0.finish(&core, None, guard);
        drop(core);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A phone code's expiry clears its own deploy only, not a later one that shows the same code.
    #[tokio::test]
    async fn a_phone_code_expiry_clears_only_its_own_deploy() {
        let dir = crate::repo_tmp("unit-link-deploy-expiry");
        let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
        let link = core.link_home().0;
        let done = |started: u64, expires: u64| DeployState::Done { started, url: "https://h".into(), code: "ABCD2345".into(), expires };
        let (old, _cancel, guard) = link.claim(&core).unwrap().unwrap();
        link.finish(&core, Some(done(old, server::unix_ms() + 50)), guard);
        tokio::time::sleep(Duration::from_millis(5)).await;
        let (new, _cancel, guard) = link.claim(&core).unwrap().unwrap();
        let far = server::unix_ms() + 600_000;
        link.finish(&core, Some(done(new, far)), guard);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(core.deploy_state(), Some(done(new, far)));
        drop(core);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// V64: a status read against a helper's port and token installs the Tailscale remote only while both are still the helper's; one taken before a same-port restart (new token) is dropped.
    #[tokio::test]
    async fn a_status_for_a_replaced_helper_token_is_dropped() {
        let dir = crate::repo_tmp("unit-link-stale-token");
        let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
        let mgr = LinkManager::open(&dir);
        for (port, token) in [(5000, "old"), (5001, "new"), (5000, "new")] {
            let rt = TailscaleRuntime::new();
            lock(&mgr.state).online = rt.online.clone();
            rt.helper_port.store(5000, Ordering::Release);
            *lock(&rt.helper_token) = Some("new".to_owned());
            let st = HelperStatus { online: true, expired: false, login: "a@example.com".into() };
            mgr.update_tailscale_status(&core, &rt, st, port, token);
            let current = port == 5000 && token == "new";
            assert_eq!(core.has_remote(), current, "status read at {port} with token {token}");
            assert_eq!(rt.online.load(Ordering::Relaxed), current, "status read at {port} with token {token}");
            core.set_remote(None);
            lock(&mgr.state).ts_remote_port = None;
        }
        drop(mgr);
        drop(core);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// V59: after stop, a supervisor still running for the old runtime neither reinstalls the remote nor gets its token accepted.
    #[tokio::test]
    async fn a_supervisor_racing_stop_installs_nothing() {
        let dir = crate::repo_tmp("unit-link-stop-race");
        let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
        let mgr = LinkManager::open(&dir);
        let rt = TailscaleRuntime::new();
        {
            let mut s = lock(&mgr.state);
            s.saved = Some(SavedLink::Tailscale);
            s.online = rt.online.clone();
            s.ts = Some(rt.clone());
        }
        mgr.stop(&core);
        rt.helper_port.store(5000, Ordering::Release);
        *lock(&rt.helper_token) = Some("restarted".to_owned());
        let st = HelperStatus { online: true, expired: false, login: "a@example.com".into() };
        mgr.update_tailscale_status(&core, &rt, st, 5000, "restarted");
        assert!(!core.has_remote(), "a status from the stopped supervisor reinstalled the remote");
        assert!(!mgr.get().unwrap().online);
        assert_eq!(mgr.authorize_tailnet(&core, "restarted", "a@example.com", None).err(), Some(axum::http::StatusCode::UNAUTHORIZED));
        drop(mgr);
        drop(core);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// T206: a `link.json` Core cannot use, such as the LAN `http://` address 0.1.3 saved, stops the link and not Core: `link.get` says why, the file stays as it is, and pairing again replaces it.
    #[tokio::test]
    async fn an_unusable_saved_link_is_reported_and_core_still_starts() {
        let cloudflare = |url: &str, token: &str| serde_json::json!({"via": "cloudflare", "url": url, "id": "m1", "token": token}).to_string();
        let cases = [(cloudflare("http://192.168.1.5:8787", "t"), "must use https://"), (cloudflare("https://h.example", " "), "invalid credentials"), ("{".to_owned(), "parse")];
        for (i, (body, why)) in cases.into_iter().enumerate() {
            let dir = crate::repo_tmp(&format!("unit-link-unusable-{i}"));
            fs::write(dir.join("link.json"), &body).unwrap();
            let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
            core.start_link();
            let shown = core.link_home().0.get();
            let (kept, remote) = (fs::read_to_string(dir.join("link.json")).unwrap(), core.has_remote());
            let next = SavedLink::Cloudflare { url: "http://127.0.0.1:9".into(), id: "m2".into(), token: "t".into() };
            core.link_home().0.commit(&core, &dir, next).await.unwrap();
            let again = core.link_home().0.get();
            core.stop_link();
            drop(core);
            fs::remove_dir_all(&dir).unwrap();
            assert!(matches!(&shown, Err(f) if f.kind == ErrorKind::Invalid && f.message.contains(why)), "{body}: {shown:?}");
            assert_eq!((kept, remote), (body, false));
            assert!(matches!(&again, Ok(l) if l.via.is_some()), "{again:?}");
        }
    }
}

//! Cloudflare hub pairing, 0600 credential storage, machine `/api/uplink` multiplexing, and `ely link cloudflare`.

mod coalesce;
pub(crate) use coalesce::{EventCoalescer, PushError};

use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, TryLockError};
use std::io::ErrorKind as IoErrorKind;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, interval, sleep, sleep_until, timeout};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tracing::{debug, error, info, warn};

use crate::protocol::{Call, ErrorKind, Failure, Link, LinkChoice, LinkVia, Request, VERSION};
use crate::remote::{HttpRemote, MAX_WS_BYTES, normalize_base, valid_machine_id};
use crate::server::{self, Core};
use crate::{home, text};

/// Coalescing interval per watched thread over Cloudflare uplink (at most 4 frames/s/thread).
pub const COALESCE_WINDOW: Duration = Duration::from_millis(250);
/// Outer WebSocket message cap on `/api/uplink` (8 MiB inner payload + 3-byte header + 64-byte connId).
pub const MAX_UPLINK_WS_BYTES: usize = MAX_WS_BYTES + 3 + 64;

const BIN_TAG: u8 = 0x42;
const CLOSE_REVOKED: u16 = 4001;
const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PAIR_TIMEOUT: Duration = Duration::from_secs(10);
const PAIR_MAX_BYTES: usize = 64 * 1024;
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
const PING_INTERVAL: Duration = Duration::from_secs(25);
const PONG_TIMEOUT: Duration = Duration::from_secs(15);
const CLI_TIMEOUT: Duration = Duration::from_secs(20);
const _: () = assert!(CLI_TIMEOUT.as_secs() > PAIR_TIMEOUT.as_secs());
const BACKOFF_MS: &[u64] = &[500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
const MACHINE_NAME_HEADER: &str = "x-ely-machine-name";

/// Persisted remote link credentials stored at `<dir>/link.json` with 0600 permissions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum SavedLink {
    Cloudflare { url: String, id: String, token: String },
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
        match &saved {
            Self::Cloudflare { url, id, token } => {
                normalize_base(url).map_err(|e| anyhow::anyhow!("invalid url in {}: {e}", path.display()))?;
                if !valid_machine_id(id) || token.trim().is_empty() {
                    bail!("invalid credentials in {}", path.display());
                }
            }
        }
        Ok(Some(saved))
    }

    pub fn save(&self, dir: &Path) -> anyhow::Result<()> {
        fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        let path = dir.join("link.json");
        let body = serde_json::to_vec(self).context("encode link.json")?;
        home::write_file(&path, &body).with_context(|| format!("write {}", path.display()))
    }

    pub fn to_via(&self) -> LinkVia {
        match self {
            Self::Cloudflare { url, .. } => LinkVia::Cloudflare { url: url.clone() },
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

/// Normalizes a user-typed 8-character pairing code (case-insensitive, ignores spaces and dashes).
pub fn normalize_code(raw: &str) -> Option<String> {
    let cleaned: String = raw.chars().filter(|c| !c.is_whitespace() && *c != '-').map(|c| c.to_ascii_uppercase()).collect();
    if cleaned.len() != 8 || !cleaned.bytes().all(|b| CODE_ALPHABET.contains(&b)) {
        return None;
    }
    Some(cleaned)
}

pub fn valid_conn_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn uplink_url(base: &str) -> Result<String, LinkError> {
    let ws = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(LinkError::BadUrl(base.to_owned()));
    };
    Ok(format!("{ws}/api/uplink"))
}

#[derive(Debug, PartialEq, Eq)]
pub enum HubFrame {
    Pong,
    Open(String),
    Close(String),
    Text { conn_id: String, data: String },
    Binary { conn_id: String, data: Vec<u8> },
}

pub fn encode_close(conn_id: &str) -> String {
    format!("C {conn_id}")
}

pub fn encode_text(conn_id: &str, data: &str) -> String {
    format!("M {conn_id}\n{data}")
}

pub fn encode_binary(conn_id: &str, data: &[u8]) -> Vec<u8> {
    let id = conn_id.as_bytes();
    let mut out = Vec::with_capacity(3 + id.len() + data.len());
    out.push(BIN_TAG);
    out.push(((id.len() >> 8) & 0xff) as u8);
    out.push((id.len() & 0xff) as u8);
    out.extend_from_slice(id);
    out.extend_from_slice(data);
    out
}

pub fn decode_hub_frame(msg: &WsMsg) -> Option<HubFrame> {
    match msg {
        WsMsg::Text(text) => {
            let s = text.as_str();
            if s == "pong" {
                return Some(HubFrame::Pong);
            }
            if let Some(rest) = s.strip_prefix("M ") {
                let head_end = rest.len().min(65);
                let nl = rest.as_bytes()[..head_end].iter().position(|&b| b == b'\n')?;
                let conn_id = &rest[..nl];
                if !valid_conn_id(conn_id) {
                    return None;
                }
                return Some(HubFrame::Text { conn_id: conn_id.to_owned(), data: rest[nl + 1..].to_owned() });
            }
            if let Some(conn_id) = s.strip_prefix("O ") {
                return valid_conn_id(conn_id).then(|| HubFrame::Open(conn_id.to_owned()));
            }
            if let Some(conn_id) = s.strip_prefix("C ") {
                return valid_conn_id(conn_id).then(|| HubFrame::Close(conn_id.to_owned()));
            }
            None
        }
        WsMsg::Binary(bytes) => {
            let bytes = bytes.as_ref();
            if bytes.len() < 4 || bytes[0] != BIN_TAG {
                return None;
            }
            let id_len = ((bytes[1] as usize) << 8) | (bytes[2] as usize);
            if id_len < 1 || 3 + id_len > bytes.len() {
                return None;
            }
            let conn_id = std::str::from_utf8(&bytes[3..3 + id_len]).ok()?;
            if !valid_conn_id(conn_id) {
                return None;
            }
            Some(HubFrame::Binary { conn_id: conn_id.to_owned(), data: bytes[3 + id_len..].to_vec() })
        }
        _ => None,
    }
}

#[derive(Deserialize)]
struct PairResponse {
    id: String,
    kind: String,
    token: String,
}

/// Exchanges a one-time pairing code for a machine token via `POST <url>/api/pair`.
pub async fn pair_cloudflare(raw_url: &str, raw_code: &str, machine_name: &str) -> Result<SavedLink, LinkError> {
    let base = normalize_base(raw_url).map_err(|_| LinkError::BadUrl(raw_url.trim().to_owned()))?;
    let code = normalize_code(raw_code).ok_or(LinkError::BadCode)?;
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(PAIR_TIMEOUT)
        .timeout(PAIR_TIMEOUT)
        .build()
        .map_err(|e| LinkError::Upstream(e.to_string()))?;
    let endpoint = format!("{base}/api/pair");
    let mut res = http
        .post(&endpoint)
        .json(&serde_json::json!({ "code": code, "kind": "machine", "name": machine_name }))
        .send()
        .await
        .map_err(|e| LinkError::Upstream(e.to_string()))?;
    let status = res.status();
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| LinkError::Upstream(e.to_string()))? {
        if body.len() + chunk.len() > PAIR_MAX_BYTES {
            return Err(LinkError::Upstream("hub response exceeded 64 KiB".to_owned()));
        }
        body.extend_from_slice(&chunk);
    }
    match status {
        StatusCode::OK => {
            let parsed: PairResponse = serde_json::from_slice(&body).map_err(|e| LinkError::Upstream(format!("invalid hub reply: {e}")))?;
            if parsed.kind != "machine" || !valid_machine_id(&parsed.id) || parsed.token.trim().is_empty() {
                return Err(LinkError::Upstream("hub returned invalid machine credentials".to_owned()));
            }
            Ok(SavedLink::Cloudflare { url: base, id: parsed.id, token: parsed.token })
        }
        StatusCode::UNAUTHORIZED => Err(LinkError::InvalidCode),
        StatusCode::TOO_MANY_REQUESTS => Err(LinkError::RateLimited),
        StatusCode::BAD_REQUEST => Err(LinkError::BadCode),
        other => Err(LinkError::Upstream(format!("HTTP {other}"))),
    }
}

pub(crate) enum TunnelIn {
    Text(String),
    Binary,
}

pub(crate) enum UplinkOut {
    Text { conn_id: String, generation: u64, text: String },
    Event { conn_id: String, generation: u64, thread: (String, String), text: String, ack: oneshot::Sender<()> },
    Closed { conn_id: String, generation: u64 },
}

struct DeferredEvent {
    conn_id: String,
    generation: u64,
    text: String,
    ack: oneshot::Sender<()>,
}

struct LinkState {
    saved: Option<SavedLink>,
    online: Arc<AtomicBool>,
    revoked: Arc<AtomicBool>,
    stop: Option<watch::Sender<bool>>,
    task: Option<JoinHandle<()>>,
}

/// Manages this machine's active remote link credentials and Cloudflare uplink supervisor.
pub(crate) struct LinkManager {
    op: tokio::sync::Mutex<()>,
    state: Mutex<LinkState>,
}

impl LinkManager {
    pub(crate) fn open(dir: &Path) -> anyhow::Result<Self> {
        let saved = SavedLink::load(dir)?;
        Ok(Self {
            op: tokio::sync::Mutex::new(()),
            state: Mutex::new(LinkState {
                saved,
                online: Arc::new(AtomicBool::new(false)),
                revoked: Arc::new(AtomicBool::new(false)),
                stop: None,
                task: None,
            }),
        })
    }

    pub(crate) fn get(&self) -> Link {
        let s = lock(&self.state);
        Link {
            via: s.saved.as_ref().map(SavedLink::to_via),
            online: s.online.load(Ordering::Relaxed),
            revoked: s.revoked.load(Ordering::Relaxed),
        }
    }

    pub(crate) fn start(&self, core: &Arc<Core>) {
        let saved = lock(&self.state).saved.clone();
        if let Some(saved) = saved {
            match build_remote(&saved) {
                Ok(remote) => self.activate(core, saved, remote),
                Err(e) => error!(error = %e, "cannot build Cloudflare HttpRemote"),
            }
        }
    }

    pub(crate) fn stop(&self) {
        let (stop, task) = {
            let mut s = lock(&self.state);
            s.online.store(false, Ordering::Relaxed);
            (s.stop.take(), s.task.take())
        };
        if let Some(tx) = stop {
            tx.send_replace(true);
        }
        if let Some(handle) = task {
            handle.abort();
        }
    }

    pub(crate) async fn set(&self, core: &Arc<Core>, dir: &Path, name: &str, choice: LinkChoice) -> Result<(Option<String>, Option<String>), Failure> {
        match choice {
            LinkChoice::Tailscale => Err(Failure { kind: ErrorKind::Unavailable, message: "tailscale is not available in this version".to_owned() }),
            LinkChoice::Cloudflare { url, code } => {
                let Ok(_guard) = self.op.try_lock() else {
                    return Err(Failure { kind: ErrorKind::Unavailable, message: text::ERR_LINK_IN_PROGRESS.to_owned() });
                };
                let saved = pair_cloudflare(&url, &code, name).await.map_err(LinkError::into_failure)?;
                let SavedLink::Cloudflare { ref id, .. } = saved;
                let committed_id = id.clone();
                let remote = build_remote(&saved).map_err(|e| LinkError::Upstream(e.to_string()).into_failure())?;
                saved.save(dir).map_err(|e| LinkError::Io(format!("{e:#}")).into_failure())?;
                self.activate(core, saved, remote);
                Ok((None, Some(committed_id)))
            }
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

    fn activate(&self, core: &Arc<Core>, saved: SavedLink, remote: Arc<HttpRemote>) {
        let SavedLink::Cloudflare { ref url, ref id, ref token } = saved;
        let (url, id, token) = (url.clone(), id.clone(), token.clone());
        let (stop_tx, stop_rx) = watch::channel(false);
        let online = Arc::new(AtomicBool::new(false));
        let revoked = Arc::new(AtomicBool::new(false));
        let (old_stop, old_task) = {
            let mut s = lock(&self.state);
            s.online.store(false, Ordering::Relaxed);
            s.saved = Some(saved);
            s.online = online.clone();
            s.revoked = revoked.clone();
            core.set_remote(Some(remote));
            let handle = tokio::spawn(run_uplink(core.clone(), url, token, id, online, revoked, stop_rx));
            (s.stop.replace(stop_tx), s.task.replace(handle))
        };
        if let Some(tx) = old_stop {
            tx.send_replace(true);
        }
        if let Some(task) = old_task {
            task.abort();
        }
    }
}

impl Drop for LinkManager {
    fn drop(&mut self) {
        self.stop();
    }
}

fn build_remote(saved: &SavedLink) -> Result<Arc<HttpRemote>, crate::remote::RemoteError> {
    let SavedLink::Cloudflare { url, id, token } = saved;
    HttpRemote::new(url, Some(token.clone()), Some(id.clone())).map(Arc::new)
}

async fn ws_send<S>(ws_tx: &mut S, msg: WsMsg, machine_id: &str, action: &str) -> bool
where
    S: SinkExt<WsMsg, Error = WsError> + Unpin,
{
    match timeout(PONG_TIMEOUT, ws_tx.send(msg)).await {
        Ok(Ok(())) => true,
        Ok(Err(e)) => {
            warn!(machine = %machine_id, action, error = %e, "cloudflare uplink write failed");
            false
        }
        Err(_) => {
            warn!(machine = %machine_id, action, "cloudflare uplink write timed out");
            false
        }
    }
}

async fn run_uplink(
    core: Arc<Core>,
    base_url: String,
    token: String,
    machine_id: String,
    online: Arc<AtomicBool>,
    revoked_flag: Arc<AtomicBool>,
    mut stop_rx: watch::Receiver<bool>,
) {
    let ws_url = match uplink_url(&base_url) {
        Ok(u) => u,
        Err(e) => {
            error!(error = ?e, "invalid Cloudflare uplink URL");
            return;
        }
    };
    let mut attempt = 0usize;
    loop {
        if *stop_rx.borrow() {
            break;
        }
        let mut req = match ws_url.as_str().into_client_request() {
            Ok(r) => r,
            Err(e) => {
                error!(error = %e, "cannot build uplink WebSocket request");
                return;
            }
        };
        let Ok(auth) = HeaderValue::from_str(&format!("Bearer {token}")) else {
            error!("invalid machine token header");
            return;
        };
        req.headers_mut().insert(AUTHORIZATION, auth);
        match HeaderValue::from_str(core.machine_name()) {
            Ok(name_val) => {
                req.headers_mut().insert(HeaderName::from_static(MACHINE_NAME_HEADER), name_val);
            }
            Err(e) => warn!(machine = %machine_id, name = %core.machine_name(), error = %e, "machine name is not a valid HTTP header; omitting header"),
        }
        let mut cfg = WebSocketConfig::default();
        cfg.max_message_size = Some(MAX_UPLINK_WS_BYTES);
        cfg.max_frame_size = Some(MAX_UPLINK_WS_BYTES);

        let dialed = tokio::select! {
            res = timeout(DIAL_TIMEOUT, connect_async_with_config(req, Some(cfg), false)) => res,
            _ = stop_rx.changed() => break,
        };
        let stream = match dialed {
            Ok(Ok((stream, _))) => {
                attempt = 0;
                info!(machine = %machine_id, url = %base_url, "cloudflare uplink connected");
                stream
            }
            Ok(Err(WsError::Http(resp))) if matches!(resp.status().as_u16(), 401 | 403) => {
                warn!(machine = %machine_id, status = %resp.status(), "cloudflare uplink rejected; stopping reconnect");
                core.mark_link_revoked(&revoked_flag);
                return;
            }
            Ok(Err(e)) => {
                warn!(machine = %machine_id, error = %e, "cloudflare uplink connect failed");
                if !wait_backoff(&mut attempt, &mut stop_rx).await {
                    return;
                }
                continue;
            }
            Err(_) => {
                warn!(machine = %machine_id, "cloudflare uplink dial timed out");
                if !wait_backoff(&mut attempt, &mut stop_rx).await {
                    return;
                }
                continue;
            }
        };

        online.store(true, Ordering::Relaxed);
        let revoked = drive_uplink(&core, stream, &machine_id, &mut stop_rx).await;
        online.store(false, Ordering::Relaxed);
        if revoked {
            core.mark_link_revoked(&revoked_flag);
        }
        if revoked || *stop_rx.borrow() {
            info!(machine = %machine_id, revoked, "cloudflare uplink stopped");
            return;
        }
        if !wait_backoff(&mut attempt, &mut stop_rx).await {
            return;
        }
    }
    online.store(false, Ordering::Relaxed);
}

async fn wait_backoff(attempt: &mut usize, stop_rx: &mut watch::Receiver<bool>) -> bool {
    let delay = Duration::from_millis(BACKOFF_MS[(*attempt).min(BACKOFF_MS.len() - 1)]);
    *attempt = attempt.saturating_add(1);
    tokio::select! {
        _ = sleep(delay) => true,
        _ = stop_rx.changed() => false,
    }
}

/// Multiplexes remote client tunnels over one `/api/uplink` WebSocket, pacing event frames to <= 4/s per thread across all tunnels.
async fn drive_uplink(
    core: &Arc<Core>,
    stream: crate::remote::Upstream,
    machine_id: &str,
    stop_rx: &mut watch::Receiver<bool>,
) -> bool {
    let (mut ws_tx, mut ws_rx) = stream.split();
    let (out_tx, mut out_rx) = mpsc::channel::<UplinkOut>(256);
    let mut tunnels: HashMap<String, (u64, mpsc::Sender<TunnelIn>)> = HashMap::new();
    let mut thread_next_at: HashMap<(String, String), Instant> = HashMap::new();
    let mut deferred: HashMap<(String, String), VecDeque<DeferredEvent>> = HashMap::new();
    let mut next_gen = 1u64;
    let mut revoked = false;

    // Initial auto-response ping confirms keepalive path with 0 DO wakeups.
    if !ws_send(&mut ws_tx, WsMsg::Text("ping".into()), machine_id, "initial ping").await {
        return false;
    }
    let mut awaiting_pong = Some(Instant::now());
    let mut ping_tick = interval(PING_INTERVAL);
    ping_tick.tick().await;

    loop {
        let next_due = deferred.keys().filter_map(|k| thread_next_at.get(k).copied()).min();
        tokio::select! {
            _ = stop_rx.changed() => break,
            msg = ws_rx.next() => match msg {
                Some(Ok(WsMsg::Ping(data))) => {
                    if !ws_send(&mut ws_tx, WsMsg::Pong(data), machine_id, "pong").await {
                        break;
                    }
                }
                Some(Ok(WsMsg::Pong(_))) => {}
                Some(Ok(WsMsg::Close(frame))) => {
                    if frame.as_ref().is_some_and(|f| u16::from(f.code) == CLOSE_REVOKED) {
                        warn!(machine = %machine_id, "cloudflare uplink closed: machine revoked");
                        revoked = true;
                    }
                    break;
                }
                Some(Ok(raw @ (WsMsg::Text(_) | WsMsg::Binary(_)))) => match decode_hub_frame(&raw) {
                    Some(HubFrame::Pong) => awaiting_pong = None,
                    Some(HubFrame::Open(conn_id)) => {
                        let generation = next_gen;
                        next_gen += 1;
                        let (in_tx, in_rx) = mpsc::channel(128);
                        tunnels.insert(conn_id.clone(), (generation, in_tx));
                        tokio::spawn(server::serve_tunnel(core.clone(), conn_id, generation, in_rx, out_tx.clone()));
                    }
                    Some(HubFrame::Close(conn_id)) => {
                        tunnels.remove(&conn_id);
                    }
                    Some(HubFrame::Text { conn_id, data }) => {
                        if let Some((_, tx)) = tunnels.get(&conn_id)
                            && tx.try_send(TunnelIn::Text(data)).is_err()
                        {
                            warn!(machine = %machine_id, %conn_id, "remote tunnel inbox overflowed; closing tunnel");
                            tunnels.remove(&conn_id);
                            if !ws_send(&mut ws_tx, WsMsg::Text(encode_close(&conn_id).into()), machine_id, "overflow close").await {
                                break;
                            }
                        }
                    }
                    Some(HubFrame::Binary { conn_id, .. }) => {
                        if let Some((_, tx)) = tunnels.get(&conn_id)
                            && tx.try_send(TunnelIn::Binary).is_err()
                        {
                            warn!(machine = %machine_id, %conn_id, "remote tunnel inbox overflowed on binary frame; closing tunnel");
                            tunnels.remove(&conn_id);
                            if !ws_send(&mut ws_tx, WsMsg::Text(encode_close(&conn_id).into()), machine_id, "binary overflow close").await {
                                break;
                            }
                        }
                    }
                    None => {
                        warn!(machine = %machine_id, "unrecognized frame on cloudflare uplink; reconnecting");
                        break;
                    }
                },
                Some(Ok(WsMsg::Frame(_))) => {}
                Some(Err(e)) => {
                    debug!(machine = %machine_id, error = %e, "cloudflare uplink recv failed");
                    break;
                }
                None => break,
            },
            Some(out) = out_rx.recv() => match out {
                UplinkOut::Text { conn_id, generation, text } => {
                    if tunnels.get(&conn_id).is_some_and(|(g, _)| *g == generation)
                        && !ws_send(&mut ws_tx, WsMsg::Text(encode_text(&conn_id, &text).into()), machine_id, "tunnel text").await
                    {
                        break;
                    }
                }
                UplinkOut::Event { conn_id, generation, thread, text, ack } => {
                    if tunnels.get(&conn_id).is_none_or(|(g, _)| *g != generation) || ack.is_closed() {
                        continue;
                    }
                    let now = Instant::now();
                    let ready = deferred.get(&thread).is_none_or(VecDeque::is_empty)
                        && thread_next_at.get(&thread).is_none_or(|&t| t <= now);
                    if ready {
                        if !ws_send(&mut ws_tx, WsMsg::Text(encode_text(&conn_id, &text).into()), machine_id, "tunnel event").await {
                            break;
                        }
                        let after = Instant::now();
                        thread_next_at.insert(thread, after + COALESCE_WINDOW);
                        thread_next_at.retain(|k, t| *t > after || deferred.contains_key(k));
                        let _ = ack.send(());
                    } else {
                        deferred.entry(thread).or_default().push_back(DeferredEvent { conn_id, generation, text, ack });
                    }
                }
                UplinkOut::Closed { conn_id, generation } => {
                    if tunnels.get(&conn_id).is_some_and(|(g, _)| *g == generation) {
                        tunnels.remove(&conn_id);
                        if !ws_send(&mut ws_tx, WsMsg::Text(encode_close(&conn_id).into()), machine_id, "tunnel close").await {
                            break;
                        }
                    }
                }
            },
            _ = async {
                match next_due {
                    Some(due) => sleep_until(due).await,
                    None => std::future::pending().await,
                }
            }, if next_due.is_some() => {
                if !flush_due_events(&mut ws_tx, &tunnels, &mut deferred, &mut thread_next_at, machine_id).await {
                    break;
                }
            }
            _ = ping_tick.tick() => {
                if let Some(sent_at) = awaiting_pong {
                    if sent_at.elapsed() >= PONG_TIMEOUT {
                        warn!(machine = %machine_id, "cloudflare uplink pong timed out; reconnecting");
                        break;
                    }
                } else {
                    if !ws_send(&mut ws_tx, WsMsg::Text("ping".into()), machine_id, "keepalive ping").await {
                        break;
                    }
                    awaiting_pong = Some(Instant::now());
                }
            }
        }
    }
    tunnels.clear();
    match timeout(Duration::from_secs(2), ws_tx.send(WsMsg::Close(None))).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => debug!(machine = %machine_id, error = %e, "cloudflare uplink teardown close failed"),
        Err(_) => debug!(machine = %machine_id, "cloudflare uplink teardown close timed out"),
    }
    revoked
}

async fn flush_due_events<S>(
    ws_tx: &mut S,
    tunnels: &HashMap<String, (u64, mpsc::Sender<TunnelIn>)>,
    deferred: &mut HashMap<(String, String), VecDeque<DeferredEvent>>,
    thread_next_at: &mut HashMap<(String, String), Instant>,
    machine_id: &str,
) -> bool
where
    S: SinkExt<WsMsg, Error = WsError> + Unpin,
{
    let now = Instant::now();
    let ready_keys: Vec<(String, String)> = deferred
        .keys()
        .filter(|k| thread_next_at.get(*k).is_none_or(|&t| t <= now))
        .cloned()
        .collect();
    for key in ready_keys {
        let mut sent = false;
        if let Some(queue) = deferred.get_mut(&key) {
            while let Some(ev) = queue.pop_front() {
                if tunnels.get(&ev.conn_id).is_none_or(|(g, _)| *g != ev.generation) || ev.ack.is_closed() {
                    continue;
                }
                if !ws_send(ws_tx, WsMsg::Text(encode_text(&ev.conn_id, &ev.text).into()), machine_id, "deferred event").await {
                    return false;
                }
                thread_next_at.insert(key.clone(), Instant::now() + COALESCE_WINDOW);
                let _ = ev.ack.send(());
                sent = true;
                break;
            }
            if queue.is_empty() {
                deferred.remove(&key);
            }
        }
        if !sent && !deferred.contains_key(&key) {
            thread_next_at.remove(&key);
        }
    }
    let after = Instant::now();
    thread_next_at.retain(|k, t| *t > after || deferred.contains_key(k));
    true
}

#[derive(Deserialize)]
struct CoreFile {
    port: u16,
    token: String,
}

#[derive(Deserialize)]
struct LinkSetResult {
    #[serde(default)]
    id: Option<String>,
}

#[derive(Deserialize)]
struct LinkSetReply {
    #[serde(default)]
    result: Option<LinkSetResult>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientFrame {
    Hello { version: u32 },
    Reply { id: u64, reply: LinkSetReply },
    Fail { id: u64, error: Failure },
    #[serde(other)]
    Other,
}

/// Entry point for `ely link cloudflare <url> <code>`.
pub fn cli_cloudflare(url: &str, code: &str) -> anyhow::Result<()> {
    let home = home::home()?;
    let dir = home::data_dir(&home);
    let name = gethostname::gethostname().to_string_lossy().into_owned();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let line = rt.block_on(cli_cloudflare_in(&dir, url, code, &name))?;
    println!("{line}");
    Ok(())
}

/// Checks `core.lock` then `core.live.lock`: pairs offline when idle, sends `link.set` only when a live Core owns `core.json`.
pub async fn cli_cloudflare_in(dir: &Path, raw_url: &str, raw_code: &str, hostname: &str) -> anyhow::Result<String> {
    let base = normalize_base(raw_url).map_err(|_| LinkError::BadUrl(raw_url.trim().to_owned()).into_cli_error())?;
    let code = normalize_code(raw_code).ok_or_else(|| LinkError::BadCode.into_cli_error())?;

    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let lock_path = dir.join("core.lock");
    let lock_file = open_lock(&lock_path).with_context(|| lock_path.display().to_string())?;
    match lock_file.try_lock() {
        Ok(()) => {
            let saved = pair_cloudflare(&base, &code, hostname).await.map_err(LinkError::into_cli_error)?;
            saved.save(dir)?;
            let SavedLink::Cloudflare { url, id, .. } = saved;
            Ok(text::LINK_CLOUDFLARE_SAVED.replace("{url}", &url).replace("{id}", &id))
        }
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
            let id = live_link_set(dir, &base, &code).await?;
            Ok(text::LINK_CLOUDFLARE_OK.replace("{url}", &base).replace("{id}", &id))
        }
        Err(TryLockError::Error(e)) => Err(e).with_context(|| lock_path.display().to_string()),
    }
}

pub(crate) fn open_lock(path: &Path) -> std::io::Result<File> {
    let mut opts = File::options();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(IoErrorKind::InvalidInput, "lock path is not a regular file"));
    }
    Ok(file)
}

async fn live_link_set(dir: &Path, url: &str, code: &str) -> anyhow::Result<String> {
    let path = dir.join("core.json");
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == IoErrorKind::NotFound => bail!(text::ERR_LINK_LOCKED),
        Err(e) => return Err(anyhow::Error::new(e).context(path.display().to_string())),
    };
    let core: CoreFile = serde_json::from_str(&raw).with_context(|| path.display().to_string())?;
    let ws_url = format!("ws://127.0.0.1:{}/api/m/local", core.port);
    let mut req = ws_url.into_client_request()?;
    let Ok(auth) = HeaderValue::from_str(&format!("Bearer {}", core.token)) else {
        bail!("invalid token in core.json");
    };
    req.headers_mut().insert(AUTHORIZATION, auth);
    let mut stream = match timeout(Duration::from_secs(5), connect_async_with_config(req, None, false)).await {
        Ok(Ok((s, _))) => s,
        Ok(Err(WsError::Io(e))) if e.kind() == IoErrorKind::ConnectionRefused => bail!(text::ERR_LINK_LOCKED),
        Ok(Err(e)) => return Err(anyhow::Error::new(e)),
        Err(_) => bail!("timed out connecting to local Core"),
    };

    match timeout(Duration::from_secs(5), stream.next()).await {
        Ok(Some(Ok(WsMsg::Text(t)))) => match serde_json::from_str::<ClientFrame>(t.as_str()).context("malformed hello from local Core")? {
            ClientFrame::Hello { version } if version == VERSION => {}
            ClientFrame::Hello { version } => bail!("local Core protocol version {version}; expected {VERSION}"),
            _ => bail!("expected hello frame from local Core"),
        },
        Ok(Some(Ok(other))) => bail!("unexpected non-text hello frame from local Core: {other:?}"),
        Ok(Some(Err(e))) => return Err(anyhow::Error::new(e).context("read hello from local Core failed")),
        Ok(None) => bail!("local Core closed connection before hello"),
        Err(_) => bail!("timed out waiting for hello from local Core"),
    }
    let body = serde_json::to_string(&Request {
        id: 1,
        call: Call::LinkSet(LinkChoice::Cloudflare { url: url.to_owned(), code: code.to_owned() }),
    })?;
    stream.send(WsMsg::Text(body.into())).await?;

    let wait = timeout(CLI_TIMEOUT, async {
        while let Some(item) = stream.next().await {
            match item.context("read from local Core failed")? {
                WsMsg::Ping(_) | WsMsg::Pong(_) => continue,
                WsMsg::Close(_) => bail!("local Core closed connection before replying to link.set"),
                WsMsg::Text(t) => match serde_json::from_str::<ClientFrame>(t.as_str()).context("malformed frame from local Core")? {
                    ClientFrame::Reply { id: 1, reply } => {
                        return reply.result.and_then(|r| r.id).ok_or_else(|| anyhow::anyhow!("Core reply missing machine id"));
                    }
                    ClientFrame::Fail { id: 1, error } => return Err(failure_to_cli(error)),
                    _ => {}
                },
                other => bail!("unexpected non-text frame from local Core: {other:?}"),
            }
        }
        bail!("local Core closed connection before replying to link.set")
    })
    .await;
    if let Err(e) = stream.close(None).await {
        debug!(error = %e, "CLI close on local Core failed");
    }
    wait.unwrap_or_else(|_| Err(anyhow::anyhow!("timed out waiting for link.set reply")))
}

fn failure_to_cli(f: Failure) -> anyhow::Error {
    match f.kind {
        ErrorKind::InvalidCode => anyhow::anyhow!(text::ERR_LINK_CODE),
        ErrorKind::RateLimited => anyhow::anyhow!(text::ERR_LINK_RATE_LIMITED),
        ErrorKind::Upstream => anyhow::anyhow!(text::ERR_LINK_HUB.replace("{error}", &f.message)),
        _ => anyhow::anyhow!(f.message),
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[tokio::test]
    async fn stale_revoke_does_not_clear_replacement_remote_binding() {
        let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
        let tmp = repo.join(".tmp");
        fs::create_dir_all(&tmp).unwrap();
        let tmp = fs::canonicalize(&tmp).unwrap();
        assert!(tmp.starts_with(&repo) && tmp != repo);
        let dir = tmp.join(format!("unit-link-revoke-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let dir = fs::canonicalize(&dir).unwrap();
        assert_eq!(dir.parent(), Some(tmp.as_path()));

        let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
        let mgr = LinkManager::open(&dir).unwrap();
        let first = SavedLink::Cloudflare { url: "http://127.0.0.1:1".into(), id: "m_old1".into(), token: "tok1".into() };
        let second = SavedLink::Cloudflare { url: "http://127.0.0.1:1".into(), id: "m_new2".into(), token: "tok2".into() };
        mgr.activate(&core, first.clone(), build_remote(&first).unwrap());
        let old_flag = lock(&mgr.state).revoked.clone();
        mgr.activate(&core, second.clone(), build_remote(&second).unwrap());
        let new_flag = lock(&mgr.state).revoked.clone();
        assert!(core.has_remote());

        // Stale revocation from the replaced binding must leave the new remote and status intact.
        mgr.mark_revoked(&core, &old_flag);
        assert!(core.has_remote());
        assert!(!mgr.get().revoked);

        // Revocation matching the current binding clears remote and marks revoked=true.
        mgr.mark_revoked(&core, &new_flag);
        assert!(!core.has_remote());
        assert!(mgr.get().revoked);
        assert!(!mgr.get().online);

        mgr.stop();
        drop(mgr);
        drop(core);
        fs::remove_dir_all(&dir).unwrap();
    }
}

//! Cloudflare Hub pairing (`POST /api/pair`), `/api/uplink` wire framing, and multi-tunnel multiplexing.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::{Instant, interval, sleep_until, timeout};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tracing::{debug, error, info, warn};

use crate::link::{COALESCE_WINDOW, LinkError, MAX_UPLINK_WS_BYTES, PAIR_TIMEOUT, SavedLink, TunnelIn, UplinkOut, wait_backoff};
use crate::remote::{HttpRemote, normalize_base, valid_machine_id};
use crate::server::{self, Core};

const BIN_TAG: u8 = 0x42;
const CLOSE_REVOKED: u16 = 4001;
const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PAIR_MAX_BYTES: usize = 64 * 1024;
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
const PING_INTERVAL: Duration = Duration::from_secs(25);
const PONG_TIMEOUT: Duration = Duration::from_secs(15);
/// Bytes a second of the slowest uplink a full page must still get through.
const SLOWEST: f64 = 64.0 * 1024.0;
/// An uplink or tailnet helper up this long resets the backoff; one that ended sooner keeps backing off (another Core replacing it, a helper that crashes once started).
pub(super) const STABLE: Duration = Duration::from_secs(30);
const MACHINE_NAME_HEADER: &str = "x-ely-machine-name";

/// Normalizes a user-typed 8-character pairing code (case-insensitive, ignores spaces and dashes).
pub fn normalize_code(raw: &str) -> Option<String> {
    let cleaned: String = raw.chars().filter(|c| !c.is_whitespace() && *c != '-').map(|c| c.to_ascii_uppercase()).collect();
    if cleaned.len() != 8 || !cleaned.bytes().all(|b| CODE_ALPHABET.contains(&b)) {
        return None;
    }
    Some(cleaned)
}

/// The host name as the hub takes it: trimmed as JavaScript trims, cut to 64 UTF-16 units; None when blank.
pub(crate) fn hub_name(name: &str) -> Option<String> {
    let space = |c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}';
    let mut units = 0;
    let cut: String = name.trim_matches(space).chars().take_while(|c| {
        units += c.len_utf16();
        units <= 64
    }).collect();
    let cut = cut.trim_matches(space);
    (!cut.is_empty()).then(|| cut.to_owned())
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
    let name = hub_name(machine_name).ok_or_else(|| LinkError::Upstream(format!("host name {machine_name:?} is blank")))?;
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(PAIR_TIMEOUT)
        .timeout(PAIR_TIMEOUT)
        .build()
        .map_err(|e| LinkError::Upstream(e.to_string()))?;
    let endpoint = format!("{base}/api/pair");
    let mut res = http
        .post(&endpoint)
        .json(&serde_json::json!({ "code": code, "kind": "machine", "name": name }))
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
        other => {
            let said: String = String::from_utf8_lossy(&body).chars().take(500).collect();
            warn!(status = %other, body = %said, "hub refused pairing");
            Err(LinkError::Upstream(format!("HTTP {other}: {said}")))
        }
    }
}

pub(crate) fn build_remote(saved: &SavedLink) -> Result<Arc<HttpRemote>, crate::remote::RemoteError> {
    let SavedLink::Cloudflare { url, id, token } = saved else {
        return Err(crate::remote::RemoteError::Upstream("expected Cloudflare link".to_owned()));
    };
    HttpRemote::new(url, Some(token.clone()), Some(id.clone())).map(Arc::new)
}

struct DeferredEvent {
    conn_id: String,
    generation: u64,
    text: String,
    ack: oneshot::Sender<()>,
}

/// The time `bytes` get to reach the hub and be answered: PONG_TIMEOUT more than an uplink of SLOWEST takes for them.
fn allowed(bytes: usize) -> Duration {
    PONG_TIMEOUT + Duration::from_secs_f64(bytes as f64 / SLOWEST)
}

/// The writing half of an uplink.
struct Wire<'a, S> {
    tx: S,
    machine: &'a str,
    /// Bytes that no answered ping has followed, so they may still be on their way with the next answer behind them.
    unanswered: usize,
    /// Those of them written after the last ping, which its answer says nothing about.
    after_ping: usize,
}

impl<S: SinkExt<WsMsg, Error = WsError> + Unpin> Wire<'_, S> {
    async fn send(&mut self, msg: WsMsg, action: &str) -> bool {
        let bytes = msg.len();
        self.unanswered += bytes;
        self.after_ping += bytes;
        match timeout(allowed(bytes), self.tx.send(msg)).await {
            Ok(Ok(())) => true,
            Ok(Err(e)) => {
                warn!(machine = %self.machine, action, error = %e, "cloudflare uplink write failed");
                false
            }
            Err(_) => {
                warn!(machine = %self.machine, action, bytes, "cloudflare uplink write timed out");
                false
            }
        }
    }

    async fn ping(&mut self, action: &str) -> bool {
        let sent = self.send(WsMsg::Text("ping".into()), action).await;
        self.after_ping = 0;
        sent
    }

    /// The last ping was answered.
    fn answered(&mut self) {
        self.unanswered = self.after_ping;
    }

    /// Whether a ping sent at `at` should have been answered by now.
    fn overdue(&self, at: Instant) -> bool {
        at.elapsed() >= allowed(self.unanswered)
    }
}

pub(crate) async fn run_uplink(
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
        match hub_name(core.machine_name()).map(|name| HeaderValue::from_str(&name)) {
            Some(Ok(name_val)) => {
                req.headers_mut().insert(HeaderName::from_static(MACHINE_NAME_HEADER), name_val);
            }
            Some(Err(e)) => warn!(machine = %machine_id, name = %core.machine_name(), error = %e, "machine name is not a valid HTTP header; omitting header"),
            None => warn!(machine = %machine_id, name = %core.machine_name(), "machine name is blank; omitting header"),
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
                info!(machine = %machine_id, url = %base_url, "cloudflare uplink connected");
                stream
            }
            Ok(Err(WsError::Http(resp))) if resp.status() == StatusCode::UNAUTHORIZED => {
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
        let up = Instant::now();
        let revoked = drive_uplink(&core, stream, &machine_id, &mut stop_rx).await;
        online.store(false, Ordering::Relaxed);
        if revoked {
            core.mark_link_revoked(&revoked_flag);
        }
        if revoked || *stop_rx.borrow() {
            info!(machine = %machine_id, revoked, "cloudflare uplink stopped");
            return;
        }
        if up.elapsed() >= STABLE {
            attempt = 0;
        } else {
            warn!(machine = %machine_id, lasted = ?up.elapsed(), attempt, "cloudflare uplink closed soon after connecting; backing off");
        }
        if !wait_backoff(&mut attempt, &mut stop_rx).await {
            return;
        }
    }
    online.store(false, Ordering::Relaxed);
}

/// Multiplexes remote client tunnels over one `/api/uplink` WebSocket, pacing event frames to <= 4/s per thread across all tunnels.
async fn drive_uplink(
    core: &Arc<Core>,
    stream: crate::remote::Upstream,
    machine_id: &str,
    stop_rx: &mut watch::Receiver<bool>,
) -> bool {
    let (tx, mut ws_rx) = stream.split();
    let mut wire = Wire { tx, machine: machine_id, unanswered: 0, after_ping: 0 };
    let (out_tx, mut out_rx) = mpsc::channel::<UplinkOut>(256);
    let mut tunnels: HashMap<String, (u64, mpsc::Sender<TunnelIn>)> = HashMap::new();
    let mut thread_next_at: HashMap<(String, String), Instant> = HashMap::new();
    let mut deferred: HashMap<(String, String), VecDeque<DeferredEvent>> = HashMap::new();
    let mut next_gen = 1u64;
    let mut revoked = false;

    // Initial auto-response ping confirms keepalive path with 0 DO wakeups.
    if !wire.ping("initial ping").await {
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
                    if !wire.send(WsMsg::Pong(data), "pong").await {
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
                    Some(HubFrame::Pong) => {
                        awaiting_pong = None;
                        wire.answered();
                    }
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
                            if !wire.send(WsMsg::Text(encode_close(&conn_id).into()), "overflow close").await {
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
                            if !wire.send(WsMsg::Text(encode_close(&conn_id).into()), "binary overflow close").await {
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
                        && !wire.send(WsMsg::Text(encode_text(&conn_id, &text).into()), "tunnel text").await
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
                        if !wire.send(WsMsg::Text(encode_text(&conn_id, &text).into()), "tunnel event").await {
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
                        if !wire.send(WsMsg::Text(encode_close(&conn_id).into()), "tunnel close").await {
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
                if !flush_due_events(&mut wire, &tunnels, &mut deferred, &mut thread_next_at).await {
                    break;
                }
            }
            _ = ping_tick.tick() => {
                if let Some(sent_at) = awaiting_pong {
                    if wire.overdue(sent_at) {
                        warn!(machine = %machine_id, "cloudflare uplink pong timed out; reconnecting");
                        break;
                    }
                } else {
                    if !wire.ping("keepalive ping").await {
                        break;
                    }
                    awaiting_pong = Some(Instant::now());
                }
            }
        }
    }
    tunnels.clear();
    match timeout(Duration::from_secs(2), wire.tx.send(WsMsg::Close(None))).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => debug!(machine = %machine_id, error = %e, "cloudflare uplink teardown close failed"),
        Err(_) => debug!(machine = %machine_id, "cloudflare uplink teardown close timed out"),
    }
    revoked
}

async fn flush_due_events<S>(
    wire: &mut Wire<'_, S>,
    tunnels: &HashMap<String, (u64, mpsc::Sender<TunnelIn>)>,
    deferred: &mut HashMap<(String, String), VecDeque<DeferredEvent>>,
    thread_next_at: &mut HashMap<(String, String), Instant>,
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
                if !wire.send(WsMsg::Text(encode_text(&ev.conn_id, &ev.text).into()), "deferred event").await {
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

#[cfg(test)]
mod wire_tests {
    use super::*;

    /// A page of a thread at its largest, tunnel header included.
    const PAGE: usize = (4 << 20) + 80;

    /// An uplink that carries `rate` bytes a second.
    fn wire(rate: f64) -> Wire<'static, impl SinkExt<WsMsg, Error = WsError> + Unpin> {
        let tx = Box::pin(futures_util::sink::unfold((), move |(), msg: WsMsg| async move {
            tokio::time::sleep(Duration::from_secs_f64(msg.len() as f64 / rate)).await;
            Ok(())
        }));
        Wire { tx, machine: "m", unanswered: 0, after_ping: 0 }
    }

    fn text(bytes: usize) -> WsMsg {
        WsMsg::Text("x".repeat(bytes).into())
    }

    /// I95: a full page gets through any uplink of 64 KiB/s or more, and its slowness never counts as a missing pong; a dead uplink fails a small frame after 15 s and a full page within 80 s.
    #[tokio::test(start_paused = true)]
    async fn i95_a_page_gets_through_a_slow_uplink_and_a_dead_one_is_given_up() {
        for rate in [64.0, 100.0, 280.0, 5000.0] {
            let mut wire = wire(rate * 1024.0);
            assert!(wire.ping("ping").await);
            let pinged = Instant::now();
            assert!(wire.send(text(PAGE), "page").await, "a page is cut off at {rate} KiB/s");
            assert!(!wire.overdue(pinged), "the pong behind a page is missed at {rate} KiB/s");
            // The answer to the first ping says nothing of the page after it, which a socket's buffer may still hold.
            wire.answered();
            assert!(wire.ping("next").await);
            let (next, page) = (Instant::now(), Duration::from_secs_f64(PAGE as f64 / (rate * 1024.0)));
            tokio::time::sleep(page).await;
            assert!(!wire.overdue(next), "the page before a ping is forgotten at {rate} KiB/s");
            wire.answered();
            tokio::time::sleep(Duration::from_secs(15)).await;
            assert!(wire.overdue(next) && wire.unanswered == 0, "an answered ping leaves nothing to wait for");
        }
        for (bytes, least, most) in [(4, 15, 16), (PAGE, 60, 80)] {
            let mut wire = wire(1e-9);
            let start = Instant::now();
            assert!(!wire.send(text(bytes), "dead").await);
            let took = start.elapsed().as_secs();
            assert!((least..most).contains(&took), "{bytes} bytes: given up after {took} s");
        }
        let mut wire = wire(1024.0);
        assert!(wire.ping("alone").await);
        let pinged = Instant::now();
        tokio::time::sleep(Duration::from_secs(16)).await;
        assert!(wire.overdue(pinged), "a ping alone is answered within 15 s");
    }
}

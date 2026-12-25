//! Remote backend for Core: lists peer machines and dials WebSocket tunnels with the same HTTP/WS shape as the hub.

use std::collections::{HashSet, VecDeque};
use std::fmt;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use axum::http::{HeaderValue, header};
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};
use tracing::{debug, info, warn};

use crate::protocol::{LOCAL, Machine};

/// Maximum WebSocket message and frame size relayed through Core (matches NSH's 8 MiB limit).
pub const MAX_WS_BYTES: usize = 8 << 20;
/// The Tailscale login, percent-encoded, whose machine a tunnel is asked for.
pub(crate) const LOGIN_HEADER: &str = "x-ely-login";
/// Maximum HTTP response body for `GET /api/machines`.
const MAX_DIR_BYTES: usize = 4 << 20;
/// Bytes, slots included, of client frames the relay holds beyond its 64-frame queue; past this it stops reading the client.
const MAX_HELD_BYTES: usize = 64 << 20;
/// Past the held cap the client is not read, so its leave is seen only after upstream takes held frames; the tunnel closes once upstream takes none for this long.
const STALL: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type Upstream = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteError {
    InvalidId(String),
    NotFound(String),
    Offline(String),
    Unauthorized(String),
    Upstream(String),
}

impl fmt::Display for RemoteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId(m) => write!(f, "invalid machine id: {m}"),
            Self::NotFound(m) => write!(f, "machine not found: {m}"),
            Self::Offline(m) => write!(f, "machine offline: {m}"),
            Self::Unauthorized(m) => write!(f, "remote authorization failed: {m}"),
            Self::Upstream(m) => write!(f, "remote backend failed: {m}"),
        }
    }
}

impl std::error::Error for RemoteError {}

/// Remote machine directory and tunnel dialer; Cloudflare (T38) and Tailscale (T39) plug into Core through this trait.
pub trait Remote: Send + Sync {
    fn machines(&self) -> BoxFuture<'_, Result<Vec<Machine>, RemoteError>>;
    /// `login` is the caller's `X-Ely-Login`, an email address passed on to this machine's own Tailscale helper only, which refuses a machine of another login.
    fn tunnel<'a>(&'a self, id: &'a str, login: Option<&'a HeaderValue>) -> BoxFuture<'a, Result<Upstream, RemoteError>>;
}

/// Validates a machine ID path segment: ASCII letters, digits, `-`, `_`, `.` (never `.`, `..`, empty, or over 128 bytes).
pub fn valid_machine_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id != "."
        && id != ".."
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Normalizes a remote HTTP(S) base URL and strips trailing slashes; rejects credentials, queries, and fragments.
pub fn normalize_base(raw: &str) -> Result<String, RemoteError> {
    let trimmed = raw.trim();
    let after_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| RemoteError::Upstream(format!("remote URL must use http:// or https://: {raw:?}")))?;
    if after_scheme.is_empty() || after_scheme.starts_with('/') {
        return Err(RemoteError::Upstream(format!("invalid remote URL: {raw:?}")));
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| RemoteError::Upstream(format!("invalid remote URL {raw:?}: {e}")))?;
    if parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(RemoteError::Upstream(format!("invalid remote URL: {raw:?}")));
    }
    let loopback = match parsed.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    if parsed.scheme() == "http" && !loopback {
        return Err(RemoteError::Upstream(format!("remote URL must use https:// unless it is loopback: {raw:?}")));
    }
    Ok(parsed.as_str().trim_end_matches('/').to_owned())
}

/// Converts an `http://` or `https://` base URL to `ws://` or `wss://` with `/api/m/<id>`.
pub fn tunnel_url(base: &str, id: &str) -> Result<String, RemoteError> {
    if !valid_machine_id(id) {
        return Err(RemoteError::InvalidId(id.to_owned()));
    }
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(RemoteError::Upstream(format!("invalid remote base: {base:?}")));
    };
    Ok(format!("{ws_base}/api/m/{id}"))
}

/// Hub-shaped HTTP + WebSocket remote backend (`GET /api/machines`, `WS /api/m/<id>`).
pub struct HttpRemote {
    base: String,
    /// The `Authorization` each request carries.
    bearer: Option<HeaderValue>,
    self_id: Option<String>,
    http: reqwest::Client,
    /// The backend is this machine's own Tailscale helper, not a hub.
    helper: bool,
}

impl HttpRemote {
    pub fn new(base: &str, token: Option<String>, self_id: Option<String>) -> Result<Self, RemoteError> {
        Self::build(base, token, self_id, false)
    }

    /// Creates an `HttpRemote` for a loopback helper process with HTTP/HTTPS proxies disabled so tokens never leave loopback.
    pub fn new_local(base: &str, token: Option<String>) -> Result<Self, RemoteError> {
        Self::build(base, token, None, true)
    }

    fn build(base: &str, token: Option<String>, self_id: Option<String>, helper: bool) -> Result<Self, RemoteError> {
        let base = normalize_base(base)?;
        if let Some(id) = &self_id
            && !valid_machine_id(id)
        {
            return Err(RemoteError::InvalidId(id.clone()));
        }
        let bearer = token.map(|t| format!("Bearer {t}").parse()).transpose().map_err(|e| RemoteError::Upstream(format!("invalid bearer token header: {e}")))?;
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(REQUEST_TIMEOUT)
            .timeout(REQUEST_TIMEOUT);
        if helper {
            builder = builder.no_proxy();
        }
        let http = builder.build().map_err(|e| RemoteError::Upstream(format!("build http client: {e}")))?;
        Ok(Self { base, bearer, self_id, http, helper })
    }
}

impl Remote for HttpRemote {
    fn machines(&self) -> BoxFuture<'_, Result<Vec<Machine>, RemoteError>> {
        Box::pin(async move {
            let url = format!("{}/api/machines", self.base);
            let mut req = self.http.get(&url);
            if let Some(auth) = &self.bearer {
                req = req.header(header::AUTHORIZATION, auth);
            }
            let mut res = req.send().await.map_err(|e| RemoteError::Upstream(format!("GET {url}: {e}")))?;
            let status = res.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                return Err(RemoteError::Unauthorized(format!("GET {url}: {status}")));
            }
            if !status.is_success() {
                return Err(RemoteError::Upstream(format!("GET {url}: {status}")));
            }
            let mut body = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| RemoteError::Upstream(format!("read {url}: {e}")))? {
                if body.len() + chunk.len() > MAX_DIR_BYTES {
                    return Err(RemoteError::Upstream(format!("machine directory exceeds {MAX_DIR_BYTES} bytes")));
                }
                body.extend_from_slice(&chunk);
            }
            let raw: Vec<Machine> = serde_json::from_slice(&body)
                .map_err(|e| RemoteError::Upstream(format!("parse machine directory: {e}")))?;
            Ok(sanitize_peers(raw, self.self_id.as_deref()))
        })
    }

    fn tunnel<'a>(&'a self, id: &'a str, login: Option<&'a HeaderValue>) -> BoxFuture<'a, Result<Upstream, RemoteError>> {
        Box::pin(async move {
            if id == LOCAL || self.self_id.as_deref() == Some(id) {
                return Err(RemoteError::NotFound(id.to_owned()));
            }
            let url = tunnel_url(&self.base, id)?;
            let mut req = url.as_str().into_client_request().map_err(|e| RemoteError::Upstream(format!("build ws request: {e}")))?;
            if let Some(auth) = &self.bearer {
                req.headers_mut().insert(header::AUTHORIZATION, auth.clone());
            }
            if let Some(login) = login.filter(|_| self.helper) {
                req.headers_mut().insert(LOGIN_HEADER, login.clone());
            }
            let mut config = WebSocketConfig::default();
            config.max_message_size = Some(MAX_WS_BYTES);
            config.max_frame_size = Some(MAX_WS_BYTES);
            let dialed = timeout(REQUEST_TIMEOUT, connect_async_with_config(req, Some(config), false))
                .await
                .map_err(|_| RemoteError::Upstream(format!("tunnel dial timed out for {id}")))?;
            match dialed {
                Ok((stream, _)) => Ok(stream),
                Err(WsError::Http(resp)) => match resp.status().as_u16() {
                    404 => Err(RemoteError::NotFound(id.to_owned())),
                    503 => Err(RemoteError::Offline(id.to_owned())),
                    401 | 403 => Err(RemoteError::Unauthorized(format!("tunnel {id}: {}", resp.status()))),
                    code => Err(RemoteError::Upstream(format!("tunnel {id}: HTTP {code}"))),
                },
                Err(e) => Err(RemoteError::Upstream(format!("tunnel {id}: {e}"))),
            }
        })
    }
}

/// Drops invalid IDs, `local`, self ID, and duplicate entries while keeping peer order.
pub fn sanitize_peers(raw: Vec<Machine>, self_id: Option<&str>) -> Vec<Machine> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for m in raw {
        if m.id == LOCAL || self_id == Some(m.id.as_str()) || !valid_machine_id(&m.id) {
            continue;
        }
        if seen.insert(m.id.clone()) {
            out.push(m);
        }
    }
    out
}

/// Why the upstream-to-client relay half stopped.
enum U2cStop {
    UpstreamClosed,
    ClientWriteFailed,
}

/// A held frame costs its payload and its queue slot, so empty frames count toward the cap too.
fn held_cost(msg: &WsMsg) -> usize {
    msg.len() + std::mem::size_of::<WsMsg>()
}

/// Transparently relays protocol WebSocket frames between the local frontend and a remote machine's upstream tunnel.
pub(crate) async fn relay(client: WebSocket, upstream: Upstream, machine: String, peer: SocketAddr, mut epoch_rx: watch::Receiver<u64>) {
    info!(%peer, %machine, "remote tunnel connected");
    let (mut c_tx, mut c_rx) = client.split();
    let (mut u_tx, mut u_rx) = upstream.split();
    let (c_out_tx, mut c_out_rx) = mpsc::channel::<WsMsg>(64);
    let (pong_tx, mut pong_rx) = mpsc::channel::<WsMsg>(8);

    let drain_timed_out = {
        let m = machine.as_str();
        let (left_tx, mut left_rx) = oneshot::channel::<()>();
        let c2u = async {
            let tx = c_out_tx;
            let (mut held, mut held_bytes, mut left) = (VecDeque::new(), 0usize, Some(left_tx));
            let mut moved = tokio::time::Instant::now();
            loop {
                tokio::select! {
                    biased;
                    permit = tx.reserve(), if !held.is_empty() => {
                        let Ok(permit) = permit else { return Ok::<(), ()>(()) };
                        let msg: WsMsg = held.pop_front().expect("held is not empty");
                        held_bytes -= held_cost(&msg);
                        permit.send(msg);
                        moved = tokio::time::Instant::now();
                    }
                    () = tokio::time::sleep_until(moved + STALL), if held_bytes > MAX_HELD_BYTES => {
                        warn!(%peer, machine = m, held_bytes, "tunnel upstream took no frame for 5 s while the client kept sending; closing");
                        return Err(());
                    }
                    item = c_rx.next(), if left.is_some() && held_bytes <= MAX_HELD_BYTES => {
                        let msg = match item {
                            Some(Ok(Message::Text(text))) => WsMsg::Text(text.as_str().into()),
                            Some(Ok(Message::Binary(bin))) => WsMsg::Binary(bin),
                            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                            Some(Ok(Message::Close(_))) | None => {
                                let _ = left.take().map(|l| l.send(()));
                                continue;
                            }
                            Some(Err(e)) => {
                                debug!(%peer, machine = m, error = %e, "tunnel client recv failed");
                                let _ = left.take().map(|l| l.send(()));
                                continue;
                            }
                        };
                        held_bytes += held_cost(&msg);
                        held.push_back(msg);
                        if held_bytes > MAX_HELD_BYTES {
                            debug!(%peer, machine = m, held_bytes, "tunnel holds the cap of client frames; pausing reads until upstream takes some");
                            moved = tokio::time::Instant::now();
                        }
                    }
                    else => return Ok(()),
                }
            }
        };

        let u_writer = async {
            let mut pong_open = true;
            loop {
                let msg = tokio::select! {
                    biased;
                    item = c_out_rx.recv() => match item {
                        Some(msg) => msg,
                        None => return Ok::<(), ()>(()),
                    },
                    item = pong_rx.recv(), if pong_open => match item {
                        Some(pong) => pong,
                        None => {
                            pong_open = false;
                            continue;
                        }
                    },
                };
                if let Err(e) = u_tx.send(msg).await {
                    debug!(%peer, machine = m, error = %e, "tunnel upstream send failed");
                    return Err(());
                }
            }
        };

        tokio::pin!(c2u);
        tokio::pin!(u_writer);

        let (need_drain, drain_c2u) = {
            let u2c = async {
                let pong = pong_tx;
                while let Some(item) = u_rx.next().await {
                    match item {
                        Ok(WsMsg::Text(text)) => {
                            if let Err(e) = c_tx.send(Message::Text(text.as_str().into())).await {
                                debug!(%peer, machine = m, error = %e, "tunnel client send failed");
                                return U2cStop::ClientWriteFailed;
                            }
                        }
                        Ok(WsMsg::Binary(bin)) => {
                            if let Err(e) = c_tx.send(Message::Binary(bin)).await {
                                debug!(%peer, machine = m, error = %e, "tunnel client send failed");
                                return U2cStop::ClientWriteFailed;
                            }
                        }
                        Ok(WsMsg::Ping(payload)) => {
                            let _ = pong.try_send(WsMsg::Pong(payload));
                        }
                        Ok(WsMsg::Pong(_) | WsMsg::Frame(_)) => {}
                        Ok(WsMsg::Close(_)) => return U2cStop::UpstreamClosed,
                        Err(e) => {
                            debug!(%peer, machine = m, error = %e, "tunnel upstream recv failed");
                            return U2cStop::UpstreamClosed;
                        }
                    }
                }
                U2cStop::UpstreamClosed
            };
            tokio::pin!(u2c);

            tokio::select! {
                done = &mut c2u => (done.is_ok(), false),
                Ok(()) = &mut left_rx => (true, true),
                _ = &mut u_writer => (false, false),
                stop = &mut u2c => match stop {
                    U2cStop::ClientWriteFailed => (true, true),
                    U2cStop::UpstreamClosed => (false, false),
                },
                _ = epoch_rx.changed() => {
                    info!(%peer, %machine, "remote backend changed; closing tunnel");
                    (false, false)
                }
            }
        };

        if need_drain {
            let discard = async {
                while u_rx.next().await.is_some() {}
                std::future::pending::<()>().await;
            };
            let drain = async {
                if drain_c2u {
                    let _ = tokio::try_join!(&mut c2u, &mut u_writer);
                } else {
                    let _ = (&mut u_writer).await;
                }
            };
            tokio::select! {
                res = timeout(Duration::from_secs(5), async {
                    tokio::select! {
                        _ = drain => {}
                        _ = discard => {}
                    }
                }) => {
                    if res.is_err() {
                        warn!(%peer, %machine, "tunnel drain timed out; closing");
                        true
                    } else {
                        false
                    }
                }
                _ = epoch_rx.changed() => {
                    info!(%peer, %machine, "remote backend changed; closing tunnel");
                    false
                }
            }
        } else {
            false
        }
    };

    let _ = timeout(Duration::from_secs(2), c_tx.send(Message::Close(None))).await;
    if !drain_timed_out {
        let _ = timeout(Duration::from_secs(2), u_tx.send(WsMsg::Close(None))).await;
    }
    info!(%peer, %machine, "remote tunnel closed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_machine_ids_and_urls() {
        assert!(valid_machine_id("mac-studio_01.local"));
        for bad in ["", ".", "..", "a/b", "a\\b", "a?b", "a#b", "a%2fb", "a b", &"x".repeat(129)] {
            assert!(!valid_machine_id(bad), "expected invalid: {bad:?}");
        }
        assert_eq!(normalize_base("https://hub.example.com///").unwrap(), "https://hub.example.com");
        assert!(normalize_base("ws://hub.example.com").is_err());
        assert!(normalize_base("https://hub.example.com?x=1").is_err());
        assert!(normalize_base("https://user:pass@hub.example.com").is_err());
        assert!(normalize_base("http:///only-path").is_err());
        assert!(normalize_base("http://hub.example.com").is_err());
        assert!(normalize_base("http://10.0.0.2:8787").is_err());
        assert!(normalize_base("http://127.999.999.999").is_err());
        assert_eq!(normalize_base("http://127.255.0.1:8787").unwrap(), "http://127.255.0.1:8787");
        assert_eq!(normalize_base("http://127.0.0.1:8787/").unwrap(), "http://127.0.0.1:8787");
        assert_eq!(normalize_base("http://localhost:8787").unwrap(), "http://localhost:8787");
        assert_eq!(normalize_base("http://[::1]:8787").unwrap(), "http://[::1]:8787");
        assert_eq!(tunnel_url("http://127.0.0.1:9000", "peer-1").unwrap(), "ws://127.0.0.1:9000/api/m/peer-1");
        assert_eq!(tunnel_url("https://hub.example.com", "peer-1").unwrap(), "wss://hub.example.com/api/m/peer-1");
        assert!(matches!(tunnel_url("https://hub.example.com", "../etc"), Err(RemoteError::InvalidId(_))));
    }

    #[test]
    fn sanitize_peers_filters_local_self_invalid_and_duplicates() {
        let peers = vec![
            Machine { id: "local".into(), name: "Spoof".into(), online: true, login: None },
            Machine { id: "self-id".into(), name: "Self".into(), online: true, login: None },
            Machine { id: "../bad".into(), name: "Bad".into(), online: true, login: None },
            Machine { id: "mac".into(), name: "Mac".into(), online: true, login: None },
            Machine { id: "mac".into(), name: "Mac Dup".into(), online: false, login: None },
            Machine { id: "linux".into(), name: "Omarchy".into(), online: false, login: None },
        ];
        let clean = sanitize_peers(peers, Some("self-id"));
        assert_eq!(
            clean,
            vec![
                Machine { id: "mac".into(), name: "Mac".into(), online: true, login: None },
                Machine { id: "linux".into(), name: "Omarchy".into(), online: false, login: None },
            ]
        );
    }
}

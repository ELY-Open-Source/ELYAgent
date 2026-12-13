//! Local CLI helpers for `ely link cloudflare` and `ely link tailscale` (dual-lock offline/live routing).

use std::fs::{self, File, TryLockError};
use std::io::ErrorKind as IoErrorKind;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::time::timeout;
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};
use tracing::debug;

use crate::link::{LinkError, PAIR_TIMEOUT, SavedLink, normalize_code, pair_cloudflare, tailscale};
use crate::protocol::{Call, ErrorKind, Failure, LinkChoice, Request, VERSION};
use crate::remote::normalize_base;
use crate::{home, text};

const CLI_TIMEOUT: Duration = Duration::from_secs(35);
const _: () = assert!(CLI_TIMEOUT.as_secs() > PAIR_TIMEOUT.as_secs());
const _: () = assert!(CLI_TIMEOUT.as_secs() > tailscale::HELPER_START_TIMEOUT.as_secs() + tailscale::HELPER_LOGIN_TIMEOUT.as_secs());

#[derive(Deserialize)]
struct CoreFile {
    port: u16,
    token: String,
}

#[derive(Deserialize)]
pub(crate) struct LinkSetResult {
    #[serde(default)]
    pub(crate) login: Option<String>,
    #[serde(default)]
    pub(crate) id: Option<String>,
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
            let SavedLink::Cloudflare { url, id, .. } = saved else {
                bail!("unexpected saved link variant");
            };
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
            let reply = live_link_set_call(dir, Call::LinkSet(LinkChoice::Cloudflare { url: base.clone(), code })).await?;
            let id = reply.id.ok_or_else(|| anyhow::anyhow!("Core reply missing machine id"))?;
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

pub(crate) async fn live_link_set_call(dir: &Path, call: Call) -> anyhow::Result<LinkSetResult> {
    let is_cloudflare = matches!(call, Call::LinkSet(LinkChoice::Cloudflare { .. }));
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
    let body = serde_json::to_string(&Request { id: 1, call })?;
    stream.send(WsMsg::Text(body.into())).await?;

    let wait = timeout(CLI_TIMEOUT, async {
        while let Some(item) = stream.next().await {
            match item.context("read from local Core failed")? {
                WsMsg::Ping(_) | WsMsg::Pong(_) => continue,
                WsMsg::Close(_) => bail!("local Core closed connection before replying to link.set"),
                WsMsg::Text(t) => match serde_json::from_str::<ClientFrame>(t.as_str()).context("malformed frame from local Core")? {
                    ClientFrame::Reply { id: 1, reply } => {
                        return reply.result.ok_or_else(|| anyhow::anyhow!("Core reply missing result"));
                    }
                    ClientFrame::Fail { id: 1, error } => return Err(failure_to_cli(error, is_cloudflare)),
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

fn failure_to_cli(f: Failure, is_cloudflare: bool) -> anyhow::Error {
    match f.kind {
        ErrorKind::InvalidCode => anyhow::anyhow!(text::ERR_LINK_CODE),
        ErrorKind::RateLimited => anyhow::anyhow!(text::ERR_LINK_RATE_LIMITED),
        ErrorKind::Upstream if is_cloudflare => anyhow::anyhow!(text::ERR_LINK_HUB.replace("{error}", &f.message)),
        _ => anyhow::anyhow!(f.message),
    }
}

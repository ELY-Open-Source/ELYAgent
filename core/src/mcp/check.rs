//! The settings page's server check: MCP `initialize`, `notifications/initialized` and `tools/list` over stdio, streamable http or legacy sse.

use std::cell::RefCell;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use reqwest::header::HeaderMap;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout};
use tracing::{debug, info, warn};

use super::{MASK, McpError, kind, read, resolve};
use crate::protocol::{McpKind, McpServer};

/// First runs of `npx` servers download packages, so a check gets a minute.
pub const TIMEOUT: Duration = Duration::from_secs(60);
const PROTOCOL: &str = "2025-06-18";
/// The tail of a stdio server's stderr kept for its error.
const STDERR_TAIL: usize = 4096;

/// Checks the saved server `name` while the file is still at `base`, and returns its tool names; the error is the server's own, its env and header values and every filled-in variable masked.
pub async fn check(dir: &Path, name: &str, base: &str) -> Result<Vec<String>, McpError> {
    let (servers, now) = read(dir)?;
    if now != base {
        warn!(server = %name, base, now, "mcp.check refused: mcp.json changed since the page read it");
        return Err(McpError::Changed);
    }
    let server = servers.servers.get(name).ok_or_else(|| McpError::NotFound(name.to_owned()))?;
    let (server, secrets) = prepared(server, &|n| std::env::var(n).ok()).map_err(McpError::Check)?;
    probe(name, &server, &secrets).await
}

/// `server` with its variables filled in, and what no log or reply may show of it.
pub(super) fn prepared(server: &McpServer, var: &dyn Fn(&str) -> Option<String>) -> Result<(McpServer, Vec<String>), String> {
    let filled = RefCell::new(Vec::new());
    let server = resolve(server, &|n| var(n).inspect(|v| filled.borrow_mut().push(v.clone())))?;
    let secrets = secrets(&server, &filled.into_inner());
    Ok((server, secrets))
}

pub(super) async fn probe(name: &str, server: &McpServer, secrets: &[String]) -> Result<Vec<String>, McpError> {
    info!(server = %name, kind = ?kind(server), "MCP check");
    let tools = match kind(server) {
        McpKind::Stdio => stdio(server, TIMEOUT, secrets).await,
        McpKind::Http => within(http(server, secrets)).await,
        McpKind::Sse => within(sse(server, secrets)).await,
    };
    match tools {
        Ok(tools) => {
            info!(server = %name, tools = tools.len(), "MCP check passed");
            Ok(tools)
        }
        Err(e) => {
            let e = masked(&e, 0, secrets);
            warn!(server = %name, error = %e, "MCP check failed");
            Err(McpError::Check(e))
        }
    }
}

/// Each env and header value and each variable value in `filled` as written, trimmed, JSON-escaped and as each part of a URL holds it, longest first; a variable that may span parts of the server's URL covers that URL too.
pub(super) fn secrets(server: &McpServer, filled: &[String]) -> Vec<String> {
    let escaped = |s: &str| {
        let quoted = Value::from(s).to_string();
        quoted[1..quoted.len() - 1].to_owned()
    };
    let in_url = |s: &str| {
        let mut u = url::Url::parse("http://h/").expect("a constant URL parses");
        u.set_path(s);
        let path = u.path().strip_prefix('/').unwrap_or(u.path()).to_owned();
        u.set_query(Some(s));
        u.set_fragment(Some(s));
        let user = u.set_username(s).map_or_else(|()| String::new(), |()| u.username().to_owned());
        let host = u.set_host(Some(s)).map_or_else(|_| String::new(), |()| u.host_str().unwrap_or_default().to_owned());
        [path, u.query().unwrap_or_default().to_owned(), u.fragment().unwrap_or_default().to_owned(), user, host]
    };
    let whole = server.url.as_deref().filter(|_| filled.iter().any(|v| v.contains(['/', '\\', '?', '#', '@', ':']))).and_then(|u| url::Url::parse(u).ok());
    let parts = whole.iter().flat_map(|u| [u.as_str(), u.path().trim_matches('/'), u.query().unwrap_or_default(), u.fragment().unwrap_or_default(), u.host_str().unwrap_or_default(), u.username(), u.password().unwrap_or_default()]);
    let mut forms: Vec<String> = server
        .env
        .values()
        .chain(server.headers.values())
        .chain(filled)
        .flat_map(|v| [v.as_str(), v.trim()])
        .flat_map(|v| [vec![v.to_owned(), escaped(v)], in_url(v).to_vec()].concat())
        .chain(parts.map(str::to_owned))
        .filter(|f| !f.is_empty())
        .collect();
    forms.sort_by_key(|f| std::cmp::Reverse(f.len()));
    forms.dedup();
    forms
}

/// `text` from byte `skip` on, every byte any of `secrets` covers shown as one mask per run.
pub(super) fn masked(text: &str, skip: usize, secrets: &[String]) -> String {
    let mut covered = vec![false; text.len()];
    for secret in secrets.iter().filter(|s| !s.is_empty()) {
        let mut from = 0;
        while let Some(found) = text[from..].find(secret.as_str()) {
            let at = from + found;
            covered[at..at + secret.len()].fill(true);
            from = at + text[at..].chars().next().map_or(1, char::len_utf8);
        }
    }
    let mut out = String::new();
    for (at, c) in text.char_indices().filter(|(at, _)| *at >= skip) {
        match covered[at] {
            false => out.push(c),
            true if at == skip || !covered[at - 1] => out.push_str(MASK),
            true => {}
        }
    }
    out
}

fn late(limit: Duration) -> String {
    format!("no answer within {} s", limit.as_secs())
}

async fn within(run: impl Future<Output = Result<Vec<String>, String>>) -> Result<Vec<String>, String> {
    tokio::time::timeout(TIMEOUT, run).await.unwrap_or_else(|_| Err(late(TIMEOUT)))
}

fn request(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

/// The handshake every transport runs; what it logs has `secrets` masked.
async fn handshake(link: &mut Link, secrets: &[String]) -> Result<Vec<String>, String> {
    let init = json!({"protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": {"name": "ely", "version": env!("CARGO_PKG_VERSION")}});
    let answer = link.rpc(request(1, "initialize", init)).await?.ok_or("initialize got no answer")?;
    let version = answer.get("protocolVersion").and_then(Value::as_str).ok_or_else(|| format!("initialize answered without a protocolVersion: {answer}"))?;
    if let Link::Http { agreed, .. } = link {
        *agreed = Some(version.to_owned());
    }
    debug!(server = %masked(&answer.get("serverInfo").map_or_else(String::new, |v| v.to_string()), 0, secrets), "MCP initialized");
    link.rpc(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await?;
    let (mut tools, mut cursor, mut id) = (Vec::new(), None::<Value>, 2);
    loop {
        let params = cursor.take().map_or_else(|| json!({}), |c| json!({"cursor": c}));
        let page = link.rpc(request(id, "tools/list", params)).await?.ok_or("tools/list got no answer")?;
        let listed = page.get("tools").and_then(Value::as_array).ok_or_else(|| format!("tools/list answer has no tools: {page}"))?;
        for tool in listed {
            tools.push(tool.get("name").and_then(Value::as_str).ok_or_else(|| format!("tools/list holds a tool without a name: {tool}"))?.to_owned());
        }
        match page.get("nextCursor").filter(|c| !c.is_null()) {
            Some(c) => cursor = Some(c.clone()),
            None => return Ok(tools),
        }
        id += 1;
    }
}

/// A connection to one server, by transport.
enum Link {
    Stdio { input: ChildStdin, lines: Lines<BufReader<ChildStdout>> },
    /// `agreed` is the protocol version initialize settled on, sent on every later request.
    Http { client: reqwest::Client, headers: HeaderMap, url: String, session: Option<String>, agreed: Option<String> },
    Sse { client: reqwest::Client, headers: HeaderMap, url: String, endpoint: url::Url, events: Events },
}

impl Link {
    /// Sends one message; for a request, waits for its answer and returns the result.
    async fn rpc(&mut self, message: Value) -> Result<Option<Value>, String> {
        let id = message.get("id").and_then(Value::as_u64);
        match self {
            Self::Stdio { input, lines } => {
                input.write_all(format!("{message}\n").as_bytes()).await.map_err(|e| format!("write to the server: {e}"))?;
                let Some(id) = id else { return Ok(None) };
                loop {
                    let Some(line) = lines.next_line().await.map_err(|e| format!("read from the server: {e}"))? else {
                        return Err("the server closed its output before answering".to_owned());
                    };
                    let Ok(reply) = serde_json::from_str::<Value>(&line) else {
                        debug!(bytes = line.len(), "MCP server printed a line that is not JSON");
                        continue;
                    };
                    if let Some(r) = answer(&reply, id) {
                        return r.map(Some);
                    }
                    if let (Some(asked), Some(method)) = (reply.get("id"), reply.get("method").and_then(Value::as_str)) {
                        let back = match method {
                            "ping" => json!({"jsonrpc": "2.0", "id": asked, "result": {}}),
                            _ => json!({"jsonrpc": "2.0", "id": asked, "error": {"code": -32601, "message": "method not found"}}),
                        };
                        input.write_all(format!("{back}\n").as_bytes()).await.map_err(|e| format!("write to the server: {e}"))?;
                    }
                }
            }
            Self::Http { client, headers, url, session, agreed } => {
                let mut post = client.post(url.as_str()).headers(headers.clone()).header("Accept", "application/json, text/event-stream").json(&message);
                if let Some(v) = agreed.as_deref() {
                    post = post.header("MCP-Protocol-Version", v);
                }
                if let Some(s) = session.as_deref() {
                    post = post.header("Mcp-Session-Id", s);
                }
                let response = post.send().await.map_err(|e| format!("POST {url}: {e}"))?;
                if !response.status().is_success() {
                    return Err(failed(response).await);
                }
                if let Some(s) = response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
                    *session = Some(s.to_owned());
                }
                let Some(id) = id else { return Ok(None) };
                let sse = response.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("text/event-stream"));
                if !sse {
                    let reply: Value = response.json().await.map_err(|e| format!("answer from {url}: {e}"))?;
                    return answer(&reply, id).ok_or_else(|| format!("answer from {url} is not for request {id}: {reply}"))?.map(Some);
                }
                Events::new(response).answer(id, url).await.map(Some)
            }
            Self::Sse { client, headers, url, endpoint, events } => {
                let response = client.post(endpoint.clone()).headers(headers.clone()).json(&message).send().await.map_err(|e| format!("POST {endpoint}: {e}"))?;
                if !response.status().is_success() {
                    return Err(failed(response).await);
                }
                let Some(id) = id else { return Ok(None) };
                events.answer(id, url).await.map(Some)
            }
        }
    }
}

/// The result of the response to request `id` in `message`, None when `message` is something else.
fn answer(message: &Value, id: u64) -> Option<Result<Value, String>> {
    if message.get("id").and_then(Value::as_u64) != Some(id) || message.get("method").is_some() {
        return None;
    }
    Some(match (message.get("error"), message.get("result")) {
        (Some(e), _) => Err(format!("error {e}")),
        (None, Some(r)) => Ok(r.clone()),
        (None, None) => Err(format!("the answer to request {id} has neither result nor error: {message}")),
    })
}

/// Runs the handshake for at most `limit`; a failure, a timeout included, carries the tail of the server's stderr.
pub(super) async fn stdio(server: &McpServer, limit: Duration, secrets: &[String]) -> Result<Vec<String>, String> {
    let command = server.command.as_deref().unwrap_or_default();
    let program = which::which(command).map_err(|e| format!("{command}: {e}"))?;
    let mut cmd = tokio::process::Command::new(&program);
    cmd.args(&server.args).envs(&server.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    let mut child = crate::start::spawn_async(&mut cmd).map_err(|e| format!("{}: {e}", program.display()))?;
    let pid = child.id().ok_or("the server exited before it was tracked")?;
    #[cfg(windows)]
    let tree = crate::job::adopt(child.raw_handle().ok_or("the server has no process handle")?, pid)?;
    #[cfg(unix)]
    let tree = crate::agents::Group(Some(pid));
    let keep = STDERR_TAIL + secrets.first().map_or(0, String::len);
    let (input, output) = (child.stdin.take().ok_or("no stdin")?, child.stdout.take().ok_or("no stdout")?);
    let tail = Arc::new(Mutex::new(Vec::new()));
    let mut errors = child.stderr.take().ok_or("no stderr")?;
    let kept = tail.clone();
    let mut drained = tokio::spawn(async move {
        let mut chunk = [0u8; 1024];
        while let Ok(n) = errors.read(&mut chunk).await.inspect_err(|e| debug!(error = %e, "MCP server stderr closed")) {
            if n == 0 {
                break;
            }
            let mut t = kept.lock().unwrap_or_else(|e| e.into_inner());
            t.extend_from_slice(&chunk[..n]);
            let over = t.len().saturating_sub(keep);
            t.drain(..over);
        }
    });
    let mut link = Link::Stdio { input, lines: BufReader::new(output).lines() };
    let e = match tokio::time::timeout(limit, handshake(&mut link, secrets)).await {
        Ok(Ok(tools)) => {
            drained.abort();
            return Ok(tools);
        }
        Ok(Err(e)) => e,
        Err(_) => late(limit),
    };
    drop(link);
    drop(tree);
    if tokio::time::timeout(Duration::from_secs(1), &mut drained).await.is_err() {
        drained.abort();
        debug!("MCP server stderr still open 1 s after its process tree was ended, held by a process outside it; reading stopped");
    }
    let bytes = tail.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let text = String::from_utf8_lossy(&bytes);
    let skip = (text.len().saturating_sub(STDERR_TAIL)..=text.len()).find(|at| text.is_char_boundary(*at)).unwrap_or(text.len());
    let stderr = masked(&text, skip, secrets).trim().to_owned();
    Err(if stderr.is_empty() { e } else { format!("{e}\n{stderr}") })
}

fn client(server: &McpServer) -> Result<(reqwest::Client, HeaderMap), String> {
    let mut headers = HeaderMap::new();
    for (k, v) in &server.headers {
        let name = reqwest::header::HeaderName::from_bytes(k.as_bytes()).map_err(|e| format!("header {k}: {e}"))?;
        let value = reqwest::header::HeaderValue::from_str(v).map_err(|e| format!("header {k}: {e}"))?;
        headers.insert(name, value);
    }
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| format!("http client: {e}"))?;
    Ok((client, headers))
}

async fn failed(response: reqwest::Response) -> String {
    let status = response.status();
    let body = response.text().await.unwrap_or_else(|e| format!("(body unreadable: {e})"));
    format!("HTTP {status}: {}", body.trim())
}

/// Streamable HTTP: one POST per message, the answer as JSON or as SSE `data:` lines.
async fn http(server: &McpServer, secrets: &[String]) -> Result<Vec<String>, String> {
    let (client, headers) = client(server)?;
    handshake(&mut Link::Http { client, headers, url: server.url.clone().unwrap_or_default(), session: None, agreed: None }, secrets).await
}

/// Legacy SSE: a GET stream whose `endpoint` event names where to POST; answers come back on the stream.
async fn sse(server: &McpServer, secrets: &[String]) -> Result<Vec<String>, String> {
    let url = server.url.clone().unwrap_or_default();
    let (client, headers) = client(server)?;
    let response = client.get(&url).headers(headers.clone()).header("Accept", "text/event-stream").send().await.map_err(|e| format!("GET {url}: {e}"))?;
    if !response.status().is_success() {
        return Err(failed(response).await);
    }
    let mut events = Events::new(response);
    let endpoint = loop {
        match events.next().await? {
            Some((event, data)) if event == "endpoint" => break data,
            Some(_) => continue,
            None => return Err(format!("the event stream from {url} ended before its endpoint event")),
        }
    };
    let base = url::Url::parse(&url).map_err(|e| format!("{url}: {e}"))?;
    let endpoint = base.join(endpoint.trim()).map_err(|e| format!("endpoint {endpoint}: {e}"))?;
    if endpoint.origin() != base.origin() {
        return Err(format!("the endpoint {endpoint} is on another origin than {url}; its headers are not sent there"));
    }
    debug!(endpoint = %masked(endpoint.as_str(), 0, secrets), "MCP sse endpoint");
    handshake(&mut Link::Sse { client, headers, url, endpoint, events }, secrets).await
}

/// Server-sent events read from a response: each event's name (`message` when unnamed) and its data lines joined.
struct Events {
    response: reqwest::Response,
    /// Bytes after the last complete line.
    buffer: Vec<u8>,
    event: String,
    data: Vec<String>,
}

impl Events {
    fn new(response: reqwest::Response) -> Self {
        Self { response, buffer: Vec::new(), event: "message".to_owned(), data: Vec::new() }
    }

    /// Reads events until the answer to request `id`.
    async fn answer(&mut self, id: u64, url: &str) -> Result<Value, String> {
        while let Some((_, data)) = self.next().await? {
            let message: Value = serde_json::from_str(&data).map_err(|e| format!("an event from {url} is not JSON ({e}): {data}"))?;
            if let Some(r) = answer(&message, id) {
                return r;
            }
        }
        Err(format!("the event stream from {url} ended before answering request {id}"))
    }

    async fn next(&mut self) -> Result<Option<(String, String)>, String> {
        loop {
            while let Some(end) = self.buffer.iter().position(|b| *b == b'\n') {
                let mut line: Vec<u8> = self.buffer.drain(..=end).collect();
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                let line = String::from_utf8(line).map_err(|e| format!("event stream: {e}"))?;
                if line.is_empty() {
                    let (event, data) = (std::mem::replace(&mut self.event, "message".to_owned()), std::mem::take(&mut self.data));
                    if !data.is_empty() {
                        return Ok(Some((event, data.join("\n"))));
                    }
                } else if let Some(v) = line.strip_prefix("event:") {
                    self.event = v.trim().to_owned();
                } else if let Some(v) = line.strip_prefix("data:") {
                    self.data.push(v.strip_prefix(' ').unwrap_or(v).to_owned());
                }
            }
            match self.response.chunk().await.map_err(|e| format!("event stream: {e}"))? {
                Some(chunk) => self.buffer.extend_from_slice(&chunk),
                None => return Ok(None),
            }
        }
    }
}

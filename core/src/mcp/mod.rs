//! `mcp.json`: the MCP servers Core hands to each main session, their masked view and their check.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::hash::{DefaultHasher, Hasher};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use agent_client_protocol::v1::schema::{EnvVariable, HttpHeader, McpServer as AcpServer, McpServerHttp, McpServerSse, McpServerStdio};
use tracing::{error, info, warn};

use crate::home;
use crate::protocol::{McpEntry, McpKind, McpList, McpServer, McpServers};

mod check;
#[cfg(test)]
mod mask_props;
#[cfg(test)]
mod props;
pub mod serve;
#[cfg(test)]
mod tests;

pub use check::{TIMEOUT, check};

pub const FILE: &str = "mcp.json";
/// The name of Ely's own server, `ely mcp`, that every main session gets first.
pub const OWN: &str = "ely";
/// What `mcp.list` shows in place of a literal `env` or `headers` value.
pub const MASK: &str = "••••••";
/// `mcp.json` stays small enough that its masked list always fits a reply frame.
pub const LIMIT: usize = 512 * 1024;

#[derive(Debug)]
pub enum McpError {
    Invalid(String),
    NotFound(String),
    /// The server did not start or answer the handshake; the text is its own error.
    Check(String),
    /// The file is no longer the one a save was built on.
    Changed,
    Io(String),
}

impl fmt::Display for McpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(m) => write!(f, "mcp.json: {m}"),
            Self::NotFound(name) => write!(f, "no MCP server named {name}"),
            Self::Check(m) => f.write_str(m),
            Self::Changed => f.write_str("mcp.json changed since it was read"),
            Self::Io(m) => write!(f, "mcp.json: {m}"),
        }
    }
}

pub fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// The saved servers; a missing file holds none.
pub fn load(dir: &Path) -> Result<McpServers, McpError> {
    read(dir).map(|(servers, _)| servers)
}

/// The saved servers and the revision of the file's bytes, the empty revision for a missing file.
fn read(dir: &Path) -> Result<(McpServers, String), McpError> {
    let file = path(dir);
    let body = match fs::read(&file) {
        Ok(body) => body,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok((McpServers::default(), revision(b""))),
        Err(e) => return Err(McpError::Io(format!("read {}: {e}", file.display()))),
    };
    if body.len() > LIMIT {
        return Err(McpError::Invalid(format!("{} holds {} bytes, over {LIMIT}", file.display(), body.len())));
    }
    let servers: McpServers = serde_json::from_slice(&body).map_err(|e| McpError::Invalid(format!("{}: {e}", file.display())))?;
    validate(&servers)?;
    Ok((servers, revision(&body)))
}

/// A hash of this Core's version and the file's bytes, which a hand edit or another Core build changes too.
fn revision(body: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    h.write(env!("CARGO_PKG_VERSION").as_bytes());
    h.write(body);
    format!("{:016x}", h.finish())
}

/// What `mcp.list` replies: the masked servers and the file's revision.
pub fn listed(dir: &Path) -> Result<McpList, McpError> {
    let (servers, revision) = read(dir)?;
    Ok(McpList { servers: entries(&servers), revision })
}

/// Validates `next`, puts back the saved value of each masked one and writes the file owner-only, only while the file is still at `base`; returns what was written and its revision.
pub fn save(dir: &Path, base: &str, mut next: McpServers) -> Result<(McpServers, String), McpError> {
    let (saved, now) = read(dir)?;
    if now != base {
        warn!(base, now, "mcp.save refused: mcp.json changed since the page read it");
        return Err(McpError::Changed);
    }
    next.extra = saved.extra.clone();
    for (name, server) in &mut next.servers {
        let old = saved.servers.get(name);
        let masked = server.env.values().chain(server.headers.values()).any(|v| v == MASK);
        unmask(name, "env", &mut server.env, old.map(|o| &o.env))?;
        unmask(name, "headers", &mut server.headers, old.map(|o| &o.headers))?;
        if masked && old.is_some_and(|o| McpServer { disabled: server.disabled, ..o.clone() } != *server) {
            warn!(server = %name, "mcp.save refused: a masked value would go to a server with other changed fields");
            return Err(McpError::Invalid(format!("{name}: other fields changed, so its masked values must be entered again")));
        }
    }
    validate(&next)?;
    let body = serde_json::to_vec_pretty(&next).map_err(|e| McpError::Io(format!("encode: {e}")))?;
    if body.len() > LIMIT {
        return Err(McpError::Invalid(format!("the servers take {} bytes, over {LIMIT}", body.len())));
    }
    let file = path(dir);
    home::write_file(&file, &body).map_err(|e| McpError::Io(format!("write {}: {e}", file.display())))?;
    info!(file = %file.display(), servers = next.servers.len(), "mcp.json saved");
    Ok((next, revision(&body)))
}

fn unmask(name: &str, field: &str, values: &mut BTreeMap<String, String>, old: Option<&BTreeMap<String, String>>) -> Result<(), McpError> {
    for (key, value) in values.iter_mut().filter(|(_, v)| *v == MASK) {
        *value = old.and_then(|o| o.get(key)).cloned().ok_or_else(|| McpError::Invalid(format!("{name}: {field}.{key} is masked but has no saved value")))?;
    }
    Ok(())
}

/// The list the settings page shows: literals masked, missing variables named.
pub fn entries(servers: &McpServers) -> Vec<McpEntry> {
    servers
        .servers
        .iter()
        .map(|(name, server)| {
            let mut shown = server.clone();
            for v in shown.env.values_mut().chain(shown.headers.values_mut()) {
                if !only_variables(v) {
                    *v = MASK.to_owned();
                }
            }
            McpEntry { name: name.clone(), server: shown, missing: missing(server, &|n| std::env::var(n).ok()) }
        })
        .collect()
}

/// The transport a valid server uses: `type`, or stdio when it is absent.
pub fn kind(server: &McpServer) -> McpKind {
    server.kind.unwrap_or(McpKind::Stdio)
}

fn validate(servers: &McpServers) -> Result<(), McpError> {
    for (name, s) in &servers.servers {
        let bad = |reason: &str| Err(McpError::Invalid(format!("{name}: {reason}")));
        if name.is_empty() || name.trim() != name || name.chars().any(char::is_control) {
            return bad("a name is non-empty, without surrounding spaces or control characters");
        }
        if s.env.keys().chain(s.headers.keys()).any(|k| k.is_empty()) {
            return bad("env and headers keys are non-empty");
        }
        match kind(s) {
            McpKind::Stdio => {
                if s.command.as_deref().is_none_or(|c| c.trim().is_empty()) {
                    return bad("a stdio server needs a command");
                }
                if s.url.is_some() || !s.headers.is_empty() {
                    return bad("url and headers belong to http and sse servers; set type");
                }
            }
            McpKind::Http | McpKind::Sse => {
                let Some(url) = s.url.as_deref() else { return bad("an http or sse server needs a url") };
                if !url.contains("${") && !web(url) {
                    return bad("url must be an http or https URL");
                }
                if s.command.is_some() || !s.args.is_empty() || !s.env.is_empty() {
                    return bad("command, args and env belong to stdio servers");
                }
            }
        }
    }
    Ok(())
}

fn web(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

/// Whether `value` is nothing but `${NAME}` references, which the list shows as they are.
fn only_variables(value: &str) -> bool {
    let mut rest = value;
    while !rest.is_empty() {
        match reference(rest) {
            Some((_, len)) => rest = &rest[len..],
            None => return false,
        }
    }
    !value.is_empty()
}

/// The `${NAME}` at the start of `s`: its name and length.
fn reference(s: &str) -> Option<(&str, usize)> {
    let body = s.strip_prefix("${")?;
    let end = body.find('}')?;
    let name = &body[..end];
    let mut chars = name.chars();
    let first = chars.next()?;
    ((first.is_ascii_alphabetic() || first == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')).then_some((name, end + 3))
}

/// `value` with every `${NAME}` replaced through `var`; the names `var` lacks go to `missing`.
fn expand(value: &str, var: &dyn Fn(&str) -> Option<String>, missing: &mut Vec<String>) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(at) = rest.find("${") {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match reference(rest) {
            Some((name, len)) => {
                match var(name) {
                    Some(v) => out.push_str(&v),
                    None if !missing.iter().any(|m| m == name) => missing.push(name.to_owned()),
                    None => {}
                }
                rest = &rest[len..];
            }
            None => {
                out.push_str("${");
                rest = &rest[2..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Every value Core expands: command, args, env values, url and header values.
fn fields(server: &McpServer) -> impl Iterator<Item = &String> {
    server.command.iter().chain(&server.args).chain(server.env.values()).chain(&server.url).chain(server.headers.values())
}

fn missing(server: &McpServer, var: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let mut missing = Vec::new();
    for v in fields(server) {
        expand(v, var, &mut missing);
    }
    missing
}

/// `server` with its variables filled in, or why it cannot run: variables Core's environment lacks, or a url no longer http(s).
pub fn resolve(server: &McpServer, var: &dyn Fn(&str) -> Option<String>) -> Result<McpServer, String> {
    let mut missing = Vec::new();
    let mut map = |m: &BTreeMap<String, String>| m.iter().map(|(k, v)| (k.clone(), expand(v, var, &mut missing))).collect::<BTreeMap<_, _>>();
    let (env, headers) = (map(&server.env), map(&server.headers));
    let mut one = |v: &Option<String>| v.as_deref().map(|v| expand(v, var, &mut missing));
    let (command, url) = (one(&server.command), one(&server.url));
    let args = server.args.iter().map(|a| expand(a, var, &mut missing)).collect();
    if !missing.is_empty() {
        return Err(format!("variables missing from Core's environment: {}", missing.join(", ")));
    }
    if kind(server) != McpKind::Stdio && !url.as_deref().is_some_and(web) {
        return Err("the url is not an http or https URL once its variables are filled in".to_owned());
    }
    if kind(server) == McpKind::Stdio && command.as_deref().is_none_or(|c| c.trim().is_empty()) {
        return Err("the command is empty once its variables are filled in".to_owned());
    }
    Ok(McpServer { kind: server.kind, command, args, env, url, headers, disabled: server.disabled, extra: server.extra.clone() })
}

/// Ely's own `ely mcp` for main session `session`, then the enabled servers the agent can take, resolved for ACP; the rest are logged with the reason.
pub fn for_session(dir: &Path, session: &str, http: bool, sse: bool) -> Result<Vec<AcpServer>, McpError> {
    let servers = load(dir).inspect_err(|e| error!(error = %e, "mcp.json unreadable; the session does not start"))?;
    let exe = std::env::current_exe().map_err(|e| McpError::Io(format!("cannot find Core's own executable for ely mcp: {e}")))?;
    let mut out = vec![AcpServer::Stdio(McpServerStdio::new(OWN, exe).args(vec!["mcp".to_owned()]).env(vec![EnvVariable::new(crate::acp::SESSION_ENV, session)]))];
    for (name, server) in &servers.servers {
        if server.disabled {
            continue;
        }
        if name == OWN {
            warn!(server = %name, "MCP server not handed over: the name is Ely's own server");
            continue;
        }
        let supported = match kind(server) {
            McpKind::Stdio => true,
            McpKind::Http => http,
            McpKind::Sse => sse,
        };
        if !supported {
            warn!(server = %name, kind = ?kind(server), "MCP server not handed over: the agent does not support its transport");
            continue;
        }
        match resolve(server, &|n| std::env::var(n).ok()) {
            Ok(s) => out.push(acp(name, s)),
            Err(why) => warn!(server = %name, %why, "MCP server not handed over"),
        }
    }
    info!(servers = out.len(), "MCP servers for a main session");
    Ok(out)
}

fn acp(name: &str, s: McpServer) -> AcpServer {
    let headers = || s.headers.iter().map(|(k, v)| HttpHeader::new(k, v)).collect();
    match kind(&s) {
        McpKind::Stdio => {
            let env = s.env.iter().map(|(k, v)| EnvVariable::new(k, v)).collect();
            AcpServer::Stdio(McpServerStdio::new(name, s.command.clone().unwrap_or_default()).args(s.args.clone()).env(env))
        }
        McpKind::Http => AcpServer::Http(McpServerHttp::new(name, s.url.clone().unwrap_or_default()).headers(headers())),
        McpKind::Sse => AcpServer::Sse(McpServerSse::new(name, s.url.clone().unwrap_or_default()).headers(headers())),
    }
}

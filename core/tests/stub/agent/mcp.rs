//! MCP pieces of the stub: the `mcpServers` log, `--modes`, and `--mcp-serve`, a stdio MCP server that prints one line that is not JSON, answers `initialize`, lists `echo` and then `time` on two `tools/list` pages, plus a tool named `$ELY_STUB_MCP_TOOL` when set; with `$ELY_STUB_MCP_FAIL` set it prints `boom: <value>` to stderr and exits 2.

use std::io::{BufRead, Write};
use std::path::Path;

use agent_client_protocol::Error;
use agent_client_protocol::v1::schema::{McpServer, SessionMode, SessionModeState};
use serde_json::{Value, json};

pub(super) fn record(log: Option<&Path>, method: &str, servers: &[McpServer]) -> Result<(), Error> {
    let Some(log) = log else { return Ok(()) };
    let line = json!({"method": method, "servers": servers});
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(log).map_err(|e| Error::internal_error().data(format!("open {}: {e}", log.display())))?;
    writeln!(file, "{line}").map_err(|e| Error::internal_error().data(e.to_string()))
}

pub(super) fn modes(ids: &[String]) -> Option<SessionModeState> {
    let first = ids.first()?;
    Some(SessionModeState::new(first.clone(), ids.iter().map(|id| SessionMode::new(id.clone(), id.clone())).collect()))
}

pub(super) async fn serve() -> Result<(), Error> {
    let fail = |e: std::io::Error| Error::internal_error().data(e.to_string());
    if let Ok(v) = std::env::var("ELY_STUB_MCP_FAIL") {
        eprintln!("boom: {v}");
        std::process::exit(2);
    }
    let mut out = std::io::stdout().lock();
    writeln!(out, "stub mcp server starting").map_err(fail)?;
    out.flush().map_err(fail)?;
    for line in std::io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.map_err(fail)?).map_err(|e| Error::parse_error().data(e.to_string()))?;
        let Some(id) = message.get("id") else { continue };
        let result = match message.get("method").and_then(Value::as_str) {
            Some("initialize") => json!({"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "ely-stub", "version": "1.0.0"}}),
            Some("tools/list") if message.pointer("/params/cursor").is_none() => json!({"tools": [{"name": "echo", "inputSchema": {"type": "object"}}], "nextCursor": "2"}),
            Some("tools/list") => {
                let mut tools = vec![json!({"name": "time", "inputSchema": {"type": "object"}})];
                if let Ok(name) = std::env::var("ELY_STUB_MCP_TOOL") {
                    tools.push(json!({"name": name, "inputSchema": {"type": "object"}}));
                }
                json!({"tools": tools})
            }
            _ => {
                writeln!(out, "{}", json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "method not found"}})).map_err(fail)?;
                out.flush().map_err(fail)?;
                continue;
            }
        };
        writeln!(out, "{}", json!({"jsonrpc": "2.0", "id": id, "result": result})).map_err(fail)?;
        out.flush().map_err(fail)?;
    }
    Ok(())
}

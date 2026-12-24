//! `ely mcp`: the stdio MCP server Core hands to a main session; its tools reach Core over loopback for the session in `ELY_SESSION`.

use std::io::{BufRead, Write};

use anyhow::Context;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value, json};
use tracing::{error, info};

use crate::ask::{AutomationReply, AutomationRequest, SkillReply, SkillRequest, logged, request};

const TOOLS: &str = include_str!("tools.json");

/// Protocol versions this server speaks; a client asking for another gets the first.
const VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

/// JSON-RPC's code for a method this server does not have.
const UNKNOWN_METHOD: i64 = -32601;
const UNKNOWN_TOOL: &str = "unknown tool";

/// Answers JSON-RPC messages on stdin, one message or batch per line, until stdin closes.
pub fn serve() -> anyhow::Result<()> {
    let session = std::env::var(crate::acp::SESSION_ENV).context("ELY_SESSION is not set; Core starts ely mcp for a main session")?;
    info!(%session, "ely mcp started");
    let (mut input, mut out) = (std::io::stdin().lock(), std::io::stdout().lock());
    let mut line = Vec::new();
    loop {
        line.clear();
        if input.read_until(b'\n', &mut line).context("read stdin")? == 0 {
            break;
        }
        let text = line.strip_suffix(b"\n").unwrap_or(&line);
        let text = text.strip_suffix(b"\r").unwrap_or(text);
        let reply = match serde_json::from_slice::<Value>(text) {
            Ok(Value::Array(batch)) if !batch.is_empty() => {
                let replies: Vec<Value> = batch.iter().filter_map(|m| answer(&session, m)).collect();
                (!replies.is_empty()).then_some(Value::Array(replies))
            }
            Ok(message) => answer(&session, &message),
            Err(e) => Some(fail(Value::Null, -32700, format!("parse error: {e}"))),
        };
        if let Some(reply) = reply {
            writeln!(out, "{reply}").context("write stdout")?;
            out.flush().context("flush stdout")?;
        }
    }
    info!(%session, "ely mcp stdin closed");
    Ok(())
}

fn fail(id: Value, code: i64, why: String) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": why}})
}

/// The envelope of one request, parsed once from an object whose jsonrpc is "2.0"; a present `params` must be an object.
#[derive(Deserialize)]
struct Request {
    method: String,
    #[serde(default, deserialize_with = "object")]
    params: Option<Map<String, Value>>,
}

fn object<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Map<String, Value>>, D::Error> {
    Map::deserialize(d).map(Some)
}

/// Logs a refused message by kind and size only, as it may hold a prompt.
fn invalid(session: &str, message: &Value, id: Value, kind: &str, why: String) -> Option<Value> {
    error!(%session, kind, bytes = message.to_string().len(), "ely mcp invalid request");
    Some(fail(id, -32600, format!("invalid request: {why}")))
}

/// The reply to one message; none for a notification. A message that is not an object with jsonrpc the string "2.0", a string method, an object params if any and an integer or string id if any gets -32600 and is not run.
fn answer(session: &str, message: &Value) -> Option<Value> {
    let id = match message.get("id") {
        Some(id) if !(id.is_i64() || id.is_u64() || id.is_string()) => return invalid(session, message, Value::Null, "id", "the id must be an integer or a string".to_owned()),
        id => id.cloned(),
    };
    if message.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return invalid(session, message, id.unwrap_or(Value::Null), "jsonrpc", "a message must be an object with jsonrpc the string \"2.0\"".to_owned());
    }
    let request: Request = match Request::deserialize(message) {
        Ok(request) => request,
        Err(e) => return invalid(session, message, id.unwrap_or(Value::Null), "envelope", e.to_string()),
    };
    let id = id?;
    let params = Value::Object(request.params.unwrap_or_default());
    let result = match request.method.as_str() {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str);
            let version = VERSIONS.into_iter().find(|v| Some(*v) == asked).unwrap_or(VERSIONS[0]);
            Ok(json!({"protocolVersion": version, "capabilities": {"tools": {}}, "serverInfo": {"name": "ely", "version": env!("CARGO_PKG_VERSION")}}))
        }
        "ping" => Ok(json!({})),
        "tools/list" => tools(session).map(|tools| json!({"tools": tools})).map_err(|e| {
            error!(%session, error = logged(&e), "ely mcp tools/list failed");
            (-32603, format!("{e:#}"))
        }),
        "tools/call" => Ok(call(session, &params)),
        method => Err((UNKNOWN_METHOD, format!("method not found: {method}"))),
    };
    Some(match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err((code, why)) => {
            // An unknown method is text the agent wrote, which the log leaves out.
            let method = if code == UNKNOWN_METHOD { "unknown" } else { request.method.as_str() };
            error!(%session, code, method, "ely mcp request failed");
            fail(id, code, why)
        }
    })
}

/// The four tools, `use_skill` listing the session's enabled skills.
fn tools(session: &str) -> anyhow::Result<Value> {
    let spec: Value = serde_json::from_str(TOOLS).context("tools.json")?;
    let skills = match request::<SkillReply>("/api/skills", &SkillRequest { session: session.to_owned(), name: None })? {
        SkillReply::Listed(skills) => skills,
        SkillReply::Error(e) => return Err(anyhow::anyhow!(e).context("Core refused the skill list")),
        other => return Err(anyhow::anyhow!("{other:?}").context("unexpected answer from Core to the skill list")),
    };
    let list = match skills.is_empty() {
        true => spec["no_skills"].as_str().context("tools.json no_skills")?.to_owned(),
        false => skills.iter().map(|s| format!("- {}: {}", s.name, s.description)).collect::<Vec<_>>().join("\n"),
    };
    let mut tools = spec["tools"].clone();
    for tool in tools.as_array_mut().context("tools.json tools")?.iter_mut().filter(|t| t["name"] == "use_skill") {
        let head = tool["description"].as_str().context("use_skill description")?;
        tool["description"] = Value::String(format!("{head}\n{list}"));
    }
    Ok(tools)
}

/// Runs one tool; a refusal or failure is a tool result with `isError`, so the agent reads why; the log keeps only the outer error, as what lies under it may quote a prompt or Core.
fn call(session: &str, params: &Value) -> Value {
    let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let (text, failed) = match run(session, name, args) {
        Ok(text) => {
            info!(%session, tool = name, "ely mcp tool done");
            (text, false)
        }
        Err(e) => {
            let tool = if e.to_string() == UNKNOWN_TOOL { "unknown" } else { name };
            error!(%session, tool, error = logged(&e), "ely mcp tool failed; the reason went to the agent");
            (format!("{e:#}"), true)
        }
    };
    json!({"content": [{"type": "text", "text": text}], "isError": failed})
}

fn skill_name(args: &Value) -> anyhow::Result<&str> {
    args.get("name").and_then(Value::as_str).context("use_skill needs a skill name")
}

fn run(session: &str, name: &str, mut args: Value) -> anyhow::Result<String> {
    // The name comes first, as the log keeps that of a tool here and of no other.
    let automation = match name {
        "automation_create" => Some("create"),
        "automation_list" => Some("list"),
        "automation_delete" => Some("delete"),
        "use_skill" => None,
        _ => return Err(anyhow::anyhow!("{name:?}").context(UNKNOWN_TOOL)),
    };
    let object = args.as_object_mut().context("arguments are not an object")?;
    object.insert("session".to_owned(), Value::String(session.to_owned()));
    if let Some(op) = automation {
        object.insert("op".to_owned(), Value::String(op.to_owned()));
        let r: AutomationRequest = serde_json::from_value(args).context("arguments")?;
        return match request::<AutomationReply>("/api/automations", &r)? {
            AutomationReply::Error(e) => Err(anyhow::anyhow!(e).context("Core refused the automation request")),
            AutomationReply::Saved(entry) => Ok(serde_json::to_string_pretty(&entry)?),
            AutomationReply::Listed(entries) => Ok(serde_json::to_string_pretty(&entries)?),
            AutomationReply::Deleted(id) => Ok(json!({"deleted": id}).to_string()),
        };
    }
    skill_name(&args)?;
    let r: SkillRequest = serde_json::from_value(args).context("arguments")?;
    match request::<SkillReply>("/api/skills", &r)? {
        SkillReply::Skill { name, dir, body } => Ok(serde_json::to_string_pretty(&json!({"name": name, "dir": dir, "body": body}))?),
        SkillReply::Error(e) => Err(anyhow::anyhow!(e).context("Core refused the skill request")),
        other => Err(anyhow::anyhow!("{other:?}").context("unexpected answer from Core to use_skill")),
    }
}

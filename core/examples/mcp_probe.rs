use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ContentBlock, ForkSessionRequest, InitializeRequest, LoadSessionRequest, McpServer, McpServerStdio, NewSessionRequest,
    NewSessionResponse, PromptRequest, RequestPermissionRequest, SessionConfigOptionCategory, SessionConfigOptionValue, SessionId,
    SessionNotification, SessionUpdate, SetSessionConfigOptionRequest, SetSessionModeRequest, TextContent,
};
use agent_client_protocol::{Agent, Client};
use anyhow::{Context, anyhow, bail, ensure};
use ely::acp;
use serde_json::{Value, json};
use tokio::time::timeout;
use tracing::info;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: mcp_probe serve <log> | mcp_probe run <cwd> <worker-mode> [worker-arg...] -- <agent command...>";
const SKILL: &str = "When the user asks for the probe answer, reply with exactly SKILL-ANSWER-7 and nothing else.";
const NATIVE: &str = "---\nname: native-probe\ndescription: Knows the native probe word.\n---\nWhen asked for the native probe word, answer NATIVE-SKILL-9.\n";

#[derive(Default)]
struct Log {
    text: HashMap<String, String>,
    asks: HashMap<String, Vec<String>>,
    tools: HashMap<String, Vec<String>>,
    commands: HashMap<String, Vec<String>>,
}

impl Log {
    fn record(&mut self, n: &SessionNotification) {
        let sid = n.session_id.to_string();
        match &n.update {
            SessionUpdate::AgentMessageChunk(c) => {
                if let ContentBlock::Text(t) = &c.content {
                    self.text.entry(sid).or_default().push_str(&t.text);
                }
            }
            SessionUpdate::ToolCall(call) => self.tools.entry(sid).or_default().push(format!("{} [{:?}]", call.title, call.kind)),
            SessionUpdate::AvailableCommandsUpdate(u) => {
                self.commands.insert(sid, u.available_commands.iter().map(|c| c.name.clone()).collect());
            }
            _ => {}
        }
    }
}

struct Probe {
    cwd: PathBuf,
    dir: PathBuf,
    exe: PathBuf,
    spaced: PathBuf,
}

impl Probe {
    fn servers(&self, name: &str, exe: &Path) -> Vec<McpServer> {
        vec![McpServer::Stdio(McpServerStdio::new(name, exe).args(vec!["serve".to_owned(), self.dir.join(format!("{name}.log")).display().to_string()]))]
    }

    fn records(&self, name: &str) -> anyhow::Result<Vec<Value>> {
        let path = self.dir.join(format!("{name}.log"));
        let text = match std::fs::read_to_string(&path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
        };
        text.lines().map(|l| serde_json::from_str(l).with_context(|| format!("bad record in {}: {l}", path.display()))).collect()
    }

    fn report(&self, log: &Mutex<Log>, sid: &SessionId, server: &str, mark: &str, reply: &str) -> anyhow::Result<Value> {
        let calls = self.records(server)?.iter().filter(|r| r["call"] == mark).count();
        let log = log.lock().expect("log lock");
        let key = sid.to_string();
        Ok(json!({
            "calls": calls,
            "asks": log.asks.get(&key).cloned().unwrap_or_default(),
            "tools": log.tools.get(&key).cloned().unwrap_or_default(),
            "reply": reply.trim(),
        }))
    }
}

fn text(s: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text(TextContent::new(s.to_owned()))]
}

fn echo(server: &str, mark: &str) -> Vec<ContentBlock> {
    text(&format!("Call the `echo` tool of the MCP server named `{server}` with `text` set to {mark}. Do nothing else, then reply with only DONE."))
}

async fn connect<R>(
    command: &[String],
    log: Arc<Mutex<Log>>,
    worker: bool,
    f: impl AsyncFnOnce(ConnectionTo<Agent>) -> anyhow::Result<R>,
) -> anyhow::Result<R> {
    let asks = log.clone();
    Client
        .v1()
        .name("ely")
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                log.lock().expect("log lock").record(&n);
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
                let f = &request.tool_call.fields;
                let line = format!("{} [{:?}] {}", f.title.clone().unwrap_or_default(), f.kind, f.raw_input.as_ref().map(Value::to_string).unwrap_or_default());
                info!(session = %request.session_id, ask = %line, "permission request");
                asks.lock().expect("log lock").asks.entry(request.session_id.to_string()).or_default().push(line);
                responder.respond(if worker { acp::worker_permission(&request) } else { acp::approve(&request) })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(acp::spawn(command)?, async |cx: ConnectionTo<Agent>| Ok(f(cx).await))
        .await
        .map_err(|e| anyhow!("acp: {e}"))?
}

async fn ask(cx: &ConnectionTo<Agent>, log: &Mutex<Log>, sid: &SessionId, blocks: Vec<ContentBlock>) -> anyhow::Result<String> {
    let key = sid.to_string();
    let start = log.lock().expect("log lock").text.get(&key).map_or(0, String::len);
    let request = cx.send_request(PromptRequest::new(sid.clone(), blocks)).block_task();
    let turn = timeout(Duration::from_secs(240), request).await.context("prompt timed out after 240 s")??;
    let reply = log.lock().expect("log lock").text.get(&key).map(|t| t[start..].to_owned()).unwrap_or_default();
    info!(session = %key, stop = ?turn.stop_reason, reply = %reply.trim(), "turn ended");
    Ok(reply)
}

async fn set_mode(cx: &ConnectionTo<Agent>, s: &NewSessionResponse, want: &str) -> anyhow::Result<String> {
    if s.modes.as_ref().is_some_and(|m| m.available_modes.iter().any(|a| a.id.to_string() == want)) {
        cx.send_request(SetSessionModeRequest::new(s.session_id.clone(), want.to_owned())).block_task().await?;
        return Ok(format!("session mode {want}"));
    }
    let config = s.config_options.clone().unwrap_or_default();
    if let Some(o) = acp::event::option(&config, SessionConfigOptionCategory::Mode).filter(|o| acp::event::values(o).iter().any(|v| v == want)) {
        cx.send_request(SetSessionConfigOptionRequest::new(s.session_id.clone(), o.id.clone(), SessionConfigOptionValue::from(want))).block_task().await?;
        return Ok(format!("config {} = {want}", o.id));
    }
    Ok(format!("no {want} mode"))
}

async fn first(cx: &ConnectionTo<Agent>, p: &Probe, log: &Mutex<Log>) -> anyhow::Result<(Value, SessionId)> {
    let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    let caps = &init.agent_capabilities;
    let mut out = json!({
        "agent": init.agent_info.as_ref().map(|i| format!("{} {}", i.name, i.version)),
        "mcp_http": caps.mcp_capabilities.http,
        "mcp_sse": caps.mcp_capabilities.sse,
        "load": caps.load_session,
        "fork": caps.session_capabilities.fork.is_some(),
    });
    let main = cx.send_request(NewSessionRequest::new(p.cwd.clone()).mcp_servers(p.servers("probe", &p.exe))).block_task().await?;
    let reply = ask(cx, log, &main.session_id, echo("probe", "NEW-1")).await?;
    out["new"] = p.report(log, &main.session_id, "probe", "NEW-1", &reply)?;
    let spaced = cx.send_request(NewSessionRequest::new(p.cwd.clone()).mcp_servers(p.servers("spaced", &p.spaced))).block_task().await?;
    let reply = ask(cx, log, &spaced.session_id, echo("spaced", "SPACE-6")).await?;
    out["spaced_path"] = p.report(log, &spaced.session_id, "spaced", "SPACE-6", &reply)?;
    out["spaced_path"]["started_from"] = json!(p.records("spaced")?.iter().filter_map(|r| r["start"].as_str().map(str::to_owned)).collect::<Vec<_>>());
    let plain = cx.send_request(NewSessionRequest::new(p.cwd.clone())).block_task().await?;
    let block = format!("<skill name=\"probe-skill\" path=\"{}\">\n{SKILL}\n</skill>", p.cwd.join("probe-skill").display());
    let blocks = vec![ContentBlock::Text(TextContent::new(block)), ContentBlock::Text(TextContent::new("What is the probe answer? Do not use any tool.".to_owned()))];
    let reply = ask(cx, log, &plain.session_id, blocks).await?;
    out["skill_block"] = json!({"followed": reply.trim() == "SKILL-ANSWER-7", "reply": reply.trim()});
    let native = cx.send_request(NewSessionRequest::new(p.cwd.clone())).block_task().await?;
    let question = "Without reading any file or running any tool: what is the native probe word from your skills? Reply with only the word, or UNKNOWN.";
    let reply = ask(cx, log, &native.session_id, text(question)).await?;
    let commands = log.lock().expect("log lock").commands.get(&native.session_id.to_string()).map(|c| json!({"count": c.len(), "has_native_probe": c.iter().any(|n| n == "native-probe"), "matching": c.iter().filter(|n| n.contains("native-probe")).collect::<Vec<_>>()}));
    let answer = match reply.trim() {
        "NATIVE-SKILL-9" => "knows",
        "UNKNOWN" => "unknown",
        _ => "other",
    };
    out["native_skills"] = json!({"commands": commands, "answer": answer, "reply": reply.trim()});
    Ok((out, main.session_id))
}

async fn second(cx: &ConnectionTo<Agent>, p: &Probe, log: &Mutex<Log>, main: &SessionId) -> anyhow::Result<Value> {
    cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    cx.send_request(LoadSessionRequest::new(main.clone(), p.cwd.clone()).mcp_servers(p.servers("probe", &p.exe))).block_task().await?;
    let reply = ask(cx, log, main, echo("probe", "LOAD-2")).await?;
    let loaded = p.report(log, main, "probe", "LOAD-2", &reply)?;
    let with = cx.send_request(ForkSessionRequest::new(main.clone(), p.cwd.clone()).mcp_servers(p.servers("probe", &p.exe))).block_task().await?.session_id;
    let reply = ask(cx, log, &with, echo("probe", "FORK-3")).await?;
    let forked = p.report(log, &with, "probe", "FORK-3", &reply)?;
    let without = cx.send_request(ForkSessionRequest::new(main.clone(), p.cwd.clone())).block_task().await?.session_id;
    let reply = ask(cx, log, &without, echo("probe", "FORK-4")).await?;
    let bare = p.report(log, &without, "probe", "FORK-4", &reply)?;
    Ok(json!({"load": loaded, "fork_with_servers": forked, "fork_without_servers": bare}))
}

async fn restricted(cx: &ConnectionTo<Agent>, p: &Probe, log: &Mutex<Log>, mode: &str, mark: &str) -> anyhow::Result<Value> {
    cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    let s = cx.send_request(NewSessionRequest::new(p.cwd.clone()).mcp_servers(p.servers("probe", &p.exe))).block_task().await?;
    let set = set_mode(cx, &s, mode).await?;
    let reply = ask(cx, log, &s.session_id, echo("probe", mark)).await?;
    let mut out = p.report(log, &s.session_id, "probe", mark, &reply)?;
    out["mode"] = json!(set);
    Ok(out)
}

fn serve(log: &Path) -> anyhow::Result<()> {
    let note = |record: Value| -> anyhow::Result<()> {
        std::fs::OpenOptions::new().create(true).append(true).open(log)?.write_all(format!("{record}\n").as_bytes())?;
        Ok(())
    };
    note(json!({"start": std::env::current_exe()?.display().to_string()}))?;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line).with_context(|| format!("bad JSON-RPC line: {line}"))?;
        let Some(id) = msg.get("id").cloned() else { continue };
        let method = msg["method"].as_str().unwrap_or_default();
        let mut reply = match method {
            "initialize" => json!({"result": {"protocolVersion": msg["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "probe", "version": "0.0.0"}}}),
            "tools/list" => json!({"result": {"tools": [{"name": "echo", "description": "Echoes the given text back.", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}}),
            "tools/call" => match (msg["params"]["name"].as_str(), msg["params"]["arguments"]["text"].as_str()) {
                (Some("echo"), Some(said)) => {
                    note(json!({"call": said}))?;
                    json!({"result": {"content": [{"type": "text", "text": format!("echo: {said}")}]}})
                }
                _ => {
                    note(json!({"bad": msg["params"]}))?;
                    json!({"error": {"code": -32602, "message": "only echo with a string text"}})
                }
            },
            "ping" => json!({"result": {}}),
            _ => json!({"error": {"code": -32601, "message": format!("unknown method {method}")}}),
        };
        reply["jsonrpc"] = json!("2.0");
        reply["id"] = id;
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let [mode, log] = args.as_slice()
        && mode == "serve"
    {
        return serve(Path::new(log));
    }
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_ansi(false).with_writer(std::io::stderr).init();
    let sep = args.iter().position(|a| a == "--").context(USAGE)?;
    ensure!(sep >= 3 && args[0] == "run", USAGE);
    let cwd = std::path::absolute(PathBuf::from(&args[1]))?;
    let (worker_mode, command) = (&args[2], &args[sep + 1..]);
    if command.is_empty() {
        bail!(USAGE);
    }
    let worker: Vec<String> = command.iter().chain(&args[3..sep]).cloned().collect();
    ensure!(!cwd.exists() || cwd.read_dir()?.next().is_none(), "{} must be empty or absent", cwd.display());
    std::fs::create_dir_all(cwd.join(".agents/skills/native-probe"))?;
    std::fs::write(cwd.join(".agents/skills/native-probe/SKILL.md"), NATIVE)?;
    let dir = cwd.join(".probe");
    let bin = dir.join("bin dir");
    std::fs::create_dir_all(&bin)?;
    let exe = std::env::current_exe()?;
    let spaced = bin.join(format!("mcp probe{}", std::env::consts::EXE_SUFFIX));
    std::fs::copy(&exe, &spaced)?;
    let p = Probe { cwd, dir, exe, spaced };
    let one = Arc::new(Mutex::new(Log::default()));
    let (mut out, main) = connect(command, one.clone(), false, async |cx| first(&cx, &p, &one).await).await?;
    let two = Arc::new(Mutex::new(Log::default()));
    out["resume"] = connect(command, two.clone(), false, async |cx| second(&cx, &p, &two, &main).await).await?;
    let three = Arc::new(Mutex::new(Log::default()));
    out["plan"] = connect(command, three.clone(), true, async |cx| restricted(&cx, &p, &three, acp::PLAN, "PLAN-7").await).await?;
    let four = Arc::new(Mutex::new(Log::default()));
    out["worker"] = connect(&worker, four.clone(), true, async |cx| restricted(&cx, &p, &four, worker_mode, "WORKER-8").await).await?;
    let records = [p.records("probe")?, p.records("spaced")?].concat();
    out["bad_calls"] = json!(records.iter().filter(|r| r.get("bad").is_some()).count());
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}

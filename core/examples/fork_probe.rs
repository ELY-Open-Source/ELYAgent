use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ContentBlock, ForkSessionRequest, InitializeRequest, LoadSessionRequest, NewSessionRequest,
    PromptRequest, RequestPermissionRequest, SessionId, SessionNotification, SessionUpdate,
    StopReason, TextContent, ToolCallStatus,
};
use agent_client_protocol::{Agent, Client};
use anyhow::{Context, anyhow, bail, ensure};
use ely::acp;
use tokio::time::{sleep, timeout};
use tracing::info;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const WORD: &str = "ORCHID-42";
const MARK: &str = "FORK-ZETA";
const ANSWER: &str = "FORKED-ORCHID-42";

#[derive(Default)]
struct Log {
    agent: HashMap<String, String>,
    user: HashMap<String, String>,
    tools: HashMap<String, HashMap<String, ToolCallStatus>>,
}

impl Log {
    fn record(&mut self, n: &SessionNotification) {
        let sid = n.session_id.to_string();
        match &n.update {
            SessionUpdate::AgentMessageChunk(c) => push(&mut self.agent, sid, &c.content),
            SessionUpdate::UserMessageChunk(c) => push(&mut self.user, sid, &c.content),
            SessionUpdate::ToolCall(call) => {
                info!(session = %sid, id = %call.tool_call_id, tool = %call.title, status = ?call.status, "tool call");
                self.tools.entry(sid).or_default().insert(call.tool_call_id.to_string(), call.status);
            }
            SessionUpdate::ToolCallUpdate(u) => {
                if let Some(status) = &u.fields.status {
                    info!(session = %sid, id = %u.tool_call_id, ?status, "tool status");
                    self.tools.entry(sid).or_default().insert(u.tool_call_id.to_string(), *status);
                }
            }
            _ => {}
        }
    }

    fn running_tool(&self, sid: &str) -> Option<String> {
        self.tools.get(sid)?.iter().find(|(_, s)| **s == ToolCallStatus::InProgress).map(|(id, _)| id.clone())
    }

    fn tool_status(&self, sid: &str, tool: &str) -> Option<ToolCallStatus> {
        self.tools.get(sid)?.get(tool).cloned()
    }

    fn agent_text(&self, sid: &str) -> String {
        self.agent.get(sid).cloned().unwrap_or_default()
    }

    fn user_text(&self, sid: &str) -> String {
        self.user.get(sid).cloned().unwrap_or_default()
    }

    fn tool_ids(&self, sid: &str) -> Vec<String> {
        let mut ids: Vec<String> = self.tools.get(sid).map(|t| t.keys().cloned().collect()).unwrap_or_default();
        ids.sort();
        ids
    }
}

struct MainRecord {
    id: SessionId,
    user: String,
    agent: String,
    tools: Vec<String>,
}

fn push(map: &mut HashMap<String, String>, sid: String, content: &ContentBlock) {
    if let ContentBlock::Text(t) = content {
        map.entry(sid).or_default().push_str(&t.text);
    }
}

fn text(s: String) -> Vec<ContentBlock> {
    vec![ContentBlock::Text(TextContent::new(s))]
}

async fn connect<R>(
    command: &[String],
    log: Arc<Mutex<Log>>,
    f: impl AsyncFnOnce(ConnectionTo<Agent>) -> anyhow::Result<R>,
) -> anyhow::Result<R> {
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
            async move |request: RequestPermissionRequest, responder, _cx| responder.respond(acp::approve(&request)),
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(acp::spawn(command)?, async |cx: ConnectionTo<Agent>| Ok(f(cx).await))
        .await
        .map_err(|e| anyhow!("acp: {e}"))?
}

async fn fork_while_running(cx: &ConnectionTo<Agent>, cwd: &Path, log: &Mutex<Log>) -> anyhow::Result<MainRecord> {
    let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    info!(agent = ?init.agent_info, fork = ?init.agent_capabilities.session_capabilities.fork, "initialized");
    ensure!(init.agent_capabilities.session_capabilities.fork.is_some(), "agent does not advertise session/fork");
    let main = cx.send_request(NewSessionRequest::new(cwd.to_path_buf())).block_task().await?.session_id;
    let ping = if cfg!(windows) { "ping -n 60 127.0.0.1" } else { "ping -c 60 127.0.0.1" };
    let prompt = format!("Remember the code word {WORD}. Run this shell command and wait for it to finish: {ping}. Then reply with only DONE.");
    info!(session = %main, "main prompt sent");
    let mut main_turn = Box::pin(cx.send_request(PromptRequest::new(main.clone(), text(prompt.clone()))).block_task());
    let sid = main.to_string();
    let tool = tokio::select! {
        r = &mut main_turn => bail!("main turn finished before a tool was running: {:?}", r.map(|r| r.stop_reason)),
        r = timeout(Duration::from_secs(180), async {
            loop {
                if let Some(id) = log.lock().expect("log lock").running_tool(&sid) {
                    break id;
                }
                sleep(Duration::from_millis(200)).await;
            }
        }) => r.context("no main tool reached InProgress within 180 s")?,
    };
    let fork = cx.send_request(ForkSessionRequest::new(main.clone(), cwd.to_path_buf())).block_task().await?.session_id;
    info!(main = %main, fork = %fork, tool = %tool, "forked while tool running");
    let question = format!("{MARK}: side question, do not run any tools. What code word did I ask you to remember? Reply with only FORKED- followed by the code word.");
    let forked = cx.send_request(PromptRequest::new(fork.clone(), text(question))).block_task().await?;
    let (answer, main_tool) = {
        let log = log.lock().expect("log lock");
        (log.agent_text(&fork.to_string()), log.tool_status(&sid, &tool))
    };
    info!(fork = %fork, stop = ?forked.stop_reason, answer = %answer.trim(), main_tool = ?main_tool, "fork answered");
    ensure!(forked.stop_reason == StopReason::EndTurn, "fork stopped with {:?}", forked.stop_reason);
    ensure!(answer.contains(ANSWER), "fork answer lacks {ANSWER}: {answer:?}");
    ensure!(main_tool == Some(ToolCallStatus::InProgress), "main tool {tool} was {main_tool:?} when the fork answered");
    let done = timeout(Duration::from_secs(300), main_turn).await.context("main turn did not finish within 300 s")??;
    let log = log.lock().expect("log lock");
    let (main_text, main_tool) = (log.agent_text(&sid), log.tool_status(&sid, &tool));
    info!(session = %main, stop = ?done.stop_reason, tool = ?main_tool, text = %main_text.trim(), "main turn finished");
    ensure!(done.stop_reason == StopReason::EndTurn, "main stopped with {:?}", done.stop_reason);
    ensure!(main_tool == Some(ToolCallStatus::Completed), "main tool {tool} ended as {main_tool:?}");
    ensure!(main_text.contains("DONE") && !main_text.contains("FORKED-"), "main text unexpected: {main_text:?}");
    let tools = log.tool_ids(&sid);
    Ok(MainRecord { id: main, user: prompt, agent: main_text, tools })
}

async fn replay(cx: &ConnectionTo<Agent>, cwd: &Path, main: &MainRecord, log: &Mutex<Log>) -> anyhow::Result<()> {
    cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    cx.send_request(LoadSessionRequest::new(main.id.clone(), cwd.to_path_buf())).block_task().await?;
    let log = log.lock().expect("log lock");
    let sid = main.id.to_string();
    let (user, agent, tools) = (log.user_text(&sid), log.agent_text(&sid), log.tool_ids(&sid));
    info!(session = %sid, user = %user.trim(), agent = %agent.trim(), ?tools, "main replay");
    ensure!(user == main.user, "replayed user messages differ from the main prompt: {user:?}");
    ensure!(agent == main.agent, "replayed agent messages differ from the main turn: {agent:?} vs {:?}", main.agent);
    ensure!(tools == main.tools, "replayed tool calls differ: {tools:?} vs {:?}", main.tools);
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_ansi(false).with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let sep = args.iter().position(|a| a == "--").context("usage: fork_probe <cwd> -- <agent command...>")?;
    ensure!(sep == 1, "usage: fork_probe <cwd> -- <agent command...>");
    let cwd = std::path::absolute(PathBuf::from(&args[0]))?;
    let command = &args[sep + 1..];
    let first = Arc::new(Mutex::new(Log::default()));
    let main = connect(command, first.clone(), async |cx| fork_while_running(&cx, &cwd, &first).await).await?;
    let second = Arc::new(Mutex::new(Log::default()));
    connect(command, second.clone(), async |cx| replay(&cx, &cwd, &main, &second).await).await?;
    println!("PASS main={}", main.id);
    Ok(())
}

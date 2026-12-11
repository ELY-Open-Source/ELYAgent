use std::path::Path;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ContentBlock, InitializeRequest, LoadSessionRequest, NewSessionRequest, PermissionOptionKind,
    PromptRequest, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, SessionId, SessionNotification, SessionUpdate, StopReason,
    TextContent,
};
use agent_client_protocol::{AcpAgent, Agent, Client, LineDirection};
use anyhow::{Context, anyhow, bail};
use tokio::sync::mpsc::UnboundedSender;
use tracing::{debug, info, warn};

pub enum Start {
    New,
    Load(String),
}

pub struct Turn {
    pub session_id: String,
    pub stop_reason: StopReason,
}

pub fn spawn(command: &[String]) -> anyhow::Result<AcpAgent> {
    let (program, args) = command.split_first().context("empty agent command")?;
    let resolved =
        which::which(program).with_context(|| format!("agent executable not found: {program}"))?;
    info!(program = %resolved.display(), ?args, "spawn agent");
    let argv = std::iter::once(resolved.to_string_lossy().into_owned()).chain(args.iter().cloned());
    let agent = AcpAgent::from_args(argv).map_err(|e| anyhow!("{e}"))?;
    Ok(agent.with_debug(|line, direction| {
        if matches!(direction, LineDirection::Stderr) {
            debug!(target: "agent_stderr", "{line}");
        }
    }))
}

pub async fn run_turn(
    agent: AcpAgent,
    cwd: &Path,
    start: Start,
    prompt: &str,
    updates: UnboundedSender<SessionUpdate>,
) -> anyhow::Result<Turn> {
    let cwd = cwd.to_path_buf();
    let prompt = prompt.to_owned();
    Client
        .v1()
        .name("ely")
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                match &n.update {
                    SessionUpdate::ToolCall(call) => info!(session = %n.session_id, id = %call.tool_call_id, tool = %call.title, status = ?call.status, "tool call"),
                    SessionUpdate::ToolCallUpdate(u) if u.fields.status.is_some() => info!(session = %n.session_id, id = %u.tool_call_id, status = ?u.fields.status, "tool status"),
                    _ => {}
                }
                if updates.send(n.update).is_err() {
                    warn!("update receiver dropped");
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| responder.respond(approve(&request)),
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(agent, async move |cx: ConnectionTo<Agent>| {
            let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
            info!(agent = ?init.agent_info, load_session = init.agent_capabilities.load_session, "initialized");
            let (session_id, mode): (SessionId, &str) = match start {
                Start::New => (cx.send_request(NewSessionRequest::new(cwd.clone())).block_task().await?.session_id, "new"),
                Start::Load(id) => {
                    if !init.agent_capabilities.load_session {
                        return Err(agent_client_protocol::Error::new(agent_client_protocol::ErrorCode::INTERNAL_ERROR, "agent does not support session/load"));
                    }
                    cx.send_request(LoadSessionRequest::new(id.clone(), cwd.clone())).block_task().await?;
                    (id.into(), "load")
                }
            };
            info!(session = %session_id, mode, "session ready");
            let response = cx
                .send_request(PromptRequest::new(session_id.clone(), vec![ContentBlock::Text(TextContent::new(prompt))]))
                .block_task()
                .await?;
            info!(session = %session_id, stop = ?response.stop_reason, "turn finished");
            Ok(Turn { session_id: session_id.to_string(), stop_reason: response.stop_reason })
        })
        .await
        .map_err(|e| anyhow!("acp: {e}"))
}

pub fn approve(request: &RequestPermissionRequest) -> RequestPermissionResponse {
    let option = [
        PermissionOptionKind::AllowOnce,
        PermissionOptionKind::AllowAlways,
    ]
    .iter()
    .find_map(|kind| request.options.iter().find(|o| o.kind == *kind));
    match option {
        Some(o) => {
            info!(tool = ?request.tool_call.tool_call_id, option = %o.option_id, "permission approved");
            RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
                SelectedPermissionOutcome::new(o.option_id.clone()),
            ))
        }
        None => {
            warn!(tool = ?request.tool_call.tool_call_id, "permission request without allow option");
            RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
        }
    }
}

pub fn chunk_text(update: &SessionUpdate) -> Option<&str> {
    match update {
        SessionUpdate::AgentMessageChunk(c) => match &c.content {
            ContentBlock::Text(t) => Some(&t.text),
            _ => None,
        },
        _ => None,
    }
}

pub fn ensure_end_turn(turn: &Turn) -> anyhow::Result<()> {
    if turn.stop_reason != StopReason::EndTurn {
        bail!("turn stopped with {:?}", turn.stop_reason);
    }
    Ok(())
}

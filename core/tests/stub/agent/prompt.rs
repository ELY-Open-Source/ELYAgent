use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::v1::schema::{
    AvailableCommand, AvailableCommandsUpdate, ConfigOptionUpdate, ContentBlock, CreateElicitationRequest, CurrentModeUpdate, ContentChunk, PermissionOption, PermissionOptionKind, Plan, PlanEntry, PlanEntryPriority,
    PlanEntryStatus, PromptRequest, PromptResponse, RequestPermissionOutcome, RequestPermissionRequest, ResourceLink, SessionNotification,
    Cost, SessionUpdate, StopReason, TextContent, ToolCall, ToolCallStatus, ToolCallUpdate, ToolCallUpdateFields, ToolKind, Usage, UsageUpdate,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Client, Error};
use tokio::sync::Notify;
use tracing::{info, warn};

use crate::config::{first_model_id, stub_config};
use crate::goal::checklist;
use crate::swarm::consult;
use crate::{Script, State, read_optional_file};

pub(super) fn reply(prompt: &PromptRequest) -> String {
    let text: Vec<String> = prompt
        .prompt
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text(t) => Some(t.text.clone()),
            ContentBlock::Image(i) => Some(format!("[image {} {}]", i.mime_type, i.data.len())),
            ContentBlock::ResourceLink(l) => Some(format!("[link {} {}]", l.name, l.uri)),
            _ => None,
        })
        .collect();
    format!("stub: {}", text.join(" "))
}

/// Asks permission for `touch <name>` as an execute tool call and creates the file when the client allows it.
async fn touch(state: &State, prompt: &PromptRequest, cx: &ConnectionTo<Client>, exit: Option<u64>) -> Result<(), Error> {
    let text = reply(prompt);
    let Some(name) = text.split("`touch ").nth(1).and_then(|rest| rest.split('`').next()) else { return Ok(()) };
    let session = prompt.session_id.to_string();
    let input = serde_json::json!({ "command": format!("touch {name}") });
    let call = ToolCall::new("touch", format!("touch {name}")).kind(ToolKind::Execute).status(ToolCallStatus::Pending).raw_input(input.clone());
    cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::ToolCall(call)))?;
    let fields = ToolCallUpdateFields::new().kind(ToolKind::Execute).raw_input(input);
    let options = vec![
        PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
        PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
    ];
    let request = RequestPermissionRequest::new(prompt.session_id.clone(), ToolCallUpdate::new("touch", fields), options);
    let asked = cx.send_request(request);
    if let Some(ms) = exit {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ms));
            warn!(ms, code = super::CRASH, "scripted exit after asking permission");
            std::process::exit(super::CRASH);
        });
    }
    let response = asked.block_task().await?;
    let allowed = matches!(&response.outcome, RequestPermissionOutcome::Selected(s) if s.option_id.to_string() == "allow");
    info!(%session, name, allowed, "touch permission answered");
    let cwd = state.cwds.lock().unwrap_or_else(|e| e.into_inner()).get(&session).cloned();
    if let (true, Some(cwd)) = (allowed, cwd) {
        std::fs::write(cwd.join(name), b"").map_err(|e| Error::internal_error().data(e.to_string()))?;
    }
    let status = if allowed { ToolCallStatus::Completed } else { ToolCallStatus::Failed };
    let update = ToolCallUpdate::new("touch", ToolCallUpdateFields::new().status(status));
    cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::ToolCallUpdate(update)))?;
    Ok(())
}

/// Asks to leave plan mode as a switch_mode tool call, as Claude Code's Approve Plan does; false when refused.
async fn exit_plan(prompt: &PromptRequest, cx: &ConnectionTo<Client>) -> Result<bool, Error> {
    let fields = ToolCallUpdateFields::new().kind(ToolKind::SwitchMode).title("Ready to code?");
    let options = vec![
        PermissionOption::new("default", "Yes", PermissionOptionKind::AllowOnce),
        PermissionOption::new("plan", "No, keep planning", PermissionOptionKind::RejectOnce),
    ];
    let request = RequestPermissionRequest::new(prompt.session_id.clone(), ToolCallUpdate::new("exit-plan", fields), options);
    let response = cx.send_request(request).block_task().await?;
    let allowed = matches!(&response.outcome, RequestPermissionOutcome::Selected(s) if s.option_id.to_string() == "default");
    info!(session = %prompt.session_id, allowed, "exit plan answered");
    Ok(allowed)
}

/// Sends the form written as `` `form <json>` `` in the prompt and returns the client's answer as JSON; `` `withdraw` `` takes the form back after 300 ms, `` `linger` `` works on 2 s after its answer, and a client without forms gets none.
async fn form(state: &State, prompt: &PromptRequest, cx: &ConnectionTo<Client>) -> Result<Option<String>, Error> {
    let text = reply(prompt);
    let Some(json) = text.split("`form ").nth(1).and_then(|rest| rest.split('`').next()) else { return Ok(None) };
    if !state.forms.load(std::sync::atomic::Ordering::Relaxed) {
        return Ok(Some("no forms".to_owned()));
    }
    let bad = |e: serde_json::Error| Error::internal_error().data(e.to_string());
    let mut value: serde_json::Value = serde_json::from_str(json).map_err(bad)?;
    value["sessionId"] = prompt.session_id.to_string().into();
    let request: CreateElicitationRequest = serde_json::from_value(value).map_err(bad)?;
    let sent = cx.send_request(request);
    if text.contains("`withdraw`") {
        tokio::time::sleep(Duration::from_millis(300)).await;
        sent.cancel()?;
    }
    let answer = match sent.block_task().await {
        Ok(response) => serde_json::to_string(&response).map_err(bad)?,
        Err(e) => format!("error {}", i32::from(e.code)),
    };
    if text.contains("`linger`") {
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    Ok(Some(answer))
}

/// Streams a thought, a plan, a context usage update and an image link, the updates Core maps besides text and tools.
fn rich(prompt: &PromptRequest, cx: &ConnectionTo<Client>) -> Result<(), Error> {
    let sid = prompt.session_id.clone();
    let thought = ContentChunk::new(ContentBlock::Text(TextContent::new("stub: thinking")));
    cx.send_notification(SessionNotification::new(sid.clone(), SessionUpdate::AgentThoughtChunk(thought)))?;
    let plan = Plan::new(vec![
        PlanEntry::new("read", PlanEntryPriority::High, PlanEntryStatus::Completed),
        PlanEntry::new("reply", PlanEntryPriority::Medium, PlanEntryStatus::InProgress),
    ]);
    cx.send_notification(SessionNotification::new(sid.clone(), SessionUpdate::Plan(plan)))?;
    cx.send_notification(SessionNotification::new(sid.clone(), SessionUpdate::UsageUpdate(UsageUpdate::new(120, 1000).cost(Cost::new(0.5, "USD")))))?;
    let link = ContentChunk::new(ContentBlock::ResourceLink(ResourceLink::new("shot.png", "file:///shot.png").mime_type("image/png")));
    cx.send_notification(SessionNotification::new(sid, SessionUpdate::AgentMessageChunk(link)))?;
    Ok(())
}

/// Replies with the prompt text and reports the reply's length in bytes as the turn's token usage.
pub(super) async fn answer(script: Script, state: Arc<State>, prompt: PromptRequest, prompt_n: u32, signal: Arc<Notify>, cx: ConnectionTo<Client>) -> Result<PromptResponse, Error> {
    let session = prompt.session_id.to_string();
    let forked = state.forks.lock().unwrap_or_else(|e| e.into_inner()).contains(&session);
    let delay = if forked && !script.slow_fork { 0 } else { script.delay };
    let delay = if reply(&prompt).starts_with("stub: SLOW") { delay + script.slow } else { delay };
    if script.ack && !forked {
        let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new("stub: started")));
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::AgentMessageChunk(chunk)))?;
    }
    let how = tokio::select! {
        how = async {
            match &script.gate {
                Some(gate) => crate::held(gate, &format!("end-{prompt_n}")).await,
                None => {
                    tokio::time::sleep(Duration::from_secs(delay)).await;
                    String::new()
                }
            }
        } => how,
        () = state.joining.notified() => {
            tokio::time::sleep(Duration::from_millis(500)).await;
            String::new()
        }
        () = signal.notified(), if !script.ignore_cancel => {
            info!(%session, "prompt cancelled");
            return Ok(PromptResponse::new(StopReason::Cancelled));
        }
    };
    match how.as_str() {
        "max" => return Ok(PromptResponse::new(StopReason::MaxTurnRequests)),
        "fail" => return Err(Error::internal_error().data("scripted failure")),
        _ => {}
    }
    state.cancels.lock().unwrap_or_else(|e| e.into_inner()).remove(&session);
    if script.cancel_on == Some(prompt_n) || script.cancel_from.is_some_and(|from| prompt_n >= from) {
        info!(%session, prompt_n, "agent self-cancelled prompt");
        return Ok(PromptResponse::new(StopReason::Cancelled));
    }
    if script.max_turn_on == Some(prompt_n) {
        let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new(format!("stub: max-turn-{prompt_n}"))));
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::AgentMessageChunk(chunk)))?;
        return Ok(PromptResponse::new(StopReason::MaxTurnRequests));
    }
    if script.touch {
        touch(&state, &prompt, &cx, script.exit_on_ask).await?;
    }
    if reply(&prompt).contains("`exit plan`") && !exit_plan(&prompt, &cx).await? {
        return Ok(PromptResponse::new(StopReason::Cancelled));
    }
    if script.rich {
        rich(&prompt, &cx)?;
    }
    if script.commands > 0 {
        let commands = (0..script.commands).map(|i| AvailableCommand::new(format!("command-{i}"), "d".repeat(400))).collect();
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(commands))))?;
    }
    for used in (1..=script.usage).flat_map(|n| [n, n]) {
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::UsageUpdate(UsageUpdate::new(used, 1000 * u64::from(prompt_n)))))?;
        if script.usage_gap > 0 {
            tokio::time::sleep(Duration::from_millis(script.usage_gap)).await;
        }
    }
    let mut text = reply(&prompt);
    if let Some(answer) = form(&state, &prompt, &cx).await? {
        text = format!("stub: form {answer}");
    }
    for joined in state.joined.lock().unwrap_or_else(|e| e.into_inner()).drain(..) {
        text.push_str(&format!(" [joined {joined}]"));
    }
    if let Some(ely) = &script.ask {
        text.push_str(&consult(&script, &state, &prompt, ely).await);
    }
    if !forked
        && let Some(ely) = &script.tasks
    {
        text.push_str(&checklist(&script, &state, &prompt, ely).await?);
    }
    if let Some(dir) = &script.load {
        let earlier = state.loaded.lock().unwrap_or_else(|e| e.into_inner()).get(&session).cloned();
        if let Some(earlier) = earlier {
            text = format!("{text} (earlier: {earlier})");
        }
        let mut kept = read_optional_file(&dir.join(&session))?;
        kept.push_str(&reply(&prompt));
        kept.push('\n');
        std::fs::write(dir.join(&session), kept).map_err(|e| Error::internal_error().data(e.to_string()))?;
    }
    if script.report_config
        && let Some((model, level)) = state.configs.lock().unwrap_or_else(|e| e.into_inner()).get(&session).cloned()
    {
        let label = if model.is_empty() { "-" } else { model.as_str() };
        text.push_str(&format!(" [cfg: {label}/{level}]"));
    }
    if script.report_mode {
        let mode = state.modes.lock().unwrap_or_else(|e| e.into_inner()).get(&session).cloned().unwrap_or_else(|| "default".to_owned());
        text.push_str(&format!(" [mode: {mode}]"));
    }
    if let Some(mode) = reply(&prompt).split("`leave to ").nth(1).and_then(|r| r.split('`').next()) {
        state.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(session.clone(), mode.to_owned());
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new(mode.to_owned()))))?;
    }
    if script.drift_on == Some(prompt_n) && (!script.config_models.is_empty() || script.levels_only.is_some()) {
        let drifted_model = first_model_id(&script.config_models);
        let drifted_level = "low".to_owned();
        state.configs.lock().unwrap_or_else(|e| e.into_inner()).insert(session.clone(), (drifted_model.clone(), drifted_level.clone()));
        let opts = stub_config(&script.config_models, script.levels_only.as_deref(), &drifted_model, &drifted_level);
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(opts))))?;
    }
    if script.empty_on == Some(prompt_n) {
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(Vec::new()))))?;
    }
    if prompt_n == 1
        && let Some(marker) = script.idle_drift_marker.clone()
        && (!script.config_models.is_empty() || script.levels_only.is_some())
    {
        let drift_state = state.clone();
        let drift_models = script.config_models.clone();
        let drift_levels = script.levels_only.clone();
        let sid = prompt.session_id.clone();
        let session_key = session.clone();
        let drift_cx = cx.clone();
        cx.spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let drifted_model = first_model_id(&drift_models);
            let drifted_level = "low".to_owned();
            drift_state.configs.lock().unwrap_or_else(|e| e.into_inner()).insert(session_key, (drifted_model.clone(), drifted_level.clone()));
            let opts = stub_config(&drift_models, drift_levels.as_deref(), &drifted_model, &drifted_level);
            drift_cx.send_notification(SessionNotification::new(sid, SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(opts))))?;
            if let Err(e) = std::fs::write(&marker, b"1") {
                warn!(path = %marker.display(), error = %e, "failed to write idle drift marker");
            }
            Ok(())
        })?;
    }
    let tokens = text.len() as u64;
    let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new(text)));
    cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::AgentMessageChunk(chunk)))?;
    if script.rich {
        let (sid, late) = (prompt.session_id.clone(), cx.clone());
        cx.spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            late.send_notification(SessionNotification::new(sid, SessionUpdate::UsageUpdate(UsageUpdate::new(240, 1000))))
        })?;
    }
    info!(%session, forked, "prompt answered");
    Ok(PromptResponse::new(StopReason::EndTurn).usage(Usage::new(tokens, 0, tokens)))
}

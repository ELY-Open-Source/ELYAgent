use std::path::Path;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ContentBlock, InitializeRequest, LoadSessionRequest, NewSessionRequest, PermissionOptionKind,
    PromptRequest, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, SessionId, SessionNotification, SessionUpdate, StopReason,
    TextContent, ToolCallUpdateFields, ToolKind,
};
use agent_client_protocol::{AcpAgent, Agent, Client, LineDirection};
use anyhow::{Context, anyhow, bail};
use serde_json::Value;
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
                debug!(session = %n.session_id, update = ?n.update, "session update");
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

const SHELLS: [&str; 6] = ["bash", "sh", "zsh", "pwsh", "powershell", "cmd"];
const SCRIPT_FLAGS: [&str; 5] = ["-c", "-lc", "-Command", "-command", "/c"];
const NO_HELPERS: [&str; 2] = ["--no-ext-diff", "--no-textconv"];
const DIFF_OPTS: [&str; 11] = [
    "--no-ext-diff", "--no-textconv", "--stat", "--numstat", "--shortstat", "--name-only", "--name-status",
    "--no-color", "--patch", "-p", "-w",
];
const DIFF_ONLY_OPTS: [&str; 2] = ["--cached", "--staged"];
const LOG_OPTS: [&str; 7] = ["--oneline", "--graph", "--decorate", "--all", "--no-merges", "--reverse", "--first-parent"];
const SHOW_OPTS: [&str; 3] = ["--oneline", "--no-patch", "-s"];
const BLAME_OPTS: [&str; 4] = ["--no-textconv", "-w", "-s", "-e"];
const STATUS_OPTS: [&str; 6] = ["-s", "--short", "-b", "--branch", "-sb", "--porcelain"];

pub fn approve(request: &RequestPermissionRequest) -> RequestPermissionResponse {
    select(request, &[PermissionOptionKind::AllowOnce, PermissionOptionKind::AllowAlways])
}

pub fn worker_permission(request: &RequestPermissionRequest) -> RequestPermissionResponse {
    let fields = &request.tool_call.fields;
    let allowed = read_only(fields);
    info!(tool = %request.tool_call.tool_call_id, kind = ?fields.kind, title = ?fields.title, input = ?fields.raw_input, allowed, "worker permission");
    if allowed {
        select(request, &[PermissionOptionKind::AllowOnce])
    } else {
        select(request, &[PermissionOptionKind::RejectOnce, PermissionOptionKind::RejectAlways])
    }
}

fn select(request: &RequestPermissionRequest, kinds: &[PermissionOptionKind]) -> RequestPermissionResponse {
    match kinds.iter().find_map(|kind| request.options.iter().find(|o| o.kind == *kind)) {
        Some(o) => {
            info!(tool = %request.tool_call.tool_call_id, option = %o.option_id, kind = ?o.kind, "permission answered");
            RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
                SelectedPermissionOutcome::new(o.option_id.clone()),
            ))
        }
        None => {
            warn!(tool = %request.tool_call.tool_call_id, ?kinds, "permission request without matching option");
            RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
        }
    }
}

fn read_only(fields: &ToolCallUpdateFields) -> bool {
    match fields.kind {
        Some(ToolKind::Read | ToolKind::Search) => true,
        Some(ToolKind::Execute) => fields.raw_input.as_ref().and_then(command).is_some_and(|c| read_only_git(&c)),
        _ => false,
    }
}

pub fn command(input: &Value) -> Option<String> {
    match input.get("command").or_else(|| input.get("CommandLine"))? {
        Value::String(s) => Some(unwrap_shell(s).to_owned()),
        Value::Array(parts) => match parts.iter().map(Value::as_str).collect::<Option<Vec<_>>>()?.as_slice() {
            [shell, flag, script] if is_shell(shell) && SCRIPT_FLAGS.contains(flag) => Some((*script).to_owned()),
            parts => Some(parts.join(" ")),
        },
        _ => None,
    }
}

fn unwrap_shell(command: &str) -> &str {
    let command = command.trim();
    let split = match command.strip_prefix('"') {
        Some(quoted) => quoted.split_once('"'),
        None => command.split_once(char::is_whitespace),
    };
    let Some((program, rest)) = split else { return command };
    let Some((flag, script)) = rest.trim_start().split_once(char::is_whitespace) else { return command };
    if !is_shell(program) || !SCRIPT_FLAGS.contains(&flag) {
        return command;
    }
    let script = script.trim();
    ['\'', '"'].iter().find_map(|q| script.strip_prefix(*q)?.strip_suffix(*q)).unwrap_or(script)
}

fn is_shell(program: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).to_ascii_lowercase();
    SHELLS.contains(&name.strip_suffix(".exe").unwrap_or(&name))
}

fn read_only_git(command: &str) -> bool {
    if command.contains(['|', '>', '<', ';', '&', '`', '$', '(', ')', '\n', '\r', '\'', '"', '\\']) {
        return false;
    }
    let words: Vec<&str> = command.split_whitespace().collect();
    let ["git", "--no-optional-locks", sub, rest @ ..] = words.as_slice() else { return false };
    let opts = rest.iter().position(|w| *w == "--").map_or(rest, |i| &rest[..i]);
    let (sets, required): (&[&[&str]], &[&str]) = match *sub {
        "diff" => (&[&DIFF_OPTS, &DIFF_ONLY_OPTS], &NO_HELPERS),
        "log" => (&[&DIFF_OPTS, &LOG_OPTS], &NO_HELPERS),
        "show" => (&[&DIFF_OPTS, &SHOW_OPTS], &NO_HELPERS),
        "blame" => (&[&BLAME_OPTS], &NO_HELPERS[1..]),
        "status" => (&[&STATUS_OPTS], &[]),
        _ => return false,
    };
    let known = |w: &str| sets.iter().any(|set| set.contains(&w)) || (*sub == "log" && is_count(w)) || is_revision(w);
    required.iter().all(|r| opts.contains(r)) && opts.iter().all(|w| known(w))
}

fn is_count(word: &str) -> bool {
    word.strip_prefix('-').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn is_revision(word: &str) -> bool {
    !word.starts_with('-') && word.chars().all(|c| c.is_ascii_alphanumeric() || "._/~^@{}:-".contains(c))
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

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{PermissionOption, ToolCallUpdate};
    use serde_json::json;

    fn request(kind: ToolKind, input: Value) -> RequestPermissionRequest {
        let fields = ToolCallUpdateFields::new().kind(kind).raw_input(input);
        let options = vec![
            PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
            PermissionOption::new("always", "Always", PermissionOptionKind::AllowAlways),
            PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
        ];
        RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), options)
    }

    fn chosen(response: RequestPermissionResponse) -> String {
        match response.outcome {
            RequestPermissionOutcome::Selected(s) => s.option_id.to_string(),
            other => format!("{other:?}"),
        }
    }

    #[test]
    fn read_only_git_allows_closed_grammar() {
        for c in [
            "git --no-optional-locks status",
            "git --no-optional-locks status -sb src/",
            "git --no-optional-locks log --no-ext-diff --no-textconv --oneline -5",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --cached HEAD~1 -- src/a.rs",
            "git --no-optional-locks show --no-textconv --no-ext-diff --stat abc123",
            "git --no-optional-locks blame --no-textconv -w core/src/acp.rs",
        ] {
            assert!(read_only_git(c), "{c}");
        }
    }

    #[test]
    fn read_only_git_rejects_everything_else() {
        for c in [
            "touch probe.txt",
            "ely ask reviewer",
            "git status",
            "git --no-optional-locks commit -m x",
            "git --no-optional-locks -c core.pager=x log --no-ext-diff --no-textconv",
            "git -C .. --no-optional-locks status",
            "git --no-optional-locks diff",
            "git --no-optional-locks log --oneline",
            "git --no-optional-locks blame a.rs",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --output=x",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --ext-diff",
            "git --no-optional-locks log --no-ext-diff --no-textconv --textconv",
            "git --no-optional-locks diff -- --no-ext-diff --no-textconv",
            "git --no-optional-locks diff --no-textconv -- --no-ext-diff",
            "git --no-optional-locks log --grep --no-ext-diff --no-textconv",
            "git --no-optional-locks log -n --no-ext-diff --no-textconv",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --no-index a b",
            "git --no-optional-locks status -v",
            "git --no-optional-locks status --verbose",
            "git --no-optional-locks status --untracked-files=all",
            "git --no-optional-locks status 'a b'",
            "git --no-optional-locks status a\\b",
            "git --no-optional-locks status | head",
            "git --no-optional-locks log > x",
            "git --no-optional-locks status; rm x",
            "git --no-optional-locks status && touch x",
            "git --no-optional-locks show $(touch x)",
            "git --no-optional-locks status\ntouch x",
            "git --no-optional-locks",
        ] {
            assert!(!read_only_git(c), "{c}");
        }
    }

    #[test]
    fn worker_permission_rejects_touch_and_edits() {
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": "touch probe.txt"})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": ["bash", "-lc", "touch probe.txt"]})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": "\"C:\\pwsh.exe\" -Command 'touch probe.txt'"})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": "pwsh -Command 'git --no-optional-locks status'; touch x"})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": "git status"})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"CommandLine": "touch probe.txt", "BypassSandbox": true})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Edit, json!({"file_path": "a"})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Other, json!({})))), "reject");
    }

    #[test]
    fn worker_permission_allows_reads_once() {
        assert_eq!(chosen(worker_permission(&request(ToolKind::Read, json!({"file_path": "a"})))), "allow");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Search, json!({"pattern": "x"})))), "allow");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": ["git", "--no-optional-locks", "status"]})))), "allow");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"CommandLine": "git --no-optional-locks status --short"})))), "allow");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": ["bash", "-lc", "git --no-optional-locks status"]})))), "allow");
        let codex = r#""C:\Users\zhang\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command 'git --no-optional-locks status'"#;
        assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, json!({"command": codex})))), "allow");
    }

    #[test]
    fn worker_permission_cancels_without_reject_option() {
        let fields = ToolCallUpdateFields::new().kind(ToolKind::Edit);
        let only_allow = vec![PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce)];
        let r = RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), only_allow);
        assert!(matches!(worker_permission(&r).outcome, RequestPermissionOutcome::Cancelled));
    }
}

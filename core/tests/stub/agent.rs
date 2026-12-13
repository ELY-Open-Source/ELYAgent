//! Scriptable ACP test agent. Without `--touch` or `--tasks` it never edits files or runs commands, so it never registers a checklist.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::v1::schema::{
    AgentCapabilities, CancelNotification, ContentBlock, ContentChunk, ForkSessionRequest, ForkSessionResponse, InitializeRequest,
    InitializeResponse, LoadSessionRequest, LoadSessionResponse, NewSessionRequest, NewSessionResponse, PermissionOption,
    PermissionOptionKind, PromptRequest, PromptResponse, RequestPermissionOutcome, RequestPermissionRequest, SessionCapabilities,
    SessionForkCapabilities, SessionNotification, SessionUpdate, StopReason, TextContent, ToolCall, ToolCallStatus, ToolCallUpdate,
    ToolCallUpdateFields, ToolKind, Usage,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Agent, Client, Error, Stdio};
use clap::Parser;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;
use tracing::{info, warn};

/// Exit code of a scripted crash.
const CRASH: i32 = 3;

#[derive(Parser, Debug, Clone)]
struct Script {
    /// Seconds to wait before each reply in a session from `session/new`; forks reply at once unless `--slow-fork`. `session/cancel` ends the wait.
    #[arg(long, default_value_t = 0)]
    delay: u64,
    /// Exit with code 3 on the Nth prompt, counted from 1 across sessions, without replying.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    crash_on: Option<u32>,
    /// Declare and serve `session/fork`.
    #[arg(long)]
    fork: bool,
    /// Refuse `session/new` with Authentication required, as an agent that is not logged in does.
    #[arg(long)]
    login: bool,
    /// Send `stub: started` as soon as a prompt in a session from `session/new` arrives.
    #[arg(long)]
    ack: bool,
    /// Make forks wait `--delay` too.
    #[arg(long)]
    slow_fork: bool,
    /// Declare and serve `session/load`, keeping each session's prompts in this directory; a loaded session's replies end with its earlier prompts.
    #[arg(long)]
    load: Option<PathBuf>,
    /// On a prompt naming `` `touch <file>` ``, ask permission to run it and create the file in the session directory if allowed.
    #[arg(long)]
    touch: bool,
    /// Seconds a prompt starting with `SLOW` waits on top of `--delay`.
    #[arg(long, default_value_t = 0)]
    slow: u64,
    /// The `ely` binary run for each `` `ask <role>: <message>` `` in a prompt, following `PENDING` with `ely wait`.
    #[arg(long)]
    ask: Option<PathBuf>,
    /// HOME and USERPROFILE for `--ask` and `--tasks`, where `ely` finds core.json.
    #[arg(long)]
    home: Option<PathBuf>,
    /// The `ely` binary for Goal: a prompt naming `ely tasks` writes TASKS.md with 5 open items and registers it; later prompts tick one item each.
    #[arg(long)]
    tasks: Option<PathBuf>,
    /// Leave `initialize` unanswered until stdin closes, simulating a hung ACP handshake.
    #[arg(long)]
    hang_init: bool,
    /// Leave `initialize` unanswered only when creating this marker file succeeds; later processes proceed normally.
    #[arg(long)]
    hang_once: Option<PathBuf>,
}

#[derive(Default)]
struct State {
    sessions: AtomicU64,
    prompts: AtomicU32,
    cancels: Mutex<HashMap<String, Arc<Notify>>>,
    forks: Mutex<HashSet<String>>,
    cwds: Mutex<HashMap<String, PathBuf>>,
    /// Earlier prompts of sessions opened by `session/load`.
    loaded: Mutex<HashMap<String, String>>,
}

impl State {
    /// Unique across stub processes, as real agents' session ids are.
    fn session(&self) -> String {
        format!("stub-{}-{}", std::process::id(), self.sessions.fetch_add(1, Ordering::Relaxed) + 1)
    }

    /// The cancel signal for a session; `notify_one` keeps a permit, so a cancel before the wait still counts.
    fn cancel_signal(&self, session: &str) -> Arc<Notify> {
        let mut cancels = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
        let signal = Arc::new(Notify::new());
        cancels.insert(session.to_owned(), signal.clone());
        signal
    }

    fn bind(&self, session: &str, cwd: PathBuf) {
        self.cwds.lock().unwrap_or_else(|e| e.into_inner()).insert(session.to_owned(), cwd);
    }

    fn cancel(&self, session: &str) {
        let signal = self.cancels.lock().unwrap_or_else(|e| e.into_inner()).remove(session);
        match signal {
            Some(signal) => signal.notify_one(),
            None => info!(%session, "cancel with no running prompt"),
        }
    }
}

fn reply(prompt: &PromptRequest) -> String {
    let text: Vec<&str> = prompt
        .prompt
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .collect();
    format!("stub: {}", text.join(" "))
}

/// Asks permission for `touch <name>` as an execute tool call and creates the file when the client allows it.
async fn touch(state: &State, prompt: &PromptRequest, cx: &ConnectionTo<Client>) -> Result<(), Error> {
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
    let response = cx.send_request(request).block_task().await?;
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

/// Runs `ely ask` for each `` `ask <role>: <message>` `` in the prompt and `ely wait` after each `PENDING`; returns ` [ask <role> -> <step>; wait -> <step>]` per ask.
async fn consult(script: &Script, state: &State, prompt: &PromptRequest, ely: &Path) -> String {
    let text = reply(prompt);
    let cwd = state.cwds.lock().unwrap_or_else(|e| e.into_inner()).get(&prompt.session_id.to_string()).cloned();
    let mut out = String::new();
    for part in text.split("`ask ").skip(1) {
        let Some((role, message)) = part.split_once('`').and_then(|(call, _)| call.split_once(": ")) else { continue };
        let mut steps = Vec::new();
        let mut args = vec!["ask".to_owned(), role.to_owned()];
        loop {
            let mut command = tokio::process::Command::new(ely);
            command.args(&args).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
            if let Some(home) = &script.home {
                command.env("HOME", home).env("USERPROFILE", home);
            }
            if let Some(cwd) = &cwd {
                command.current_dir(cwd);
            }
            let mut child = command.spawn().expect("spawn ely");
            let mut stdin = child.stdin.take().expect("ely stdin");
            if args[0] == "ask" {
                stdin.write_all(message.as_bytes()).await.expect("write ely stdin");
            }
            drop(stdin);
            let output = child.wait_with_output().await.expect("run ely");
            let stdout = String::from_utf8_lossy(&output.stdout).trim_end().to_owned();
            info!(?args, status = %output.status, %stdout, "ely ran");
            if !output.status.success() {
                steps.push(format!("failed: {}", String::from_utf8_lossy(&output.stderr).trim()));
                break;
            }
            match stdout.strip_prefix("PENDING ") {
                Some(ticket) => {
                    steps.push("PENDING".to_owned());
                    args = vec!["wait".to_owned(), ticket.to_owned()];
                }
                None => {
                    steps.push(stdout);
                    break;
                }
            }
        }
        out.push_str(&format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
    }
    out
}

/// Writes and registers TASKS.md on the Goal brief, else ticks its first open item; returns ` [tasks -> <step>]`.
async fn checklist(script: &Script, state: &State, prompt: &PromptRequest, ely: &Path) -> String {
    let Some(cwd) = state.cwds.lock().unwrap_or_else(|e| e.into_inner()).get(&prompt.session_id.to_string()).cloned() else { return String::new() };
    let file = cwd.join("TASKS.md");
    if !reply(prompt).contains("ely tasks") {
        let Ok(body) = std::fs::read_to_string(&file) else { return String::new() };
        std::fs::write(&file, body.replacen("- [ ]", "- [x]", 1)).expect("tick TASKS.md");
        return " [tasks -> ticked]".to_owned();
    }
    let items: String = (1..=5).map(|i| format!("- [ ] step {i}\n")).collect();
    std::fs::write(&file, format!("# Tasks\n\n{items}")).expect("write TASKS.md");
    let mut command = tokio::process::Command::new(ely);
    command.args(["tasks", "TASKS.md"]).current_dir(&cwd).stdin(std::process::Stdio::null());
    if let Some(home) = &script.home {
        command.env("HOME", home).env("USERPROFILE", home);
    }
    let output = command.output().await.expect("run ely tasks");
    info!(status = %output.status, "ely tasks ran");
    let out = if output.status.success() { &output.stdout } else { &output.stderr };
    format!(" [tasks -> {}]", String::from_utf8_lossy(out).trim())
}

/// Replies with the prompt text and reports the reply's length in bytes as the turn's token usage.
async fn answer(script: Script, state: Arc<State>, prompt: PromptRequest, signal: Arc<Notify>, cx: ConnectionTo<Client>) -> Result<PromptResponse, Error> {
    let session = prompt.session_id.to_string();
    let forked = state.forks.lock().unwrap_or_else(|e| e.into_inner()).contains(&session);
    let delay = if forked && !script.slow_fork { 0 } else { script.delay };
    let delay = if reply(&prompt).starts_with("stub: SLOW") { delay + script.slow } else { delay };
    if script.ack && !forked {
        let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new("stub: started")));
        cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::AgentMessageChunk(chunk)))?;
    }
    tokio::select! {
        () = tokio::time::sleep(Duration::from_secs(delay)) => {}
        () = signal.notified() => {
            info!(%session, "prompt cancelled");
            return Ok(PromptResponse::new(StopReason::Cancelled));
        }
    }
    state.cancels.lock().unwrap_or_else(|e| e.into_inner()).remove(&session);
    if script.touch {
        touch(&state, &prompt, &cx).await?;
    }
    let mut text = reply(&prompt);
    if let Some(ely) = &script.ask {
        text.push_str(&consult(&script, &state, &prompt, ely).await);
    }
    if let Some(ely) = &script.tasks {
        text.push_str(&checklist(&script, &state, &prompt, ely).await);
    }
    if let Some(dir) = &script.load {
        let earlier = state.loaded.lock().unwrap_or_else(|e| e.into_inner()).get(&session).cloned();
        if let Some(earlier) = earlier {
            text = format!("{text} (earlier: {earlier})");
        }
        let mut kept = std::fs::read_to_string(dir.join(&session)).unwrap_or_default();
        kept.push_str(&reply(&prompt));
        kept.push('\n');
        std::fs::write(dir.join(&session), kept).map_err(|e| Error::internal_error().data(e.to_string()))?;
    }
    let tokens = text.len() as u64;
    let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new(text)));
    cx.send_notification(SessionNotification::new(prompt.session_id.clone(), SessionUpdate::AgentMessageChunk(chunk)))?;
    info!(%session, forked, "prompt answered");
    Ok(PromptResponse::new(StopReason::EndTurn).usage(Usage::new(tokens, 0, tokens)))
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_ansi(false).init();
    let script = Script::parse();
    info!(?script, "stub agent started");
    let state = Arc::new(State::default());
    let (new_state, load_state, fork_state, prompt_state, cancel_state) = (state.clone(), state.clone(), state.clone(), state.clone(), state);
    let (fork, login, load, can_load, hang_init, hang_once) =
        (script.fork, script.login, script.load.clone(), script.load.is_some(), script.hang_init, script.hang_once.clone());
    Agent
        .v1()
        .name("ely-stub")
        .on_receive_request(
            async move |init: InitializeRequest, responder, cx: ConnectionTo<Client>| {
                let should_hang = hang_init
                    || hang_once.as_ref().is_some_and(|p| std::fs::OpenOptions::new().write(true).create_new(true).open(p).is_ok());
                if should_hang {
                    return cx.spawn(async move {
                        tokio::time::sleep(Duration::from_secs(300)).await;
                        drop(responder);
                        Ok(())
                    });
                }
                let mut sessions = SessionCapabilities::new();
                if fork {
                    sessions = sessions.fork(SessionForkCapabilities::new());
                }
                let capabilities = AgentCapabilities::new().session_capabilities(sessions).load_session(can_load);
                responder.respond(InitializeResponse::new(init.protocol_version).agent_capabilities(capabilities))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: NewSessionRequest, responder, _cx| {
                if login {
                    warn!("session refused: not logged in");
                    return responder.respond_with_error(Error::auth_required());
                }
                let id = new_state.session();
                new_state.bind(&id, request.cwd);
                info!(session = %id, "session created");
                responder.respond(NewSessionResponse::new(id))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: LoadSessionRequest, responder, _cx| {
                let Some(dir) = &load else {
                    warn!(session = %request.session_id, "load requested but not declared");
                    return responder.respond_with_error(Error::method_not_found());
                };
                let id = request.session_id.to_string();
                let earlier = std::fs::read_to_string(dir.join(&id)).unwrap_or_default();
                load_state.loaded.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), earlier.trim_end().replace('\n', " | "));
                load_state.bind(&id, request.cwd);
                info!(session = %request.session_id, "session loaded");
                responder.respond(LoadSessionResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ForkSessionRequest, responder, _cx| {
                if !fork {
                    warn!(session = %request.session_id, "fork requested but not declared");
                    return responder.respond_with_error(Error::method_not_found());
                }
                let id = fork_state.session();
                fork_state.forks.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone());
                info!(main = %request.session_id, fork = %id, "session forked");
                responder.respond(ForkSessionResponse::new(id))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |prompt: PromptRequest, responder, cx: ConnectionTo<Client>| {
                let n = prompt_state.prompts.fetch_add(1, Ordering::Relaxed) + 1;
                if script.crash_on == Some(n) {
                    warn!(prompt = n, code = CRASH, "scripted crash");
                    std::process::exit(CRASH);
                }
                let signal = prompt_state.cancel_signal(&prompt.session_id.to_string());
                let (script, state, connection) = (script.clone(), prompt_state.clone(), cx.clone());
                cx.spawn(async move {
                    responder.respond_with_result(answer(script, state, prompt, signal, connection).await)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |n: CancelNotification, _cx| {
                cancel_state.cancel(&n.session_id.to_string());
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_to(Stdio::new())
        .await
}

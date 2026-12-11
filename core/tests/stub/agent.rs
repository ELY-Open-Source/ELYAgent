//! Scriptable ACP test agent. It never edits files or runs commands, so it never registers a checklist.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::v1::schema::{
    AgentCapabilities, CancelNotification, ContentBlock, ContentChunk, ForkSessionRequest, ForkSessionResponse, InitializeRequest,
    InitializeResponse, NewSessionRequest, NewSessionResponse, PromptRequest, PromptResponse, SessionCapabilities,
    SessionForkCapabilities, SessionNotification, SessionUpdate, StopReason, TextContent, Usage,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Agent, Client, Error, Stdio};
use clap::Parser;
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
}

#[derive(Default)]
struct State {
    sessions: AtomicU64,
    prompts: AtomicU32,
    cancels: Mutex<HashMap<String, Arc<Notify>>>,
    forks: Mutex<HashSet<String>>,
}

impl State {
    fn session(&self) -> String {
        format!("stub-{}", self.sessions.fetch_add(1, Ordering::Relaxed) + 1)
    }

    /// The cancel signal for a session; `notify_one` keeps a permit, so a cancel before the wait still counts.
    fn cancel_signal(&self, session: &str) -> Arc<Notify> {
        let mut cancels = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
        let signal = Arc::new(Notify::new());
        cancels.insert(session.to_owned(), signal.clone());
        signal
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

/// Replies with the prompt text and reports the reply's length in bytes as the turn's token usage.
async fn answer(script: Script, state: Arc<State>, prompt: PromptRequest, signal: Arc<Notify>, cx: ConnectionTo<Client>) -> Result<PromptResponse, Error> {
    let session = prompt.session_id.to_string();
    let forked = state.forks.lock().unwrap_or_else(|e| e.into_inner()).contains(&session);
    let delay = if forked && !script.slow_fork { 0 } else { script.delay };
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
    let text = reply(&prompt);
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
    let (new_state, fork_state, prompt_state, cancel_state) = (state.clone(), state.clone(), state.clone(), state);
    let (fork, login) = (script.fork, script.login);
    Agent
        .v1()
        .name("ely-stub")
        .on_receive_request(
            async move |init: InitializeRequest, responder, _cx| {
                let mut sessions = SessionCapabilities::new();
                if fork {
                    sessions = sessions.fork(SessionForkCapabilities::new());
                }
                let capabilities = AgentCapabilities::new().session_capabilities(sessions);
                responder.respond(InitializeResponse::new(init.protocol_version).agent_capabilities(capabilities))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |_request: NewSessionRequest, responder, _cx| {
                if login {
                    warn!("session refused: not logged in");
                    return responder.respond_with_error(Error::auth_required());
                }
                let id = new_state.session();
                info!(session = %id, "session created");
                responder.respond(NewSessionResponse::new(id))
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

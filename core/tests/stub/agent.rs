//! Scriptable ACP test agent. Without `--touch` or `--tasks` it never edits files or runs commands, so it never registers a checklist.

use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::v1::schema::{
    AgentCapabilities, CancelNotification, ContentBlock, ContentChunk, ForkSessionRequest, ForkSessionResponse, InitializeRequest,
    InitializeResponse, LoadSessionRequest, LoadSessionResponse, NewSessionRequest, NewSessionResponse, PermissionOption,
    PermissionOptionKind, PromptRequest, PromptResponse, RequestPermissionOutcome, RequestPermissionRequest, SessionCapabilities,
    SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOption, SessionForkCapabilities, SessionMode,
    SessionModeState, SessionNotification, SessionUpdate, SetSessionConfigOptionRequest, SetSessionConfigOptionResponse,
    SetSessionModeRequest, SetSessionModeResponse, StopReason, TextContent, ToolCall, ToolCallStatus, ToolCallUpdate,
    ToolCallUpdateFields, ToolKind, Usage,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Agent, Client, Error, Stdio};
use clap::Parser;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;
use tracing::{error, info, warn};

/// Exit code of a scripted crash.
const CRASH: i32 = 3;

#[derive(Parser, Debug, Clone)]
#[command(version = "1.0.0")]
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
    /// Comma-separated model ids to advertise via ACP `model` and `thought_level` config options plus session modes.
    #[arg(long, value_delimiter = ',')]
    config_models: Vec<String>,
    /// With `--tasks`, read PRD.md tasks, consult built-in Swarm roles (when `--ask` is set), write a task file, and create one git commit per ticked item.
    #[arg(long)]
    commit: bool,
    /// Accepted for built-in Worker compatibility (e.g. `agy --sandbox`).
    #[arg(long)]
    sandbox: bool,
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
    /// Per-session `(model, level)` selection when `--config-models` is used.
    configs: Mutex<HashMap<String, (String, String)>>,
    /// Sessions that received the Goal brief and own TASKS.md ticking.
    task_sessions: Mutex<HashSet<String>>,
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

/// Runs one `ely ask <role>` invocation (following `PENDING` with `ely wait`), returning `Ok(summary)` or `Err(summary)`.
async fn ask_one(script: &Script, cwd: Option<&PathBuf>, ely: &Path, role: &str, message: &str) -> Result<String, String> {
    let mut steps = Vec::new();
    let mut args = vec!["ask".to_owned(), role.to_owned()];
    loop {
        let mut command = tokio::process::Command::new(ely);
        command.args(&args).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        if let Some(home) = &script.home {
            command.env("HOME", home).env("USERPROFILE", home);
        }
        if let Some(cwd) = cwd {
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
            let err = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            steps.push(format!("failed: {err}"));
            return Err(format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
        }
        match stdout.strip_prefix("PENDING ") {
            Some(ticket) => {
                steps.push("PENDING".to_owned());
                args = vec!["wait".to_owned(), ticket.to_owned()];
            }
            None => {
                if stdout.is_empty() {
                    steps.push("failed: empty reply".to_owned());
                    return Err(format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
                }
                steps.push(stdout);
                return Ok(format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
            }
        }
    }
}

/// Runs `ely ask` for each `` `ask <role>: <message>` `` in the prompt and `ely wait` after each `PENDING`.
async fn consult(script: &Script, state: &State, prompt: &PromptRequest, ely: &Path) -> String {
    let text = reply(prompt);
    let cwd = state.cwds.lock().unwrap_or_else(|e| e.into_inner()).get(&prompt.session_id.to_string()).cloned();
    let mut out = String::new();
    for part in text.split("`ask ").skip(1) {
        let Some((role, message)) = part.split_once('`').and_then(|(call, _)| call.split_once(": ")) else { continue };
        match ask_one(script, cwd.as_ref(), ely, role, message).await {
            Ok(s) | Err(s) => out.push_str(&s),
        }
    }
    out
}

/// Reads a file that may not exist yet, returning an empty string only on `NotFound` and failing on any other I/O error.
fn read_optional_file(path: &Path) -> Result<String, Error> {
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(String::new()),
        Err(e) => {
            error!(path = %path.display(), error = %e, "failed to read state file");
            Err(Error::internal_error().data(format!("read {}: {e}", path.display())))
        }
    }
}

/// Lists Git local repository env vars so temporary-repo commits never leak into an outer repository.
async fn git_local_env_vars(cwd: &Path) -> Result<Vec<String>, Error> {
    let out = tokio::process::Command::new("git")
        .args(["rev-parse", "--local-env-vars"])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| {
            error!(dir = %cwd.display(), error = %e, "git rev-parse --local-env-vars spawn failed");
            Error::internal_error().data(format!("git rev-parse --local-env-vars failed: {e}"))
        })?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        error!(dir = %cwd.display(), status = %out.status, %stderr, "git rev-parse --local-env-vars failed");
        return Err(Error::internal_error().data(format!("git rev-parse --local-env-vars exited {}: {stderr}", out.status)));
    }
    let text = String::from_utf8(out.stdout).map_err(|e| {
        error!(dir = %cwd.display(), error = %e, "git rev-parse --local-env-vars output not UTF-8");
        Error::internal_error().data(format!("git rev-parse --local-env-vars non-UTF-8: {e}"))
    })?;
    Ok(text.lines().map(str::to_owned).collect())
}

/// Runs git in `cwd` isolated from any outer Git environment and returns an ACP error on any failure.
async fn git_commit(cwd: &Path, message: &str) -> Result<(), Error> {
    let local_vars = git_local_env_vars(cwd).await?;
    info!(dir = %cwd.display(), message, "git add starting");
    let mut add_cmd = tokio::process::Command::new("git");
    for name in &local_vars {
        add_cmd.env_remove(name);
    }
    let add = add_cmd
        .args(["-c", "core.autocrlf=false", "-c", "core.hooksPath=no-hooks", "add", "-A"])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| {
            error!(dir = %cwd.display(), error = %e, "git add spawn failed");
            Error::internal_error().data(format!("git add failed: {e}"))
        })?;
    info!(status = %add.status, stderr = %String::from_utf8_lossy(&add.stderr), "git add finished");
    if !add.status.success() {
        let stderr = String::from_utf8_lossy(&add.stderr).trim().to_owned();
        error!(dir = %cwd.display(), status = %add.status, %stderr, "git add exited non-zero");
        return Err(Error::internal_error().data(format!("git add exited {}: {stderr}", add.status)));
    }
    let mut commit_cmd = tokio::process::Command::new("git");
    for name in &local_vars {
        commit_cmd.env_remove(name);
    }
    let commit = commit_cmd
        .args([
            "-c",
            "user.name=Ely Test",
            "-c",
            "user.email=ely@test.local",
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.hooksPath=no-hooks",
            "commit",
            "-m",
            message,
        ])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| {
            error!(dir = %cwd.display(), error = %e, "git commit spawn failed");
            Error::internal_error().data(format!("git commit failed: {e}"))
        })?;
    info!(status = %commit.status, stderr = %String::from_utf8_lossy(&commit.stderr), "git commit finished");
    if !commit.status.success() {
        let stderr = String::from_utf8_lossy(&commit.stderr).trim().to_owned();
        error!(dir = %cwd.display(), status = %commit.status, %stderr, "git commit exited non-zero");
        return Err(Error::internal_error().data(format!("git commit exited {}: {stderr}", commit.status)));
    }
    Ok(())
}

/// Extracts numbered task titles (`1. Title`, `2. Title`, ...) from a PRD markdown file.
fn parse_prd_tasks(prd: &str) -> Vec<String> {
    prd.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            let (num, rest) = trimmed.split_once(". ")?;
            if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
                let title = rest.trim();
                if !title.is_empty() {
                    return Some(title.to_owned());
                }
            }
            None
        })
        .collect()
}

/// Writes and registers TASKS.md on the Goal brief, else ticks its first open item; returns an ACP error on I/O, Worker, or Git failures.
async fn checklist(script: &Script, state: &State, prompt: &PromptRequest, ely: &Path) -> Result<String, Error> {
    let sid = prompt.session_id.to_string();
    let cwd = state
        .cwds
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&sid)
        .cloned()
        .ok_or_else(|| {
            error!(session = %sid, "missing cwd for checklist session");
            Error::internal_error().data(format!("missing cwd for session {sid}"))
        })?;
    let file = cwd.join("TASKS.md");
    let text = reply(prompt);
    if !text.contains("ely tasks") {
        if !state.task_sessions.lock().unwrap_or_else(|e| e.into_inner()).contains(&sid) {
            return Ok(String::new());
        }
        let body = std::fs::read_to_string(&file).map_err(|e| {
            error!(path = %file.display(), error = %e, "failed to read registered TASKS.md");
            Error::internal_error().data(format!("read {}: {e}", file.display()))
        })?;
        let Some(open_line) = body.lines().find(|l| l.starts_with("- [ ] ")) else {
            return Ok(String::new());
        };
        let title = open_line.trim_start_matches("- [ ] ").trim().to_owned();
        let next = body.replacen("- [ ]", "- [x]", 1);
        let step = next.matches("- [x]").count();
        let mut out = String::new();
        if script.commit {
            if let Some(ask_bin) = &script.ask {
                if step == 1 {
                    match ask_one(script, Some(&cwd), ask_bin, "writer", &format!("Copy for {title}")).await {
                        Ok(s) => out.push_str(&s),
                        Err(e) => {
                            error!(step, error = %e, "writer consult failed");
                            return Err(Error::internal_error().data(format!("writer consult failed: {e}")));
                        }
                    }
                }
                match ask_one(script, Some(&cwd), ask_bin, "reviewer", &format!("Review {title}")).await {
                    Ok(s) => out.push_str(&s),
                    Err(e) => {
                        error!(step, error = %e, "reviewer consult failed");
                        return Err(Error::internal_error().data(format!("reviewer consult failed: {e}")));
                    }
                }
            }
            let task_file = cwd.join(format!("task-{step}.txt"));
            std::fs::write(&task_file, format!("{title}\n")).map_err(|e| {
                error!(path = %task_file.display(), error = %e, "failed to write task file");
                Error::internal_error().data(format!("write {}: {e}", task_file.display()))
            })?;
        }
        std::fs::write(&file, &next).map_err(|e| {
            error!(path = %file.display(), error = %e, "failed to update TASKS.md");
            Error::internal_error().data(format!("write {}: {e}", file.display()))
        })?;
        if script.commit {
            let msg = format!("task {step}: {title}");
            git_commit(&cwd, &msg).await?;
            out.push_str(&format!(" [commit -> {msg}]"));
        }
        out.push_str(" [tasks -> ticked]");
        return Ok(out);
    }
    let items: Vec<String> = if script.commit {
        if !text.contains("ely ask") {
            error!(session = %sid, "workflow prompt missing ely ask guidance");
            return Err(Error::internal_error().data("workflow prompt missing ely ask guidance"));
        }
        let prd_path = cwd.join("PRD.md");
        let prd = std::fs::read_to_string(&prd_path).map_err(|e| {
            error!(path = %prd_path.display(), error = %e, "failed to read PRD.md");
            Error::internal_error().data(format!("read {}: {e}", prd_path.display()))
        })?;
        let parsed = parse_prd_tasks(&prd);
        if parsed.is_empty() {
            error!(path = %prd_path.display(), "PRD.md has no numbered tasks");
            return Err(Error::internal_error().data(format!("no numbered tasks in {}", prd_path.display())));
        }
        parsed
    } else {
        (1..=5).map(|i| format!("step {i}")).collect()
    };
    let mut out = String::new();
    if script.commit
        && let Some(ask_bin) = &script.ask
    {
        match ask_one(script, Some(&cwd), ask_bin, "advisor", &format!("Review plan for {} tasks", items.len())).await {
            Ok(s) => out.push_str(&s),
            Err(e) => {
                error!(error = %e, "advisor consult failed");
                return Err(Error::internal_error().data(format!("advisor consult failed: {e}")));
            }
        }
    }
    state.task_sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(sid);
    let body: String = items.iter().map(|t| format!("- [ ] {t}\n")).collect();
    std::fs::write(&file, format!("# Tasks\n\n{body}")).map_err(|e| {
        error!(path = %file.display(), error = %e, "failed to write TASKS.md");
        Error::internal_error().data(format!("write {}: {e}", file.display()))
    })?;
    let mut command = tokio::process::Command::new(ely);
    command.args(["tasks", "TASKS.md"]).current_dir(&cwd).stdin(std::process::Stdio::null());
    if let Some(home) = &script.home {
        command.env("HOME", home).env("USERPROFILE", home);
    }
    let output = command.output().await.map_err(|e| {
        error!(dir = %cwd.display(), error = %e, "ely tasks spawn failed");
        Error::internal_error().data(format!("run ely tasks: {e}"))
    })?;
    info!(status = %output.status, "ely tasks ran");
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        error!(status = %output.status, %stderr, "ely tasks exited non-zero");
        return Err(Error::internal_error().data(format!("ely tasks exited {}: {stderr}", output.status)));
    }
    Ok(format!(" [tasks -> {}]{out}", String::from_utf8_lossy(&output.stdout).trim()))
}

fn stub_modes() -> SessionModeState {
    SessionModeState::new(
        "default",
        vec![
            SessionMode::new("default", "Default"),
            SessionMode::new("read-only", "Read-Only"),
            SessionMode::new("plan", "Plan"),
            SessionMode::new("agent", "Agent"),
        ],
    )
}

fn stub_config(models: &[String], current_model: &str, current_level: &str) -> Vec<SessionConfigOption> {
    let model_opts: Vec<SessionConfigSelectOption> = models.iter().map(|m| SessionConfigSelectOption::new(m.clone(), m.clone())).collect();
    let level_opts: Vec<SessionConfigSelectOption> =
        ["low", "medium", "high"].into_iter().map(|l| SessionConfigSelectOption::new(l, l)).collect();
    vec![
        SessionConfigOption::select("model", "Model", current_model.to_owned(), model_opts).category(SessionConfigOptionCategory::Model),
        SessionConfigOption::select("thought_level", "Thought Level", current_level.to_owned(), level_opts)
            .category(SessionConfigOptionCategory::ThoughtLevel),
    ]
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
    let (new_state, load_state, fork_state, cfg_state, prompt_state, cancel_state) =
        (state.clone(), state.clone(), state.clone(), state.clone(), state.clone(), state);
    let (fork, login, load, can_load, hang_init, hang_once) =
        (script.fork, script.login, script.load.clone(), script.load.is_some(), script.hang_init, script.hang_once.clone());
    let (new_models, load_models, cfg_models) = (script.config_models.clone(), script.config_models.clone(), script.config_models.clone());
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
                let mut resp = NewSessionResponse::new(id.clone());
                if !new_models.is_empty() {
                    let first = new_models[0].clone();
                    new_state.configs.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), (first.clone(), "medium".into()));
                    resp = resp.modes(stub_modes()).config_options(stub_config(&new_models, &first, "medium"));
                }
                info!(session = %id, "session created");
                responder.respond(resp)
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
                let earlier = match read_optional_file(&dir.join(&id)) {
                    Ok(s) => s,
                    Err(e) => return responder.respond_with_error(e),
                };
                if earlier.contains("ely tasks") {
                    load_state.task_sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone());
                }
                load_state.loaded.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), earlier.trim_end().replace('\n', " | "));
                load_state.bind(&id, request.cwd);
                let mut resp = LoadSessionResponse::new();
                if !load_models.is_empty() {
                    let first = load_models[0].clone();
                    load_state.configs.lock().unwrap_or_else(|e| e.into_inner()).entry(id.clone()).or_insert_with(|| (first.clone(), "medium".into()));
                    resp = resp.modes(stub_modes()).config_options(stub_config(&load_models, &first, "medium"));
                }
                info!(session = %request.session_id, "session loaded");
                responder.respond(resp)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionModeRequest, responder, _cx| {
                info!(session = %request.session_id, mode = %request.mode_id, "session mode set");
                responder.respond(SetSessionModeResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionConfigOptionRequest, responder, _cx| {
                let sid = request.session_id.to_string();
                let Some(val) = request.value.as_value_id().map(|v| v.to_string()) else {
                    warn!(session = %sid, config = %request.config_id, "non-value-id config option value");
                    return responder.respond_with_error(Error::invalid_params().data("config option value must be a value id"));
                };
                let mut map = cfg_state.configs.lock().unwrap_or_else(|e| e.into_inner());
                let entry = map.entry(sid).or_insert_with(|| (cfg_models.first().cloned().unwrap_or_default(), "medium".into()));
                match request.config_id.to_string().as_str() {
                    "model" => entry.0 = val,
                    "thought_level" => {
                        if !matches!(val.as_str(), "low" | "medium" | "high") {
                            warn!(level = %val, "unsupported thought_level");
                            return responder.respond_with_error(Error::invalid_params().data(format!("unsupported thought_level: {val}")));
                        }
                        entry.1 = val;
                    }
                    other => {
                        warn!(config = %other, "unknown config option");
                        return responder.respond_with_error(Error::invalid_params().data(format!("unknown config option: {other}")));
                    }
                }
                let opts = stub_config(&cfg_models, &entry.0, &entry.1);
                responder.respond(SetSessionConfigOptionResponse::new(opts))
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

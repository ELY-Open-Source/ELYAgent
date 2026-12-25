//! Scriptable ACP test agent. Without `--touch` or `--tasks` it never edits files or runs commands, so it never registers a checklist.

use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::v1::schema::{
    AgentCapabilities, AuthenticateRequest, AuthenticateResponse, AuthMethod, AuthMethodAgent, AuthMethodTerminal, AvailableCommand,
    AvailableCommandsUpdate, CancelNotification, ForkSessionRequest, ForkSessionResponse, InitializeRequest, InitializeResponse,
    LoadSessionRequest, LoadSessionResponse, McpCapabilities, NewSessionRequest, NewSessionResponse, PermissionOption, PermissionOptionKind,
    PromptCapabilities, PromptRequest, RequestPermissionRequest, SessionCapabilities, SessionForkCapabilities, SessionNotification,
    SessionUpdate, SetSessionConfigOptionRequest, SetSessionConfigOptionResponse, SetSessionModeRequest, SetSessionModeResponse,
    ToolCallUpdate, ToolCallUpdateFields, ToolKind,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Agent, Client, Error, Stdio, UntypedMessage};
use clap::Parser;
use tokio::sync::Notify;
use tracing::{error, info, warn};

mod config;
mod goal;
mod mcp;
mod prompt;
mod swarm;

use config::{first_model_id, levels_only_spec, load_cfg, mode_option, model_levels, save_cfg, stub_config, stub_modes};
use prompt::answer;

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
    /// Exit with code 3 100 ms after answering the Nth prompt, as an agent that dies between turns.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    exit_after: Option<u32>,
    /// Return StopReason::Cancelled on the Nth prompt without receiving a local session/cancel.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    cancel_on: Option<u32>,
    /// Return StopReason::Cancelled on every prompt starting at N without local session/cancel.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    cancel_from: Option<u32>,
    /// Return StopReason::MaxTurnRequests on the Nth prompt after streaming text.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    max_turn_on: Option<u32>,
    /// Declare and serve `session/fork`.
    #[arg(long)]
    fork: bool,
    /// Refuse `session/new` with Authentication required, as an agent that is not logged in does.
    #[arg(long)]
    login: bool,
    /// Refuse `session/new` with Authentication required until this file exists; `authenticate` with `ely-login` creates it.
    #[arg(long)]
    login_file: Option<PathBuf>,
    /// Send `stub: started` as soon as a prompt in a session from `session/new` arrives.
    #[arg(long)]
    ack: bool,
    /// Leave `--delay` running when `session/cancel` arrives, as an agent slow to stop.
    #[arg(long)]
    ignore_cancel: bool,
    /// Make forks wait `--delay` too.
    #[arg(long)]
    slow_fork: bool,
    /// Declare and serve `session/load`, keeping each session's prompts in this directory; a loaded session's replies end with its earlier prompts.
    #[arg(long)]
    load: Option<PathBuf>,
    /// On a prompt naming `` `touch <file>` ``, ask permission to run it and create the file in the session directory if allowed.
    #[arg(long)]
    touch: bool,
    /// With `--touch`, exit with code 3 this many milliseconds after asking permission, without waiting for the answer.
    #[arg(long)]
    exit_on_ask: Option<u64>,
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
    /// Comma-separated model specs (`id` or `id:default|opt2|...`) advertised via ACP `model` and `thought_level` config options.
    #[arg(long, value_delimiter = ',')]
    config_models: Vec<String>,
    /// Model specs that replace `--config-models` in every `session/set_config_option` reply, as an agent whose catalog changes mid-session.
    #[arg(long, value_delimiter = ',')]
    models_after_set: Vec<String>,
    /// Declare image and resource prompts, an `ely-login` authenticate method and an `ely-terminal` terminal login; send a `review` command after `session/new`, a thought, a two-step plan, 120/1000 context usage and an image link before each reply, and 240/1000 usage 200 ms after it.
    #[arg(long)]
    rich: bool,
    /// Before each reply, report context usage 1 to N of 1000 times the prompt's number, each twice.
    #[arg(long, default_value_t = 0)]
    usage: u64,
    /// Wait this many milliseconds after each `--usage` report.
    #[arg(long, default_value_t = 0)]
    usage_gap: u64,
    /// Before each reply, offer the same N slash commands.
    #[arg(long, default_value_t = 0)]
    commands: usize,
    /// Append `[cfg: <model>/<level>]` to each reply when `--config-models` is set.
    #[arg(long)]
    report_config: bool,
    /// Append `[mode: <id>]`, the session mode last set (`default` before any), to each reply.
    #[arg(long)]
    report_mode: bool,
    /// Ask permission for an execute tool call before answering each `session/set_config_option`.
    #[arg(long)]
    ask_on_config: bool,
    /// Fail each prompt with Authentication required, as an agent whose login ended after it opened the session.
    #[arg(long)]
    login_prompt: bool,
    /// While this file exists, fail each prompt with an internal error whose data is the file's text, as an agent at its usage limit does.
    #[arg(long)]
    limit_file: Option<PathBuf>,
    /// Directory for deterministic `set_config` gating: if `hold-<val>` exists, writes `entered-<val>` and waits for `release-<val>`.
    #[arg(long)]
    config_gate: Option<PathBuf>,
    /// On the Nth prompt, pushes a `ConfigOptionUpdate` resetting config to `(first_model, low)` to test live config-drift handling.
    #[arg(long)]
    drift_on: Option<u32>,
    /// After prompt 1 returns (while Core is idle/Waiting), drifts config to `(first_model, low)`, sends `ConfigOptionUpdate`, and writes this marker file.
    #[arg(long)]
    idle_drift_marker: Option<PathBuf>,
    /// Keep current `thought_level` across `session/set_config_option("model", ...)` and restore saved `(model, level)` on `session/load`.
    #[arg(long)]
    sticky_level: bool,
    /// Pipe-separated `thought_level` options (`default|opt2|...`) advertised WITHOUT a `model` config option.
    #[arg(long)]
    levels_only: Option<String>,
    /// File holding the `--levels-only` list, for levels too long for a command line.
    #[arg(long)]
    levels_file: Option<PathBuf>,
    /// With `--tasks`, read PRD.md tasks, consult built-in Swarm roles (when `--ask` is set), write a task file, and create one git commit per ticked item.
    #[arg(long)]
    commit: bool,
    /// Accepted for built-in Worker compatibility (e.g. `agy --sandbox`).
    #[arg(long)]
    sandbox: bool,
    /// Append `start <reply>` to this file when a prompt arrives and `end <reply>` just before it is answered, or `crash <n>` or `limit <n>` when the Nth fails by script.
    #[arg(long)]
    log: Option<PathBuf>,
    /// Seconds to stay alive after stdin closes.
    #[arg(long, default_value_t = 0)]
    linger: u64,
    /// The process id session ids carry, as a later process that got this one's id back would.
    #[arg(long)]
    pid: Option<u32>,
    /// Directory: `authenticate` writes `asked` there and answers once `release` exists.
    #[arg(long)]
    auth_gate: Option<PathBuf>,
    /// Directory: `session/new` writes `new` there and answers once `release` exists.
    #[arg(long)]
    new_gate: Option<PathBuf>,
    /// Directory: `session/load` writes its process id to `load` there and answers once `release` exists.
    #[arg(long)]
    load_gate: Option<PathBuf>,
    /// Directory: `session/fork` writes `fork` there and answers once `release` exists.
    #[arg(long)]
    fork_gate: Option<PathBuf>,
    /// Append `{"method", "servers"}` to this file for each `session/new`, `session/load` and `session/fork`, with the `mcpServers` it carried.
    #[arg(long)]
    mcp_log: Option<PathBuf>,
    /// Comma-separated session modes offered on `session/new` and `session/load`, the first current; overrides the modes `--config-models` offers.
    #[arg(long, value_delimiter = ',')]
    modes: Vec<String>,
    /// With `--load` and `--modes`, a loaded session reports the mode last set on it, as a session mode or through `--mode-option`, as claude and codex do.
    #[arg(long)]
    keep_mode: bool,
    /// With `--config-models`, also offer a Mode-category `mode` option holding the session's mode in new and load replies; answering a set of another option moves it to this value, `-` drops it, `~<mode>` keeps it at `<mode>` outside the Mode category.
    #[arg(long)]
    mode_option: Option<String>,
    /// With `--mode-option`, setting `mode` resets the model and level to the first model's defaults and setting another option leaves the mode.
    #[arg(long)]
    mode_resets_model: bool,
    /// Setting `thought_level` also moves the model back to the first one.
    #[arg(long)]
    level_resets_model: bool,
    /// A fork starts on the first model and its default level instead of its session's.
    #[arg(long)]
    fork_defaults: bool,
    /// With `--mode-option`, a fork offers the `mode` option too, on `default`.
    #[arg(long)]
    fork_mode: bool,
    /// A fork's opening options leave the model out; replies to `session/set_config_option` show it.
    #[arg(long)]
    fork_hides_model: bool,
    /// Replies to `session/set_config_option` of a fork leave the model out too.
    #[arg(long, requires = "fork_hides_model")]
    fork_never_shows_model: bool,
    /// A fork starts on this model and its default level instead of its session's.
    #[arg(long)]
    fork_on: Option<String>,
    /// Setting `thought_level` in a fork moves it to the other of two models.
    #[arg(long)]
    fork_level_moves: bool,
    /// After answering the Nth prompt, send a `ConfigOptionUpdate` with no options.
    #[arg(long)]
    empty_on: Option<u32>,
    /// Declare `mcpCapabilities.http` and `.sse` in `initialize`.
    #[arg(long)]
    mcp_caps: bool,
    /// Declare `_session/steering` and answer it with this outcome; `injected` also ends the prompt's `--delay` or `--slow` wait 500 ms later, and its reply lists what joined.
    #[arg(long)]
    steer: Option<String>,
    /// Directory: declares `_session/steering`; the Nth prompt ends once `end-N` exists there (early when it holds `max`, failed when `fail`), the Nth steer writes `steer-N` and is answered with the outcome `answer-N` then holds, and `heard` gets one JSON line per prompt and per message taken.
    #[arg(long, conflicts_with = "steer")]
    gate: Option<PathBuf>,
    /// Run as a stdio MCP server instead of an ACP agent (see `mcp.rs`).
    #[arg(long)]
    mcp_serve: bool,
}

#[derive(Default)]
struct State {
    /// The process id in session ids.
    pid: u32,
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
    /// Session mode last set per session.
    modes: Mutex<HashMap<String, String>>,
    /// The client shows forms, as its `initialize` says.
    forms: AtomicBool,
    /// What `_session/steering` put into the running prompt, and the signal that it did.
    joined: Mutex<Vec<String>>,
    joining: Notify,
}

impl State {
    /// Unique across stub processes, as real agents' session ids are: a later process can get this one's pid back, never its start time.
    fn session(&self) -> String {
        static STARTED: std::sync::LazyLock<u128> = std::sync::LazyLock::new(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).expect("clock after 1970").as_nanos());
        format!("stub-{}-{}-{}", self.pid, *STARTED, self.sessions.fetch_add(1, Ordering::Relaxed) + 1)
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

/// Appends `line` to the `--log` file when set.
fn log(script: &Script, line: &str) -> Result<(), Error> {
    let Some(path) = &script.log else { return Ok(()) };
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| Error::internal_error().data(format!("open {}: {e}", path.display())))?;
    std::io::Write::write_all(&mut file, format!("{line}\n").as_bytes()).map_err(|e| Error::internal_error().data(format!("write {}: {e}", path.display())))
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

/// Appends `{<how>: <text>}` to `heard` in the gate directory.
fn heard(gate: &Path, how: &str, text: &str) -> Result<(), Error> {
    let bad = |e: std::io::Error| Error::internal_error().data(e.to_string());
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(gate.join("heard")).map_err(bad)?;
    std::io::Write::write_all(&mut file, format!("{}\n", serde_json::json!({ how: text })).as_bytes()).map_err(bad)
}

/// What the file `name` in the gate directory holds, once it is there and not empty.
async fn held(gate: &Path, name: &str) -> String {
    loop {
        match std::fs::read_to_string(gate.join(name)) {
            Ok(body) if !body.is_empty() => return body,
            _ => tokio::time::sleep(Duration::from_millis(5)).await,
        }
    }
}

/// Run as a copy named `git`: appends the arguments as one JSON line to `$ELY_STUB_GIT_LOG`.
fn record_git() -> Result<(), Error> {
    use std::io::Write;
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let log = std::env::var_os("ELY_STUB_GIT_LOG").ok_or_else(|| Error::internal_error().data("ELY_STUB_GIT_LOG is not set"))?;
    let line = serde_json::to_string(&args).map_err(|e| Error::internal_error().data(e.to_string()))?;
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&log).map_err(|e| Error::internal_error().data(format!("open {}: {e}", PathBuf::from(&log).display())))?;
    writeln!(file, "{line}").map_err(|e| Error::internal_error().data(e.to_string()))
}

/// `--version` with `$ELY_STUB_VERSION_LOG` set: logs `start <mtime>`, waits until `$ELY_STUB_GATE/<mtime>` exists, logs `end <mtime>` and prints `ely-stub <mtime>`.
fn gated_version(log: &std::ffi::OsStr) -> Result<(), Error> {
    use std::io::Write;
    let fail = |e: std::io::Error| Error::internal_error().data(e.to_string());
    let modified = std::env::current_exe().and_then(std::fs::metadata).and_then(|m| m.modified()).map_err(fail)?;
    let stamp = modified.duration_since(std::time::UNIX_EPOCH).map_err(|e| Error::internal_error().data(e.to_string()))?.as_nanos();
    let note = |what: &str| std::fs::OpenOptions::new().create(true).append(true).open(log).and_then(|mut f| f.write_all(format!("{what} {stamp}\n").as_bytes())).map_err(fail);
    note("start")?;
    if let Some(gate) = std::env::var_os("ELY_STUB_GATE") {
        while !Path::new(&gate).join(stamp.to_string()).exists() {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    note("end")?;
    println!("ely-stub {stamp}");
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    if std::env::current_exe().is_ok_and(|exe| exe.file_stem().is_some_and(|s| s == "git")) {
        return record_git();
    }
    if std::env::args_os().nth(1).is_some_and(|a| a == "--version")
        && let Some(log) = std::env::var_os("ELY_STUB_VERSION_LOG")
    {
        return gated_version(&log);
    }
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_ansi(false).init();
    let mut script = Script::parse();
    if script.mcp_serve {
        return mcp::serve().await;
    }
    info!(?script, "stub agent started");
    if let Some(file) = &script.levels_file {
        script.levels_only = Some(std::fs::read_to_string(file).unwrap_or_else(|e| panic!("read {}: {e}", file.display())));
    }
    let linger = Duration::from_secs(script.linger);
    let state = Arc::new(State { pid: script.pid.unwrap_or_else(std::process::id), ..State::default() });
    let (new_state, load_state, fork_state, cfg_state, prompt_state, cancel_state, mode_state, init_state, steer_state) =
        (state.clone(), state.clone(), state.clone(), state.clone(), state.clone(), state.clone(), state.clone(), state.clone(), state);
    let (fork, login, load, can_load, hang_init, hang_once) =
        (script.fork, script.login, script.load.clone(), script.load.is_some(), script.hang_init, script.hang_once.clone());
    let (new_models, load_models, fork_models) = (script.config_models.clone(), script.config_models.clone(), script.config_models.clone());
    let cfg_models = if script.models_after_set.is_empty() { script.config_models.clone() } else { script.models_after_set.clone() };
    let (new_levels_only, load_levels_only, cfg_levels_only, fork_levels_only) = (script.levels_only.clone(), script.levels_only.clone(), script.levels_only.clone(), script.levels_only.clone());
    let (cfg_load, new_load, sticky_level, mode_resets_model, level_resets_model) = (script.load.clone(), script.load.clone(), script.sticky_level, script.mode_resets_model, script.level_resets_model);
    let (fork_defaults, fork_mode, fork_hides_model, fork_on) = (script.fork_defaults, script.fork_mode, script.fork_hides_model, script.fork_on.clone());
    let (fork_never_shows_model, fork_level_moves) = (script.fork_never_shows_model, script.fork_level_moves);
    let (rich, mcp_caps) = (script.rich, script.mcp_caps);
    let (login_file, auth_file, auth_gate) = (script.login_file.clone(), script.login_file.clone(), script.auth_gate.clone());
    let (new_gate, load_gate, fork_gate) = (script.new_gate.clone(), script.load_gate.clone(), script.fork_gate.clone());
    let (new_log, load_log, fork_log) = (script.mcp_log.clone(), script.mcp_log.clone(), script.mcp_log.clone());
    let (new_modes, load_modes) = (script.modes.clone(), script.modes.clone());
    let kept_modes = script.load.clone().filter(|_| script.keep_mode);
    let (set_kept, cfg_kept) = (kept_modes.clone(), kept_modes.clone());
    let ask_on_config = script.ask_on_config;
    let (new_mode_option, load_mode_option, cfg_mode_option) = (script.mode_option.is_some(), script.mode_option.is_some(), script.mode_option.clone());
    let (steer, steers) = (script.steer.clone(), script.steer.is_some() || script.gate.is_some());
    let (steer_gate, offers) = (script.gate.clone(), Arc::new(AtomicU32::new(0)));
    let config_gate = script.config_gate.clone();
    let ended = Agent
        .v1()
        .name("ely-stub")
        .on_receive_request(
            async move |init: InitializeRequest, responder, cx: ConnectionTo<Client>| {
                init_state.forms.store(init.client_capabilities.elicitation.as_ref().is_some_and(|e| e.form.is_some()), Ordering::Relaxed);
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
                let mut capabilities = AgentCapabilities::new().session_capabilities(sessions).load_session(can_load);
                if mcp_caps {
                    capabilities = capabilities.mcp_capabilities(McpCapabilities::new().http(true).sse(true));
                }
                let steering = steers.then(|| serde_json::Map::from_iter([("steering".to_owned(), serde_json::json!({ "supported": true }))]));
                let mut response = InitializeResponse::new(init.protocol_version).meta(steering);
                if rich {
                    capabilities = capabilities.prompt_capabilities(PromptCapabilities::new().image(true).embedded_context(true));
                    let mut methods = vec![AuthMethod::Agent(AuthMethodAgent::new("ely-login", "Log in"))];
                    if init.client_capabilities.auth.terminal {
                        methods.push(AuthMethod::Terminal(AuthMethodTerminal::new("ely-terminal", "Terminal").args(vec!["login".to_owned()])));
                    }
                    response = response.auth_methods(methods);
                }
                responder.respond(response.agent_capabilities(capabilities))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: NewSessionRequest, responder, cx: ConnectionTo<Client>| {
                if login || login_file.as_ref().is_some_and(|f| !f.exists()) {
                    warn!("session refused: not logged in");
                    return responder.respond_with_error(Error::auth_required());
                }
                if let Some(gate) = &new_gate {
                    if let Err(e) = std::fs::write(gate.join("new"), b"1") {
                        return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                    }
                    while !gate.join("release").exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
                if let Err(e) = mcp::record(new_log.as_deref(), "new", &request.mcp_servers) {
                    return responder.respond_with_error(e);
                }
                let id = new_state.session();
                new_state.bind(&id, request.cwd);
                let mut resp = NewSessionResponse::new(id.clone());
                if !new_models.is_empty() || new_levels_only.is_some() {
                    let first = if new_levels_only.is_some() { String::new() } else { first_model_id(&new_models) };
                    let lvl = new_levels_only.as_deref().map(|s| levels_only_spec(s).0).unwrap_or_else(|| model_levels(&new_models, &first).0);
                    new_state.configs.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), (first.clone(), lvl.clone()));
                    if let Err(e) = save_cfg(new_load.as_ref(), &id, &first, &lvl) {
                        return responder.respond_with_error(e);
                    }
                    let mut options = stub_config(&new_models, new_levels_only.as_deref(), &first, &lvl);
                    options.extend(new_mode_option.then(|| mode_option(new_modes.first().map_or("default", String::as_str))));
                    resp = resp.modes(stub_modes()).config_options(options);
                }
                if let Some(modes) = mcp::modes(&new_modes) {
                    new_state.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), modes.current_mode_id.to_string());
                    resp = resp.modes(modes);
                }
                info!(session = %id, "session created");
                responder.respond(resp)?;
                if rich {
                    let review = AvailableCommand::new("review", "Review changes");
                    cx.send_notification(SessionNotification::new(id, SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(vec![review]))))?;
                }
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: AuthenticateRequest, responder, _cx| {
                if request.method_id.to_string() != "ely-login" {
                    warn!(method = %request.method_id, "authenticate with an unknown method");
                    return responder.respond_with_error(Error::invalid_params());
                }
                if let Some(gate) = &auth_gate {
                    if let Err(e) = std::fs::write(gate.join("asked"), b"1") {
                        return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                    }
                    while !gate.join("release").exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
                if let Some(f) = &auth_file
                    && let Err(e) = std::fs::write(f, b"1")
                {
                    return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                }
                info!("logged in");
                responder.respond(AuthenticateResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: LoadSessionRequest, responder, _cx| {
                let Some(dir) = &load else {
                    warn!(session = %request.session_id, "load requested but not declared");
                    return responder.respond_with_error(Error::method_not_found());
                };
                if let Err(e) = mcp::record(load_log.as_deref(), "load", &request.mcp_servers) {
                    return responder.respond_with_error(e);
                }
                if let Some(gate) = &load_gate {
                    if let Err(e) = std::fs::write(gate.join("load"), std::process::id().to_string()) {
                        return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                    }
                    while !gate.join("release").exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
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
                match kept_modes.as_ref().map(|dir| read_optional_file(&dir.join(format!("{id}.mode")))).transpose() {
                    Ok(Some(kept)) if !kept.is_empty() => {
                        load_state.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), kept);
                    }
                    Ok(_) => {}
                    Err(e) => return responder.respond_with_error(e),
                }
                let mut resp = LoadSessionResponse::new();
                if !load_models.is_empty() || load_levels_only.is_some() {
                    let first = if load_levels_only.is_some() { String::new() } else { first_model_id(&load_models) };
                    let lvl = load_levels_only.as_deref().map(|s| levels_only_spec(s).0).unwrap_or_else(|| model_levels(&load_models, &first).0);
                    let persisted = match load_cfg(dir, &id) {
                        Ok(p) => p,
                        Err(e) => return responder.respond_with_error(e),
                    };
                    let (m, l) = load_state
                        .configs
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .entry(id.clone())
                        .or_insert_with(|| persisted.unwrap_or((first.clone(), lvl.clone())))
                        .clone();
                    let mut options = stub_config(&load_models, load_levels_only.as_deref(), &m, &l);
                    if load_mode_option {
                        let mut modes = load_state.modes.lock().unwrap_or_else(|e| e.into_inner());
                        let mode = modes.entry(id.clone()).or_insert_with(|| load_modes.first().cloned().unwrap_or_else(|| "default".to_owned()));
                        options.extend((mode != "-").then(|| mode_option(mode)));
                    }
                    resp = resp.modes(stub_modes()).config_options(options);
                }
                if let Some(mut modes) = mcp::modes(&load_modes) {
                    let mut now = load_state.modes.lock().unwrap_or_else(|e| e.into_inner());
                    let now = now.entry(id).or_insert_with(|| modes.current_mode_id.to_string());
                    if load_modes.contains(now) {
                        modes.current_mode_id = now.clone().into();
                    }
                    resp = resp.modes(modes);
                }
                info!(session = %request.session_id, "session loaded");
                responder.respond(resp)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionModeRequest, responder, _cx| {
                info!(session = %request.session_id, mode = %request.mode_id, "session mode set");
                if let Some(dir) = &set_kept
                    && let Err(e) = std::fs::write(dir.join(format!("{}.mode", request.session_id)), request.mode_id.to_string())
                {
                    return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                }
                mode_state.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(request.session_id.to_string(), request.mode_id.to_string());
                responder.respond(SetSessionModeResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionConfigOptionRequest, responder, cx: ConnectionTo<Client>| {
                let sid = request.session_id.to_string();
                let Some(val) = request.value.as_value_id().map(|v| v.to_string()) else {
                    warn!(session = %sid, config = %request.config_id, "non-value-id config option value");
                    return responder.respond_with_error(Error::invalid_params().data("config option value must be a value id"));
                };
                let cfg_state = cfg_state.clone();
                let cfg_models = cfg_models.clone();
                let cfg_levels_only = cfg_levels_only.clone();
                let cfg_load = cfg_load.clone();
                let (cfg_mode_option, cfg_kept) = (cfg_mode_option.clone(), cfg_kept.clone());
                let config_gate = config_gate.clone();
                let ask_cx = cx.clone();
                cx.spawn(async move {
                    if ask_on_config {
                        let fields = ToolCallUpdateFields::new().kind(ToolKind::Execute).raw_input(serde_json::json!({ "command": "rm -rf build" }));
                        let options = vec![PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce), PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce)];
                        let response = ask_cx.send_request(RequestPermissionRequest::new(request.session_id.clone(), ToolCallUpdate::new("config", fields), options)).block_task().await?;
                        info!(session = %sid, outcome = ?response.outcome, "config permission answered");
                    }
                    if let Some(gate_dir) = &config_gate
                        && gate_dir.join(format!("hold-{val}")).exists()
                    {
                        if let Err(e) = std::fs::write(gate_dir.join(format!("entered-{val}")), b"1") {
                            warn!(val = %val, error = %e, "failed to write config gate marker");
                            return responder.respond_with_error(Error::internal_error().data(format!("gate marker: {e}")));
                        }
                        let release = gate_dir.join(format!("release-{val}"));
                        let start = std::time::Instant::now();
                        while !release.exists() && start.elapsed() < Duration::from_secs(30) {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                        }
                    }
                    let forked = cfg_state.forks.lock().unwrap_or_else(|e| e.into_inner()).contains(&sid);
                    let (opts, cur_m, cur_l) = {
                        let mut map = cfg_state.configs.lock().unwrap_or_else(|e| e.into_inner());
                        let first = if cfg_levels_only.is_some() { String::new() } else { first_model_id(&cfg_models) };
                        let def = cfg_levels_only.as_deref().map(|s| levels_only_spec(s).0).unwrap_or_else(|| model_levels(&cfg_models, &first).0);
                        let entry = map.entry(sid.clone()).or_insert_with(|| (first.clone(), def.clone()));
                        match request.config_id.to_string().as_str() {
                            "model" => {
                                let (new_def, _) = model_levels(&cfg_models, &val);
                                entry.0 = val;
                                if !sticky_level {
                                    entry.1 = new_def;
                                }
                            }
                            "thought_level" => {
                                let allowed = cfg_levels_only
                                    .as_deref()
                                    .map(|s| levels_only_spec(s).1)
                                    .unwrap_or_else(|| model_levels(&cfg_models, &entry.0).1);
                                if !allowed.iter().any(|l| l == &val) {
                                    warn!(level = %val, model = %entry.0, "unsupported thought_level");
                                    return responder.respond_with_error(Error::invalid_params().data(format!("unsupported thought_level: {val}")));
                                }
                                entry.1 = val;
                                if fork_level_moves && forked && let Some(other) = cfg_models.iter().map(|m| m.split(':').next().unwrap_or(m)).find(|m| *m != entry.0) {
                                    entry.0 = other.to_owned();
                                }
                                if level_resets_model {
                                    entry.0 = first.clone();
                                }
                            }
                            "mode" if cfg_mode_option.is_some() => {
                                if let Some(dir) = &cfg_kept
                                    && let Err(e) = std::fs::write(dir.join(format!("{sid}.mode")), &val)
                                {
                                    return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                                }
                                cfg_state.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(sid.clone(), val.clone());
                                if mode_resets_model {
                                    *entry = (first.clone(), def.clone());
                                }
                            }
                            other => {
                                warn!(config = %other, "unknown config option");
                                return responder.respond_with_error(Error::invalid_params().data(format!("unknown config option: {other}")));
                            }
                        }
                        let mut opts = stub_config(&cfg_models, cfg_levels_only.as_deref(), &entry.0, &entry.1);
                        opts.retain(|o| !(fork_never_shows_model && forked && o.id.to_string() == "model"));
                        if let Some(moved) = &cfg_mode_option {
                            let mut modes = cfg_state.modes.lock().unwrap_or_else(|e| e.into_inner());
                            if request.config_id.to_string() != "mode" && !mode_resets_model {
                                modes.insert(sid.clone(), moved.clone());
                            }
                            let mode = modes.get(&sid).map_or("default", String::as_str);
                            opts.extend((mode != "-").then(|| mode_option(mode)));
                        }
                        (opts, entry.0.clone(), entry.1.clone())
                    };
                    if let Err(e) = save_cfg(cfg_load.as_ref(), &sid, &cur_m, &cur_l) {
                        return responder.respond_with_error(e);
                    }
                    responder.respond(SetSessionConfigOptionResponse::new(opts))
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ForkSessionRequest, responder, _cx| {
                if !fork {
                    warn!(session = %request.session_id, "fork requested but not declared");
                    return responder.respond_with_error(Error::method_not_found());
                }
                if let Some(gate) = &fork_gate {
                    if let Err(e) = std::fs::write(gate.join("fork"), b"1") {
                        return responder.respond_with_error(Error::internal_error().data(e.to_string()));
                    }
                    while !gate.join("release").exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
                if let Err(e) = mcp::record(fork_log.as_deref(), "fork", &request.mcp_servers) {
                    return responder.respond_with_error(e);
                }
                let id = fork_state.session();
                fork_state.forks.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone());
                info!(main = %request.session_id, fork = %id, "session forked");
                let mut resp = ForkSessionResponse::new(id.clone());
                let mut configs = fork_state.configs.lock().unwrap_or_else(|e| e.into_inner());
                if let Some((mut model, mut level)) = configs.get(&request.session_id.to_string()).cloned() {
                    if fork_defaults || fork_on.is_some() {
                        model = fork_on.clone().unwrap_or_else(|| first_model_id(&fork_models));
                        level = model_levels(&fork_models, &model).0;
                    }
                    let mut options = stub_config(&fork_models, fork_levels_only.as_deref(), &model, &level);
                    options.extend(fork_mode.then(|| mode_option("default")));
                    options.retain(|o| !fork_hides_model || o.id.to_string() != "model");
                    resp = resp.config_options(options);
                    configs.insert(id, (model, level));
                }
                drop(configs);
                responder.respond(resp)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |prompt: PromptRequest, responder, cx: ConnectionTo<Client>| {
                let n = prompt_state.prompts.fetch_add(1, Ordering::Relaxed) + 1;
                if script.crash_on == Some(n) {
                    log(&script, &format!("crash {n}"))?;
                    warn!(prompt = n, code = CRASH, "scripted crash");
                    std::process::exit(CRASH);
                }
                if script.login_prompt {
                    return responder.respond_with_error(Error::auth_required());
                }
                if let Some(limit) = &script.limit_file {
                    match std::fs::read_to_string(limit) {
                        Ok(why) => {
                            warn!(prompt = n, %why, "scripted usage limit");
                            log(&script, &format!("limit {n}"))?;
                            return responder.respond_with_error(Error::internal_error().data(why));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => {
                            error!(prompt = n, error = %e, "cannot read the limit file");
                            return responder.respond_with_error(Error::internal_error().data(format!("read the limit file: {e}")));
                        }
                    }
                }
                let signal = prompt_state.cancel_signal(&prompt.session_id.to_string());
                let text = prompt::reply(&prompt);
                log(&script, &format!("start {text}"))?;
                if let Some(gate) = &script.gate {
                    heard(gate, "prompt", &text)?;
                }
                let (script, state, connection) = (script.clone(), prompt_state.clone(), cx.clone());
                cx.spawn(async move {
                    let answered = answer(script.clone(), state, prompt, n, signal, connection).await;
                    log(&script, &format!("end {text}"))?;
                    if script.exit_after == Some(n) {
                        std::thread::spawn(|| {
                            std::thread::sleep(Duration::from_millis(100));
                            warn!(code = CRASH, "scripted exit between turns");
                            std::process::exit(CRASH);
                        });
                    }
                    responder.respond_with_result(answered)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: UntypedMessage, responder, cx: ConnectionTo<Client>| {
                if let Some(gate) = steer_gate.clone().filter(|_| request.method == "_session/steering") {
                    let prompt: PromptRequest = serde_json::from_value(request.params).map_err(|e| Error::invalid_params().data(e.to_string()))?;
                    let (text, n) = (prompt::reply(&prompt), offers.fetch_add(1, Ordering::Relaxed) + 1);
                    return cx.spawn(async move {
                        let bad = |e: std::io::Error| Error::internal_error().data(e.to_string());
                        std::fs::write(gate.join(format!("steer-{n}")), &text).map_err(bad)?;
                        let outcome = held(&gate, &format!("answer-{n}")).await;
                        if outcome == "injected" {
                            heard(&gate, "took", &text)?;
                        }
                        responder.respond(serde_json::json!({ "outcome": outcome }))
                    });
                }
                let Some(outcome) = steer.as_ref().filter(|_| request.method == "_session/steering") else {
                    return responder.respond_with_error(Error::method_not_found());
                };
                if outcome == "injected" {
                    let prompt: PromptRequest = serde_json::from_value(request.params).map_err(|e| Error::invalid_params().data(e.to_string()))?;
                    steer_state.joined.lock().unwrap_or_else(|e| e.into_inner()).push(prompt::reply(&prompt));
                }
                responder.respond(serde_json::json!({ "outcome": outcome }))?;
                if outcome == "injected" {
                    steer_state.joining.notify_one();
                }
                Ok(())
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
        .await;
    tokio::time::sleep(linger).await;
    ended
}

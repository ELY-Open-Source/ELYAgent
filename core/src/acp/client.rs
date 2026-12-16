use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    AuthCapabilities, AuthMethod, AuthenticateRequest, CancelNotification, ClientCapabilities, ContentBlock, ForkSessionRequest, ImageContent, InitializeRequest, InitializeResponse, LoadSessionRequest,
    NewSessionRequest, PromptRequest, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, ResourceLink, SelectedPermissionOutcome, SessionConfigOption, SessionConfigOptionCategory,
    SessionConfigOptionValue, SessionModeState, SessionNotification, SessionUpdate, SetSessionConfigOptionRequest,
    SetSessionModeRequest, StopReason, TextContent, Usage,
};
use agent_client_protocol::{AcpAgent, AcpAgentConfig, Agent, Client, JsonRpcRequest, LineDirection};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};

use super::event::{self, AcpError, Ask, Auth, Caps, Choice, Event, Part, Permit, Terminal};
use super::permission;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    Approve,
    ReadOnly,
    /// Forwards permission requests of a Ready session as `Event::Permission`.
    Ask,
    /// Read-only rules for a main session in plan mode; unlike `ReadOnly` it needs no Worker mode.
    Plan,
}

pub struct Session {
    pub id: String,
    pub config: Vec<SessionConfigOption>,
    /// The session modes the agent offers.
    pub modes: Vec<Choice>,
    /// The mode the session is in once ready, set only when the agent offers a `plan` mode.
    pub home: Option<Home>,
}

/// A mode to return to after plan mode, and whether the agent offers plan as a session mode or a config option.
#[derive(Debug, Clone)]
pub struct Home {
    pub mode: String,
    via: Via,
}

#[derive(Debug)]
pub struct Turn {
    pub stop_reason: StopReason,
    pub usage: Option<Usage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// session/load is in flight; updates are replayed history.
    Loading,
    /// The agent answered; the Worker mode is not applied yet.
    Preparing,
    Ready,
    /// The agent left the Worker mode after Ready.
    ModeLost,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Via {
    SessionMode,
    Config(String),
}

/// The Worker mode a read-only session must keep, and the Mode-category option callers may not change.
#[derive(Debug, Clone)]
struct Worker {
    mode: String,
    via: Via,
    option: Option<String>,
}

static ROUTE_EPOCH: AtomicU64 = AtomicU64::new(1);
/// The session mode id the `plan` permission mode switches to.
pub const PLAN: &str = "plan";

/// A forwarded permission request: its session, the option ids the agent offered, and where its answer goes.
struct Pending {
    session: String,
    options: Vec<String>,
    reply: oneshot::Sender<RequestPermissionResponse>,
}

type Asks = Arc<Mutex<HashMap<String, Pending>>>;

struct Route {
    epoch: u64,
    policy: Policy,
    stage: Stage,
    worker: Option<Worker>,
}

type Routes = Arc<Mutex<HashMap<String, Route>>>;
/// Per-session event receivers; a session without one goes to the connection's shared event channel.
type Sinks = Arc<Mutex<HashMap<String, Sink>>>;

/// Where one session's events go; command and usage updates take `meta` when it is set.
struct Sink {
    events: UnboundedSender<Event>,
    meta: Option<UnboundedSender<Event>>,
}

impl Sink {
    fn send(&self, sid: &str, event: Event) {
        let to = match (&event, &self.meta) {
            (Event::Usage { .. } | Event::Commands(_) | Event::Permission(_), Some(meta)) => meta,
            _ => &self.events,
        };
        if to.send(event).is_err() {
            warn!(session = %sid, "event receiver dropped");
        }
    }
}

/// Owns a route this call created; dropping it before `ready` removes only its own generation.
struct Claim {
    routes: Routes,
    id: String,
    epoch: u64,
    armed: bool,
}

impl Claim {
    fn take(routes: &Routes, id: &str, policy: Policy, stage: Stage) -> Option<Self> {
        let mut map = lock(routes);
        if map.contains_key(id) {
            warn!(session = %id, "session id already routed; claim refused");
            return None;
        }
        let epoch = ROUTE_EPOCH.fetch_add(1, Ordering::Relaxed);
        map.insert(id.to_owned(), Route { epoch, policy, stage, worker: None });
        Some(Self { routes: routes.clone(), id: id.to_owned(), epoch, armed: true })
    }

    fn ready(mut self, worker: Option<Worker>) {
        if let Some(r) = lock(&self.routes).get_mut(&self.id).filter(|r| r.epoch == self.epoch) {
            r.stage = Stage::Ready;
            r.worker = worker;
        }
        self.armed = false;
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        if self.armed {
            let mut map = lock(&self.routes);
            if map.get(&self.id).is_some_and(|r| r.epoch == self.epoch) {
                map.remove(&self.id);
                debug!(session = %self.id, epoch = self.epoch, "unfinished session route removed");
            }
        }
    }
}

/// One agent process; it hosts the main session and any forks of it.
pub struct Connection {
    cx: ConnectionTo<Agent>,
    init: InitializeResponse,
    routes: Routes,
    sinks: Sinks,
    asks: Asks,
    stop: Mutex<Option<oneshot::Sender<()>>>,
    task: Mutex<Option<JoinHandle<Result<(), AcpError>>>>,
}

/// Directory holding the running `ely` binary, if present beside the current executable.
fn ely_bin_dir() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let bin = if cfg!(windows) { "ely.exe" } else { "ely" };
    dir.join(bin).is_file().then_some(dir)
}

/// Prepends `dir` to `existing` PATH unless already present; returns None when unchanged or unrepresentable as UTF-8.
fn prepend_path(dir: &Path, existing: Option<&OsStr>) -> Option<String> {
    let mut paths: Vec<PathBuf> = existing.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    let already = paths.iter().any(|p| {
        if cfg!(windows) {
            p.to_string_lossy().eq_ignore_ascii_case(&dir.to_string_lossy())
        } else {
            p == dir
        }
    });
    if already {
        return None;
    }
    paths.insert(0, dir.to_path_buf());
    let joined = match std::env::join_paths(&paths) {
        Ok(j) => j,
        Err(e) => {
            warn!(dir = %dir.display(), error = %e, "cannot join PATH for agent child");
            return None;
        }
    };
    match joined.into_string() {
        Ok(s) => Some(s),
        Err(_) => {
            warn!(dir = %dir.display(), "PATH is not valid UTF-8; ely bin dir not injected");
            None
        }
    }
}

fn path_env_key() -> String {
    #[cfg(windows)]
    {
        std::env::vars_os()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .and_then(|(k, _)| k.into_string().ok())
            .unwrap_or_else(|| "PATH".to_owned())
    }
    #[cfg(not(windows))]
    {
        "PATH".to_owned()
    }
}

fn is_npx(program: &str) -> bool {
    let stem = std::path::Path::new(program).file_stem().and_then(|s| s.to_str()).unwrap_or(program);
    stem.eq_ignore_ascii_case("npx")
}

pub fn spawn(command: &[String]) -> Result<AcpAgent, AcpError> {
    let (program, args) = command.split_first().ok_or_else(|| AcpError::NotFound(String::new()))?;
    let resolved = which::which(program).map_err(|e| {
        warn!(%program, error = %e, "agent executable not resolved");
        AcpError::NotFound(program.clone())
    })?;
    info!(program = %resolved.display(), ?args, "spawn agent");
    let mut config = AcpAgentConfig::new(resolved).args(args.iter().cloned());
    if is_npx(program) {
        config = config.env("npm_config_prefer_offline", "true");
    }
    if let Some(dir) = ely_bin_dir()
        && let Some(path) = prepend_path(&dir, std::env::var_os("PATH").as_deref())
    {
        config = config.env(path_env_key(), path);
    }
    let agent = AcpAgent::new(config);
    Ok(agent.with_debug(|line, direction| {
        if matches!(direction, LineDirection::Stderr) {
            debug!(target: "agent_stderr", "{line}");
        }
    }))
}

fn log_update(n: &SessionNotification) {
    debug!(session = %n.session_id, update = ?n.update, "session update");
    match &n.update {
        SessionUpdate::ToolCall(call) => info!(session = %n.session_id, id = %call.tool_call_id, tool = %call.title, status = ?call.status, "tool call"),
        SessionUpdate::ToolCallUpdate(u) if u.fields.status.is_some() => info!(session = %n.session_id, id = %u.tool_call_id, status = ?u.fields.status, "tool status"),
        _ => {}
    }
}

fn auth(method: &AuthMethod) -> Option<Auth> {
    let (id, name, terminal) = match method {
        AuthMethod::Agent(a) => (&a.id, &a.name, None),
        AuthMethod::Terminal(t) => (&t.id, &t.name, Some(Terminal { args: t.args.clone(), env: t.env.clone().into_iter().collect() })),
        other => {
            warn!(id = %other.id(), "auth method of an unknown type skipped");
            return None;
        }
    };
    Some(Auth { id: id.to_string(), name: name.clone(), terminal })
}

/// Session modes followed by `mode` category config values that no session mode already names.
fn offered(modes: Option<&SessionModeState>, config: &[SessionConfigOption]) -> Vec<Choice> {
    let mut all: Vec<Choice> = modes.iter().flat_map(|m| &m.available_modes).map(|a| Choice { id: a.id.to_string(), name: a.name.clone() }).collect();
    for choice in event::option(config, SessionConfigOptionCategory::Mode).map(event::choices).unwrap_or_default() {
        if !all.iter().any(|m| m.id == choice.id) {
            all.push(choice);
        }
    }
    all
}

/// Where plan mode is offered and the mode to return to: `set` if it was applied as a session mode, else the agent's current one.
fn home(modes: Option<&SessionModeState>, config: &[SessionConfigOption], set: Option<&str>) -> Option<Home> {
    if let Some(m) = modes.filter(|m| m.available_modes.iter().any(|a| a.id.to_string() == PLAN)) {
        return Some(Home { mode: set.map_or_else(|| m.current_mode_id.to_string(), str::to_owned), via: Via::SessionMode });
    }
    let option = event::option(config, SessionConfigOptionCategory::Mode).filter(|o| event::values(o).iter().any(|v| v == PLAN))?;
    Some(Home { mode: event::current(option)?, via: Via::Config(option.id.to_string()) })
}

fn switchable(modes: Option<&SessionModeState>, config: &[SessionConfigOption]) -> bool {
    modes.is_some_and(|m| m.available_modes.len() > 1)
        || event::option(config, SessionConfigOptionCategory::Mode).is_some_and(|o| event::values(o).len() > 1)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn route(routes: &Routes, n: &SessionNotification) -> bool {
    let sid = n.session_id.to_string();
    match lock(routes).get(&sid).map(|r| r.stage) {
        Some(Stage::Loading) => {
            debug!(session = %sid, update = ?n.update, "replayed update dropped");
            false
        }
        Some(_) => true,
        None => {
            debug!(session = %sid, update = ?n.update, "update for unregistered session dropped");
            false
        }
    }
}

/// Marks a Ready Worker session ModeLost when the agent reports a mode other than its Worker mode.
fn drift(routes: &Routes, n: &SessionNotification) -> Option<String> {
    let sid = n.session_id.to_string();
    let mut map = lock(routes);
    let r = map.get_mut(&sid).filter(|r| r.stage == Stage::Ready)?;
    let w = r.worker.as_ref()?;
    let now = match (&n.update, &w.via) {
        (SessionUpdate::CurrentModeUpdate(u), Via::SessionMode) => u.current_mode_id.to_string(),
        (SessionUpdate::ConfigOptionUpdate(u), Via::Config(id)) => u.config_options.iter().find(|o| o.id.to_string() == *id).and_then(event::current)?,
        _ => return None,
    };
    if now == w.mode {
        return None;
    }
    warn!(session = %sid, expected = %w.mode, current = %now, "worker mode lost; prompts refused");
    r.stage = Stage::ModeLost;
    Some(now)
}

/// How a permission request is answered: by rules now, or by the user later.
enum Reply {
    Now(RequestPermissionResponse),
    Later(oneshot::Receiver<RequestPermissionResponse>),
}

/// Forwards the request of a Ready `Ask` session to its receiver, or to the shared channel until `adopt` sets one; other requests are answered by rules.
fn ask(routes: &Routes, sinks: &Sinks, shared: &UnboundedSender<(String, Event)>, asks: &Asks, request: &RequestPermissionRequest) -> Reply {
    let sid = request.session_id.to_string();
    if lock(routes).get(&sid).map(|r| (r.policy, r.stage)) != Some((Policy::Ask, Stage::Ready)) {
        return Reply::Now(answer(routes, request));
    }
    let mut bytes = [0u8; 16];
    if let Err(e) = getrandom::fill(&mut bytes) {
        error!(session = %sid, error = %e, "no random id for a permission request; cancelled");
        return Reply::Now(cancelled());
    }
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let options: Vec<Permit> = request.options.iter().map(|o| Permit { id: o.option_id.to_string(), name: o.name.clone(), kind: o.kind }).collect();
    let (reply, rx) = oneshot::channel();
    lock(asks).insert(id.clone(), Pending { session: sid.clone(), options: options.iter().map(|o| o.id.clone()).collect(), reply });
    info!(session = %sid, %id, tool = %request.tool_call.tool_call_id, options = options.len(), "permission forwarded");
    let event = Event::Permission(Ask { id, tool: event::tool_update(request.tool_call.clone()), options });
    let sinks = lock(sinks);
    match sinks.get(&sid) {
        Some(sink) => sink.send(&sid, event),
        None if shared.send((sid.clone(), event)).is_err() => warn!(session = %sid, "event receiver dropped"),
        None => {}
    }
    Reply::Later(rx)
}

fn cancelled() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

fn answer(routes: &Routes, request: &RequestPermissionRequest) -> RequestPermissionResponse {
    let route = lock(routes).get(&request.session_id.to_string()).map(|r| (r.policy, r.stage));
    match route {
        Some((Policy::Approve, Stage::Ready)) => permission::approve(request),
        Some((policy, stage)) => {
            if policy == Policy::Approve {
                info!(session = %request.session_id, ?stage, "permission before session ready; read-only rules apply");
            }
            permission::worker_permission(request)
        }
        None => {
            warn!(session = %request.session_id, "permission request for unregistered session; read-only rules apply");
            permission::worker_permission(request)
        }
    }
}

/// Prompts and config changes need a Ready session; cancel also reaches a ModeLost one.
fn usable(routes: &Routes, session: &str, cancel: bool) -> Result<(), AcpError> {
    match lock(routes).get(session).map(|r| r.stage) {
        Some(Stage::Ready) => Ok(()),
        Some(Stage::ModeLost) if cancel => Ok(()),
        Some(Stage::ModeLost) => Err(AcpError::ModeLost(session.to_owned())),
        _ => Err(AcpError::UnknownSession(session.to_owned())),
    }
}

fn unlocked(routes: &Routes, session: &str, id: &str) -> Result<(), AcpError> {
    match lock(routes).get(session).and_then(|r| r.worker.as_ref()) {
        Some(w) if w.option.as_deref() == Some(id) => Err(AcpError::ModeLocked(id.to_owned())),
        _ => Ok(()),
    }
}

/// Moves a load route out of Loading only if the same generation still owns it.
fn advance(routes: &Routes, id: &str, epoch: u64) {
    match lock(routes).get_mut(id) {
        Some(r) if r.epoch == epoch && r.stage == Stage::Loading => r.stage = Stage::Preparing,
        _ => debug!(session = %id, epoch, "load answered after its caller left"),
    }
}

impl Connection {
    /// Spawns `command` plus `args`, initializes ACP, and forwards live events as (session id, event), or to the session's own receiver once `deliver` set one; both keep the agent's order relative to responses.
    pub async fn start(command: &[String], args: &[String], events: UnboundedSender<(String, Event)>) -> Result<Self, AcpError> {
        #[cfg(windows)]
        crate::job::contain().map_err(AcpError::ProcessGroup)?;
        let argv: Vec<String> = command.iter().chain(args).cloned().collect();
        let agent = spawn(&argv)?;
        let routes: Routes = Arc::default();
        let sinks: Sinks = Arc::default();
        let asks: Asks = Arc::default();
        let (notify_routes, permit_routes, notify_sinks, permit_sinks, permit_asks, permit_events) = (routes.clone(), routes.clone(), sinks.clone(), sinks.clone(), asks.clone(), events.clone());
        let (ready_tx, ready_rx) = oneshot::channel();
        let (stop, stop_rx) = oneshot::channel::<()>();
        let (end_sinks, end_asks) = (sinks.clone(), asks.clone());
        let task = tokio::spawn(async move {
            let ended = Client
                .v1()
                .name("ely")
                .on_receive_notification(
                    async move |n: SessionNotification, _cx| {
                        log_update(&n);
                        if route(&notify_routes, &n) {
                            let sid = n.session_id.to_string();
                            let lost = drift(&notify_routes, &n).map(Event::ModeLost);
                            let sinks = notify_sinks.lock().unwrap_or_else(PoisonError::into_inner);
                            let sink = sinks.get(&sid);
                            for e in event::map(n.update).into_iter().chain(lost) {
                                match sink {
                                    Some(sink) => sink.send(&sid, e),
                                    None if events.send((sid.clone(), e)).is_err() => warn!(session = %sid, "event receiver dropped"),
                                    None => {}
                                }
                            }
                        }
                        Ok(())
                    },
                    agent_client_protocol::on_receive_notification!(),
                )
                .on_receive_request(
                    async move |request: RequestPermissionRequest, responder, _cx| {
                        let rx = match ask(&permit_routes, &permit_sinks, &permit_events, &permit_asks, &request) {
                            Reply::Now(response) => return responder.respond(response),
                            Reply::Later(rx) => rx,
                        };
                        tokio::spawn(async move {
                            let response = rx.await.unwrap_or_else(|_| {
                                debug!("permission request ended unanswered");
                                cancelled()
                            });
                            if let Err(e) = responder.respond(response) {
                                warn!(error = %e, "permission answer not sent");
                            }
                        });
                        Ok(())
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .connect_with(agent, async move |cx: ConnectionTo<Agent>| {
                    if ready_tx.send(cx).is_err() {
                        return Ok(());
                    }
                    if stop_rx.await.is_err() {
                        debug!("connection handle dropped");
                    }
                    Ok(())
                })
                .await
                .map_err(AcpError::from_acp);
            lock(&end_sinks).clear();
            lock(&end_asks).clear();
            debug!("connection ended; session receivers and waiting permission requests dropped");
            ended
        });
        let cx = match ready_rx.await {
            Ok(cx) => cx,
            Err(_) => {
                let ended = task.await.map_err(|e| AcpError::Agent(e.to_string()))?;
                return Err(ended.err().unwrap_or_else(|| AcpError::Agent("connection ended before ready".into())));
            }
        };
        let client = ClientCapabilities::new().auth(AuthCapabilities::new().terminal(true));
        let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1).client_capabilities(client)).block_task().await.map_err(AcpError::from_acp)?;
        info!(agent = ?init.agent_info, load = init.agent_capabilities.load_session, fork = init.agent_capabilities.session_capabilities.fork.is_some(), "initialized");
        Ok(Self { cx, init, routes, sinks, asks, stop: Mutex::new(Some(stop)), task: Mutex::new(Some(task)) })
    }

    /// Sends the session's later events to `to` instead of the shared channel.
    pub fn deliver(&self, session: &str, to: UnboundedSender<Event>) {
        self.sinks.lock().unwrap_or_else(PoisonError::into_inner).insert(session.to_owned(), Sink { events: to, meta: None });
    }

    /// Moves the session's events already on the shared channel to `to` (commands and usage to `meta` if set), then routes its later events the same way; the sinks lock keeps the agent's order.
    pub fn adopt(&self, session: &str, to: UnboundedSender<Event>, meta: Option<UnboundedSender<Event>>, shared: &mut UnboundedReceiver<(String, Event)>) {
        let sink = Sink { events: to, meta };
        let mut sinks = self.sinks.lock().unwrap_or_else(PoisonError::into_inner);
        while let Ok((sid, event)) = shared.try_recv() {
            if sid == session {
                sink.send(&sid, event);
            } else {
                debug!(acp = %sid, ?event, "event of no open session dropped");
            }
        }
        sinks.insert(session.to_owned(), sink);
    }

    /// Stops delivering the session's events to its own receiver.
    pub fn undeliver(&self, session: &str) {
        self.sinks.lock().unwrap_or_else(PoisonError::into_inner).remove(session);
    }

    pub fn can_load(&self) -> bool {
        self.init.agent_capabilities.load_session
    }

    pub fn can_fork(&self) -> bool {
        self.init.agent_capabilities.session_capabilities.fork.is_some()
    }

    /// The agent's capabilities from `initialize`, with the modes of one of its sessions (none when no session opened).
    pub fn images(&self) -> bool {
        self.init.agent_capabilities.prompt_capabilities.image
    }

    pub fn caps(&self, modes: Vec<Choice>) -> Caps {
        let prompt = &self.init.agent_capabilities.prompt_capabilities;
        let auth = self.init.auth_methods.iter().filter_map(auth).collect();
        Caps { resume: self.can_load(), fork: self.can_fork(), image: prompt.image, resource: prompt.embedded_context, modes, auth }
    }

    /// Sends a request whose response is handled inside the dispatch order, before later updates.
    async fn ordered<Req, T>(&self, request: Req, on: impl FnOnce(&Req::Response) -> T + Send + 'static) -> Result<(Req::Response, T), AcpError>
    where
        Req: JsonRpcRequest,
        Req::Response: Send + 'static,
        T: Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        let handler = move |r: Result<Req::Response, agent_client_protocol::Error>| {
            let r = r.map(|response| {
                let t = on(&response);
                (response, t)
            });
            if tx.send(r).is_err() {
                debug!("ordered response dropped by caller");
            }
            std::future::ready(Ok(()))
        };
        self.cx.prepare_request(request).on_receiving_result(handler).map_err(AcpError::from_acp)?;
        let r = rx.await.map_err(|_| AcpError::Agent("connection closed before response".into()))?;
        r.map_err(AcpError::from_acp)
    }

    pub async fn new_session(&self, cwd: &Path, policy: Policy, mode: Option<&str>) -> Result<Session, AcpError> {
        let routes = self.routes.clone();
        let request = NewSessionRequest::new(cwd.to_path_buf());
        let (r, claim) = self.ordered(request, move |r| Claim::take(&routes, &r.session_id.to_string(), policy, Stage::Preparing)).await?;
        let claim = claim.ok_or_else(|| AcpError::SessionExists(r.session_id.to_string()))?;
        self.ready(claim, "new", policy, r.modes, r.config_options, mode).await
    }

    /// Resumes a session; history the agent replays during load is not forwarded.
    pub async fn load_session(&self, id: &str, cwd: &Path, policy: Policy, mode: Option<&str>) -> Result<Session, AcpError> {
        if !self.can_load() {
            return Err(AcpError::NoLoad);
        }
        let claim = Claim::take(&self.routes, id, policy, Stage::Loading).ok_or_else(|| AcpError::SessionExists(id.to_owned()))?;
        let (routes, sid, epoch) = (self.routes.clone(), id.to_owned(), claim.epoch);
        let request = LoadSessionRequest::new(id.to_owned(), cwd.to_path_buf());
        let (r, ()) = self.ordered(request, move |_| advance(&routes, &sid, epoch)).await?;
        self.ready(claim, "load", policy, r.modes, r.config_options, mode).await
    }

    /// Forks a Ready session for a follow-up; the copy always runs under read-only rules.
    pub async fn fork(&self, id: &str, cwd: &Path, mode: Option<&str>) -> Result<Session, AcpError> {
        if !self.can_fork() {
            return Err(AcpError::NoFork);
        }
        usable(&self.routes, id, false)?;
        let routes = self.routes.clone();
        let request = ForkSessionRequest::new(id.to_owned(), cwd.to_path_buf());
        let (r, claim) = self.ordered(request, move |r| Claim::take(&routes, &r.session_id.to_string(), Policy::ReadOnly, Stage::Preparing)).await?;
        let fork = r.session_id.to_string();
        let claim = claim.ok_or_else(|| AcpError::SessionExists(fork.clone()))?;
        info!(main = %id, fork = %fork, "forked");
        self.ready(claim, "fork", Policy::ReadOnly, r.modes, r.config_options, mode).await
    }

    /// Read-only sessions on an agent with switchable modes must name their Worker mode.
    async fn ready(
        &self,
        claim: Claim,
        how: &str,
        policy: Policy,
        modes: Option<SessionModeState>,
        config: Option<Vec<SessionConfigOption>>,
        mode: Option<&str>,
    ) -> Result<Session, AcpError> {
        let id = claim.id.clone();
        let mut config = config.unwrap_or_default();
        let applied = match mode {
            Some(mode) => self.apply_mode(&id, modes.as_ref(), &config, mode).await.map(Some),
            None if policy == Policy::ReadOnly && switchable(modes.as_ref(), &config) => Err(AcpError::WorkerModeRequired),
            None => Ok(None),
        };
        let via = match applied {
            Ok(Some((via, updated))) => {
                config = updated.unwrap_or(config);
                Some(via)
            }
            Ok(None) => None,
            Err(e) => {
                warn!(session = %id, how, error = %e, "session not ready");
                return Err(e);
            }
        };
        let home = home(modes.as_ref(), &config, mode.filter(|_| via == Some(Via::SessionMode)));
        let worker = match (policy, mode, via) {
            (Policy::ReadOnly, Some(mode), Some(via)) => {
                let option = event::option(&config, SessionConfigOptionCategory::Mode).map(|o| o.id.to_string());
                Some(Worker { mode: mode.to_owned(), via, option })
            }
            _ => None,
        };
        claim.ready(worker);
        let available: Vec<String> = modes.iter().flat_map(|m| &m.available_modes).map(|m| m.id.to_string()).collect();
        info!(session = %id, mode = how, ?policy, current = ?modes.as_ref().map(|m| m.current_mode_id.to_string()), ?available, "session ready");
        let modes = offered(modes.as_ref(), &config);
        Ok(Session { id, config, modes, home })
    }

    /// Applies a Worker mode as an ACP session mode, or else as the `mode` category config option.
    async fn apply_mode(
        &self,
        id: &str,
        modes: Option<&SessionModeState>,
        config: &[SessionConfigOption],
        mode: &str,
    ) -> Result<(Via, Option<Vec<SessionConfigOption>>), AcpError> {
        if modes.is_some_and(|m| m.available_modes.iter().any(|a| a.id.to_string() == mode)) {
            // session/set_mode answers with an empty result; success is the only confirmation ACP gives.
            let request = SetSessionModeRequest::new(id.to_owned(), mode.to_owned());
            self.cx.send_request(request).block_task().await.map_err(AcpError::from_acp)?;
            info!(session = %id, %mode, via = "session mode", "mode set");
            return Ok((Via::SessionMode, None));
        }
        match event::option(config, SessionConfigOptionCategory::Mode) {
            Some(o) if event::values(o).iter().any(|v| v == mode) => {
                let option = o.id.to_string();
                let updated = self.send_config(id, &option, SessionConfigOptionValue::from(mode)).await?;
                info!(session = %id, %mode, via = "config option", "mode set");
                Ok((Via::Config(option), Some(updated)))
            }
            _ => Err(AcpError::ModeMissing(mode.to_owned())),
        }
    }

    /// Sets one config option and returns the agent's new option list.
    pub async fn set_config(&self, session: &str, id: &str, value: SessionConfigOptionValue) -> Result<Vec<SessionConfigOption>, AcpError> {
        usable(&self.routes, session, false)?;
        unlocked(&self.routes, session, id)?;
        self.send_config(session, id, value).await
    }

    async fn send_config(&self, session: &str, id: &str, value: SessionConfigOptionValue) -> Result<Vec<SessionConfigOption>, AcpError> {
        let request = SetSessionConfigOptionRequest::new(session.to_owned(), id.to_owned(), value.clone());
        let r = self.cx.send_request(request).block_task().await.map_err(AcpError::from_acp)?;
        let option = r.config_options.iter().find(|o| o.id.to_string() == id);
        let applied = option.is_some_and(|o| event::applied(o, &value));
        let value = event::value_text(&value);
        if !applied {
            return Err(AcpError::ConfigRejected { id: id.to_owned(), value, current: option.and_then(event::current) });
        }
        info!(%session, %id, %value, "config option set");
        Ok(r.config_options)
    }

    /// Enqueues a prompt synchronously so callers holding a lock can order it against `cancel`, returning a receiver for the turn result.
    pub fn start_prompt(&self, session: &str, text: &str, parts: Vec<Part>) -> Result<oneshot::Receiver<Result<Turn, AcpError>>, AcpError> {
        usable(&self.routes, session, false)?;
        let mut blocks = vec![ContentBlock::Text(TextContent::new(text))];
        blocks.extend(parts.into_iter().map(|p| match p {
            Part::Image { mime, data } => ContentBlock::Image(ImageContent::new(data, mime)),
            Part::Link { name, uri } => ContentBlock::ResourceLink(ResourceLink::new(name, uri)),
        }));
        let request = PromptRequest::new(session.to_owned(), blocks);
        let (tx, rx) = oneshot::channel();
        let sid = session.to_owned();
        let handler = move |r: Result<<PromptRequest as JsonRpcRequest>::Response, agent_client_protocol::Error>| {
            let turn = r.map_err(AcpError::from_acp).map(|r| {
                info!(session = %sid, stop = ?r.stop_reason, usage = ?r.usage, "turn finished");
                Turn { stop_reason: r.stop_reason, usage: r.usage }
            });
            if tx.send(turn).is_err() {
                debug!(session = %sid, "prompt response dropped by caller");
            }
            std::future::ready(Ok(()))
        };
        self.cx.prepare_request(request).on_receiving_result(handler).map_err(AcpError::from_acp)?;
        Ok(rx)
    }

    pub async fn prompt(&self, session: &str, text: &str) -> Result<Turn, AcpError> {
        let rx = self.start_prompt(session, text, Vec::new())?;
        rx.await.map_err(|_| AcpError::Agent("connection closed before response".into()))?
    }

    pub fn cancel(&self, session: &str) -> Result<(), AcpError> {
        usable(&self.routes, session, true)?;
        self.drop_asks(session, None);
        info!(%session, "cancel");
        self.cx.send_notification(CancelNotification::new(session.to_owned())).map_err(AcpError::from_acp)
    }

    /// Answers the forwarded permission requests of `session` still waiting, or only request `only`, with Cancelled.
    pub fn drop_asks(&self, session: &str, only: Option<&str>) {
        let waiting: Vec<(String, Pending)> = {
            let mut asks = lock(&self.asks);
            let ids: Vec<String> = asks.iter().filter(|(id, p)| p.session == session && only.is_none_or(|o| o == id.as_str())).map(|(id, _)| id.clone()).collect();
            ids.into_iter().filter_map(|id| asks.remove(&id).map(|p| (id, p))).collect()
        };
        for (id, pending) in waiting {
            info!(%session, %id, "waiting permission request cancelled");
            if pending.reply.send(cancelled()).is_err() {
                debug!(%session, %id, "cancelled permission request already ended");
            }
        }
    }

    /// True while the agent still waits on this forwarded request.
    pub fn waits(&self, session: &str, id: &str) -> bool {
        lock(&self.asks).get(id).is_some_and(|p| p.session == session && !p.reply.is_closed())
    }

    /// Answers a forwarded permission request of `session` with one of the agent's options.
    /// Runs `record` while the request is held, so a closing connection cannot clear it in between; sends nothing if it fails.
    pub fn permit<E>(&self, session: &str, id: &str, option: &str, record: impl FnOnce() -> Result<(), E>) -> Result<Result<(), E>, AcpError> {
        let mut asks = lock(&self.asks);
        if !asks.get(id).is_some_and(|p| p.session == session && !p.reply.is_closed() && p.options.iter().any(|o| o == option)) {
            return Err(AcpError::NoPermit(format!("{id} with option {option}")));
        }
        if let Err(e) = record() {
            return Ok(Err(e));
        }
        let pending = asks.remove(id).ok_or_else(|| AcpError::NoPermit(id.to_owned()))?;
        info!(%session, %id, %option, "permission answered by the user");
        let response = RequestPermissionResponse::new(RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option.to_owned())));
        if pending.reply.send(response).is_err() {
            error!(%session, %id, "recorded answer not delivered: the agent stopped waiting");
        }
        Ok(Ok(()))
    }

    /// Changes how the session's later permission requests are answered.
    pub fn set_policy(&self, session: &str, policy: Policy) {
        match lock(&self.routes).get_mut(session) {
            Some(r) if r.policy != policy => {
                info!(%session, from = ?r.policy, to = ?policy, "permission policy set");
                r.policy = policy;
            }
            Some(_) => {}
            None => warn!(%session, ?policy, "permission policy for an unrouted session"),
        }
    }

    /// Switches the session into plan mode, or back to `home`, the way the agent offers plan; returns the new config options when set through one.
    pub async fn plan(&self, session: &str, home: &Home, on: bool) -> Result<Option<Vec<SessionConfigOption>>, AcpError> {
        usable(&self.routes, session, false)?;
        let mode = if on { PLAN } else { home.mode.as_str() };
        let updated = match &home.via {
            Via::SessionMode => {
                self.cx.send_request(SetSessionModeRequest::new(session.to_owned(), mode.to_owned())).block_task().await.map_err(AcpError::from_acp)?;
                None
            }
            Via::Config(option) => Some(self.send_config(session, option, SessionConfigOptionValue::from(mode)).await?),
        };
        info!(%session, %mode, via = ?home.via, "plan mode switched");
        Ok(updated)
    }

    /// Signs in with `method`; the agent may wait for the user to finish in a browser.
    pub async fn authenticate(&self, method: &str) -> Result<(), AcpError> {
        self.cx.send_request(AuthenticateRequest::new(method.to_owned())).block_task().await.map_err(AcpError::from_acp)?;
        Ok(())
    }

    /// Starts ending the connection: requests still waiting fail, the agent gets stdin EOF, then is terminated if it lingers.
    pub fn stop(&self) {
        if let Some(stop) = self.stop.lock().unwrap_or_else(PoisonError::into_inner).take()
            && stop.send(()).is_err()
        {
            debug!("connection already ended");
        }
    }

    /// Stops the connection and waits for the agent to exit; a second call returns at once.
    pub async fn close(&self) -> Result<(), AcpError> {
        self.stop();
        let task = self.task.lock().unwrap_or_else(PoisonError::into_inner).take();
        match task {
            Some(task) => task.await.map_err(|e| AcpError::Agent(e.to_string()))?,
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{
        ConfigOptionUpdate, CurrentModeUpdate, PermissionOption, PermissionOptionKind, RequestPermissionOutcome,
        SessionConfigOptionCategory, SessionConfigSelectOption, SessionMode, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
    };
    use serde_json::json;

    fn edit(session: &str) -> RequestPermissionRequest {
        let fields = ToolCallUpdateFields::new().kind(ToolKind::Edit).raw_input(json!({"file_path": "a"}));
        let options = vec![
            PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
            PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
        ];
        RequestPermissionRequest::new(session.to_owned(), ToolCallUpdate::new("t", fields), options)
    }

    fn chosen(routes: &Routes, session: &str) -> String {
        match answer(routes, &edit(session)).outcome {
            RequestPermissionOutcome::Selected(s) => s.option_id.to_string(),
            other => format!("{other:?}"),
        }
    }

    fn put(routes: &Routes, id: &str, policy: Policy, stage: Stage, worker: Option<Worker>) {
        let epoch = ROUTE_EPOCH.fetch_add(1, Ordering::Relaxed);
        lock(routes).insert(id.into(), Route { epoch, policy, stage, worker });
    }

    fn note(sid: &str, update: SessionUpdate) -> SessionNotification {
        SessionNotification::new(sid.to_owned(), update)
    }

    fn usage(sid: &str) -> SessionNotification {
        note(sid, SessionUpdate::UsageUpdate(agent_client_protocol::v1::schema::UsageUpdate::new(1, 2)))
    }

    #[test]
    fn permission_follows_session_policy_and_stage() {
        let routes: Routes = Arc::default();
        put(&routes, "main", Policy::Approve, Stage::Ready, None);
        put(&routes, "fork", Policy::ReadOnly, Stage::Ready, None);
        put(&routes, "preparing", Policy::Approve, Stage::Preparing, None);
        assert_eq!(chosen(&routes, "main"), "allow");
        assert_eq!(chosen(&routes, "fork"), "reject");
        assert_eq!(chosen(&routes, "preparing"), "reject");
        assert_eq!(chosen(&routes, "unknown"), "reject");
    }

    #[test]
    fn replayed_and_unknown_updates_are_dropped() {
        let routes: Routes = Arc::default();
        put(&routes, "loading", Policy::Approve, Stage::Loading, None);
        put(&routes, "preparing", Policy::ReadOnly, Stage::Preparing, None);
        put(&routes, "ready", Policy::Approve, Stage::Ready, None);
        assert!(!route(&routes, &usage("loading")));
        assert!(!route(&routes, &usage("other")));
        assert!(route(&routes, &usage("preparing")));
        assert!(route(&routes, &usage("ready")));
    }

    #[test]
    fn prompts_wait_for_ready() {
        let routes: Routes = Arc::default();
        put(&routes, "loading", Policy::ReadOnly, Stage::Loading, None);
        put(&routes, "preparing", Policy::ReadOnly, Stage::Preparing, None);
        put(&routes, "ready", Policy::ReadOnly, Stage::Ready, None);
        put(&routes, "lost", Policy::ReadOnly, Stage::ModeLost, None);
        assert!(matches!(usable(&routes, "loading", false), Err(AcpError::UnknownSession(_))));
        assert!(matches!(usable(&routes, "preparing", false), Err(AcpError::UnknownSession(_))));
        assert!(matches!(usable(&routes, "preparing", true), Err(AcpError::UnknownSession(_))));
        assert!(usable(&routes, "ready", false).is_ok());
        assert!(matches!(usable(&routes, "lost", false), Err(AcpError::ModeLost(_))));
        assert!(usable(&routes, "lost", true).is_ok());
    }

    #[test]
    fn claim_never_replaces_an_existing_route() {
        let routes: Routes = Arc::default();
        put(&routes, "main", Policy::Approve, Stage::Ready, None);
        assert!(Claim::take(&routes, "main", Policy::ReadOnly, Stage::Preparing).is_none());
        let map = lock(&routes);
        let main = map.get("main").expect("main route kept");
        assert_eq!((main.policy, main.stage), (Policy::Approve, Stage::Ready));
    }

    #[test]
    fn dropped_claims_leave_no_route() {
        let routes: Routes = Arc::default();
        drop(Claim::take(&routes, "new", Policy::ReadOnly, Stage::Preparing));
        assert!(lock(&routes).get("new").is_none());
        let dropped = Claim::take(&routes, "load", Policy::ReadOnly, Stage::Loading).expect("load claim");
        let old_epoch = dropped.epoch;
        drop(dropped);
        advance(&routes, "load", old_epoch);
        assert!(lock(&routes).get("load").is_none());
        let retried = Claim::take(&routes, "load", Policy::ReadOnly, Stage::Loading).expect("retry claim");
        let new_epoch = retried.epoch;
        assert_ne!(old_epoch, new_epoch);
        advance(&routes, "load", old_epoch);
        assert!(!route(&routes, &usage("load")), "stale load response must not advance a retried load");
        advance(&routes, "load", new_epoch);
        assert!(route(&routes, &usage("load")));
        drop(retried);
        let claim = Claim::take(&routes, "kept", Policy::ReadOnly, Stage::Preparing).expect("claim");
        claim.ready(None);
        assert_eq!(lock(&routes).get("kept").map(|r| r.stage), Some(Stage::Ready));
    }

    #[test]
    fn worker_mode_option_is_locked_and_drift_stops_prompts() {
        let routes: Routes = Arc::default();
        let config = Worker { mode: "plan".into(), via: Via::Config("mode".into()), option: Some("mode".into()) };
        let session = Worker { mode: "default".into(), via: Via::SessionMode, option: None };
        put(&routes, "opencode", Policy::ReadOnly, Stage::Ready, Some(config));
        put(&routes, "claude", Policy::ReadOnly, Stage::Ready, Some(session));
        assert!(matches!(unlocked(&routes, "opencode", "mode"), Err(AcpError::ModeLocked(_))));
        assert!(unlocked(&routes, "opencode", "model").is_ok());
        let values = vec![SessionConfigSelectOption::new("build", "Build"), SessionConfigSelectOption::new("plan", "Plan")];
        let option = |current: &'static str| SessionConfigOption::select("mode", "Mode", current, values.clone()).category(SessionConfigOptionCategory::Mode);
        let config_update = |current| note("opencode", SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(vec![option(current)])));
        assert_eq!(drift(&routes, &config_update("plan")), None);
        assert_eq!(drift(&routes, &config_update("build")), Some("build".into()));
        assert!(matches!(usable(&routes, "opencode", false), Err(AcpError::ModeLost(_))));
        assert_eq!(drift(&routes, &note("claude", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("default")))), None);
        assert_eq!(drift(&routes, &note("claude", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("auto")))), Some("auto".into()));
        assert_eq!(lock(&routes).get("claude").map(|r| r.stage), Some(Stage::ModeLost));
    }

    #[test]
    fn worker_mode_is_required_only_when_modes_switch() {
        let two = SessionModeState::new("default", vec![SessionMode::new("default", "Default"), SessionMode::new("plan", "Plan")]);
        let one = SessionModeState::new("default", vec![SessionMode::new("default", "Default")]);
        assert!(switchable(Some(&two), &[]));
        assert!(!switchable(Some(&one), &[]));
        assert!(!switchable(None, &[]));
        let values = vec![SessionConfigSelectOption::new("build", "Build"), SessionConfigSelectOption::new("plan", "Plan")];
        let config = vec![SessionConfigOption::select("mode", "Mode", "build", values).category(SessionConfigOptionCategory::Mode)];
        assert!(switchable(None, &config));
        let ids = |modes: Option<&SessionModeState>| offered(modes, &config).into_iter().map(|c| c.id).collect::<Vec<_>>();
        assert_eq!(ids(None), ["build", "plan"], "config-only modes are offered");
        assert_eq!(ids(Some(&two)), ["default", "plan", "build"], "a config value a session mode names is not repeated");
        let at = |h: Option<Home>| h.map(|h| (h.mode, h.via));
        assert_eq!(at(home(Some(&two), &[], None)), Some(("default".into(), Via::SessionMode)));
        assert_eq!(at(home(Some(&two), &[], Some("agent"))), Some(("agent".into(), Via::SessionMode)), "an applied main mode is home");
        assert_eq!(at(home(None, &config, None)), Some(("build".into(), Via::Config("mode".into()))), "plan offered only as a config value");
        assert_eq!(at(home(Some(&one), &[], None)), None);
    }

    #[test]
    fn prepend_path_adds_ely_dir_once() {
        let dir = Path::new(if cfg!(windows) { r"C:\ely\bin" } else { "/opt/ely/bin" });
        let other = Path::new(if cfg!(windows) { r"C:\Windows\System32" } else { "/usr/bin" });
        let joined = prepend_path(dir, Some(other.as_os_str())).expect("prepended");
        let parts: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(parts, vec![dir.to_path_buf(), other.to_path_buf()]);
        assert_eq!(prepend_path(dir, Some(OsStr::new(&joined))), None);
        if cfg!(windows) {
            assert_eq!(prepend_path(Path::new(r"c:\ELY\BIN"), Some(OsStr::new(&joined))), None);
        }
    }
}

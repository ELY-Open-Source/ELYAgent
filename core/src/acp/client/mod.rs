use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    AuthCapabilities, AuthMethod, AuthenticateRequest, CancelNotification, ClientCapabilities, ContentBlock, CreateElicitationRequest, CreateElicitationResponse, ElicitationCapabilities, ElicitationFormCapabilities, ImageContent, InitializeRequest, InitializeResponse, PromptRequest, RequestPermissionRequest, RequestPermissionResponse, ResourceLink, SessionConfigOption, SessionConfigOptionCategory, SessionNotification, SessionUpdate, StopReason, TextContent, Usage,
};
use agent_client_protocol::{Agent, Client, JsonRpcRequest, UntypedMessage};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::lock;
use super::event::{self, AcpError, Auth, Caps, Choice, Event, Part, QuestionAnswer, Terminal};
use super::cover::Cover;
use super::form::Form;

mod launch;
mod routing;
mod session;
#[cfg(test)]
mod props;
#[cfg(test)]
mod tests;

pub use launch::{SESSION_ENV, spawn};
use launch::{Launch, spawn_for};
use routing::{ask, form, notify, usable, watch};
pub use routing::SESSION;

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
    /// Where plan and full access are offered and what the session returns to.
    pub home: Home,
}

/// The modes a session opens with or may switch to: `main` or a Worker's is applied at once, `plan` stands in for a missing `plan` mode, `full` lists full access modes in order, and `away` is what a resumed session held before Ely first switched it.
#[derive(Debug, Clone, Copy, Default)]
pub struct Modes<'a> {
    pub main: Option<&'a str>,
    pub plan: Option<&'a str>,
    pub full: &'a [&'a str],
    pub away: &'a [Away],
}

/// A mode and whether the agent offers it as a session mode or a config option.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Switch {
    pub mode: String,
    via: Via,
}

impl Switch {
    /// True when both are set in the same place, so setting one takes the other's.
    pub fn replaces(&self, other: &Switch) -> bool {
        self.via == other.via
    }
}

/// The mode one place held before Ely first switched the session, and whether Ely has switched that place since.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Away {
    #[serde(flatten)]
    pub back: Switch,
    pub switched: bool,
}

/// The modes for plan and full access if offered, the session mode to return to, the declared main mode where it was applied, and the parts of `Modes::away` that still hold.
#[derive(Debug, Clone, Default)]
pub struct Home {
    pub plan: Option<Switch>,
    pub full: Option<Switch>,
    pub mode: Option<String>,
    pub main: Option<Switch>,
    pub away: Vec<Away>,
}

impl Home {
    /// What brings the session back in each place it has a mode; an option's value is the one in the latest `options`.
    pub fn backs(&self, options: &[SessionConfigOption]) -> Vec<Switch> {
        let session = self.mode.clone().map(|mode| Switch { mode, via: Via::SessionMode });
        let option = event::option(options, SessionConfigOptionCategory::Mode).and_then(|o| Some(Switch { mode: event::current(o)?, via: Via::Config(o.id.to_string()) }));
        session.into_iter().chain(option).collect()
    }
}

#[derive(Debug)]
pub struct Turn {
    pub stop_reason: StopReason,
    pub usage: Option<Usage>,
    /// The agent asked to leave plan mode during the prompt and was refused.
    pub left_plan: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// session/load is in flight; updates are replayed history.
    Loading,
    /// The agent answered; the Worker mode is not applied yet.
    Preparing,
    Ready,
    /// The agent left the Worker mode after confirming it; a Preparing session never becomes Ready.
    ModeLost,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Via {
    SessionMode,
    Config(String),
}

/// The Worker mode a read-only session must keep, the Mode-category option of the session's opening list (callers may not change it), and whether that list offered the mode in it.
#[derive(Debug, Clone)]
struct Worker {
    mode: String,
    option: Option<String>,
    track: bool,
}

static ROUTE_EPOCH: AtomicU64 = AtomicU64::new(1);
/// The session mode id the `plan` permission mode switches to.
pub const PLAN: &str = "plan";

/// Hands an answer to the connection; fails once the connection can no longer send.
type Answer = Box<dyn FnOnce(RequestPermissionResponse) -> Result<(), agent_client_protocol::Error> + Send>;
/// `Answer` for a form; an error tells the agent the user never saw it.
type FormAnswer = Box<dyn FnOnce(Result<CreateElicitationResponse, agent_client_protocol::Error>) -> Result<(), agent_client_protocol::Error> + Send>;

enum Reply {
    /// With the allow-once option `SESSION` stands for and what it then covers, when the request offers it.
    Permit(Answer, Option<(String, Cover)>),
    Form(Form, FormAnswer),
}

/// A forwarded request: its session, the option ids it takes, how its answer is sent, and what tells `watch` it ended.
struct Pending {
    session: String,
    options: Vec<String>,
    reply: Reply,
    _open: oneshot::Sender<()>,
}

type Asks = Arc<Mutex<HashMap<String, Pending>>>;

struct Route {
    epoch: u64,
    policy: Policy,
    /// What the user allowed for the rest of the session.
    allowed: Vec<Cover>,
    stage: Stage,
    /// The folder the session works in, once it is open.
    dir: Option<std::path::PathBuf>,
    worker: Option<Worker>,
    /// In plan mode the agent asked to switch modes during the current prompt and was refused.
    left_plan: bool,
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
            (Event::Usage { .. } | Event::Commands(_) | Event::Permission(_) | Event::Withdrawn(_), Some(meta)) => meta,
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
        map.insert(id.to_owned(), Route { epoch, policy, allowed: Vec::new(), stage, dir: None, worker: None, left_plan: false });
        Some(Self { routes: routes.clone(), id: id.to_owned(), epoch, armed: true })
    }

    /// Notes the folder the session works in.
    fn at(self, dir: &std::path::Path) -> Self {
        if let Some(route) = lock(&self.routes).get_mut(&self.id).filter(|r| r.epoch == self.epoch) {
            route.dir = Some(dir.to_owned());
        }
        self
    }

    /// Marks the route Ready, or refuses when the Worker mode was lost while Preparing; the refused route goes with the claim.
    fn ready(mut self, worker: Option<Worker>) -> Result<(), AcpError> {
        let mut map = lock(&self.routes);
        match map.get_mut(&self.id).filter(|r| r.epoch == self.epoch) {
            Some(r) if r.stage == Stage::ModeLost => {
                drop(map);
                return Err(AcpError::ModeLost(self.id.clone()));
            }
            Some(r) => {
                r.stage = Stage::Ready;
                r.worker = worker;
            }
            None => {}
        }
        drop(map);
        self.armed = false;
        Ok(())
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

fn blocks(text: &str, parts: Vec<Part>) -> Vec<ContentBlock> {
    let parts = parts.into_iter().map(|p| match p {
        Part::Image { mime, data } => ContentBlock::Image(ImageContent::new(data, mime)),
        Part::Link { name, uri } => ContentBlock::ResourceLink(ResourceLink::new(name, uri)),
        Part::Text(text) => ContentBlock::Text(TextContent::new(text)),
    });
    std::iter::once(ContentBlock::Text(TextContent::new(text))).chain(parts).collect()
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

impl Connection {
    /// Spawns `command` plus `args`, initializes ACP, and forwards live events as (session id, event), or to the session's own receiver once `deliver` set one; both keep the agent's order relative to responses.
    pub async fn start(command: &[String], args: &[String], events: UnboundedSender<(String, Event)>) -> Result<Self, AcpError> {
        Self::start_for(None, false, command, args, events).await
    }

    /// `start` for an agent of the Ely session `session`, its main one or a `worker`.
    pub async fn start_for(session: Option<&str>, worker: bool, command: &[String], args: &[String], events: UnboundedSender<(String, Event)>) -> Result<Self, AcpError> {
        #[cfg(windows)]
        crate::job::contain().map_err(AcpError::ProcessGroup)?;
        let argv: Vec<String> = command.iter().chain(args).cloned().collect();
        let agent = spawn_for(session, worker, &argv)?;
        let routes: Routes = Arc::default();
        let sinks: Sinks = Arc::default();
        let asks: Asks = Arc::default();
        let (notify_routes, permit_routes, notify_sinks, permit_sinks, permit_asks, permit_events) = (routes.clone(), routes.clone(), sinks.clone(), sinks.clone(), asks.clone(), events.clone());
        let (form_sinks, form_asks) = (sinks.clone(), asks.clone());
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
                        notify(&notify_routes, &notify_sinks, &events, n);
                        Ok(())
                    },
                    agent_client_protocol::on_receive_notification!(),
                )
                .on_receive_request(
                    async move |request: RequestPermissionRequest, responder, cx| {
                        let gone = responder.cancellation();
                        let open = ask(&permit_routes, &permit_sinks, &permit_events, &permit_asks, &request, Box::new(move |response| responder.respond(response)))?;
                        open.map_or(Ok(()), |open| cx.spawn(watch(permit_sinks.clone(), permit_asks.clone(), gone, open)))
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .on_receive_request(
                    async move |request: CreateElicitationRequest, responder, cx| {
                        let gone = responder.cancellation();
                        let open = form(&form_sinks, &form_asks, &request, Box::new(move |response| responder.respond_with_result(response)))?;
                        open.map_or(Ok(()), |open| cx.spawn(watch(form_sinks.clone(), form_asks.clone(), gone, open)))
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .connect_with(Launch(agent), async move |cx: ConnectionTo<Agent>| {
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
            match &ended {
                Ok(()) => debug!("connection ended; session receivers and waiting permission requests dropped"),
                Err(e) => warn!(error = %e, "agent connection ended on its own; session receivers and waiting permission requests dropped"),
            }
            ended
        });
        let cx = match ready_rx.await {
            Ok(cx) => cx,
            Err(_) => {
                let ended = task.await.map_err(|e| AcpError::Agent(e.to_string()))?;
                return Err(ended.err().unwrap_or_else(|| AcpError::Agent("connection ended before ready".into())));
            }
        };
        let output = serde_json::Map::from_iter([("terminal_output_delta".to_owned(), serde_json::Value::Bool(true))]);
        let forms = (!worker).then(|| ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()));
        let client = ClientCapabilities::new().auth(AuthCapabilities::new().terminal(true)).elicitation(forms).meta(output);
        let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1).client_capabilities(client)).block_task().await.map_err(AcpError::from_acp)?;
        info!(agent = ?init.agent_info, load = init.agent_capabilities.load_session, fork = init.agent_capabilities.session_capabilities.fork.is_some(), "initialized");
        Ok(Self { cx, init, routes, sinks, asks, stop: Mutex::new(Some(stop)), task: Mutex::new(Some(task)) })
    }

    /// Sends the session's later events to `to` instead of the shared channel.
    pub fn deliver(&self, session: &str, to: UnboundedSender<Event>) {
        lock(&self.sinks).insert(session.to_owned(), Sink { events: to, meta: None });
    }

    /// Moves the session's events already on the shared channel to `to` (commands and usage to `meta` if set), then routes its later events the same way; the sinks lock keeps the agent's order.
    pub fn adopt(&self, session: &str, to: UnboundedSender<Event>, meta: Option<UnboundedSender<Event>>, shared: &mut UnboundedReceiver<(String, Event)>) {
        routing::adopt(&self.sinks, session, Sink { events: to, meta }, shared);
    }

    /// Stops delivering the session's events to its own receiver.
    pub fn undeliver(&self, session: &str) {
        lock(&self.sinks).remove(session);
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
        let (http, sse) = self.mcp();
        Caps { resume: self.can_load(), fork: self.can_fork(), image: prompt.image, resource: prompt.embedded_context, http: Some(http), sse: Some(sse), steer: Some(self.steers()), modes, auth }
    }

    /// Whether the agent takes MCP servers over http and over sse, from `initialize`.
    pub fn mcp(&self) -> (bool, bool) {
        let mcp = &self.init.agent_capabilities.mcp_capabilities;
        (mcp.http, mcp.sse)
    }

    /// The generation of the session's current route.
    fn epoch(&self, session: &str) -> Option<u64> {
        lock(&self.routes).get(session).map(|r| r.epoch)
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

    /// Enqueues a prompt synchronously so callers holding a lock can order it against `cancel`, returning a receiver for the turn result.
    pub fn start_prompt(&self, session: &str, text: &str, parts: Vec<Part>) -> Result<oneshot::Receiver<Result<Turn, AcpError>>, AcpError> {
        usable(&self.routes, session, false)?;
        let request = PromptRequest::new(session.to_owned(), blocks(text, parts));
        let (tx, rx) = oneshot::channel();
        let sid = session.to_owned();
        if let Some(r) = lock(&self.routes).get_mut(session) {
            r.left_plan = false;
        }
        let routes = self.routes.clone();
        let handler = move |r: Result<<PromptRequest as JsonRpcRequest>::Response, agent_client_protocol::Error>| {
            let turn = r.map_err(AcpError::from_acp).map(|r| {
                let left_plan = lock(&routes).get(&sid).is_some_and(|r| r.left_plan);
                info!(session = %sid, stop = ?r.stop_reason, usage = ?r.usage, left_plan, "turn finished");
                Turn { stop_reason: r.stop_reason, usage: r.usage, left_plan }
            });
            if tx.send(turn).is_err() {
                debug!(session = %sid, "prompt response dropped by caller");
            }
            std::future::ready(Ok(()))
        };
        self.cx.prepare_request(request).on_receiving_result(handler).map_err(AcpError::from_acp)?;
        Ok(rx)
    }

    /// Whether the agent takes messages into a running prompt (`_session/steering`).
    pub fn steers(&self) -> bool {
        self.init.meta.as_ref().and_then(|m| m.get("steering")?.get("supported")?.as_bool()) == Some(true)
    }

    /// Offers `text` to the running prompt, enqueued synchronously as `start_prompt` is; `on` hears whether the agent took it, in the agent's order, and is dropped unheard when the connection ends.
    pub fn start_steer(&self, session: &str, text: &str, parts: Vec<Part>, on: impl FnOnce(Result<bool, AcpError>) + Send + 'static) -> Result<(), AcpError> {
        usable(&self.routes, session, false)?;
        let params = serde_json::json!({ "sessionId": session, "prompt": blocks(text, parts), "_meta": { "steering": { "idleBehavior": "promptRequired" } } });
        let request = UntypedMessage { method: "_session/steering".to_owned(), params };
        let sid = session.to_owned();
        let handler = move |r: Result<serde_json::Value, agent_client_protocol::Error>| {
            info!(session = %sid, answer = ?r, "message offered to the running prompt");
            on(r.map(|r| r["outcome"] == "injected").map_err(AcpError::from_acp));
            std::future::ready(Ok(()))
        };
        self.cx.prepare_request(request).on_receiving_result(handler).map_err(AcpError::from_acp)?;
        Ok(())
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

    /// Answers the forwarded requests of `session` still waiting, or only request `only`, with Cancelled.
    pub fn drop_asks(&self, session: &str, only: Option<&str>) {
        let waiting: Vec<(String, Pending)> = {
            let mut asks = lock(&self.asks);
            let ids: Vec<String> = asks.iter().filter(|(id, p)| p.session == session && only.is_none_or(|o| o == id.as_str())).map(|(id, _)| id.clone()).collect();
            ids.into_iter().filter_map(|id| asks.remove(&id).map(|p| (id, p))).collect()
        };
        for (id, pending) in waiting {
            info!(%session, %id, "waiting permission request cancelled");
            if let Err(e) = pending.reply.cancel() {
                debug!(%session, %id, error = %e, "cancelled permission request already ended");
            }
        }
    }

    /// True while the agent still waits on this forwarded request.
    pub fn waits(&self, session: &str, id: &str) -> bool {
        lock(&self.asks).get(id).is_some_and(|p| p.session == session)
    }

    /// Sends one of the options of a forwarded request of `session`, a form's with `answers`, then runs `record` with the answers to keep, both while the request is held so a closing connection cannot clear it in between; an answer the connection cannot take is not recorded.
    pub fn permit<E>(&self, session: &str, id: &str, option: &str, answers: &[QuestionAnswer], record: impl FnOnce(Vec<QuestionAnswer>) -> Result<(), E>) -> Result<Result<(), E>, AcpError> {
        routing::permit(&self.routes, &self.asks, session, id, option, answers, record)
    }

    /// What the user has allowed for the rest of `session`.
    pub fn allowed(&self, session: &str) -> Vec<Cover> {
        lock(&self.routes).get(session).map(|r| r.allowed.clone()).unwrap_or_default()
    }

    /// Changes how the session's later permission requests are answered, what `allowed` covers without asking.
    pub fn set_policy(&self, session: &str, policy: Policy, allowed: &[Cover]) {
        match lock(&self.routes).get_mut(session) {
            Some(r) => {
                if r.policy != policy {
                    info!(%session, from = ?r.policy, to = ?policy, "permission policy set");
                }
                (r.policy, r.allowed) = (policy, allowed.to_vec());
            }
            None => warn!(%session, ?policy, "permission policy for an unrouted session"),
        }
    }

    /// Signs in with `method`; the agent may wait for the user to finish in a browser.
    pub async fn authenticate(&self, method: &str) -> Result<(), AcpError> {
        self.cx.send_request(AuthenticateRequest::new(method.to_owned())).block_task().await.map_err(AcpError::from_acp)?;
        Ok(())
    }

    /// Starts ending the connection: requests still waiting fail, the agent gets stdin EOF, then is terminated if it lingers.
    pub fn stop(&self) {
        if let Some(stop) = lock(&self.stop).take()
            && stop.send(()).is_err()
        {
            debug!("connection already ended");
        }
    }

    /// Whether the connection has ended: the agent exited or closed its pipes, or `close` ran.
    pub fn ended(&self) -> bool {
        lock(&self.task).as_ref().is_none_or(JoinHandle::is_finished)
    }

    /// Stops the connection and waits for the agent to exit; a second call returns at once.
    pub async fn close(&self) -> Result<(), AcpError> {
        self.stop();
        let task = lock(&self.task).take();
        match task {
            Some(task) => task.await.map_err(|e| AcpError::Agent(e.to_string()))?,
            None => Ok(()),
        }
    }
}

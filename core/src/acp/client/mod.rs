use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    AuthCapabilities, AuthMethod, AuthenticateRequest, CancelNotification, ClientCapabilities, ContentBlock, ImageContent, InitializeRequest, InitializeResponse, PromptRequest, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, ResourceLink, SelectedPermissionOutcome, SessionConfigOption, SessionNotification, SessionUpdate, StopReason, TextContent, Usage,
};
use agent_client_protocol::{Agent, Client, JsonRpcRequest};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};

use super::event::{self, AcpError, Auth, Caps, Choice, Event, Part, Terminal};

mod launch;
mod routing;
mod session;
#[cfg(test)]
mod tests;

pub use launch::spawn;
use routing::{Reply, ask, cancelled, drift, route, usable};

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

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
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

    /// Answers a forwarded permission request of `session` with one of the agent's options, running `record` while it is held so a closing connection cannot clear it in between; sends nothing if `record` fails.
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

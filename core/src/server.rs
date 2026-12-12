//! The loopback HTTP surface, every route behind the local token: the machine directory, the tunnel to this machine's protocol, and `ely ask` and `ely wait`.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use anyhow::Context;
use tracing::{debug, error, info, warn};

use crate::acp::{AcpError, Choice};
use crate::ask::{AskReply, AskRequest, TasksReply, TasksRequest, WaitRequest};
use crate::agents::{self, AgentError, Catalog, Decl, Found, Settings};
use crate::check::{self, Outcome};
use crate::dirs;
use crate::files::{self, FilesError};
use crate::protocol::{AgentChange, AgentInfo, Agents, Call, Create, ErrorKind, Failure, FileText, Frame, LOCAL, Machine, Reply, Request, ThreadRead, VERSION};
use crate::remote::{MAX_WS_BYTES, Remote, RemoteError, relay, sanitize_peers, valid_machine_id};
use crate::session::{New, Note, SessionError, Sessions, Swarm};
use crate::workflow::{self, WorkflowError};
use crate::{home, text};
use crate::store::{self, Event};

const PAGE: usize = 200;
/// Serialized byte cap for one reply frame (and one thread.read page), half the 8 MiB message limit of NSH's WebSocket.
pub(crate) const PAGE_BYTES: usize = 4 << 20;
/// Room a reply frame keeps for its envelope around the result.
pub(crate) const ENVELOPE: usize = 256;
/// Pushes held while a read runs; more means the frontend is not keeping up, as with a lagging receiver.
const HELD: usize = 4096;

/// The session and thread whose new events a connection receives.
type Watch = Option<(String, String)>;

/// A model list with the declaration and installed CLI it was read from.
type Cached = (Decl, Found, Vec<Choice>);

/// A thread.read running on the blocking pool, and the watch to put back if it fails.
struct Reading {
    id: u64,
    previous: Watch,
    task: JoinHandle<Result<Vec<Event>, Failure>>,
}

struct RemoteSlot {
    epoch: u64,
    dir_seq: u64,
    known_seq: u64,
    backend: Option<Arc<dyn Remote>>,
    known: Vec<Machine>,
}

pub struct Core {
    home: PathBuf,
    dir: PathBuf,
    token: String,
    name: String,
    /// The PATH agents are looked up on.
    path: OsString,
    sessions: Arc<Sessions>,
    settings: tokio::sync::Mutex<Settings>,
    /// Model lists read by `agents.list` with the declaration and installed CLI they came from, checked when a model is turned on.
    catalogs: Mutex<HashMap<String, Cached>>,
    /// Added agents whose self-check is running, with the number of that run; only that run may store results.
    checking: Mutex<HashMap<String, u64>>,
    runs: AtomicU64,
    /// Active remote backend (Cloudflare or Tailscale) and its last known peer list.
    remote: Mutex<RemoteSlot>,
    /// Epoch signal notified whenever `set_remote` swaps or clears the remote backend so active tunnels close.
    remote_epoch: watch::Sender<u64>,
}

impl Core {
    /// Loads agent settings and sessions from the data directory; catalogs are read with `home` as working directory, agents found on `path`.
    pub fn open(home: &Path, dir: &Path, token: String, path: OsString) -> anyhow::Result<Arc<Self>> {
        let settings = Settings::load(dir)?;
        let sessions = Sessions::open(&dir.join("sessions"), settings.clone())?;
        let name = gethostname::gethostname().to_string_lossy().into_owned();
        let (remote_epoch, _) = watch::channel(0u64);
        Ok(Arc::new(Self {
            home: home.to_owned(),
            dir: dir.to_owned(),
            token,
            name,
            path,
            sessions,
            settings: tokio::sync::Mutex::new(settings),
            catalogs: Mutex::default(),
            checking: Mutex::default(),
            runs: AtomicU64::new(0),
            remote: Mutex::new(RemoteSlot { epoch: 0, dir_seq: 0, known_seq: 0, backend: None, known: Vec::new() }),
            remote_epoch,
        }))
    }

    /// Installs or clears the remote backend used to list and tunnel to other machines; active remote tunnels close immediately.
    pub fn set_remote(&self, backend: Option<Arc<dyn Remote>>) {
        let mut slot = lock(&self.remote);
        slot.epoch += 1;
        slot.dir_seq = 0;
        slot.known_seq = 0;
        slot.backend = backend;
        slot.known.clear();
        self.remote_epoch.send_replace(slot.epoch);
    }

    /// Logs which agents are installed.
    pub async fn scan(self: Arc<Self>) {
        let decls = self.settings.lock().await.decls();
        if let Err(e) = agents::scan(&decls, &self.path).await {
            error!("agent scan: {e}");
        }
    }

    fn machine(&self) -> Machine {
        Machine { id: LOCAL.to_owned(), name: self.name.clone(), online: true }
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        let given = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
        given.is_some_and(|g| same(g.as_bytes(), self.token.as_bytes()))
    }

    async fn call(self: &Arc<Self>, call: Call) -> Result<Reply, Failure> {
        match call {
            Call::SessionsList => Ok(Reply::SessionsList(self.sessions.list())),
            Call::SessionCreate(c) => {
                let (sessions, new) = (self.sessions.clone(), self.new_session(c).await?);
                Ok(Reply::SessionCreate(Box::new(blocking("session.create", move || sessions.create(new).map_err(Failure::from)).await?)))
            }
            Call::SessionSend(s) => {
                self.sessions.send(&s.session, s.text)?;
                Ok(Reply::SessionSend)
            }
            Call::SessionStop(t) => {
                self.sessions.stop(&t.session).await?;
                Ok(Reply::SessionStop)
            }
            Call::SessionGoal(g) => {
                self.sessions.set_goal(&g.session, g.on)?;
                Ok(Reply::SessionGoal)
            }
            Call::DirsList(d) => blocking("dirs.list", move || dirs::list(d.path.as_deref())).await.map(Reply::DirsList),
            Call::SessionDelete(t) => {
                self.sessions.delete(&t.session).await?;
                Ok(Reply::SessionDelete)
            }
            Call::ThreadRead(_) => unreachable!("thread.read is answered in order on its connection"),
            Call::AgentsList(a) => self.agents(a.catalog).await.map(Reply::AgentsList),
            Call::AgentsUpdate(change) => self.update(change).await.map(|()| Reply::AgentsUpdate),
            Call::FilesTree(t) => {
                let (dir, base) = self.sessions.files(&t.session)?;
                blocking("files.tree", move || files::tree(&dir, base.as_deref()).map_err(Failure::from)).await.map(Reply::FilesTree)
            }
            Call::FilesRead(f) => {
                let (dir, _) = self.sessions.files(&f.session)?;
                blocking("files.read", move || files::read(&dir, &f.path).map_err(Failure::from)).await.map(|text| Reply::FilesRead(FileText { text }))
            }
            Call::FilesDiff(t) => {
                let (dir, base) = self.sessions.files(&t.session)?;
                blocking("files.diff", move || files::diff(&dir, base.as_deref()).map_err(Failure::from)).await.map(|text| Reply::FilesDiff(FileText { text }))
            }
            Call::FollowupAsk(f) => Ok(Reply::FollowupAsk(self.sessions.followup(&f.session, f.question, f.earlier).await?)),
            Call::WorkflowsList => {
                let _settings = self.settings.lock().await;
                let dir = self.workflows();
                blocking("workflows.list", move || workflow::list(&dir).map_err(Failure::from)).await.map(Reply::WorkflowsList)
            }
            Call::WorkflowsSave(w) => {
                let settings = self.settings.lock().await;
                let dir = self.workflows();
                if w.default_only == Some(true) {
                    if !w.workflow.default {
                        return Err(failure(ErrorKind::BadRequest, "default_only requires workflow.default = true".to_owned()));
                    }
                    let name = w.workflow.name;
                    blocking("workflows.save", move || workflow::set_default(&dir, &name).map_err(Failure::from)).await?;
                    return Ok(Reply::WorkflowsSave);
                }
                if w.workflow.name != workflow::BUILTIN {
                    workflow::check_agents(&w.workflow, &settings)?;
                    for r in &w.workflow.roles {
                        settings.usable(&r.agent, r.model.as_deref())?;
                    }
                }
                blocking("workflows.save", move || workflow::save(&dir, w.previous.as_deref(), w.workflow).map_err(Failure::from)).await?;
                Ok(Reply::WorkflowsSave)
            }
            Call::WorkflowsDelete(n) => {
                let _settings = self.settings.lock().await;
                let dir = self.workflows();
                blocking("workflows.delete", move || workflow::delete(&dir, &n.name).map_err(Failure::from)).await?;
                Ok(Reply::WorkflowsDelete)
            }
            c @ (Call::LinkGet | Call::LinkSet(_)) => Err(failure(ErrorKind::Unavailable, format!("{} is not available in this version", c.method()))),
        }
    }

    fn workflows(&self) -> PathBuf {
        self.dir.join("workflows")
    }

    /// The agent's session, or a Swarm session whose main role picks agent, model and level; every role must be usable now. Holds the settings lock, so workflow saves wait.
    async fn new_session(&self, c: Create) -> Result<New, Failure> {
        if c.text.split_whitespace().next().is_none() {
            return Err(failure(ErrorKind::BadRequest, "session.create needs a first message with text".to_owned()));
        }
        let settings = self.settings.lock().await;
        match (c.agent, c.workflow) {
            (Some(agent), None) => {
                settings.usable(&agent, c.model.as_deref())?;
                Ok(New { dir: c.dir, agent, model: c.model, level: c.level, text: c.text, swarm: None, goal: c.goal })
            }
            (None, Some(name)) if c.model.is_none() && c.level.is_none() => {
                let w = workflow::get(&self.workflows(), &name)?;
                workflow::check_agents(&w, &settings)?;
                for r in &w.roles {
                    settings.usable(&r.agent, r.model.as_deref())?;
                }
                let (main, workers): (Vec<_>, Vec<_>) = w.roles.into_iter().partition(|r| r.name == workflow::MAIN);
                let main = main.into_iter().next().ok_or_else(|| failure(ErrorKind::Invalid, format!("workflow {name} has no main role")))?;
                let swarm = Swarm { workflow: w.name, workers, prompt: w.prompt };
                Ok(New { dir: c.dir, agent: main.agent, model: main.model, level: main.level, text: c.text, swarm: Some(swarm), goal: c.goal })
            }
            _ => Err(failure(ErrorKind::BadRequest, "session.create takes an agent with an optional model and level, or a workflow alone".to_owned())),
        }
    }

    /// Checks the request, moves the watch to its thread first so no new event falls between, and reads the page on the blocking pool.
    fn begin(&self, id: u64, r: ThreadRead, watch: &mut Watch) -> Result<Reading, Failure> {
        let (after, before) = (r.after, r.before);
        if after.is_some() && before.is_some() {
            return Err(failure(ErrorKind::BadRequest, "thread.read takes after or before, not both".to_owned()));
        }
        let path = self.sessions.thread_path(&r.session, &r.thread)?;
        let previous = watch.replace((r.session, r.thread));
        let task = tokio::task::spawn_blocking(move || {
            let page = match after {
                Some(after) => store::read(&path, after, PAGE).and_then(|events| fit(events, true)),
                None => store::read_before(&path, before, PAGE).and_then(|events| fit(events, false)),
            };
            page.map_err(Failure::from)
        });
        Ok(Reading { id, previous, task })
    }

    /// Scans PATH on every call, as the settings page lists agents when it opens.
    async fn agents(&self, catalog: Option<String>) -> Result<Agents, Failure> {
        let (settings, checking) = {
            let settings = self.settings.lock().await;
            (settings.clone(), lock(&self.checking).clone())
        };
        let decls = settings.decls();
        let found = agents::scan(&decls, &self.path).await?;
        let catalog = match catalog {
            Some(id) => Some(self.catalog(&settings, &id).await?),
            None => None,
        };
        let builtin: Vec<String> = agents::builtin().into_iter().map(|d| d.id).collect();
        let agents = decls
            .into_iter()
            .map(|decl| AgentInfo {
                builtin: builtin.contains(&decl.id),
                found: found.iter().find(|f| f.id == decl.id).cloned(),
                enabled: settings.agents.get(&decl.id).cloned().unwrap_or_default(),
                checks: settings.checks(&decl.id),
                fit: settings.fit(&decl.id),
                checking: checking.contains_key(&decl.id),
                decl,
            })
            .collect();
        Ok(Agents { agents, catalog })
    }

    async fn catalog(&self, settings: &Settings, id: &str) -> Result<Catalog, Failure> {
        let decl = settings.decls().into_iter().find(|d| d.id == id).ok_or_else(|| AgentError::Unknown(id.to_owned()))?;
        let found = self.installed(&decl).await?;
        let catalog = agents::catalog(&decl, &self.home).await?;
        lock(&self.catalogs).insert(id.to_owned(), (decl, found, catalog.models.clone()));
        Ok(catalog)
    }

    /// Where the agent's CLI is now and its version, so a cached catalog of an upgraded CLI is read again.
    async fn installed(&self, decl: &Decl) -> Result<Found, Failure> {
        let found = agents::scan(std::slice::from_ref(decl), &self.path).await?;
        found.into_iter().next().ok_or_else(|| AgentError::NotInstalled(decl.id.clone()).into())
    }

    /// Applies one change to a copy, saves it, then hands the declarations to the sessions; an added agent gets a self-check.
    async fn update(self: &Arc<Self>, change: AgentChange) -> Result<(), Failure> {
        let mut settings = self.settings.lock().await;
        let mut next = settings.clone();
        let (mut added, mut removed) = (None, None);
        match change {
            AgentChange::Add { decl } => {
                next.add_custom(decl.clone())?;
                added = Some(decl);
            }
            AgentChange::Remove { id } => {
                next.remove_custom(&id)?;
                removed = Some(id);
            }
            AgentChange::Enable { id, on } => {
                let decls: Vec<_> = next.decls().into_iter().filter(|d| on && d.id == id).collect();
                let found = agents::scan(&decls, &self.path).await?;
                next.set_agent(&id, on, &found)?;
            }
            AgentChange::Model { agent, model, on } => {
                let enabled = next.agents.get(&agent).is_some_and(|e| e.on);
                let is_manual = next.agents.get(&agent).is_some_and(|e| e.manual.iter().any(|m| m == &model));
                let models = match next.decls().into_iter().find(|d| on && enabled && !is_manual && d.id == agent) {
                    None => Vec::new(),
                    Some(decl) => {
                        let found = self.installed(&decl).await?;
                        let cached = lock(&self.catalogs).get(&agent).filter(|(d, f, _)| *d == decl && *f == found).map(|(_, _, m)| m.clone());
                        match cached {
                            Some(models) => models,
                            None => self.catalog(&next, &agent).await?.models,
                        }
                    }
                };
                next.set_model(&agent, &model, on, &models)?;
            }
            AgentChange::AddModel { agent, model } => next.add_model(&agent, &model)?,
        }
        next.save(&self.dir)?;
        self.sessions.set_settings(next.clone());
        *settings = next;
        if let Some(id) = removed {
            lock(&self.catalogs).remove(&id);
            lock(&self.checking).remove(&id);
        }
        if let Some(decl) = added {
            self.start_check(decl);
        }
        Ok(())
    }

    /// Listens on a loopback port, names it with the token in `<dir>/core.json`, then continues the Goal sessions the last Core left running, so their `ely tasks` reaches this Core.
    pub async fn listen(&self, dir: &Path) -> anyhow::Result<TcpListener> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.context(text::ERR_LISTEN)?;
        let addr = listener.local_addr().context(text::ERR_LISTEN)?;
        let file = home::write_core_file(dir, addr.port(), &self.token)?;
        info!(%addr, file = %file.display(), "listening");
        self.sessions.resume();
        Ok(listener)
    }

    /// Checks every added agent that has no results, as after a Core restart during its check.
    pub async fn resume_checks(self: &Arc<Self>) {
        let settings = self.settings.lock().await;
        for decl in settings.custom.iter().filter(|d| !settings.checks.contains_key(&d.id)) {
            info!(agent = %decl.id, "added agent has no self-check results; checking");
            self.start_check(decl.clone());
        }
    }

    /// Call with the settings lock held, so a listing sees the run as soon as the agent.
    fn start_check(self: &Arc<Self>, decl: Decl) {
        let run = self.runs.fetch_add(1, Ordering::Relaxed);
        lock(&self.checking).insert(decl.id.clone(), run);
        tokio::spawn(self.clone().check(decl, run));
    }

    /// Runs the self-check of an added agent in a fresh directory; only the current run of that agent stores results, and it clears the running flag under the settings lock, so a listing sees the flag or the results.
    async fn check(self: Arc<Self>, decl: Decl, run: u64) {
        let checks = match check::workdir(&self.dir, &decl.id) {
            Ok(dir) => {
                let checks = check::run(&decl, &dir).await;
                check::remove(&dir);
                checks
            }
            Err(e) => {
                error!(agent = %decl.id, error = %format!("{e:#}"), "cannot create the check directory");
                check::ITEMS.into_iter().map(|i| (i, Outcome::Fail { detail: format!("{e:#}") })).collect()
            }
        };
        let mut settings = self.settings.lock().await;
        if lock(&self.checking).get(&decl.id) != Some(&run) {
            info!(agent = %decl.id, run, "agent removed or added again during its self-check; results dropped");
            return;
        }
        lock(&self.checking).remove(&decl.id);
        let mut next = settings.clone();
        if next.set_checks(&decl, checks) {
            match next.save(&self.dir) {
                Ok(()) => info!(agent = %decl.id, fit = ?next.fit(&decl.id), "self-check stored"),
                Err(e) => error!(agent = %decl.id, error = %format!("{e:#}"), "self-check kept in memory only; the next Core start checks again"),
            }
            self.sessions.set_settings(next.clone());
            *settings = next;
        } else {
            error!(agent = %decl.id, run, "self-check run is current but its declaration is gone");
        }
    }
}

/// Serves until the listener fails.
pub async fn serve(listener: TcpListener, core: Arc<Core>) -> std::io::Result<()> {
    let app = Router::new()
        .route("/api/machines", get(machines))
        .route("/api/m/{id}", get(tunnel))
        .route("/api/ask", post(ask))
        .route("/api/wait", post(wait))
        .route("/api/tasks", post(tasks))
        .with_state(core)
        .into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app).await
}

async fn machines(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "machine directory refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut list = vec![core.machine()];
    let (epoch, seq, backend) = {
        let mut slot = lock(&core.remote);
        slot.dir_seq += 1;
        (slot.epoch, slot.dir_seq, slot.backend.clone())
    };
    if let Some(remote) = backend {
        match remote.machines().await {
            Ok(peers) => {
                let clean = sanitize_peers(peers, None);
                let mut slot = lock(&core.remote);
                if slot.epoch == epoch {
                    if seq >= slot.known_seq {
                        slot.known_seq = seq;
                        slot.known = clean.clone();
                    }
                    list.extend(slot.known.iter().cloned());
                }
            }
            Err(e) => {
                warn!(%peer, error = %e, "remote machine directory failed");
                let mut slot = lock(&core.remote);
                if slot.epoch == epoch {
                    if seq >= slot.known_seq {
                        slot.known_seq = seq;
                        for m in &mut slot.known {
                            m.online = false;
                        }
                    }
                    list.extend(slot.known.iter().cloned());
                }
            }
        }
    }
    Json(list).into_response()
}

async fn tunnel(
    State(core): State<Arc<Core>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    UrlPath(id): UrlPath<String>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "tunnel refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if id == LOCAL {
        return upgrade.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| connection(core, socket, peer));
    }
    if !valid_machine_id(&id) {
        warn!(%peer, machine = %id, "tunnel refused: invalid machine id");
        return StatusCode::BAD_REQUEST.into_response();
    }
    let (epoch, backend) = {
        let slot = lock(&core.remote);
        (slot.epoch, slot.backend.clone())
    };
    let Some(remote) = backend else {
        warn!(%peer, machine = %id, "tunnel refused: unknown machine");
        return StatusCode::NOT_FOUND.into_response();
    };
    let upstream = match remote.tunnel(&id).await {
        Ok(stream) => stream,
        Err(RemoteError::NotFound(m)) => {
            warn!(%peer, machine = %id, detail = %m, "remote tunnel not found");
            return StatusCode::NOT_FOUND.into_response();
        }
        Err(RemoteError::Offline(m)) => {
            warn!(%peer, machine = %id, detail = %m, "remote machine offline");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        Err(RemoteError::InvalidId(m)) => {
            warn!(%peer, machine = %id, detail = %m, "remote tunnel invalid id");
            return StatusCode::BAD_REQUEST.into_response();
        }
        Err(e @ (RemoteError::Unauthorized(_) | RemoteError::Upstream(_))) => {
            warn!(%peer, machine = %id, error = %e, "remote tunnel dial failed");
            return StatusCode::BAD_GATEWAY.into_response();
        }
    };
    let mut epoch_rx = core.remote_epoch.subscribe();
    if *epoch_rx.borrow_and_update() != epoch {
        warn!(%peer, machine = %id, "remote backend changed while dialing tunnel");
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    upgrade.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| relay(socket, upstream, id, peer, epoch_rx))
}

async fn ask(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, Json(r): Json<AskRequest>) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "ask refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    info!(%peer, role = %r.role, ticket = %r.ticket, cwd = %r.cwd.display(), "ely ask");
    Json(AskReply::from(core.sessions.ask(&r.cwd, &r.role, &r.ticket, r.message))).into_response()
}

async fn wait(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, Json(r): Json<WaitRequest>) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "wait refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    info!(%peer, ticket = %r.ticket, ms = r.ms, "ely wait");
    Json(AskReply::from(core.sessions.wait(&r.ticket, Duration::from_millis(r.ms)).await)).into_response()
}

async fn tasks(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, Json(r): Json<TasksRequest>) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "tasks refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    info!(%peer, path = %r.path.display(), cwd = %r.cwd.display(), "ely tasks");
    let sessions = core.sessions.clone();
    let reply = tokio::task::spawn_blocking(move || sessions.register(&r.cwd, &r.path)).await;
    let reply = match reply {
        Ok(Ok((path, p))) => TasksReply::Registered { path, open: p.open, done: p.done, failed: p.failed },
        Ok(Err(e)) => TasksReply::Error(e.to_string()),
        Err(e) => TasksReply::Error(format!("ely tasks task failed: {e}")),
    };
    Json(reply).into_response()
}

/// Runs thread.read one at a time in order, since each moves the watch, and holds pushes until its reply is out; every other request runs in its own task so a slow stop holds up nothing.
async fn connection(core: Arc<Core>, mut socket: WebSocket, peer: SocketAddr) {
    info!(%peer, "frontend connected");
    let mut notes = core.sessions.subscribe();
    let mut watch: Watch = None;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut out = vec![Frame::Hello { version: VERSION }];
    let (mut reads, mut reading, mut held) = (VecDeque::new(), None::<Reading>, Vec::new());
    'connection: loop {
        for frame in out.drain(..) {
            let text = match encode(&frame) {
                Ok(text) => text,
                Err(e) => {
                    error!(%peer, error = %e, "cannot encode frame; closing");
                    break 'connection;
                }
            };
            if let Err(e) = socket.send(Message::Text(text.into())).await {
                debug!(%peer, error = %e, "send failed");
                break 'connection;
            }
        }
        if reading.is_none()
            && let Some((id, r)) = reads.pop_front()
        {
            match core.begin(id, r, &mut watch) {
                Ok(started) => reading = Some(started),
                Err(error) => {
                    out.push(answer(id, "thread.read", Err(error)));
                    continue;
                }
            }
        }
        tokio::select! {
            message = socket.recv() => match message {
                Some(Ok(Message::Text(text))) => match parse(text.as_str()) {
                    Err((id, error)) => out.push(fail(id, error)),
                    Ok(Request { id, call: Call::ThreadRead(r) }) => reads.push_back((id, r)),
                    Ok(Request { id, call }) => {
                        let (core, tx) = (core.clone(), tx.clone());
                        tokio::spawn(async move {
                            let method = call.method();
                            if tx.send(answer(id, method, core.call(call).await)).is_err() {
                                debug!(id, method, "reply dropped: connection closed");
                            }
                        });
                    }
                },
                Some(Ok(Message::Binary(_))) => out.push(Frame::Fail { id: 0, error: failure(ErrorKind::BadRequest, "frames are JSON text".to_owned()) }),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(e)) => {
                    debug!(%peer, error = %e, "receive failed");
                    break;
                }
            },
            Some(frame) = rx.recv() => out.push(frame),
            done = async {
                match reading.as_mut() {
                    Some(r) => (&mut r.task).await,
                    None => std::future::pending().await,
                }
            }, if reading.is_some() => {
                let Some(Reading { id, previous, .. }) = reading.take() else { continue };
                let page = done.unwrap_or_else(|e| Err(failure(ErrorKind::Store, format!("thread read task failed: {e}"))));
                if page.is_err() {
                    watch = previous;
                }
                out.push(answer(id, "thread.read", page.map(Reply::ThreadRead)));
                out.extend(held.drain(..).filter_map(|note| push(note, watch.as_ref())));
            }
            note = notes.recv() => match note {
                Ok(note) if reading.is_some() => {
                    if held.len() == HELD {
                        warn!(%peer, held = HELD, "pushes piled up behind a thread read; closing so the frontend reconnects and reads again");
                        break;
                    }
                    held.push(note);
                }
                Ok(note) => out.extend(push(note, watch.as_ref())),
                Err(RecvError::Lagged(n)) => {
                    warn!(%peer, missed = n, "frontend fell behind the pushes; closing so it reconnects and reads again");
                    break;
                }
                Err(RecvError::Closed) => break,
            },
        }
    }
    info!(%peer, "frontend disconnected");
}

/// The request, or the id to answer and why the text is not one.
fn parse(text: &str) -> Result<Request, (u64, Failure)> {
    let value: Value = serde_json::from_str(text).map_err(|e| (0, failure(ErrorKind::BadRequest, e.to_string())))?;
    let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
    serde_json::from_value(value).map_err(|e| (id, failure(ErrorKind::BadRequest, e.to_string())))
}

fn answer(id: u64, method: &str, result: Result<Reply, Failure>) -> Frame {
    match result {
        Ok(reply) => {
            info!(id, method, "request served");
            Frame::Reply { id, reply }
        }
        Err(error) => {
            warn!(id, method, kind = ?error.kind, message = %error.message, "request failed");
            Frame::Fail { id, error }
        }
    }
}

fn fail(id: u64, error: Failure) -> Frame {
    warn!(id, kind = ?error.kind, message = %error.message, "request refused");
    Frame::Fail { id, error }
}

fn push(note: Note, watch: Option<&(String, String)>) -> Option<Frame> {
    match note {
        Note::Session { id, meta } => Some(Frame::Session { id, session: meta }),
        Note::Event { session, thread, event } => {
            let watched = matches!(watch, Some((s, t)) if *s == session && *t == thread);
            watched.then_some(Frame::Event { session, thread, event })
        }
    }
}

fn failure(kind: ErrorKind, message: String) -> Failure {
    Failure { kind, message }
}

impl From<SessionError> for Failure {
    fn from(e: SessionError) -> Self {
        let kind = match &e {
            SessionError::NotFound(_) => ErrorKind::SessionNotFound,
            SessionError::NoThread { .. } => ErrorKind::ThreadNotFound,
            SessionError::NotDir(_) => ErrorKind::NotDir,
            SessionError::UnknownAgent(_) => ErrorKind::UnknownAgent,
            SessionError::DirBusy { .. } => ErrorKind::DirBusy,
            SessionError::Running(_) => ErrorKind::Running,
            SessionError::Files(f) => ErrorKind::from(f),
            SessionError::Agent(a) => ErrorKind::of(a).unwrap_or(ErrorKind::Store),
            SessionError::Store(_) => ErrorKind::Store,
        };
        failure(kind, e.to_string())
    }
}

impl From<WorkflowError> for Failure {
    fn from(e: WorkflowError) -> Self {
        let kind = match &e {
            WorkflowError::NotFound(_) => ErrorKind::WorkflowNotFound,
            WorkflowError::Builtin(_) => ErrorKind::Builtin,
            WorkflowError::Exists(_) => ErrorKind::Duplicate,
            WorkflowError::Invalid { .. } => ErrorKind::Invalid,
            WorkflowError::NotWorker { .. } => ErrorKind::NotWorker,
            WorkflowError::Io(_) => ErrorKind::Io,
        };
        failure(kind, e.to_string())
    }
}

impl From<FilesError> for Failure {
    fn from(e: FilesError) -> Self {
        failure(ErrorKind::from(&e), e.to_string())
    }
}

/// Runs a request's file or process work on the blocking pool; a panic there fails the request.
async fn blocking<T: Send + 'static>(method: &'static str, work: impl FnOnce() -> Result<T, Failure> + Send + 'static) -> Result<T, Failure> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|e| {
        error!(method, error = %e, "blocking task failed");
        Err(failure(ErrorKind::Io, format!("{method} task failed: {e}")))
    })
}

impl From<AgentError> for Failure {
    fn from(e: AgentError) -> Self {
        failure(ErrorKind::from(&e), e.to_string())
    }
}

impl From<AcpError> for Failure {
    fn from(e: AcpError) -> Self {
        failure(ErrorKind::from(&e), e.to_string())
    }
}

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        failure(ErrorKind::Store, format!("{e:#}"))
    }
}

/// Compares in time independent of where the first difference is.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Encodes a frame; any reply larger than `PAGE_BYTES` becomes `too_large` so the WebSocket stays open.
fn encode(frame: &Frame) -> Result<String, serde_json::Error> {
    let text = serde_json::to_string(frame)?;
    if let Frame::Reply { id, .. } = frame
        && text.len() > PAGE_BYTES
    {
        warn!(id, bytes = text.len(), limit = PAGE_BYTES, "reply exceeds frame limit");
        let fail = Frame::Fail { id: *id, error: failure(ErrorKind::TooLarge, format!("reply is {} bytes; the limit is {PAGE_BYTES}", text.len())) };
        return serde_json::to_string(&fail);
    }
    Ok(text)
}

/// Cuts a page to `PAGE_BYTES` of serialized events (leaving room for the reply envelope) from its oldest or newest end, keeping at least one.
fn fit(mut events: Vec<Event>, oldest: bool) -> anyhow::Result<Vec<Event>> {
    if !oldest {
        events.reverse();
    }
    let (mut total, mut keep) = (ENVELOPE, 0);
    for event in &events {
        total += serde_json::to_vec(event)?.len() + 1;
        if keep > 0 && total > PAGE_BYTES {
            break;
        }
        keep += 1;
    }
    events.truncate(keep);
    if !oldest {
        events.reverse();
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::FileEntry;
    use crate::store::Kind;

    #[test]
    fn fit_caps_a_page_by_bytes_and_keeps_one_oversized_event() {
        let big = |seq, mib: usize| Event { seq, at: 0, kind: Kind::Text { text: "x".repeat(mib * 512 * 1024) } };
        let seqs = |events: Vec<Event>| events.iter().map(|e| e.seq).collect::<Vec<_>>();
        let page = || (1..=4).map(|seq| big(seq, 3)).collect::<Vec<_>>();
        assert_eq!(seqs(fit(page(), true).unwrap()), [1, 2]);
        assert_eq!(seqs(fit(page(), false).unwrap()), [3, 4]);
        assert_eq!(seqs(fit(vec![big(7, 20)], true).unwrap()), [7]);
        assert_eq!(seqs(fit((1..=200).map(|seq| big(seq, 0)).collect(), true).unwrap()).len(), 200);
    }

    #[test]
    fn encode_turns_an_oversized_reply_into_too_large() {
        let entries: Vec<FileEntry> = (0..60_000)
            .map(|i| FileEntry { path: format!("dir/sub/{i:06}/{}", "a".repeat(64)), dir: false, changed: false })
            .collect();
        let frame = Frame::Reply { id: 9, reply: Reply::FilesTree(entries) };
        let encoded = encode(&frame).unwrap();
        assert!(encoded.len() <= PAGE_BYTES, "encoded fail must fit in the frame limit");
        let parsed: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!((&parsed["type"], &parsed["id"], &parsed["error"]["kind"]), (&serde_json::json!("fail"), &serde_json::json!(9), &serde_json::json!("too_large")));
    }

    #[test]
    fn concurrent_set_remote_never_desyncs_watch_epoch() {
        let dir = crate::repo_tmp("server-epoch");
        let core = Core::open(&dir, &dir, "tok".to_owned(), OsString::new()).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let (c1, c2, b1, b2) = (core.clone(), core.clone(), barrier.clone(), barrier.clone());
        let t1 = std::thread::spawn(move || {
            for _ in 0..6000 {
                b1.wait();
                c1.set_remote(None);
                b1.wait();
            }
        });
        let t2 = std::thread::spawn(move || {
            for _ in 0..6000 {
                b2.wait();
                c2.set_remote(None);
                b2.wait();
            }
        });
        for round in 0..6000 {
            barrier.wait();
            barrier.wait();
            let slot_epoch = lock(&core.remote).epoch;
            let watch_epoch = *core.remote_epoch.borrow();
            assert_eq!(watch_epoch, slot_epoch, "watch epoch desynced at round {round}");
        }
        t1.join().unwrap();
        t2.join().unwrap();
        drop(core);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

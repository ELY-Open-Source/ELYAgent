//! The loopback HTTP surface, every route behind the local token: the machine directory, the tunnel to this machine's protocol, and `ely ask` and `ely wait`.

use std::collections::HashMap;
use std::ffi::OsString;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use anyhow::Context;
use tracing::{error, info, warn};

use crate::ask::{AskReply, AskRequest, TasksReply, TasksRequest, WaitRequest};
use crate::acp::Connection;
use crate::agents::{self, AgentError, Decl, Settings};
use crate::agents_cache::{CatalogCache, ScanCache};
use crate::check::{self, Outcome};
use crate::dirs;
use crate::files;
use crate::git;
use crate::update;
use crate::link::{HelperStatus, LinkManager, TailscaleRuntime};
use crate::protocol::{AgentChange, AgentInfo, Agents, Call, Create, ErrorKind, Failure, FileText, GitAction, LOCAL, Machine, Reply, ThreadRead, fit_page};
use crate::remote::{MAX_WS_BYTES, Remote, RemoteError, relay, sanitize_peers, valid_machine_id};
use crate::session::{New, Sessions, Swarm};
use crate::workflow;
use crate::{home, text};
use crate::store::{self, Event};

mod conn;
pub(crate) use conn::serve_tunnel;
use conn::{Peer, connection, run_connection};

const PAGE: usize = 200;
/// Serialized byte cap for one reply frame (and one thread.read page), half the 8 MiB message limit of NSH's WebSocket.
pub(crate) const PAGE_BYTES: usize = 4 << 20;
/// Room a reply frame keeps for its envelope around the result.
pub(crate) const ENVELOPE: usize = 256;

/// The session and thread whose new events a connection receives.
type Watch = Option<(String, String)>;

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
    /// In-memory PATH scan cache with single-flight deduplication.
    scan_cache: Arc<ScanCache>,
    /// In-memory and disk-persisted (`catalog-cache.json`) ACP model/level cache.
    catalog_cache: Arc<CatalogCache>,
    /// Added agents whose self-check is running, with the number of that run; only that run may store results.
    checking: Mutex<HashMap<String, u64>>,
    runs: AtomicU64,
    /// Active remote backend (Cloudflare or Tailscale) and its last known peer list.
    remote: Mutex<RemoteSlot>,
    /// Epoch signal notified whenever `set_remote` swaps or clears the remote backend so active tunnels close.
    remote_epoch: watch::Sender<u64>,
    /// Loopback HTTP port assigned by `Core::listen` (0 before listen).
    listen_port: AtomicU16,
    /// Persisted remote link credentials and active uplink supervisor.
    link: LinkManager,
    /// Notified by `POST /api/quit`: `ely up` stops as on ctrl-c.
    quit: tokio::sync::Notify,
}

impl Core {
    /// Loads agent settings and sessions from the data directory; catalogs are read with `home` as working directory, agents found on `path`.
    pub fn open(home: &Path, dir: &Path, token: String, path: OsString) -> anyhow::Result<Arc<Self>> {
        let settings = Settings::load(dir)?;
        let sessions = Sessions::open(&dir.join("sessions"), settings.clone())?;
        let scan_cache = Arc::new(ScanCache::new());
        let catalog_cache = CatalogCache::load(dir);
        sessions.set_caches(path.clone(), scan_cache.clone(), catalog_cache.clone());
        let link = LinkManager::open(dir)?;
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
            scan_cache,
            catalog_cache,
            checking: Mutex::default(),
            runs: AtomicU64::new(0),
            remote: Mutex::new(RemoteSlot { epoch: 0, dir_seq: 0, known_seq: 0, backend: None, known: Vec::new() }),
            remote_epoch,
            listen_port: AtomicU16::new(0),
            link,
            quit: tokio::sync::Notify::new(),
        }))
    }

    /// Resolves once `POST /api/quit` asked this Core to stop.
    pub async fn quitting(&self) {
        self.quit.notified().await
    }

    pub fn machine_name(&self) -> &str {
        &self.name
    }

    pub(crate) fn listen_port(&self) -> u16 {
        self.listen_port.load(Ordering::Acquire)
    }

    /// Starts the persisted remote link (if configured) by installing its remote backend and launching its supervisor.
    pub fn start_link(self: &Arc<Self>) {
        self.link.start(self, &self.dir, &self.name);
    }

    /// Stops any active remote uplink or tailnet helper cleanly.
    pub fn stop_link(&self) {
        self.link.stop(self);
    }

    pub(crate) fn mark_link_revoked(&self, flag: &Arc<AtomicBool>) {
        self.link.mark_revoked(self, flag);
    }

    pub(crate) fn update_tailscale_status(&self, rt: &TailscaleRuntime, st: HelperStatus, port: u16, token: &str) {
        self.link.update_tailscale_status(self, rt, st, port, token);
    }

    pub(crate) fn mark_tailscale_offline(&self, rt: &TailscaleRuntime) {
        self.link.mark_tailscale_offline(self, rt);
    }

    pub(crate) fn clear_tailscale_runtime(&self, rt: &TailscaleRuntime) {
        self.link.clear_tailscale_runtime(self, rt);
    }

    pub(crate) fn subscribe_remote_epoch(&self) -> watch::Receiver<u64> {
        self.remote_epoch.subscribe()
    }

    #[cfg(test)]
    pub(crate) fn has_remote(&self) -> bool {
        lock(&self.remote).backend.is_some()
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

    /// Pre-warms the in-memory scan cache, logs installed agents, and warms model catalogs for enabled agents in the background.
    pub async fn scan(self: Arc<Self>) {
        let (decls, enabled, cat_seq) = {
            let settings = self.settings.lock().await;
            let enabled: Vec<String> = settings.agents.iter().filter(|(_, e)| e.on).map(|(id, _)| id.clone()).collect();
            (settings.decls(), enabled, self.catalog_cache.next_generation())
        };
        let found = match self.scan_cache.scan(&decls, &self.path, true).await {
            Ok(f) => f,
            Err(e) => {
                error!("agent scan: {e}");
                return;
            }
        };
        let sem = Arc::new(tokio::sync::Semaphore::new(2));
        for decl in decls {
            if !enabled.contains(&decl.id) {
                continue;
            }
            let Some(f) = found.iter().find(|f| f.id == decl.id).cloned() else {
                continue;
            };
            if self.catalog_cache.get(&decl, &f).is_some() && self.catalog_cache.caps(&decl, &f).is_some() && !self.catalog_cache.login(&decl, &f) {
                continue;
            }
            let core = self.clone();
            let sem = sem.clone();
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire_owned().await else { return };
                core.warm_catalog(decl, f, cat_seq).await;
            });
        }
    }

    async fn warm_catalog(self: &Arc<Self>, decl: Decl, found: crate::agents::Found, seq: u64) {
        if !self.settings.lock().await.decls().contains(&decl) {
            return;
        }
        let refresh = self.catalog_cache.login(&decl, &found);
        if let Err(e) = self.catalog_cache.load_or_probe(&decl, &found, &self.home, refresh, seq).await {
            warn!(agent = %decl.id, error = %e, "background catalog warm failed");
        }
    }

    fn machine(&self) -> Machine {
        Machine { id: LOCAL.to_owned(), name: self.name.clone(), online: true }
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        let given = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
        given.is_some_and(|g| same(g.as_bytes(), self.token.as_bytes()))
    }

    async fn call(self: &Arc<Self>, call: Call, loopback: bool) -> Result<Reply, Failure> {
        match call {
            Call::SessionsList => Ok(Reply::SessionsList(self.sessions.list())),
            Call::SessionCreate(c) => {
                let (sessions, new) = (self.sessions.clone(), self.new_session(c).await?);
                Ok(Reply::SessionCreate(Box::new(blocking("session.create", move || sessions.create(new).map_err(Failure::from)).await?)))
            }
            Call::SessionSend(s) => {
                let sessions = self.sessions.clone();
                blocking("session.send", move || sessions.send(&s.session, s.text, s.attach).map_err(Failure::from)).await?;
                Ok(Reply::SessionSend)
            }
            Call::SessionStop(t) => {
                self.sessions.stop(&t.session).await?;
                Ok(Reply::SessionStop)
            }
            Call::SessionGoal(g) => {
                let replace = g.replace.unwrap_or(false);
                let meta = self.sessions.set_goal(&g.session, g.on, replace, g.limit)?;
                Ok(Reply::SessionGoal(Box::new(meta)))
            }
            Call::SessionConfig(c) => {
                if c.model.as_deref().is_some_and(|m| m.trim().is_empty()) || c.level.as_deref().is_some_and(|l| l.trim().is_empty()) {
                    return Err(failure(ErrorKind::BadRequest, "session.config model and level must be non-empty when set".to_owned()));
                }
                let meta = self.sessions.set_config(&c.session, c.model, c.level, c.permission)?;
                Ok(Reply::SessionConfig(Box::new(meta)))
            }
            Call::SessionPermit(g) => Ok(Reply::SessionPermit(Box::new(self.sessions.permit(&g.session, &g.id, &g.option)?))),
            Call::SessionUpdate(u) => Ok(Reply::SessionUpdate(Box::new(self.sessions.update(u)?))),
            Call::SessionQueue(q) => Ok(Reply::SessionQueue(Box::new(self.sessions.queue(&q.session, &q.id, q.action).await?))),
            Call::SessionGit(g) => {
                let (dir, exclude, lock) = self.sessions.git_spot(&g.session)?;
                let _held = lock.lock_owned().await;
                self.sessions.git_check(&g.session, !matches!(g.action, GitAction::Status))?;
                let state = blocking("session.git", move || git::run(&dir, exclude.as_deref(), g.action).map_err(Failure::from)).await?;
                if let Some(st) = state.as_ref().filter(|st| st.pr_error.is_none())
                    && let Err(e) = self.sessions.set_pr(&g.session, st.pr.clone())
                {
                    error!(session = %g.session, error = %e, "pull request not recorded; the next read records it");
                }
                Ok(Reply::SessionGit(state))
            }
            Call::SessionRewind(r) => {
                self.sessions.rewind(&r.session, r.turn).await?;
                Ok(Reply::SessionRewind)
            }
            Call::SessionSwarm(s) => {
                let swarm = match s.workflow {
                    Some(name) => {
                        let settings = self.settings.lock().await;
                        Some(self.swarm(&settings, &name)?)
                    }
                    None => None,
                };
                let meta = self.sessions.set_swarm(&s.session, swarm).await?;
                Ok(Reply::SessionSwarm(Box::new(meta)))
            }
            Call::UpdateCheck => update::check().await.map(Reply::UpdateCheck),
            Call::DirsList(d) => blocking("dirs.list", move || dirs::list(d.path.as_deref())).await.map(Reply::DirsList),
            Call::SessionDelete(t) => {
                self.sessions.delete(&t.session).await?;
                Ok(Reply::SessionDelete)
            }
            Call::ThreadRead(_) => unreachable!("thread.read is answered in order on its connection"),
            Call::AgentsList(a) => self.agents(a.catalog, a.refresh.unwrap_or(false)).await.map(Reply::AgentsList),
            Call::AgentsUpdate(change) => self.update(change).await.map(|()| Reply::AgentsUpdate),
            Call::AgentsLogin(l) => {
                let decl = self.login(&l.agent, &l.method).await?;
                let settings = self.settings.lock().await;
                if !settings.decls().contains(&decl) {
                    warn!(agent = %l.agent, "agent removed or replaced during its login");
                    return Err(AgentError::Unknown(l.agent).into());
                }
                if settings.custom.contains(&decl) && settings.checks(&l.agent).is_some_and(|c| c.values().any(|o| *o != Outcome::Pass)) {
                    info!(agent = %l.agent, "self-check runs again after login");
                    self.start_check(decl);
                }
                drop(settings);
                self.agents(Some(l.agent), true).await.map(Reply::AgentsLogin)
            }
            Call::FilesTree(t) => {
                let (dir, base) = self.sessions.files(&t.session)?;
                blocking("files.tree", move || files::tree(&dir, base.as_deref(), t.path.as_deref()).map_err(Failure::from)).await.map(Reply::FilesTree)
            }
            Call::FilesFind(t) => {
                let (dir, base) = self.sessions.files(&t.session)?;
                blocking("files.find", move || files::find(&dir, base.as_deref()).map_err(Failure::from)).await.map(Reply::FilesFind)
            }
            Call::FilesRead(f) => {
                let (dir, _) = self.sessions.files(&f.session)?;
                blocking("files.read", move || files::read(&dir, &f.path).map_err(Failure::from)).await.map(|text| Reply::FilesRead(FileText { text }))
            }
            Call::FilesDiff(t) => {
                if let Some(turn) = t.turn {
                    return Ok(Reply::FilesDiff(FileText { text: self.sessions.turn_diff(&t.session, turn).await? }));
                }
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
                let editing_builtin = w.previous.as_deref() == Some(workflow::BUILTIN) && w.workflow.name == workflow::BUILTIN;
                let skip_agent_check = if w.workflow.name == workflow::BUILTIN {
                    !editing_builtin
                        || workflow::get(&dir, workflow::BUILTIN)
                            .is_ok_and(|cur| cur.roles == w.workflow.roles && cur.prompt == w.workflow.prompt)
                } else {
                    false
                };
                if !skip_agent_check {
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
            Call::LinkGet => {
                if !loopback {
                    return Err(failure(ErrorKind::Forbidden, "link.get is only allowed on loopback".to_owned()));
                }
                Ok(Reply::LinkGet(self.link.get()))
            }
            Call::LinkSet(choice) => {
                if !loopback {
                    return Err(failure(ErrorKind::Forbidden, "link.set is only allowed on loopback".to_owned()));
                }
                self.link.set(self, &self.dir, &self.name, choice).await.map(|(login, id)| Reply::LinkSet { login, id })
            }
        }
    }

    fn workflows(&self) -> PathBuf {
        self.dir.join("workflows")
    }

    /// The Workers of workflow `name`, each usable now; a `main` line from an older file is left out.
    fn swarm(&self, settings: &crate::agents::Settings, name: &str) -> Result<Swarm, Failure> {
        let w = workflow::get(&self.workflows(), name)?;
        workflow::check_worker_agents(&w, settings)?;
        let workers: Vec<crate::protocol::Role> = w.roles.into_iter().filter(|r| r.name != workflow::MAIN).collect();
        for r in &workers {
            settings.usable(&r.agent, r.model.as_deref()).map_err(|e| {
                let mut f = Failure::from(e);
                f.message = format!("role {}: {}", r.name, f.message);
                f
            })?;
        }
        Ok(Swarm { workflow: w.name, workers, prompt: w.prompt })
    }

    /// The chosen agent's session, with the Workers of a workflow when one is given; a workflow alone (older clients) takes its `main` line. Holds the settings lock, so workflow saves wait.
    async fn new_session(&self, c: Create) -> Result<New, Failure> {
        if c.text.split_whitespace().next().is_none() {
            return Err(failure(ErrorKind::BadRequest, "session.create needs a first message with text".to_owned()));
        }
        let settings = self.settings.lock().await;
        match (c.agent, c.workflow) {
            (Some(agent), workflow) => {
                settings.usable(&agent, c.model.as_deref())?;
                let swarm = workflow.map(|name| self.swarm(&settings, &name)).transpose()?;
                Ok(New { dir: c.dir, agent, model: c.model, level: c.level, text: c.text, attach: c.attach, swarm, goal: c.goal, permission: c.permission })
            }
            (None, Some(name)) if c.model.is_none() && c.level.is_none() => {
                let w = workflow::get(&self.workflows(), &name)?;
                workflow::check_agents(&w, &settings)?;
                for r in &w.roles {
                    settings.usable(&r.agent, r.model.as_deref()).map_err(|e| { let mut f = Failure::from(e); f.message = format!("role {}: {}", r.name, f.message); f })?;
                }
                let (main, workers): (Vec<_>, Vec<_>) = w.roles.into_iter().partition(|r| r.name == workflow::MAIN);
                let main = main.into_iter().next().ok_or_else(|| failure(ErrorKind::Invalid, format!("workflow {name} has no main role")))?;
                let swarm = Swarm { workflow: w.name, workers, prompt: w.prompt };
                Ok(New { dir: c.dir, agent: main.agent, model: main.model, level: main.level, text: c.text, attach: c.attach, swarm: Some(swarm), goal: c.goal, permission: c.permission })
            }
            _ => Err(failure(ErrorKind::BadRequest, "session.create takes an agent with an optional model, level and workflow, or a workflow alone".to_owned())),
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
                Some(after) => store::read(&path, after, PAGE).and_then(|events| fit_page(events, true, PAGE_BYTES, ENVELOPE)),
                None => store::read_before(&path, before, PAGE).and_then(|events| fit_page(events, false, PAGE_BYTES, ENVELOPE)),
            };
            page.map_err(Failure::from)
        });
        Ok(Reading { id, previous, task })
    }

    /// Lists declarations with cached PATH probes (or fresh `--version` probes when `refresh` is set) and optional cached/live model catalog.
    /// Runs `authenticate` on a fresh agent process; only methods the agent declares and Core can complete are accepted.
    async fn login(&self, agent: &str, method: &str) -> Result<Decl, Failure> {
        let decl = self.settings.lock().await.decls().into_iter().find(|d| d.id == agent).ok_or_else(|| AgentError::Unknown(agent.to_owned()))?;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::start(&decl.command, &decl.main.args, tx).await?;
        let known = conn.caps(Vec::new()).auth.into_iter().find(|a| a.id == method);
        let result = match known {
            Some(a) if a.terminal.is_none() => {
                info!(%agent, %method, "agent login started");
                conn.authenticate(method).await.map_err(Failure::from)
            }
            Some(_) => Err(failure(ErrorKind::BadRequest, format!("login method {method} of {agent} runs in a terminal"))),
            None => Err(failure(ErrorKind::BadRequest, format!("{agent} declares no login method {method}"))),
        };
        if let Err(e) = conn.close().await {
            warn!(%agent, error = %e, "agent exited uncleanly after login");
        }
        match &result {
            Ok(()) => info!(%agent, %method, "agent login finished"),
            Err(e) => warn!(%agent, %method, error = %e.message, "agent login failed"),
        }
        result.map(|()| decl)
    }

    async fn agents(self: &Arc<Self>, catalog: Option<String>, refresh: bool) -> Result<Agents, Failure> {
        let (settings, checking, cat_seq) = {
            let settings = self.settings.lock().await;
            (settings.clone(), lock(&self.checking).clone(), self.catalog_cache.next_generation())
        };
        let decls = settings.decls();
        let (found, catalog) = match catalog {
            Some(id) => {
                let decl = decls.iter().find(|d| d.id == id).cloned().ok_or_else(|| AgentError::Unknown(id.clone()))?;
                // Probe the requested agent once and reuse that exact `Found` for both the returned list and catalog lookup.
                let target_found = self.scan_cache.installed(&decl, &self.path, refresh).await?;
                let others: Vec<Decl> = decls.iter().filter(|d| d.id != id).cloned().collect();
                let mut found = self.scan_cache.scan(&others, &self.path, false).await?;
                found.push(target_found.clone());
                if !self.settings.lock().await.decls().contains(&decl) {
                    return Err(AgentError::Unknown(id).into());
                }
                let cat = self.catalog_cache.load_or_probe(&decl, &target_found, &self.home, refresh, cat_seq).await?;
                (found, Some(cat))
            }
            None => (self.scan_cache.scan(&decls, &self.path, refresh).await?, None),
        };
        let builtin: Vec<String> = agents::builtin().into_iter().map(|d| d.id).collect();
        let mut stale_to_warm = Vec::new();
        let agents = decls
            .into_iter()
            .map(|decl| {
                let f = found.iter().find(|f| f.id == decl.id).cloned();
                let enabled = settings.agents.get(&decl.id).cloned().unwrap_or_default();
                let cached = f.as_ref().and_then(|hit| {
                    let (cat, fresh) = self.catalog_cache.get_with_stale(&decl, hit)?;
                    if !fresh && enabled.on {
                        stale_to_warm.push((decl.clone(), hit.clone()));
                    }
                    Some(cat)
                });
                let checks = settings.checks(&decl.id);
                let caps = f.as_ref().and_then(|hit| check::caps(self.catalog_cache.caps(&decl, hit), checks.as_ref()));
                let login = f.as_ref().is_some_and(|hit| self.catalog_cache.login(&decl, hit));
                AgentInfo {
                    builtin: builtin.contains(&decl.id),
                    found: f,
                    enabled,
                    checks,
                    caps,
                    fit: settings.fit(&decl.id),
                    checking: checking.contains_key(&decl.id),
                    login,
                    catalog: cached,
                    decl,
                }
            })
            .collect();
        for (decl, hit) in stale_to_warm {
            let core = self.clone();
            tokio::spawn(async move {
                core.warm_catalog(decl, hit, cat_seq).await;
            });
        }
        Ok(Agents { agents, catalog })
    }

    /// Applies one change to a copy, running slow PATH/ACP probes off the settings lock, then saves and hands declarations to sessions.
    async fn update(self: &Arc<Self>, change: AgentChange) -> Result<(), Failure> {
        loop {
            let preflight = match &change {
                AgentChange::Enable { id, on: true } => {
                    let decl = self.settings.lock().await.decls().into_iter().find(|d| d.id == *id);
                    match decl {
                        Some(decl) => {
                            let found = self.scan_cache.scan(std::slice::from_ref(&decl), &self.path, false).await?;
                            Some((decl, found, Vec::new()))
                        }
                        None => None,
                    }
                }
                AgentChange::Model { agent, model, on: true } => {
                    let snap = {
                        let settings = self.settings.lock().await;
                        let enabled = settings.agents.get(agent).is_some_and(|e| e.on);
                        let is_manual = settings.agents.get(agent).is_some_and(|e| e.manual.iter().any(|m| m == model));
                        let cat_seq = self.catalog_cache.next_generation();
                        settings.decls().into_iter().find(|d| enabled && !is_manual && d.id == *agent).map(|d| (d, cat_seq))
                    };
                    match snap {
                        Some((decl, cat_seq)) => {
                            let found = self.scan_cache.installed(&decl, &self.path, false).await?;
                            let models = match self.catalog_cache.models_with_stale(&decl, &found) {
                                Some(models) if models.iter().any(|c| c.id == *model) => models,
                                _ => self.catalog_cache.load_or_probe(&decl, &found, &self.home, false, cat_seq).await?.models,
                            };
                            Some((decl, vec![found], models))
                        }
                        None => None,
                    }
                }
                _ => None,
            };

            let mut settings = self.settings.lock().await;
            let mut next = settings.clone();
            let (mut added, mut removed) = (None, None);
            match &change {
                AgentChange::Add { decl } => {
                    next.add_custom(decl.clone())?;
                    added = Some(decl.clone());
                }
                AgentChange::Remove { id } => {
                    next.remove_custom(id)?;
                    removed = Some(id.clone());
                }
                AgentChange::Enable { id, on } => {
                    let found = if *on {
                        match &preflight {
                            Some((decl, found, _)) if next.decls().contains(decl) => found.clone(),
                            _ if next.decls().iter().any(|d| d.id == *id) => continue,
                            _ => Vec::new(),
                        }
                    } else {
                        Vec::new()
                    };
                    next.set_agent(id, *on, &found)?;
                }
                AgentChange::Model { agent, model, on } => {
                    let enabled = next.agents.get(agent).is_some_and(|e| e.on);
                    let is_manual = next.agents.get(agent).is_some_and(|e| e.manual.iter().any(|m| m == model));
                    let models = if *on && enabled && !is_manual {
                        match &preflight {
                            Some((decl, _, models)) if next.decls().contains(decl) => models.clone(),
                            _ if next.decls().iter().any(|d| d.id == *agent) => continue,
                            _ => Vec::new(),
                        }
                    } else {
                        Vec::new()
                    };
                    next.set_model(agent, model, *on, &models)?;
                }
                AgentChange::AddModel { agent, model } => next.add_model(agent, model)?,
            }
            next.save(&self.dir)?;
            self.sessions.set_settings(next.clone());
            *settings = next;
            if let Some(id) = removed {
                self.catalog_cache.remove(&id);
                lock(&self.checking).remove(&id);
            }
            if let Some(decl) = added {
                self.start_check(decl);
            }
            return Ok(());
        }
    }

    /// Listens on a loopback port, names it with the token in `<dir>/core.json`, then continues the Goal sessions the last Core left running, so their `ely tasks` reaches this Core.
    pub async fn listen(&self, dir: &Path) -> anyhow::Result<TcpListener> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.context(text::ERR_LISTEN)?;
        let addr = listener.local_addr().context(text::ERR_LISTEN)?;
        self.listen_port.store(addr.port(), Ordering::Release);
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
        tokio::spawn(self.clone().check(decl, run, self.catalog_cache.next_generation()));
    }

    /// Runs the self-check of an added agent in a fresh directory; only the current run of that agent stores results and the capabilities of its first handshake (at `seq`), and it clears the running flag under the settings lock, so a listing sees the flag or the results.
    async fn check(self: Arc<Self>, decl: Decl, run: u64, seq: u64) {
        let found = self.scan_cache.installed(&decl, &self.path, false).await;
        let (checks, seen) = match check::workdir(&self.dir, &decl.id) {
            Ok(dir) => {
                let ran = check::run(&decl, &dir).await;
                check::remove(&dir);
                ran
            }
            Err(e) => {
                error!(agent = %decl.id, error = %format!("{e:#}"), "cannot create the check directory");
                (check::ITEMS.into_iter().map(|i| (i, Outcome::Fail { detail: format!("{e:#}") })).collect(), None)
            }
        };
        let mut settings = self.settings.lock().await;
        if lock(&self.checking).get(&decl.id) != Some(&run) {
            info!(agent = %decl.id, run, "agent removed or added again during its self-check; results dropped");
            return;
        }
        lock(&self.checking).remove(&decl.id);
        match (found, seen) {
            (Ok(found), Some((caps, opening))) => self.catalog_cache.store_caps(&decl, &found, caps, opening, seq),
            (Err(e), _) => warn!(agent = %decl.id, error = %e.message, "agent not found for its self-check; capabilities not recorded"),
            (Ok(_), None) => info!(agent = %decl.id, "self-check had no handshake; capabilities not recorded"),
        }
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
        .route("/api/tailnet", get(tailnet_ingress))
        .route("/api/ask", post(ask))
        .route("/api/wait", post(wait))
        .route("/api/tasks", post(tasks))
        .route("/api/quit", post(quit))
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

async fn tailnet_ingress(
    State(core): State<Arc<Core>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let Some(token) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) else {
        warn!(%peer, "tailnet ingress refused: missing helper token");
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let peer_login = headers.get("x-ely-tailnet-login").and_then(|v| v.to_str().ok()).map(str::trim).unwrap_or("");
    let self_login_hdr = headers.get("x-ely-tailnet-self-login").and_then(|v| v.to_str().ok()).map(str::trim).filter(|s| !s.is_empty());
    let peer_name = headers.get("x-ely-tailnet-peer").and_then(|v| v.to_str().ok()).map(str::trim).unwrap_or("peer").to_owned();
    let epoch_rx = match core.link.authorize_tailnet(&core, token, peer_login, self_login_hdr) {
        Ok(rx) => rx,
        Err(status) => {
            warn!(%peer, peer_name = %peer_name, peer_login = %peer_login, %status, "tailnet ingress refused");
            return status.into_response();
        }
    };
    let label = format!("tailnet:{peer_name}");
    upgrade.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| {
        run_connection(core, Peer::Ws(Box::new(socket)), label, false, None, Some(epoch_rx))
    })
}

/// Asks this Core to stop unless a session or Worker runs (409): the desktop app restarts its bundled Core after an update.
async fn quit(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "quit refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !core.sessions.close_if_idle() {
        info!(%peer, "quit refused: a session or Worker is running");
        return StatusCode::CONFLICT.into_response();
    }
    info!(%peer, "quit requested");
    core.quit.notify_one();
    StatusCode::NO_CONTENT.into_response()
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

fn failure(kind: ErrorKind, message: String) -> Failure {
    Failure { kind, message }
}

/// Runs a request's file or process work on the blocking pool; a panic there fails the request.
async fn blocking<T: Send + 'static>(method: &'static str, work: impl FnOnce() -> Result<T, Failure> + Send + 'static) -> Result<T, Failure> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|e| {
        error!(method, error = %e, "blocking task failed");
        Err(failure(ErrorKind::Io, format!("{method} task failed: {e}")))
    })
}

/// Compares in time independent of where the first difference is.
pub(crate) fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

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

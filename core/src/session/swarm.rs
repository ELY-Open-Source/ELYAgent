//! Swarm Workers: one persistent read-only thread and agent per role, consulted from the main agent's shell with `ely ask`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::StopReason;
use anyhow::{Context, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::{Semaphore, watch};
use tracing::{debug, error, info, warn};
use ts_rs::TS;

use super::load::last_status;
use super::{Agent, Live, Meta, Note, SessionError, Sessions, SwarmNotice, canonical, close, new_id, open_session, prompt_file, remove_prompt_file, unrouted, valid_id};
use crate::acp::{self, AcpError, Connection, Modes, Policy};
use crate::check::Fit;
use crate::home;
use crate::protocol::Role;
use crate::store::{Kind, Status, Thread};
use crate::text;
use crate::workflow::WorkflowError;

/// Prepended ahead of the new workflow prompt when switching Swarm workflows mid-session.
pub const CHANGED_NOTICE: &str = include_str!("../swarm_changed.md");
/// Prepended to the next prompt when Swarm is disabled after having delivered Swarm instructions.
pub const OFF_NOTICE: &str = include_str!("../swarm_off.md");

/// At most this many Workers of one session run a turn at once.
pub const RUNNING: usize = 3;
/// How long `ely ask` and `ely wait` block at most before printing `PENDING <ticket>`; also the longest wait Core grants.
pub const BLOCK: Duration = Duration::from_secs(480);

/// A Worker role of a Swarm session and its agent's ACP session id once opened.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Worker {
    pub role: Role,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp: Option<String>,
    /// Whether a consult of it runs or waits its turn; absent when neither.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state: Option<WorkerState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkerState {
    Running,
    Waiting,
}

/// What a Swarm session is created from: the workflow's name, its Worker roles and the prompt sent before the first message.
pub struct Swarm {
    pub workflow: String,
    pub workers: Vec<Role>,
    pub prompt: String,
}

pub(super) struct Seat {
    thread: Thread,
    agent: Option<Arc<Agent>>,
    /// Consults in the order asked; one runner task takes them one by one while `running`.
    pending: VecDeque<Pending>,
    pub(super) running: bool,
    /// Its idle agent is ending; the role's next consult waits until that is gone.
    leaving: bool,
    /// The consult taken holds a slot, so its Worker is at work.
    active: bool,
}

impl Seat {
    /// Whether a consult runs or waits.
    pub(super) fn busy(&self) -> bool {
        self.running || !self.pending.is_empty()
    }

    fn state(&self) -> Option<WorkerState> {
        match self.active {
            true => Some(WorkerState::Running),
            false => self.busy().then_some(WorkerState::Waiting),
        }
    }
}

struct Pending {
    message: String,
    asked: Instant,
    done: watch::Sender<Outcome>,
}

type Outcome = Option<Result<String, String>>;

/// A consult's result; reading it does not remove it. It lives until its session is deleted, or until the main turn after it finished ends.
pub(super) struct Ticket {
    session: String,
    role: String,
    done: watch::Receiver<Outcome>,
}

pub enum Asked {
    Reply(String),
    Pending(String),
}

impl Ticket {
    fn finished(&self) -> bool {
        self.done.borrow().is_some() || self.done.has_changed().is_err()
    }
}

#[derive(Debug)]
pub enum AskError {
    NoSession(PathBuf),
    NotSwarm(String),
    NoRole(String),
    NoTicket(String),
    /// The ticket the command made is malformed or already in use.
    BadTicket(String),
    Worker { role: String, error: String },
}

impl fmt::Display for AskError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let line = match self {
            Self::NoSession(path) => text::ERR_NO_SESSION.replace("{path}", &path.display().to_string()),
            Self::NotSwarm(session) => text::ERR_NOT_SWARM.replace("{session}", session),
            Self::NoRole(role) => text::ERR_NO_ROLE.replace("{role}", role),
            Self::NoTicket(ticket) => text::ERR_NO_TICKET.replace("{ticket}", ticket),
            Self::BadTicket(ticket) => text::ERR_BAD_TICKET.replace("{ticket}", ticket),
            Self::Worker { role, error } => text::ERR_WORKER.replace("{role}", role).replace("{error}", error),
        };
        f.write_str(&line)
    }
}

impl std::error::Error for AskError {}

/// The thread file of a Worker role.
pub(super) fn thread_file(role: &str) -> String {
    format!("{role}.jsonl")
}

/// The thread file of `role` in `home` once `role` is a role name.
pub(super) fn seat_path(home: &Path, role: &str) -> anyhow::Result<PathBuf> {
    ensure!(crate::workflow::word(role), "Worker role {role:?} in {} is not a role name", home.display());
    Ok(home.join(thread_file(role)))
}

/// Opens the thread of each of `roles` in `home`, all of them before any is written, then drops their cut lines and marks a thread left running by a previous Core waiting. A role added to a running session goes through here too: only a role without a seat is opened and only threads with a seat are read, so its file has a reader only if it had a seat before, and then its cut line went when that seat was opened.
pub(super) fn seats<'a>(home: &Path, roles: impl IntoIterator<Item = &'a Role>) -> anyhow::Result<HashMap<String, Seat>> {
    let mut opened = Vec::new();
    for role in roles {
        let path = seat_path(home, &role.name)?;
        let thread = Thread::open(&path)?;
        opened.push((role.name.clone(), thread, last_status(&path)? == Some(Status::Running)));
    }
    let mut seats = HashMap::new();
    for (role, mut thread, running) in opened {
        thread.drop_cut()?;
        if running {
            thread.append(Kind::Status { status: Status::Waiting, turn: None })?;
            info!(home = %home.display(), %role, "Worker thread running in the last Core marked waiting");
        }
        seats.insert(role, Seat { thread, agent: None, pending: VecDeque::new(), running: false, leaving: false, active: false });
    }
    Ok(seats)
}

fn read_prompt_bytes(path: &Path) -> Result<Option<Vec<u8>>, SessionError> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(SessionError::Store(anyhow::Error::new(e).context(format!("read {}", path.display())))),
    }
}

/// The running session a command from an agent belongs to: `session` when the agent's environment names one, however folders nest, else the nearest one holding `dir`.
fn find_owner(live: &HashMap<String, Live>, session: Option<&str>, dir: &Path) -> Option<String> {
    if let Some(id) = session {
        return live.get(id).filter(|s| !s.deleting && s.meta.status == Status::Running).map(|s| s.meta.id.clone());
    }
    dir.ancestors()
        .find_map(|at| live.values().find(|s| !s.deleting && s.meta.status == Status::Running && s.meta.dir == at))
        .map(|s| s.meta.id.clone())
}

pub(super) fn slots() -> Arc<Semaphore> {
    Arc::new(Semaphore::new(RUNNING))
}

impl Live {
    fn record_seat(&mut self, role: &str, kinds: Vec<Kind>) -> anyhow::Result<()> {
        let seat = self.seats.get_mut(role).ok_or_else(|| anyhow!("session {} has no Worker {role}", self.meta.id))?;
        for event in seat.thread.append_all(kinds)? {
            self.notes.send(Note::Event { session: self.meta.id.clone(), thread: role.to_owned(), event: Box::new(event) }).ok();
        }
        Ok(())
    }

    /// Pushes the session's metadata if what the role's Worker does changed.
    fn show_seat(&mut self, role: &str) {
        let state = self.seats.get(role).and_then(Seat::state);
        if let Some(worker) = self.meta.workers.iter_mut().find(|w| w.role.name == role && w.state != state) {
            worker.state = state;
            self.publish_meta();
        }
    }

    /// Takes the Worker agents unused for long, each seat marked as left until `end_seat`.
    pub(super) fn rested_seats(&mut self) -> Vec<(String, Arc<Agent>)> {
        let mut rested = Vec::new();
        for (role, seat) in &mut self.seats {
            if !seat.busy()
                && let Some(agent) = seat.agent.take_if(|a| a.rested())
            {
                seat.leaving = true;
                rested.push((role.clone(), agent));
            }
        }
        rested
    }

    /// Stops every Worker agent and hands them back to be closed outside the lock.
    pub(super) fn stop_seats(&mut self) -> Vec<Arc<Agent>> {
        let agents: Vec<Arc<Agent>> = self.seats.values_mut().filter_map(|s| s.agent.take()).collect();
        for agent in &agents {
            agent.conn.stop();
        }
        agents
    }
}

impl Sessions {
    /// The running session `find_owner` gives for a command run in `cwd`.
    pub(super) fn owner(&self, session: Option<&str>, cwd: &Path) -> Result<String, AskError> {
        let dir = canonical(cwd).map_err(|_| AskError::NoSession(cwd.to_owned()))?;
        let live = self.lock();
        find_owner(&live, session, &dir).ok_or(AskError::NoSession(dir))
    }

    /// Registers `ticket` and queues a consult of `role` in the session `find_owner` gives under one live lock; the reply is read with `wait`.
    pub fn ask(self: &Arc<Self>, session: Option<&str>, cwd: &Path, role: &str, ticket: &str, message: String) -> Result<(), AskError> {
        if !valid_id(ticket) {
            return Err(AskError::BadTicket(ticket.to_owned()));
        }
        let dir = canonical(cwd).map_err(|_| AskError::NoSession(cwd.to_owned()))?;
        let (done, rx) = watch::channel(None);
        let mut live = self.lock();
        let id = find_owner(&live, session, &dir).ok_or(AskError::NoSession(dir))?;
        let s = live.get_mut(&id).expect("owner found under the same live lock");
        if s.seats.is_empty() {
            return Err(AskError::NotSwarm(id));
        }
        let seat = s.seats.get_mut(role).ok_or_else(|| AskError::NoRole(role.to_owned()))?;
        let mut tickets = self.tickets();
        if tickets.contains_key(ticket) {
            return Err(AskError::BadTicket(ticket.to_owned()));
        }
        tickets.insert(ticket.to_owned(), Ticket { session: id.clone(), role: role.to_owned(), done: rx });
        seat.pending.push_back(Pending { message, asked: Instant::now(), done });
        if !seat.running && !seat.leaving {
            seat.running = true;
            tokio::spawn(self.clone().runner(id.clone(), role.to_owned()));
        }
        s.show_seat(role);
        info!(session = %id, role, %ticket, "Worker consulted");
        Ok(())
    }

    /// Waits up to `limit` (at most BLOCK) for a consult; the result stays readable, so a lost answer can be read again.
    pub async fn wait(&self, ticket: &str, limit: Duration) -> Result<Asked, AskError> {
        let (role, mut done) = {
            let tickets = self.tickets();
            let t = tickets.get(ticket).ok_or_else(|| AskError::NoTicket(ticket.to_owned()))?;
            (t.role.clone(), t.done.clone())
        };
        let outcome = match tokio::time::timeout(limit.min(BLOCK), done.wait_for(Option::is_some)).await {
            Err(_) => {
                info!(%ticket, %role, "consult still running; ticket handed out");
                return Ok(Asked::Pending(ticket.to_owned()));
            }
            Ok(Ok(outcome)) => outcome.clone().unwrap_or_else(|| Err("no reply".to_owned())),
            Ok(Err(_)) => Err("the consult ended without a reply; its session was removed".to_owned()),
        };
        info!(%ticket, %role, ok = outcome.is_ok(), "consult result read");
        outcome.map(Asked::Reply).map_err(|error| AskError::Worker { role, error })
    }

    /// Drops the session's tickets: all of them, or only finished ones when `finished_only`.
    pub(super) fn drop_tickets(&self, id: &str, finished_only: bool) {
        let mut tickets = self.tickets();
        let before = tickets.len();
        tickets.retain(|_, t| t.session != id || (finished_only && !t.finished()));
        if tickets.len() != before {
            info!(session = %id, dropped = before - tickets.len(), "consult tickets dropped");
        }
    }

    /// Ends a Worker agent `rested_seats` took, then lets the role's consults go on.
    pub(super) async fn end_seat(self: Arc<Self>, id: String, role: String, agent: Arc<Agent>) {
        close(&agent).await;
        info!(session = %id, %role, "idle Worker agent ended");
        if let Some(s) = self.lock().get_mut(&id) {
            if let Some(seat) = s.seats.get_mut(&role) {
                seat.leaving = false;
            }
            if !s.deleting {
                self.resume_runners(&id, s);
            }
        }
    }

    /// Starts a runner for every Worker with queued consults and none running, as after a delete is abandoned.
    pub(super) fn resume_runners(self: &Arc<Self>, id: &str, s: &mut Live) {
        for (role, seat) in &mut s.seats {
            if !seat.running && !seat.leaving && !seat.pending.is_empty() {
                seat.running = true;
                tokio::spawn(self.clone().runner(id.to_owned(), role.clone()));
                info!(session = %id, %role, "Worker queue resumed");
            }
        }
    }

    /// Runs the role's consults one by one in the order asked; stops while a delete is pending without taking any, since only the delete commit fails the queue.
    async fn runner(self: Arc<Self>, id: String, role: String) {
        loop {
            let next = {
                let mut live = self.lock();
                let Some(s) = live.get_mut(&id) else {
                    debug!(session = %id, %role, "session removed; Worker queue dropped");
                    return;
                };
                let deleting = s.deleting;
                let Some(seat) = s.seats.get_mut(&role) else { return };
                match seat.pending.front().is_some() && !deleting {
                    true => {
                        let next = seat.pending.pop_front().expect("queue checked non-empty under the lock");
                        s.show_seat(&role);
                        next
                    }
                    false => {
                        seat.running = false;
                        s.show_seat(&role);
                        return;
                    }
                }
            };
            let outcome = self.consult(&id, &role, next.message, next.asked).await;
            next.done.send_replace(Some(outcome.map_err(|e| format!("{e:#}"))));
        }
    }

    /// Runs one consult and records it in the main thread with its time from asking to reply; a reply whose records fail is an error.
    async fn consult(&self, id: &str, role: &str, message: String, asked: Instant) -> anyhow::Result<String> {
        let outcome = self.consulted(id, role, message).await;
        let ms = u64::try_from(asked.elapsed().as_millis()).unwrap_or(u64::MAX);
        let recorded = match self.lock().get_mut(id) {
            Some(s) => s.record(Kind::Consult { role: role.to_owned(), ms }),
            None => Err(anyhow!("session {id} removed during a consult")),
        };
        match (outcome, recorded) {
            (Ok(reply), Ok(())) => {
                info!(session = %id, %role, ms, "Worker replied");
                Ok(reply)
            }
            (Ok(_), Err(e)) => {
                error!(session = %id, %role, ms, error = %format!("{e:#}"), "cannot record the consult; the reply is withheld");
                Err(e.context("record the consult"))
            }
            (Err(e), recorded) => {
                if let Err(r) = recorded {
                    error!(session = %id, %role, error = %format!("{r:#}"), "cannot record the failed consult");
                }
                error!(session = %id, %role, ms, error = %format!("{e:#}"), "Worker failed");
                Err(e)
            }
        }
    }

    /// Waits for a free slot, then runs the Worker's turn; an error closes its agent and a failed end record fails the consult.
    async fn consulted(&self, id: &str, role: &str, message: String) -> anyhow::Result<String> {
        let slots = self.lock().get(id).map(|s| s.slots.clone()).with_context(|| format!("session {id} removed"))?;
        let _slot = slots.acquire_owned().await.context("Worker slots closed")?;
        self.work_seat(id, role, true);
        let reply = self.slotted(id, role, message).await;
        self.work_seat(id, role, false);
        reply
    }

    fn work_seat(&self, id: &str, role: &str, active: bool) {
        if let Some(s) = self.lock().get_mut(id) {
            if let Some(seat) = s.seats.get_mut(role) {
                seat.active = active;
                if let Some(agent) = seat.agent.as_ref().filter(|_| !active) {
                    agent.touch();
                }
            }
            if active {
                s.show_seat(role);
            }
        }
    }

    async fn slotted(&self, id: &str, role: &str, message: String) -> anyhow::Result<String> {
        self.seat_record(id, role, vec![Kind::User { text: message.clone(), files: Vec::new(), turn: None, joined: false, item: None }, Kind::Status { status: Status::Running, turn: None }])?;
        let reply = self.worker_turn(id, role, &message).await;
        let status = match &reply {
            Ok(_) => Status::Waiting,
            Err(e) => {
                let kind = crate::protocol::ErrorKind::of(e);
                if let Err(w) = self.seat_record(id, role, vec![Kind::Error { message: format!("{e:#}"), kind }]) {
                    error!(session = %id, %role, error = %format!("{w:#}"), "cannot record the Worker error");
                }
                let agent = self.lock().get_mut(id).and_then(|s| s.seats.get_mut(role)).and_then(|seat| seat.agent.take());
                if let Some(agent) = agent {
                    agent.conn.stop();
                    close(&agent).await;
                }
                Status::Stuck
            }
        };
        let ended = self.seat_record(id, role, vec![Kind::Status { status, turn: None }]);
        match (reply, ended) {
            (Ok(reply), Ok(())) => Ok(reply),
            (Ok(_), Err(e)) => Err(e.context("record the Worker turn end")),
            (Err(e), ended) => {
                if let Err(w) = ended {
                    error!(session = %id, %role, error = %format!("{w:#}"), "cannot record the Worker turn end");
                }
                Err(e)
            }
        }
    }

    fn seat_record(&self, id: &str, role: &str, kinds: Vec<Kind>) -> anyhow::Result<()> {
        let mut live = self.lock();
        let s = live.get_mut(id).with_context(|| format!("session {id} removed during a consult"))?;
        s.record_seat(role, kinds)
    }

    async fn worker_turn(&self, id: &str, role: &str, message: &str) -> anyhow::Result<String> {
        let agent = self.seat_agent(id, role).await?;
        let mut events = agent.events.lock().await;
        let prompt = agent.conn.prompt(&agent.session, message);
        tokio::pin!(prompt);
        let mut reply = String::new();
        let turn = loop {
            tokio::select! {
                biased;
                Some(event) = events.recv() => self.worker_event(id, role, &agent, event, &mut reply)?,
                turn = &mut prompt => break turn?,
            }
        };
        while let Ok(event) = events.try_recv() {
            self.worker_event(id, role, &agent, event, &mut reply)?;
        }
        if let Some(usage) = &turn.usage {
            self.seat_record(id, role, vec![Kind::Usage(usage.into())])?;
        }
        if turn.stop_reason != StopReason::EndTurn {
            bail!(AcpError::Agent(format!("the Worker ended with {:?} instead of a reply", turn.stop_reason)));
        }
        Ok(reply)
    }

    /// Records one Worker event; text joins the reply, a lost Worker mode cancels the turn and fails it.
    fn worker_event(&self, id: &str, role: &str, agent: &Agent, event: acp::Event, reply: &mut String) -> anyhow::Result<()> {
        let kind = match event {
            acp::Event::Text(t) => {
                reply.push_str(&t);
                Kind::Text { text: t }
            }
            acp::Event::Tool(tool) => Kind::Tool(tool),
            acp::Event::Thought(text) => Kind::Thought { text },
            acp::Event::Media(media) => Kind::Media(media),
            acp::Event::Plan(steps) => Kind::Plan { steps },
            acp::Event::Config(_) | acp::Event::Usage { .. } | acp::Event::Commands(_) | acp::Event::Withdrawn(_) => {
                debug!(session = %id, %role, "Worker config, usage or command update");
                return Ok(());
            }
            acp::Event::Permission(ask) => anyhow::bail!("Worker {role} forwarded permission request {}", ask.id),
            acp::Event::ModeLost(mode) => {
                warn!(session = %id, %role, %mode, "Worker left its mode");
                if let Err(e) = agent.conn.cancel(&agent.session) {
                    error!(session = %id, %role, error = %e, "cancel of a Worker that lost its mode failed");
                }
                return Err(AcpError::ModeLost(agent.session.clone()).into());
            }
        };
        self.seat_record(id, role, vec![kind]).context("record Worker event")
    }

    /// The role's agent, started read-only with the declaration's Worker parameters, within OPEN, if there is none; only its consult queue calls this.
    async fn seat_agent(&self, id: &str, role: &str) -> anyhow::Result<Arc<Agent>> {
        let (meta, worker, mut closed, ended) = {
            let mut live = self.lock();
            let s = live.get_mut(id).with_context(|| format!("session {id} removed"))?;
            let mut ended = None;
            if let Some(seat) = s.seats.get_mut(role)
                && let Some(agent) = seat.agent.clone()
            {
                if !agent.conn.ended() {
                    return Ok(agent);
                }
                warn!(session = %id, %role, acp = %agent.session, "Worker agent connection ended since its last use; resuming it in a new agent");
                seat.agent = None;
                ended = Some(agent);
            }
            let worker = s.meta.workers.iter().find(|w| w.role.name == role).cloned().with_context(|| format!("session {id} has no Worker {role}"))?;
            (s.meta.clone(), worker, s.closed.subscribe(), ended)
        };
        if let Some(agent) = ended {
            close(&agent).await;
        }
        let started = async {
            let decl_hint = self
                .settings
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .usable(&worker.role.agent, worker.role.model.as_deref())
                .ok();
            let cat_ctx = match decl_hint.as_ref() {
                Some(d) => self.prepare_catalog(d).await,
                None => None,
            };
            let decl = {
                let settings = self.settings.lock().unwrap_or_else(|e| e.into_inner());
                let decl = settings.usable(&worker.role.agent, worker.role.model.as_deref())?;
                if settings.fit(&decl.id) != Fit::Worker {
                    bail!(WorkflowError::NotWorker { role: role.to_owned(), agent: decl.id });
                }
                decl
            };
            let cat_ctx = cat_ctx.filter(|_| decl_hint.as_ref() == Some(&decl));
            let (tx, raw) = unbounded_channel();
            let conn = Connection::start_for(Some(id), true, &decl.command, &decl.worker.args, tx).await?;
            let mode = decl.worker.mode.as_deref();
            let (res, options) = open_session(&conn, (&meta.dir, worker.acp.as_deref()), Policy::ReadOnly, Modes { main: mode, ..Modes::default() }, [&worker.role.model, &worker.role.level], (None, &BTreeMap::new(), &|_, _| {}), Vec::new()).await;
            self.record_catalog(decl.clone(), cat_ctx, options, false, None);
            match res {
                Ok(opened) => Ok((conn, raw, opened, decl.worker.mode)),
                Err(e) => {
                    if let Err(c) = conn.close().await {
                        warn!(session = %id, %role, error = %c, "Worker agent close after failed open");
                    }
                    Err(e.into())
                }
            }
        };
        let (conn, mut raw, opened, worker_mode) = tokio::select! {
            started = tokio::time::timeout(acp::OPEN, started) => started.unwrap_or_else(|_| Err(anyhow!("the Worker's agent did not start within {} s", acp::OPEN.as_secs())))?,
            _ = closed.wait_for(|c| *c) => bail!("session {id} removed while its Worker {role} started; the agent gets stdin EOF"),
        };
        let (to_seat, rx) = unbounded_channel();
        conn.adopt(&opened.id, to_seat, None, &mut raw);
        tokio::spawn(unrouted(raw));
        let agent = Arc::new(Agent::new(conn, opened.id, rx, worker_mode, opened.applied, None, acp::Home::default()));
        let kept = {
            let mut live = self.lock();
            // A pending delete may still be abandoned, so the started agent stays for this consult until the session leaves memory.
            match live.get_mut(id) {
                None => Ok(false),
                Some(s) => {
                    if let Some(seat) = s.seats.get_mut(role) {
                        seat.agent = Some(agent.clone());
                    }
                    self.keep_worker(s, role, &agent.session).map(|()| true)
                }
            }
        };
        match kept {
            Ok(true) => {
                info!(session = %id, %role, acp = %agent.session, "Worker agent connected");
                Ok(agent)
            }
            Ok(false) => {
                close(&agent).await;
                bail!("session {id} removed while its Worker {role} started")
            }
            Err(e) => Err(e),
        }
    }

    /// Saves the Worker's ACP session id when it changed, so a later Core resumes the same thread.
    fn keep_worker(&self, s: &mut Live, role: &str, acp: &str) -> anyhow::Result<()> {
        let mut meta: Meta = s.meta.clone();
        let Some(w) = meta.workers.iter_mut().find(|w| w.role.name == role) else { return Ok(()) };
        if w.acp.as_deref() == Some(acp) {
            return Ok(());
        }
        w.acp = Some(acp.to_owned());
        if s.erased {
            super::disk::fits(&meta)?;
            info!(session = %s.meta.id, %role, "Worker ACP session kept in memory while session.json is removed by a delete");
            s.meta = meta;
            return Ok(());
        }
        s.save_meta(&self.root, &meta, false)?;
        s.meta = meta;
        s.publish_meta();
        Ok(())
    }

    /// Builds the Swarm preface (committed workflow prompt snapshot and/or change/off notice) to prepend to a main turn; never recorded as a User event.
    pub(super) fn swarm_preface(&self, id: &str, notice: SwarmNotice, prompt_name: Option<&str>, workers: &[Worker]) -> anyhow::Result<Option<String>> {
        match notice {
            SwarmNotice::None => Ok(None),
            SwarmNotice::Off => Ok(Some(OFF_NOTICE.trim_end().to_owned())),
            SwarmNotice::Workflow => {
                let file = prompt_name.context("Swarm session has no committed prompt snapshot")?;
                let path = self.root.join(id).join(file);
                let prompt = fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
                Ok((!prompt.trim().is_empty()).then_some(prompt))
            }
            SwarmNotice::Changed => {
                let file = prompt_name.context("Swarm session has no committed prompt snapshot")?;
                let path = self.root.join(id).join(file);
                let prompt = fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
                let roles = match workers.is_empty() {
                    true => "none".to_owned(),
                    false => workers.iter().map(|w| w.role.name.as_str()).collect::<Vec<_>>().join(", "),
                };
                let header = CHANGED_NOTICE.trim_end().replace("{roles}", &roles);
                Ok(Some(if prompt.trim().is_empty() { header } else { format!("{header}\n\n{prompt}") }))
            }
        }
    }

    /// Enables, switches, or disables Swarm on an idle session (no running main turn and no running or queued Worker); commits via `session.json` with immutable prompt snapshots.
    pub async fn set_swarm(&self, id: &str, swarm: Option<Swarm>) -> Result<Meta, SessionError> {
        let (updated, closing, obsolete_prompt) = {
            let mut live = self.lock();
            let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if s.turn.is_some() || s.seats.values().any(Seat::busy) {
                return Err(SessionError::Running(id.to_owned()));
            }
            let home = self.root.join(id);
            let old_file = prompt_file(&s.meta).map(str::to_owned);
            match swarm {
                None => {
                    if s.meta.workflow.is_none() && s.meta.workers.is_empty() {
                        return Ok(s.meta.clone());
                    }
                    let mut meta = s.meta.clone();
                    meta.workflow = None;
                    meta.workers.clear();
                    meta.run.prompt_file = None;
                    meta.run.swarm_notice = if meta.run.had_swarm { SwarmNotice::Off } else { SwarmNotice::None };
                    s.save_meta(&self.root, &meta, false).map_err(SessionError::Store)?;
                    let closing = s.stop_seats();
                    s.seats.clear();
                    s.meta = meta;
                    s.swarm_gen += 1;
                    self.drop_tickets(id, false);
                    s.publish_meta();
                    info!(session = %id, notice = ?s.meta.run.swarm_notice, "Swarm disabled");
                    (s.meta.clone(), closing, old_file)
                }
                Some(next) => {
                    let old_prompt = match old_file.as_deref() {
                        Some(f) => read_prompt_bytes(&home.join(f))?,
                        None => None,
                    };
                    let same_roles = s.meta.workers.len() == next.workers.len()
                        && s.meta.workers.iter().zip(&next.workers).all(|(w, r)| w.role == *r);
                    if s.meta.workflow.as_deref() == Some(next.workflow.as_str())
                        && same_roles
                        && old_prompt.as_deref() == Some(next.prompt.as_bytes())
                    {
                        return Ok(s.meta.clone());
                    }
                    if let Some(r) = next.workers.iter().find(|r| !crate::workflow::word(&r.name)) {
                        return Err(SessionError::Store(anyhow!("Worker role {:?} for {} is not a role name", r.name, home.display())));
                    }
                    let mut added_seats = seats(&home, next.workers.iter().filter(|r| !s.seats.contains_key(&r.name))).map_err(SessionError::Store)?;
                    let mut changed_roles = HashSet::new();
                    let next_workers: Vec<Worker> = next
                        .workers
                        .into_iter()
                        .map(|role| {
                            let prev = s.meta.workers.iter().find(|w| w.role.name == role.name);
                            let acp = match prev {
                                Some(old) if old.role == role => old.acp.clone(),
                                Some(_) => {
                                    changed_roles.insert(role.name.clone());
                                    None
                                }
                                None => None,
                            };
                            Worker { role, acp, state: None }
                        })
                        .collect();
                    let next_file = format!("prompt.{}.md", new_id().map_err(SessionError::Store)?);
                    let next_path = home.join(&next_file);
                    home::write_file(&next_path, next.prompt.as_bytes())
                        .with_context(|| format!("write {}", next_path.display()))
                        .map_err(SessionError::Store)?;
                    let mut meta = s.meta.clone();
                    meta.workflow = Some(next.workflow);
                    meta.workers = next_workers;
                    meta.run.prompt_file = Some(next_file.clone());
                    meta.run.swarm_notice = SwarmNotice::Changed;
                    if let Err(e) = s.save_meta(&self.root, &meta, false) {
                        remove_prompt_file(&home, &next_file);
                        return Err(SessionError::Store(e));
                    }
                    let mut closing = Vec::new();
                    let mut next_seats = HashMap::new();
                    for w in &meta.workers {
                        if let Some(mut seat) = s.seats.remove(&w.role.name) {
                            if changed_roles.contains(&w.role.name)
                                && let Some(agent) = seat.agent.take()
                            {
                                agent.conn.stop();
                                closing.push(agent);
                            }
                            next_seats.insert(w.role.name.clone(), seat);
                        } else if let Some(seat) = added_seats.remove(&w.role.name) {
                            next_seats.insert(w.role.name.clone(), seat);
                        }
                    }
                    closing.extend(s.stop_seats());
                    s.seats = next_seats;
                    s.meta = meta;
                    s.swarm_gen += 1;
                    s.publish_meta();
                    info!(session = %id, workflow = ?s.meta.workflow, workers = s.meta.workers.len(), notice = ?s.meta.run.swarm_notice, "Swarm updated");
                    let obsolete = old_file.filter(|f| f != &next_file);
                    (s.meta.clone(), closing, obsolete)
                }
            }
        };
        if let Some(old_file) = obsolete_prompt {
            remove_prompt_file(&self.root.join(id), &old_file);
        }
        for agent in &closing {
            close(agent).await;
        }
        Ok(updated)
    }

    fn tickets(&self) -> std::sync::MutexGuard<'_, HashMap<String, Ticket>> {
        self.tickets.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::super::disk::{MAIN, META};
    use super::super::{META_BYTES, Sessions};
    use crate::agents::Settings;
    use crate::store::{Kind, Thread};

    /// T120 (B455): while a delete has removed session.json, a started Worker's ACP id goes into memory only, and only within the size limit.
    #[test]
    fn a_worker_kept_during_a_delete_stays_in_memory_within_the_limit() {
        let root = crate::repo_tmp("swarm-keep-erased").join("sessions");
        let id = "0123456789abcdef0123456789abcdef";
        let home = root.join(id);
        fs::create_dir_all(&home).unwrap();
        Thread::open(&home.join(MAIN)).unwrap().append(Kind::Text { text: "hi".into() }).unwrap();
        let worker = json!({"role": {"name": "helper", "agent": "stub"}, "acp": null});
        let body = json!({"id": id, "dir": root, "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1, "workflow": "wf", "workers": [worker], "turns": 1});
        fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
        let sessions = Sessions::open(&root, Settings::default()).unwrap();
        let (kept, refused, acp, rev) = {
            let mut live = sessions.lock();
            let s = live.get_mut(id).unwrap();
            s.erased = true;
            let rev = s.meta.rev;
            let refused = sessions.keep_worker(s, "helper", &"x".repeat(META_BYTES)).is_err();
            let kept = sessions.keep_worker(s, "helper", "acp-1").is_ok();
            (kept, refused, s.meta.workers[0].acp.clone(), (rev, s.meta.rev))
        };
        let disk: serde_json::Value = serde_json::from_slice(&fs::read(home.join(META)).unwrap()).unwrap();
        drop(sessions);
        fs::remove_dir_all(root.parent().unwrap()).unwrap();
        assert!(refused, "an ACP id over the size limit is refused");
        assert!(kept && acp.as_deref() == Some("acp-1"), "{kept} {acp:?}");
        assert_eq!(rev.0, rev.1, "nothing is published while the delete runs");
        assert_eq!(disk["workers"][0]["acp"], serde_json::Value::Null, "session.json is not written");
    }
}

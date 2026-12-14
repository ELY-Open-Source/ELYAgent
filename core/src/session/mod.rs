use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio::sync::{Semaphore, broadcast, oneshot, watch};
use tokio::task::{AbortHandle, JoinHandle};
use tracing::{debug, error, info, warn};
use ts_rs::TS;

use crate::acp::{self, AcpError, Connection, Policy};
use crate::agents::{AgentError, Decl, Found, Settings};
use crate::agents_cache::{CatalogCache, ScanCache};
use crate::files::{self, FilesError};
use crate::protocol;
use crate::store::{self, Kind, Status, Thread};

mod config;
mod disk;
mod followup;
mod goal;
mod swarm;

use config::{AppliedConfig, SyncOutcome, open_session};

pub(crate) use disk::{canonical, new_id};
use disk::{MAIN, META, PROMPT, Stored, discard, init_home, now, reconcile_pending, save, valid_id};
pub use goal::{Brief, Progress, Run, TasksError};
use goal::Origin;
pub use swarm::{AskError, Asked, BLOCK, Swarm, Worker};

/// Name of the main thread in the protocol; Worker threads are named by their role.
pub const MAIN_THREAD: &str = "main";
const NOTES: usize = 4096;
const TITLE_CHARS: usize = 30;
/// How long stop or delete waits for a cancelled turn before aborting it.
const CANCEL_WAIT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(rename = "Session")]
pub struct Meta {
    pub id: String,
    pub dir: PathBuf,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    pub title: String,
    pub status: Status,
    /// The agent's ACP session id, set once the agent has opened the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp: Option<String>,
    /// The commit `files.diff` compares against, taken when the session was created; None outside a git work tree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// The workflow a Swarm session was created from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workers: Vec<Worker>,
    #[serde(default)]
    pub goal: bool,
    /// The checklist registered with `ely tasks`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks: Option<PathBuf>,
    /// The checklist's counts after the last turn or registration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<Progress>,
    /// Kept in session.json by `save`, never sent to the app.
    #[serde(skip)]
    #[ts(skip)]
    pub run: Run,
    /// Unix milliseconds.
    pub created: u64,
    /// Unix milliseconds of the last user message or status change.
    pub active: u64,
    // Monotonic per-Core revision bumped on every metadata publication so frontends ignore stale pushes or snapshots.
    #[serde(default)]
    pub rev: u64,
    // True while status is Running only because Goal is waiting out a retry delay (no active turn yet).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retrying: bool,
}

pub struct New {
    pub dir: PathBuf,
    pub agent: String,
    pub model: Option<String>,
    pub level: Option<String>,
    pub text: String,
    pub swarm: Option<Swarm>,
    pub goal: bool,
}

#[derive(Debug)]
pub enum SessionError {
    NotFound(String),
    NoThread { session: String, thread: String },
    NotDir(PathBuf),
    UnknownAgent(String),
    /// Another session is running in the same directory.
    DirBusy { dir: PathBuf, session: String },
    Running(String),
    Invalid(String),
    Files(FilesError),
    /// Starting the agent, forking or prompting failed.
    Agent(anyhow::Error),
    Store(anyhow::Error),
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "session {id} not found"),
            Self::NoThread { session, thread } => write!(f, "session {session} has no thread {thread}"),
            Self::NotDir(dir) => write!(f, "{} is not a directory", dir.display()),
            Self::UnknownAgent(id) => write!(f, "agent {id} is not declared"),
            Self::DirBusy { dir, session } => write!(f, "session {session} is already running in {}", dir.display()),
            Self::Running(id) => write!(f, "session {id} is running"),
            Self::Invalid(msg) => f.write_str(msg),
            Self::Files(e) => write!(f, "{e}"),
            Self::Agent(e) | Self::Store(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for SessionError {}

/// A change pushed to connected frontends.
#[derive(Debug, Clone)]
pub enum Note {
    /// The session's metadata, or None once it is deleted.
    Session { id: String, meta: Option<Meta> },
    Event { session: String, thread: String, event: store::Event },
}

/// One agent process hosting one session's ACP session and the follow-up forks of it.
struct Agent {
    conn: Connection,
    session: String,
    events: tokio::sync::Mutex<UnboundedReceiver<acp::Event>>,
    /// Worker mode of the declaration this process started from; follow-up forks switch to it.
    worker: Option<String>,
    /// The workflow prompt, taken by the first turn of a new main ACP session.
    preface: Mutex<Option<String>>,
    /// The model and level last confirmed applied to this live ACP session.
    applied: Mutex<AppliedConfig>,
    /// Spawn-time `(decl, Found, seq)` so hot catalog backfills never write old-process options under an upgraded CLI's cache entry.
    catalog_identity: Option<(Decl, Found, u64)>,
}

impl Agent {
    fn new(
        conn: Connection,
        session: String,
        events: UnboundedReceiver<acp::Event>,
        worker: Option<String>,
        preface: Option<String>,
        applied: AppliedConfig,
        catalog_identity: Option<(Decl, Found, u64)>,
    ) -> Self {
        Self { conn, session, events: tokio::sync::Mutex::new(events), worker, preface: Mutex::new(preface), applied: Mutex::new(applied), catalog_identity }
    }
}

type Reply = oneshot::Sender<Result<protocol::Answer, SessionError>>;
type AgentCaches = (OsString, Arc<ScanCache>, Arc<CatalogCache>);

/// Logs events the connection delivered to no session receiver: those sent before a receiver was set; ends with the connection.
async fn unrouted(mut raw: UnboundedReceiver<(String, acp::Event)>) {
    while let Some((sid, event)) = raw.recv().await {
        debug!(acp = %sid, ?event, "event before its session receiver was set dropped");
    }
}

struct Live {
    meta: Meta,
    thread: Thread,
    agent: Option<Arc<Agent>>,
    /// Number and abort handle of the running turn.
    turn: Option<(u64, AbortHandle)>,
    started: u64,
    /// Number of the last turn that ended; stop and delete wait on it.
    ended: watch::Sender<u64>,
    deleting: bool,
    notes: broadcast::Sender<Note>,
    rev: Arc<AtomicU64>,
    /// Held while the agent is started or closed, so the session never has two agent processes.
    link: Arc<tokio::sync::Mutex<()>>,
    /// Follow-ups waiting in the order asked; one task answers them while `asking`.
    asks: VecDeque<(String, Vec<protocol::FollowupTurn>, Reply)>,
    asking: bool,
    /// Worker threads and agents by role; empty outside Swarm.
    seats: HashMap<String, swarm::Seat>,
    /// Turns of Workers running at once.
    slots: Arc<Semaphore>,
    /// Set once delete removes the session, so Worker agents still starting give up.
    closed: watch::Sender<bool>,
    /// Bumped on delete or pre-agent stop so any in-flight `connect` cancels and releases `link`.
    cancel_connect: watch::Sender<u64>,
    /// Turn number whose prompt has already been dispatched to the agent.
    prompting: u64,
    /// Stop or delete asked the running turn to end; only messages sent after the stop follow it.
    stopping: bool,
    /// Messages sent while a turn runs, sent together when it ends; a stop drops those sent before it.
    queued: Vec<String>,
    /// The running turn still waits out its delay; stop aborts it at once.
    delayed: bool,
    /// Generation bumped on every Goal switch so a turn only clears the brief generation it carried.
    brief_gen: u64,
    /// Brief generation carried by the running turn's prompt, if any.
    carried_brief: Option<u64>,
    /// Bumped by each `ely tasks`, so a count taken before a registration is dropped.
    registered: u64,
}

impl Live {
    fn new(meta: Meta, thread: Thread, seats: HashMap<String, swarm::Seat>, notes: broadcast::Sender<Note>, rev: Arc<AtomicU64>) -> Self {
        Self {
            meta,
            thread,
            seats,
            slots: swarm::slots(),
            closed: watch::Sender::new(false),
            cancel_connect: watch::Sender::new(0),
            prompting: 0,
            stopping: false,
            queued: Vec::new(),
            delayed: false,
            brief_gen: 0,
            carried_brief: None,
            registered: 0,
            agent: None,
            turn: None,
            started: 0,
            ended: watch::Sender::new(0),
            deleting: false,
            notes,
            rev,
            link: Arc::default(),
            asks: VecDeque::new(),
            asking: false,
        }
    }

    fn record(&mut self, kind: Kind) -> anyhow::Result<()> {
        let event = self.thread.append(kind)?;
        self.publish(vec![event]);
        Ok(())
    }

    /// Pushes new events of the main thread; a send fails only when no frontend is connected.
    fn publish(&self, events: Vec<store::Event>) {
        for event in events {
            self.notes.send(Note::Event { session: self.meta.id.clone(), thread: MAIN_THREAD.to_owned(), event }).ok();
        }
    }

    fn publish_meta(&mut self) {
        self.meta.rev = self.rev.fetch_add(1, Ordering::Relaxed);
        self.notes.send(Note::Session { id: self.meta.id.clone(), meta: Some(self.meta.clone()) }).ok();
    }

    // All mid-turn metadata writers (goal/config/defaults/register/keep/keep_worker/halt) persist through here; raw `save` is only for init_home, open, start/rollback, wakeup under !stopping, and end.
    pub(super) fn save_meta(&self, root: &Path, meta: &Meta, stopping_now: bool) -> anyhow::Result<()> {
        if self.stopping || stopping_now {
            let mut disk = meta.clone();
            disk.status = Status::Waiting;
            disk.retrying = false;
            disk.run.pending.clear();
            disk.run.pending_seq = None;
            disk.run.resume = false;
            return save(root, &disk);
        }
        save(root, meta)
    }

    /// Saves the new status before recording it, so the metadata never claims less than the thread shows.
    fn set_status(&mut self, root: &Path, status: Status) -> anyhow::Result<()> {
        let retrying = status == Status::Running && self.meta.retrying;
        let meta = Meta { status, retrying, active: now()?, ..self.meta.clone() };
        save(root, &meta)?;
        self.meta = meta;
        self.publish_meta();
        self.record(Kind::Status { status })
    }

    /// Ends a turn in memory even when session.json cannot be saved; the failure goes to the log and the thread.
    fn end(&mut self, root: &Path, status: Status) {
        let id = self.meta.id.clone();
        self.meta.status = status;
        self.meta.retrying = false;
        let saved = now().and_then(|at| {
            self.meta.active = at;
            save(root, &self.meta)
        });
        if let Err(e) = saved {
            error!(session = %id, error = %format!("{e:#}"), "cannot save the turn end; session.json still says running");
            if let Err(w) = self.record(Kind::Error { message: format!("{e:#}"), kind: Some(protocol::ErrorKind::Store) }) {
                error!(session = %id, error = %format!("{w:#}"), "cannot record the save failure");
            }
        }
        self.publish_meta();
        match self.record(Kind::Status { status }) {
            Ok(()) => info!(session = %id, ?status, "turn ended"),
            Err(e) => error!(session = %id, error = %format!("{e:#}"), "cannot record turn end"),
        }
    }
}

/// Clears `deleting` unless the deletion got past removing session.json.
struct Deleting<'a> {
    sessions: &'a Arc<Sessions>,
    id: &'a str,
    armed: bool,
}

impl Drop for Deleting<'_> {
    fn drop(&mut self) {
        if self.armed
            && let Some(s) = self.sessions.lock().get_mut(self.id)
        {
            s.deleting = false;
            info!(session = %self.id, "delete abandoned");
            self.sessions.resume_runners(self.id, s);
            self.sessions.resume_asks(self.id, s);
        }
    }
}

/// All sessions of this machine; each lives in `<root>/<id>/` with `session.json` and the main thread `main.jsonl`.
pub struct Sessions {
    root: PathBuf,
    /// Checked each time an agent starts, so a turn never runs an agent or model the settings no longer allow.
    settings: Mutex<Settings>,
    live: Mutex<HashMap<String, Live>>,
    notes: broadcast::Sender<Note>,
    /// Consults asked with `ely ask`, by ticket.
    tickets: Mutex<HashMap<String, swarm::Ticket>>,
    /// Optional scan & catalog caches installed by Core so live sessions refresh cached models/levels.
    caches: Mutex<Option<AgentCaches>>,
    /// Monotonic revision counter shared with every `Live` session for stale push/snapshot filtering.
    rev: Arc<AtomicU64>,
}

/// The first message with whitespace runs collapsed, cut to TITLE_CHARS characters; applied on create and on load.
fn title(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(TITLE_CHARS).collect()
}

impl Sessions {
    /// Loads every session under `root`; running sessions of a previous Core become waiting.
    pub fn open(root: &Path, settings: Settings) -> anyhow::Result<Arc<Self>> {
        fs::create_dir_all(root).with_context(|| format!("create {}", root.display()))?;
        let mut live = HashMap::new();
        let notes = broadcast::Sender::new(NOTES);
        let rev = Arc::new(AtomicU64::new(1));
        for entry in fs::read_dir(root).with_context(|| format!("list {}", root.display()))? {
            let entry = entry.with_context(|| format!("list {}", root.display()))?;
            let dir = entry.path();
            if !entry.file_type().with_context(|| format!("stat {}", dir.display()))?.is_dir() {
                warn!(path = %dir.display(), "not a session directory; skipped");
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            ensure!(valid_id(&name), "{} is not a session directory name", dir.display());
            let meta_path = dir.join(META);
            match fs::symlink_metadata(&meta_path) {
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    discard(&dir)?;
                    warn!(dir = %dir.display(), "session directory without session.json removed");
                    continue;
                }
                Err(e) => return Err(e).with_context(|| format!("stat {}", meta_path.display())),
                Ok(m) => ensure!(m.is_file(), "{} is not a regular file", meta_path.display()),
            }
            let body = fs::read(&meta_path).with_context(|| format!("read {}", meta_path.display()))?;
            let Stored { mut meta, run } = serde_json::from_slice::<Stored<Meta>>(&body).with_context(|| format!("parse {}", meta_path.display()))?;
            meta.run = run;
            meta.title = title(&meta.title);
            meta.rev = rev.fetch_add(1, Ordering::Relaxed);
            ensure!(meta.id == name, "{} holds session id {}", dir.display(), meta.id);
            let mut thread = Thread::open(&dir.join(MAIN))?;
            let mut events = store::read(&dir.join(MAIN), 0, usize::MAX)?;
            reconcile_pending(&mut thread, &meta, &mut events)?;
            if events.is_empty() {
                drop(thread);
                discard(&dir)?;
                warn!(dir = %dir.display(), "session without any event removed");
                continue;
            }
            let last = events.iter().rev().find_map(|e| match e.kind {
                Kind::Status { status } => Some(status),
                _ => None,
            });
            let seats = swarm::seats(&dir, &meta.workers)?;
            let mut session = Live::new(meta, thread, seats, notes.clone(), rev.clone());
            if session.meta.status == Status::Running {
                session.meta.retrying = false;
                session.meta.run.pending_seq = None;
                session.meta.run.resume = session.meta.goal;
                session.set_status(root, Status::Waiting)?;
                info!(session = %name, goal = session.meta.goal, resume = session.meta.run.resume, "running session from the last Core marked waiting");
            } else {
                if session.meta.retrying {
                    session.meta.retrying = false;
                    save(root, &session.meta)?;
                }
                if last.is_some_and(|s| s != session.meta.status) {
                    session.record(Kind::Status { status: session.meta.status })?;
                    info!(session = %name, status = ?session.meta.status, "thread status aligned with session.json");
                }
            }
            live.insert(name, session);
        }
        info!(root = %root.display(), sessions = live.len(), "sessions loaded");
        Ok(Arc::new(Self { root: root.to_owned(), settings: Mutex::new(settings), live: Mutex::new(live), notes, tickets: Mutex::default(), caches: Mutex::default(), rev }))
    }

    pub(crate) fn set_caches(&self, path: OsString, scan: Arc<ScanCache>, catalog: Arc<CatalogCache>) {
        *self.caches.lock().unwrap_or_else(|e| e.into_inner()) = Some((path, scan, catalog));
    }

    /// Replaces the agent settings after they change; agents already running keep going until their session reconnects.
    pub fn set_settings(&self, settings: Settings) {
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings;
    }

    /// Every session change and new event from now on; a receiver that falls behind gets `Lagged`.
    pub fn subscribe(&self) -> broadcast::Receiver<Note> {
        self.notes.subscribe()
    }

    /// Sessions by most recent activity first.
    pub fn list(&self) -> Vec<Meta> {
        let mut metas: Vec<Meta> = self.lock().values().map(|l| l.meta.clone()).collect();
        metas.sort_by_key(|m| std::cmp::Reverse(m.active));
        metas
    }

    /// The directory and diff base of a session, for the file views.
    pub fn files(&self, id: &str) -> Result<(PathBuf, Option<String>), SessionError> {
        let live = self.lock();
        let meta = &live.get(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?.meta;
        Ok((meta.dir.clone(), meta.base.clone()))
    }

    /// The file of the main thread or of a Worker role's thread.
    pub fn thread_path(&self, id: &str, thread: &str) -> Result<PathBuf, SessionError> {
        let live = self.lock();
        let s = live.get(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        match thread {
            MAIN_THREAD => Ok(self.root.join(id).join(MAIN)),
            role if s.seats.contains_key(role) => Ok(self.root.join(id).join(swarm::thread_file(role))),
            _ => Err(SessionError::NoThread { session: id.to_owned(), thread: thread.to_owned() }),
        }
    }

    /// Creates a session bound to the resolved `new.dir` and sends its first message; session.json is the commit point.
    pub fn create(self: &Arc<Self>, new: New) -> Result<Meta, SessionError> {
        if !self.settings.lock().unwrap_or_else(|e| e.into_inner()).decls().iter().any(|d| d.id == new.agent) {
            return Err(SessionError::UnknownAgent(new.agent));
        }
        let dir = canonical(&new.dir).map_err(|_| SessionError::NotDir(new.dir.clone()))?;
        if !dir.is_dir() {
            return Err(SessionError::NotDir(dir));
        }
        let base = files::base(&dir).map_err(SessionError::Files)?;
        let id = new_id().map_err(SessionError::Store)?;
        let at = now().map_err(SessionError::Store)?;
        let mut live = self.lock();
        busy(&live, &dir, &id)?;
        let meta = Meta {
            id: id.clone(),
            dir,
            agent: new.agent,
            model: new.model,
            level: new.level,
            title: title(&new.text),
            status: Status::Waiting,
            retrying: false,
            acp: None,
            base,
            workflow: new.swarm.as_ref().map(|s| s.workflow.clone()),
            workers: new.swarm.iter().flat_map(|s| &s.workers).map(|role| Worker { role: role.clone(), acp: None }).collect(),
            goal: new.goal,
            tasks: None,
            progress: None,
            run: Run { brief: if new.goal { Brief::Start } else { Brief::None }, ..Run::default() },
            created: at,
            active: at,
            rev: self.rev.fetch_add(1, Ordering::Relaxed),
        };
        let home = self.root.join(&id);
        let prompt = new.swarm.map(|s| s.prompt);
        let (thread, seats) = init_home(&self.root, &meta, prompt.as_deref())?;
        info!(session = %id, dir = %meta.dir.display(), agent = %meta.agent, "session created");
        live.insert(id.clone(), Live::new(meta, thread, seats, self.notes.clone(), self.rev.clone()));
        if let Err(e) = self.start(&mut live, &id, vec![new.text], Duration::ZERO, Origin::User) {
            drop(live.remove(&id));
            if let Err(r) = discard(&home) {
                error!(dir = %home.display(), error = %format!("{r:#}"), "cannot remove a session whose first message failed");
            }
            return Err(e);
        }
        Ok(live[&id].meta.clone())
    }

    /// Runs one turn with `text`; while a turn runs the message waits and goes out when that turn ends.
    pub fn send(self: &Arc<Self>, id: &str, text: String) -> Result<(), SessionError> {
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        if s.meta.status == Status::Running {
            s.queued.push(text);
            info!(session = %id, queued = s.queued.len(), "message queued until the turn ends");
            return Ok(());
        }
        self.start(&mut live, id, vec![text], Duration::ZERO, Origin::User)
    }

    /// Runs one turn with the messages after `delay`; user messages restart Goal's counts, a retry's messages are already in the thread. A running session or a busy directory refuses it.
    fn start(self: &Arc<Self>, live: &mut HashMap<String, Live>, id: &str, texts: Vec<String>, delay: Duration, origin: Origin) -> Result<(), SessionError> {
        let session = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        if session.turn.is_some() {
            return Err(SessionError::Running(id.to_owned()));
        }
        busy(live, &session.meta.dir, id)?;
        let session = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let before = session.meta.clone();
        let retrying = !delay.is_zero();
        let mut meta = Meta { status: Status::Running, retrying, active: now().map_err(SessionError::Store)?, ..before.clone() };
        (meta.run.pending, meta.run.resume) = (texts.clone(), false);
        meta.run.pending_seq = match origin {
            Origin::Retry => None,
            _ => Some(session.thread.next_seq()),
        };
        if origin == Origin::User {
            (meta.run.idle, meta.run.failures) = (0, 0);
        }
        save(&self.root, &meta).map_err(SessionError::Store)?;
        let mut prompt = texts.join("\n\n");
        if let Some(extra) = before.run.brief.text() {
            prompt = format!("{prompt}\n\n{extra}");
        }
        let mut kinds: Vec<Kind> = match origin {
            Origin::Retry => Vec::new(),
            _ => texts.into_iter().map(|text| Kind::User { text }).collect(),
        };
        kinds.push(Kind::Status { status: Status::Running });
        let events = match session.thread.append_all(kinds) {
            Ok(events) => events,
            Err(e) => {
                if let Err(r) = save(&self.root, &before) {
                    error!(session = %id, error = %format!("{r:#}"), "cannot restore session.json after a failed start");
                }
                return Err(SessionError::Store(e));
            }
        };
        session.meta = meta;
        session.carried_brief = (!before.run.brief.is_none()).then_some(session.brief_gen);
        session.publish(events);
        session.publish_meta();
        session.started += 1;
        let n = session.started;
        let (sessions, owned) = (self.clone(), id.to_owned());
        let inner = tokio::spawn(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
                let mut live = sessions.lock();
                if let Some(s) = live.get_mut(&owned)
                    && !s.stopping
                    && !s.deleting
                    && s.turn.as_ref().map(|(m, _)| *m) == Some(n)
                {
                    s.delayed = false;
                    if s.meta.retrying {
                        s.meta.retrying = false;
                        if let Err(e) = save(&sessions.root, &s.meta) {
                            error!(session = %owned, error = %format!("{e:#}"), "cannot save retry wakeup");
                        }
                        s.publish_meta();
                    }
                }
            }
            sessions.turn(owned, n, prompt).await
        });
        session.turn = Some((n, inner.abort_handle()));
        session.delayed = !delay.is_zero();
        tokio::spawn(self.clone().supervise(id.to_owned(), n, inner));
        info!(session = %id, turn = n, ?origin, delay_s = delay.as_secs(), "turn started");
        Ok(())
    }

    /// Cancels the running turn and waits for it to end; the session becomes waiting.
    pub async fn stop(&self, id: &str) -> Result<(), SessionError> {
        self.halt(id).await
    }

    /// Stops the session, ends its agent and removes its files; no turn can start once deletion begins.
    pub async fn delete(self: &Arc<Self>, id: &str) -> Result<(), SessionError> {
        {
            let mut live = self.lock();
            let session = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            session.deleting = true;
            session.cancel_connect.send_modify(|v| *v += 1);
        }
        let mut guard = Deleting { sessions: self, id, armed: true };
        self.halt(id).await?;
        let link = self.lock().get(id).map(|s| s.link.clone()).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let _held = link.lock().await;
        let dir = self.root.join(id);
        let (mut session, workers) = {
            let mut live = self.lock();
            fs::remove_file(dir.join(META)).with_context(|| format!("remove {}", dir.join(META).display())).map_err(SessionError::Store)?;
            let mut session = live.remove(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if let Some(agent) = &session.agent {
                agent.conn.stop();
            }
            let workers = session.stop_seats();
            session.closed.send_replace(true);
            (session, workers)
        };
        guard.armed = false;
        self.drop_tickets(id, false);
        for (_, _, reply) in session.asks.drain(..) {
            if reply.send(Err(SessionError::NotFound(id.to_owned()))).is_err() {
                debug!(session = %id, "queued follow-up left before delete");
            }
        }
        self.notes.send(Note::Session { id: id.to_owned(), meta: None }).ok();
        for agent in session.agent.iter().chain(&workers) {
            close(agent).await;
        }
        drop(session.thread);
        drop(session.seats);
        fs::remove_dir_all(&dir).with_context(|| format!("remove {}", dir.display())).map_err(SessionError::Store)?;
        info!(session = %id, "session deleted");
        Ok(())
    }

    /// Cancels the turn running now and waits for that turn to end; after CANCEL_WAIT it is aborted. Holds no state across awaits.
    async fn halt(&self, id: &str) -> Result<(), SessionError> {
        let (n, mut ended) = {
            let mut live = self.lock();
            let session = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if session.turn.is_some() {
                let first = !session.stopping;
                session.stopping = true;
                if !session.queued.is_empty() {
                    info!(session = %id, dropped = session.queued.len(), "stop drops the messages queued before it");
                    session.queued.clear();
                }
                if first && let Err(e) = session.save_meta(&self.root, &session.meta, true) {
                    error!(session = %id, error = %format!("{e:#}"), "cannot save stopping state before turn ends");
                }
            }
            let Some((n, abort)) = &session.turn else { return Ok(()) };
            if session.agent.is_none() || session.prompting != *n {
                session.cancel_connect.send_modify(|v| *v += 1);
            }
            match &session.agent {
                _ if session.delayed => {
                    abort.abort();
                    info!(session = %id, turn = n, "turn aborted during its delay");
                }
                Some(agent) if session.prompting == *n => match agent.conn.cancel(&agent.session) {
                    Ok(()) => info!(session = %id, turn = n, "cancel sent"),
                    Err(e) => error!(session = %id, turn = n, error = %e, "cancel failed"),
                },
                Some(_) => {
                    info!(session = %id, turn = n, "stop marked before prompt was sent");
                }
                None => {
                    abort.abort();
                    info!(session = %id, turn = n, "turn aborted before its agent was ready");
                }
            }
            (*n, session.ended.subscribe())
        };
        if tokio::time::timeout(CANCEL_WAIT, ended.wait_for(|e| *e >= n)).await.is_err() {
            warn!(session = %id, turn = n, "turn did not end after cancel; aborting it");
            if let Some((m, abort)) = self.lock().get(id).and_then(|s| s.turn.as_ref())
                && *m == n
            {
                abort.abort();
            }
            if ended.wait_for(|e| *e >= n).await.is_err() {
                debug!(session = %id, turn = n, "session removed while its turn ended");
            }
        }
        Ok(())
    }

    /// The single place a turn ends: records any error, closes a failed, aborted, or config-interrupted agent, then marks the end.
    async fn supervise(self: Arc<Self>, id: String, n: u64, inner: JoinHandle<anyhow::Result<bool>>) {
        let (status, failure, close_agent, aborted) = match inner.await {
            Ok(Ok(close_agent)) => (Status::Waiting, None, close_agent, false),
            Ok(Err(e)) => (Status::Stuck, Some((format!("{e:#}"), protocol::ErrorKind::of(&e))), true, false),
            Err(e) if e.is_cancelled() => (Status::Waiting, None, true, true),
            Err(e) => (Status::Stuck, Some((format!("turn task failed: {e}"), None)), true, false),
        };
        let link = self.lock().get(&id).map(|s| s.link.clone()).filter(|_| close_agent);
        let _held = match &link {
            Some(link) => Some(link.lock().await),
            None => None,
        };
        let agent = {
            let mut live = self.lock();
            live.get_mut(&id).and_then(|s| {
                if let Some((message, kind)) = &failure {
                    error!(session = %id, turn = n, error = %message, ?kind, "turn failed");
                    if let Err(w) = s.record(Kind::Error { message: message.clone(), kind: *kind }) {
                        error!(session = %id, error = %format!("{w:#}"), "cannot record turn error");
                    }
                }
                if aborted {
                    info!(session = %id, turn = n, "turn aborted");
                }
                let agent = close_agent.then(|| s.agent.take()).flatten();
                if let Some(agent) = &agent {
                    agent.conn.stop();
                }
                agent
            })
        };
        if let Some(agent) = agent {
            close(&agent).await;
        }
        self.finish(&id, n, status).await;
    }

    /// Ends the turn and starts what follows it: queued messages, or Goal's next turn after reading its checklist off the lock.
    async fn finish(self: &Arc<Self>, id: &str, n: u64, status: Status) {
        let meta = self.lock().get(id).filter(|s| s.meta.goal && !s.stopping && status == Status::Waiting).map(|s| (s.meta.clone(), s.registered));
        let seen = match meta {
            Some((meta, registered)) => match tokio::task::spawn_blocking(move || goal::see(&meta, registered)).await {
                Ok(seen) => Some(seen),
                Err(e) => {
                    error!(session = %id, error = %e, "Goal count task failed");
                    None
                }
            },
            None => None,
        };
        let mut live = self.lock();
        let Some(session) = live.get_mut(id) else {
            debug!(session = %id, turn = n, "turn ended after the session was removed");
            return;
        };
        if session.turn.as_ref().map(|(m, _)| *m) != Some(n) {
            error!(session = %id, turn = n, "turn end does not match the running turn");
            return;
        }
        session.turn = None;
        session.delayed = false;
        let next = session.next(status, seen);
        session.ended.send_replace(n);
        self.resume_asks(id, session);
        self.drop_tickets(id, true);
        let Some((texts, delay, origin)) = next.start else {
            session.end(&self.root, next.status);
            return;
        };
        if let Err(e) = self.start(&mut live, id, texts, delay, origin) {
            error!(session = %id, error = %e, "cannot start the next turn");
            if let Some(s) = live.get_mut(id) {
                if let Err(w) = s.record(Kind::Error { message: e.to_string(), kind: None }) {
                    error!(session = %id, error = %format!("{w:#}"), "cannot record the failed next turn");
                }
                s.end(&self.root, Status::Stuck);
            }
        }
    }

    /// The session's running agent, started first if there is none; cancels startup if stop or delete fires meanwhile.
    async fn agent(&self, id: &str) -> anyhow::Result<Arc<Agent>> {
        let (link, mut cancel, epoch) = {
            let live = self.lock();
            let s = live.get(id).filter(|s| !s.deleting && !s.stopping).ok_or_else(|| AcpError::UnknownSession(id.to_owned()))?;
            (s.link.clone(), s.cancel_connect.subscribe(), *s.cancel_connect.borrow())
        };
        let _held = tokio::select! {
            biased;
            _ = cancel.wait_for(|v| *v != epoch) => bail!("session {id} stopped or deleted while waiting for agent"),
            held = link.lock() => held,
        };
        let kept = {
            let live = self.lock();
            let s = live
                .get(id)
                .filter(|s| !s.deleting && !s.stopping && *s.cancel_connect.borrow() == epoch)
                .ok_or_else(|| AcpError::UnknownSession(id.to_owned()))?;
            s.agent.clone()
        };
        match kept {
            Some(agent) => Ok(agent),
            None => self.connect(id, cancel, epoch).await,
        }
    }

    fn turn_cancelled(&self, id: &str, n: u64) -> bool {
        self.lock().get(id).is_none_or(|s| s.stopping || s.deleting || s.turn.as_ref().map(|(m, _)| *m) != Some(n))
    }

    /// Runs one turn; returns `Ok(true)` when the hot agent must be closed (e.g., stop interrupted an in-flight `set_config` RPC).
    async fn turn(self: Arc<Self>, id: String, n: u64, text: String) -> anyhow::Result<bool> {
        let id = id.as_str();
        if self.turn_cancelled(id, n) {
            info!(session = %id, turn = n, "turn stopped before agent was acquired");
            return Ok(false);
        }
        let agent = match self.agent(id).await {
            Ok(agent) => agent,
            Err(e) if self.turn_cancelled(id, n) => {
                info!(session = %id, turn = n, error = %format!("{e:#}"), "turn stopped while acquiring agent");
                return Ok(false);
            }
            Err(e) => return Err(e),
        };
        let mut events = agent.events.lock().await;
        // Consume any idle-time notifications (such as ConfigOptionUpdate drift) before checking applied config; `start()` already recorded this turn's User/Running events.
        while let Ok(event) = events.try_recv() {
            self.event(id, &agent, event)?;
        }
        let rx = loop {
            match self.sync_config(id, n, &agent).await? {
                SyncOutcome::Ready => {}
                SyncOutcome::Cancelled => {
                    info!(session = %id, turn = n, "turn stopped before prompt was sent");
                    return Ok(false);
                }
                SyncOutcome::CloseAgent => return Ok(true),
            }
            let mut live = self.lock();
            let Some(s) = live.get_mut(id).filter(|s| !s.stopping && !s.deleting && s.turn.as_ref().map(|(m, _)| *m) == Some(n)) else {
                info!(session = %id, turn = n, "turn stopped before prompt was sent");
                return Ok(false);
            };
            if agent.needs_config(&s.meta.model, &s.meta.level) {
                continue;
            }
            let mut preface = agent.preface.lock().unwrap_or_else(|e| e.into_inner());
            let body = match preface.as_deref() {
                Some(prompt) => format!("{prompt}\n\n{text}"),
                None => text,
            };
            let rx = agent.conn.start_prompt(&agent.session, &body)?;
            *preface = None;
            s.prompting = n;
            break rx;
        };
        let prompt = async move { rx.await.map_err(|_| AcpError::Agent("connection closed before response".into()))? };
        tokio::pin!(prompt);
        loop {
            tokio::select! {
                biased;
                Some(event) = events.recv() => self.event(id, &agent, event)?,
                turn = &mut prompt => {
                    let turn = turn?;
                    while let Ok(event) = events.try_recv() {
                        self.event(id, &agent, event)?;
                    }
                    info!(session = %id, stop = ?turn.stop_reason, "agent turn finished");
                    return Ok(false);
                }
            }
        }
    }

    /// Records one agent event; a failed write ends the turn so the thread never silently loses events.
    fn event(&self, id: &str, agent: &Agent, event: acp::Event) -> anyhow::Result<()> {
        let kind = match event {
            acp::Event::Text(text) => Kind::Text { text },
            acp::Event::Tool(tool) => Kind::Tool(tool),
            acp::Event::Config(options) => {
                debug!(session = %id, "config update");
                agent.update_options(options);
                return Ok(());
            }
            acp::Event::ModeLost(mode) => Kind::Error { message: AcpError::ModeLost(mode).to_string(), kind: Some(protocol::ErrorKind::ModeLost) },
        };
        let mut live = self.lock();
        let session = live.get_mut(id).ok_or_else(|| anyhow!("session {id} removed during its turn"))?;
        session.record(kind).context("record agent event")
    }

    /// Probes CLI version first, then verifies the agent and model are enabled right before starting, opens/resumes ACP, and keeps the agent.
    async fn connect(&self, id: &str, mut cancel: watch::Receiver<u64>, epoch: u64) -> anyhow::Result<Arc<Agent>> {
        let meta = self.lock().get(id).map(|s| s.meta.clone()).ok_or_else(|| AcpError::UnknownSession(id.to_owned()))?;
        let started = async {
            let decl_hint = self.usable(&meta).ok();
            let cat_ctx = match decl_hint.as_ref() {
                Some(d) => self.prepare_catalog(d).await,
                None => None,
            };
            let decl = self.usable(&meta)?;
            let cat_ctx = cat_ctx.filter(|_| decl_hint.as_ref() == Some(&decl));
            let (tx, raw) = unbounded_channel();
            let conn = Connection::start(&decl.command, &decl.main.args, tx).await?;
            tokio::spawn(unrouted(raw));
            let mode = decl.main.mode.as_deref();
            let (res, options) = open_session(&conn, &meta.dir, meta.acp.as_deref(), Policy::Approve, mode, [&meta.model, &meta.level], &meta.run.default_levels).await;
            let identity = cat_ctx.as_ref().map(|(found, seq)| (decl.clone(), found.clone(), *seq));
            self.record_catalog(decl.clone(), cat_ctx, options, false);
            match res {
                Ok(opened) => Ok((conn, opened, decl.worker.mode, identity)),
                Err(e) => {
                    if let Err(c) = conn.close().await {
                        warn!(session = %id, error = %c, "agent close after failed open");
                    }
                    Err(anyhow::Error::from(e))
                }
            }
        };
        let (conn, opened, worker_mode, identity) = tokio::select! {
            started = started => started?,
            _ = cancel.wait_for(|v| *v != epoch) => {
                info!(session = %id, "agent startup cancelled by stop or delete");
                bail!("session {id} stopped or deleted while its agent started");
            }
        };
        let preface = match (&meta.workflow, &meta.acp) {
            (Some(_), None) => {
                let path = self.root.join(id).join(PROMPT);
                match fs::read_to_string(&path).with_context(|| format!("read {}", path.display())) {
                    Ok(prompt) => Some(prompt),
                    Err(e) => {
                        if let Err(c) = conn.close().await {
                            warn!(session = %id, error = %c, "agent close after the workflow prompt could not be read");
                        }
                        return Err(e);
                    }
                }
            }
            _ => None,
        };
        let (to_main, rx) = unbounded_channel();
        conn.deliver(&opened.id, to_main);
        let agent = Arc::new(Agent::new(conn, opened.id, rx, worker_mode, preface, opened.applied, identity));
        match self.keep(id, epoch, &agent)? {
            true => {
                info!(session = %id, acp = %agent.session, "agent connected");
                Ok(agent)
            }
            false => {
                close(&agent).await;
                Err(AcpError::UnknownSession(id.to_owned()).into())
            }
        }
    }

    fn usable(&self, meta: &Meta) -> Result<Decl, AgentError> {
        self.settings.lock().unwrap_or_else(|e| e.into_inner()).usable(&meta.agent, meta.model.as_deref())
    }

    /// Stores the agent and its ACP session id; false when the session is gone or startup was cancelled. The turn's error path closes the agent if saving fails.
    fn keep(&self, id: &str, epoch: u64, agent: &Arc<Agent>) -> anyhow::Result<bool> {
        let mut live = self.lock();
        let Some(s) = live.get_mut(id).filter(|s| !s.deleting && !s.stopping && *s.cancel_connect.borrow() == epoch) else { return Ok(false) };
        s.agent = Some(agent.clone());
        let defaults = agent.applied.lock().unwrap_or_else(|e| e.into_inner()).default_levels.clone();
        if s.meta.acp.as_deref() != Some(agent.session.as_str()) || s.meta.run.default_levels != defaults {
            let mut meta = Meta { acp: Some(agent.session.clone()), ..s.meta.clone() };
            meta.run.default_levels = defaults;
            s.save_meta(&self.root, &meta, false)?;
            s.meta = meta;
        }
        Ok(true)
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Live>> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn busy(live: &HashMap<String, Live>, dir: &Path, id: &str) -> Result<(), SessionError> {
    match live.values().find(|s| s.meta.id != id && s.meta.status == Status::Running && s.meta.dir == dir) {
        Some(other) => Err(SessionError::DirBusy { dir: other.meta.dir.clone(), session: other.meta.id.clone() }),
        None => Ok(()),
    }
}

/// Ends the agent process and waits for it to exit; follow-ups still using it fail with a closed connection.
async fn close(agent: &Agent) {
    if let Err(e) = agent.conn.close().await {
        warn!(acp = %agent.session, error = %e, "agent close");
    }
}

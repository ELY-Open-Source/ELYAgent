use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, bail, ensure};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::sync::{Semaphore, broadcast, oneshot, watch};
use tokio::task::AbortHandle;
use tracing::{debug, error, info, warn};
use ts_rs::TS;
use unicode_segmentation::UnicodeSegmentation;

use crate::acp::{self, Connection};
use crate::agents::{Decl, Found, Settings};
use crate::agents_cache::{CatalogCache, ScanCache};
use crate::files::{self, FilesError};
use crate::protocol;
use crate::store::{self, Kind, Status, Thread};

mod attach;
mod config;
mod disk;
mod followup;
mod goal;
mod life;
mod limit;
#[cfg(test)]
mod props;
mod queue;
mod rewind;
mod swarm;
mod turn;

use attach::Message;
use config::{AppliedConfig, open_session};

pub use disk::meta_bytes;
pub(crate) use disk::{canonical, new_id, now, valid_id};
use disk::{MAIN, META, PROMPT, Stored, discard, init_home, prompt_file, prune_prompts, reconcile_pending, remove_prompt_file, save, valid_prompt_file};
pub use goal::{Brief, Progress, Run, SwarmNotice, TasksError};
pub use life::Attention;
pub use queue::Queued;
pub use rewind::Rewound;
use goal::Origin;
pub use swarm::{AskError, Asked, BLOCK, Swarm, Worker};

/// Bytes of session JSON one `sessions.list` page holds beyond its first session.
pub const LIST_PAGE_BYTES: usize = 1 << 20;
/// Most bytes of slash-command JSON kept for a session, so one session always fits a list page frame.
pub const COMMANDS_BYTES: usize = 256 << 10;
/// Most bytes of a session's JSON as `meta_bytes` counts it; a save past it fails, so one list page fits a frame.
pub const META_BYTES: usize = LIST_PAGE_BYTES;
/// Name of the main thread in the protocol; Worker threads are named by their role.
pub const MAIN_THREAD: &str = "main";
const NOTES: usize = 4096;
const TITLE_CHARS: usize = 30;
/// Longest title in characters, from the first message or `session.update`.
const TITLE_MAX: usize = 200;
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
    /// The Goal's turn and token limits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<protocol::GoalLimit>,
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
    /// Slash commands the agent last offered for this session.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<acp::Command>,
    /// The context window as the agent last reported it; saved with other metadata changes, cleared when a new agent starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Window>,
    /// Unix milliseconds when Goal's next try starts, while status is Running only to wait out a retry delay or a usage limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Permission::is_auto")]
    pub permission: Permission,
    /// Ids of forwarded permission requests waiting for `session.permit`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permits: Vec<String>,
    /// Messages sent while a turn runs, in sending order; kept across a stop and a restart.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub queue: Vec<Queued>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archived: bool,
    /// Main-thread sequence the user has read up to; sessions from before read tracking open as read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub seen: Option<u64>,
    /// Main-thread sequence of the last turn end; unread while above `seen`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ended: Option<u64>,
    /// Set when a turn ends, cleared when the next starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention: Option<Attention>,
    /// The turn the files were rewound to before, undoable until an undo or the next prompt; named apart from `Run.rewound`, which shares session.json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub undoable: Option<u64>,
    /// The pull request of the folder's branch when `session.git` last read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pr: Option<protocol::Pr>,
    /// The automation that opened this session as one of its runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub automation: Option<String>,
}

/// How the main agent's permission requests are answered: approved, forwarded to the user, or by read-only rules in the agent's plan mode if it has one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    #[default]
    Auto,
    Ask,
    Plan,
}

impl Permission {
    pub(crate) fn is_auto(&self) -> bool {
        *self == Self::Auto
    }

    fn policy(self) -> acp::Policy {
        match self {
            Self::Auto => acp::Policy::Approve,
            Self::Ask => acp::Policy::Ask,
            Self::Plan => acp::Policy::Plan,
        }
    }
}

/// Context window tokens in use and its size, with the session's cumulative cost once the agent reports one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Window {
    pub used: u64,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cost: Option<Cost>,
}

/// An agent-reported cumulative cost: `amount` in `unit` (an ISO 4217 code such as USD, or another unit such as credits).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Cost {
    pub amount: f64,
    pub unit: String,
}

pub struct New {
    pub dir: PathBuf,
    pub agent: String,
    pub model: Option<String>,
    pub level: Option<String>,
    pub text: String,
    pub attach: Vec<protocol::Attach>,
    pub swarm: Option<Swarm>,
    pub goal: bool,
    pub permission: Permission,
    pub automation: Option<String>,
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
    /// Core agreed to stop (`/api/quit`) and starts no more turns.
    Closing,
    Invalid(String),
    Files(FilesError),
    Skill(crate::skills::SkillError),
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
            Self::Closing => f.write_str("Core is stopping"),
            Self::Invalid(msg) => f.write_str(msg),
            Self::Files(e) => write!(f, "{e}"),
            Self::Skill(e) => write!(f, "{e}"),
            Self::Agent(e) | Self::Store(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for SessionError {}

/// A change pushed to connected frontends.
#[derive(Debug, Clone)]
pub enum Note {
    /// The session's metadata, or None once it is deleted.
    Session { id: String, meta: Option<Box<Meta>> },
    Event { session: String, thread: String, event: Box<store::Event> },
    Automations(Vec<protocol::AutomationEntry>),
}

/// One agent process hosting one session's ACP session and the follow-up forks of it.
struct Agent {
    conn: Connection,
    session: String,
    events: tokio::sync::Mutex<UnboundedReceiver<acp::Event>>,
    /// Worker mode of the declaration this process started from; follow-up forks switch to it.
    worker: Option<String>,
    /// The model and level last confirmed applied to this live ACP session.
    applied: Mutex<AppliedConfig>,
    /// Spawn-time `(decl, Found, seq)` so hot catalog backfills never write old-process options under an upgraded CLI's cache entry.
    catalog_identity: Option<(Decl, Found, u64)>,
    /// The mode to leave plan mode for when the agent offers one; `plan` is whether plan mode is set now.
    home: Option<acp::Home>,
    plan: AtomicBool,
}

impl Agent {
    fn new(
        conn: Connection,
        session: String,
        events: UnboundedReceiver<acp::Event>,
        worker: Option<String>,
        applied: AppliedConfig,
        catalog_identity: Option<(Decl, Found, u64)>,
        home: Option<acp::Home>,
    ) -> Self {
        let plan = AtomicBool::new(home.as_ref().is_some_and(|h| h.mode == acp::PLAN));
        Self { conn, session, events: tokio::sync::Mutex::new(events), worker, applied: Mutex::new(applied), catalog_identity, home, plan }
    }
}

type Reply = oneshot::Sender<Result<protocol::Answer, SessionError>>;
type AgentCaches = (OsString, Arc<ScanCache>, Arc<CatalogCache>);

/// Logs events the connection delivered to no session receiver; ends with the connection.
async fn unrouted(mut raw: UnboundedReceiver<(String, acp::Event)>) {
    while let Some((sid, event)) = raw.recv().await {
        debug!(acp = %sid, ?event, "event of no open session dropped");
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
    /// Ids in `meta.queue` that start when a stopped turn ends: sent after the stop, or sent now.
    go: Vec<String>,
    /// Queue ids a `session.queue` send-now waits on, and those of them a started turn took.
    sending: HashSet<String>,
    sent: HashSet<String>,
    /// The running turn's prompt went out in plan mode.
    planned: bool,
    /// Why the running Goal turn was held back at its limit before its prompt went out.
    limited: Option<String>,
    /// Queue ids of the messages `next` hands to the turn `finish` starts.
    due: Vec<String>,
    /// The running turn still waits out its delay; stop aborts it at once.
    delayed: bool,
    /// Generation bumped on every Goal switch so a turn only clears the brief generation it carried.
    brief_gen: u64,
    /// Brief generation carried by the running turn's prompt, if any.
    carried_brief: Option<u64>,
    /// Generation bumped on every Swarm switch so a turn only clears the notice generation it carried.
    swarm_gen: u64,
    /// Swarm notice generation carried by the running turn's prompt, if any.
    carried_swarm: Option<u64>,
    /// Bumped by each `ely tasks`, so a count taken before a registration is dropped.
    registered: u64,
    /// `session.rewind` is restoring files; no turn starts and no other session runs in the directory meanwhile.
    rewinding: bool,
    /// Turn number whose checkpoint work last ended; a turn ending before its own takes it at its end.
    checkpointed: u64,
    /// Delete removed session.json and has not written it back; nothing else writes it meanwhile.
    erased: bool,
    /// Held while checkpoint git work on this session runs, so delete removes its refs only after.
    checkpoints: Arc<tokio::sync::Mutex<()>>,
    /// Held while `session.git` runs, so its pull request is recorded in the order the reads ran.
    git: Arc<tokio::sync::Mutex<()>>,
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
            go: Vec::new(),
            sending: HashSet::new(),
            sent: HashSet::new(),
            planned: false,
            limited: None,
            due: Vec::new(),
            delayed: false,
            brief_gen: 0,
            carried_brief: None,
            swarm_gen: 0,
            carried_swarm: None,
            registered: 0,
            rewinding: false,
            checkpointed: 0,
            erased: false,
            checkpoints: Arc::default(),
            git: Arc::default(),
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
            self.notes.send(Note::Event { session: self.meta.id.clone(), thread: MAIN_THREAD.to_owned(), event: Box::new(event) }).ok();
        }
    }

    fn publish_meta(&mut self) {
        self.meta.rev = self.rev.fetch_add(1, Ordering::Relaxed);
        self.notes.send(Note::Session { id: self.meta.id.clone(), meta: Some(Box::new(self.meta.clone())) }).ok();
    }

    // All mid-turn metadata writers (goal/config/defaults/register/keep/keep_worker/halt) persist through here; raw `save` is only for init_home, open, start/rollback, wakeup under !stopping, end, rewind, and delete's write-back.
    pub(super) fn save_meta(&self, root: &Path, meta: &Meta, stopping_now: bool) -> anyhow::Result<()> {
        if self.erased {
            bail!("session {} is being deleted; session.json is not written", self.meta.id);
        }
        if self.stopping || stopping_now {
            let mut disk = meta.clone();
            disk.status = Status::Waiting;
            disk.retry_at = None;
            disk.run.pending.clear();
            disk.run.pending_seq = None;
            disk.run.resume = false;
            disk.run.stopped = true;
            disk.attention = (!disk.queue.is_empty()).then_some(Attention::Input);
            return save(root, &disk);
        }
        save(root, meta)
    }

    /// Cancels the agent's waiting permission requests, records their end and clears them; the caller saves the metadata.
    pub(super) fn close_asks(&mut self, outcome: store::Resolution) -> anyhow::Result<()> {
        if let Some(agent) = &self.agent {
            agent.conn.drop_asks(&agent.session, None);
        }
        for id in std::mem::take(&mut self.meta.permits) {
            info!(session = %self.meta.id, %id, ?outcome, "permission request closed");
            self.record(Kind::Permission { id, tool: None, options: Vec::new(), outcome: Some(outcome.clone()) })?;
        }
        Ok(())
    }

    /// Saves the new status before recording it, so the metadata never claims less than the thread shows.
    fn set_status(&mut self, root: &Path, status: Status) -> anyhow::Result<()> {
        let retry_at = self.meta.retry_at.filter(|_| status == Status::Running);
        let meta = Meta { status, retry_at, active: now()?, ..self.meta.clone() };
        save(root, &meta)?;
        self.meta = meta;
        self.publish_meta();
        self.record(Kind::Status { status, turn: None })
    }

    /// Ends a turn in memory even when session.json cannot be saved; the failure goes to the log and the thread.
    fn end(&mut self, root: &Path, status: Status, attention: Option<Attention>) {
        let id = self.meta.id.clone();
        self.meta.status = status;
        self.meta.retry_at = None;
        self.meta.attention = attention;
        let before = self.meta.ended;
        self.meta.ended = Some(self.thread.next_seq());
        let saved = now().and_then(|at| {
            self.meta.active = at;
            save(root, &self.meta)
        });
        if let Err(e) = saved {
            error!(session = %id, error = %format!("{e:#}"), "cannot save the turn end; session.json still says running");
            if let Err(w) = self.record(Kind::Error { message: format!("{e:#}"), kind: Some(protocol::ErrorKind::Store) }) {
                error!(session = %id, error = %format!("{w:#}"), "cannot record the save failure");
            }
            self.meta.ended = Some(self.thread.next_seq());
        }
        match self.record(Kind::Status { status, turn: None }) {
            Ok(()) => info!(session = %id, ?status, "turn ended"),
            Err(e) => {
                error!(session = %id, error = %format!("{e:#}"), "cannot record turn end");
                self.meta.ended = before;
                if let Err(w) = save(root, &self.meta) {
                    error!(session = %id, error = %format!("{w:#}"), "cannot save the turn end without its status event");
                }
            }
        }
        self.publish_meta();
    }
}

/// Counts one delete or `session.git` call as under way until dropped; Core does not close while any is.
#[derive(Debug)]
pub struct Working(Arc<AtomicUsize>);

impl Drop for Working {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Clears `deleting` when a delete ends before it takes the session out of memory.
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
    /// The data directory holding `root`, where `mcp.json` and `skills.json` live.
    data: PathBuf,
    /// The user's home, whose `.agents/skills` Core reads; none until Core sets it, so tests read no user skills.
    home: Mutex<Option<PathBuf>>,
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
    /// Set once Core agreed to stop; no turn starts after it.
    closing: AtomicBool,
    /// Deletes and `session.git` calls under way, also after their session left `live`.
    working: Arc<AtomicUsize>,
}

/// Ids of permission requests in the thread with no recorded end, in order.
fn unanswered(events: &[store::Event]) -> Vec<String> {
    let mut open: Vec<String> = Vec::new();
    for e in events {
        if let Kind::Permission { id, outcome, .. } = &e.kind {
            match outcome {
                None if !open.contains(id) => open.push(id.clone()),
                None => {}
                Some(_) => open.retain(|o| o != id),
            }
        }
    }
    open
}

/// The leading commands whose JSON array fits COMMANDS_BYTES; the rest are dropped with a warning.
pub(super) fn cap_commands(id: &str, mut commands: Vec<acp::Command>) -> Vec<acp::Command> {
    let mut bytes = 1usize;
    let keep = commands.iter().position(|c| {
        bytes = bytes.saturating_add(serde_json::to_vec(c).map_or(usize::MAX, |v| v.len() + 1));
        bytes > COMMANDS_BYTES
    });
    if let Some(keep) = keep {
        warn!(session = %id, offered = commands.len(), kept = keep, limit = COMMANDS_BYTES, "slash commands over the size limit dropped");
        commands.truncate(keep);
    }
    commands
}

/// The first message with whitespace runs collapsed, cut to TITLE_CHARS graphemes and then TITLE_MAX characters without a trailing space; applied on create and, from the thread's first message, on load.
fn title(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let first: String = collapsed.graphemes(true).take(TITLE_CHARS).collect();
    first.chars().take(TITLE_MAX).collect::<String>().trim_end().to_owned()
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
            meta.commands = cap_commands(&meta.id, std::mem::take(&mut meta.commands));
            let size = meta_bytes(&meta).context("encode session")?;
            ensure!(size <= META_BYTES, "{} holds {size} bytes of session metadata, over {META_BYTES}", meta_path.display());
            if let Some(pf) = meta.run.prompt_file.as_deref() {
                ensure!(valid_prompt_file(pf), "{} holds invalid prompt_file {:?}", dir.display(), pf);
            }
            if meta.workflow.is_some() && !meta.run.had_swarm && meta.run.swarm_notice.is_none() {
                if meta.acp.is_some() {
                    meta.run.had_swarm = true;
                } else {
                    meta.run.swarm_notice = SwarmNotice::Workflow;
                }
            }
            meta.rev = rev.fetch_add(1, Ordering::Relaxed);
            ensure!(meta.id == name, "{} holds session id {}", dir.display(), meta.id);
            let mut thread = Thread::open(&dir.join(MAIN))?;
            let mut events = store::read(&dir.join(MAIN), 0, usize::MAX)?;
            reconcile_pending(&mut thread, &meta, &mut events)?;
            if !meta.run.renamed && !meta.run.titled {
                let first = events.iter().find_map(|e| match &e.kind {
                    Kind::User { text, .. } => Some(text.as_str()),
                    _ => None,
                });
                meta.title = title(first.unwrap_or(&meta.title));
            }
            if events.is_empty() {
                drop(thread);
                discard(&dir)?;
                warn!(dir = %dir.display(), "session without any event removed");
                continue;
            }
            prune_prompts(&dir, prompt_file(&meta));
            let last = events.iter().rev().find_map(|e| match e.kind {
                Kind::Status { status, .. } => Some(status),
                _ => None,
            });
            let seats = swarm::seats(&dir, &meta.workers)?;
            let mut session = Live::new(meta, thread, seats, notes.clone(), rev.clone());
            for id in unanswered(&events) {
                info!(session = %name, permission = %id, "permission request of the last Core rejected");
                session.record(Kind::Permission { id, tool: None, options: Vec::new(), outcome: Some(store::Resolution::Rejected) })?;
            }
            if !session.meta.permits.is_empty() {
                session.meta.permits.clear();
                save(root, &session.meta)?;
            }
            let last_end = events.iter().rev().find_map(|e| match e.kind {
                Kind::Status { status, .. } if status != Status::Running => Some(e.seq),
                _ => None,
            });
            let this_turn = session.meta.run.pending_seq.or(session.meta.ended.map(|e| e + 1));
            let mark = session.thread.next_seq();
            match (session.meta.status, last) {
                (Status::Running, Some(end)) if end != Status::Running && this_turn.is_some_and(|t| last_end >= Some(t)) => {
                    session.meta.status = end;
                    session.meta.retry_at = None;
                    session.meta.run.pending_seq = None;
                    session.meta.attention = life::after_restart(end, &session.meta);
                    save(root, &session.meta)?;
                    info!(session = %name, status = ?end, attention = ?session.meta.attention, "turn end the thread holds taken over by session.json");
                }
                (Status::Running, _) => {
                    session.meta.run.resume_at = session.meta.retry_at.take().filter(|_| session.meta.goal);
                    session.meta.run.pending_seq = None;
                    session.meta.run.resume = session.meta.goal;
                    session.meta.attention = (!session.meta.run.resume).then_some(Attention::Input);
                    session.set_status(root, Status::Waiting)?;
                    info!(session = %name, goal = session.meta.goal, resume = session.meta.run.resume, "running session from the last Core marked waiting");
                }
                (status, last) => {
                    if session.meta.retry_at.is_some() {
                        session.meta.retry_at = None;
                        save(root, &session.meta)?;
                    }
                    if last.is_some_and(|s| s != status) {
                        session.record(Kind::Status { status, turn: None })?;
                        info!(session = %name, ?status, "thread status aligned with session.json");
                    }
                }
            }
            let ended = match session.thread.next_seq() > mark {
                true => Some(session.thread.next_seq() - 1),
                false => last_end,
            };
            if ended != session.meta.ended || session.meta.seen.is_none() {
                session.meta.seen = session.meta.seen.or(ended).or(Some(0));
                session.meta.ended = ended;
                save(root, &session.meta)?;
                info!(session = %name, ?ended, seen = ?session.meta.seen, "last turn end taken from the thread");
            }
            live.insert(name, session);
        }
        info!(root = %root.display(), sessions = live.len(), "sessions loaded");
        let data = root.parent().with_context(|| format!("{} has no parent directory", root.display()))?.to_owned();
        Ok(Arc::new(Self { root: root.to_owned(), data, home: Mutex::default(), settings: Mutex::new(settings), live: Mutex::new(live), notes, tickets: Mutex::default(), caches: Mutex::default(), rev, closing: AtomicBool::new(false), working: Arc::default() }))
    }

    /// Sets the home whose `.agents/skills` holds the user's skills.
    pub fn set_home(&self, home: &Path) {
        *self.home.lock().unwrap_or_else(|e| e.into_inner()) = Some(home.to_owned());
    }

    /// The enabled skill `name` for a session in `folder`.
    fn skill(&self, folder: &Path, name: &str) -> Result<crate::skills::Found, SessionError> {
        let home = self.home.lock().unwrap_or_else(|e| e.into_inner()).clone();
        crate::skills::find(&self.data, home.as_deref(), folder, name).map_err(SessionError::Skill)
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

    /// Pushes `note` to every connected frontend.
    pub(crate) fn announce(&self, note: Note) {
        self.notes.send(note).ok();
    }

    /// Stops new turns, rewinds, deletes and `session.git` calls and returns true unless a session runs a turn, waits to retry one, rewinds, or has a running or queued Worker, or a delete or `session.git` call is under way; checked and set under one live lock.
    pub fn close_if_idle(&self) -> bool {
        let live = self.lock();
        let busy = |s: &Live| s.turn.is_some() || s.meta.status == Status::Running || s.rewinding || s.seats.values().any(swarm::Seat::busy);
        if self.working.load(Ordering::SeqCst) > 0 || live.values().any(busy) {
            return false;
        }
        self.closing.store(true, Ordering::SeqCst);
        true
    }

    /// Counts a delete or `session.git` call as under way; called under the live lock after the closing check, so close_if_idle sees it.
    fn work(&self) -> Working {
        self.working.fetch_add(1, Ordering::SeqCst);
        Working(self.working.clone())
    }

    /// Sessions in id order.
    pub fn list(&self) -> Vec<Meta> {
        let mut metas: Vec<Meta> = self.lock().values().map(|l| l.meta.clone()).collect();
        metas.sort_by(|a, b| a.id.cmp(&b.id));
        metas
    }

    /// The sessions after `after` in id order, up to LIST_PAGE_BYTES of JSON and at least one, and whether more follow.
    pub fn page(&self, after: Option<&str>) -> serde_json::Result<(Vec<Meta>, bool)> {
        let (mut page, mut bytes) = (Vec::new(), 0);
        for meta in self.list().into_iter().filter(|m| after.is_none_or(|a| m.id.as_str() > a)) {
            let size = serde_json::to_vec(&meta)?.len();
            if !page.is_empty() && bytes + size > LIST_PAGE_BYTES {
                return Ok((page, true));
            }
            bytes += size;
            page.push(meta);
        }
        Ok((page, false))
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
        let ready = attach::check(&dir, new.attach, |name| self.skill(&dir, name))?;
        let id = new_id().map_err(SessionError::Store)?;
        let at = now().map_err(SessionError::Store)?;
        let mut live = self.lock();
        busy(&live, &dir, &id, false)?;
        let meta = Meta {
            id: id.clone(),
            dir,
            agent: new.agent,
            model: new.model,
            level: new.level,
            title: title(&new.text),
            status: Status::Waiting,
            retry_at: None,
            commands: Vec::new(),
            context: None,
            acp: None,
            base,
            workflow: new.swarm.as_ref().map(|s| s.workflow.clone()),
            workers: new.swarm.iter().flat_map(|s| &s.workers).map(|role| Worker { role: role.clone(), acp: None }).collect(),
            goal: new.goal,
            permission: new.permission,
            permits: Vec::new(),
            queue: Vec::new(),
            pinned: false,
            archived: false,
            seen: Some(0),
            ended: None,
            attention: None,
            undoable: None,
            pr: None,
            automation: new.automation,
            tasks: None,
            progress: None,
            limit: None,
            run: Run {
                brief: if new.goal { Brief::Start } else { Brief::None },
                swarm_notice: if new.swarm.is_some() { SwarmNotice::Workflow } else { SwarmNotice::None },
                prompt_file: new.swarm.as_ref().map(|_| PROMPT.to_owned()),
                ..Run::default()
            },
            created: at,
            active: at,
            rev: self.rev.fetch_add(1, Ordering::Relaxed),
        };
        let home = self.root.join(&id);
        let prompt = new.swarm.map(|s| s.prompt);
        let (thread, seats) = init_home(&self.root, &meta, prompt.as_deref())?;
        let files = match attach::store(&home, ready) {
            Ok(files) => files,
            Err(e) => {
                if let Err(r) = discard(&home) {
                    error!(dir = %home.display(), error = %format!("{r:#}"), "cannot remove a session whose attachments failed");
                }
                return Err(e);
            }
        };
        info!(session = %id, dir = %meta.dir.display(), agent = %meta.agent, "session created");
        live.insert(id.clone(), Live::new(meta, thread, seats, self.notes.clone(), self.rev.clone()));
        if let Err(e) = self.start(&mut live, &id, vec![Message { text: new.text, files }], Duration::ZERO, Origin::User, &[]) {
            drop(live.remove(&id));
            if let Err(r) = discard(&home) {
                error!(dir = %home.display(), error = %format!("{r:#}"), "cannot remove a session whose first message failed");
            }
            return Err(e);
        }
        Ok(live[&id].meta.clone())
    }

    /// Stops the session, ends its agent and removes its files; no turn can start once deletion begins, and once the agent is stopped it runs to the end even if the caller goes away.
    pub async fn delete(self: &Arc<Self>, id: &str) -> Result<(), SessionError> {
        self.remove(id, |_| true).await.map(drop)
    }

    /// Deletes the session as `delete` does if `when` holds for it as deletion begins, checked under the same lock; false when it does not.
    async fn remove(self: &Arc<Self>, id: &str, when: impl Fn(&Live) -> bool) -> Result<bool, SessionError> {
        let working = {
            let mut live = self.lock();
            let session = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if !when(session) {
                return Ok(false);
            }
            if session.rewinding {
                return Err(SessionError::Running(id.to_owned()));
            }
            if self.closing.load(Ordering::SeqCst) {
                return Err(SessionError::Closing);
            }
            session.deleting = true;
            session.cancel_connect.send_modify(|v| *v += 1);
            self.work()
        };
        let mut guard = Deleting { sessions: self, id, armed: true };
        self.halt(id, None).await?;
        let link = self.lock().get(id).map(|s| s.link.clone()).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let held = link.lock_owned().await;
        guard.armed = false;
        let (sessions, owned) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            let (_held, _working) = (held, working);
            sessions.erase(&owned).await
        })
        .await
        .map_err(|e| SessionError::Store(anyhow::anyhow!("delete task failed: {e}")))?
        .map(|()| true)
    }

    /// Removes session.json, the commit point, then the checkpoint refs, writing session.json back when they stay, then the session; when that write-back fails too, the session leaves memory and its home stays until a restart removes it.
    async fn erase(self: &Arc<Self>, id: &str) -> Result<(), SessionError> {
        let mut guard = Deleting { sessions: self, id, armed: true };
        let dir = self.root.join(id);
        {
            let mut live = self.lock();
            fs::remove_file(dir.join(META)).with_context(|| format!("remove {}", dir.join(META).display())).map_err(SessionError::Store)?;
            live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?.erased = true;
        }
        let mut left = None;
        if let Err(e) = self.remove_checkpoints(id).await {
            let mut live = self.lock();
            let s = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            match save(&self.root, &s.meta) {
                Ok(()) => {
                    s.erased = false;
                    return Err(e);
                }
                Err(r) => {
                    error!(session = %id, error = %format!("{r:#}"), "cannot write session.json back after its checkpoint refs stayed; the session leaves memory, its home stays until a restart removes it");
                    left = Some(e);
                }
            }
        }
        let (mut session, workers) = {
            let mut live = self.lock();
            let mut session = live.remove(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if let Some(agent) = &session.agent {
                agent.conn.stop();
            }
            let workers = session.stop_seats();
            session.closed.send_replace(true);
            self.drop_tickets(id, false);
            (session, workers)
        };
        guard.armed = false;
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
        if let Some(e) = left {
            return Err(e);
        }
        fs::remove_dir_all(&dir).with_context(|| format!("remove {}", dir.display())).map_err(SessionError::Store)?;
        info!(session = %id, "session deleted");
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Live>> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Refuses while another session runs a turn or rewinds in `dir`, and with `nested` also in a folder containing it or inside it.
fn busy(live: &HashMap<String, Live>, dir: &Path, id: &str, nested: bool) -> Result<(), SessionError> {
    let near = |d: &Path| d == dir || nested && (d.starts_with(dir) || dir.starts_with(d));
    match live.values().find(|s| s.meta.id != id && (s.meta.status == Status::Running || s.rewinding) && near(&s.meta.dir)) {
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

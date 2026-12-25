use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::fmt;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, bail};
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
mod cut;
mod disk;
mod followup;
mod goal;
mod life;
mod limit;
mod load;
#[cfg(test)]
mod props;
mod queue;
mod rewind;
#[cfg(test)]
mod send_props;
mod swarm;
mod turn;

use attach::Message;
use config::{AppliedConfig, open_session};

pub use disk::meta_bytes;
pub(crate) use disk::{canonical, new_id, now, valid_id};
use disk::{MAIN, PROMPT, discard, init_home, prompt_file, remove_prompt_file, save};
pub use goal::{Brief, Progress, Run, SwarmNotice, TasksError};
pub use life::Attention;
pub use load::{SKIPPED_BYTES, Skipped};
pub use queue::Queued;
pub use rewind::Rewound;
use goal::Origin;
pub use swarm::{AskError, Asked, BLOCK, Swarm, Worker, WorkerState};

/// Bytes of session JSON one `sessions.list` page holds beyond its first session.
pub const LIST_PAGE_BYTES: usize = 1 << 20;
/// Most bytes of slash-command JSON kept for a session, so one session always fits a list page frame.
pub const COMMANDS_BYTES: usize = 256 << 10;
/// Most bytes of a session's JSON as `meta_bytes` counts it; a save past it fails, so one list page fits a frame.
pub const META_BYTES: usize = LIST_PAGE_BYTES;
/// Name of the main thread in the protocol; Worker threads are named by their role.
pub const MAIN_THREAD: &str = "main";
const NOTES: usize = 4096;
/// Least time between two metadata pushes made only for context usage.
const USAGE_EVERY: Duration = Duration::from_secs(1);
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
    /// Names the table of `commands` where it is left out, for a frontend that asks for it with `session.commands`; the same table has the same name in every session. Never saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub offers: Option<String>,
    /// The context window as the agent last reported it; saved with other metadata changes, cleared when a new agent starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Window>,
    /// Unix milliseconds when Goal's next try starts, while status is Running only to wait out a retry delay or a usage limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry_at: Option<u64>,
    /// `retry_at` is when the agent's usage limit ends, not a retry of a failure.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub limit_wait: bool,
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
    /// The rewind to `undoable` failed part way: some files went back, the undo brings all back.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partly: bool,
    /// The pull request of the folder's branch when `session.git` last read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pr: Option<protocol::Pr>,
    /// The automation that opened this session as one of its runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub automation: Option<String>,
}

/// The name of a table of slash commands, from what it holds.
pub(crate) fn offers(commands: &[acp::Command]) -> String {
    let mut hasher = DefaultHasher::new();
    commands.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

impl Meta {
    /// Leaves the slash commands out, most of a session's bytes, and names them instead.
    pub(crate) fn lean(&mut self) {
        if !self.commands.is_empty() {
            self.offers = Some(offers(&std::mem::take(&mut self.commands)));
        }
    }
}

/// How the main agent's permission requests are answered: approved, forwarded to the user, by read-only rules in the agent's plan mode if it has one, or approved in the agent's full access mode if it has one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    #[default]
    Auto,
    Ask,
    Plan,
    Full,
}

impl Permission {
    pub(crate) fn is_auto(&self) -> bool {
        *self == Self::Auto
    }

    fn policy(self) -> acp::Policy {
        match self {
            Self::Auto | Self::Full => acp::Policy::Approve,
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
    /// The automation it is a run of, and the scheduled time it was opened for.
    pub automation: Option<(String, Option<u64>)>,
    /// The first message came over a remote connection.
    pub remote: bool,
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
    /// Why the automation scheduler is paused, or None once it runs again.
    Halted(Option<String>),
    /// The step a running `link.deploy` is on, or None once it ends.
    Deploy(Option<protocol::DeployState>),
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
    /// Where plan and full access are offered; `switched` is the one this process was last switched to, None outside them; `owed` holds the returns still to make, at first those of a resumed session.
    home: acp::Home,
    switched: Mutex<Option<acp::Switch>>,
    owed: Mutex<Vec<acp::Switch>>,
    /// The task taking in this agent's usage, commands and permission requests.
    metadata: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// When this agent started, or its last turn, follow-up or consult ended.
    used: Mutex<tokio::time::Instant>,
}

impl Agent {
    fn new(
        conn: Connection,
        session: String,
        events: UnboundedReceiver<acp::Event>,
        worker: Option<String>,
        applied: AppliedConfig,
        catalog_identity: Option<(Decl, Found, u64)>,
        home: acp::Home,
    ) -> Self {
        let owed = Mutex::new(home.away.iter().filter(|a| a.switched).map(|a| a.back.clone()).collect());
        Self { conn, session, events: tokio::sync::Mutex::new(events), worker, applied: Mutex::new(applied), catalog_identity, home, switched: Mutex::default(), owed, metadata: Mutex::default(), used: Mutex::new(tokio::time::Instant::now()) }
    }

    fn touch(&self) {
        *self.used.lock().unwrap_or_else(|e| e.into_inner()) = tokio::time::Instant::now();
    }

    /// Whether it may end: unused for long, and able to take its session up again.
    fn rested(&self) -> bool {
        self.conn.can_load() && self.used.lock().unwrap_or_else(|e| e.into_inner()).elapsed() >= life::REST_AFTER
    }

    /// The agent's own mode for plan or full access, when `permission` is one of them and the agent offers it.
    fn special(&self, permission: Permission) -> Option<&acp::Switch> {
        match permission {
            Permission::Plan => self.home.plan.as_ref(),
            Permission::Full => self.home.full.as_ref(),
            Permission::Auto | Permission::Ask => None,
        }
    }

    /// The plan or full access mode this process was last switched to and has not returned from.
    fn switched(&self) -> Option<acp::Switch> {
        self.switched.lock().unwrap_or_else(|e| e.into_inner()).clone()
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
    /// Number of the last turn whose own checkpoint work is over, however it went; the limit of a stop counts from there.
    prepared: watch::Sender<u64>,
    deleting: bool,
    notes: broadcast::Sender<Note>,
    rev: Arc<AtomicU64>,
    /// Held while the agent is started or closed, so the session never has two agent processes.
    link: Arc<tokio::sync::Mutex<()>>,
    /// Follow-ups waiting in the order asked; one task answers them while `asking`.
    asks: VecDeque<(protocol::Followup, Option<Duration>, Reply)>,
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
    /// Queued messages offered to a running turn whose outcome is open, and the number of the last offer.
    offers: Vec<queue::Offer>,
    offered: u64,
    /// The attention the last turn's end leaves once no message is queued.
    rest: Option<Attention>,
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
    /// A `session.git` write is under way; no turn or rewind starts here or in a folder that overlaps meanwhile.
    git_writing: Arc<AtomicBool>,
    /// The context usage changed since the last metadata push.
    usage_owed: bool,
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
            offers: Vec::new(),
            offered: 0,
            rest: None,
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
            git_writing: Arc::default(),
            usage_owed: false,
            agent: None,
            turn: None,
            started: 0,
            ended: watch::Sender::new(0),
            prepared: watch::Sender::new(0),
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
        self.usage_owed = false;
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
            (disk.retry_at, disk.limit_wait) = (None, false);
            disk.run.pending.clear();
            disk.run.pending_seq = None;
            disk.run.resume = false;
            disk.run.stopped = true;
            disk.attention = (!disk.queue.is_empty()).then_some(Attention::Input);
            return save(root, &disk);
        }
        save(root, meta)
    }

    /// Cancels the agent's waiting permission requests, records their end in one write and clears them; when that fails all stay listed. The caller saves the metadata.
    pub(super) fn close_asks(&mut self, outcome: store::Resolution) -> anyhow::Result<()> {
        if let Some(agent) = &self.agent {
            agent.conn.drop_asks(&agent.session, None);
        }
        let ids = self.meta.permits.clone();
        self.end_asks(&ids, outcome)
    }

    /// Records the end of the listed requests `ids` in one write, then takes them off the list.
    pub(super) fn end_asks(&mut self, ids: &[String], outcome: store::Resolution) -> anyhow::Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let events = self.thread.append_all(ids.iter().map(|id| Kind::Permission { id: id.clone(), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: Some(outcome.clone()) }).collect())?;
        info!(session = %self.meta.id, ?ids, ?outcome, "permission requests closed");
        self.publish(events);
        self.meta.permits.retain(|p| !ids.contains(p));
        Ok(())
    }

    /// Takes the agent off the session once `Sessions::end_agent` ended it, first pushing a context usage it reported that no push has shown.
    pub(super) fn take_agent(&mut self) -> Option<Arc<Agent>> {
        if self.usage_owed {
            self.publish_meta();
        }
        self.agent.take()
    }

    /// Saves the new status before recording it, so the metadata never claims less than the thread shows.
    fn set_status(&mut self, root: &Path, status: Status) -> anyhow::Result<()> {
        let retry_at = self.meta.retry_at.filter(|_| status == Status::Running);
        let limit_wait = self.meta.limit_wait && retry_at.is_some();
        let meta = Meta { status, retry_at, limit_wait, active: now()?, ..self.meta.clone() };
        save(root, &meta)?;
        self.meta = meta;
        self.publish_meta();
        self.record(Kind::Status { status, turn: None })
    }

    /// Ends a turn in memory even when session.json cannot be saved; the failure goes to the log and the thread.
    fn end(&mut self, root: &Path, status: Status, attention: Option<Attention>) {
        let id = self.meta.id.clone();
        self.meta.status = status;
        (self.meta.retry_at, self.meta.limit_wait) = (None, false);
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

/// Counts one delete, `session.git` call or title being generated as under way until dropped; Core does not close while any is.
#[derive(Debug)]
pub struct Working(Arc<AtomicUsize>);

impl Drop for Working {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A `session.git` call under way; a write also marks its session as writing until dropped.
#[derive(Debug)]
pub struct GitCall {
    _working: Working,
    writing: Option<Arc<AtomicBool>>,
}

impl Drop for GitCall {
    fn drop(&mut self) {
        if let Some(writing) = &self.writing {
            writing.store(false, Ordering::SeqCst);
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
    /// Sessions not opened at startup, as many as a hello carries, and how many more there are.
    skipped: (Vec<Skipped>, u64),
    notes: broadcast::Sender<Note>,
    /// Consults asked with `ely ask`, by ticket.
    tickets: Mutex<HashMap<String, swarm::Ticket>>,
    /// Optional scan & catalog caches installed by Core so live sessions refresh cached models/levels.
    caches: Mutex<Option<AgentCaches>>,
    /// Monotonic revision counter shared with every `Live` session for stale push/snapshot filtering.
    rev: Arc<AtomicU64>,
    /// Set once Core agreed to stop; no turn starts after it.
    closing: AtomicBool,
    /// Deletes, `session.git` calls and titles under way, also after their session left `live`.
    working: Arc<AtomicUsize>,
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
    /// Loads every session under `root`; running sessions of a previous Core become waiting, and one that cannot be read is skipped.
    pub fn open(root: &Path, settings: Settings) -> anyhow::Result<Arc<Self>> {
        fs::create_dir_all(root).with_context(|| format!("create {}", root.display()))?;
        let (mut live, mut skipped) = (HashMap::new(), Vec::new());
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
            if !valid_id(&name) {
                warn!(path = %dir.display(), "not a session directory; skipped");
                continue;
            }
            match load::load(root, &name, &notes, &rev) {
                Ok(Some(session)) => drop(live.insert(name, session)),
                Ok(None) => {}
                Err(e) => {
                    error!(session = %name, error = %format!("{e:#}"), "session not opened; its files are left as they are");
                    skipped.push(Skipped::new(name, &e));
                }
            }
        }
        skipped.sort_by(|a, b| a.id.cmp(&b.id));
        info!(root = %root.display(), sessions = live.len(), skipped = skipped.len(), "sessions loaded");
        let data = root.parent().with_context(|| format!("{} has no parent directory", root.display()))?.to_owned();
        Ok(Arc::new(Self { root: root.to_owned(), data, home: Mutex::default(), settings: Mutex::new(settings), live: Mutex::new(live), skipped: load::cap(skipped)?, notes, tickets: Mutex::default(), caches: Mutex::default(), rev, closing: AtomicBool::new(false), working: Arc::default() }))
    }

    /// Sets the home whose `.claude/skills` and `.agents/skills` hold the user's skills.
    pub fn set_home(&self, home: &Path) {
        *self.home.lock().unwrap_or_else(|e| e.into_inner()) = Some(home.to_owned());
    }

    /// The enabled skill `name` for a session of `agent` in `folder`, from that agent's skills folders.
    fn skill(&self, folder: &Path, agent: &str, name: &str) -> Result<crate::skills::Found, SessionError> {
        let home = self.home.lock().unwrap_or_else(|e| e.into_inner()).clone();
        crate::skills::find(&self.data, home.as_deref(), folder, crate::skills::Dir::of(agent), name).map_err(SessionError::Skill)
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

    /// Stops new turns, follow-ups, rewinds, deletes and `session.git` calls and returns true unless a session runs a turn, waits to retry one, rewinds, or has a running or queued follow-up or Worker, or a delete, `session.git` call or title is under way; checked and set under one live lock.
    pub fn close_if_idle(&self) -> bool {
        let live = self.lock();
        let busy = |s: &Live| s.turn.is_some() || s.meta.status == Status::Running || s.rewinding || !s.offers.is_empty() || s.asking || !s.asks.is_empty() || s.seats.values().any(swarm::Seat::busy);
        if self.working.load(Ordering::SeqCst) > 0 || live.values().any(busy) {
            return false;
        }
        self.closing.store(true, Ordering::SeqCst);
        true
    }

    /// Counts a delete, `session.git` call or title as under way; called under the live lock while Core is not closing, so close_if_idle sees it.
    fn work(&self) -> Working {
        self.working.fetch_add(1, Ordering::SeqCst);
        Working(self.working.clone())
    }

    /// The first sessions not opened at startup, in id order, up to SKIPPED_BYTES of JSON.
    pub fn skipped(&self) -> &[Skipped] {
        &self.skipped.0
    }

    /// How many more were not opened than `skipped` holds.
    pub fn skipped_more(&self) -> u64 {
        self.skipped.1
    }

    /// Sessions in id order.
    pub fn list(&self) -> Vec<Meta> {
        let mut metas: Vec<Meta> = self.lock().values().map(|l| l.meta.clone()).collect();
        metas.sort_by(|a, b| a.id.cmp(&b.id));
        metas
    }

    /// The sessions after `after` in id order, up to LIST_PAGE_BYTES of JSON and at least one, their slash commands left out for `lean`, and whether more follow.
    pub fn page(&self, after: Option<&str>, lean: bool) -> serde_json::Result<(Vec<Meta>, bool)> {
        let (mut page, mut bytes) = (Vec::new(), 0);
        for mut meta in self.list().into_iter().filter(|m| after.is_none_or(|a| m.id.as_str() > a)) {
            if lean {
                meta.lean();
            }
            let size = serde_json::to_vec(&meta)?.len();
            if !page.is_empty() && bytes + size > LIST_PAGE_BYTES {
                return Ok((page, true));
            }
            bytes += size;
            page.push(meta);
        }
        Ok((page, false))
    }

    /// The slash commands the session's agent last offered.
    pub fn commands(&self, id: &str) -> Result<Vec<acp::Command>, SessionError> {
        Ok(self.lock().get(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?.meta.commands.clone())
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
        let ready = attach::check(&dir, new.attach, |name| self.skill(&dir, &new.agent, name))?;
        let id = new_id().map_err(SessionError::Store)?;
        let at = now().map_err(SessionError::Store)?;
        let mut live = self.lock();
        busy(&live, &dir, &id, false)?;
        let (automation, due) = new.automation.map_or((None, None), |(id, due)| (Some(id), due));
        let meta = Meta {
            id: id.clone(),
            dir,
            agent: new.agent,
            model: new.model,
            level: new.level,
            title: title(&new.text),
            status: Status::Waiting,
            retry_at: None,
            limit_wait: false,
            commands: Vec::new(),
            offers: None,
            context: None,
            acp: None,
            base,
            workflow: new.swarm.as_ref().map(|s| s.workflow.clone()),
            workers: new.swarm.iter().flat_map(|s| &s.workers).map(|role| Worker { role: role.clone(), acp: None, state: None }).collect(),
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
            partly: false,
            pr: None,
            automation,
            tasks: None,
            progress: None,
            limit: None,
            run: Run {
                brief: if new.goal { Brief::Start } else { Brief::None },
                swarm_notice: if new.swarm.is_some() { SwarmNotice::Workflow } else { SwarmNotice::None },
                prompt_file: new.swarm.as_ref().map(|_| PROMPT.to_owned()),
                due,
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
        if let Err(e) = self.start(&mut live, &id, vec![Message { text: new.text, files, remote: new.remote }], Duration::ZERO, Origin::User, &[]) {
            drop(live.remove(&id));
            if let Err(r) = discard(&home) {
                error!(dir = %home.display(), error = %format!("{r:#}"), "cannot remove a session whose first message failed");
            }
            return Err(e);
        }
        Ok(live[&id].meta.clone())
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Live>> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Refuses while another session runs a turn in `dir`, and with `nested` also in a folder containing it or inside it; a rewind or git write refuses in all of them.
fn busy(live: &HashMap<String, Live>, dir: &Path, id: &str, nested: bool) -> Result<(), SessionError> {
    let overlaps = |d: &Path| d.starts_with(dir) || dir.starts_with(d);
    let blocks = |s: &Live| (s.git_writing.load(Ordering::SeqCst) || s.rewinding) && overlaps(&s.meta.dir) || s.meta.status == Status::Running && (s.meta.dir == dir || nested && overlaps(&s.meta.dir));
    match live.values().find(|s| s.meta.id != id && blocks(s)) {
        Some(other) => Err(SessionError::DirBusy { dir: other.meta.dir.clone(), session: other.meta.id.clone() }),
        None => Ok(()),
    }
}

impl Sessions {
    /// Ends the session's `agent` and takes it off once every report it had sent is taken in; called with the session's `link` held, so no turn or follow-up takes the ending agent, and without the live lock, which the reports need.
    async fn end_agent(&self, id: &str, agent: &Arc<Agent>) {
        agent.conn.stop();
        close(agent).await;
        // The task ends once the channel closes, which this makes sure of even if the connection's own end did not.
        agent.conn.undeliver(&agent.session);
        let task = agent.metadata.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(task) = task
            && let Err(e) = task.await
        {
            error!(session = %id, error = %e, "agent metadata task failed; its last reports may be lost");
        }
        if let Some(s) = self.lock().get_mut(id).filter(|s| s.agent.as_ref().is_some_and(|a| Arc::ptr_eq(a, agent))) {
            s.take_agent();
        }
    }
}

/// Ends the agent process and waits for it to exit; follow-ups still using it fail with a closed connection.
async fn close(agent: &Agent) {
    if let Err(e) = agent.conn.close().await {
        warn!(acp = %agent.session, error = %e, "agent close");
    }
}

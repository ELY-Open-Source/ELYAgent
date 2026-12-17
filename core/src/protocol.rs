//! Frames between the frontend and Core over one WebSocket per machine; `cargo test` writes their TypeScript to `app/src/protocol/`.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::acp::{AcpError, Caps};
use crate::agents::{AgentError, Catalog, Decl, Enabled, Found};
use crate::check::{Checks, Fit};
use crate::files::FilesError;
use crate::session::{Meta, Permission, SessionError};
use crate::store::Event;
use crate::workflow::WorkflowError;

pub const VERSION: u32 = 2;
/// The machine id this Core gives itself in its machine directory.
pub const LOCAL: &str = "local";

/// One entry of `GET /api/machines`, the same shape the hub returns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub online: bool,
}

/// A frontend request: `{"id":1,"method":"session.send","params":{...}}`; `id` comes back on its reply.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Request {
    pub id: u64,
    #[serde(flatten)]
    pub call: Call,
}

/// The 29 requests.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "method", content = "params")]
#[ts(export)]
pub enum Call {
    #[serde(rename = "sessions.list")]
    SessionsList,
    #[serde(rename = "session.create")]
    SessionCreate(Create),
    #[serde(rename = "session.send")]
    SessionSend(Send),
    #[serde(rename = "session.stop")]
    SessionStop(Target),
    #[serde(rename = "session.delete")]
    SessionDelete(Target),
    #[serde(rename = "session.goal")]
    SessionGoal(GoalSwitch),
    #[serde(rename = "session.config")]
    SessionConfig(SessionConfig),
    #[serde(rename = "session.swarm")]
    SessionSwarm(SwarmSwitch),
    #[serde(rename = "session.permit")]
    SessionPermit(Grant),
    /// Restores the session's files to a turn's checkpoint, or undoes the last rewind; the agent's context stays.
    #[serde(rename = "session.rewind")]
    SessionRewind(Rewind),
    /// Renames, pins, archives or marks a session read.
    #[serde(rename = "session.update")]
    SessionUpdate(Update),
    /// Edits, moves, cancels or sends now one queued message.
    #[serde(rename = "session.queue")]
    SessionQueue(QueueEdit),
    /// Reads the session folder's branch and pull request, or commits, pushes or opens a pull request there.
    #[serde(rename = "session.git")]
    SessionGit(GitAct),
    #[serde(rename = "dirs.list")]
    DirsList(DirsList),
    /// Also makes this thread the one whose new events are pushed to this connection.
    #[serde(rename = "thread.read")]
    ThreadRead(ThreadRead),
    #[serde(rename = "followup.ask")]
    FollowupAsk(Followup),
    #[serde(rename = "files.tree")]
    FilesTree(TreeAt),
    /// Up to 5000 files anywhere in the session directory, changed files first, for the `@` menu.
    #[serde(rename = "files.find")]
    FilesFind(Target),
    #[serde(rename = "files.read")]
    FilesRead(FilePath),
    #[serde(rename = "files.diff")]
    FilesDiff(DiffTarget),
    #[serde(rename = "agents.list")]
    AgentsList(AgentsList),
    #[serde(rename = "agents.update")]
    AgentsUpdate(AgentChange),
    /// Signs in through `authenticate` with one of the agent's non-terminal methods, then reads its catalog again.
    #[serde(rename = "agents.login")]
    AgentsLogin(Login),
    #[serde(rename = "workflows.list")]
    WorkflowsList,
    #[serde(rename = "workflows.save")]
    WorkflowsSave(WorkflowSave),
    #[serde(rename = "workflows.delete")]
    WorkflowsDelete(Named),
    /// Asks GitHub for the latest release of ELY.
    #[serde(rename = "update.check")]
    UpdateCheck,
    /// Loopback connections only.
    #[serde(rename = "link.get")]
    LinkGet,
    /// Loopback connections only.
    #[serde(rename = "link.set")]
    LinkSet(LinkChoice),
}

impl Call {
    pub fn method(&self) -> &'static str {
        match self {
            Self::SessionsList => "sessions.list",
            Self::SessionCreate(_) => "session.create",
            Self::SessionSend(_) => "session.send",
            Self::SessionStop(_) => "session.stop",
            Self::SessionDelete(_) => "session.delete",
            Self::SessionGoal(_) => "session.goal",
            Self::SessionConfig(_) => "session.config",
            Self::SessionSwarm(_) => "session.swarm",
            Self::SessionPermit(_) => "session.permit",
            Self::SessionRewind(_) => "session.rewind",
            Self::SessionQueue(_) => "session.queue",
            Self::SessionUpdate(_) => "session.update",
            Self::SessionGit(_) => "session.git",
            Self::DirsList(_) => "dirs.list",
            Self::ThreadRead(_) => "thread.read",
            Self::FollowupAsk(_) => "followup.ask",
            Self::FilesTree(_) => "files.tree",
            Self::FilesFind(_) => "files.find",
            Self::FilesRead(_) => "files.read",
            Self::FilesDiff(_) => "files.diff",
            Self::AgentsList(_) => "agents.list",
            Self::AgentsUpdate(_) => "agents.update",
            Self::AgentsLogin(_) => "agents.login",
            Self::WorkflowsList => "workflows.list",
            Self::WorkflowsSave(_) => "workflows.save",
            Self::WorkflowsDelete(_) => "workflows.delete",
            Self::UpdateCheck => "update.check",
            Self::LinkGet => "link.get",
            Self::LinkSet(_) => "link.set",
        }
    }
}

/// `agent` with an optional model and level runs main, plus `workflow` for a Swarm session's Workers; older clients send `workflow` alone and its `main` line picks main.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Create {
    pub dir: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attach: Vec<Attach>,
    #[serde(default)]
    pub goal: bool,
    #[serde(default, skip_serializing_if = "Permission::is_auto")]
    pub permission: Permission,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GoalSwitch {
    pub session: String,
    pub on: bool,
    // Replaces an existing Goal with fresh instructions and clears any prior checklist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub replace: Option<bool>,
    /// New turn and token limits for the Goal; absent keeps the current ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<GoalLimit>,
}

/// Where a Goal stops on its own, counted since Goal was turned on or replaced; an absent field has no limit.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GoalLimit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tokens: Option<u64>,
}

/// Changes the model and/or thinking level of an existing session within its current agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SessionConfig {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// Left unchanged when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub permission: Option<Permission>,
}

/// A rewind to before `turn`, or of the last rewind when absent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Rewind {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turn: Option<u64>,
}

/// Lifecycle changes to a session; absent fields stay as they are. `seen` is the main-thread sequence read up to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Update {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub seen: Option<u64>,
}

/// A change to the queued message `id`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct QueueEdit {
    pub session: String,
    pub id: String,
    pub action: QueueAction,
}

/// `send` sends the message now: alone at once when idle, or after stopping the running turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueueAction {
    Edit { text: String },
    Move { to: u32 },
    Cancel,
    Send,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GitAct {
    pub session: String,
    pub action: GitAction,
}

/// `commit` stages and commits every change under the session folder; `push` sets the upstream on `origin` when the branch has none; `pr` runs `gh pr create`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GitAction {
    Status,
    Commit { message: String },
    Push,
    Pr { title: String, body: String },
}

/// The session folder's branch (None when detached), its upstream, commits not pushed, changed files under the folder and the branch's pull request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GitState {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub changed: u32,
    pub pr: Option<Pr>,
    /// Why `gh` could not tell the pull request, such as gh missing or signed out.
    pub pr_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Pr {
    pub number: u64,
    pub state: PrState,
    pub url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PrState {
    Open,
    Draft,
    Merged,
    Closed,
}

/// The session's changes since it began, or one turn's changes when `turn` is set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DiffTarget {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turn: Option<u64>,
}

/// Answers the forwarded permission request `id` of a session with one of its option ids.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Grant {
    pub session: String,
    pub id: String,
    pub option: String,
}

/// Enables, switches, or disables Swarm on an existing idle session; `workflow: null` turns Swarm off.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SwarmSwitch {
    pub session: String,
    #[serde(default)]
    pub workflow: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Send {
    pub session: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attach: Vec<Attach>,
}

/// A file to attach: an image inline as base64 (at most 5 MiB decoded; png, jpeg, gif or webp), or a file in the session directory by relative path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Attach {
    Image {
        mime: String,
        data: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    File { path: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Target {
    pub session: String,
}

/// Up to 200 events: after `after`, before `before`, the latest ones when neither is given, or `unwatch: true` to clear the watch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadRead {
    #[serde(default)]
    pub session: String,
    #[serde(default)]
    pub thread: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unwatch: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Followup {
    pub session: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub earlier: Vec<FollowupTurn>,
}

/// One folder of the session directory: its entries, plus every changed file when `path` is the root.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TreeAt {
    pub session: String,
    /// A folder relative to the session directory, `/`-separated; the root when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FilePath {
    pub session: String,
    /// Relative to the session directory.
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Login {
    pub agent: String,
    pub method: String,
}

/// `catalog` names an agent whose models and levels are read by opening a session with it; `refresh` bypasses scan/catalog caches.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AgentsList {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub refresh: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum AgentChange {
    Add { decl: Decl },
    Remove { id: String },
    Enable { id: String, on: bool },
    Model { agent: String, model: String, on: bool },
    AddModel { agent: String, model: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Role {
    pub name: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Workflow {
    pub name: String,
    pub roles: Vec<Role>,
    pub prompt: String,
    pub default: bool,
    pub builtin: bool,
}

/// Saves `workflow`; `previous` is its old name when it is renamed, and `default_only` moves only the `.default` marker without touching the file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkflowSave {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
    pub workflow: Workflow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Named {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum LinkChoice {
    Cloudflare { url: String, code: String },
    Tailscale,
}

/// The result of each request, tagged with its method.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(tag = "method", content = "result")]
#[ts(export)]
pub enum Reply {
    #[serde(rename = "sessions.list")]
    SessionsList(Vec<Meta>),
    #[serde(rename = "session.create")]
    SessionCreate(Box<Meta>),
    #[serde(rename = "session.send")]
    SessionSend,
    #[serde(rename = "session.stop")]
    SessionStop,
    #[serde(rename = "session.delete")]
    SessionDelete,
    #[serde(rename = "session.goal")]
    SessionGoal(Box<Meta>),
    #[serde(rename = "session.config")]
    SessionConfig(Box<Meta>),
    #[serde(rename = "session.swarm")]
    SessionSwarm(Box<Meta>),
    #[serde(rename = "session.permit")]
    SessionPermit(Box<Meta>),
    #[serde(rename = "session.rewind")]
    SessionRewind,
    #[serde(rename = "session.queue")]
    SessionQueue(Box<Meta>),
    #[serde(rename = "session.update")]
    SessionUpdate(Box<Meta>),
    /// None after a write whose command succeeded when the state could not be read again.
    #[serde(rename = "session.git")]
    SessionGit(Option<GitState>),
    #[serde(rename = "dirs.list")]
    DirsList(Dirs),
    #[serde(rename = "thread.read")]
    ThreadRead(Vec<Event>),
    #[serde(rename = "followup.ask")]
    FollowupAsk(Answer),
    #[serde(rename = "files.tree")]
    FilesTree(Vec<FileEntry>),
    #[serde(rename = "files.find")]
    FilesFind(Vec<FileEntry>),
    #[serde(rename = "files.read")]
    FilesRead(FileText),
    #[serde(rename = "files.diff")]
    FilesDiff(FileText),
    #[serde(rename = "agents.list")]
    AgentsList(Agents),
    #[serde(rename = "agents.update")]
    AgentsUpdate,
    #[serde(rename = "agents.login")]
    AgentsLogin(Agents),
    #[serde(rename = "workflows.list")]
    WorkflowsList(Vec<Workflow>),
    #[serde(rename = "workflows.save")]
    WorkflowsSave,
    #[serde(rename = "workflows.delete")]
    WorkflowsDelete,
    #[serde(rename = "update.check")]
    UpdateCheck(Release),
    #[serde(rename = "link.get")]
    LinkGet(Link),
    /// `login` is the URL to open to sign in when needed; `id` is the committed machine ID for Cloudflare.
    #[serde(rename = "link.set")]
    LinkSet {
        login: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Answer {
    pub text: String,
    /// Tokens used, when the agent reports usage.
    pub tokens: Option<u64>,
}

/// One earlier follow-up question and answer sent along with the next question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FollowupTurn {
    pub question: String,
    pub answer: String,
}

/// This Core's version and the latest GitHub release; `url` is the release page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Release {
    pub current: String,
    pub latest: String,
    pub url: String,
    pub newer: bool,
}

/// None lists the home folder; on Windows "" lists the drives.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DirsList {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Dirs {
    /// The listed folder; "" is the list of drives on Windows.
    pub path: String,
    /// The folder above; "" above a drive root on Windows, none above `/` and above the drives.
    pub parent: Option<String>,
    pub dirs: Vec<Dir>,
    /// Why `dirs` is empty for a folder that exists: `io` when it cannot be read, `too_large` when its subfolders do not fit in one reply.
    pub unlisted: Option<ErrorKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Dir {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FileEntry {
    pub path: String,
    pub dir: bool,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FileText {
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct Agents {
    pub agents: Vec<AgentInfo>,
    /// The catalog asked for in the request.
    pub catalog: Option<Catalog>,
}

/// A declaration with its PATH scan result and the user's choices.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct AgentInfo {
    pub decl: Decl,
    pub builtin: bool,
    pub found: Option<Found>,
    pub enabled: Enabled,
    /// Self-check results; None when never checked.
    pub checks: Option<Checks>,
    pub fit: Fit,
    /// A self-check of this agent is running now.
    pub checking: bool,
    /// Capabilities from the last probe, with resume off when its self-check failed; omitted when never probed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub caps: Option<Caps>,
    /// The agent asked for a login at its last catalog probe, session or self-check.
    pub login: bool,
    /// Cached model catalog (may be stale-while-revalidate after a CLI patch update), omitted when never probed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub catalog: Option<Catalog>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Link {
    pub via: Option<LinkVia>,
    pub online: bool,
    #[serde(default)]
    pub revoked: bool,
    #[serde(default)]
    pub expired: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum LinkVia {
    Cloudflare { url: String },
    Tailscale { login: String },
}

/// What a request failed on; the frontend picks the copy, `message` is the raw detail.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    BadRequest,
    /// The method is not served by this version of Core.
    Unavailable,
    /// The method is only allowed on local loopback connections.
    Forbidden,
    InvalidCode,
    RateLimited,
    Upstream,
    SessionNotFound,
    ThreadNotFound,
    NotDir,
    DirBusy,
    Running,
    /// A Goal session made no progress in 3 turns in a row.
    NoProgress,
    /// A Goal session reached its turn or token limit.
    GoalLimit,
    UnknownAgent,
    WorkflowNotFound,
    /// A Worker role names an agent that has not passed the self-check for Worker use.
    NotWorker,
    Builtin,
    Duplicate,
    Invalid,
    NotInstalled,
    AgentDisabled,
    UnknownModel,
    ModelDisabled,
    Unusable,
    NeedsLogin,
    MissingExecutable,
    NoLoad,
    NoFork,
    ModeMissing,
    WorkerModeRequired,
    ConfigRejected,
    AcpSession,
    ModeLocked,
    ModeLost,
    ProcessGroup,
    Agent,
    Store,
    FileNotFound,
    OutsideDir,
    NotFile,
    TooLarge,
    NotText,
    NoGit,
    NoCheckpoint,
    Git,
    Io,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Failure {
    pub kind: ErrorKind,
    pub message: String,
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
            SessionError::Closing => ErrorKind::Unavailable,
            SessionError::Invalid(_) => ErrorKind::BadRequest,
            SessionError::Files(f) => ErrorKind::from(f),
            SessionError::Agent(a) => ErrorKind::of(a).unwrap_or(ErrorKind::Store),
            SessionError::Store(_) => ErrorKind::Store,
        };
        Self { kind, message: e.to_string() }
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
        Self { kind, message: e.to_string() }
    }
}

impl From<FilesError> for Failure {
    fn from(e: FilesError) -> Self {
        Self { kind: ErrorKind::from(&e), message: e.to_string() }
    }
}

impl From<AgentError> for Failure {
    fn from(e: AgentError) -> Self {
        Self { kind: ErrorKind::from(&e), message: e.to_string() }
    }
}

impl From<AcpError> for Failure {
    fn from(e: AcpError) -> Self {
        Self { kind: ErrorKind::from(&e), message: e.to_string() }
    }
}

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        Self { kind: ErrorKind::Store, message: format!("{e:#}") }
    }
}

/// Everything Core sends; the first frame on a connection is `hello`.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum Frame {
    Hello {
        #[ts(type = "2")]
        version: u32,
    },
    Reply { id: u64, reply: Reply },
    /// `id` is 0 when the request had no readable id.
    Fail { id: u64, error: Failure },
    /// Push: a session changed, or was deleted when `session` is null.
    Session { id: String, session: Option<Box<Meta>> },
    /// Push: a new event of the thread this connection last read; it may repeat events that read returned.
    Event { session: String, thread: String, event: Event },
    /// Push: coalesced batch of new events of the watched thread (used over Cloudflare uplink at <= 4 frames/s).
    Events { session: String, thread: String, events: Vec<Event> },
}

impl From<&AcpError> for ErrorKind {
    fn from(e: &AcpError) -> Self {
        match e {
            AcpError::NotFound(_) => Self::MissingExecutable,
            AcpError::NeedsLogin(_) => Self::NeedsLogin,
            AcpError::NoLoad => Self::NoLoad,
            AcpError::NoFork => Self::NoFork,
            AcpError::ModeMissing(_) => Self::ModeMissing,
            AcpError::WorkerModeRequired => Self::WorkerModeRequired,
            AcpError::ConfigRejected { .. } => Self::ConfigRejected,
            AcpError::UnknownSession(_) | AcpError::SessionExists(_) => Self::AcpSession,
            AcpError::ModeLocked(_) => Self::ModeLocked,
            AcpError::ModeLost(_) => Self::ModeLost,
            AcpError::ProcessGroup(_) => Self::ProcessGroup,
            AcpError::Agent(_) => Self::Agent,
            AcpError::NoPermit(_) => Self::Invalid,
        }
    }
}

impl From<&AgentError> for ErrorKind {
    fn from(e: &AgentError) -> Self {
        match e {
            AgentError::Unknown(_) => Self::UnknownAgent,
            AgentError::Builtin(_) => Self::Builtin,
            AgentError::Duplicate(_) => Self::Duplicate,
            AgentError::Invalid { .. } => Self::Invalid,
            AgentError::NotInstalled(_) => Self::NotInstalled,
            AgentError::Disabled(_) => Self::AgentDisabled,
            AgentError::UnknownModel { .. } => Self::UnknownModel,
            AgentError::ModelDisabled { .. } => Self::ModelDisabled,
            AgentError::Unusable(_) => Self::Unusable,
        }
    }
}

impl From<&FilesError> for ErrorKind {
    fn from(e: &FilesError) -> Self {
        match e {
            FilesError::NotFound(_) => Self::FileNotFound,
            FilesError::Outside(_) => Self::OutsideDir,
            FilesError::NotFile(_) => Self::NotFile,
            FilesError::TooLarge { .. } => Self::TooLarge,
            FilesError::NotText(_) => Self::NotText,
            FilesError::NoGit => Self::NoGit,
            FilesError::NoCheckpoint(_) => Self::NoCheckpoint,
            FilesError::Git(_) => Self::Git,
            FilesError::Io(_) => Self::Io,
        }
    }
}

impl ErrorKind {
    /// The kind of a turn error that came from the agent or the agent settings; other errors have none.
    pub fn of(e: &anyhow::Error) -> Option<Self> {
        e.downcast_ref::<AcpError>().map(Self::from).or_else(|| e.downcast_ref::<AgentError>().map(Self::from))
    }
}

/// Encodes a frame; any reply larger than `page_bytes` becomes `too_large` so the WebSocket stays open.
pub(crate) fn encode_frame(frame: &Frame, page_bytes: usize) -> Result<String, serde_json::Error> {
    let text = serde_json::to_string(frame)?;
    if let Frame::Reply { id, .. } = frame
        && text.len() > page_bytes
    {
        tracing::warn!(id, bytes = text.len(), limit = page_bytes, "reply exceeds frame limit");
        let fail = Frame::Fail { id: *id, error: Failure { kind: ErrorKind::TooLarge, message: format!("reply is {} bytes; the limit is {page_bytes}", text.len()) } };
        return serde_json::to_string(&fail);
    }
    Ok(text)
}

/// Cuts a page to `page_bytes` of serialized events (leaving `envelope` room) from its oldest or newest end, keeping at least one.
pub(crate) fn fit_page(mut events: Vec<Event>, oldest: bool, page_bytes: usize, envelope: usize) -> anyhow::Result<Vec<Event>> {
    if !oldest {
        events.reverse();
    }
    let (mut total, mut keep) = (envelope, 0);
    for event in &events {
        total += serde_json::to_vec(event)?.len() + 1;
        if keep > 0 && total > page_bytes {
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
    use crate::store::Kind;

    #[test]
    fn hello_type_carries_the_version() {
        let decl = Frame::decl(&ts_rs::Config::from_env());
        assert!(decl.contains(&format!("\"type\": \"hello\", version: {VERSION}, }}")), "{decl}");
        assert_eq!(serde_json::to_value(Frame::Hello { version: VERSION }).unwrap(), serde_json::json!({"type": "hello", "version": VERSION}));
    }

    #[test]
    fn requests_without_params_parse_with_or_without_the_key() {
        for text in [r#"{"id":3,"method":"sessions.list"}"#, r#"{"id":3,"method":"sessions.list","params":null}"#] {
            assert_eq!(serde_json::from_str::<Request>(text).unwrap(), Request { id: 3, call: Call::SessionsList });
        }
        let call: Request = serde_json::from_str(r#"{"id":4,"method":"agents.update","params":{"op":"enable","id":"claude","on":true}}"#).unwrap();
        assert_eq!(call.call, Call::AgentsUpdate(AgentChange::Enable { id: "claude".into(), on: true }));
        assert_eq!(call.call.method(), "agents.update");
    }

    #[test]
    fn fit_caps_a_page_by_bytes_and_keeps_one_oversized_event() {
        let big = |seq, mib: usize| Event { seq, at: 0, kind: Kind::Text { text: "x".repeat(mib * 512 * 1024) } };
        let seqs = |events: Vec<Event>| events.iter().map(|e| e.seq).collect::<Vec<_>>();
        let page = || (1..=4).map(|seq| big(seq, 3)).collect::<Vec<_>>();
        let (cap, env) = (crate::server::PAGE_BYTES, crate::server::ENVELOPE);
        assert_eq!(seqs(fit_page(page(), true, cap, env).unwrap()), [1, 2]);
        assert_eq!(seqs(fit_page(page(), false, cap, env).unwrap()), [3, 4]);
        assert_eq!(seqs(fit_page(vec![big(7, 20)], true, cap, env).unwrap()), [7]);
        assert_eq!(seqs(fit_page((1..=200).map(|seq| big(seq, 0)).collect(), true, cap, env).unwrap()).len(), 200);
    }

    #[test]
    fn encode_turns_an_oversized_reply_into_too_large() {
        let entries: Vec<FileEntry> = (0..60_000)
            .map(|i| FileEntry { path: format!("dir/sub/{i:06}/{}", "a".repeat(64)), dir: false, changed: false })
            .collect();
        let frame = Frame::Reply { id: 9, reply: Reply::FilesTree(entries) };
        let encoded = encode_frame(&frame, crate::server::PAGE_BYTES).unwrap();
        assert!(encoded.len() <= crate::server::PAGE_BYTES, "encoded fail must fit in the frame limit");
        let parsed: serde_json::Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!((&parsed["type"], &parsed["id"], &parsed["error"]["kind"]), (&serde_json::json!("fail"), &serde_json::json!(9), &serde_json::json!("too_large")));
    }
}

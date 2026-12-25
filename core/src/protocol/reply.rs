use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Automation, ErrorKind, GitState, McpServer, Workflow};
use crate::acp::{Caps, Command};
use crate::agents::{Catalog, Decl, Enabled, Found};
use crate::check::{Checks, Fit};
use crate::session::Meta;
use crate::store::{Event, Turns};

/// The slash commands a session offers now, and the name `Meta.offers` gives them.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct Offered {
    pub offers: String,
    pub commands: Vec<Command>,
}

/// The result of each request, tagged with its method.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(tag = "method", content = "result")]
#[ts(export)]
pub enum Reply {
    #[serde(rename = "sessions.list")]
    SessionsList(Sessions),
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
    #[serde(rename = "session.commands")]
    SessionCommands(Offered),
    #[serde(rename = "dirs.list")]
    DirsList(Dirs),
    #[serde(rename = "thread.read")]
    ThreadRead(Vec<Event>),
    #[serde(rename = "thread.turns")]
    ThreadTurns(Turns),
    #[serde(rename = "followup.ask")]
    FollowupAsk(Answer),
    #[serde(rename = "files.tree")]
    FilesTree(Vec<FileEntry>),
    #[serde(rename = "files.find")]
    FilesFind(FileMatches),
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
    #[serde(rename = "mcp.list")]
    McpList(McpList),
    #[serde(rename = "mcp.save")]
    McpSave(McpList),
    #[serde(rename = "mcp.check")]
    McpCheck(McpTools),
    #[serde(rename = "skills.list")]
    SkillsList(SkillPage),
    #[serde(rename = "skills.update")]
    SkillsUpdate,
    #[serde(rename = "automations.list")]
    AutomationsList(Vec<AutomationEntry>),
    #[serde(rename = "automations.save")]
    AutomationsSave(AutomationEntry),
    #[serde(rename = "automations.delete")]
    AutomationsDelete,
    /// The session the run opened.
    #[serde(rename = "automations.run")]
    AutomationsRun(Box<Meta>),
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
    /// The deploy started, or one was already running; its progress and outcome come as `deploy` pushes.
    #[serde(rename = "link.deploy")]
    LinkDeploy,
    #[serde(rename = "link.deploy.cancel")]
    LinkDeployCancel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Answer {
    pub text: String,
    /// Tokens used, when the agent reports usage.
    pub tokens: Option<u64>,
}

/// This Core's version and the latest GitHub release; `url` is the release page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Release {
    pub current: String,
    pub latest: String,
    pub url: String,
    pub newer: bool,
}

/// About 1 MiB of sessions in id order; `more` when sessions after the last one remain.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct Sessions {
    pub sessions: Vec<Meta>,
    pub more: bool,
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

/// The best matches, best first, and whether the walk stopped at its entry limit before the end.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FileMatches {
    pub entries: Vec<FileEntry>,
    pub truncated: bool,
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

/// The step a running `link.deploy` is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeployStep {
    Login,
    Deploy,
    Secret,
    Pair,
}

/// Where `link.deploy` stands, as Core holds it for this computer's connections; `started` (Unix ms) tells one deploy from another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DeployState {
    Running { started: u64, step: DeployStep },
    /// The deployed hub and a phone pairing code valid until `expires` (Unix ms).
    Done { started: u64, url: String, code: String, expires: u64 },
    Failed { started: u64, message: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum LinkVia {
    Cloudflare { url: String },
    Tailscale { login: String },
}

/// One saved MCP server as the settings page shows it: literals in `env` and `headers` masked, and the variables it names that Core's environment lacks.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct McpEntry {
    pub name: String,
    pub server: McpServer,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
}

/// The servers as the settings page shows them and the revision of the file they come from, which a save carries back.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct McpList {
    pub servers: Vec<McpEntry>,
    pub revision: String,
}

/// One skill: `path` is its folder, `folder` the session folder it comes from (none for the user's own), `problem` why it cannot be used.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// One page of `skills.list`, at most about 1 MiB; `more` when another page follows.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct SkillPage {
    pub skills: Vec<SkillEntry>,
    pub more: bool,
}

/// An automation with its next run in Unix milliseconds (none once it will not run again), a daily rule's runs within a week after that one, and the last run's error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AutomationEntry {
    pub automation: Automation,
    pub next: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub later: Option<Vec<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

/// The tool names a server listed after the MCP handshake.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct McpTools {
    pub tools: Vec<String>,
}

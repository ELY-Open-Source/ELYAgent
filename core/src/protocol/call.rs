use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agents::Decl;
use crate::session::Permission;

/// Every request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "method", content = "params")]
#[ts(export)]
pub enum Call {
    #[serde(rename = "sessions.list")]
    SessionsList(SessionsPage),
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
    /// The slash commands of a session whose metadata came with `offers` in their place.
    #[serde(rename = "session.commands")]
    SessionCommands(Target),
    #[serde(rename = "dirs.list")]
    DirsList(DirsList),
    /// Also makes this thread the one whose new events are pushed to this connection.
    #[serde(rename = "thread.read")]
    ThreadRead(ThreadRead),
    /// The thread's user messages, by page; moves no watch.
    #[serde(rename = "thread.turns")]
    ThreadTurns(ThreadTurns),
    #[serde(rename = "followup.ask")]
    FollowupAsk(Followup),
    #[serde(rename = "files.tree")]
    FilesTree(TreeAt),
    /// Up to 50 files and folders of the session directory best matching the query, for the `@` menu.
    #[serde(rename = "files.find")]
    FilesFind(FilesQuery),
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
    /// The MCP servers in `mcp.json`, `env` and `headers` literals masked.
    #[serde(rename = "mcp.list")]
    McpList,
    /// Replaces every server while the file is still at `revision`; a masked value keeps the saved one of that server and key.
    #[serde(rename = "mcp.save")]
    McpSave(McpSave),
    /// Starts or reaches one saved server, as of the list's revision, does the MCP handshake and lists its tools.
    #[serde(rename = "mcp.check")]
    McpCheck(McpCheck),
    /// The user's skills and those of `folder`, a usable folder skill winning a shared name; without `folder`, those of every folder with a session. Pages in path order after `after`.
    #[serde(rename = "skills.list")]
    SkillsList(SkillsQuery),
    #[serde(rename = "skills.update")]
    SkillsUpdate(SkillSwitch),
    /// Every automation with its next run and last error.
    #[serde(rename = "automations.list")]
    AutomationsList,
    /// Creates an automation when `id` is empty, else replaces the one with that id.
    #[serde(rename = "automations.save")]
    AutomationsSave(Automation),
    /// Deletes an automation; the sessions it ran stay.
    #[serde(rename = "automations.delete")]
    AutomationsDelete(AutomationId),
    /// Runs an automation once now in a new session; its schedule stays as it is.
    #[serde(rename = "automations.run")]
    AutomationsRun(AutomationId),
    /// Asks GitHub for the latest release of ELY.
    #[serde(rename = "update.check")]
    UpdateCheck,
    /// Loopback connections only.
    #[serde(rename = "link.get")]
    LinkGet,
    /// Loopback connections only.
    #[serde(rename = "link.set")]
    LinkSet(LinkChoice),
    /// Loopback connections only: deploys the bundled hub with wrangler, pairs this machine, and returns a phone pairing code.
    #[serde(rename = "link.deploy")]
    LinkDeploy,
    /// Loopback connections only: cancels a running `link.deploy`.
    #[serde(rename = "link.deploy.cancel")]
    LinkDeployCancel,
}

impl Call {
    pub fn method(&self) -> &'static str {
        match self {
            Self::SessionsList(_) => "sessions.list",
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
            Self::SessionCommands(_) => "session.commands",
            Self::DirsList(_) => "dirs.list",
            Self::ThreadRead(_) => "thread.read",
            Self::ThreadTurns(_) => "thread.turns",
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
            Self::McpList => "mcp.list",
            Self::McpSave(_) => "mcp.save",
            Self::McpCheck(_) => "mcp.check",
            Self::SkillsList(_) => "skills.list",
            Self::SkillsUpdate(_) => "skills.update",
            Self::AutomationsList => "automations.list",
            Self::AutomationsSave(_) => "automations.save",
            Self::AutomationsDelete(_) => "automations.delete",
            Self::AutomationsRun(_) => "automations.run",
            Self::UpdateCheck => "update.check",
            Self::LinkGet => "link.get",
            Self::LinkSet(_) => "link.set",
            Self::LinkDeploy => "link.deploy",
            Self::LinkDeployCancel => "link.deploy.cancel",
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

/// `send` sends the message now: alone at once when idle, or after stopping the running turn. `steer` puts it into the running turn of an agent with `Caps.steer`; one the agent does not take stays queued.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueueAction {
    Edit { text: String },
    Move { to: u32 },
    Cancel,
    Send,
    Steer,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GitAct {
    pub session: String,
    pub action: GitAction,
}

/// `commit` stages and commits every change under the session folder; `push` pushes to `origin` under the branch's own name and tracks it when the branch has no upstream or one with another name; `pr` runs `gh pr create`. A write names the branch the user saw and is refused when another is checked out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GitAction {
    Status,
    Commit { message: String, branch: String },
    Push { branch: String },
    Pr { title: String, body: String, branch: String },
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
    /// For a form, `accept` with `answers`, or `decline`.
    pub option: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<crate::acp::QuestionAnswer>>", optional)]
    pub answers: Vec<crate::acp::QuestionAnswer>,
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

/// A file to attach: an image inline as base64 (at most 5 MiB decoded; png, jpeg, gif or webp), a file in the session directory by relative path, or an enabled skill by name.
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
    Skill { name: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Target {
    pub session: String,
}

/// Files and folders of the session folder matching `query`; an empty query asks for the changed files.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FilesQuery {
    pub session: String,
    pub query: String,
}

/// Up to 1000 user messages, from the first or after `after`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadTurns {
    pub session: String,
    pub thread: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after: Option<u64>,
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
    /// An enabled model of the session's agent for the fork; the session's own when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    /// A thought level for the fork; the fork keeps the one it starts with when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub level: Option<String>,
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

/// Saves `workflow`; `previous` is its old name when it is renamed, and the default follows that rename; `workflow.default` sets nothing, `default_only` moves only the `.default` marker without touching the file.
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
pub struct SkillsQuery {
    /// The agent whose skills folders are read: `.claude/skills` for Claude Code, `.agents/skills` for the rest.
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub folder: Option<String>,
    /// The `path` of the last skill of the previous page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after: Option<String>,
}

/// Turns a skill of `agent`'s skills folders on or off by name, in the user's and every session's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SkillSwitch {
    pub agent: String,
    pub name: String,
    pub enabled: bool,
}

/// A prompt Core sends in a new session in `dir` each time `rule` comes due.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    /// Empty asks `automations.save` for a new automation.
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub dir: PathBuf,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub level: Option<String>,
    #[serde(default, skip_serializing_if = "Permission::is_auto")]
    pub permission: Permission,
    #[serde(default)]
    pub goal: bool,
    pub rule: Rule,
    pub enabled: bool,
    /// Set by Core: a person for `automations.save`, kept when an automation is edited.
    #[serde(default)]
    pub creator: Creator,
}

/// When an automation comes due, in this machine's local time zone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[serde(deny_unknown_fields)]
pub enum Rule {
    /// Once at a local `YYYY-MM-DDTHH:MM`, in the years 1971 to 9997.
    Once { at: String },
    /// Every `minutes` (5 to 525600) from when the rule was saved.
    Every { minutes: u32 },
    /// Each day at a local `HH:MM`, only on `days` (1 Monday to 7 Sunday) when any are given.
    Daily {
        at: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        days: Vec<u32>,
    },
}

/// Who made an automation: a person, or the main agent of a session through `ely mcp`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[serde(deny_unknown_fields)]
pub enum Creator {
    Person {},
    Session { id: String },
}

impl Default for Creator {
    fn default() -> Self {
        Self::Person {}
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AutomationId {
    pub id: String,
}

/// `mcp.json`: servers by name, the shape of Claude Code's `mcpServers`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServers {
    #[serde(rename = "mcpServers")]
    pub servers: std::collections::BTreeMap<String, McpServer>,
    /// Top-level fields Ely does not read, written back as they were.
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: std::collections::BTreeMap<String, serde_json::Value>,
}

/// `mcp.check`: the server's name and the revision of the list that shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct McpCheck {
    pub name: String,
    pub revision: String,
}

/// `mcp.save`: the whole file and the revision of the list it was built from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct McpSave {
    pub revision: String,
    pub servers: McpServers,
}

/// One server: `command`, `args` and `env` for stdio; `type`, `url` and `headers` for http and sse; `${NAME}` takes Core's environment variable.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServer {
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<McpKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[ts(type = "Record<string, string>")]
    pub env: std::collections::BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[ts(type = "Record<string, string>")]
    pub headers: std::collections::BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
    /// Fields Ely does not read, kept unmasked and written back as they were.
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: std::collections::BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum McpKind {
    Stdio,
    Http,
    Sse,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum LinkChoice {
    Cloudflare { url: String, code: String },
    Tailscale,
}

/// One earlier follow-up question and answer sent along with the next question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FollowupTurn {
    pub question: String,
    pub answer: String,
}

/// A page of `sessions.list`: the sessions after the id `after`, the first page without it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SessionsPage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// From this request on, every session sent on the connection has `offers` in place of `commands`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub lean: bool,
}

/// None lists the home folder; on Windows "" lists the drives.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DirsList {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

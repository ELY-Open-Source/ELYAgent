use std::collections::BTreeMap;
use std::fmt;

use agent_client_protocol::ErrorCode;
use agent_client_protocol::v1::schema::{
    AvailableCommand, AvailableCommandInput, ContentBlock, EmbeddedResourceResource, PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue,
    PermissionOptionKind, SessionConfigSelectOption, SessionConfigSelectOptions, SessionUpdate, ToolCallContent, ToolCallStatus, ToolCallUpdate, ToolKind, Meta,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

const LOGIN_MESSAGES: [&str; 2] = ["No model selected", "Please log in"];

/// Phrases of a usage or rate limit; a bare 429 or "quota" is not enough.
const LIMIT_MESSAGES: [&str; 8] = ["usage limit", "rate limit", "limit reached", "hit your limit", "quota exceeded", "exceeded your current quota", "resource_exhausted", "too many requests"];

/// The agent's error text says it hit a usage or rate limit.
pub fn limited(text: &str) -> bool {
    let text = text.to_lowercase();
    LIMIT_MESSAGES.iter().any(|m| text.contains(m))
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Text(String),
    Thought(String),
    Media(Media),
    Tool(Tool),
    Plan(Vec<Step>),
    /// Context tokens in use, the window's size, and the session's cumulative cost (amount, unit) when the agent reports a valid one.
    Usage { used: u64, size: u64, cost: Option<(f64, String)> },
    Commands(Vec<Command>),
    Config(Vec<SessionConfigOption>),
    /// The agent left the Worker mode of a read-only session; the session takes no more prompts.
    ModeLost(String),
    /// A permission request forwarded to the user; `Connection::permit` answers it.
    Permission(Ask),
    /// The agent took back the forwarded request with this id.
    Withdrawn(String),
}

/// A permission request waiting for the user: the tool call it is for and the agent's options.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Ask {
    pub id: String,
    pub tool: Tool,
    pub options: Vec<Permit>,
    /// The questions of a form, empty for a permission request.
    pub questions: Vec<Question>,
}

/// One option the agent offers for a permission request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Permit {
    pub id: String,
    pub name: String,
    #[ts(type = "\"allow_once\" | \"allow_always\" | \"reject_once\" | \"reject_always\"")]
    pub kind: PermissionOptionKind,
    /// Set on the option Ely adds: it allows what `covers` names, or files in the session's folder, for the rest of the session and tells the agent only this once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub scope: Option<Scope>,
    /// With `scope`, what it covers: the programs of a command or the host of a page; absent for files in the session's folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub covers: Vec<String>,
}

/// How far an option Ely adds reaches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "PermitScope")]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Session,
}

/// One question of an agent's form: `single` and `multi` pick from `options`, `text` has none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Question {
    pub id: String,
    pub kind: QuestionKind,
    /// A short name for the question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub header: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<QuestionOption>>", optional)]
    pub options: Vec<QuestionOption>,
    /// The user may write words of their own, instead of an option or beside it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub custom: bool,
    /// The form cannot be sent without an answer to it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub required: bool,
    /// Its answer is not shown as it is typed and never recorded.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub secret: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum QuestionKind {
    Single,
    Multi,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QuestionOption {
    /// What `QuestionAnswer.picked` names it by.
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
}

/// The user's answer to the question `id`: the options picked, and words of their own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QuestionAnswer {
    pub id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub picked: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
}

/// One tool call or an update to it; None fields are unchanged since the last event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Tool {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "\"read\" | \"edit\" | \"delete\" | \"move\" | \"search\" | \"execute\" | \"think\" | \"fetch\" | \"switch_mode\" | \"other\"")]
    pub kind: Option<ToolKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "\"pending\" | \"in_progress\" | \"completed\" | \"failed\"")]
    pub status: Option<ToolCallStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    /// ACP `ToolCallContent` blocks as the agent sent them.
    #[ts(type = "Array<unknown>")]
    pub content: Option<Vec<ToolCallContent>>,
    /// A chunk of the command's terminal output, appended to the chunks before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    /// The command's exit code, when its terminal reports one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<i64>,
    /// The tool call of the subagent this one was made by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<String>,
}

/// A non-text block of the agent's reply: its type and where it points, never its bytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Media {
    #[ts(type = "\"image\" | \"audio\" | \"resource\" | \"resource_link\"")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// A prompt block after the text: an image as base64, a link to a file by `file://` URI, or more text.
#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Image { mime: String, data: String },
    Link { name: String, uri: String },
    Text(String),
}

/// One entry of the agent's plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Step {
    pub content: String,
    #[ts(type = "\"high\" | \"medium\" | \"low\"")]
    pub priority: PlanEntryPriority,
    #[ts(type = "\"pending\" | \"in_progress\" | \"completed\"")]
    pub status: PlanEntryStatus,
}

/// A slash command the agent offers; `hint` describes its free-text input.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
pub struct Command {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

fn media(block: ContentBlock) -> Option<Media> {
    let (kind, mime, uri, name) = match block {
        ContentBlock::Image(i) => ("image", Some(i.mime_type), i.uri, None),
        ContentBlock::Audio(a) => ("audio", Some(a.mime_type), None, None),
        ContentBlock::ResourceLink(l) => ("resource_link", l.mime_type, Some(l.uri), Some(l.name)),
        ContentBlock::Resource(r) => match r.resource {
            EmbeddedResourceResource::TextResourceContents(t) => ("resource", t.mime_type, Some(t.uri), None),
            EmbeddedResourceResource::BlobResourceContents(b) => ("resource", b.mime_type, Some(b.uri), None),
            _ => return None,
        },
        _ => return None,
    };
    Some(Media { kind: kind.into(), mime, uri, name })
}

fn step(e: PlanEntry) -> Step {
    Step { content: e.content, priority: e.priority, status: e.status }
}

fn command(c: AvailableCommand) -> Command {
    let hint = c.input.and_then(|i| match i {
        AvailableCommandInput::Unstructured(u) => Some(u.hint),
        _ => None,
    });
    Command { name: c.name, description: c.description, hint }
}

/// A cost with a finite, non-negative amount and a unit of 1 to 16 characters without control characters; others are logged and dropped.
fn cost(c: agent_client_protocol::v1::schema::Cost) -> Option<(f64, String)> {
    let unit = c.currency.chars().count();
    if !c.amount.is_finite() || c.amount < 0.0 || !(1..=16).contains(&unit) || c.currency.chars().any(char::is_control) {
        tracing::warn!(amount = c.amount, unit, "agent reported an invalid cost; ignored");
        return None;
    }
    Some((c.amount, c.currency))
}

/// Maps one ACP update to an Ely stream event; updates Ely does not show return None.
pub fn map(update: SessionUpdate) -> Option<Event> {
    match update {
        SessionUpdate::AgentMessageChunk(c) => match c.content {
            ContentBlock::Text(t) => Some(Event::Text(t.text)),
            other => media(other).map(Event::Media),
        },
        SessionUpdate::AgentThoughtChunk(c) => match c.content {
            ContentBlock::Text(t) => Some(Event::Thought(t.text)),
            other => media(other).map(Event::Media),
        },
        SessionUpdate::Plan(p) => Some(Event::Plan(p.entries.into_iter().map(step).collect())),
        SessionUpdate::UsageUpdate(u) => Some(Event::Usage { used: u.used, size: u.size, cost: u.cost.and_then(cost) }),
        SessionUpdate::AvailableCommandsUpdate(u) => Some(Event::Commands(u.available_commands.into_iter().map(command).collect())),
        SessionUpdate::ToolCall(c) => Some(Event::Tool(Tool {
            id: c.tool_call_id.to_string(),
            title: Some(c.title),
            kind: Some(c.kind),
            status: Some(c.status),
            input: c.raw_input,
            output: c.raw_output,
            content: Some(c.content),
            terminal: terminal(c.meta.as_ref()),
            exit: exit(c.meta.as_ref()),
            parent: parent(c.meta.as_ref()),
        })),
        SessionUpdate::ToolCallUpdate(u) => Some(tool_update(u)).filter(|t| !t.is_empty()).map(Event::Tool),
        SessionUpdate::ConfigOptionUpdate(u) => Some(Event::Config(u.config_options)),
        _ => None,
    }
}

impl Tool {
    /// The update names a call and says nothing new about it.
    fn is_empty(&self) -> bool {
        matches!(self, Self { id: _, title: None, kind: None, status: None, input: None, output: None, content: None, terminal: None, exit: None, parent: _ })
    }
}

pub fn tool_update(u: ToolCallUpdate) -> Tool {
    Tool {
        id: u.tool_call_id.to_string(),
        title: u.fields.title,
        kind: u.fields.kind,
        status: u.fields.status,
        input: u.fields.raw_input,
        output: u.fields.raw_output,
        content: u.fields.content,
        terminal: terminal(u.meta.as_ref()),
        exit: exit(u.meta.as_ref()),
        parent: parent(u.meta.as_ref()),
    }
}

/// The output chunk an agent sends under `_meta.terminal_output_delta`, the channel Ely declares in `initialize`.
fn terminal(meta: Option<&Meta>) -> Option<String> {
    meta?.get("terminal_output_delta")?.get("data")?.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// The tool call a subagent's call belongs to, under `_meta.claudeCode.parentToolUseId`.
fn parent(meta: Option<&Meta>) -> Option<String> {
    meta?.get("claudeCode")?.get("parentToolUseId")?.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// The exit code under `_meta.terminal_exit`.
fn exit(meta: Option<&Meta>) -> Option<i64> {
    meta?.get("terminal_exit")?.get("exit_code")?.as_i64()
}

pub fn option(options: &[SessionConfigOption], category: SessionConfigOptionCategory) -> Option<&SessionConfigOption> {
    options.iter().find(|o| o.category.as_ref() == Some(&category))
}

pub fn current(option: &SessionConfigOption) -> Option<String> {
    match &option.kind {
        SessionConfigKind::Select(s) => Some(s.current_value.to_string()),
        SessionConfigKind::Boolean(b) => Some(b.current_value.to_string()),
        _ => None,
    }
}

/// True when the option's current value has the same type and value as `value`.
pub fn applied(option: &SessionConfigOption, value: &SessionConfigOptionValue) -> bool {
    match (&option.kind, value) {
        (SessionConfigKind::Select(s), SessionConfigOptionValue::ValueId { value }) => s.current_value == *value,
        (SessionConfigKind::Boolean(b), SessionConfigOptionValue::Boolean { value }) => b.current_value == *value,
        _ => false,
    }
}

pub fn value_text(value: &SessionConfigOptionValue) -> String {
    match value {
        SessionConfigOptionValue::Boolean { value } => value.to_string(),
        other => other.as_value_id().map_or_else(|| format!("{other:?}"), ToString::to_string),
    }
}

/// What an agent offers, read from `initialize` and a new session: resume, fork, image and resource prompts, MCP servers over http and sse, session modes and `authenticate` methods.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Caps {
    pub resume: bool,
    pub fork: bool,
    pub image: bool,
    pub resource: bool,
    /// None when read before Core recorded MCP transports, which marks nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub http: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sse: Option<bool>,
    /// A message can join the running turn (`session.queue` `steer`); None when read before Core recorded it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub steer: Option<bool>,
    pub modes: Vec<Choice>,
    pub auth: Vec<Auth>,
}

/// One `authMethods` entry; `terminal` holds the args and env a terminal login appends to the agent command, and such a method is never sent to `authenticate`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Auth {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal: Option<Terminal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Terminal {
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// One select value: its id for `set_config_option` and the agent's display name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Choice {
    pub id: String,
    pub name: String,
}

pub fn choices(option: &SessionConfigOption) -> Vec<Choice> {
    let all: Vec<&SessionConfigSelectOption> = match &option.kind {
        SessionConfigKind::Select(s) => match &s.options {
            SessionConfigSelectOptions::Ungrouped(o) => o.iter().collect(),
            SessionConfigSelectOptions::Grouped(g) => g.iter().flat_map(|g| &g.options).collect(),
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    all.into_iter().map(|v| Choice { id: v.value.to_string(), name: v.name.clone() }).collect()
}

pub fn values(option: &SessionConfigOption) -> Vec<String> {
    choices(option).into_iter().map(|c| c.id).collect()
}

#[derive(Debug, Clone, PartialEq)]
pub enum AcpError {
    NotFound(String),
    NeedsLogin(String),
    NoLoad,
    NoFork,
    ModeMissing(String),
    WorkerModeRequired,
    ConfigRejected { id: String, value: String, current: Option<String> },
    /// The requested model is in the agent's list neither by its id nor as the only match, so it was never set.
    ModelNotOffered(String),
    UnknownSession(String),
    SessionExists(String),
    ModeLocked(String),
    /// The read-only session (its id) left its Worker mode.
    ModeLost(String),
    ProcessGroup(String),
    /// No pending permission request with this id and option in the session.
    NoPermit(String),
    /// The agent's own error naming a usage or rate limit, with the moment it arrived.
    Limited { message: String, at: jiff::Timestamp },
    Agent(String),
}

impl AcpError {
    /// Classifies an agent's error: the AUTH_REQUIRED code first, then a usage limit, then a login message.
    pub fn from_acp(e: agent_client_protocol::Error) -> Self {
        let message = match &e.data {
            Some(data) => format!("{}: {data}", e.message),
            None => e.message.clone(),
        };
        if e.code == ErrorCode::AUTH_REQUIRED {
            Self::NeedsLogin(message)
        } else if limited(&message) {
            Self::Limited { message, at: jiff::Timestamp::now() }
        } else if LOGIN_MESSAGES.iter().any(|m| message.contains(m)) {
            Self::NeedsLogin(message)
        } else {
            Self::Agent(message)
        }
    }
}

impl fmt::Display for AcpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(p) => write!(f, "agent executable not found: {p}"),
            Self::NeedsLogin(m) => write!(f, "agent needs login: {m}"),
            Self::NoLoad => write!(f, "agent does not support session/load"),
            Self::NoFork => write!(f, "agent does not advertise session/fork"),
            Self::ModeMissing(m) => write!(f, "agent does not offer session mode {m}"),
            Self::WorkerModeRequired => write!(f, "agent has switchable modes but no Worker mode was given"),
            Self::ConfigRejected { id, value, current } => write!(f, "{id}: agent reports {current:?} after set {value}"),
            Self::ModelNotOffered(model) => write!(f, "model {model} is not offered by this agent"),
            Self::UnknownSession(s) => write!(f, "session {s} is not open on this connection"),
            Self::SessionExists(s) => write!(f, "session {s} is already open on this connection"),
            Self::ModeLocked(id) => write!(f, "{id} holds the Worker mode of a read-only session"),
            Self::ModeLost(s) => write!(f, "read-only session {s} left its Worker mode"),
            Self::ProcessGroup(m) => write!(f, "cannot contain agent processes: {m}"),
            Self::NoPermit(m) => write!(f, "no pending permission request {m}"),
            Self::Limited { message: m, .. } | Self::Agent(m) => write!(f, "acp: {m}"),
        }
    }
}

impl std::error::Error for AcpError {}

#[cfg(test)]
mod props;

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{
        AvailableCommandsUpdate, ConfigOptionUpdate, ContentChunk, ImageContent, Plan, TextContent, ToolCall, ToolCallUpdate,
        ToolCallUpdateFields, UnstructuredCommandInput, UsageUpdate, Cost,
    };
    use serde_json::json;

    fn select(id: &'static str, category: SessionConfigOptionCategory, current: &'static str, values: &[&'static str]) -> SessionConfigOption {
        let options: Vec<SessionConfigSelectOption> = values.iter().map(|v| SessionConfigSelectOption::new(*v, *v)).collect();
        SessionConfigOption::select(id, id, current, options).category(category)
    }

    #[test]
    fn maps_text_tools_and_config() {
        let text = SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(TextContent::new("hi"))));
        assert_eq!(map(text), Some(Event::Text("hi".into())));
        let call = ToolCall::new("t1", "Read a.rs").kind(ToolKind::Read).status(ToolCallStatus::InProgress).raw_input(json!({"path": "a.rs"}));
        let Some(Event::Tool(t)) = map(SessionUpdate::ToolCall(call)) else { panic!("tool call not mapped") };
        assert_eq!((t.id.as_str(), t.title.as_deref(), t.kind, t.status), ("t1", Some("Read a.rs"), Some(ToolKind::Read), Some(ToolCallStatus::InProgress)));
        assert_eq!(t.input, Some(json!({"path": "a.rs"})));
        let fields = ToolCallUpdateFields::new().status(ToolCallStatus::Completed).raw_output(json!("fn main")).content(vec![ToolCallContent::from("fn main")]);
        let Some(Event::Tool(t)) = map(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new("t1", fields))) else { panic!("tool update not mapped") };
        assert_eq!((t.title, t.kind, t.status, t.input), (None, None, Some(ToolCallStatus::Completed), None));
        assert_eq!(t.output, Some(json!("fn main")));
        assert_eq!(t.content.map(|c| c.len()), Some(1));
        let model = select("model", SessionConfigOptionCategory::Model, "a", &["a", "b"]);
        assert_eq!(map(SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(vec![model.clone()]))), Some(Event::Config(vec![model])));
    }

    #[test]
    fn keeps_terminal_output_and_exit_from_meta() {
        let meta = |v: serde_json::Value| v.as_object().cloned();
        let chunk = ToolCallUpdate::new("t1", ToolCallUpdateFields::new()).meta(meta(json!({"terminal_output_delta": {"terminal_id": "t1", "data": "ok\n"}})));
        let t = tool_update(chunk);
        assert_eq!((t.terminal.as_deref(), t.exit), (Some("ok\n"), None));
        let end = ToolCallUpdate::new("t1", ToolCallUpdateFields::new().status(ToolCallStatus::Completed)).meta(meta(json!({"terminal_exit": {"terminal_id": "t1", "exit_code": 0, "signal": null}})));
        let t = tool_update(end);
        assert_eq!((t.terminal, t.exit), (None, Some(0)));
        let unknown = ToolCallUpdate::new("t1", ToolCallUpdateFields::new()).meta(meta(json!({"terminal_exit": {"exit_code": null}, "terminal_output_delta": {"data": ""}})));
        let t = tool_update(unknown);
        assert_eq!((t.terminal, t.exit), (None, None));
    }

    #[test]
    fn drops_replayed_user_text_and_maps_thoughts_plans_usage_commands_and_media() {
        let user = SessionUpdate::UserMessageChunk(ContentChunk::new(ContentBlock::Text(TextContent::new("q"))));
        assert_eq!(map(user), None);
        let thought = SessionUpdate::AgentThoughtChunk(ContentChunk::new(ContentBlock::Text(TextContent::new("t"))));
        assert_eq!(map(thought), Some(Event::Thought("t".into())));
        assert_eq!(map(SessionUpdate::UsageUpdate(UsageUpdate::new(10, 100))), Some(Event::Usage { used: 10, size: 100, cost: None }));
        let priced = |amount: f64, unit: &str| map(SessionUpdate::UsageUpdate(UsageUpdate::new(10, 100).cost(Cost::new(amount, unit))));
        assert_eq!(priced(1.25, "USD"), Some(Event::Usage { used: 10, size: 100, cost: Some((1.25, "USD".into())) }));
        let yen = "円".repeat(16);
        assert_eq!(priced(2.0, &yen), Some(Event::Usage { used: 10, size: 100, cost: Some((2.0, yen.clone())) }), "16 characters of 3 bytes each");
        assert_eq!(priced(2.0, "sixteen-letters!"), Some(Event::Usage { used: 10, size: 100, cost: Some((2.0, "sixteen-letters!".into())) }));
        for (amount, unit) in [(-1.0, "USD"), (f64::INFINITY, "USD"), (f64::NAN, "USD"), (1.0, ""), (1.0, "a\nb"), (1.0, "seventeen-letters"), (1.0, &"円".repeat(17))] {
            assert_eq!(priced(amount, unit), Some(Event::Usage { used: 10, size: 100, cost: None }), "{amount} {unit:?}");
        }
        let plan = Plan::new(vec![PlanEntry::new("a", PlanEntryPriority::Low, PlanEntryStatus::Pending)]);
        assert_eq!(map(SessionUpdate::Plan(plan)), Some(Event::Plan(vec![Step { content: "a".into(), priority: PlanEntryPriority::Low, status: PlanEntryStatus::Pending }])));
        let review = AvailableCommand::new("review", "Review").input(AvailableCommandInput::Unstructured(UnstructuredCommandInput::new("what to review")));
        let commands = SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(vec![review]));
        assert_eq!(map(commands), Some(Event::Commands(vec![Command { name: "review".into(), description: "Review".into(), hint: Some("what to review".into()) }])));
        let image = SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Image(ImageContent::new("AAAA", "image/png"))));
        assert_eq!(map(image), Some(Event::Media(Media { kind: "image".into(), mime: Some("image/png".into()), uri: None, name: None })));
    }

    #[test]
    fn finds_options_by_category_not_id() {
        let options = vec![
            select("model", SessionConfigOptionCategory::Model, "gpt", &["gpt", "mini"]),
            select("reasoning_effort", SessionConfigOptionCategory::ThoughtLevel, "high", &["low", "high"]),
        ];
        let effort = option(&options, SessionConfigOptionCategory::ThoughtLevel).expect("thought level");
        assert_eq!(effort.id.to_string(), "reasoning_effort");
        assert_eq!(current(effort).as_deref(), Some("high"));
        assert_eq!(values(effort), ["low", "high"]);
        assert!(option(&options, SessionConfigOptionCategory::Mode).is_none());
        assert_eq!(value_text(&SessionConfigOptionValue::boolean(true)), "true");
        assert_eq!(value_text(&SessionConfigOptionValue::from("low")), "low");
    }

    #[test]
    fn applied_compares_value_types() {
        let effort = select("effort", SessionConfigOptionCategory::ThoughtLevel, "true", &["true", "false"]);
        assert!(applied(&effort, &SessionConfigOptionValue::from("true")));
        assert!(!applied(&effort, &SessionConfigOptionValue::boolean(true)));
        let flag = SessionConfigOption::boolean("fast", "Fast", true);
        assert!(applied(&flag, &SessionConfigOptionValue::boolean(true)));
        assert!(!applied(&flag, &SessionConfigOptionValue::from("true")));
        assert!(!applied(&flag, &SessionConfigOptionValue::boolean(false)));
    }

    #[test]
    fn only_limit_phrases_count_and_they_come_before_login_messages() {
        assert!(limited("Error: 429 Too Many Requests") && limited("RESOURCE_EXHAUSTED") && limited("You exceeded your current quota"));
        assert!(!limited("HTTP 429") && !limited("quota file missing") && !limited("internal error"));
        let mixed = agent_client_protocol::Error::internal_error().data("Rate limit reached. Please log in for a higher limit. Try again in 2 hours");
        assert!(matches!(AcpError::from_acp(mixed), AcpError::Limited { message, .. } if message.contains("Please log in")));
        let auth = agent_client_protocol::Error::auth_required().data("rate limit");
        assert!(matches!(AcpError::from_acp(auth), AcpError::NeedsLogin(_)), "the AUTH_REQUIRED code wins");
    }

    #[test]
    fn classifies_login_errors_and_keeps_raw_message() {
        let auth = agent_client_protocol::Error::auth_required().data("authMethods");
        assert!(matches!(AcpError::from_acp(auth), AcpError::NeedsLogin(m) if m.contains("authMethods")));
        let omp = agent_client_protocol::Error::internal_error().data("x");
        assert!(matches!(AcpError::from_acp(omp), AcpError::Agent(_)));
        let mut omp = agent_client_protocol::Error::internal_error();
        omp.message = "No model selected".into();
        assert_eq!(AcpError::from_acp(omp), AcpError::NeedsLogin("No model selected".into()));
        let omp_data = agent_client_protocol::Error::internal_error().data("No model selected. Configure an API key.");
        assert!(matches!(AcpError::from_acp(omp_data), AcpError::NeedsLogin(m) if m.contains("No model selected")));
    }

    #[test]
    fn t131_capabilities_saved_before_mcp_transports_leave_them_unknown() {
        let old: Caps = serde_json::from_value(json!({"resume": true, "fork": false, "image": false, "resource": false, "modes": [], "auth": []})).unwrap();
        assert_eq!((old.http, old.sse), (None, None));
        assert!(serde_json::to_value(&old).unwrap().get("http").is_none(), "unknown stays absent on the wire");
        let known = Caps { http: Some(false), sse: Some(true), ..Caps::default() };
        assert_eq!(serde_json::from_value::<Caps>(serde_json::to_value(&known).unwrap()).unwrap(), known);
    }
}

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::acp::AcpError;
use crate::agents::AgentError;
use crate::automations::AutomationError;
use crate::files::FilesError;
use crate::mcp::McpError;
use crate::session::SessionError;
use crate::skills::SkillError;
use crate::workflow::WorkflowError;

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
    McpNotFound,
    /// An MCP server did not start or answer the handshake; `message` is its own error.
    McpCheck,
    /// `mcp.json` changed after the page read the revision its save carried.
    McpChanged,
    SkillNotFound,
    AutomationNotFound,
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
    /// A text file whose control characters, escaped as JSON, make it too long for one reply.
    ControlChars,
    NoGit,
    NoCheckpoint,
    Git,
    Io,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Failure {
    pub kind: ErrorKind,
    pub message: String,
}

pub(crate) fn fail(kind: ErrorKind, message: String) -> Failure {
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
            SessionError::Closing => ErrorKind::Unavailable,
            SessionError::Invalid(_) => ErrorKind::BadRequest,
            SessionError::Files(f) => ErrorKind::from(f),
            SessionError::Skill(s) => ErrorKind::from(s),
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

impl From<McpError> for Failure {
    fn from(e: McpError) -> Self {
        let kind = match &e {
            McpError::Invalid(_) => ErrorKind::Invalid,
            McpError::NotFound(_) => ErrorKind::McpNotFound,
            McpError::Check(_) => ErrorKind::McpCheck,
            McpError::Changed => ErrorKind::McpChanged,
            McpError::Io(_) => ErrorKind::Io,
        };
        Self { kind, message: e.to_string() }
    }
}

impl From<AutomationError> for Failure {
    fn from(e: AutomationError) -> Self {
        let kind = match &e {
            AutomationError::Invalid(_) => ErrorKind::Invalid,
            AutomationError::NotFound(_) => ErrorKind::AutomationNotFound,
            AutomationError::Io(_) => ErrorKind::Io,
        };
        Self { kind, message: e.to_string() }
    }
}

impl From<&SkillError> for ErrorKind {
    fn from(e: &SkillError) -> Self {
        match e {
            SkillError::Invalid(_) => Self::Invalid,
            SkillError::NotFound(_) => Self::SkillNotFound,
            SkillError::Io(_) => Self::Io,
        }
    }
}

impl From<SkillError> for Failure {
    fn from(e: SkillError) -> Self {
        Self { kind: ErrorKind::from(&e), message: e.to_string() }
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

impl From<&AcpError> for ErrorKind {
    fn from(e: &AcpError) -> Self {
        match e {
            AcpError::NotFound(_) => Self::MissingExecutable,
            AcpError::NeedsLogin(_) => Self::NeedsLogin,
            AcpError::NoLoad => Self::NoLoad,
            AcpError::NoFork => Self::NoFork,
            AcpError::ModeMissing(_) => Self::ModeMissing,
            AcpError::WorkerModeRequired => Self::WorkerModeRequired,
            AcpError::ConfigRejected { .. } | AcpError::ModelNotOffered(_) => Self::ConfigRejected,
            AcpError::UnknownSession(_) | AcpError::SessionExists(_) => Self::AcpSession,
            AcpError::ModeLocked(_) => Self::ModeLocked,
            AcpError::ModeLost(_) => Self::ModeLost,
            AcpError::ProcessGroup(_) => Self::ProcessGroup,
            AcpError::Limited { .. } | AcpError::Agent(_) => Self::Agent,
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
            FilesError::ControlChars { .. } => Self::ControlChars,
            FilesError::NoGit => Self::NoGit,
            FilesError::NoCheckpoint(_) => Self::NoCheckpoint,
            FilesError::Git(_) => Self::Git,
            FilesError::Io(_) => Self::Io,
            FilesError::Changed(_) | FilesError::WouldDelete(_) => Self::Invalid,
        }
    }
}

impl ErrorKind {
    /// The kind of a turn error that came from the agent or the agent settings; other errors have none.
    pub fn of(e: &anyhow::Error) -> Option<Self> {
        e.downcast_ref::<AcpError>().map(Self::from).or_else(|| e.downcast_ref::<AgentError>().map(Self::from))
    }
}

mod client;
pub mod event;
mod permission;

pub use client::{Away, Connection, Home, Modes, PLAN, Policy, Session, Switch, Turn, spawn};
pub use event::{AcpError, Ask, Auth, Caps, Choice, Command, Event, Media, Part, Permit, Step, Tool};
pub use permission::{Cmd, approve, command, git_status, parse, worker_permission};

use std::time::Duration;

/// An agent answers `initialize` and opening a session within this, as a check allows a step.
pub const OPEN: Duration = Duration::from_secs(300);

/// Fails a step the agent does not answer within `limit`.
pub async fn within<T>(limit: Duration, what: &str, step: impl Future<Output = Result<T, AcpError>>) -> Result<T, AcpError> {
    tokio::time::timeout(limit, step).await.unwrap_or_else(|_| Err(AcpError::Agent(format!("no answer to {what} within {} s", limit.as_secs()))))
}

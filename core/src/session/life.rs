use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tracing::{error, info, warn};
use ts_rs::TS;

use super::{Meta, SessionError, Sessions};
use crate::acp::AcpError;
use crate::protocol::{Pr, Update};
use crate::store::Status;

/// Longest title `session.update` accepts, in characters.
const TITLE_MAX: usize = 200;

/// What the read-only fork is asked after the first turn.
const TITLE_PROMPT: &str = "Write a title for this conversation in at most 8 words, in the language the user wrote in. Reply with the title only, on one line, without quotes or a final period.";

/// Why a session that stopped running needs the user; approval and working are read from `permits` and `status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Attention {
    Input,
    Failed,
    Plan,
    Done,
}

/// The attention a turn leaves: stopped with queued messages or ended early asks for input, a clean end with an empty queue is done (plan ready when its prompt went out in plan mode).
pub(super) fn after_turn(status: Status, stopped: bool, completed: bool, planned: bool, meta: &Meta) -> Option<Attention> {
    match status {
        Status::Stuck => Some(Attention::Failed),
        Status::Done => Some(Attention::Done),
        _ if stopped => (!meta.queue.is_empty()).then_some(Attention::Input),
        _ if !completed || !meta.queue.is_empty() => Some(Attention::Input),
        _ if planned => Some(Attention::Plan),
        _ => Some(Attention::Done),
    }
}

/// The attention of a turn whose end the thread holds but session.json missed; plan ready cannot be told apart from done.
pub(super) fn after_restart(status: Status, meta: &Meta) -> Option<Attention> {
    match status {
        Status::Stuck => Some(Attention::Failed),
        Status::Waiting if !meta.queue.is_empty() => Some(Attention::Input),
        _ => Some(Attention::Done),
    }
}

impl Sessions {
    /// Names the session from its first turn in a read-only fork; the title stays on any failure and after a rename.
    pub(super) async fn retitle(self: Arc<Self>, id: String) {
        let answer = match self.followup(&id, TITLE_PROMPT.to_owned(), Vec::new()).await {
            Ok(answer) => answer.text,
            Err(SessionError::Agent(e)) if matches!(e.downcast_ref(), Some(AcpError::NoFork)) => return info!(session = %id, "agent cannot fork; title kept"),
            Err(e) => return warn!(session = %id, error = %e, "title not generated; title kept"),
        };
        let line = answer.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default();
        let title = line.trim_matches(|c: char| matches!(c, '"' | '\'' | '‘' | '’' | '`' | '*' | '#' | '“' | '”' | '「' | '」') || c.is_whitespace()).split_whitespace().collect::<Vec<_>>().join(" ");
        let chars = title.chars().count();
        if chars == 0 || chars > TITLE_MAX {
            return warn!(session = %id, chars, "generated title out of bounds; title kept");
        }
        let mut live = self.lock();
        let Some(s) = live.get_mut(&id).filter(|s| !s.deleting) else { return };
        if s.meta.run.renamed {
            return info!(session = %id, "renamed while the title was generated; title kept");
        }
        let mut meta = s.meta.clone();
        meta.title = title;
        meta.run.titled = true;
        if let Err(e) = s.save_meta(&self.root, &meta, false) {
            return error!(session = %id, error = %format!("{e:#}"), "cannot save the generated title");
        }
        s.meta = meta;
        s.publish_meta();
        info!(session = %id, "title generated");
    }

    /// Renames, pins, archives or marks read up to a thread sequence; reading past the last turn end clears `done`.
    pub fn update(&self, change: Update) -> Result<Meta, SessionError> {
        let id = change.session.as_str();
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let mut meta = s.meta.clone();
        if let Some(title) = &change.title {
            let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
            let chars = title.chars().count();
            if chars == 0 || chars > TITLE_MAX {
                return Err(SessionError::Invalid(format!("a title has 1 to {TITLE_MAX} characters, not {chars}")));
            }
            meta.title = title;
            meta.run.renamed = true;
        }
        if let Some(pinned) = change.pinned {
            meta.pinned = pinned;
        }
        if let Some(archived) = change.archived {
            meta.archived = archived;
        }
        if let Some(seen) = change.seen {
            meta.seen = meta.seen.max(Some(seen.min(s.thread.next_seq().saturating_sub(1))));
            if meta.attention == Some(Attention::Done) && meta.seen >= meta.ended {
                meta.attention = None;
            }
        }
        s.save_meta(&self.root, &meta, false).map_err(SessionError::Store)?;
        s.meta = meta;
        s.publish_meta();
        info!(session = %id, renamed = change.title.is_some(), pinned = ?change.pinned, archived = ?change.archived, seen = ?change.seen, "session updated");
        Ok(s.meta.clone())
    }

    /// Records the pull request `session.git` read for the session's folder.
    pub fn set_pr(&self, id: &str, pr: Option<Pr>) -> Result<(), SessionError> {
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        if s.meta.pr == pr {
            return Ok(());
        }
        let meta = Meta { pr, ..s.meta.clone() };
        s.save_meta(&self.root, &meta, false).map_err(SessionError::Store)?;
        info!(session = %id, pr = ?meta.pr, "pull request recorded");
        s.meta = meta;
        s.publish_meta();
        Ok(())
    }
}

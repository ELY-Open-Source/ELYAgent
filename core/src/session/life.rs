use serde::{Deserialize, Serialize};
use tracing::info;
use ts_rs::TS;

use super::{Meta, SessionError, Sessions};
use crate::protocol::Update;
use crate::store::Status;

/// Longest title `session.update` accepts, in characters.
const TITLE_MAX: usize = 200;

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
}

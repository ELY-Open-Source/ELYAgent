use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tracing::info;
use ts_rs::TS;

use super::attach::{self, Message};
use super::disk::new_id;
use super::goal::Origin;
use super::{Attention, Live, Meta, SessionError, Sessions};
use crate::files::FilesError;
use crate::protocol::QueueAction;
use crate::store::Attached;

/// Serialized bytes one session's queue may hold.
const QUEUE_BYTES: usize = 64 << 10;

/// A message sent while a turn runs, waiting in the session's queue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Queued {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<Attached>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(skip)]
    pub remote: bool,
}

impl From<Queued> for Message {
    fn from(q: Queued) -> Self {
        Self { text: q.text, files: q.files, remote: q.remote }
    }
}

impl Live {
    /// Adds `message` to the queue and saves it. One sent after a stop follows that stopped turn.
    pub(super) fn enqueue(&mut self, root: &std::path::Path, message: Message) -> Result<(), SessionError> {
        let item = Queued { id: new_id().map_err(SessionError::Store)?, text: message.text, files: message.files, remote: message.remote };
        let mut meta = self.meta.clone();
        meta.queue.push(item.clone());
        fits(&meta.queue)?;
        self.save_meta(root, &meta, false).map_err(SessionError::Store)?;
        self.meta = meta;
        if self.stopping {
            self.go.push(item.id.clone());
        }
        self.publish_meta();
        info!(session = %self.meta.id, item = %item.id, queued = self.meta.queue.len(), after_stop = self.stopping, "message queued until the turn ends");
        Ok(())
    }

    /// The queued messages that start when the turn ends, with the ids `start` takes off the queue: all of them, or after a stop only those sent after it or sent now.
    pub(super) fn dequeue(&mut self, stopped: bool) -> (Vec<Message>, Vec<String>) {
        let go = std::mem::take(&mut self.go);
        let due: Vec<&Queued> = self.meta.queue.iter().filter(|q| !stopped || go.contains(&q.id)).collect();
        if stopped && due.len() < self.meta.queue.len() {
            info!(session = %self.meta.id, kept = self.meta.queue.len() - due.len(), "stop keeps the messages queued before it");
        }
        due.into_iter().map(|q| (Message::from(q.clone()), q.id.clone())).unzip()
    }
}

/// Refuses a queue over `QUEUE_BYTES`.
fn fits(queue: &[Queued]) -> Result<(), SessionError> {
    let len = serde_json::to_vec(queue).map_err(|e| SessionError::Store(e.into()))?.len();
    match len > QUEUE_BYTES {
        true => Err(SessionError::Files(FilesError::TooLarge { path: "queue".into(), len: len as u64, limit: QUEUE_BYTES as u64 })),
        false => Ok(()),
    }
}

impl Sessions {
    /// Edits, moves, cancels or sends now one queued message; sending now stops a running turn first (ACP has no steering) and succeeds only if a turn took the message.
    pub async fn queue(self: &Arc<Self>, id: &str, item: &str, action: QueueAction, remote: bool) -> Result<Meta, SessionError> {
        let stop = {
            let mut live = self.lock();
            let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            let at = s.meta.queue.iter().position(|q| q.id == item).ok_or_else(|| SessionError::Invalid(format!("no queued message {item}")))?;
            if s.sending.contains(item) {
                return Err(SessionError::Invalid(format!("queued message {item} is already being sent")));
            }
            let mut meta = s.meta.clone();
            let mut dropped = None;
            match action {
                QueueAction::Edit { ref text } => {
                    meta.queue[at].text = text.clone();
                    meta.queue[at].remote |= remote;
                    fits(&meta.queue)?;
                }
                QueueAction::Move { to } => {
                    let to = usize::try_from(to).ok().filter(|t| *t < meta.queue.len()).ok_or_else(|| SessionError::Invalid(format!("queue position {to} out of range")))?;
                    let moved = meta.queue.remove(at);
                    meta.queue.insert(to, moved);
                }
                QueueAction::Cancel => {
                    dropped = Some(meta.queue.remove(at));
                    if meta.queue.is_empty() && meta.run.stopped && meta.attention == Some(Attention::Input) {
                        meta.attention = None;
                    }
                }
                QueueAction::Send if s.turn.is_some() => {}
                QueueAction::Send => {
                    let message = Message::from(meta.queue[at].clone());
                    self.start(&mut live, id, vec![message], Duration::ZERO, Origin::User, &[item.to_owned()])?;
                    info!(session = %id, %item, "queued message sent now");
                    return Ok(live[id].meta.clone());
                }
            }
            let stop = matches!(action, QueueAction::Send);
            if stop {
                s.sending.insert(item.to_owned());
                s.go.push(item.to_owned());
            } else {
                s.save_meta(&self.root, &meta, false).map_err(SessionError::Store)?;
                s.meta = meta;
                s.publish_meta();
            }
            if let Some(q) = dropped {
                attach::discard(&self.root.join(id), &[Message::from(q)]);
            }
            let kind = match action {
                QueueAction::Edit { .. } => "edit",
                QueueAction::Move { .. } => "move",
                QueueAction::Cancel => "cancel",
                QueueAction::Send => "send after stop",
            };
            info!(session = %id, %item, action = kind, "queue changed");
            stop.then(|| s.turn.as_ref().map(|(n, _)| *n)).flatten()
        };
        let Some(n) = stop else {
            let live = self.lock();
            return live.get(id).map(|s| s.meta.clone()).ok_or_else(|| SessionError::NotFound(id.to_owned()));
        };
        let halted = self.halt(id, Some(n)).await;
        let mut live = self.lock();
        let s = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        s.sending.remove(item);
        let taken = s.sent.remove(item);
        halted?;
        match taken {
            true => Ok(s.meta.clone()),
            false => Err(SessionError::Agent(anyhow::anyhow!("queued message {item} was not sent"))),
        }
    }
}

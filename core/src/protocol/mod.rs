//! Frames between the frontend and Core over one WebSocket per machine; `cargo test` writes their TypeScript to `app/src/protocol/`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::session::{Meta, Skipped};
use crate::store::Event;

mod call;
mod error;
mod reply;
#[cfg(test)]
mod props;
#[cfg(test)]
mod tests;

pub use call::*;
pub use error::*;
pub use reply::*;

pub const VERSION: u32 = 4;
/// The machine id this Core gives itself in its machine directory.
pub const LOCAL: &str = "local";

/// One entry of `GET /api/machines`, the same shape the hub returns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub online: bool,
    /// The Tailscale login the machine belongs to, as names repeat across logins; absent on the others and from an older helper.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub login: Option<String>,
}

/// A frontend request: `{"id":1,"method":"session.send","params":{...}}`; `id` comes back on its reply.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Request {
    pub id: u64,
    #[serde(flatten)]
    pub call: Call,
}

/// Everything Core sends; the first frame on a connection is `hello`.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum Frame {
    Hello {
        #[ts(type = "4")]
        version: u32,
        /// Why the automation scheduler is paused, when it is.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        halted: Option<String>,
        /// Where `link.deploy` stands; sent to this computer's connections only.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        deploy: Option<DeployState>,
        /// Sessions this Core could not open when it started.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<Skipped>>", optional)]
        skipped: Vec<Skipped>,
        /// How many more sessions it could not open than `skipped` lists; absent when it lists all.
        #[serde(skip_serializing_if = "is_zero")]
        #[ts(as = "Option<u64>", optional)]
        skipped_more: u64,
    },
    Reply { id: u64, reply: Reply },
    /// `id` is 0 when the request had no readable id.
    Fail { id: u64, error: Failure },
    /// Push: a session changed, or was deleted when `session` is null.
    Session { id: String, session: Option<Box<Meta>> },
    /// Push: a new event of the thread this connection last read; it may repeat events that read returned.
    Event { session: String, thread: String, event: Event },
    /// Push: new events of the watched thread, joined: those of 8 ms on this computer and over Tailscale, at most 4 frames a second over Cloudflare.
    Events { session: String, thread: String, events: Vec<Event> },
    /// Push: the automation list changed, by a person or an agent.
    Automations { automations: Vec<AutomationEntry> },
    /// Push: the automation scheduler paused or resumed; `halted` is why it is paused, absent once it runs again.
    Halted {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        halted: Option<String>,
    },
    /// Push to this computer's connections: where `link.deploy` stands, absent once nothing is left to show.
    Deploy {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        deploy: Option<DeployState>,
    },
}

impl Frame {
    /// Leaves the slash commands out of every session in it, for a connection that asked for them so; a reply missing here only goes out whole.
    pub(crate) fn lean(&mut self) {
        match self {
            Self::Session { session: Some(m), .. } => m.lean(),
            Self::Reply { reply: Reply::SessionCreate(m) | Reply::SessionGoal(m) | Reply::SessionConfig(m) | Reply::SessionSwarm(m) | Reply::SessionPermit(m) | Reply::SessionQueue(m) | Reply::SessionUpdate(m) | Reply::AutomationsRun(m), .. } => m.lean(),
            _ => {}
        }
    }
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// A failure's message as the log keeps it, and as a frame it would not fit carries it: its first 1000 characters and how much was cut.
pub(crate) fn cut_message(message: &str) -> std::borrow::Cow<'_, str> {
    match message.char_indices().nth(1000) {
        Some((at, _)) => format!("{}…[cut {} bytes]", &message[..at], message.len() - at).into(),
        None => message.into(),
    }
}

/// Encodes a frame; any reply larger than `page_bytes` becomes `too_large`, and a failure larger than that has its message cut, so the WebSocket stays open.
pub(crate) fn encode_frame(frame: &Frame, page_bytes: usize) -> Result<String, serde_json::Error> {
    let text = serde_json::to_string(frame)?;
    if let Frame::Reply { id, .. } = frame
        && text.len() > page_bytes
    {
        tracing::warn!(id, bytes = text.len(), limit = page_bytes, "reply exceeds frame limit");
        let fail = Frame::Fail { id: *id, error: Failure { kind: ErrorKind::TooLarge, message: format!("reply is {} bytes; the limit is {page_bytes}", text.len()) } };
        return serde_json::to_string(&fail);
    }
    if let Frame::Fail { id, error: Failure { kind, message } } = frame
        && text.len() > page_bytes
    {
        tracing::warn!(id, bytes = text.len(), limit = page_bytes, "failure exceeds frame limit");
        return serde_json::to_string(&Frame::Fail { id: *id, error: Failure { kind: *kind, message: cut_message(message).into_owned() } });
    }
    Ok(text)
}

/// Cuts a page to `page_bytes` of serialized events (leaving `envelope` room) from its oldest or newest end, keeping at least one; each event is first cut to a line, as one written before that limit may be longer, and the page ends before one that cannot be sent.
pub(crate) fn fit_page(mut events: Vec<Event>, oldest: bool, page_bytes: usize, envelope: usize) -> anyhow::Result<Vec<Event>> {
    if !oldest {
        events.reverse();
    }
    let (mut total, mut kept) = (envelope, Vec::new());
    for event in events {
        let event = match crate::store::fit_read(event, page_bytes.saturating_sub(envelope)) {
            Ok(event) => event,
            Err(e) if !kept.is_empty() => {
                tracing::warn!(error = %format!("{e:#}"), kept = kept.len(), "page ends before an event it cannot send");
                break;
            }
            Err(e) => return Err(e),
        };
        total += serde_json::to_vec(&event)?.len() + 1;
        if !kept.is_empty() && total > page_bytes {
            break;
        }
        kept.push(event);
    }
    if !oldest {
        kept.reverse();
    }
    Ok(kept)
}

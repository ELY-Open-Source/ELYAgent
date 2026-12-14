//! Goal: the checklist registered with `ely tasks` decides after each main turn whether the session is done, stuck or goes on.

use std::collections::BTreeMap;
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tracing::{error, info, warn};
use ts_rs::TS;

use super::{AskError, Live, Meta, Sessions, canonical, save};
use crate::files;
use crate::protocol::ErrorKind;
use crate::store::{self, Kind, Status};
use crate::text;

/// Appended to the next message sent after Goal is turned on.
pub const BRIEF: &str = include_str!("../goal.md");
/// Waits before each retry after a failed turn; then the session is stuck.
const RETRIES: [Duration; 3] = [Duration::from_secs(60), Duration::from_secs(300), Duration::from_secs(900)];
/// Turns in a row without progress before the session is stuck.
const IDLE_LIMIT: u32 = 3;

/// Checkbox counts of the registered checklist: `[ ]`, `[x]` and `[!]`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Progress {
    pub open: u32,
    pub done: u32,
    pub failed: u32,
}

impl Progress {
    fn settled(&self) -> u32 {
        self.done + self.failed
    }
}

#[derive(Debug)]
pub enum TasksError {
    NoSession(PathBuf),
    NotFile(PathBuf),
    Read(String),
}

impl fmt::Display for TasksError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoSession(path) => f.write_str(&text::ERR_NO_SESSION.replace("{path}", &path.display().to_string())),
            Self::NotFile(path) => f.write_str(&text::ERR_TASKS_NOT_FILE.replace("{path}", &path.display().to_string())),
            Self::Read(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for TasksError {}

/// Goal's own state: kept in session.json, never sent to the app.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Run {
    /// The brief still has to reach the agent in a turn that ends normally.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub brief: bool,
    /// Goal turns in a row without progress.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub idle: u32,
    /// Failed turns in a row, each followed by a retry.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub failures: u32,
    /// HEAD at the last count, to tell new commits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// The running turn's messages, sent again if it fails before the agent opened a session.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<String>,
    /// Starting seq in `main.jsonl` where `pending` User events begin; None when already recorded or empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_seq: Option<u64>,
    /// A Goal session the last Core left running; `resume` continues it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub resume: bool,
    /// Agent-advertised default `thought_level` per model key ("" for model-less agents), persisted so cold resets restore defaults cleanly.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub default_levels: BTreeMap<String, Option<String>>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// Counts list items `- [ ]`, `- [x]` and `- [!]` (also with `*` or `+`) at any indent.
pub fn count(path: &Path) -> anyhow::Result<Progress> {
    let mut body = String::new();
    store::open_regular(path, false)?.read_to_string(&mut body).with_context(|| format!("read {}", path.display()))?;
    let mut p = Progress::default();
    for line in body.lines() {
        let line = line.trim_start();
        let Some(rest) = line.strip_prefix(['-', '*', '+']).filter(|r| r.starts_with([' ', '\t'])) else { continue };
        match rest.trim_start().get(..3) {
            Some("[ ]") => p.open += 1,
            Some("[x]" | "[X]") => p.done += 1,
            Some("[!]") => p.failed += 1,
            _ => {}
        }
    }
    Ok(p)
}

/// Where a turn's messages come from: the user, Goal's Continue, or a retry of a turn whose messages are already in the thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Origin {
    User,
    Goal,
    Retry,
}

/// The checklist counts and HEAD after a turn, read off the session lock.
pub(super) struct Seen {
    registered: u64,
    progress: Option<anyhow::Result<Progress>>,
    head: anyhow::Result<Option<String>>,
}

pub(super) fn see(meta: &Meta, registered: u64) -> Seen {
    Seen { registered, progress: meta.tasks.as_deref().map(count), head: files::base(&meta.dir).map_err(anyhow::Error::from) }
}

/// What comes after a turn: its end status and, if any, the next turn's messages, delay, and whether Goal sends them.
pub(super) struct Next {
    pub status: Status,
    pub start: Option<(Vec<String>, Duration, Origin)>,
}

impl Live {
    /// Decides what follows a turn that ended with `status`: messages sent during it go first; a stop leaves the session waiting; otherwise Goal continues, retries or settles.
    pub(super) fn next(&mut self, status: Status, seen: Option<Seen>) -> Next {
        let id = self.meta.id.clone();
        let stopped = std::mem::take(&mut self.stopping);
        let status = if stopped { Status::Waiting } else { status };
        let failed = status == Status::Stuck;
        self.meta.run.pending_seq = None;
        if !failed {
            self.meta.run.pending.clear();
        }
        if !failed && !stopped && std::mem::take(&mut self.carried) {
            self.meta.run.brief = false;
        }
        if !self.queued.is_empty() {
            return Next { status, start: Some((std::mem::take(&mut self.queued), Duration::ZERO, Origin::User)) };
        }
        if stopped || !self.meta.goal {
            return Next { status, start: None };
        }
        if failed {
            self.meta.run.failures += 1;
            return match RETRIES.get(self.meta.run.failures as usize - 1) {
                Some(wait) => {
                    info!(session = %id, retry = self.meta.run.failures, wait_s = wait.as_secs(), "Goal retries the failed turn");
                    let (texts, origin) = self.again();
                    Next { status, start: Some((texts, *wait, origin)) }
                }
                None => {
                    warn!(session = %id, "Goal turn failed after all retries; stuck");
                    self.meta.run.failures = 0;
                    Next { status, start: None }
                }
            };
        }
        self.meta.run.failures = 0;
        let Some(seen) = seen else { return Next { status, start: None } };
        if seen.registered != self.registered {
            info!(session = %id, "checklist registered while it was counted; counted after the next turn");
            return Next { status, start: Some((vec![text::CONTINUE.to_owned()], Duration::ZERO, Origin::Goal)) };
        }
        let head = match seen.head {
            Ok(head) => head,
            Err(e) => {
                self.note(format!("read git HEAD for Goal progress: {e:#}"), None);
                self.meta.run.head.clone()
            }
        };
        let now = match seen.progress {
            Some(Ok(p)) => Some(p),
            Some(Err(e)) => {
                self.note(format!("{e:#}"), None);
                None
            }
            None => None,
        };
        let moved = self.meta.run.head.is_some() && head != self.meta.run.head;
        let progressed = now.is_some_and(|p| p.settled() > self.meta.progress.map_or(0, |b| b.settled()) || moved);
        if now.is_some() {
            self.meta.progress = now;
        }
        self.meta.run.head = head;
        if now.is_some_and(|p| p.open == 0) {
            info!(session = %id, progress = ?now, "Goal checklist has no open item; done");
            return Next { status: Status::Done, start: None };
        }
        self.meta.run.idle = if progressed { 0 } else { self.meta.run.idle + 1 };
        info!(session = %id, progress = ?now, progressed, idle = self.meta.run.idle, "Goal turn counted");
        if self.meta.run.idle >= IDLE_LIMIT {
            self.note(format!("no progress in {IDLE_LIMIT} turns in a row"), Some(ErrorKind::NoProgress));
            self.meta.run.idle = 0;
            return Next { status: Status::Stuck, start: None };
        }
        Next { status, start: Some((vec![text::CONTINUE.to_owned()], Duration::ZERO, Origin::Goal)) }
    }

    /// What a retry or a restart sends: the unfinished turn's messages again, or Continue when none are kept.
    fn again(&self) -> (Vec<String>, Origin) {
        match self.meta.run.pending.is_empty() {
            false => (self.meta.run.pending.clone(), Origin::Retry),
            true => (vec![text::CONTINUE.to_owned()], Origin::Goal),
        }
    }

    fn note(&mut self, message: String, kind: Option<ErrorKind>) {
        warn!(session = %self.meta.id, %message, ?kind, "Goal");
        if let Err(e) = self.record(Kind::Error { message, kind }) {
            error!(session = %self.meta.id, error = %format!("{e:#}"), "cannot record the Goal error");
        }
    }
}

impl Sessions {
    /// Turns Goal on or off; turning it on sends the brief with the next message and starts the counts afresh, HEAD from the next count; turning it off ends a retry wait.
    pub fn set_goal(&self, id: &str, on: bool) -> Result<(), super::SessionError> {
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| super::SessionError::NotFound(id.to_owned()))?;
        if s.meta.goal == on {
            return Ok(());
        }
        let run = Run { brief: on, idle: 0, failures: 0, head: None, resume: false, ..s.meta.run.clone() };
        let meta = Meta { goal: on, run, ..s.meta.clone() };
        save(&self.root, &meta).map_err(super::SessionError::Store)?;
        s.meta = meta;
        s.publish_meta();
        info!(session = %id, on, "Goal switched");
        if let (false, true, Some((n, abort))) = (on, s.delayed, &s.turn) {
            s.stopping = true;
            if s.agent.is_none() {
                s.cancel_connect.send_modify(|v| *v += 1);
            }
            abort.abort();
            info!(session = %id, turn = n, "Goal off ends the retry wait");
        }
        Ok(())
    }

    /// Registers the checklist at `path` (relative to `cwd`) for the session running in `cwd`, with its counts and HEAD as the baseline.
    pub fn register(&self, cwd: &Path, path: &Path) -> Result<(PathBuf, Progress), TasksError> {
        let id = self.owner(cwd).map_err(|e| match e {
            AskError::NoSession(p) => TasksError::NoSession(p),
            other => TasksError::Read(other.to_string()),
        })?;
        let given = cwd.join(path);
        let file = canonical(&given).ok().filter(|f| f.is_file()).ok_or(TasksError::NotFile(given))?;
        let progress = count(&file).map_err(|e| TasksError::Read(format!("{e:#}")))?;
        let dir = self.lock().get(&id).map(|s| s.meta.dir.clone()).ok_or_else(|| TasksError::NoSession(cwd.to_owned()))?;
        let head = files::base(&dir).map_err(|e| TasksError::Read(e.to_string()))?;
        let mut live = self.lock();
        let s = live.get_mut(&id).ok_or_else(|| TasksError::NoSession(cwd.to_owned()))?;
        let meta = Meta { tasks: Some(file.clone()), progress: Some(progress), run: Run { head, ..s.meta.run.clone() }, ..s.meta.clone() };
        save(&self.root, &meta).map_err(|e| TasksError::Read(format!("{e:#}")))?;
        s.meta = meta;
        s.registered += 1;
        s.publish_meta();
        info!(session = %id, tasks = %file.display(), ?progress, "Goal checklist registered");
        Ok((file, progress))
    }

    /// Continues the Goal sessions that were running when a Core stopped; call it once `ely tasks` can reach this Core.
    pub fn resume(self: &Arc<Self>) {
        let mut live = self.lock();
        let ids: Vec<String> = live.values().filter(|s| s.meta.run.resume && s.meta.goal && !s.deleting).map(|s| s.meta.id.clone()).collect();
        for id in ids {
            let Some((texts, origin)) = live.get(&id).map(Live::again) else { continue };
            match self.start(&mut live, &id, texts, Duration::ZERO, origin) {
                Ok(()) => info!(session = %id, "Goal session resumed after a Core restart"),
                Err(e) => error!(session = %id, error = %e, "cannot resume the Goal session"),
            }
        }
    }
}

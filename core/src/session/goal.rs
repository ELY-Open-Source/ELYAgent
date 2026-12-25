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

use jiff::Timestamp;
use jiff::tz::TimeZone;

use super::attach::{self, Message};
use super::{AskError, Attention, Live, Meta, Rewound, Sessions, canonical, limit};
use crate::files;
use crate::protocol::{ErrorKind, GoalLimit};
use crate::store::{self, Kind, Status};
use crate::text;

/// Appended to the next message sent after Goal is turned on.
pub const BRIEF: &str = include_str!("../goal.md");
/// Appended to the next message sent after Goal is replaced.
pub const REPLACE_BRIEF: &str = include_str!("../goal_replace.md");
/// Put before the messages of a retried turn.
pub const RETRY: &str = include_str!("../retry.md");
/// Waits before each retry after a failed turn; then the session is stuck.
pub(super) const RETRIES: [Duration; 3] = [Duration::from_secs(60), Duration::from_secs(300), Duration::from_secs(900)];
/// How long Goal waits out usage limits in a row before the session is stuck.
pub(super) const LIMIT_SPAN: Duration = Duration::from_secs(24 * 3600);
/// The wait after a usage limit whose reset time cannot be read.
const LIMIT_RETRY: Duration = Duration::from_secs(30 * 60);
/// The shortest wait after a usage limit, so a reset already past does not retry at once.
const LIMIT_FLOOR: Duration = Duration::from_secs(60);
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
        self.done.saturating_add(self.failed)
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

/// Which Goal instructions still have to reach the agent in a turn that ends normally.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Brief {
    #[default]
    None,
    Start,
    Replace,
}

impl Brief {
    pub fn is_none(&self) -> bool {
        matches!(self, Self::None)
    }

    pub fn text(self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::Start => Some(BRIEF),
            Self::Replace => Some(REPLACE_BRIEF),
        }
    }
}

/// Which Swarm prompt/change/off notice still has to reach the main agent in a turn that ends normally.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SwarmNotice {
    #[default]
    None,
    Workflow,
    Changed,
    Off,
}

impl SwarmNotice {
    pub fn is_none(&self) -> bool {
        matches!(self, Self::None)
    }
}

/// A message the agent took into turn `turn`, by its queue id `item`; its line in the thread, if written, has a seq of at least `seq`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Joined {
    pub item: String,
    pub message: Message,
    pub turn: u64,
    pub seq: u64,
}

/// Goal and Swarm runtime state kept in session.json, never sent to the app.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Run {
    /// The last turn ended by a stop, so its `input` attention lasts only while the queue holds messages.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
    /// The user renamed the session, so generated titles no longer replace it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub renamed: bool,
    /// The last user turn's prompt came over a remote connection; Goal turns after it keep it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remote: bool,
    /// The user wrote in this automation run, so pruning keeps it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replied: bool,
    /// The title was generated, so a restart keeps it whole.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub titled: bool,
    /// The brief still has to reach the agent in a turn that ends normally.
    #[serde(default, skip_serializing_if = "Brief::is_none")]
    pub brief: Brief,
    /// Pending Swarm prompt, workflow-changed notice, or disable notice for the next normal turn.
    #[serde(default, skip_serializing_if = "SwarmNotice::is_none")]
    pub swarm_notice: SwarmNotice,
    /// True once Swarm instructions may have been dispatched to this session's agent (persisted before send; cleared only after an Off turn completes cleanly).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub had_swarm: bool,
    /// Committed prompt snapshot filename in the session directory (`prompt.md` or `prompt.<id>.md`); None outside Swarm or legacy files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_file: Option<String>,
    /// Goal turns in a row without progress.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub idle: u32,
    /// Turns and tokens spent since Goal was turned on or replaced, held against `Meta.limit`.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub goal_turns: u32,
    #[serde(default, skip_serializing_if = "is_zero_turns")]
    pub goal_tokens: u64,
    /// Failed turns in a row, each followed by a retry.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub failures: u32,
    /// Unix milliseconds of the first usage-limit failure in a row; the session waits out limits for 24 hours from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limited: Option<u64>,
    /// Unix milliseconds the retry wait of the last Core ends at; `resume` waits until then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_at: Option<u64>,
    /// What the user allowed for the rest of the session; a change of permission mode takes them back.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed: Vec<crate::acp::Cover>,
    /// What each place of this ACP session held before Ely first switched it to plan or full access; kept after the return, since a resumed codex session reports full access even then.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub away: Vec<crate::acp::Away>,
    /// HEAD at the last count, to tell new commits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// The running turn's messages, sent again when a retry follows its failure.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<Message>,
    /// `pending` is Core's own Continue, not something the user wrote.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub own: bool,
    /// Messages the agent took into a running turn that the thread may not hold yet; a restart writes those it lacks.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub joined: Vec<Joined>,
    /// Starting seq in `main.jsonl` where `pending` User events begin; None when already recorded or empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_seq: Option<u64>,
    /// A turn the last Core left running; `resume` continues it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub resume: bool,
    /// Restarts that continued this turn without Goal; `Meta::begin` counts them.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub resumes: u32,
    /// Unix milliseconds the running turn was cut off at, set by the first Core that finds it so; later ones go by it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cut_at: Option<u64>,
    /// The scheduled time of the automation this session was opened for; none for a run the user asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<u64>,
    /// Turns started so far; the next turn's checkpoint and user events take the next number.
    #[serde(default, skip_serializing_if = "is_zero_turns")]
    pub turns: u64,
    /// The repository's common git directory, recorded at the first checkpoint so delete can remove its refs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_dir: Option<PathBuf>,
    /// Common git directories of earlier checkpoints, when the session directory later fell in another repository.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub old_git_dirs: Vec<PathBuf>,
    /// Answers the agent took that the thread failed to record, by request id; a restart records them.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub chosen: BTreeMap<String, String>,
    /// A file rewind the agent has not been told about yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewound: Option<Rewound>,
    /// A rewind or undo under way, saved before it touches files so a restart after a crash can tell what it may have changed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restoring: Option<super::rewind::Restoring>,
    /// The model the agent picked in this session's first ACP session, before any override; clearing the model goes back to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    /// Agent-advertised default `thought_level` per model key ("" for model-less agents), persisted so cold resets restore defaults cleanly.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub default_levels: BTreeMap<String, Option<String>>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

fn is_zero_turns(n: &u64) -> bool {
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
    pub start: Option<(Vec<Message>, Duration, Origin)>,
}

impl Live {
    /// What follows a turn: `decide`, then a Goal continuation, retry or usage-limit wait past the turn or token limit settles as stuck instead and the queue goes out.
    pub(super) fn next(&mut self, status: Status, seen: Option<Seen>, ended: [bool; 2], limit: Option<(&str, Timestamp)>) -> Next {
        let limited = self.limited.take();
        let held = limited.is_some();
        let next = self.decide(status, seen, ended, limit);
        let automatic = next.start.as_ref().is_some_and(|(_, _, origin)| *origin != Origin::User);
        match limited.or_else(|| self.over(1).filter(|_| automatic)) {
            Some(message) => {
                info!(session = %self.meta.id, turns = self.meta.run.goal_turns, tokens = self.meta.run.goal_tokens, limit = ?self.meta.limit, held, "Goal stops at its limit");
                self.note(message, Some(ErrorKind::GoalLimit));
                self.meta.run.failures = 0;
                if !automatic && next.start.is_some() {
                    return next;
                }
                self.meta.run.limited = None;
                let (queued, ids) = if automatic { self.dequeue(false) } else { Default::default() };
                if queued.is_empty() {
                    return Next { status: Status::Stuck, start: None };
                }
                self.due = ids;
                Next { status: next.status, start: Some((queued, Duration::ZERO, Origin::User)) }
            }
            None => next,
        }
    }

    /// The limit the Goal reaches with `more` prompts past those sent since it was turned on, if any.
    pub(super) fn over(&self, more: u32) -> Option<String> {
        let limit = self.meta.limit.filter(|_| self.meta.goal)?;
        let run = &self.meta.run;
        match (limit.turns, limit.tokens) {
            (Some(turns), _) if run.goal_turns.checked_add(more).is_none_or(|n| n > turns) => Some(format!("Goal limit of {turns} turns reached")),
            (_, Some(tokens)) if run.goal_tokens >= tokens => Some(format!("Goal limit of {tokens} tokens reached ({} used)", run.goal_tokens)),
            _ => None,
        }
    }

    /// Decides what Goal wants after a turn that ended with `status` and the agent's usage-limit error with its arrival (`completed` only on ACP `EndTurn`, `plan` when a plan-mode turn left its plan ready): a failed Goal turn that hit a usage limit waits it out first; messages sent during it go next, also once limits have lasted 24 hours, which otherwise leaves it stuck; a stop or a ready plan leaves the session waiting; otherwise Goal continues, retries or settles.
    fn decide(&mut self, status: Status, seen: Option<Seen>, [completed, plan]: [bool; 2], limit: Option<(&str, Timestamp)>) -> Next {
        let id = self.meta.id.clone();
        let stopped = std::mem::take(&mut self.stopping);
        let status = if stopped { Status::Waiting } else { status };
        let failed = status == Status::Stuck;
        let delivered = !failed && !stopped && completed;
        self.meta.run.pending_seq = None;
        if !failed {
            self.meta.run.pending.clear();
        }
        let carried = std::mem::take(&mut self.carried_brief);
        if delivered && carried == Some(self.brief_gen) {
            self.meta.run.brief = Brief::None;
        }
        let carried_swarm = std::mem::take(&mut self.carried_swarm);
        if delivered && carried_swarm == Some(self.swarm_gen) {
            if self.meta.run.swarm_notice == SwarmNotice::Off {
                self.meta.run.had_swarm = false;
            }
            self.meta.run.swarm_notice = SwarmNotice::None;
        }
        let expired = match limit.filter(|_| failed && !stopped) {
            Some((error, arrived)) => match self.wait_limit(error, arrived, status) {
                Some(next) => return next,
                None => true,
            },
            None => {
                self.meta.run.limited = None;
                false
            }
        };
        let (queued, ids) = self.dequeue(stopped);
        if !queued.is_empty() {
            self.due = ids;
            return Next { status, start: Some((queued, Duration::ZERO, Origin::User)) };
        }
        if stopped || !self.meta.goal || expired {
            return Next { status, start: None };
        }
        if plan {
            info!(session = %id, "Goal waits: the plan is ready");
            return Next { status, start: None };
        }
        if failed {
            self.meta.run.failures = self.meta.run.failures.saturating_add(1);
            return match RETRIES.get(self.meta.run.failures as usize - 1) {
                Some(wait) => {
                    info!(session = %id, retry = self.meta.run.failures, wait_s = wait.as_secs(), "Goal retries the failed turn");
                    let (messages, origin) = self.again();
                    Next { status, start: Some((messages, *wait, origin)) }
                }
                None => {
                    warn!(session = %id, "Goal turn failed after all retries; stuck");
                    self.meta.run.failures = 0;
                    Next { status, start: None }
                }
            };
        }
        self.meta.run.failures = 0;
        if !self.meta.run.brief.is_none() && carried != Some(self.brief_gen) {
            info!(session = %id, "Goal brief was enabled during this turn; continuing without settling or incrementing idle");
            return Next { status, start: Some((vec![Message::from(text::CONTINUE)], Duration::ZERO, Origin::Goal)) };
        }
        let Some(seen) = seen else { return Next { status, start: None } };
        if seen.registered != self.registered {
            info!(session = %id, "checklist registered while it was counted; counted after the next turn");
            return Next { status, start: Some((vec![Message::from(text::CONTINUE)], Duration::ZERO, Origin::Goal)) };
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
        self.meta.run.idle = if progressed { 0 } else { self.meta.run.idle.saturating_add(1) };
        info!(session = %id, progress = ?now, progressed, idle = self.meta.run.idle, "Goal turn counted");
        if self.meta.run.idle >= IDLE_LIMIT {
            self.note(format!("no progress in {IDLE_LIMIT} turns in a row"), Some(ErrorKind::NoProgress));
            self.meta.run.idle = 0;
            return Next { status: Status::Stuck, start: None };
        }
        Next { status, start: Some((vec![Message::from(text::CONTINUE)], Duration::ZERO, Origin::Goal)) }
    }

    /// Retries after the reset the error names, read as of its arrival (else 30 minutes from now, and at least a minute from now), not counting against the failure retries; none once limits last 24 hours from the first wait.
    fn wait_limit(&mut self, error: &str, arrived: Timestamp, status: Status) -> Option<Next> {
        let id = self.meta.id.clone();
        let now = Timestamp::now();
        let now_ms = now.as_millisecond().max(0) as u64;
        // A clock set back since would add to the day.
        let since = self.meta.run.limited.map_or(now_ms, |s| s.min(now_ms));
        self.meta.run.limited = Some(since);
        let end = since.saturating_add(LIMIT_SPAN.as_millis() as u64);
        if now_ms >= end {
            warn!(session = %id, since, "waited out usage limits for 24 hours; the session stops after any queued messages");
            self.meta.run.limited = None;
            self.meta.run.failures = 0;
            return None;
        }
        let zone = TimeZone::try_system().inspect_err(|e| error!(session = %id, error = %e, "cannot read this machine's time zone for a usage limit's reset")).ok();
        let reset = limit::reset(error, arrived, zone.as_ref());
        let at = match reset {
            Some(at) => (at.as_millisecond().max(0) as u64).max(now_ms + LIMIT_FLOOR.as_millis() as u64),
            None => now_ms + LIMIT_RETRY.as_millis() as u64,
        }
        .min(end);
        info!(session = %id, reset = ?reset, wait_s = (at - now_ms) / 1000, since, "waits out a usage limit");
        let (messages, origin) = self.again();
        Some(Next { status, start: Some((messages, Duration::from_millis(at - now_ms), origin)) })
    }

    /// What a retry or a restart sends: the unfinished turn's messages again, or Continue when none are kept.
    fn again(&self) -> (Vec<Message>, Origin) {
        match self.meta.run.pending.is_empty() {
            false => (self.meta.run.pending.clone(), Origin::Retry),
            true => (vec![Message::from(text::CONTINUE)], Origin::Goal),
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
    /// Turns Goal on, replaces an existing Goal, or turns it off; enabling or replacing clears any old checklist, resets `Done`/`Stuck` to `Waiting`, and cancels a retry wait when needed.
    pub fn set_goal(&self, id: &str, on: bool, replace: bool, limit: Option<GoalLimit>) -> Result<Meta, super::SessionError> {
        if !on && replace {
            return Err(super::SessionError::Invalid("session.goal replace requires on = true".to_owned()));
        }
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| super::SessionError::NotFound(id.to_owned()))?;
        if replace && s.turn.is_some() && !s.delayed {
            return Err(super::SessionError::Running(id.to_owned()));
        }
        if limit.is_some_and(|l| l.turns == Some(0) || l.tokens == Some(0)) {
            return Err(super::SessionError::Invalid("a Goal limit is at least 1".to_owned()));
        }
        if !replace && s.meta.goal == on {
            if limit.is_none() || limit == s.meta.limit.or(Some(GoalLimit::default())) {
                return Ok(s.meta.clone());
            }
            let meta = Meta { limit: limit.filter(|l| *l != GoalLimit::default()), ..s.meta.clone() };
            s.save_meta(&self.root, &meta, false).map_err(super::SessionError::Store)?;
            s.meta = meta;
            s.publish_meta();
            info!(session = %id, limit = ?s.meta.limit, "Goal limit changed");
            return Ok(s.meta.clone());
        }
        let cancel_delay = s.delayed && s.turn.is_some() && (!on || replace);
        let reset_status = on && s.turn.is_none() && matches!(s.meta.status, Status::Done | Status::Stuck);
        let mut run = Run {
            brief: match (on, replace) {
                (false, _) => Brief::None,
                (true, false) => Brief::Start,
                (true, true) => Brief::Replace,
            },
            idle: 0,
            failures: 0,
            // A wait that goes on keeps the day it counts from.
            limited: s.meta.run.limited.filter(|_| s.delayed && !cancel_delay),
            goal_turns: if on { 0 } else { s.meta.run.goal_turns },
            goal_tokens: if on { 0 } else { s.meta.run.goal_tokens },
            head: None,
            resume: false,
            ..s.meta.run.clone()
        };
        if cancel_delay {
            run.pending.clear();
            run.pending_seq = None;
        }
        let limit = match limit {
            Some(l) => Some(l).filter(|l| *l != GoalLimit::default()),
            None => s.meta.limit,
        };
        let mut meta = Meta { goal: on, run, limit, ..s.meta.clone() };
        if on {
            meta.tasks = None;
            meta.progress = None;
        }
        if cancel_delay {
            (meta.retry_at, meta.limit_wait) = (None, false);
        }
        let dropped = match cancel_delay && replace {
            // One offered to the agent stays until its offer is settled: the agent may have it.
            true => meta.queue.extract_if(.., |q| !s.offering(&q.id)).collect(),
            false => Vec::new(),
        };
        if reset_status {
            meta.status = Status::Waiting;
            (meta.retry_at, meta.limit_wait) = (None, false);
            meta.active = super::now().map_err(super::SessionError::Store)?;
        }
        s.save_meta(&self.root, &meta, cancel_delay).map_err(super::SessionError::Store)?;
        s.meta = meta;
        s.brief_gen += 1;
        if on {
            s.registered += 1;
        }
        s.publish_meta();
        if reset_status && let Err(e) = s.record(Kind::Status { status: Status::Waiting, turn: None }) {
            error!(session = %id, error = %format!("{e:#}"), "cannot record status reset after Goal change");
        }
        let updated = s.meta.clone();
        info!(session = %id, on, replace, reset_status, cancel_delay, "Goal switched");
        if cancel_delay && let Some((n, abort)) = &s.turn {
            s.stopping = true;
            // What a replaced Goal keeps was meant for the old one, so it waits for the user, even if turning that one off just before had it go out.
            match replace {
                true => s.go.clear(),
                false => s.go.extend(s.meta.queue.iter().map(|q| q.id.clone())),
            }
            if !dropped.is_empty() {
                info!(session = %id, dropped = dropped.len(), "Goal replace drops messages queued during retry wait");
                attach::discard(&self.root.join(id), &dropped.into_iter().map(attach::Message::from).collect::<Vec<_>>());
            }
            if s.agent.is_none() {
                s.cancel_connect.send_modify(|v| *v += 1);
            }
            abort.abort();
            info!(session = %id, turn = n, replace, "Goal change ends the retry wait");
        }
        Ok(updated)
    }

    /// Registers the checklist at `path` (relative to `cwd`) for the Goal session `find_owner` gives, with its counts and HEAD as the baseline.
    pub fn register(&self, session: Option<&str>, cwd: &Path, path: &Path) -> Result<(PathBuf, Progress), TasksError> {
        let id = self.owner(session, cwd).map_err(|e| match e {
            AskError::NoSession(p) => TasksError::NoSession(p),
            other => TasksError::Read(other.to_string()),
        })?;
        let (dir, turn_n, reg_before) = {
            let live = self.lock();
            let s = live
                .get(&id)
                .filter(|s| !s.deleting && !s.delayed && s.meta.goal && (s.meta.run.brief.is_none() || s.carried_brief == Some(s.brief_gen)))
                .ok_or_else(|| TasksError::NoSession(cwd.to_owned()))?;
            (s.meta.dir.clone(), s.turn.as_ref().map(|(n, _)| *n), s.registered)
        };
        let given = cwd.join(path);
        let file = canonical(&given).ok().filter(|f| f.is_file()).ok_or(TasksError::NotFile(given))?;
        let progress = count(&file).map_err(|e| TasksError::Read(format!("{e:#}")))?;
        let head = files::base(&dir).map_err(|e| TasksError::Read(e.to_string()))?;
        let mut live = self.lock();
        let s = live
            .get_mut(&id)
            .filter(|s| {
                !s.deleting
                    && s.meta.goal
                    && s.meta.status == Status::Running
                    && !s.delayed
                    && s.turn.as_ref().map(|(n, _)| *n) == turn_n
                    && s.registered == reg_before
                    && (s.meta.run.brief.is_none() || s.carried_brief == Some(s.brief_gen))
            })
            .ok_or_else(|| TasksError::NoSession(cwd.to_owned()))?;
        let meta = Meta { tasks: Some(file.clone()), progress: Some(progress), run: Run { head, ..s.meta.run.clone() }, ..s.meta.clone() };
        s.save_meta(&self.root, &meta, false).map_err(|e| TasksError::Read(format!("{e:#}")))?;
        s.meta = meta;
        s.registered += 1;
        s.publish_meta();
        info!(session = %id, tasks = %file.display(), ?progress, "Goal checklist registered");
        Ok((file, progress))
    }

    /// Continues the turns `load` marked as cut off by the last Core's end; call it once `ely tasks` can reach this Core.
    pub fn resume(self: &Arc<Self>) {
        let mut live = self.lock();
        let mut due: Vec<&Meta> = live.values().map(|s| &s.meta).filter(|m| m.run.resume && !live[&m.id].deleting).collect();
        // Goal first: only one session of a folder runs, and only Goal goes on without the user.
        due.sort_by_key(|m| !m.goal);
        let ids: Vec<String> = due.into_iter().map(|m| m.id.clone()).collect();
        for id in ids {
            let Some(s) = live.get(&id) else { continue };
            let (messages, origin) = s.again();
            let delay = s.meta.wait_left().unwrap_or_else(|e| {
                error!(session = %id, error = %format!("{e:#}"), "cannot read the clock for a wait; it ends now");
                Duration::ZERO
            });
            match self.start(&mut live, &id, messages, delay, origin, &[]) {
                Ok(()) => info!(session = %id, wait_s = delay.as_secs(), "session resumed after a Core restart"),
                Err(e) => {
                    error!(session = %id, error = %e, "cannot resume the session");
                    let Some(s) = live.get_mut(&id) else { continue };
                    if s.meta.run.turns == u64::MAX {
                        s.note(e.to_string(), None);
                        s.meta.run.resume = false;
                        s.meta.attention = Some(Attention::Failed);
                        if let Err(e) = s.set_status(&self.root, Status::Stuck) {
                            error!(session = %id, error = %format!("{e:#}"), "cannot save that the session has no turn number left");
                        }
                    } else if !s.meta.goal {
                        s.meta.run.resume = false;
                        s.meta.attention = Some(Attention::Input);
                        if let Err(e) = s.save_meta(&self.root, &s.meta, false) {
                            error!(session = %id, error = %format!("{e:#}"), "cannot save that the session waits for the user");
                        }
                        s.publish_meta();
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// T214: a turn delayed by the longest wait there is starts and waits until the largest time.
    #[tokio::test]
    async fn a_turn_after_the_longest_delay_waits() {
        let root = crate::repo_tmp("goal-delay");
        let id = format!("{:032x}", 1);
        let home = root.join("sessions").join(&id);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("main.jsonl"), "{\"seq\":1,\"at\":1,\"type\":\"status\",\"status\":\"waiting\"}\n").unwrap();
        std::fs::write(home.join("session.json"), serde_json::json!({"id": id, "dir": root, "agent": "none", "title": "t", "status": "waiting", "created": 1, "active": 1}).to_string()).unwrap();
        let sessions = Sessions::open(&root.join("sessions"), Default::default()).unwrap();
        let started = sessions.start(&mut sessions.lock(), &id, vec![Message::from("m")], Duration::from_millis(u64::MAX), Origin::Goal, &[]);
        let at = sessions.list()[0].retry_at;
        sessions.stop(&id).await.unwrap();
        drop(sessions);
        std::fs::remove_dir_all(&root).unwrap();
        assert!(started.is_ok(), "{started:?}");
        assert_eq!(at, Some(u64::MAX));
    }

    #[test]
    fn brief_serde_roundtrips() {
        assert_eq!(serde_json::from_str::<Run>(r#"{}"#).unwrap().brief, Brief::None);
        assert_eq!(serde_json::from_str::<Run>(r#"{"brief":"none"}"#).unwrap().brief, Brief::None);
        assert_eq!(serde_json::from_str::<Run>(r#"{"brief":"start"}"#).unwrap().brief, Brief::Start);
        assert_eq!(serde_json::from_str::<Run>(r#"{"brief":"replace"}"#).unwrap().brief, Brief::Replace);
        assert!(serde_json::from_str::<Run>(r#"{"brief":"bogus"}"#).is_err());
        assert!(serde_json::from_str::<Run>(r#"{"brief":1}"#).is_err());
        assert_eq!(serde_json::to_string(&Run { brief: Brief::None, ..Run::default() }).unwrap(), "{}");
        assert_eq!(serde_json::to_string(&Run { brief: Brief::Start, ..Run::default() }).unwrap(), r#"{"brief":"start"}"#);
        assert_eq!(serde_json::to_string(&Run { brief: Brief::Replace, ..Run::default() }).unwrap(), r#"{"brief":"replace"}"#);
    }
}

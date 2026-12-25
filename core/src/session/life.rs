use std::collections::HashMap;
use std::fs;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::Duration;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tracing::{debug, error, info, warn};
use ts_rs::TS;

use super::disk::{META, save};
use super::{Agent, Live, Meta, Note, SessionError, Sessions, TITLE_MAX, Working, close};
use crate::acp::{AcpError, OPEN};
use crate::protocol::{Followup, Pr, Update};
use crate::store::Status;

/// How long an agent nobody uses is kept, and how often that is looked at.
pub(super) const REST_AFTER: Duration = Duration::from_secs(30 * 60);
const REST_LOOK: Duration = Duration::from_secs(60);
/// Runs of one automation kept; older ended, unpinned runs are deleted.
const RUNS: usize = 20;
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

/// The attention a turn leaves: stopped with queued messages or ended early asks for input, `queued` says whether messages wait; a clean end with an empty queue is done (plan ready when its prompt went out in plan mode).
pub(super) fn after_turn(status: Status, stopped: bool, completed: bool, planned: bool, queued: bool) -> Option<Attention> {
    match status {
        Status::Stuck => Some(Attention::Failed),
        Status::Done => Some(Attention::Done),
        _ if stopped => queued.then_some(Attention::Input),
        _ if !completed || queued => Some(Attention::Input),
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

impl Live {
    /// The main agent when nothing uses it and nothing has for long.
    fn idle_agent(&self) -> Option<Arc<Agent>> {
        let agent = self.agent.as_ref()?;
        if self.turn.is_some() || self.asking || !self.asks.is_empty() || !self.offers.is_empty() || self.deleting {
            return None;
        }
        agent.rested().then(|| agent.clone())
    }
}

impl Sessions {
    /// The session's metadata.
    pub fn meta(&self, id: &str) -> Result<Meta, SessionError> {
        self.lock().get(id).filter(|s| !s.deleting).map(|s| s.meta.clone()).ok_or_else(|| SessionError::NotFound(id.to_owned()))
    }

    /// Ends agents nobody has used for REST_AFTER, looking every minute until the sessions are gone; the next message resumes the session in a new one.
    pub async fn rest(sessions: Weak<Self>) {
        loop {
            tokio::time::sleep(REST_LOOK).await;
            let Some(this) = sessions.upgrade() else { return };
            let ids: Vec<String> = this.lock().keys().cloned().collect();
            for id in ids {
                this.rest_one(&id).await;
            }
        }
    }

    async fn rest_one(self: &Arc<Self>, id: &str) {
        let (link, seats) = {
            let mut live = self.lock();
            let Some(s) = live.get_mut(id).filter(|s| !s.deleting) else { return };
            (s.idle_agent().map(|_| s.link.clone()), s.rested_seats())
        };
        for (role, agent) in seats {
            tokio::spawn(self.clone().end_seat(id.to_owned(), role, agent));
        }
        // Held by an agent starting or closing: the next look comes in a minute.
        let Some(_held) = link.as_ref().and_then(|l| l.try_lock().ok()) else { return };
        let agent = self.lock().get(id).and_then(Live::idle_agent);
        if let Some(agent) = agent {
            self.end_agent(id, &agent).await;
            info!(session = %id, "idle agent ended; the next message resumes the session");
        }
    }

    /// Once a run of a still saved automation has neither a turn nor a follow-up: ends its agent process, then deletes the automation's idle, unpinned runs beyond the newest RUNS, rank and saved automation checked as each deletion begins; a deleted automation's runs are left as plain sessions.
    pub(super) async fn retire(self: Arc<Self>, id: String, automation: String) {
        match crate::automations::saved(&self.data, &automation) {
            Ok(true) => {}
            Ok(false) => return info!(session = %id, %automation, "run of a deleted automation keeps its agent and runs"),
            Err(e) => return error!(session = %id, %automation, error = %e, "cannot read the automations; the run keeps its agent and no run is deleted"),
        }
        let Some(link) = self.lock().get(&id).map(|s| s.link.clone()) else { return };
        let held = link.lock().await;
        let agent = self.lock().get_mut(&id).filter(|s| s.turn.is_none() && !s.deleting && !s.asking && s.asks.is_empty()).and_then(|s| s.agent.clone());
        if let Some(agent) = agent {
            self.end_agent(&id, &agent).await;
            info!(session = %id, %automation, "automation run's agent ended after its turn");
        }
        drop(held);
        let old: Vec<String> = {
            let live = self.lock();
            let mut runs: Vec<&Meta> = live.values().map(|s| &s.meta).filter(|m| m.automation.as_deref() == Some(automation.as_str())).collect();
            runs.sort_by(|a, b| (a.created, &a.id).cmp(&(b.created, &b.id)));
            runs.into_iter().map(|m| m.id.clone()).collect()
        };
        let ended = |live: &HashMap<String, Live>, s: &Live| {
            let mine = |o: &&Live| o.meta.automation.as_deref() == Some(automation.as_str()) && !o.deleting;
            let newer = live.values().filter(mine).filter(|o| (o.meta.created, &o.meta.id) > (s.meta.created, &s.meta.id)).count();
            let idle = s.meta.automation.as_deref() == Some(automation.as_str()) && s.meta.status != Status::Running && !s.meta.pinned && !s.meta.run.replied && s.meta.ended.unwrap_or(0) <= s.meta.seen.unwrap_or(0) && s.turn.is_none() && !s.rewinding && !s.stopping
                && !s.asking && s.asks.is_empty() && s.meta.queue.is_empty() && !s.seats.values().any(super::swarm::Seat::busy) && s.git.try_lock().is_ok();
            if newer < RUNS || !idle {
                return false;
            }
            match crate::automations::saved(&self.data, &automation) {
                Ok(saved) => saved,
                Err(e) => {
                    error!(session = %s.meta.id, %automation, error = %e, "cannot read the automations; the run is kept");
                    false
                }
            }
        };
        for old in old {
            match self.remove(&old, ended).await {
                Ok(true) => info!(session = %old, %automation, "automation run past the newest {RUNS} deleted"),
                Ok(false) => debug!(session = %old, %automation, "automation run kept: among the newest {RUNS}, busy, pinned, written in, unread, queued, asked, or its automation deleted"),
                Err(SessionError::NotFound(_)) => info!(session = %old, %automation, "automation run past the newest {RUNS} already deleted"),
                Err(e) => error!(session = %old, %automation, error = %e, "cannot delete an automation run past the newest {RUNS}"),
            }
        }
    }

    /// Names the session from its first turn in a read-only fork, within OPEN; the title stays on any failure and after a rename.
    pub(super) async fn retitle(self: Arc<Self>, id: String, _working: Working) {
        let ask = Followup { session: id.clone(), question: TITLE_PROMPT.to_owned(), earlier: Vec::new(), model: None, level: None };
        let asked = async { self.queue_within(ask, Some(OPEN))?.await };
        let answer = match asked.await {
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

impl Sessions {
    /// Stops the session, ends its agent and removes its files; no turn can start once deletion begins, and once the agent is stopped it runs to the end even if the caller goes away.
    pub async fn delete(self: &Arc<Self>, id: &str) -> Result<(), SessionError> {
        self.remove(id, |_, _| true).await.map(drop)
    }

    /// Deletes the session as `delete` does if `when` holds for it, among all sessions, as deletion begins, checked under the same lock; false when it does not.
    pub(super) async fn remove(self: &Arc<Self>, id: &str, when: impl Fn(&HashMap<String, Live>, &Live) -> bool) -> Result<bool, SessionError> {
        let working = {
            let mut live = self.lock();
            let session = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if !when(&live, session) {
                return Ok(false);
            }
            let session = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if session.rewinding || session.git_writing.load(Ordering::SeqCst) {
                return Err(SessionError::Running(id.to_owned()));
            }
            if self.closing.load(Ordering::SeqCst) {
                return Err(SessionError::Closing);
            }
            session.deleting = true;
            session.cancel_connect.send_modify(|v| *v += 1);
            self.work()
        };
        let mut guard = Deleting { sessions: self, id, armed: true };
        self.halt(id, None).await?;
        let link = self.lock().get(id).map(|s| s.link.clone()).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let held = link.lock_owned().await;
        guard.armed = false;
        let (sessions, owned) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            let (_held, _working) = (held, working);
            sessions.erase(&owned).await
        })
        .await
        .map_err(|e| SessionError::Store(anyhow::anyhow!("delete task failed: {e}")))?
        .map(|()| true)
    }

    /// Removes session.json, the commit point, then the checkpoint refs, writing session.json back when they stay, then the session; when that write-back fails too, the session leaves memory and its home stays until a restart removes it.
    async fn erase(self: &Arc<Self>, id: &str) -> Result<(), SessionError> {
        let mut guard = Deleting { sessions: self, id, armed: true };
        let dir = self.root.join(id);
        {
            let mut live = self.lock();
            fs::remove_file(dir.join(META)).with_context(|| format!("remove {}", dir.join(META).display())).map_err(SessionError::Store)?;
            live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?.erased = true;
        }
        let mut left = None;
        if let Err(e) = self.remove_checkpoints(id).await {
            let mut live = self.lock();
            let s = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            match save(&self.root, &s.meta) {
                Ok(()) => {
                    s.erased = false;
                    s.publish_meta();
                    return Err(e);
                }
                Err(r) => {
                    error!(session = %id, error = %format!("{r:#}"), "cannot write session.json back after its checkpoint refs stayed; the session leaves memory, its home stays until a restart removes it");
                    left = Some(e);
                }
            }
        }
        let (mut session, workers) = {
            let mut live = self.lock();
            let mut session = live.remove(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if let Some(agent) = &session.agent {
                agent.conn.stop();
            }
            let workers = session.stop_seats();
            session.closed.send_replace(true);
            self.drop_tickets(id, false);
            (session, workers)
        };
        guard.armed = false;
        for (.., reply) in session.asks.drain(..) {
            if reply.send(Err(SessionError::NotFound(id.to_owned()))).is_err() {
                debug!(session = %id, "queued follow-up left before delete");
            }
        }
        self.notes.send(Note::Session { id: id.to_owned(), meta: None }).ok();
        for agent in session.agent.iter().chain(&workers) {
            close(agent).await;
        }
        drop(session.thread);
        drop(session.seats);
        if let Some(e) = left {
            return Err(e);
        }
        fs::remove_dir_all(&dir).with_context(|| format!("remove {}", dir.display())).map_err(SessionError::Store)?;
        info!(session = %id, "session deleted");
        Ok(())
    }
}

/// Clears `deleting` when a delete ends before it takes the session out of memory.
struct Deleting<'a> {
    sessions: &'a Arc<Sessions>,
    id: &'a str,
    armed: bool,
}

impl Drop for Deleting<'_> {
    fn drop(&mut self) {
        if self.armed
            && let Some(s) = self.sessions.lock().get_mut(self.id)
        {
            s.deleting = false;
            info!(session = %self.id, "delete abandoned");
            self.sessions.resume_runners(self.id, s);
            self.sessions.resume_asks(self.id, s);
        }
    }
}

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::Duration;

use agent_client_protocol::v1::schema::StopReason;
use anyhow::{Context, anyhow, bail};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::{debug, error, info, warn};

use super::attach::{self, Message};
use super::config::SyncOutcome;
use super::disk::{now, prompt_file, save};
use super::goal::{self, Origin, SwarmNotice};
use super::life::{self, Attention};
use super::swarm::Worker;
use super::{Agent, CANCEL_WAIT, Live, Meta, Permission, Rewound, SessionError, Sessions, USAGE_EVERY, Window, busy};
use crate::acp::{self, AcpError};
use crate::protocol;
use crate::store::{Attached, Kind, Resolution, Status};

/// Rounds of setting the model, thought level and mode before a prompt; an agent that undoes them past this fails the turn.
const SYNC_TRIES: u32 = 8;
/// How long a form waits for the user before it is declined.
const ANSWER_WITHIN: Duration = Duration::from_secs(600);

/// Snapshot of the Swarm notice and prompt details carried by a single started turn; the Goal brief is read when the prompt goes out.
struct TurnPrompt {
    swarm_notice: SwarmNotice,
    swarm_gen: u64,
    prompt_file: Option<String>,
    workers: Vec<Worker>,
    /// This turn's number, naming its checkpoint.
    number: u64,
    /// Goal sent it on its own (a Continue or a retry), so its limit can hold it back.
    automatic: bool,
    /// It sends a failed or interrupted turn's messages again, behind the retry note.
    retry: bool,
    rewound: Option<Rewound>,
}

/// Outcome of a single `turn()` execution: whether the hot agent must close, whether ACP ended cleanly with `EndTurn`, and a prompt Core could not build.
#[derive(Default)]
struct TurnEnd {
    close_agent: bool,
    completed: bool,
    refused: Option<anyhow::Error>,
    /// Goal's limit held the prompt back; the turn ends stuck without an error of its own.
    held: bool,
    /// The agent ended Cancelled after asking to leave plan mode and being refused.
    plan_ready: bool,
}

/// A start or a queued message that failed after session.json took it and could not be put back; their attachments stay for the restart.
#[derive(Debug)]
struct Unrestored;

impl std::fmt::Display for Unrestored {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("session.json still lists the message; its attachments are kept")
    }
}

/// The error of a save or an append that failed with `e`, once `restored` has put session.json back: a save can fail after the new file is in place.
pub(super) fn restore(id: &str, restored: anyhow::Result<()>, e: anyhow::Error) -> anyhow::Error {
    let Err(r) = restored else { return e };
    error!(session = %id, error = %format!("{r:#}"), "cannot restore session.json after a failure");
    e.context(Unrestored)
}

impl Live {
    /// Ends the wait of a delayed turn; a restart before its first event counts from now.
    pub(super) fn wake(&mut self, root: &Path) {
        self.delayed = false;
        if self.meta.retry_at.is_none() {
            return;
        }
        (self.meta.retry_at, self.meta.limit_wait) = (None, false);
        let saved = now().and_then(|at| {
            self.meta.active = at;
            save(root, &self.meta)
        });
        if let Err(e) = saved {
            error!(session = %self.meta.id, error = %format!("{e:#}"), "cannot save retry wakeup");
        }
        self.publish_meta();
    }
}

impl Sessions {
    /// Runs one turn with `text` and its attachments; while a turn runs the message joins the session's queue and goes out when that turn ends.
    pub fn send(self: &Arc<Self>, id: &str, text: String, list: Vec<protocol::Attach>, remote: bool) -> Result<(), SessionError> {
        let message = match list.is_empty() {
            true => Message { remote, ..Message::from(text) },
            false => {
                let (dir, agent) = self.lock().get(id).filter(|s| !s.deleting).map(|s| (s.meta.dir.clone(), s.meta.agent.clone())).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
                let ready = attach::check(&dir, list, |name| self.skill(&dir, &agent, name))?;
                Message { text, files: attach::store(&self.root.join(id), ready)?, remote }
            }
        };
        let result = (|| {
            let mut live = self.lock();
            let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if s.meta.status == Status::Running {
                return s.enqueue(&self.root, message.clone());
            }
            self.start(&mut live, id, vec![message.clone()], Duration::ZERO, Origin::User, &[])
        })();
        match &result {
            Err(SessionError::Store(e)) if e.downcast_ref::<Unrestored>().is_some() => warn!(session = %id, "attachments of a failed send kept: session.json may still list them"),
            Err(_) => attach::discard(&self.root.join(id), &[message]),
            Ok(()) => {}
        }
        result
    }

    /// Runs one turn with the messages after `delay`, taking the ids `take` off the queue in the same save; user messages restart Goal's counts, a retry's messages are already in the thread. A running session or a busy directory refuses it.
    pub(super) fn start(self: &Arc<Self>, live: &mut HashMap<String, Live>, id: &str, messages: Vec<Message>, delay: Duration, origin: Origin, take: &[String]) -> Result<(), SessionError> {
        let session = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        if self.closing.load(Ordering::SeqCst) {
            return Err(SessionError::Closing);
        }
        if session.turn.is_some() || session.rewinding || session.git_writing.load(Ordering::SeqCst) {
            return Err(SessionError::Running(id.to_owned()));
        }
        busy(live, &session.meta.dir, id, false)?;
        let session = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let before = session.meta.clone();
        let active = now().map_err(SessionError::Store)?;
        let retry_at = (!delay.is_zero()).then(|| active.saturating_add(delay.as_millis() as u64));
        let limit_wait = retry_at.is_some() && origin != Origin::User && before.run.limited.is_some();
        let mut meta = Meta { status: Status::Running, retry_at, limit_wait, active, ..before.clone() };
        meta.run.pending = messages.clone();
        meta.run.own = match origin {
            Origin::User => false,
            Origin::Goal => true,
            Origin::Retry => before.run.own,
        };
        meta.begin(&before, origin);
        meta.queue.retain(|q| !take.contains(&q.id));
        meta.attention = None;
        meta.run.stopped = false;
        meta.run.turns = meta.run.turns.checked_add(1).ok_or_else(|| SessionError::Invalid(format!("session {id} has no turn number left; its thread can still be read")))?;
        let number = meta.run.turns;
        meta.run.pending_seq = match origin {
            Origin::Retry => None,
            _ => Some(session.thread.next_seq()),
        };
        if origin == Origin::User {
            (meta.run.idle, meta.run.failures, meta.run.limited) = (0, 0, None);
            // The first turn is the automation's own.
            meta.run.replied |= meta.automation.is_some() && before.run.turns > 0;
        }
        if origin != Origin::Goal {
            meta.run.remote = messages.iter().any(|m| m.remote);
        }
        if let Err(e) = save(&self.root, &meta) {
            return Err(SessionError::Store(restore(id, save(&self.root, &before), e)));
        }
        let raw_text = messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>().join("\n\n");
        let files: Vec<Attached> = messages.iter().flat_map(|m| m.files.iter().cloned()).collect();
        let turn_prompt = TurnPrompt {
            swarm_notice: before.run.swarm_notice,
            swarm_gen: session.swarm_gen,
            prompt_file: prompt_file(&before).map(str::to_owned),
            workers: before.workers.clone(),
            number,
            automatic: origin != Origin::User,
            retry: origin == Origin::Retry,
            rewound: before.run.rewound,
        };
        let mut kinds: Vec<Kind> = match origin {
            Origin::Retry => Vec::new(),
            _ => messages.into_iter().map(|m| Kind::User { text: m.text, files: m.files, turn: Some(number), joined: false, item: None }).collect(),
        };
        kinds.push(Kind::Status { status: Status::Running, turn: Some(number) });
        let events = match session.thread.append_all(kinds) {
            Ok(events) => events,
            Err(e) => return Err(SessionError::Store(restore(id, save(&self.root, &before), e))),
        };
        session.meta = meta;
        session.sent.extend(take.iter().filter(|t| session.sending.contains(*t)).cloned());
        session.carried_brief = None;
        session.carried_swarm = None;
        session.publish(events);
        session.publish_meta();
        session.started += 1;
        let n = session.started;
        let (sessions, owned) = (self.clone(), id.to_owned());
        let inner = tokio::spawn(async move {
            if let Some(at) = retry_at {
                wait_until(&owned, at, delay).await;
                let mut live = sessions.lock();
                if let Some(s) = live.get_mut(&owned)
                    && !s.stopping
                    && !s.deleting
                    && s.turn.as_ref().map(|(m, _)| *m) == Some(n)
                {
                    s.wake(&sessions.root);
                }
            }
            sessions.turn(owned, n, raw_text, files, turn_prompt).await
        });
        session.turn = Some((n, inner.abort_handle()));
        session.delayed = !delay.is_zero();
        tokio::spawn(self.clone().supervise(id.to_owned(), n, inner));
        info!(session = %id, turn = n, number, ?origin, delay_s = delay.as_secs(), "turn started");
        Ok(())
    }

    /// Cancels the running turn and waits for it to end; the session becomes waiting.
    pub async fn stop(&self, id: &str) -> Result<(), SessionError> {
        self.halt(id, None).await
    }

    /// Cancels the turn running now, or only turn `only` while it still runs, and waits for it to end; past CANCEL_WAIT, counted from the end of its checkpoint, which no abort cuts short, it is aborted. Holds no state across awaits.
    pub(super) async fn halt(&self, id: &str, only: Option<u64>) -> Result<(), SessionError> {
        let (n, mut ended, mut prepared) = {
            let mut live = self.lock();
            let session = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            if let Some(n) = only
                && session.turn.as_ref().map(|(m, _)| *m) != Some(n)
            {
                info!(session = %id, turn = n, "turn already ended; nothing to stop");
                return Ok(());
            }
            if session.turn.is_some() {
                let first = !session.stopping;
                session.stopping = true;
                if first && let Err(e) = session.close_asks(Resolution::Cancelled) {
                    error!(session = %id, error = %format!("{e:#}"), "cannot record permission requests cancelled by stop");
                }
                if first && let Err(e) = session.save_meta(&self.root, &session.meta, true) {
                    error!(session = %id, error = %format!("{e:#}"), "cannot save stopping state before turn ends");
                }
                if first {
                    session.publish_meta();
                }
            }
            let Some((n, abort)) = &session.turn else { return Ok(()) };
            if session.agent.is_none() || session.prompting != *n {
                session.cancel_connect.send_modify(|v| *v += 1);
            }
            match &session.agent {
                _ if session.delayed => {
                    abort.abort();
                    info!(session = %id, turn = n, "turn aborted during its delay");
                }
                Some(agent) if session.prompting == *n => match agent.conn.cancel(&agent.session) {
                    Ok(()) => info!(session = %id, turn = n, "cancel sent"),
                    Err(e) => error!(session = %id, turn = n, error = %e, "cancel failed"),
                },
                Some(_) => {
                    info!(session = %id, turn = n, "stop marked before prompt was sent");
                }
                None => {
                    abort.abort();
                    info!(session = %id, turn = n, "turn aborted before its agent was ready");
                }
            }
            (*n, session.ended.subscribe(), session.prepared.subscribe())
        };
        tokio::select! {
            _ = ended.wait_for(|e| *e >= n) => {}
            _ = prepared.wait_for(|p| *p >= n) => {}
        }
        if tokio::time::timeout(CANCEL_WAIT, ended.wait_for(|e| *e >= n)).await.is_err() {
            warn!(session = %id, turn = n, "turn did not end after cancel; aborting it");
            if let Some((m, abort)) = self.lock().get(id).and_then(|s| s.turn.as_ref())
                && *m == n
            {
                abort.abort();
            }
            if ended.wait_for(|e| *e >= n).await.is_err() {
                debug!(session = %id, turn = n, "session removed while its turn ended");
            }
        }
        Ok(())
    }
    /// The single place a turn ends: records any error, closes a failed, aborted, or config-interrupted agent, then marks the end.
    async fn supervise(self: Arc<Self>, id: String, n: u64, inner: JoinHandle<anyhow::Result<TurnEnd>>) {
        let joined = inner.await;
        let limit = match &joined {
            Ok(Err(e)) => match e.downcast_ref::<AcpError>() {
                Some(AcpError::Limited { message, at }) => Some((message.clone(), *at)),
                _ => None,
            },
            _ => None,
        };
        let (status, failure, close_agent, aborted, ended) = match joined {
            Ok(Ok(TurnEnd { refused: Some(e), .. })) => (Status::Stuck, Some((format!("{e:#}"), protocol::ErrorKind::of(&e))), false, false, [false; 2]),
            Ok(Ok(TurnEnd { held: true, .. })) => (Status::Stuck, None, false, false, [false; 2]),
            Ok(Ok(end)) => (Status::Waiting, None, end.close_agent, false, [end.completed, end.plan_ready]),
            Ok(Err(e)) => (Status::Stuck, Some((format!("{e:#}"), protocol::ErrorKind::of(&e))), true, false, [false; 2]),
            Err(e) if e.is_cancelled() => (Status::Waiting, None, true, true, [false; 2]),
            Err(e) => (Status::Stuck, Some((format!("turn task failed: {e}"), None)), true, false, [false; 2]),
        };
        let missing = self.lock().get(&id).filter(|s| s.checkpointed < s.meta.run.turns).map(|s| s.meta.run.turns);
        if let Some(turn) = missing {
            info!(session = %id, turn, "turn ended before its checkpoint; taking it now");
            self.checkpoint(&id, turn).await;
        }
        let link = self.lock().get(&id).map(|s| s.link.clone()).filter(|_| close_agent);
        let _held = match &link {
            Some(link) => Some(link.lock().await),
            None => None,
        };
        let agent = {
            let mut live = self.lock();
            live.get_mut(&id).and_then(|s| {
                if let Some((message, kind)) = &failure {
                    error!(session = %id, turn = n, error = %message, ?kind, "turn failed");
                    if *kind == Some(protocol::ErrorKind::NeedsLogin)
                        && let Some((decl, found, _)) = s.agent.as_ref().and_then(|a| a.catalog_identity.as_ref())
                        && let Some((_, _, catalog)) = &*self.caches.lock().unwrap_or_else(|e| e.into_inner())
                    {
                        catalog.mark_login(decl, found, catalog.next_generation());
                    }
                    if let Err(w) = s.record(Kind::Error { message: message.clone(), kind: *kind }) {
                        error!(session = %id, error = %format!("{w:#}"), "cannot record turn error");
                    }
                }
                if aborted {
                    info!(session = %id, turn = n, "turn aborted");
                }
                let agent = s.agent.clone().filter(|_| close_agent);
                if let Some(agent) = &agent {
                    agent.conn.stop();
                }
                agent
            })
        };
        if let Some(agent) = agent {
            self.end_agent(&id, &agent).await;
        }
        self.finish(&id, n, status, ended, limit).await;
    }

    /// Ends the turn and starts what follows it: queued messages, or Goal's next turn after reading its checklist off the lock; `limit` is the agent's usage-limit error and its arrival, if it failed with one.
    async fn finish(self: &Arc<Self>, id: &str, n: u64, status: Status, [completed, plan_ready]: [bool; 2], limit: Option<(String, jiff::Timestamp)>) {
        let meta = self.lock().get(id).filter(|s| s.meta.goal && !s.stopping && status == Status::Waiting).map(|s| (s.meta.clone(), s.registered));
        let seen = match meta {
            Some((meta, registered)) => match tokio::task::spawn_blocking(move || goal::see(&meta, registered)).await {
                Ok(seen) => Some(seen),
                Err(e) => {
                    error!(session = %id, error = %e, "Goal count task failed");
                    None
                }
            },
            None => None,
        };
        let mut live = self.lock();
        let Some(session) = live.get_mut(id) else {
            debug!(session = %id, turn = n, "turn ended after the session was removed");
            return;
        };
        if session.turn.as_ref().map(|(m, _)| *m) != Some(n) {
            error!(session = %id, turn = n, "turn end does not match the running turn");
            return;
        }
        session.turn = None;
        if let Some(agent) = &session.agent {
            agent.touch();
        }
        session.delayed = false;
        if let Err(e) = session.close_asks(Resolution::Cancelled) {
            error!(session = %id, turn = n, error = %format!("{e:#}"), "cannot record unanswered permission requests");
        }
        let stopped = session.stopping;
        let title = completed && session.meta.run.turns == 1 && !session.meta.run.renamed;
        let plan = plan_ready && session.planned;
        let next = session.next(status, seen, [completed, plan], limit.as_ref().map(|(m, at)| (m.as_str(), *at)));
        session.ended.send_replace(n);
        self.resume_asks(id, session);
        self.drop_tickets(id, true);
        let Some((messages, delay, origin)) = next.start else {
            let left = |queued| life::after_turn(next.status, stopped, completed || plan, session.planned, queued);
            let attention = left(!session.meta.queue.is_empty());
            session.rest = left(false);
            session.meta.run.stopped = stopped;
            session.end(&self.root, next.status, attention);
            return self.settle(id, session.meta.automation.clone(), title);
        };
        let take = std::mem::take(&mut session.due);
        match self.start(&mut live, id, messages, delay, origin, &take) {
            Ok(()) => self.settle(id, None, title),
            Err(e) => {
                error!(session = %id, error = %e, "cannot start the next turn");
                if let Some(s) = live.get_mut(id) {
                    if let Err(w) = s.record(Kind::Error { message: e.to_string(), kind: None }) {
                        error!(session = %id, error = %format!("{w:#}"), "cannot record the failed next turn");
                    }
                    s.end(&self.root, Status::Stuck, Some(Attention::Failed));
                    let automation = s.meta.automation.clone();
                    self.settle(id, automation, title);
                }
            }
        }
    }

    /// Names the session after its first turn, or else retires an automation run that nothing follows; a title's follow-up retires the run when it ends. Called under the live lock that ended the turn, so Core never looks idle before the title is saved.
    fn settle(self: &Arc<Self>, id: &str, automation: Option<String>, title: bool) {
        match automation {
            _ if title => drop(tokio::spawn(self.clone().retitle(id.to_owned(), self.work()))),
            Some(automation) => drop(tokio::spawn(self.clone().retire(id.to_owned(), automation))),
            None => {}
        }
    }

    /// The session's running agent, started first if there is none; cancels startup if stop or delete fires meanwhile.
    pub(super) async fn agent(self: &Arc<Self>, id: &str) -> anyhow::Result<Arc<Agent>> {
        let (link, mut cancel, epoch) = {
            let live = self.lock();
            let s = live.get(id).filter(|s| !s.deleting && !s.stopping).ok_or_else(|| AcpError::UnknownSession(id.to_owned()))?;
            (s.link.clone(), s.cancel_connect.subscribe(), *s.cancel_connect.borrow())
        };
        let _held = tokio::select! {
            biased;
            _ = cancel.wait_for(|v| *v != epoch) => bail!("session {id} stopped or deleted while waiting for agent"),
            held = link.lock() => held,
        };
        let kept = {
            let live = self.lock();
            let s = live
                .get(id)
                .filter(|s| !s.deleting && !s.stopping && *s.cancel_connect.borrow() == epoch)
                .ok_or_else(|| AcpError::UnknownSession(id.to_owned()))?;
            s.agent.clone()
        };
        match kept {
            Some(agent) if agent.conn.ended() => {
                warn!(session = %id, acp = %agent.session, "agent connection ended since its last use; resuming the session in a new agent");
                self.end_agent(id, &agent).await;
                self.connect(id, cancel, epoch).await
            }
            Some(agent) => Ok(agent),
            None => self.connect(id, cancel, epoch).await,
        }
    }

    pub(super) fn turn_cancelled(&self, id: &str, n: u64) -> bool {
        self.lock().get(id).is_none_or(|s| s.stopping || s.deleting || s.turn.as_ref().map(|(m, _)| *m) != Some(n))
    }

    /// Runs one turn; reports whether the hot agent must close and whether the turn ended cleanly with `EndTurn`.
    async fn turn(self: Arc<Self>, id: String, n: u64, text: String, files: Vec<Attached>, prompt_meta: TurnPrompt) -> anyhow::Result<TurnEnd> {
        let id = id.as_str();
        if self.turn_cancelled(id, n) {
            info!(session = %id, turn = n, "turn stopped before agent was acquired");
            return Ok(TurnEnd::default());
        }
        self.checkpoint(id, prompt_meta.number).await;
        if let Some(s) = self.lock().get(id) {
            s.prepared.send_replace(n);
        }
        let agent = match self.agent(id).await {
            Ok(agent) => agent,
            Err(e) if self.turn_cancelled(id, n) => {
                info!(session = %id, turn = n, error = %format!("{e:#}"), "turn stopped while acquiring agent");
                return Ok(TurnEnd::default());
            }
            Err(e) => return Err(e),
        };
        let mut events = agent.events.lock().await;
        // Consume any idle-time notifications (such as ConfigOptionUpdate drift) before checking applied config; `start()` already recorded this turn's User/Running events.
        while let Ok(event) = events.try_recv() {
            self.event(id, &agent, event)?;
        }
        let preface = self.swarm_preface(id, prompt_meta.swarm_notice, prompt_meta.prompt_file.as_deref(), &prompt_meta.workers)?;
        let mut synced = 0;
        let rx = loop {
            synced += 1;
            if synced > SYNC_TRIES {
                bail!("the agent kept changing its model, thought level or mode while Ely set them; the prompt was not sent");
            }
            match self.sync_config(id, n, &agent).await? {
                SyncOutcome::Ready => {}
                SyncOutcome::Cancelled => {
                    info!(session = %id, turn = n, "turn stopped before prompt was sent");
                    return Ok(TurnEnd::default());
                }
                SyncOutcome::CloseAgent => return Ok(TurnEnd { close_agent: true, ..TurnEnd::default() }),
            }
            self.sync_mode(id, &agent, synced == 1).await?;
            let parts = match files.is_empty() {
                true => Vec::new(),
                false => {
                    let (dir, named) = self.lock().get(id).map(|s| (s.meta.dir.clone(), s.meta.agent.clone())).ok_or_else(|| anyhow!("session {id} removed during its turn"))?;
                    match attach::parts(&self.root.join(id), &dir, &files, agent.conn.images(), |name| self.skill(&dir, &named, name)) {
                        Ok(parts) => parts,
                        Err(e) => return Ok(TurnEnd { refused: Some(e), ..TurnEnd::default() }),
                    }
                }
            };
            let mut live = self.lock();
            let Some(s) = live.get_mut(id).filter(|s| !s.stopping && !s.deleting && s.turn.as_ref().map(|(m, _)| *m) == Some(n)) else {
                info!(session = %id, turn = n, "turn stopped before prompt was sent");
                return Ok(TurnEnd::default());
            };
            if agent.needs_config(&s.meta.model, &s.meta.level) || agent.switched().as_ref() != agent.special(s.meta.permission) {
                continue;
            }
            if prompt_meta.automatic && s.over(1).is_some() {
                info!(session = %id, turn = n, turns = s.meta.run.goal_turns, tokens = s.meta.run.goal_tokens, "automatic Goal turn held back at its limit");
                s.limited = s.over(1);
                return Ok(TurnEnd { held: true, ..TurnEnd::default() });
            }
            if matches!(prompt_meta.swarm_notice, SwarmNotice::Workflow | SwarmNotice::Changed) && !s.meta.run.had_swarm {
                let mut meta = s.meta.clone();
                meta.run.had_swarm = true;
                s.save_meta(&self.root, &meta, false)?;
                s.meta = meta;
            }
            agent.conn.set_policy(&agent.session, s.meta.permission.policy(), &s.meta.run.allowed);
            let (brief, brief_gen) = (s.meta.run.brief, s.brief_gen);
            let notes: Vec<String> = brief.text().map(str::to_owned).into_iter().chain(prompt_meta.rewound.map(Rewound::text)).collect();
            let text = match prompt_meta.retry {
                true => format!("{}\n\n{text}", goal::RETRY.trim_end()),
                false => text.clone(),
            };
            let body = compose_prompt(preface.as_deref(), &text, &notes);
            let rx = agent.conn.start_prompt(&agent.session, &body, parts)?;
            if s.meta.goal {
                s.meta.run.goal_turns = s.meta.run.goal_turns.saturating_add(1);
                if let Err(e) = s.save_meta(&self.root, &s.meta, false) {
                    error!(session = %id, error = %format!("{e:#}"), "cannot save the Goal turn count");
                }
            }
            s.planned = s.meta.permission == Permission::Plan;
            let told = prompt_meta.rewound.is_some() && s.meta.run.rewound == prompt_meta.rewound;
            if told || s.meta.undoable.is_some() {
                let mut meta = s.meta.clone();
                meta.undoable = None;
                meta.partly = false;
                if told {
                    meta.run.rewound = None;
                }
                let saved = s.save_meta(&self.root, &meta, false);
                s.meta = meta;
                s.publish_meta();
                saved?;
            }
            s.prompting = n;
            s.carried_brief = (!brief.is_none()).then_some(brief_gen);
            s.carried_swarm = (!prompt_meta.swarm_notice.is_none()).then_some(prompt_meta.swarm_gen);
            break rx;
        };
        let prompt = async move { rx.await.map_err(|_| AcpError::Agent("connection closed before response".into()))? };
        tokio::pin!(prompt);
        loop {
            tokio::select! {
                biased;
                Some(event) = events.recv() => self.event(id, &agent, event)?,
                turn = &mut prompt => {
                    let turn = turn?;
                    while let Ok(event) = events.try_recv() {
                        self.event(id, &agent, event)?;
                    }
                    if let Some(usage) = &turn.usage {
                        let mut live = self.lock();
                        let session = live.get_mut(id).ok_or_else(|| anyhow!("session {id} removed during its turn"))?;
                        if session.meta.goal {
                            session.meta.run.goal_tokens = session.meta.run.goal_tokens.saturating_add(usage.total_tokens);
                            if let Err(e) = session.save_meta(&self.root, &session.meta, false) {
                                error!(session = %id, error = %format!("{e:#}"), "cannot save the Goal token count");
                            }
                        }
                        session.record(Kind::Usage(usage.into())).context("record turn usage")?;
                    }
                    let completed = turn.stop_reason == StopReason::EndTurn;
                    let plan_ready = turn.left_plan && turn.stop_reason == StopReason::Cancelled && !self.turn_cancelled(id, n);
                    if !completed && !plan_ready && !self.turn_cancelled(id, n) {
                        warn!(session = %id, stop = ?turn.stop_reason, "agent turn ended without EndTurn");
                    } else {
                        info!(session = %id, stop = ?turn.stop_reason, completed, plan_ready, "agent turn finished");
                    }
                    return Ok(TurnEnd { completed, plan_ready, ..TurnEnd::default() });
                }
            }
        }
    }

    /// Sets the mode of plan or full access again at every such turn, since the agent may leave it between turns, and returns once after; a later pass of the same turn skips a mode option its last answers already show; only the turn calls it.
    async fn sync_mode(&self, id: &str, agent: &Agent, first: bool) -> anyhow::Result<()> {
        let Some((permission, mut away)) = self.lock().get(id).map(|s| (s.meta.permission, s.meta.run.away.clone())) else { return Ok(()) };
        let want = agent.special(permission);
        if first && permission == Permission::Full && want.is_none() {
            info!(session = %id, "the agent offers no full access mode; its requests are approved");
        }
        let owed = agent.owed.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let (mut owed, back): (Vec<_>, Vec<_>) = owed.into_iter().partition(|o| want.is_some_and(|w| w.replaces(o)));
        for back in &back {
            agent.switch(back, first).await?;
            // Where the option and the session mode mirror each other, a return in one place replaces the main mode applied in the other.
            if let Some(main) = agent.home.main.as_ref().filter(|m| !m.replaces(back)) {
                agent.switch(main, first).await?;
            }
        }
        if let Some(want) = want {
            if owed.is_empty() {
                // Every place is recorded at the first switch: later a mirroring place may still show the switched mode.
                let first_switch = away.is_empty();
                let backs = agent.home.backs(&agent.options()).into_iter().filter(|b| first_switch || b.replaces(want));
                let missing: Vec<_> = backs.filter(|b| !away.iter().any(|a| a.back.replaces(b))).map(|back| acp::Away { back, switched: false }).collect();
                away.extend(missing);
                let to = away.iter_mut().find(|a| a.back.replaces(want));
                let to = to.ok_or_else(|| anyhow!("the agent does not say which mode it is in, so it could not be returned from {}", want.mode))?;
                owed.push(to.back.clone());
                if !std::mem::replace(&mut to.switched, true) {
                    self.save_away(id, away)?;
                }
            }
            agent.switch(want, first).await?;
        }
        *agent.owed.lock().unwrap_or_else(|e| e.into_inner()) = owed;
        *agent.switched.lock().unwrap_or_else(|e| e.into_inner()) = want.cloned();
        Ok(())
    }

    /// Saves what brings the session back; a turn that cannot save it must not switch.
    fn save_away(&self, id: &str, away: Vec<acp::Away>) -> anyhow::Result<()> {
        let mut live = self.lock();
        let s = live.get_mut(id).ok_or_else(|| anyhow!("session {id} removed during its turn"))?;
        let mut meta = s.meta.clone();
        meta.run.away = away;
        s.save_meta(&self.root, &meta, false).context("save the mode to return to")?;
        s.meta = meta;
        Ok(())
    }

    /// Applies the kept agent's command list and context usage on arrival, idle or not; ends once that agent is no longer the session's.
    pub(super) async fn metadata(sessions: Weak<Self>, agent: Weak<Agent>, id: String, mut from: UnboundedReceiver<acp::Event>) {
        // When a usage update last pushed, and when the one held back since goes out.
        let (mut pushed, mut due) = (None::<Instant>, None::<Instant>);
        loop {
            let event = tokio::select! {
                biased;
                () = async { tokio::time::sleep_until(due.unwrap_or_else(Instant::now)).await }, if due.is_some() => None,
                event = from.recv() => match event {
                    Some(event) => Some(event),
                    None => break,
                },
            };
            let Some(this) = sessions.upgrade() else {
                debug!(session = %id, "sessions dropped; metadata task ends");
                return;
            };
            let Some(event) = event else {
                (pushed, due) = (Some(Instant::now()), None);
                this.push_usage(&id, &agent);
                continue;
            };
            let applied = match event {
                acp::Event::Usage { used, size, cost } => {
                    let current = this.note_usage(&id, &agent, used, size, cost.map(|(amount, unit)| super::Cost { amount, unit }));
                    due = due.or_else(|| Some(pushed.map_or_else(Instant::now, |at| at + USAGE_EVERY)));
                    Ok(current)
                }
                acp::Event::Commands(commands) => {
                    info!(session = %id, count = commands.len(), "agent commands");
                    let commands = super::cap_commands(&id, commands);
                    this.set_commands(&id, &agent, commands)
                }
                acp::Event::Permission(ask) => {
                    if !ask.questions.is_empty() {
                        tokio::spawn(Self::expire(sessions.clone(), id.clone(), ask.id.clone()));
                    }
                    this.asked(&id, &agent, ask)
                }
                acp::Event::Withdrawn(ask) => this.withdrawn(&id, &agent, &ask),
                other => {
                    warn!(session = %id, ?other, "non-metadata event on the metadata channel");
                    continue;
                }
            };
            match applied {
                Ok(true) => {}
                Ok(false) => {
                    info!(session = %id, "agent replaced or session gone; metadata task ends");
                    return;
                }
                Err(e) => warn!(session = %id, error = %format!("{e:#}"), "agent metadata not applied"),
            }
        }
        let Some(this) = sessions.upgrade() else { return };
        this.push_usage(&id, &agent);
        let mut live = this.lock();
        let Some(s) = live.get_mut(&id).filter(|s| !s.meta.permits.is_empty() && s.agent.as_ref().is_some_and(|a| Arc::as_ptr(a) == agent.as_ptr())) else { return };
        info!(session = %id, count = s.meta.permits.len(), "agent connection ended; waiting permission requests cancelled");
        if let Err(e) = s.close_asks(Resolution::Cancelled) {
            error!(session = %id, error = %format!("{e:#}"), "cannot record permission requests of an ended connection");
        }
        let meta = s.meta.clone();
        if let Err(e) = s.save_meta(&this.root, &meta, false) {
            error!(session = %id, error = %format!("{e:#}"), "cannot save permission requests of an ended connection");
        }
        s.publish_meta();
    }

    /// The session while `agent` is still its agent.
    fn of<'a>(live: &'a mut HashMap<String, Live>, id: &str, agent: &Weak<Agent>) -> Option<&'a mut Live> {
        live.get_mut(id).filter(|s| s.agent.as_ref().is_some_and(|a| Arc::as_ptr(a) == agent.as_ptr()))
    }

    /// Takes a context usage report, to be pushed by the next metadata push or `push_usage`; false when the agent is not current.
    fn note_usage(&self, id: &str, agent: &Weak<Agent>, used: u64, size: u64, cost: Option<super::Cost>) -> bool {
        let mut live = self.lock();
        let Some(s) = Self::of(&mut live, id, agent) else { return false };
        let cost = cost.or_else(|| s.meta.context.as_ref().and_then(|c| c.cost.clone()));
        let window = Some(Window { used, size, cost });
        if s.meta.context != window {
            s.meta.context = window;
            s.usage_owed = true;
        }
        true
    }

    /// Pushes the session's metadata if its context usage changed since the last push.
    fn push_usage(&self, id: &str, agent: &Weak<Agent>) {
        if let Some(s) = Self::of(&mut self.lock(), id, agent).filter(|s| s.usage_owed) {
            s.publish_meta();
        }
    }

    /// Saves and pushes the agent's command list if it changed; false when the agent is not current.
    fn set_commands(&self, id: &str, agent: &Weak<Agent>, commands: Vec<acp::Command>) -> anyhow::Result<bool> {
        let mut live = self.lock();
        let Some(s) = Self::of(&mut live, id, agent) else { return Ok(false) };
        if s.meta.commands != commands {
            let meta = Meta { commands, ..s.meta.clone() };
            s.save_meta(&self.root, &meta, false).context("save agent commands")?;
            s.meta = meta;
            s.publish_meta();
        }
        Ok(true)
    }

    /// Declines a form nobody answered in time, so an unattended session goes on.
    async fn expire(sessions: Weak<Self>, id: String, ask: String) {
        tokio::time::sleep(ANSWER_WITHIN).await;
        let Some(this) = sessions.upgrade() else { return };
        if !this.lock().get(&id).is_some_and(|s| s.meta.permits.contains(&ask)) {
            return;
        }
        match this.permit(&id, &ask, "decline", &[]) {
            Ok(_) => info!(session = %id, %ask, "form unanswered in time; declined"),
            Err(e) => warn!(session = %id, %ask, error = %e, "unanswered form not declined"),
        }
    }

    /// Ends a listed request the agent took back; false when the agent is not current.
    fn withdrawn(&self, id: &str, agent: &Weak<Agent>, ask: &str) -> anyhow::Result<bool> {
        let mut live = self.lock();
        let Some(s) = Self::of(&mut live, id, agent) else { return Ok(false) };
        if s.meta.permits.iter().any(|p| p == ask) {
            s.end_asks(&[ask.to_owned()], Resolution::Cancelled).context("record a withdrawn request")?;
            let saved = s.save_meta(&self.root, &s.meta, false).context("save a withdrawn request");
            s.publish_meta();
            saved?;
        }
        Ok(true)
    }

    /// Records a forwarded permission request before listing it as waiting; one the agent no longer waits on is recorded as cancelled at once.
    fn asked(&self, id: &str, agent: &Weak<Agent>, ask: acp::Ask) -> anyhow::Result<bool> {
        let mut live = self.lock();
        let Some(session) = live.get_mut(id) else { return Ok(false) };
        let Some(current) = session.agent.clone().filter(|a| Arc::as_ptr(a) == agent.as_ptr()) else { return Ok(false) };
        if session.stopping {
            current.conn.drop_asks(&current.session, Some(&ask.id));
        }
        if !ask.questions.is_empty() && session.meta.automation.is_some() && !session.meta.run.replied {
            info!(session = %id, permission = %ask.id, "form in an automation run nobody has joined; declined");
            current.conn.permit(&current.session, &ask.id, "decline", &[], |_| anyhow::Ok(()))??;
            return Ok(true);
        }
        let waits = current.conn.waits(&current.session, &ask.id);
        if let Err(e) = session.record(Kind::Permission { id: ask.id.clone(), tool: Some(Box::new(ask.tool)), options: ask.options, questions: ask.questions, answers: Vec::new(), outcome: None }) {
            error!(session = %id, permission = %ask.id, error = %format!("{e:#}"), "cannot record a permission request; the agent gets Cancelled");
            current.conn.drop_asks(&current.session, Some(&ask.id));
            return Err(e.context("record permission request"));
        }
        if !waits {
            info!(session = %id, permission = %ask.id, "permission request ended before it was listed");
            session.meta.permits.push(ask.id.clone());
            session.end_asks(&[ask.id], Resolution::Cancelled).context("record ended permission request")?;
            return Ok(true);
        }
        let mut meta = session.meta.clone();
        meta.permits.push(ask.id.clone());
        if let Err(e) = session.save_meta(&self.root, &meta, false) {
            error!(session = %id, permission = %ask.id, error = %format!("{e:#}"), "cannot save the waiting permission request; the agent gets Cancelled");
            current.conn.drop_asks(&current.session, Some(&ask.id));
            session.meta = meta;
            session.end_asks(&[ask.id], Resolution::Cancelled).context("record unsaved permission request")?;
            return Err(e.context("save waiting permission request"));
        }
        session.meta = meta;
        session.publish_meta();
        Ok(true)
    }

    /// Records one agent event; a failed write ends the turn so the thread never silently loses events.
    fn event(&self, id: &str, agent: &Agent, event: acp::Event) -> anyhow::Result<()> {
        let kind = match event {
            acp::Event::Text(text) => Kind::Text { text },
            acp::Event::Thought(text) => Kind::Thought { text },
            acp::Event::Media(media) => Kind::Media(media),
            acp::Event::Plan(steps) => Kind::Plan { steps },
            acp::Event::Tool(tool) => Kind::Tool(tool),
            acp::Event::Usage { .. } | acp::Event::Commands(_) | acp::Event::Permission(_) | acp::Event::Withdrawn(_) => bail!("session {id}: a metadata event bypassed metadata()"),
            acp::Event::Config(options) => {
                debug!(session = %id, "config update");
                agent.update_options(options);
                return Ok(());
            }
            acp::Event::ModeLost(mode) => {
                warn!(session = %id, acp = %agent.session, %mode, "session left its Worker mode");
                Kind::Error { message: AcpError::ModeLost(agent.session.clone()).to_string(), kind: Some(protocol::ErrorKind::ModeLost) }
            }
        };
        let mut live = self.lock();
        let session = live.get_mut(id).ok_or_else(|| anyhow!("session {id} removed during its turn"))?;
        session.record(kind).context("record agent event")
    }
}

/// Single assembly point for a turn's outgoing prompt: optional Swarm preface, raw user/Continue text, and optional Goal brief.
fn compose_prompt(preface: Option<&str>, text: &str, notes: &[String]) -> String {
    let mut out = match preface {
        Some(p) => format!("{p}\n\n{text}"),
        None => text.to_owned(),
    };
    for extra in notes {
        out.push_str("\n\n");
        out.push_str(extra);
    }
    out
}

/// Sleeps until the wall clock reaches `at` (Unix ms), waking each minute so time the machine spent suspended counts, but no longer than `delay` when that clock is set back.
pub(super) async fn wait_until(id: &str, at: u64, delay: Duration) {
    let began = Instant::now();
    loop {
        let left = match now() {
            Ok(now) => Duration::from_millis(at.saturating_sub(now)).min(delay.saturating_sub(began.elapsed())),
            Err(e) => {
                error!(session = %id, error = %format!("{e:#}"), "cannot read the clock for a delayed turn; starting it now");
                return;
            }
        };
        if left.is_zero() {
            return;
        }
        tokio::time::sleep(left.min(Duration::from_secs(60))).await;
    }
}

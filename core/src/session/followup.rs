//! Follow-up questions: each is answered in a read-only fork of the main session, one at a time per session.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use agent_client_protocol::v1::schema::StopReason;
use anyhow::anyhow;
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::oneshot;
use tracing::{debug, error, info, warn};

use super::{Live, SessionError, Sessions};
use crate::acp::{self, AcpError, Connection};
use crate::protocol;

/// Stops delivering a fork's events when its follow-up ends, however it ends.
struct Delivery<'a> {
    conn: &'a Connection,
    fork: String,
}

impl Drop for Delivery<'_> {
    fn drop(&mut self) {
        self.conn.undeliver(&self.fork);
    }
}

impl Sessions {
    /// Answers `question` in a read-only fork of the main session's current state on the session's model, after every follow-up asked before it; the main thread gets no event.
    pub async fn followup(self: &Arc<Self>, id: &str, question: String, earlier: Vec<protocol::FollowupTurn>) -> Result<protocol::Answer, SessionError> {
        self.queue_followup(protocol::Followup { session: id.to_owned(), question, earlier, model: None, level: None })?.await
    }

    /// Queues `ask` behind every follow-up asked before it at once, refusing a model the session's agent does not have enabled; the returned future gives its answer.
    pub fn queue_followup(self: &Arc<Self>, ask: protocol::Followup) -> Result<impl Future<Output = Result<protocol::Answer, SessionError>> + use<>, SessionError> {
        self.queue_within(ask, None)
    }

    /// `queue_followup` whose question, once its turn comes, fails when it is not answered within `limit`.
    pub(super) fn queue_within(self: &Arc<Self>, ask: protocol::Followup, limit: Option<Duration>) -> Result<impl Future<Output = Result<protocol::Answer, SessionError>> + use<>, SessionError> {
        let (tx, rx) = oneshot::channel();
        {
            let mut live = self.lock();
            let id = ask.session.clone();
            let s = live.get_mut(&id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.clone()))?;
            if self.closing.load(Ordering::SeqCst) {
                return Err(SessionError::Closing);
            }
            if ask.model.is_some() {
                self.settings.lock().unwrap_or_else(|e| e.into_inner()).usable(&s.meta.agent, ask.model.as_deref()).map_err(|e| SessionError::Agent(e.into()))?;
            }
            s.asks.push_back((ask, limit, tx));
            if !s.asking && !s.stopping {
                s.asking = true;
                tokio::spawn(self.clone().asker(id));
            }
        }
        Ok(async move { rx.await.map_err(|_| SessionError::Agent(anyhow!("follow-up task ended without an answer")))? })
    }

    /// Restarts the follow-up queue when a pending stop or abandoned delete ends while questions are waiting.
    pub(super) fn resume_asks(self: &Arc<Self>, id: &str, s: &mut Live) {
        if !s.asking && !s.deleting && !s.stopping && !s.asks.is_empty() {
            s.asking = true;
            tokio::spawn(self.clone().asker(id.to_owned()));
            info!(session = %id, "follow-up queue resumed");
        }
    }

    /// Answers the session's follow-ups one by one until none is waiting; pauses while a stop or delete is pending and turns deleted errors into not found.
    async fn asker(self: Arc<Self>, id: String) {
        loop {
            let (ask, limit, reply) = {
                let mut live = self.lock();
                let Some(s) = live.get_mut(&id) else { return };
                match s.asks.front().is_some() && !s.deleting && !s.stopping {
                    true => s.asks.pop_front().expect("queue checked non-empty under the lock"),
                    false => {
                        s.asking = false;
                        if let Some(agent) = &s.agent {
                            agent.touch();
                        }
                        if let Some(automation) = s.meta.automation.clone().filter(|_| s.turn.is_none() && !s.deleting) {
                            tokio::spawn(self.clone().retire(id.clone(), automation));
                        }
                        return;
                    }
                }
            };
            let answering = self.answer(&id, ask);
            let answer = match limit {
                Some(limit) => tokio::time::timeout(limit, answering).await.unwrap_or_else(|_| Err(SessionError::Agent(anyhow!("no answer within {} s", limit.as_secs())))),
                None => answering.await,
            };
            let answer = match answer {
                Err(e) if self.lock().get(&id).is_none_or(|s| s.deleting) => {
                    info!(session = %id, error = %e, "follow-up ended by delete");
                    Err(SessionError::NotFound(id.clone()))
                }
                answer => answer,
            };
            if reply.send(answer).is_err() {
                debug!(session = %id, "follow-up answered after its caller left");
            }
        }
    }

    async fn answer(self: &Arc<Self>, id: &str, ask: protocol::Followup) -> Result<protocol::Answer, SessionError> {
        let meta = {
            let live = self.lock();
            let s = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            s.meta.clone()
        };
        self.usable(&meta).map_err(|e| SessionError::Agent(e.into()))?;
        let agent = match tokio::time::timeout(acp::OPEN, self.agent(id)).await {
            Ok(agent) => agent.map_err(SessionError::Agent)?,
            Err(_) => {
                warn!(session = %id, "follow-up gave up waiting for the agent to start");
                return Err(SessionError::Agent(anyhow!("the agent did not start within {} s", acp::OPEN.as_secs())));
            }
        };
        let wanted = self.lock().get(id).map(|s| [s.meta.model.clone(), s.meta.level.clone()]).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let applied = agent.applied.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let fork = acp::within(acp::OPEN, "session/fork", agent.conn.fork(&agent.session, &meta.dir, agent.worker.as_deref())).await.map_err(|e| SessionError::Agent(e.into()))?;
        let (tx, mut events) = unbounded_channel();
        agent.conn.deliver(&fork.id, tx);
        let _delivery = Delivery { conn: &agent.conn, fork: fork.id.clone() };
        let picked = [ask.model.as_deref(), ask.level.as_deref()];
        let set = super::config::follow(&agent.conn, &fork.id, applied, fork.config, wanted, picked);
        acp::within(acp::OPEN, "session/set_config_option", set).await.map_err(|e| SessionError::Agent(e.into()))?;
        let protocol::Followup { question, earlier, .. } = ask;
        let asked = prompt(&earlier, &question);
        let prompt = agent.conn.prompt(&fork.id, &asked);
        tokio::pin!(prompt);
        let mut text = String::new();
        let turn = loop {
            tokio::select! {
                biased;
                Some(event) = events.recv() => forked(id, &fork.id, &agent.conn, event, &mut text)?,
                turn = &mut prompt => break turn.map_err(|e| SessionError::Agent(e.into()))?,
            }
        };
        while let Ok(event) = events.try_recv() {
            forked(id, &fork.id, &agent.conn, event, &mut text)?;
        }
        let tokens = turn.usage.map(|u| u.total_tokens);
        if turn.stop_reason != StopReason::EndTurn {
            warn!(session = %id, fork = %fork.id, stop = ?turn.stop_reason, "follow-up did not end its turn; answer dropped");
            return Err(SessionError::Agent(AcpError::Agent(format!("the follow-up ended with {:?} instead of an answer", turn.stop_reason)).into()));
        }
        if self.lock().get(id).is_none_or(|s| s.deleting) {
            info!(session = %id, fork = %fork.id, "follow-up finished after delete started");
            return Err(SessionError::NotFound(id.to_owned()));
        }
        info!(session = %id, fork = %fork.id, ?tokens, earlier = earlier.len(), "follow-up answered");
        Ok(protocol::Answer { text, tokens })
    }
}

/// The follow-up prompt: earlier questions and answers as text, then the question.
fn prompt(earlier: &[protocol::FollowupTurn], question: &str) -> String {
    if earlier.is_empty() {
        return question.to_owned();
    }
    let history: Vec<String> = earlier.iter().map(|t| format!("Question: {}\nAnswer: {}", t.question, t.answer)).collect();
    format!("Earlier follow-up questions and answers:\n\n{}\n\nQuestion: {question}", history.join("\n\n"))
}

/// Takes one event of a follow-up fork: text joins the answer; a lost Worker mode cancels the fork and fails the follow-up.
fn forked(id: &str, fork: &str, conn: &Connection, event: acp::Event, text: &mut String) -> Result<(), SessionError> {
    match event {
        acp::Event::Text(t) => text.push_str(&t),
        acp::Event::Tool(tool) => debug!(session = %id, %fork, ?tool, "follow-up tool call"),
        acp::Event::Config(_) | acp::Event::Thought(_) | acp::Event::Media(_) | acp::Event::Plan(_) | acp::Event::Usage { .. } | acp::Event::Commands(_) | acp::Event::Withdrawn(_) => {
            debug!(session = %id, %fork, "follow-up update not part of the answer")
        }
        acp::Event::Permission(ask) => {
            error!(session = %id, %fork, permission = %ask.id, "follow-up fork forwarded a permission request");
            return Err(SessionError::Agent(anyhow::anyhow!("follow-up fork {fork} forwarded permission request {}", ask.id)));
        }
        acp::Event::ModeLost(mode) => {
            warn!(session = %id, %fork, %mode, "follow-up fork left its Worker mode");
            if let Err(e) = conn.cancel(fork) {
                error!(session = %id, %fork, error = %e, "cancel of a follow-up that lost its Worker mode failed");
            }
            return Err(SessionError::Agent(AcpError::ModeLost(fork.to_owned()).into()));
        }
    }
    Ok(())
}

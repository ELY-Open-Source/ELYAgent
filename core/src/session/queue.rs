use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};
use tracing::{info, warn};
use ts_rs::TS;

use super::attach::{self, Message};
use super::disk::new_id;
use super::goal::{Joined, Origin};
use super::turn::restore;
use super::{Agent, Attention, Live, Meta, SessionError, Sessions};
use crate::acp::AcpError;
use crate::files::FilesError;
use crate::protocol::QueueAction;
use crate::store::{Attached, Kind};

/// Serialized bytes one session's queue may hold.
const QUEUE_BYTES: usize = 64 << 10;

/// How long past its turn's end an offered message still waits for the agent's answer.
const ANSWER_WAIT: Duration = Duration::from_secs(10);

/// A queued message offered to the running turn. Until the offer is settled the message stays as it is and no turn takes it.
#[derive(Debug, Clone)]
pub(super) struct Offer {
    /// Unique in the session, so a late answer settles nothing else.
    no: u64,
    item: String,
    /// The turn it was offered to: `Live.turn`'s number, and the one threads record.
    turn: u64,
    number: u64,
}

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
    /// Whether the agent has been offered this queued message and has not answered.
    pub(super) fn offering(&self, item: &str) -> bool {
        self.offers.iter().any(|o| o.item == item)
    }

    /// Refuses a queued message that is being sent now or offered to the running turn.
    fn unsent(&self, item: &str) -> Result<(), SessionError> {
        match self.sending.contains(item) || self.offering(item) {
            true => Err(SessionError::Invalid(format!("queued message {item} is already being sent"))),
            false => Ok(()),
        }
    }

    /// Adds `message` to the queue and saves it. One sent after a stop follows that stopped turn.
    pub(super) fn enqueue(&mut self, root: &std::path::Path, message: Message) -> Result<(), SessionError> {
        let item = Queued { id: new_id().map_err(SessionError::Store)?, text: message.text, files: message.files, remote: message.remote };
        let mut meta = self.meta.clone();
        meta.queue.push(item.clone());
        meta.run.replied |= meta.automation.is_some();
        fits(&meta.queue)?;
        if let Err(e) = self.save_meta(root, &meta, false) {
            return Err(SessionError::Store(restore(&self.meta.id, self.save_meta(root, &self.meta, false), e)));
        }
        self.meta = meta;
        if self.stopping {
            self.go.push(item.id.clone());
        }
        self.publish_meta();
        info!(session = %self.meta.id, item = %item.id, queued = self.meta.queue.len(), after_stop = self.stopping, "message queued until the turn ends");
        Ok(())
    }

    /// The queued messages that start when the turn ends, with the ids `start` takes off the queue: all but those offered to it, or after a stop only those sent after it or sent now.
    pub(super) fn dequeue(&mut self, stopped: bool) -> (Vec<Message>, Vec<String>) {
        let go = std::mem::take(&mut self.go);
        let due: Vec<&Queued> = self.meta.queue.iter().filter(|q| (!stopped || go.contains(&q.id)) && !self.offering(&q.id)).collect();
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
    /// Edits, moves, cancels or sends now one queued message; sending now stops a running turn first and succeeds only if a turn took the message.
    pub async fn queue(self: &Arc<Self>, id: &str, item: &str, action: QueueAction, remote: bool) -> Result<Meta, SessionError> {
        if matches!(action, QueueAction::Steer) {
            return self.steer(id, item).await;
        }
        let stop = {
            let mut live = self.lock();
            let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            let at = s.meta.queue.iter().position(|q| q.id == item).ok_or_else(|| SessionError::Invalid(format!("no queued message {item}")))?;
            s.unsent(item)?;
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
                QueueAction::Send | QueueAction::Steer if s.turn.is_some() => {}
                QueueAction::Send | QueueAction::Steer => {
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
                QueueAction::Send | QueueAction::Steer => "send after stop",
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
    /// Offers one queued message to the running turn; one the agent does not take stays queued.
    async fn steer(self: &Arc<Self>, id: &str, item: &str) -> Result<Meta, SessionError> {
        let (offer, agent, message, ended) = {
            let mut live = self.lock();
            let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            let message = s.meta.queue.iter().find(|q| q.id == item).cloned().ok_or_else(|| SessionError::Invalid(format!("no queued message {item}")))?;
            s.unsent(item)?;
            let turn = s.turn.as_ref().map(|(n, _)| *n).filter(|n| !s.stopping && *n == s.prompting);
            let Some((turn, agent)) = turn.zip(s.agent.clone().filter(|a| a.conn.steers())) else {
                return Err(SessionError::Invalid("no running turn that takes a message".to_owned()));
            };
            s.offered += 1;
            let offer = Offer { no: s.offered, item: item.to_owned(), turn, number: s.meta.run.turns };
            s.offers.push(offer.clone());
            (offer, agent, message, s.ended.subscribe())
        };
        // Its own task, so an offer is settled whoever still waits for this call.
        let (this, owned, no) = (self.clone(), id.to_owned(), offer.no);
        let settled = tokio::spawn(async move {
            let told = this.offer(&owned, offer, agent, message, ended).await;
            this.give_up(&owned, no);
            told
        });
        settled.await.map_err(|e| SessionError::Agent(anyhow::anyhow!("offer task failed: {e}")))??;
        self.meta(id)
    }

    /// Sends the offer if its turn still runs, and waits for the agent's answer, the connection's end, or `ANSWER_WAIT` past the turn's end.
    async fn offer(self: &Arc<Self>, id: &str, offer: Offer, agent: Arc<Agent>, message: Queued, mut ended: watch::Receiver<u64>) -> Result<(), SessionError> {
        let (dir, named) = self.lock().get(id).map(|s| (s.meta.dir.clone(), s.meta.agent.clone())).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let parts = attach::parts(&self.root.join(id), &dir, &message.files, agent.conn.images(), |name| self.skill(&dir, &named, name)).map_err(SessionError::Agent)?;
        let (tx, rx) = oneshot::channel();
        {
            let live = self.lock();
            if !live.get(id).is_some_and(|s| !s.deleting && !s.stopping && s.turn.as_ref().is_some_and(|(n, _)| *n == offer.turn)) {
                info!(session = %id, item = %offer.item, "turn ended before a message could be offered to it");
                return Ok(());
            }
            let (this, owned, no) = (Arc::downgrade(self), id.to_owned(), offer.no);
            let on = move |answer| {
                let told = this.upgrade().map_or(Ok(()), |this| this.answered(&owned, no, answer));
                tx.send(told).ok();
            };
            agent.conn.start_steer(&agent.session, &message.text, parts, on).map_err(|e| SessionError::Agent(e.into()))?;
        }
        let overdue = async {
            if ended.wait_for(|n| *n >= offer.turn).await.is_ok() {
                tokio::time::sleep(ANSWER_WAIT).await;
            }
        };
        tokio::select! {
            told = rx => told.unwrap_or_else(|_| Err(SessionError::Agent(anyhow::anyhow!("connection closed before the agent answered")))),
            () = overdue => {
                warn!(session = %id, item = %offer.item, "no answer to an offered message; taken as refused");
                Ok(())
            }
        }
    }

    /// Takes the agent's answer to offer `no`. A message it took leaves the queue and joins the thread as part of the turn it was offered to, whether or not that turn still runs; session.json is saved first, so a crash in between is made good on open.
    fn answered(&self, id: &str, no: u64, answer: Result<bool, AcpError>) -> Result<(), SessionError> {
        let mut live = self.lock();
        let Some(s) = live.get_mut(id) else { return Ok(()) };
        let Some(open) = s.offers.iter().position(|o| o.no == no) else {
            warn!(session = %id, no, ?answer, "answer to an offer already given up ignored");
            return Ok(());
        };
        if !answer.map_err(|e| SessionError::Agent(e.into()))? {
            return Ok(());
        }
        let offer = s.offers.remove(open);
        let Some(at) = s.meta.queue.iter().position(|q| q.id == offer.item) else {
            warn!(session = %id, item = %offer.item, "the agent took a message no longer queued");
            return Ok(());
        };
        let mut meta = s.meta.clone();
        let message = Message::from(meta.queue.remove(at));
        meta.run.joined.push(Joined { item: offer.item.clone(), message: message.clone(), turn: offer.number, seq: s.thread.next_seq() });
        if s.turn.as_ref().is_some_and(|(n, _)| *n == offer.turn) {
            meta.run.remote |= message.remote;
            // A retry of the turn sends it again with the turn's own messages.
            meta.run.pending.push(message.clone());
            (meta.run.idle, meta.run.failures) = (0, 0);
        } else if s.turn.is_none() && meta.queue.is_empty() && meta.attention == Some(Attention::Input) {
            meta.attention = s.rest;
        }
        let saved = s.save_meta(&self.root, &meta, false);
        s.meta = meta;
        let recorded = s.record(Kind::User { text: message.text, files: message.files, turn: Some(offer.number), joined: true, item: Some(offer.item.clone()) });
        if recorded.is_ok() {
            s.meta.run.joined.pop();
        }
        s.publish_meta();
        info!(session = %id, item = %offer.item, turn = offer.number, queued = s.meta.queue.len(), "queued message joined its turn");
        saved.and(recorded).map_err(SessionError::Store)
    }

    /// Ends offer `no` as refused if it is still open; the queue goes out when its turn is over and nothing else runs.
    fn give_up(self: &Arc<Self>, id: &str, no: u64) {
        let mut live = self.lock();
        let Some(s) = live.get_mut(id) else { return };
        let Some(open) = s.offers.iter().position(|o| o.no == no) else { return };
        s.offers.remove(open);
        if s.turn.is_some() || s.meta.run.stopped || s.deleting {
            return;
        }
        let (messages, ids) = s.dequeue(false);
        if messages.is_empty() {
            return;
        }
        if let Err(e) = self.start(&mut live, id, messages, Duration::ZERO, Origin::User, &ids) {
            warn!(session = %id, error = %e, "queued messages not sent after a refused offer; they wait for the user");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashSet};
    use std::fs;
    use std::path::{Path, PathBuf};

    use proptest::prelude::*;
    use proptest::strategy::ValueTree;
    use serde_json::{Value, json};

    use super::super::disk::{MAIN, META, save};
    use super::*;
    use crate::store::{self, AttachedKind, Event, Status, Thread};

    #[derive(Debug, Clone)]
    enum Step {
        Queue,
        Offer(usize),
        /// The agent takes an offered message; the thread may refuse the write.
        Take(usize, bool),
        Refuse(usize),
        Begin,
        End,
        /// The Goal is replaced while the turn waits to be retried, maybe turned off just before.
        Replace(bool),
    }

    fn step() -> impl Strategy<Value = Step> {
        prop_oneof![
            3 => Just(Step::Queue),
            3 => (0..4usize).prop_map(Step::Offer),
            3 => (0..4usize, prop::bool::weighted(0.4)).prop_map(|(k, refused)| Step::Take(k, refused)),
            1 => (0..4usize).prop_map(Step::Refuse),
            2 => Just(Step::Begin),
            2 => Just(Step::End),
            1 => any::<bool>().prop_map(Step::Replace),
        ]
    }

    /// The names of the messages the queue and the thread hold; every message has the same text and a file that names it.
    fn held(root: &Path, id: &str, sessions: &Sessions) -> Vec<String> {
        let thread = store::read(&root.join(id).join(MAIN), 0, 1000).unwrap();
        let users = thread.into_iter().filter_map(|e| if let Kind::User { files, .. } = e.kind { files.first().map(|f| f.name.clone()) } else { None });
        users.chain(sessions.list()[0].queue.iter().map(|q| q.files[0].name.clone())).collect()
    }

    /// Opens a copy of the files twice, the thread without its last `cut` lines the disk may have lost, each time with the first session.json, as when each Core is cut off before it saves; then once more with what it saved.
    fn reopened(root: &Path, id: &str, cut: usize) -> Vec<Vec<String>> {
        let again = root.join("again");
        fs::create_dir_all(again.join(id)).unwrap();
        let meta = fs::read(root.join(id).join(META)).unwrap();
        let noted: HashSet<String> = serde_json::from_slice::<Value>(&meta).unwrap()["joined"].as_array().into_iter().flatten().map(|j| j["item"].as_str().unwrap().to_owned()).collect();
        let body = fs::read_to_string(root.join(id).join(MAIN)).unwrap();
        let mut lines: Vec<&str> = body.lines().collect();
        for _ in 0..cut {
            // A user's message is on disk before Core goes on, so only one still noted can be lost.
            let last: Event = serde_json::from_str(lines[lines.len() - 1]).unwrap();
            let lost = match last.kind {
                Kind::User { item, .. } => item.is_some_and(|i| noted.contains(&i)),
                Kind::Status { status, .. } => status == Status::Running && last.seq > 2,
                _ => true,
            };
            if !lost {
                break;
            }
            lines.pop();
        }
        fs::write(again.join(id).join(MAIN), lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        let mut seen = Vec::new();
        for n in 0..3 {
            if n < 2 {
                // The first open notes where it looks before it writes; a Core cut off after that write left this note.
                let kept = fs::read(again.join(id).join(META)).ok().filter(|_| n > 0);
                let mut old: Value = serde_json::from_slice(&meta).unwrap();
                if kept.is_some() {
                    let from = lines.len() as u64 + 1;
                    for j in old.get_mut("joined").and_then(Value::as_array_mut).into_iter().flatten() {
                        j["seq"] = json!(j["seq"].as_u64().unwrap().min(from));
                    }
                }
                fs::write(again.join(id).join(META), old.to_string()).unwrap();
            }
            let core = Sessions::open(&again, Default::default()).unwrap();
            assert_eq!(core.skipped(), []);
            seen.push(held(&again, id, &core));
        }
        fs::remove_dir_all(&again).unwrap();
        seen
    }

    struct Case {
        root: PathBuf,
        id: String,
        sessions: Arc<Sessions>,
    }

    /// A session whose first turn runs, as far as Core's books go.
    fn case() -> Case {
        let root = crate::repo_tmp("queue-offers");
        let id = format!("{:032x}", 1);
        fs::create_dir(root.join(&id)).unwrap();
        Thread::open(&root.join(&id).join(MAIN)).unwrap().append_all(vec![Kind::User { text: "go".into(), files: Vec::new(), turn: Some(1), joined: false, item: None }, Kind::Status { status: Status::Waiting, turn: None }]).unwrap();
        let body = json!({"id": id, "dir": super::super::disk::canonical(&root).unwrap(), "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1, "goal": true, "turns": 1, "titled": true});
        fs::write(root.join(&id).join(META), body.to_string()).unwrap();
        let sessions = Sessions::open(&root, Default::default()).unwrap();
        Case { root, id, sessions }
    }

    /// In any order of offers, answers, turn ends and refused writes, replacing the Goal between, every message sent is in the queue or the thread once after a restart, however often the restart is cut off and whatever unsynced end of the thread is lost; only what a replaced Goal drops is gone, and never one the agent may have.
    #[test]
    fn an_offered_message_is_never_lost_or_doubled() {
        let mut met = BTreeMap::<&str, usize>::new();
        let mut runner = proptest::test_runner::TestRunner::deterministic();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let _in = rt.enter();
        for _ in 0..24 {
            let steps = prop::collection::vec((step(), 0..4usize), 8..20).new_tree(&mut runner).unwrap().current();
            let Case { root, id, sessions } = case();
            let (mut names, mut n) = (Vec::<String>::new(), 1u64);
            // Each case starts in a running turn; a step that needs an open offer makes one first.
            let mut steps: Vec<(Step, usize)> = steps;
            steps.insert(0, (Step::Begin, 0));
            let steps: Vec<(Step, usize)> = steps.into_iter().flat_map(|(step, cut)| match step {
                Step::Offer(_) => vec![(Step::Queue, cut), (step, cut)],
                Step::Take(k, _) if k % 2 == 0 => vec![(Step::Queue, cut), (Step::Offer(k), cut), (step, cut)],
                _ => vec![(step, cut)],
            }).collect();
            for (at, (step, cut)) in steps.iter().enumerate() {
                let mut live = sessions.lock();
                let s = live.get_mut(&id).unwrap();
                match step {
                    Step::Queue => {
                        let name = format!("m{}", names.len());
                        s.meta.queue.push(Queued { id: format!("{:032x}", names.len()), text: "look".into(), files: vec![Attached { kind: AttachedKind::File, name: name.clone(), mime: None, path: name.clone(), size: 1 }], remote: false });
                        names.push(name);
                        save(&root, &s.meta).unwrap();
                    }
                    Step::Offer(k) if s.turn.is_some() => {
                        let free: Vec<String> = s.meta.queue.iter().filter(|q| s.unsent(&q.id).is_ok()).map(|q| q.id.clone()).collect();
                        if !free.is_empty() {
                            s.offered += 1;
                            s.offers.push(Offer { no: s.offered, item: free[k % free.len()].clone(), turn: n, number: s.meta.run.turns });
                        }
                    }
                    Step::Take(k, refused) if !s.offers.is_empty() => {
                        let offer = s.offers[k % s.offers.len()].clone();
                        if *refused {
                            s.thread.refuse_next(|| {});
                        }
                        let (over, owed) = (offer.turn != n || s.turn.is_none(), s.meta.run.joined.len());
                        drop(live);
                        assert_eq!(sessions.answered(&id, offer.no, Ok(true)).is_err(), *refused);
                        *met.entry(if *refused { "a write refused" } else if owed > 0 { "written after one refused" } else if over { "taken after its turn" } else { "taken in its turn" }).or_default() += 1;
                        live = sessions.lock();
                    }
                    Step::Refuse(k) if s.turn.is_some() && !s.offers.is_empty() => {
                        s.offers.remove(k % s.offers.len());
                    }
                    Step::Begin if s.turn.is_none() => {
                        n += 1;
                        let (messages, ids) = s.dequeue(false);
                        s.meta.queue.retain(|q| !ids.contains(&q.id));
                        s.meta.run.turns += 1;
                        (s.meta.run.pending, s.meta.run.pending_seq, s.meta.status) = (messages.clone(), Some(s.thread.next_seq()), Status::Running);
                        save(&root, &s.meta).unwrap();
                        let turn = Some(s.meta.run.turns);
                        s.thread.append_all(messages.into_iter().map(|m| Kind::User { text: m.text, files: m.files, turn, joined: false, item: None }).chain([Kind::Status { status: Status::Running, turn }]).collect()).unwrap();
                        s.turn = Some((n, rt.spawn(std::future::pending::<()>()).abort_handle()));
                        s.thread.append(Kind::Text { text: "work".into() }).unwrap();
                    }
                    Step::End if s.turn.is_some() => {
                        s.turn = None;
                        s.meta.run.pending.clear();
                        s.end(&root, Status::Waiting, None);
                    }
                    Step::Replace(off) if s.turn.is_some() => {
                        s.delayed = true;
                        let offered: Vec<String> = s.meta.queue.iter().filter(|q| s.offering(&q.id)).map(|q| q.files[0].name.clone()).collect();
                        let gone: Vec<String> = s.meta.queue.iter().map(|q| q.files[0].name.clone()).filter(|q| !offered.contains(q)).collect();
                        drop(live);
                        if *off {
                            sessions.set_goal(&id, false, false, None).unwrap();
                        }
                        sessions.set_goal(&id, true, true, None).unwrap();
                        *met.entry("turned off, then replaced with an offer open").or_default() += usize::from(*off && !offered.is_empty());
                        *met.entry("Goal replaced with an offer open").or_default() += usize::from(!offered.is_empty());
                        names.retain(|m| !gone.contains(m));
                        // Names go on from the number ever sent.
                        names.extend(gone.iter().map(|_| String::new()));
                        live = sessions.lock();
                        let s = live.get_mut(&id).unwrap();
                        // As when every offer is refused before the turn's end is handled.
                        let offers = std::mem::take(&mut s.offers);
                        assert_eq!(s.dequeue(true).1, Vec::<String>::new(), "sent as the new Goal's first: {steps:?}");
                        s.offers = offers;
                        (s.delayed, s.stopping, s.turn) = (false, false, None);
                        s.end(&root, Status::Waiting, None);
                    }
                    _ => {}
                }
                let owed = !live[&id].meta.run.joined.is_empty();
                drop(live);
                // With nothing owed the files say it all, so one look at the end is enough.
                if !owed && at + 1 < steps.len() {
                    continue;
                }
                *met.entry("opened with one owed").or_default() += usize::from(owed);
                for seen in reopened(&root, &id, *cut) {
                    for m in names.iter().filter(|m| !m.is_empty()) {
                        assert_eq!(seen.iter().filter(|h| *h == m).count(), 1, "{m} after step {at} of {steps:?}: {seen:?}");
                    }
                }
            }
            drop(sessions);
            fs::remove_dir_all(&root).unwrap();
        }
        println!("{met:?}");
        for what in ["a write refused", "written after one refused", "taken after its turn", "taken in its turn", "Goal replaced with an offer open", "turned off, then replaced with an offer open", "opened with one owed"] {
            assert!(met.get(what).is_some_and(|n| *n > 0), "never met: {what}");
        }
    }
}

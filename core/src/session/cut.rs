//! Whether a turn the last Core left running goes on by itself, and how long it still waits.

use std::time::Duration;

use super::disk::{meta_bytes, new_id, now};
use super::goal::{LIMIT_SPAN, Origin, RETRIES};
use super::{Attention, META_BYTES, Meta, Queued};
use crate::store::{Event, Kind, Status};

/// A turn cut off no longer ago than this goes on after a restart without Goal, in milliseconds.
const WITHIN: u64 = 2 * 3600 * 1000;
/// A time further ahead than this was taken from a clock that ran wrong, in milliseconds.
const SKEW: u64 = 5 * 60 * 1000;
/// Restarts that continue the same turn, so one that brings Core down does not do so forever.
const TIMES: u32 = 2;

impl Meta {
    /// When the turn the last Core left running was cut off: its last event, or when it was last known to start or wake; 0, too long ago to go on, when the thread, whose newest event is `last`, holds only part of its start, or the turn has no number to tell its start by.
    pub(super) fn cut(&self, events: &[Event], last: Option<(u64, u64)>) -> u64 {
        let started = events.iter().rev().find(|e| matches!(e.kind, Kind::Status { status: Status::Running, turn: Some(t) } if t == self.run.turns)).map(|e| e.seq);
        if started.is_none() && (self.run.pending_seq.is_some() || self.run.turns == 0) {
            return 0;
        }
        last.filter(|(seq, _)| started.is_some_and(|s| *seq >= s)).map_or(self.active, |(_, at)| at.max(self.active))
    }

    /// Puts the user's messages saved for a turn the thread, next at `next`, holds nothing of back at the front of the queue, for the user to send: sending them may have been reported as failed. False when there are none, or when session.json would grow over its limit.
    pub(super) fn unsend(&mut self, next: u64) -> anyhow::Result<bool> {
        // A message that joined the turn proves it had started, whatever the thread lost since.
        let started = self.run.pending_seq.is_none_or(|s| s < next) || !self.run.joined.is_empty();
        if started || self.run.pending.is_empty() || self.run.own {
            return Ok(false);
        }
        let mut meta = self.clone();
        let back = std::mem::take(&mut meta.run.pending).into_iter().map(|m| Ok(Queued { id: new_id()?, text: m.text, files: m.files, remote: m.remote })).collect::<anyhow::Result<Vec<_>>>()?;
        meta.queue.splice(..0, back);
        (meta.status, meta.retry_at, meta.limit_wait, meta.run.pending_seq) = (Status::Waiting, None, false, None);
        meta.attention = Some(Attention::Input);
        if meta_bytes(&meta)? > META_BYTES {
            return Ok(false);
        }
        *self = meta;
        Ok(true)
    }

    /// Whether the turn cut off at `Run::cut_at`, waiting until `Run::resume_at` if it was, goes on without the user.
    pub(super) fn goes_on(&self, now: u64) -> bool {
        let due = self.run.resume_at.unwrap_or(0);
        let last = self.run.cut_at.unwrap_or(self.active).max(due);
        let waits = self.run.limited.is_some() && due > now;
        self.goal || self.run.resumes < TIMES && (waits || last <= now.saturating_add(SKEW) && now.saturating_sub(last) <= WITHIN)
    }

    /// What is left of the wait for `Run::resume_at`: no more than a day since the first usage limit, or the longest wait after a failure, whatever the clocks said.
    pub(super) fn wait_left(&self) -> anyhow::Result<Duration> {
        let now = now()?;
        let most = match self.run.limited {
            Some(since) => LIMIT_SPAN.saturating_sub(Duration::from_millis(now.saturating_sub(since))),
            None => RETRIES[RETRIES.len() - 1],
        };
        Ok(Duration::from_millis(self.run.resume_at.unwrap_or(0).saturating_sub(now)).min(most))
    }

    /// Notes the start of a turn on what `before` held: the one place that counts restarts and forgets the cut. Only sending the same messages again keeps the count, and only a restart that runs them, not one that waits on, adds to it.
    pub(super) fn begin(&mut self, before: &Meta, origin: Origin) {
        let restarted = before.run.resume && self.retry_at.is_none() && !self.goal;
        self.run.resumes = match origin {
            Origin::User => 0,
            Origin::Goal if !before.run.resume => 0,
            _ => before.run.resumes.saturating_add(u32::from(restarted)),
        };
        (self.run.cut_at, self.run.resume, self.run.resume_at) = (None, false, None);
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;

    use jiff::Timestamp;
    use proptest::prelude::*;
    use proptest::strategy::ValueTree;
    use serde_json::{Value, json};

    use super::super::disk::{MAIN, META, canonical};
    use super::super::{Attention, Sessions};
    use super::*;
    use crate::store::{self, Thread};

    const MINUTE: i64 = 60_000;

    #[derive(Debug, Clone)]
    enum Step {
        /// Core dies and another opens the files after so many minutes on the clock, which may have been set back; it may die before it goes on with anything, or a Goal session may take the folder first.
        Restart { minutes: i64, dies: bool, taken: bool },
        /// The user stops the turn and Core dies before the agent has ended.
        Stop,
        /// The user sends a new message; the thread may not hold it yet when Core dies.
        Send { unwritten: bool },
        /// The agent is at its usage limit for so many hours.
        Limit(i64),
        /// The wait for the limit is over and the turn is about to go out.
        Wake,
        End,
    }

    fn step() -> impl Strategy<Value = Step> {
        let minutes = prop::sample::select(vec![0i64, 1, 31, 61, 113, 127, 300, 1441, -3, -11, -4321]);
        prop_oneof![
            8 => (minutes, prop::bool::weighted(0.25), prop::bool::weighted(0.15)).prop_map(|(minutes, dies, taken)| Step::Restart { minutes, dies, taken }),
            1 => Just(Step::Stop),
            3 => prop::bool::weighted(0.4).prop_map(|unwritten| Step::Send { unwritten }),
            3 => prop::sample::select(vec![1i64, 3, 20, 72]).prop_map(Step::Limit),
            2 => Just(Step::Wake),
            1 => Just(Step::End),
        ]
    }

    /// Lets `minutes` pass on the clock, for the files of session `id`.
    fn pass(root: &Path, id: &str, minutes: i64) {
        let older = |v: &mut Value| {
            if let Some(at) = v.as_u64() {
                *v = json!(at.saturating_add_signed(-minutes * MINUTE));
            }
        };
        let home = root.join(id);
        let mut meta: Value = serde_json::from_slice(&fs::read(home.join(META)).unwrap()).unwrap();
        for key in ["active", "cut_at", "resume_at", "retry_at", "limited", "created"] {
            if let Some(v) = meta.get_mut(key) {
                older(v);
            }
        }
        fs::write(home.join(META), meta.to_string()).unwrap();
        let lines = fs::read_to_string(home.join(MAIN)).unwrap().lines().map(|l| {
            let mut line: Value = serde_json::from_str(l).unwrap();
            older(&mut line["at"]);
            format!("{line}\n")
        }).collect::<String>();
        fs::write(home.join(MAIN), lines).unwrap();
    }

    /// Minutes since something, exact but for the moments the test itself takes.
    type Ago = i64;

    /// What the rules say of the session, kept apart from what Core writes.
    #[derive(Debug, Default)]
    struct Model {
        running: bool,
        /// Marked to go on by a Core that died before it could.
        marked: bool,
        since: Ago,
        /// Minutes until the wait for a usage limit ends.
        wait: Option<i64>,
        resumes: u32,
        /// A message session.json took that the thread never got.
        unwritten: bool,
    }

    impl Model {
        fn eligible(&self) -> bool {
            let last = self.wait.map_or(-self.since, |w| w.max(-self.since));
            self.resumes < 2 && (self.wait.is_some_and(|w| w > 0) || last <= 5 && -last < 120)
        }
    }

    /// Only a start that carries the turn's number is its start; a session without turn numbers does not go on.
    #[test]
    fn a_turn_is_cut_at_the_last_event_after_its_own_start() {
        let event = |seq, at, kind| Event { seq, at, kind };
        let running = |seq, at, turn| event(seq, at, Kind::Status { status: Status::Running, turn });
        let cut = |turns: u64, pending_seq: Option<u64>, events: &[Event]| {
            let body = json!({"id": "s", "dir": "d", "agent": "a", "title": "t", "status": "running", "created": 1, "active": 500});
            let mut meta: Meta = serde_json::from_value(body).unwrap();
            (meta.run.turns, meta.run.pending_seq) = (turns, pending_seq);
            meta.cut(events, Some((9, 900)))
        };
        assert_eq!(cut(2, None, &[running(3, 300, Some(2))]), 900);
        assert_eq!(cut(2, None, &[]), 500, "a retry whose start is not in the thread");
        assert_eq!((cut(0, None, &[running(3, 300, None)]), cut(0, None, &[]), cut(0, Some(3), &[running(3, 300, None)])), (0, 0, 0), "no turn numbers");
        assert_eq!(cut(2, None, &[running(3, 300, None)]), 500, "a line of an older Core");
        assert_eq!(cut(2, None, &[running(3, 300, Some(1))]), 500, "the turn before");
        assert_eq!(cut(2, Some(9), &[running(3, 300, Some(1))]), 0, "part of its start");
    }

    /// A clock set back while a turn waits does not make it wait longer.
    #[tokio::test(start_paused = true)]
    async fn a_wait_ends_after_its_length_whatever_the_clock_says() {
        let began = tokio::time::Instant::now();
        super::super::turn::wait_until("s", now().unwrap() + 72 * 3_600_000, Duration::from_secs(90)).await;
        assert_eq!(began.elapsed().as_secs(), 90);
    }

    /// T229: however restarts, dying Cores, clock changes, stops, new messages, usage limits and a Goal session in the same folder follow each other, a turn goes on by itself only within two hours of its cut and at most twice, a new message owes nothing to the turn before, no wait is longer than a day, a turn that woke counts from then, and a message the thread never got waits in the queue.
    #[test]
    fn a_cut_turn_goes_on_only_as_the_rules_say() {
        let mut met = BTreeMap::<&str, usize>::new();
        let mut runner = proptest::test_runner::TestRunner::deterministic();
        let (id, goal) = (format!("{:032x}", 1), format!("{:032x}", 2));
        for _ in 0..160 {
            let steps = prop::collection::vec(step(), 3..12).new_tree(&mut runner).unwrap().current();
            let root = crate::repo_tmp("cut-rules");
            let dir = canonical(&root).unwrap();
            let clear = |id: &str| {
                if root.join(id).exists() {
                    fs::remove_dir_all(root.join(id)).unwrap();
                }
            };
            let write = |id: &str, goal: bool| {
                clear(id);
                fs::create_dir(root.join(id)).unwrap();
                let at = now().unwrap();
                Thread::open(&root.join(id).join(MAIN)).unwrap().append_all(vec![Kind::User { text: "m0".into(), files: Vec::new(), turn: Some(1), joined: false, item: None }, Kind::Status { status: Status::Running, turn: Some(1) }]).unwrap();
                let body = json!({"id": id, "dir": dir, "agent": "none", "title": "t", "titled": true, "status": "running", "created": at, "active": at, "turns": 1, "pending": ["m0"], "goal": goal});
                fs::write(root.join(id).join(META), body.to_string()).unwrap();
            };
            write(&id, false);
            // No task of this runtime is ever polled, so a turn started stays as Core's books have it.
            let open = || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                let sessions = Sessions::open(&root, Default::default()).unwrap();
                assert_eq!(sessions.skipped(), []);
                (rt, sessions)
            };
            let mut core: Option<(tokio::runtime::Runtime, Arc<Sessions>)> = None;
            let (mut model, mut sent) = (Model { running: true, ..Model::default() }, 0);
            for (at, step) in steps.iter().enumerate() {
                let what = format!("step {at} of {steps:?}, {model:?}");
                match step {
                    Step::Restart { minutes, dies, taken } => {
                        drop(core.take());
                        pass(&root, &id, *minutes);
                        clear(&goal);
                        if *taken {
                            write(&goal, true);
                        }
                        model.since += minutes;
                        model.wait = model.wait.map(|w| w - minutes);
                        let was = model.running || model.marked;
                        model.marked = was && model.eligible();
                        model.running = false;
                        let (rt, sessions) = open();
                        if !dies {
                            let _in = rt.enter();
                            sessions.resume();
                            let waits = model.wait.is_some_and(|w| w > 0);
                            if model.marked && !taken {
                                model.running = true;
                                model.resumes += u32::from(!waits);
                                *met.entry(if waits { "waits on" } else { "goes on" }).or_default() += 1;
                                *met.entry("goes on twice").or_default() += usize::from(model.resumes == 2);
                            } else if model.marked {
                                *met.entry("the folder taken by Goal").or_default() += 1;
                            } else if was {
                                *met.entry(if model.resumes == 2 { "twice already" } else if model.since < -5 { "a clock set back" } else { "too old" }).or_default() += 1;
                            }
                            model.marked = false;
                        }
                        if std::mem::take(&mut model.unwritten) {
                            let mut live = sessions.lock();
                            let meta = &mut live.get_mut(&id).unwrap().meta;
                            let queued: Vec<&str> = meta.queue.iter().map(|q| q.text.as_str()).collect();
                            assert_eq!((queued, meta.status, meta.attention), (vec![format!("m{sent}").as_str()], Status::Waiting, Some(Attention::Input)), "{what}");
                            meta.queue.clear();
                            super::super::disk::save(&root, meta).unwrap();
                            *met.entry("back in the queue").or_default() += 1;
                        }
                        let meta = sessions.meta(&id).unwrap();
                        assert_eq!(meta.status == Status::Running, model.running, "{what}: {meta:?}");
                        assert_eq!(meta.limit_wait, meta.retry_at.is_some(), "{what}");
                        if !dies && !model.running && was {
                            assert_eq!(meta.attention, Some(Attention::Input), "{what}");
                        }
                        let texts: Vec<&str> = meta.run.pending.iter().map(|m| m.text.as_str()).collect();
                        assert!(!model.running || texts == [format!("m{sent}")], "{what}: {texts:?}");
                        if model.running {
                            let wait = meta.retry_at.map(|at| at as i64 - now().unwrap() as i64);
                            assert!(wait.is_none_or(|w| w <= 24 * 60 * MINUTE), "{what}: waits {wait:?}");
                            // The turn's start is its newest event, and Core may have shortened the wait.
                            (model.since, model.wait) = (0, wait.map(|w| (w + MINUTE - 1) / MINUTE));
                        }
                        core = Some((rt, sessions));
                    }
                    Step::Stop if model.running && core.is_some() => {
                        let (_, sessions) = core.as_ref().unwrap();
                        let mut live = sessions.lock();
                        let s = live.get_mut(&id).unwrap();
                        let meta = s.meta.clone();
                        s.save_meta(&root, &meta, true).unwrap();
                        drop(live);
                        drop(core.take());
                        *met.entry("stopped").or_default() += 1;
                        (model.running, model.wait) = (false, None);
                    }
                    Step::Send { unwritten } if !model.running && !model.marked && core.is_some() => {
                        let (rt, sessions) = core.as_ref().unwrap();
                        let _in = rt.enter();
                        if sessions.meta(&goal).is_ok_and(|m| m.status == Status::Running) {
                            continue;
                        }
                        let lines = fs::read_to_string(root.join(&id).join(MAIN)).unwrap();
                        sent += 1;
                        sessions.send(&id, format!("m{sent}"), Vec::new(), false).unwrap();
                        *met.entry(if model.resumes > 0 { "sent after a turn that went on" } else { "sent" }).or_default() += 1;
                        if *unwritten {
                            drop(core.take());
                            fs::write(root.join(&id).join(MAIN), lines).unwrap();
                        }
                        model = Model { running: !unwritten, unwritten: *unwritten, ..Model::default() };
                    }
                    Step::Limit(hours) if model.running && model.wait.is_none() && core.is_some() => {
                        let (rt, sessions) = core.as_ref().unwrap();
                        let _in = rt.enter();
                        let mut live = sessions.lock();
                        let s = live.get_mut(&id).unwrap();
                        let error = format!("usage limit, try again in {hours} hours");
                        let next = s.next(Status::Stuck, None, [false; 2], Some((&error, Timestamp::now())));
                        s.turn = None;
                        let Some((messages, delay, origin)) = next.start else {
                            // The day since the first limit is over.
                            s.end(&root, Status::Stuck, Some(Attention::Failed));
                            (model.running, model.wait) = (false, None);
                            continue;
                        };
                        assert!(delay <= LIMIT_SPAN && delay <= Duration::from_secs(*hours as u64 * 3600), "{what}: {delay:?}");
                        sessions.start(&mut live, &id, messages, delay, origin, &[]).unwrap();
                        assert!(live[&id].meta.limit_wait);
                        *met.entry("limited").or_default() += 1;
                        (model.since, model.wait) = (0, Some(delay.as_secs().div_ceil(60) as i64));
                    }
                    Step::Wake if model.running && model.wait.is_some() && core.is_some() => {
                        let (_, sessions) = core.as_ref().unwrap();
                        // The wait passes with its Core alive.
                        let waited = model.wait.unwrap();
                        pass(&root, &id, waited);
                        let mut live = sessions.lock();
                        let s = live.get_mut(&id).unwrap();
                        let gone = (waited * MINUTE) as u64;
                        s.meta.active -= gone;
                        s.meta.run.limited = s.meta.run.limited.map(|at| at - gone);
                        s.wake(&root);
                        drop(live);
                        *met.entry("woken").or_default() += 1;
                        (model.since, model.wait) = (0, None);
                    }
                    Step::End if model.running && core.is_some() => {
                        let (_, sessions) = core.as_ref().unwrap();
                        let mut live = sessions.lock();
                        let s = live.get_mut(&id).unwrap();
                        assert!(s.next(Status::Waiting, None, [true, false], None).start.is_none());
                        s.turn = None;
                        s.end(&root, Status::Waiting, None);
                        (model.running, model.wait) = (false, None);
                    }
                    _ => {}
                }
            }
            drop(core);
            let seqs: Vec<u64> = store::read(&root.join(&id).join(MAIN), 0, 1000).unwrap().iter().map(|e| e.seq).collect();
            assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>());
            fs::remove_dir_all(&root).unwrap();
        }
        println!("{met:?}");
        for what in ["goes on", "goes on twice", "waits on", "twice already", "too old", "a clock set back", "the folder taken by Goal", "stopped", "sent", "sent after a turn that went on", "limited", "woken", "back in the queue"] {
            assert!(met.get(what).is_some_and(|n| *n > 0), "never met: {what}");
        }
    }
}

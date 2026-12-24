//! Joins the events of the thread a connection watches into batches of at most 4 MiB, sent a window apart: 250 ms through the hub (4 frames/s/thread), 8 ms over a direct socket, where another frame or a full page takes them along sooner.

use std::collections::VecDeque;
use std::pin::Pin;
use std::time::Duration;

use tokio::time::{Instant, Sleep, sleep_until};

use super::COALESCE_WINDOW;
use crate::protocol::Frame;
use crate::server::PAGE_BYTES;
use crate::session::Note;
use crate::store::Event;

/// Total buffered bytes cap per tunnel (4 * PAGE_BYTES = 16 MiB, matching 1 s max uplink throughput).
pub(crate) const MAX_COALESCE_BYTES: usize = 4 * PAGE_BYTES;
/// Room a batch keeps for its envelope around the events: the longest names a thread can have take 334 bytes.
const ENVELOPE: usize = 512;
/// Half a frame of the app: events 60 times a second, however uneven, seldom wait at all.
const DIRECT_WINDOW: Duration = Duration::from_millis(8);

#[derive(Debug)]
pub(crate) enum PushError {
    Overflow { bytes: usize, limit: usize },
    Encode(serde_json::Error),
}

pub(crate) struct EventCoalescer {
    window: Duration,
    /// Over a direct socket an event after a quiet window goes at once, and every other frame and a full page send what is queued first. Through the hub other frames pass the queued events.
    direct: bool,
    ready: VecDeque<PendingEvents>,
    pending: Option<PendingEvents>,
    total_bytes: usize,
    flush_at: Option<Pin<Box<Sleep>>>,
    last_flush: Option<Instant>,
}

struct PendingEvents {
    session: String,
    thread: String,
    events: Vec<Event>,
    bytes: usize,
}

impl PendingEvents {
    fn into_frame(mut self) -> (String, String, Frame) {
        let (session, thread) = (self.session.clone(), self.thread.clone());
        let frame = if self.events.len() == 1 {
            Frame::Event { session: self.session, thread: self.thread, event: self.events.pop().expect("len 1") }
        } else {
            Frame::Events { session: self.session, thread: self.thread, events: self.events }
        };
        (session, thread, frame)
    }
}

impl EventCoalescer {
    /// For a socket to the app itself, on this computer or over Tailscale.
    pub(crate) fn direct() -> Self {
        Self::new(DIRECT_WINDOW, true)
    }

    /// For a tunnel through the hub.
    pub(crate) fn uplink() -> Self {
        Self::new(COALESCE_WINDOW, false)
    }

    fn new(window: Duration, direct: bool) -> Self {
        Self { window, direct, ready: VecDeque::new(), pending: None, total_bytes: 0, flush_at: None, last_flush: None }
    }

    pub(crate) fn clear(&mut self) {
        self.ready.clear();
        self.pending = None;
        self.total_bytes = 0;
        self.flush_at = None;
    }

    pub(crate) fn retain_watch(&mut self, watch: Option<&(String, String)>) {
        let matches = |p: &PendingEvents| matches!(watch, Some((s, t)) if *s == p.session && *t == p.thread);
        if self.ready.front().is_some_and(|p| !matches(p)) || self.pending.as_ref().is_some_and(|p| !matches(p)) {
            self.clear();
        }
    }

    pub(crate) fn armed(&self) -> bool {
        self.flush_at.is_some()
    }

    pub(crate) fn has_pending(&self) -> bool {
        !self.ready.is_empty() || self.pending.is_some()
    }

    pub(crate) async fn wait_flush(&mut self) {
        match self.flush_at.as_mut() {
            Some(timer) => timer.as_mut().await,
            None => std::future::pending().await,
        }
    }

    fn arm(&mut self, now: Instant) {
        if self.flush_at.is_some() || !self.has_pending() {
            return;
        }
        let due = match self.last_flush {
            Some(prev) if prev + self.window > now => prev + self.window,
            _ => now + self.window,
        };
        self.flush_at = Some(Box::pin(sleep_until(due)));
    }

    pub(crate) fn flush(&mut self) -> Option<(String, String, Frame)> {
        self.flush_at = None;
        let next = self.ready.pop_front().or_else(|| self.pending.take())?;
        self.total_bytes = self.total_bytes.saturating_sub(next.bytes);
        let now = Instant::now();
        self.last_flush = Some(now);
        self.arm(now);
        Some(next.into_frame())
    }

    /// Re-anchors pacing after the uplink wire send completes so backpressure recovery cannot burst.
    pub(crate) fn mark_sent(&mut self, at: Instant) {
        self.last_flush = Some(at);
        if self.has_pending() {
            self.flush_at = Some(Box::pin(sleep_until(at + self.window)));
        }
    }

    /// Over a direct socket, puts the queued events in `out`.
    fn drain(&mut self, out: &mut Vec<Frame>) {
        while self.direct && let Some((_, _, events)) = self.flush() {
            out.push(events);
        }
    }

    /// Every frame but events goes through here: over a direct socket, behind the events queued before it.
    pub(crate) fn send(&mut self, frame: Frame, out: &mut Vec<Frame>) {
        self.drain(out);
        out.push(frame);
    }

    /// Puts a direct socket's batch that is already due in `out`; whether there was one.
    pub(crate) fn drain_due(&mut self, out: &mut Vec<Frame>) -> bool {
        let due = self.direct && self.flush_at.as_ref().is_some_and(|timer| timer.deadline() <= Instant::now());
        if due {
            self.drain(out);
        }
        due
    }

    pub(crate) fn push(&mut self, note: Note, watch: Option<&(String, String)>, out: &mut Vec<Frame>) -> Result<(), PushError> {
        self.push_at(Instant::now(), note, watch, out)
    }

    /// `now` is when the note came: encoding a large event takes a while, which counts into its window.
    fn push_at(&mut self, now: Instant, note: Note, watch: Option<&(String, String)>, out: &mut Vec<Frame>) -> Result<(), PushError> {
        match note {
            Note::Session { id, meta } => {
                self.send(Frame::Session { id, session: meta }, out);
                Ok(())
            }
            Note::Automations(automations) => {
                self.send(Frame::Automations { automations }, out);
                Ok(())
            }
            Note::Halted(halted) => {
                self.send(Frame::Halted { halted }, out);
                Ok(())
            }
            Note::Deploy(deploy) => {
                self.send(Frame::Deploy { deploy }, out);
                Ok(())
            }
            Note::Event { session, thread, event } => {
                if !matches!(watch, Some((s, t)) if *s == session && *t == thread) {
                    return Ok(());
                }
                if self.ready.front().is_some_and(|p| p.session != session || p.thread != thread)
                    || self.pending.as_ref().is_some_and(|p| p.session != session || p.thread != thread)
                {
                    self.clear();
                }
                if self.direct && self.pending.is_none() && self.last_flush.is_none_or(|prev| prev + self.window <= now) {
                    self.last_flush = Some(now);
                    out.push(Frame::Event { session, thread, event: *event });
                    return Ok(());
                }
                let ev_bytes = serde_json::to_vec(&event).map_err(PushError::Encode)?.len() + 1;
                let split = self.pending.as_ref().is_some_and(|p| !p.events.is_empty() && p.bytes + ev_bytes > PAGE_BYTES);
                let added = if split || self.pending.is_none() { ENVELOPE + ev_bytes } else { ev_bytes };
                if self.total_bytes + added > MAX_COALESCE_BYTES {
                    return Err(PushError::Overflow { bytes: self.total_bytes + added, limit: MAX_COALESCE_BYTES });
                }
                if split && self.direct {
                    self.drain(out);
                } else if split && let Some(batch) = self.pending.take() {
                    self.ready.push_back(batch);
                }
                let slot = self.pending.get_or_insert_with(|| PendingEvents { session, thread, events: Vec::new(), bytes: ENVELOPE });
                slot.bytes += ev_bytes;
                slot.events.push(*event);
                self.total_bytes += added;
                self.arm(now);
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;
    use proptest::test_runner::{RngAlgorithm, TestRng, TestRunner};
    use serde_json::json;
    use tokio::time::sleep;

    use super::*;
    use crate::protocol::{ErrorKind, Failure};
    use crate::store::Kind;

    #[tokio::test]
    async fn event_coalescer_caps_bytes_and_limits_watched_thread_to_4_fps() {
        let mut coalescer = EventCoalescer::uplink();
        let watch = Some(("s1".to_owned(), "main".to_owned()));
        let mut out = Vec::new();
        let ev = |seq, text: String| Event { seq, at: 1000 + seq, kind: crate::store::Kind::Text { text } };

        // Unwatched thread produces nothing and does not arm the timer.
        coalescer.push(Note::Event { session: "s2".into(), thread: "main".into(), event: Box::new(ev(1, "x".into())) }, watch.as_ref(), &mut out).unwrap();
        assert!(out.is_empty());
        assert!(!coalescer.armed());

        // Seven 2.2 MiB events fit under 16 MiB and never bypass the timer; an 8th overflows cleanly.
        let big = "a".repeat(2_200_000);
        for seq in 1..=7u64 {
            coalescer.push(Note::Event { session: "s1".into(), thread: "main".into(), event: Box::new(ev(seq, big.clone())) }, watch.as_ref(), &mut out).unwrap();
        }
        assert!(out.is_empty(), "oversized batches must never bypass the 250ms cadence");
        let over = coalescer.push(Note::Event { session: "s1".into(), thread: "main".into(), event: Box::new(ev(8, big.clone())) }, watch.as_ref(), &mut out);
        assert!(matches!(over, Err(PushError::Overflow { .. })), "queue above 4 * PAGE_BYTES must overflow");

        let start = Instant::now();
        let mut times = Vec::new();
        let mut seqs = Vec::new();
        while coalescer.armed() {
            coalescer.wait_flush().await;
            if let Some((_, _, frame)) = coalescer.flush() {
                times.push(start.elapsed());
                match frame {
                    Frame::Event { event, .. } => seqs.push(event.seq),
                    Frame::Events { events, .. } => seqs.extend(events.iter().map(|e| e.seq)),
                    other => panic!("unexpected frame {other:?}"),
                }
            }
        }
        assert_eq!(seqs, vec![1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(coalescer.total_bytes, 0, "flushing all batches must return total_bytes to 0");
        for (i, t) in times.iter().enumerate() {
            let in_sec = times[i..].iter().take_while(|u| **u < *t + Duration::from_secs(1)).count();
            assert!(in_sec <= 4, "more than 4 frames in 1s window starting at {t:?}: {times:?}");
        }

        // Small rapid burst also coalesces strictly within <= 4 frames/s.
        let mut small_frames = 0usize;
        let mut small_seqs = Vec::new();
        let burst_start = Instant::now();
        let mut next_seq = 7u64;
        while burst_start.elapsed() < Duration::from_millis(600) {
            next_seq += 1;
            coalescer.push(Note::Event { session: "s1".into(), thread: "main".into(), event: Box::new(ev(next_seq, format!("m{next_seq}"))) }, watch.as_ref(), &mut out).unwrap();
            assert!(out.is_empty());
            tokio::select! {
                _ = coalescer.wait_flush(), if coalescer.armed() => {
                    if let Some((_, _, f)) = coalescer.flush() {
                        small_frames += 1;
                        match f {
                            Frame::Event { event, .. } => small_seqs.push(event.seq),
                            Frame::Events { events, .. } => small_seqs.extend(events.iter().map(|e| e.seq)),
                            other => panic!("unexpected frame {other:?}"),
                        }
                    }
                }
                _ = sleep(Duration::from_millis(10)) => {}
            }
        }
        if coalescer.armed() {
            coalescer.wait_flush().await;
            if let Some((_, _, f)) = coalescer.flush() {
                small_frames += 1;
                match f {
                    Frame::Event { event, .. } => small_seqs.push(event.seq),
                    Frame::Events { events, .. } => small_seqs.extend(events.iter().map(|e| e.seq)),
                    other => panic!("unexpected frame {other:?}"),
                }
            }
        }
        assert_eq!(small_seqs, (8..=next_seq).collect::<Vec<_>>());
        assert!(small_frames < (next_seq - 7) as usize);
    }

    /// As specified: how long an event may wait over a direct socket.
    const DIRECT: Duration = Duration::from_millis(8);

    #[derive(Debug, Clone, Copy)]
    enum Step {
        Event,
        /// A push of a session, a push of the machine, or an answer to a request.
        Other(u8),
        /// Another thread is watched now, or none.
        Watch(bool),
        Wait(u64),
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Item {
        Event(u64),
        Other(u64),
    }

    fn items(frame: &Frame) -> Vec<Item> {
        match frame {
            Frame::Event { event, .. } => vec![Item::Event(event.seq)],
            Frame::Events { events, .. } => events.iter().map(|e| Item::Event(e.seq)).collect(),
            Frame::Session { session, .. } => vec![Item::Other(session.as_ref().unwrap().rev)],
            Frame::Halted { halted } => vec![Item::Other(halted.as_ref().unwrap().parse().unwrap())],
            Frame::Fail { id, .. } => vec![Item::Other(*id)],
            other => panic!("unexpected frame {other:?}"),
        }
    }

    fn text(seq: u64, len: usize) -> Box<Event> {
        Box::new(Event { seq, at: 1, kind: Kind::Text { text: "a".repeat(len) } })
    }

    /// Sends as a direct connection does until `until`: what `out` holds at once, a batch when its time comes.
    async fn run(c: &mut EventCoalescer, out: &mut Vec<Frame>, sent: &mut Vec<(Instant, Frame)>, until: Instant) {
        loop {
            sent.extend(out.drain(..).map(|f| (Instant::now(), f)));
            tokio::select! {
                biased;
                _ = c.wait_flush(), if c.armed() => out.extend(c.flush().map(|(_, _, f)| f)),
                _ = sleep_until(until) => return,
            }
        }
    }

    /// What the frames sent show: several events in one, events sent at once, events sent ahead of another frame, events sent when their window ended, events dropped with their watch.
    type Met = [std::cell::Cell<usize>; 5];

    async fn joins(steps: &[Step], met: &Met) -> Result<(), TestCaseError> {
        let count = |i: usize, n: usize| met[i].set(met[i].get() + n);
        let (mut c, mut out, mut sent) = (EventCoalescer::direct(), Vec::new(), Vec::new());
        // Each item in the order it came: its watch's number, when, and what it is.
        let (mut epoch, mut watching, mut came) = (0usize, true, Vec::new());
        for step in steps {
            let (n, watch) = (came.len() as u64 + 1, watching.then(|| ("s".to_owned(), format!("t{epoch}"))));
            match step {
                Step::Event => {
                    if watching {
                        came.push((epoch, Instant::now(), Item::Event(n)));
                    }
                    let note = Note::Event { session: "s".into(), thread: format!("t{epoch}"), event: text(n, 3) };
                    c.push(note, watch.as_ref(), &mut out).unwrap();
                }
                Step::Other(kind) => {
                    came.push((epoch, Instant::now(), Item::Other(n)));
                    let meta = json!({"id": "s", "dir": "d", "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 1, "rev": n});
                    match kind {
                        0 => c.push(Note::Session { id: "s".into(), meta: Some(serde_json::from_value(meta).unwrap()) }, watch.as_ref(), &mut out).unwrap(),
                        1 => c.push(Note::Halted(Some(n.to_string())), watch.as_ref(), &mut out).unwrap(),
                        _ => c.send(Frame::Fail { id: n, error: Failure { kind: ErrorKind::BadRequest, message: String::new() } }, &mut out),
                    }
                }
                Step::Watch(on) => {
                    (epoch, watching) = (epoch + 1, *on);
                    c.retain_watch(on.then(|| ("s".to_owned(), format!("t{epoch}"))).as_ref());
                }
                Step::Wait(ms) => run(&mut c, &mut out, &mut sent, Instant::now() + Duration::from_millis(*ms)).await,
            }
            // As the connection does before it takes the next push, which on a paused clock costs no time.
            run(&mut c, &mut out, &mut sent, Instant::now()).await;
        }
        run(&mut c, &mut out, &mut sent, Instant::now() + Duration::from_secs(1)).await;

        let wire: Vec<(Instant, Item)> = sent.iter().flat_map(|(at, f)| items(f).into_iter().map(|i| (*at, i))).collect();
        let mut next = 0;
        for (i, (of, when, item)) in came.iter().enumerate() {
            let Some((at, _)) = wire.get(next).filter(|(_, got)| got == item) else {
                // Only the last events of a watch that ended may be missing.
                let last = came[i..].iter().take_while(|(e, ..)| e == of).all(|(_, _, x)| matches!(x, Item::Event(_)) && !wire.iter().any(|(_, got)| got == x));
                prop_assert!(last && *of < epoch, "{item:?} of watch {of} of {epoch} is missing or out of order: {wire:?}");
                count(4, 1);
                continue;
            };
            next += 1;
            match item {
                Item::Event(_) => prop_assert!(*at - *when <= DIRECT, "{item:?} waited {:?}", *at - *when),
                Item::Other(_) => prop_assert_eq!(at, when, "{:?} waited", item),
            }
        }
        prop_assert_eq!(next, wire.len(), "more was sent than came: {:?}", &wire[next..]);

        let mut last: Option<Instant> = None;
        for (i, (at, frame)) in sent.iter().enumerate() {
            let events = items(frame);
            let Item::Event(first) = events[0] else { continue };
            let waited = *at - came.iter().find(|(_, _, x)| *x == Item::Event(first)).unwrap().1;
            let quiet = last.is_none_or(|prev| *at - waited >= prev + DIRECT);
            let ahead = sent.get(i + 1).is_some_and(|(then, f)| then == at && matches!(items(f)[0], Item::Other(_)));
            prop_assert!(!quiet || waited.is_zero(), "an event after a quiet window waited {waited:?}");
            prop_assert!(quiet || ahead || *at == last.unwrap() + DIRECT, "a batch went {:?} after the last", *at - last.unwrap());
            count(0, usize::from(events.len() > 1));
            count(1, usize::from(quiet));
            count(2, usize::from(!quiet && ahead));
            count(3, usize::from(!quiet && !ahead));
            last = Some(*at);
        }
        Ok(())
    }

    /// I47, T215: over a direct socket, whatever the pace of events, other frames and changes of watch, what is sent is what came, in order, but for the last events of a watch that ended; other frames never wait, an event at most 8 ms and after a quiet 8 ms not at all, and a batch goes 8 ms after the last events unless another frame takes it along.
    #[test]
    fn i47_a_direct_socket_joins_events_and_keeps_every_frame_in_order() {
        let met = Met::default();
        let step = prop_oneof![
            8 => Just(Step::Event),
            2 => (0u8..3).prop_map(Step::Other),
            1 => any::<bool>().prop_map(Step::Watch),
            4 => prop_oneof![4 => 0u64..6, 1 => 6u64..40].prop_map(Step::Wait),
        ];
        let config = ProptestConfig { cases: 300, failure_persistence: None, ..ProptestConfig::default() };
        let mut runner = TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha));
        let checked = runner.run(&prop::collection::vec(step, 1..70), |steps| {
            let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
            rt.block_on(joins(&steps, &met))
        });
        checked.unwrap_or_else(|e| panic!("{e}"));
        let met = met.map(|n| n.get());
        println!("joined {}, at once {}, ahead of another frame {}, at the window's end {}, dropped with their watch {}", met[0], met[1], met[2], met[3], met[4]);
        assert!(met.iter().all(|n| *n > 0), "{met:?}");
    }

    /// I47, T215: an event that came 7.9 ms after the last ones and took until 8.2 ms to encode is due at 8 ms, so it goes at once and not a window later.
    #[tokio::test(start_paused = true)]
    async fn the_time_an_event_takes_to_encode_counts_into_its_window() {
        let (mut c, mut out) = (EventCoalescer::direct(), Vec::new());
        let watch = Some(("s".to_owned(), "main".to_owned()));
        let note = |seq| Note::Event { session: "s".into(), thread: "main".into(), event: text(seq, 1) };
        let start = Instant::now();
        c.push(note(1), watch.as_ref(), &mut out).unwrap();
        assert_eq!(out.drain(..).flat_map(|f| items(&f)).collect::<Vec<_>>(), [Item::Event(1)]);
        tokio::time::advance(Duration::from_micros(8200)).await;
        c.push_at(start + Duration::from_micros(7900), note(2), watch.as_ref(), &mut out).unwrap();
        assert!(out.is_empty() && c.armed());
        c.wait_flush().await;
        assert_eq!(items(&c.flush().unwrap().2), [Item::Event(2)]);
        assert!(start.elapsed() < Duration::from_millis(10), "it went {:?} after the first", start.elapsed());
    }

    /// T215: 40 MB of events that come at once keep a direct connection open, no more than a page of them queued, and go out whole and in order.
    #[tokio::test(start_paused = true)]
    async fn a_direct_connection_takes_any_burst() {
        let (mut c, mut out, mut sent) = (EventCoalescer::direct(), Vec::new(), Vec::new());
        let watch = Some(("s".to_owned(), "main".to_owned()));
        for seq in 1..=40 {
            c.push(Note::Event { session: "s".into(), thread: "main".into(), event: text(seq, 1_000_000) }, watch.as_ref(), &mut out).unwrap();
            assert!(c.total_bytes <= PAGE_BYTES, "{} bytes are queued", c.total_bytes);
        }
        run(&mut c, &mut out, &mut sent, Instant::now() + Duration::from_secs(1)).await;
        let wire: Vec<Item> = sent.iter().flat_map(|(_, f)| items(f)).collect();
        assert_eq!(wire, (1..=40).map(Item::Event).collect::<Vec<_>>());
    }

    /// T215: a batch filled to its last byte, of the longest names a thread can have, fits a frame.
    #[tokio::test]
    async fn a_full_batch_of_the_longest_thread_name_fits_a_frame() {
        let (session, thread) = ("f".repeat(32), "a".repeat(249));
        assert!(crate::workflow::word(&thread) && !crate::workflow::word(&format!("{thread}a")));
        let watch = Some((session.clone(), thread.clone()));
        let bare = serde_json::to_vec(&text(1, 0)).unwrap().len() + 1;
        let (mut c, mut out) = (EventCoalescer::uplink(), Vec::new());
        for (seq, len) in [(1, 1_000_000), (2, PAGE_BYTES - ENVELOPE - 1_000_000 - 2 * bare), (3, 1)] {
            c.push(Note::Event { session: session.clone(), thread: thread.clone(), event: text(seq, len) }, watch.as_ref(), &mut out).unwrap();
        }
        let (_, _, frame) = c.flush().unwrap();
        assert_eq!(items(&frame), [Item::Event(1), Item::Event(2)], "the batch is not full to its last byte");
        let bytes = serde_json::to_vec(&frame).unwrap().len();
        assert!(bytes <= PAGE_BYTES, "{bytes} bytes");
    }
}

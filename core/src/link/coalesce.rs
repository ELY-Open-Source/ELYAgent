//! Per-tunnel event coalescing into <= 4 MiB batches paced to at most 1 frame per window (4 frames/s/thread).

use std::collections::VecDeque;
use std::pin::Pin;
use std::time::Duration;

use tokio::time::{Instant, Sleep, sleep_until};

use crate::protocol::Frame;
use crate::server::{ENVELOPE, PAGE_BYTES};
use crate::session::Note;
use crate::store::Event;

/// Total buffered bytes cap per tunnel (4 * PAGE_BYTES = 16 MiB, matching 1 s max uplink throughput).
pub(crate) const MAX_COALESCE_BYTES: usize = 4 * PAGE_BYTES;

#[derive(Debug)]
pub(crate) enum PushError {
    Overflow { bytes: usize, limit: usize },
    Encode(serde_json::Error),
}

pub(crate) struct EventCoalescer {
    window: Option<Duration>,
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
    pub(crate) fn new(window: Option<Duration>) -> Self {
        Self { window, ready: VecDeque::new(), pending: None, total_bytes: 0, flush_at: None, last_flush: None }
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

    fn arm(&mut self) {
        let Some(window) = self.window else { return };
        if self.flush_at.is_some() || !self.has_pending() {
            return;
        }
        let now = Instant::now();
        let due = match self.last_flush {
            Some(prev) if prev + window > now => prev + window,
            _ => now + window,
        };
        self.flush_at = Some(Box::pin(sleep_until(due)));
    }

    pub(crate) fn flush(&mut self) -> Option<(String, String, Frame)> {
        self.flush_at = None;
        let next = self.ready.pop_front().or_else(|| self.pending.take())?;
        self.total_bytes = self.total_bytes.saturating_sub(next.bytes);
        self.last_flush = Some(Instant::now());
        if self.has_pending() {
            self.arm();
        }
        Some(next.into_frame())
    }

    /// Re-anchors pacing after the uplink wire send completes so backpressure recovery cannot burst.
    pub(crate) fn mark_sent(&mut self, at: Instant) {
        self.last_flush = Some(at);
        let Some(window) = self.window else { return };
        if self.has_pending() {
            self.flush_at = Some(Box::pin(sleep_until(at + window)));
        }
    }

    pub(crate) fn push(&mut self, note: Note, watch: Option<&(String, String)>, out: &mut Vec<Frame>) -> Result<(), PushError> {
        match note {
            Note::Session { id, meta } => {
                out.push(Frame::Session { id, session: meta });
                Ok(())
            }
            Note::Automations(automations) => {
                out.push(Frame::Automations { automations });
                Ok(())
            }
            Note::Halted(halted) => {
                out.push(Frame::Halted { halted });
                Ok(())
            }
            Note::Deploy(deploy) => {
                out.push(Frame::Deploy { deploy });
                Ok(())
            }
            Note::Event { session, thread, event } => {
                if !matches!(watch, Some((s, t)) if *s == session && *t == thread) {
                    return Ok(());
                }
                if self.window.is_none() {
                    out.push(Frame::Event { session, thread, event: *event });
                    return Ok(());
                }
                let ev_bytes = serde_json::to_vec(&event).map_err(PushError::Encode)?.len() + 1;
                if self.ready.front().is_some_and(|p| p.session != session || p.thread != thread)
                    || self.pending.as_ref().is_some_and(|p| p.session != session || p.thread != thread)
                {
                    self.clear();
                }
                let split = self.pending.as_ref().is_some_and(|p| !p.events.is_empty() && p.bytes + ev_bytes > PAGE_BYTES);
                let added = if split || self.pending.is_none() { ENVELOPE + ev_bytes } else { ev_bytes };
                if self.total_bytes + added > MAX_COALESCE_BYTES {
                    return Err(PushError::Overflow { bytes: self.total_bytes + added, limit: MAX_COALESCE_BYTES });
                }
                if split && let Some(batch) = self.pending.take() {
                    self.ready.push_back(batch);
                }
                let slot = self.pending.get_or_insert_with(|| PendingEvents { session, thread, events: Vec::new(), bytes: ENVELOPE });
                slot.bytes += ev_bytes;
                slot.events.push(*event);
                self.total_bytes += added;
                self.arm();
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::COALESCE_WINDOW;
    use tokio::time::sleep;

    #[tokio::test]
    async fn event_coalescer_caps_bytes_and_limits_watched_thread_to_4_fps() {
        let mut coalescer = EventCoalescer::new(Some(COALESCE_WINDOW));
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
}

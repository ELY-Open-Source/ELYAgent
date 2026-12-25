//! Per-connection frontend protocol loop: local WebSocket, Tailscale ingress, and Cloudflare multiplexed tunnels.

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::time::Instant;
use tracing::{debug, error, info, warn};

use super::{Core, PAGE_BYTES, Reading, Watch, failure};
use crate::link::{EventCoalescer, PushError, TunnelIn, UplinkOut};
use crate::protocol::{Call, ErrorKind, Failure, Frame, Reply, Request, ThreadRead, VERSION, cut_message, encode_frame};
use crate::session::Note;

/// Pushes held while a read runs; more means the frontend is not keeping up, as with a lagging receiver.
const HELD: usize = 4096;

pub(super) enum Peer {
    Ws(Box<WebSocket>),
    Tunnel { conn_id: String, generation: u64, rx: mpsc::Receiver<TunnelIn>, tx: mpsc::Sender<UplinkOut> },
}

enum PeerMsg {
    Text(String),
    Binary,
    Ignore,
    Closed,
    Err(String),
}

impl Peer {
    async fn send_text(&mut self, text: String) -> Result<(), String> {
        match self {
            Self::Ws(socket) => socket.send(Message::Text(text.into())).await.map_err(|e| e.to_string()),
            Self::Tunnel { conn_id, generation, tx, .. } => tx
                .send(UplinkOut::Text { conn_id: conn_id.clone(), generation: *generation, text })
                .await
                .map_err(|_| "uplink channel closed".to_owned()),
        }
    }

    async fn send_event(&mut self, thread: (String, String), text: String) -> Result<Option<oneshot::Receiver<()>>, String> {
        match self {
            Self::Ws(socket) => socket.send(Message::Text(text.into())).await.map(|()| None).map_err(|e| e.to_string()),
            Self::Tunnel { conn_id, generation, tx, .. } => {
                let (ack_tx, ack_rx) = oneshot::channel();
                tx.send(UplinkOut::Event { conn_id: conn_id.clone(), generation: *generation, thread, text, ack: ack_tx })
                    .await
                    .map(|()| Some(ack_rx))
                    .map_err(|_| "uplink channel closed".to_owned())
            }
        }
    }

    async fn recv(&mut self) -> PeerMsg {
        match self {
            Self::Ws(socket) => match socket.recv().await {
                Some(Ok(Message::Text(text))) => PeerMsg::Text(text.as_str().to_owned()),
                Some(Ok(Message::Binary(_))) => PeerMsg::Binary,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => PeerMsg::Ignore,
                Some(Ok(Message::Close(_))) | None => PeerMsg::Closed,
                Some(Err(e)) => PeerMsg::Err(e.to_string()),
            },
            Self::Tunnel { rx, .. } => match rx.recv().await {
                Some(TunnelIn::Text(text)) => PeerMsg::Text(text),
                Some(TunnelIn::Binary) => PeerMsg::Binary,
                None => PeerMsg::Closed,
            },
        }
    }
}

/// Serves one remote tunnel multiplexed over Cloudflare `/api/uplink` (non-loopback, <= 4 frames/s/thread).
pub(crate) async fn serve_tunnel(
    core: Arc<Core>,
    conn_id: String,
    generation: u64,
    rx: mpsc::Receiver<TunnelIn>,
    tx: mpsc::Sender<UplinkOut>,
) {
    let label = format!("uplink:{conn_id}");
    let notes = core.sessions.subscribe();
    run_connection(core, notes, Peer::Tunnel { conn_id: conn_id.clone(), generation, rx, tx: tx.clone() }, label, false, EventCoalescer::uplink(), None).await;
    let _ = tx.send(UplinkOut::Closed { conn_id, generation }).await;
}

/// Runs thread.read one at a time in order, since each moves the watch, and holds pushes until its reply is out; every other request runs in its own task so a slow stop holds up nothing.
pub(super) async fn connection(core: Arc<Core>, socket: WebSocket, peer: SocketAddr) {
    let notes = core.sessions.subscribe();
    run_connection(core, notes, Peer::Ws(Box::new(socket)), peer.to_string(), true, EventCoalescer::direct(), None).await;
}

/// Only session metadata changes and events for the active or previous watched thread need to be buffered during an in-flight `thread.read`.
fn relevant_while_reading(note: &Note, watch: &Watch, previous: &Watch) -> bool {
    match note {
        Note::Session { .. } | Note::Automations(_) | Note::Halted(_) | Note::Deploy(_) => true,
        Note::Event { session, thread, .. } => {
            watch.as_ref().is_some_and(|(s, t)| s == session && t == thread)
                || previous.as_ref().is_some_and(|(s, t)| s == session && t == thread)
        }
    }
}

pub(super) async fn run_connection(
    core: Arc<Core>,
    mut notes: broadcast::Receiver<Note>,
    mut peer: Peer,
    label: String,
    loopback: bool,
    mut coalescer: EventCoalescer,
    mut close_on: Option<watch::Receiver<u64>>,
) {
    info!(peer = %label, loopback, "frontend connected");
    let mut watch: Watch = None;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut out = vec![Frame::Hello { version: VERSION, halted: core.halted(), deploy: if loopback { core.deploy_state() } else { None }, skipped: core.sessions.skipped().to_vec(), skipped_more: core.sessions.skipped_more() }];
    let (mut reads, mut reading, mut held) = (VecDeque::<(u64, ThreadRead)>::new(), None::<Reading>, Vec::new());
    let mut event_in_flight: Option<oneshot::Receiver<()>> = None;
    // Its frontend asked for sessions without their slash commands.
    let mut lean = false;
    'connection: loop {
        for mut frame in out.drain(..) {
            if lean {
                frame.lean();
            }
            if close_on.as_ref().is_some_and(|rx| rx.has_changed().unwrap_or(true)) {
                info!(peer = %label, "remote link changed; closing connection");
                break 'connection;
            }
            let text = match encode_frame(&frame, PAGE_BYTES) {
                Ok(text) => text,
                Err(e) => {
                    error!(peer = %label, error = %e, "cannot encode frame; closing");
                    break 'connection;
                }
            };
            let sent = tokio::select! {
                biased;
                _ = wait_close(&mut close_on), if close_on.is_some() => {
                    info!(peer = %label, "remote link changed during send; closing connection");
                    break 'connection;
                }
                res = peer.send_text(text) => res,
            };
            if let Err(e) = sent {
                debug!(peer = %label, error = %e, "send failed");
                break 'connection;
            }
        }
        // A read just asked waits for a batch already due, which it would hold back.
        if reading.is_none() && !reads.is_empty() && coalescer.drain_due(&mut out) {
            continue;
        }
        if reading.is_none()
            && let Some((id, r)) = reads.pop_front()
        {
            if r.unwatch == Some(true) {
                if r.after.is_some() || r.before.is_some() {
                    coalescer.send(answer(id, "thread.read", Err(failure(ErrorKind::BadRequest, "thread.read unwatch does not take after or before".to_owned()))), &mut out);
                } else {
                    watch = None;
                    coalescer.clear();
                    event_in_flight = None;
                    coalescer.send(answer(id, "thread.read", Ok(Reply::ThreadRead(Vec::new()))), &mut out);
                }
                continue;
            }
            let wanted = Some((r.session.clone(), r.thread.clone()));
            match core.begin(id, r, &mut watch) {
                Ok(started) => reading = Some(started),
                Err(error) => {
                    if watch != wanted {
                        debug!(peer = %label, ?wanted, "thread.read failed for another thread; dropping the watch");
                        watch = None;
                        coalescer.clear();
                        event_in_flight = None;
                    }
                    coalescer.send(answer(id, "thread.read", Err(error)), &mut out);
                    continue;
                }
            }
        }
        tokio::select! {
            biased;
            _ = wait_close(&mut close_on), if close_on.is_some() => {
                info!(peer = %label, "remote link changed; closing connection");
                break;
            }
            message = peer.recv() => match message {
                PeerMsg::Text(text) => match parse(&text) {
                    Err((id, error)) => coalescer.send(fail(id, error), &mut out),
                    Ok(Request { id, call: Call::ThreadRead(r) }) => reads.push_back((id, r)),
                    Ok(Request { id, call: Call::SessionUpdate(u) }) => coalescer.send(answer(id, "session.update", core.update_session(u)), &mut out),
                    Ok(Request { id, call: Call::FollowupAsk(f) }) => {
                        let (answered, tx) = (core.followup(f), tx.clone());
                        tokio::spawn(async move {
                            if tx.send(answer(id, "followup.ask", answered.await)).is_err() {
                                debug!(id, "follow-up reply dropped: connection closed");
                            }
                        });
                    }
                    Ok(Request { id, mut call }) => {
                        if let Call::SessionsList(p) = &mut call {
                            lean |= p.lean;
                            p.lean = lean;
                        }
                        let (core, tx) = (core.clone(), tx.clone());
                        tokio::spawn(async move {
                            let method = call.method();
                            if tx.send(answer(id, method, core.call(call, loopback).await)).is_err() {
                                debug!(id, method, "reply dropped: connection closed");
                            }
                        });
                    }
                },
                PeerMsg::Binary => coalescer.send(Frame::Fail { id: 0, error: failure(ErrorKind::BadRequest, "frames are JSON text".to_owned()) }, &mut out),
                PeerMsg::Ignore => {}
                PeerMsg::Closed => break,
                PeerMsg::Err(e) => {
                    debug!(peer = %label, error = %e, "receive failed");
                    break;
                }
            },
            Some(frame) = rx.recv() => coalescer.send(frame, &mut out),
            done = async {
                match reading.as_mut() {
                    Some(r) => (&mut r.task).await,
                    None => std::future::pending().await,
                }
            }, if reading.is_some() => {
                let Some(Reading { id, previous, .. }) = reading.take() else { continue };
                let page = done.unwrap_or_else(|e| Err(failure(ErrorKind::Store, format!("thread read task failed: {e}"))));
                if page.is_err() && previous != watch {
                    debug!(peer = %label, wanted = ?watch, "thread.read failed for another thread; dropping the watch");
                    watch = None;
                }
                if previous != watch {
                    event_in_flight = None;
                }
                coalescer.retain_watch(watch.as_ref());
                coalescer.send(answer(id, "thread.read", page.map(Reply::ThreadRead)), &mut out);
                for note in held.drain(..) {
                    if !push_note(&mut coalescer, note, watch.as_ref(), &mut out, &label) {
                        break 'connection;
                    }
                }
            }
            _ = coalescer.wait_flush(), if coalescer.armed() && reading.is_none() && event_in_flight.is_none() => {
                if let Some((session, thread, frame)) = coalescer.flush() {
                    let text = match encode_frame(&frame, PAGE_BYTES) {
                        Ok(text) => text,
                        Err(e) => {
                            error!(peer = %label, error = %e, "cannot encode coalesced frame; closing");
                            break;
                        }
                    };
                    let sent = tokio::select! {
                        biased;
                        _ = wait_close(&mut close_on), if close_on.is_some() => {
                            info!(peer = %label, "remote link changed during event send; closing connection");
                            break;
                        }
                        res = peer.send_event((session, thread), text) => res,
                    };
                    match sent {
                        Ok(ack) => event_in_flight = ack,
                        Err(e) => {
                            debug!(peer = %label, error = %e, "coalesced event send failed");
                            break;
                        }
                    }
                }
            }
            ack = async {
                match event_in_flight.as_mut() {
                    Some(rx) => rx.await,
                    None => std::future::pending().await,
                }
            }, if event_in_flight.is_some() => {
                event_in_flight = None;
                if ack.is_ok() {
                    coalescer.mark_sent(Instant::now());
                }
            }
            note = notes.recv() => match note {
                Ok(Note::Deploy(_)) if !loopback => continue,
                Ok(note) => match reading.as_ref() {
                    Some(cur) => {
                        if !relevant_while_reading(&note, &watch, &cur.previous) {
                            continue;
                        }
                        if held.len() == HELD {
                            warn!(peer = %label, held = HELD, "pushes piled up behind a thread read; closing so the frontend reconnects and reads again");
                            break;
                        }
                        held.push(note);
                    }
                    None => {
                        if !push_note(&mut coalescer, note, watch.as_ref(), &mut out, &label) {
                            break;
                        }
                    }
                },
                Err(RecvError::Lagged(n)) => {
                    warn!(peer = %label, missed = n, "frontend fell behind the pushes; closing so it reconnects and reads again");
                    break;
                }
                Err(RecvError::Closed) => break,
            },
        }
    }
    info!(peer = %label, "frontend disconnected");
}

async fn wait_close(close_on: &mut Option<watch::Receiver<u64>>) {
    match close_on.as_mut() {
        Some(rx) => {
            let _ = rx.changed().await;
        }
        None => std::future::pending().await,
    }
}

fn push_note(coalescer: &mut EventCoalescer, note: Note, watch: Option<&(String, String)>, out: &mut Vec<Frame>, label: &str) -> bool {
    match coalescer.push(note, watch, out) {
        Ok(()) => true,
        Err(PushError::Overflow { bytes, limit }) => {
            warn!(peer = %label, bytes, limit, "coalescer queue exceeded cap; closing so the frontend reconnects and reads again");
            false
        }
        Err(PushError::Encode(e)) => {
            error!(peer = %label, error = %e, "cannot encode event for coalescer; closing");
            false
        }
    }
}

/// The request, or the id to answer and why the text is not one.
fn parse(text: &str) -> Result<Request, (u64, Failure)> {
    let value: Value = serde_json::from_str(text).map_err(|e| (0, failure(ErrorKind::BadRequest, e.to_string())))?;
    let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
    serde_json::from_value(value).map_err(|e| (id, failure(ErrorKind::BadRequest, e.to_string())))
}

fn answer(id: u64, method: &str, result: Result<Reply, Failure>) -> Frame {
    match result {
        Ok(reply) => {
            info!(id, method, "request served");
            Frame::Reply { id, reply }
        }
        Err(error) => {
            warn!(id, method, kind = ?error.kind, message = %cut_message(&error.message), "request failed");
            Frame::Fail { id, error }
        }
    }
}

fn fail(id: u64, error: Failure) -> Frame {
    warn!(id, kind = ?error.kind, message = %cut_message(&error.message), "request refused");
    Frame::Fail { id, error }
}

#[cfg(test)]
mod props;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Event, Kind};

    /// Everything logged while `run` runs on this thread.
    fn logged(run: impl FnOnce()) -> String {
        #[derive(Clone, Default)]
        struct Sink(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Sink {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().write(bytes)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let sink = Sink::default();
        let to = sink.clone();
        tracing::subscriber::with_default(tracing_subscriber::fmt().with_ansi(false).with_writer(move || to.clone()).finish(), run);
        let bytes = sink.0.lock().unwrap().clone();
        String::from_utf8(bytes).unwrap()
    }

    /// I98: the log keeps no more of a huge failure than the frame that is sent.
    #[test]
    fn a_huge_failure_is_logged_cut() {
        for (len, whole) in [(900, true), (5 << 20, false)] {
            let error = failure(ErrorKind::UnknownAgent, format!("unknown agent {}", "x".repeat(len)));
            for log in [logged(|| drop(answer(1, "agents.login", Err(error.clone())))), logged(|| drop(fail(1, error.clone())))] {
                assert!(log.contains("unknown agent xxx") && log.len() < 1500, "{} bytes", log.len());
                assert_eq!(log.contains(&error.message), whole);
            }
        }
    }

    fn ev(session: &str, thread: &str) -> Note {
        Note::Event {
            session: session.into(),
            thread: thread.into(),
            event: Box::new(Event { seq: 1, at: 1, kind: Kind::Text { text: "x".into() } }),
        }
    }

    #[test]
    fn relevant_while_reading_filters_unrelated_threads_and_keeps_session_and_watched_threads() {
        let watch = Some(("s1".into(), "main".into()));
        let prev = Some(("s0".into(), "reviewer".into()));
        assert!(relevant_while_reading(&Note::Session { id: "s2".into(), meta: None }, &watch, &prev));
        assert!(relevant_while_reading(&ev("s1", "main"), &watch, &prev));
        assert!(relevant_while_reading(&ev("s0", "reviewer"), &watch, &prev));
        assert!(!relevant_while_reading(&ev("s2", "main"), &watch, &prev));
        assert!(!relevant_while_reading(&ev("s1", "worker"), &watch, &prev));
        assert!(!relevant_while_reading(&ev("s0", "main"), &watch, &None));
    }
}

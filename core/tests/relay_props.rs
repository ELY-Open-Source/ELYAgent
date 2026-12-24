//! I45: Core's relay between the app and another machine, over when the client leaves and when the machine reads.

mod common;

use std::collections::HashMap;
use std::ffi::OsString;
use std::fmt::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::Path as UrlPath;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::routing::get;
use ely::remote::HttpRemote;
use ely::server::{Core, serve};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::oneshot;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

#[derive(Debug, Clone, Copy, PartialEq)]
struct Case {
    /// 140 frames of 256 KiB, more than the relay's 64-frame queue and the sockets hold, or 40 of 1 KiB.
    big: bool,
    /// The client stays this long after its last frame.
    stays: u64,
    /// The machine starts reading this long after that frame.
    reads: u64,
    /// The client leaves by a Close, or by dropping its socket.
    close: bool,
    /// The machine writes to the client once it has left, while the relay still holds frames for the machine.
    writes: bool,
}

/// What the machine is told once the client has sent all: when the client leaves and when to read.
type Told = (Instant, Instant);
/// The frames a machine read, as their number when each is what was sent, else what differs, and whether a Close ended them.
type Got = (Vec<Result<usize, String>>, bool);

/// Frame `i` of a client: every third is binary, and each number has a letter of its own through 26.
fn frame(i: usize, size: usize) -> (bool, String) {
    (i.is_multiple_of(3), format!("{i:04}{}", char::from(b'a' + (i % 26) as u8).to_string().repeat(size)))
}

/// A frame read: its number, or what is not as the client sent it.
fn sort(binary: bool, body: &[u8], size: usize) -> Result<usize, String> {
    let number = body.get(..4).and_then(|b| std::str::from_utf8(b).ok()?.parse().ok()).ok_or_else(|| format!("{} bytes without a number", body.len()))?;
    let (kind, sent) = frame(number, size);
    if binary != kind {
        return Err(format!("frame {number} came as {}", if binary { "binary" } else { "text" }));
    }
    if body != sent.as_bytes() { Err(format!("frame {number} came changed, {} bytes", body.len())) } else { Ok(number) }
}
/// What each machine id is served with.
type Ends = HashMap<String, (Case, oneshot::Receiver<Told>, oneshot::Sender<Got>)>;

fn cases() -> Vec<Case> {
    let mut all = Vec::new();
    // Left while it reads at once or within 5 s; stayed through a pause longer than 5 s; left more than 5 s before it reads.
    for (stays, reads) in [(0, 0), (0, 2000), (7000, 6300), (0, 6500)] {
        for big in [false, true] {
            for close in [false, true] {
                let writes: &[bool] = if big && reads > stays { &[false, true] } else { &[false] };
                all.extend(writes.iter().map(|&writes| Case { big, stays, reads, close, writes }));
            }
        }
    }
    all
}

fn size(case: Case) -> usize {
    if case.big { 256 << 10 } else { 1 << 10 }
}

async fn machine(mut ws: axum::extract::ws::WebSocket, case: Case, told: oneshot::Receiver<Told>, got: oneshot::Sender<Got>) {
    let (leaves, reads) = told.await.unwrap();
    if case.writes {
        for n in 1..=4 {
            tokio::time::sleep_until(leaves + Duration::from_millis(100 * n)).await;
            let _ = ws.send(Message::Text("early".into())).await;
        }
    }
    tokio::time::sleep_until(reads).await;
    let size = size(case);
    let mut frames = Vec::new();
    let closed = loop {
        match ws.recv().await {
            Some(Ok(Message::Text(t))) => frames.push(sort(false, t.as_bytes(), size)),
            Some(Ok(Message::Binary(b))) => frames.push(sort(true, &b, size)),
            Some(Ok(Message::Close(_))) => break true,
            Some(Ok(_)) => {}
            Some(Err(_)) | None => break false,
        }
    };
    let _ = got.send((frames, closed));
}

/// I45 (B086, B586, B654), exhaustive over how much the client sent × when it leaves and how × when the machine reads × whether it writes to the client once that is gone: a client that is there, or left less than 5 s before the machine reads, has every frame delivered in order, each of its kind and with its bytes; one that left longer ago behind more than sockets hold has a strict prefix delivered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i45_frames_already_sent_are_delivered_while_the_client_is_there_and_5_s_on() {
    let root = common::workdir("relay-props");
    let core = Core::open(&root, &root, "tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&root).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(serve(listener, core.clone()));
    let ends: Arc<Mutex<Ends>> = Arc::default();
    let taken = ends.clone();
    let app = Router::new().route("/api/m/{id}", get(move |UrlPath(id): UrlPath<String>, upgrade: WebSocketUpgrade| async move {
        let (case, told, got) = taken.lock().unwrap().remove(&id).unwrap();
        upgrade.on_upgrade(move |ws| machine(ws, case, told, got))
    }));
    let hub = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", hub.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(hub, app).await.unwrap() });
    core.set_remote(Some(Arc::new(HttpRemote::new(&url, Some("hub".into()), None).unwrap())));
    let (mut runs, late) = (Vec::new(), Arc::new(AtomicUsize::new(0)));
    assert_eq!(cases().len(), 4 * 4 + 2 * 2);
    for (n, case) in cases().into_iter().enumerate() {
        let (tell, told) = oneshot::channel();
        let (send, got) = oneshot::channel();
        ends.lock().unwrap().insert(format!("m-{n}"), (case, told, send));
        let late = late.clone();
        runs.push(tokio::spawn(async move {
            let mut req = format!("ws://127.0.0.1:{port}/api/m/m-{n}").into_client_request().unwrap();
            req.headers_mut().insert("Authorization", "Bearer tok".parse().unwrap());
            let (mut ws, _) = tokio::time::timeout(Duration::from_secs(20), tokio_tungstenite::connect_async(req)).await.unwrap_or_else(|_| panic!("{case:?}: the tunnel never opened")).unwrap();
            let (count, size) = (if case.big { 140 } else { 40 }, size(case));
            for i in 0..count {
                let (binary, body) = frame(i, size);
                let frame = if binary { WsMsg::Binary(body.into_bytes().into()) } else { WsMsg::text(body) };
                let taken = tokio::time::timeout(Duration::from_secs(20), ws.send(frame)).await.unwrap_or_else(|_| panic!("{case:?}: frame {i} was never read"));
                taken.unwrap_or_else(|e| panic!("{case:?}: cut off at frame {i}: {e}"));
            }
            let sent = Instant::now();
            let leaves = sent + Duration::from_millis(case.stays);
            tell.send((leaves, sent + Duration::from_millis(case.reads))).unwrap();
            tokio::time::sleep_until(leaves).await;
            if case.close {
                ws.send(WsMsg::Close(None)).await.unwrap_or_else(|e| panic!("{case:?}: cut off before it left: {e}"));
                tokio::spawn(async move { while let Some(Ok(_)) = ws.next().await {} });
            } else {
                drop(ws);
            }
            let (frames, closed) = tokio::time::timeout(Duration::from_secs(40), got).await.unwrap_or_else(|_| panic!("{case:?}: the machine's end never closed")).unwrap();
            assert!(frames.iter().enumerate().all(|(i, f)| *f == Ok(i)), "{case:?}: out of order or changed: {frames:?}");
            if case.big && case.stays == 0 && case.reads > 5000 {
                assert!(!frames.is_empty() && frames.len() < count && !closed, "{case:?}: got {} of {count}, closed {closed}", frames.len());
                late.fetch_add(1, Ordering::Relaxed);
            } else {
                assert_eq!(frames.len(), count, "{case:?}");
            }
        }));
    }
    for run in runs {
        run.await.unwrap();
    }
    assert_eq!(late.load(Ordering::Relaxed), 4, "clients that left more than 5 s before");
    std::fs::remove_dir_all(&root).unwrap();
}

/// Keeps what Core logs of the tunnel to `GONE`.
struct Said(Arc<Mutex<Vec<String>>>);

const GONE: &str = "m-gone";

struct Line(String);

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        write!(self.0, " {}={value:?}", field.name()).unwrap();
    }
}

impl<S: tracing::Subscriber> Layer<S> for Said {
    /// The sockets' own logs print whole frames.
    fn enabled(&self, what: &tracing::Metadata<'_>, _: Context<'_, S>) -> bool {
        what.target() == "ely::remote"
    }

    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Line(String::new());
        event.record(&mut line);
        if line.0.contains(GONE) {
            self.0.lock().unwrap().push(line.0);
        }
    }
}

/// I45 (B085): a client that left while Core did not read it, holding all it may for a machine that does not read, is found gone by a frame Core cannot write to it; the machine then still gets what the client had sent, in order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i45_a_client_found_gone_by_a_write_still_has_its_frames_delivered() {
    const SIZE: usize = 256 << 10;
    let said = Arc::new(Mutex::new(Vec::new()));
    // For every thread; the other test of this binary has other machines.
    tracing_subscriber::registry().with(Said(said.clone())).init();
    let root = common::workdir("relay-write");
    let core = Core::open(&root, &root, "tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&root).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(serve(listener, core.clone()));
    let case = Case { big: true, stays: 0, reads: 1000, close: false, writes: true };
    let (tell, told) = oneshot::channel();
    let (send, got) = oneshot::channel();
    let end = Arc::new(Mutex::new(Some((told, send))));
    let app = Router::new().route("/api/m/{id}", get(move |upgrade: WebSocketUpgrade| async move {
        let (told, got) = end.lock().unwrap().take().unwrap();
        upgrade.on_upgrade(move |ws| machine(ws, case, told, got))
    }));
    let hub = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", hub.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(hub, app).await.unwrap() });
    core.set_remote(Some(Arc::new(HttpRemote::new(&url, Some("hub".into()), None).unwrap())));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/{GONE}").into_client_request().unwrap();
    req.headers_mut().insert("Authorization", "Bearer tok".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let heard = |what: &str| said.lock().unwrap().iter().filter(|l| l.contains(what)).count();
    // What the queue and the held frames take at least; from there on one at a time, so that Core has taken each when it stops reading.
    let (least, mut sent) = (64 + (64 << 20) / SIZE, 0);
    while heard("holds the cap") == 0 {
        assert!(sent < 4000, "the relay never stopped reading");
        let (binary, body) = frame(sent, SIZE);
        let next = if binary { WsMsg::Binary(body.into_bytes().into()) } else { WsMsg::text(body) };
        tokio::time::timeout(Duration::from_secs(20), ws.send(next)).await.expect("a frame Core still reads").unwrap();
        sent += 1;
        let wait = Instant::now() + Duration::from_millis(if sent < least { 0 } else { 300 });
        while heard("holds the cap") == 0 && Instant::now() < wait {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    let leaves = Instant::now();
    tell.send((leaves, leaves + Duration::from_millis(case.reads))).unwrap();
    drop(ws);
    let (frames, _) = tokio::time::timeout(Duration::from_secs(40), got).await.expect("the machine's end closes").unwrap();
    assert!(frames.iter().enumerate().all(|(i, f)| *f == Ok(i)), "out of order or changed");
    assert_eq!(frames.len(), sent, "what the client had sent");
    // Reading on afterwards may fail too, as on macOS; the write came first.
    let failed: Vec<bool> = said.lock().unwrap().iter().filter(|l| l.contains("tunnel client") && l.contains(" failed")).map(|l| l.contains("send failed")).collect();
    assert!(failed[..] == [true] || failed[..] == [true, false], "what found the client gone: {:?}", said.lock().unwrap());
    std::fs::remove_dir_all(&root).unwrap();
}

use std::cell::Cell;
use std::ffi::OsString;
use std::time::Duration;

use proptest::prelude::*;
use proptest::test_runner::{RngAlgorithm, TestRng, TestRunner};
use serde_json::json;
use tokio::runtime::Runtime;
use tokio::task::{JoinHandle, yield_now};
use tokio::time::{Instant, advance};

use super::*;
use crate::store::{Event, Kind};

/// As specified: events of a direct connection are joined for this long.
const DIRECT: Duration = Duration::from_millis(8);

#[derive(Debug, Clone, Copy)]
enum Step {
    /// An event of the watched thread, or of another one of the session.
    Event { watched: bool },
    State,
    /// A `session.update`, whose reply shows the session.
    Update,
    Read,
    /// Watches nothing from now on, once the reads asked before are answered.
    Unwatch,
    /// Reads wait on the disk from now on, or no longer.
    Disk { busy: bool },
    Wait(u64),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Item {
    Event(u64),
    State(u64),
    /// A reply, by the id of its request.
    Update(u64),
    Read(u64),
}

/// A paused clock, one thread for the connection and one for the disk, and a Core with one session.
struct Bench {
    rt: Runtime,
    core: Arc<Core>,
    id: String,
    dir: std::path::PathBuf,
}

impl Bench {
    fn new(name: &str) -> Self {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).max_blocking_threads(1).build().unwrap();
        let (dir, id) = (crate::repo_tmp(name), format!("{:032x}", 1));
        let home = dir.join("sessions").join(&id);
        std::fs::create_dir_all(&home).unwrap();
        let line = |seq: u64, status: &str| format!("{}\n", json!({"seq": seq, "at": 1, "type": "status", "status": status}));
        std::fs::write(home.join("main.jsonl"), line(1, "running") + &line(2, "waiting")).unwrap();
        std::fs::write(home.join("session.json"), json!({"id": id, "dir": dir, "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 1, "seen": 2, "ended": 2, "turns": 1}).to_string()).unwrap();
        let core = rt.block_on(async { Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap() });
        Self { rt, core, id, dir }
    }

    fn done(self) {
        drop((self.core, self.rt));
        std::fs::remove_dir_all(self.dir).unwrap();
    }
}

/// A frame as it came: when, whether as a batch whose window ended, whether a read was under way, and what it holds.
#[derive(Debug)]
struct Sent {
    at: Instant,
    timed: bool,
    reading: bool,
    items: Vec<Item>,
}

/// The real connection loop with the coalescer given, over channels the test holds; it watches the session's main thread, and its batches are acknowledged at once.
struct Line {
    tx: mpsc::Sender<TunnelIn>,
    rx: mpsc::Receiver<UplinkOut>,
    notes: broadcast::Sender<Note>,
    session: String,
    sent: Vec<Sent>,
    /// The last request's id; reads asked and answered; what holds the disk.
    id: u64,
    reads: (usize, usize),
    disk: Option<std::sync::mpsc::Sender<()>>,
    task: JoinHandle<()>,
}

impl Line {
    async fn open(bench: &Bench, coalescer: EventCoalescer) -> Self {
        let (tx, from) = mpsc::channel(4096);
        let (to, rx) = mpsc::channel(4096);
        let notes = broadcast::Sender::new(4096);
        let peer = Peer::Tunnel { conn_id: "c".into(), generation: 1, rx: from, tx: to };
        let task = tokio::spawn(run_connection(bench.core.clone(), notes.subscribe(), peer, "test".into(), false, coalescer, None));
        let mut line = Self { tx, rx, notes, session: bench.id.clone(), sent: Vec::new(), id: 0, reads: (0, 0), disk: None, task };
        let id = line.read(json!({}));
        line.settle().await;
        assert_eq!(line.items(), [Item::Read(id)]);
        line.sent.clear();
        line
    }

    fn call(&mut self, method: &str, mut params: Value, more: Value) -> u64 {
        self.id += 1;
        params["session"] = json!(self.session);
        params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.tx.try_send(TunnelIn::Text(json!({"id": self.id, "method": method, "params": params}).to_string())).unwrap();
        self.id
    }

    fn read(&mut self, more: Value) -> u64 {
        self.reads.0 += 1;
        self.call("thread.read", json!({"thread": "main"}), more)
    }

    fn update(&mut self) -> u64 {
        self.call("session.update", json!({"title": "new"}), json!({}))
    }

    fn event(&self, seq: u64, thread: &str) {
        let event = Box::new(Event { seq, at: 1, kind: Kind::Text { text: "x".into() } });
        self.notes.send(Note::Event { session: self.session.clone(), thread: thread.into(), event }).unwrap();
    }

    fn state(&self, rev: u64) {
        let meta = json!({"id": self.session, "dir": "d", "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 1, "rev": rev});
        self.notes.send(Note::Session { id: self.session.clone(), meta: Some(serde_json::from_value(meta).unwrap()) }).unwrap();
    }

    fn hold_disk(&mut self) {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        tokio::task::spawn_blocking(move || rx.recv());
        self.disk = Some(tx);
    }

    /// Lets the connection do all it can without time passing, every read on a free disk included; a connection that ended or a read not answered within 10 s of real time fails the test.
    async fn settle(&mut self) {
        let start = std::time::Instant::now();
        loop {
            for _ in 0..64 {
                yield_now().await;
            }
            while let Ok(frame) = self.rx.try_recv() {
                self.take(frame);
            }
            if self.task.is_finished() {
                panic!("the connection ended: {:?}, after {:?}", (&mut self.task).await, self.items());
            }
            let (asked, answered) = self.reads;
            assert!(answered <= asked, "{answered} answers to {asked} reads: {:?}", self.items());
            if self.disk.is_some() || asked == answered {
                return;
            }
            assert!(start.elapsed() < Duration::from_secs(10), "{answered} answers to {asked} reads after 10 s: {:?}", self.items());
        }
    }

    fn take(&mut self, frame: UplinkOut) {
        let (text, timed) = match frame {
            UplinkOut::Text { text, .. } => (text, false),
            UplinkOut::Event { text, ack, .. } => {
                ack.send(()).unwrap();
                (text, true)
            }
            UplinkOut::Closed { .. } => panic!("closed"),
        };
        let frame: Value = serde_json::from_str(&text).unwrap();
        let reading = self.reads.0 > self.reads.1;
        let id = frame["id"].as_u64();
        let events = |events: &[Value]| {
            assert_eq!(frame["thread"], "main", "an event of a thread not watched: {frame}");
            events.iter().map(|e| Item::Event(e["seq"].as_u64().unwrap())).collect()
        };
        let items = match (frame["type"].as_str().unwrap(), frame["reply"]["method"].as_str()) {
            ("hello", _) => return,
            ("event", _) => events(&[frame["event"].clone()]),
            ("events", _) => events(frame["events"].as_array().unwrap()),
            ("session", _) => vec![Item::State(frame["session"]["rev"].as_u64().unwrap())],
            ("reply", Some("session.update")) => vec![Item::Update(id.unwrap())],
            ("reply", Some("thread.read")) => {
                self.reads.1 += 1;
                vec![Item::Read(id.unwrap())]
            }
            _ => panic!("{frame}"),
        };
        self.sent.push(Sent { at: Instant::now(), timed, reading, items });
    }

    async fn wait(&mut self, ms: u64) {
        self.settle().await;
        for _ in 0..ms {
            advance(Duration::from_millis(1)).await;
            self.settle().await;
        }
    }

    fn items(&self) -> Vec<Item> {
        self.sent.iter().flat_map(|s| s.items.clone()).collect()
    }

    async fn close(self) {
        drop(self.tx);
        self.task.await.unwrap();
    }
}

/// What the connection should send: everything in the order it was asked and came, but for what came during a read, which follows its reply.
#[derive(Default)]
struct Want {
    wire: Vec<Item>,
    held: Vec<Item>,
    reads: VecDeque<u64>,
}

impl Want {
    fn came(&mut self, item: Item) {
        if self.reads.is_empty() { self.wire.push(item) } else { self.held.push(item) }
    }

    fn disk_free(&mut self) {
        self.wire.extend(self.reads.pop_front().map(Item::Read));
        self.wire.append(&mut self.held);
        self.wire.extend(self.reads.drain(..).map(Item::Read));
    }
}

/// What the frames sent show: several events in one, events sent early ahead of a state, of an update's reply, of a read's, events sent early while a read was under way, a batch whose window ended, events that came during a read, events dropped by an unwatch.
type Met = [Cell<usize>; 8];

async fn in_order(bench: &Bench, steps: &[Step], met: &Met) -> Result<(), TestCaseError> {
    let count = |i: usize, n: usize| met[i].set(met[i].get() + n);
    let mut line = Line::open(bench, EventCoalescer::direct()).await;
    let (mut want, mut watched, mut during) = (Want::default(), true, Vec::new());
    for (n, step) in (1u64..).zip(steps) {
        match step {
            Step::Event { watched: false } => line.event(n, "helper"),
            Step::Event { watched: true } => {
                line.event(n, "main");
                if watched {
                    want.came(Item::Event(n));
                }
                if !want.reads.is_empty() {
                    during.push(Item::Event(n));
                }
            }
            Step::State => {
                line.state(n);
                want.came(Item::State(n));
            }
            Step::Update => want.wire.push(Item::Update(line.update())),
            Step::Read => {
                watched = true;
                let id = line.read(json!({}));
                if line.disk.is_some() { want.reads.push_back(id) } else { want.wire.push(Item::Read(id)) }
            }
            Step::Unwatch => {
                line.disk = None;
                line.settle().await;
                want.disk_free();
                let queued = want.wire.split_off(line.items().len());
                prop_assert!(queued.iter().all(|i| matches!(i, Item::Event(_))), "{queued:?} wait");
                count(7, queued.len());
                watched = false;
                want.wire.push(Item::Read(line.read(json!({"unwatch": true}))));
            }
            Step::Disk { busy: true } if line.disk.is_none() => line.hold_disk(),
            Step::Disk { busy: true } => {}
            Step::Disk { busy: false } => {
                line.disk = None;
                want.disk_free();
            }
            Step::Wait(ms) => line.wait(*ms).await,
        }
        line.settle().await;
    }
    line.disk = None;
    want.disk_free();
    line.wait(10).await;
    prop_assert_eq!(line.items(), want.wire);
    let mut last: Option<Instant> = None;
    for (i, sent) in line.sent.iter().enumerate() {
        if !matches!(sent.items[0], Item::Event(_)) {
            continue;
        }
        let early = !sent.timed && last.is_some_and(|prev| sent.at - prev < DIRECT);
        let ahead = |of: fn(&Item) -> bool| usize::from(early && line.sent.get(i + 1).is_some_and(|next| next.at == sent.at && of(&next.items[0])));
        count(0, usize::from(sent.items.len() > 1));
        count(1, ahead(|i| matches!(i, Item::State(_))));
        count(2, ahead(|i| matches!(i, Item::Update(_))));
        count(3, ahead(|i| matches!(i, Item::Read(_))));
        count(4, ahead(|i| !matches!(i, Item::Read(_))) * usize::from(sent.reading));
        count(5, usize::from(sent.timed));
        count(6, sent.items.iter().filter(|i| during.contains(i)).count());
        last = Some(sent.at);
    }
    line.close().await;
    Ok(())
}

/// I47, T215: a direct connection sends the events of the thread it watches, the session's states and the replies in the order they came and were asked, each once: what comes during a read follows its reply, other replies do not wait for the read, and an unwatch drops the events still queued. Events of another thread are never sent.
#[test]
fn i47_a_direct_connection_sends_everything_in_order() {
    let bench = Bench::new("conn-order");
    let met = Met::default();
    let step = prop_oneof![
        7 => prop::bool::weighted(0.9).prop_map(|watched| Step::Event { watched }),
        2 => Just(Step::State),
        2 => Just(Step::Update),
        2 => Just(Step::Read),
        1 => Just(Step::Unwatch),
        2 => any::<bool>().prop_map(|busy| Step::Disk { busy }),
        2 => (1u64..20).prop_map(Step::Wait),
    ];
    let config = ProptestConfig { cases: 80, failure_persistence: None, ..ProptestConfig::default() };
    let mut runner = TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha));
    let checked = runner.run(&prop::collection::vec(step, 1..40), |steps| bench.rt.block_on(in_order(&bench, &steps, &met)));
    bench.done();
    checked.unwrap_or_else(|e| panic!("{e}"));
    let met = met.map(|n| n.get());
    println!("joined {}, early ahead of a state {}, of an update {}, of a read {}, early during a read {}, at the window's end {}, came during a read {}, dropped {}", met[0], met[1], met[2], met[3], met[4], met[5], met[6], met[7]);
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
}

/// I47, T215: a reply that shows the session comes behind an event still queued in its window, whether or not a read is under way.
#[test]
fn i47_a_reply_comes_behind_the_events_queued() {
    let bench = Bench::new("conn-reply");
    for reading in [false, true] {
        let (items, want) = bench.rt.block_on(async {
            let mut line = Line::open(&bench, EventCoalescer::direct()).await;
            line.event(1, "main");
            line.event(2, "main");
            line.settle().await;
            assert_eq!(line.items(), [Item::Event(1)], "the second event is not queued");
            if reading {
                line.hold_disk();
                line.read(json!({}));
                line.settle().await;
            }
            let id = line.update();
            line.settle().await;
            let items = line.items();
            line.disk = None;
            line.close().await;
            (items, [Item::Event(1), Item::Event(2), Item::Update(id)])
        });
        assert_eq!(items, want, "a read under way: {reading}");
    }
    bench.done();
}

/// I47, T215: a batch already due when a read is asked goes before that read, not after it.
#[test]
fn i47_a_due_batch_does_not_wait_for_the_next_read() {
    let bench = Bench::new("conn-reads");
    let items = bench.rt.block_on(async {
        let mut line = Line::open(&bench, EventCoalescer::direct()).await;
        line.event(1, "main");
        line.event(2, "main");
        line.hold_disk();
        line.settle().await;
        line.read(json!({}));
        advance(DIRECT).await;
        line.settle().await;
        let items = line.items();
        line.disk = None;
        line.close().await;
        items
    });
    bench.done();
    assert_eq!(items, [Item::Event(1), Item::Event(2)]);
}

/// I47: through the hub a state and a reply do not wait for the events queued before them, which come when their window ends.
#[test]
fn i47_through_the_hub_other_frames_pass_the_events_queued() {
    let bench = Bench::new("conn-hub");
    let (early, all, id) = bench.rt.block_on(async {
        let mut line = Line::open(&bench, EventCoalescer::uplink()).await;
        line.event(1, "main");
        line.settle().await;
        line.state(2);
        let id = line.update();
        line.wait(249).await;
        let early = line.items();
        line.wait(1).await;
        let all = line.items();
        line.close().await;
        (early, all, id)
    });
    bench.done();
    assert!(early.len() == 2 && early.contains(&Item::State(2)) && early.contains(&Item::Update(id)), "{early:?}");
    assert_eq!(all[2..], [Item::Event(1)]);
}

//! How often a turn writes session.json and pushes its metadata, counted.

mod common;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Note, Permission, Sessions};
use ely::store::Status;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

/// Saves logged so far, by session.
static SAVES: Mutex<Option<HashMap<String, usize>>> = Mutex::new(None);
static COUNTING: Once = Once::new();

struct Saves;

#[derive(Default)]
struct Line {
    message: String,
    session: String,
}

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        match field.name() {
            "message" => self.message = format!("{value:?}"),
            "session" => self.session = format!("{value:?}"),
            _ => {}
        }
    }
}

impl<S: tracing::Subscriber> Layer<S> for Saves {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Line::default();
        event.record(&mut line);
        if line.message == "session saved" {
            *SAVES.lock().unwrap().get_or_insert_default().entry(line.session).or_default() += 1;
        }
    }
}

fn saves(id: &str) -> usize {
    SAVES.lock().unwrap().as_ref().and_then(|s| s.get(id)).copied().unwrap_or(0)
}

fn open(root: &Path, args: &[&str]) -> Arc<Sessions> {
    COUNTING.call_once(|| tracing_subscriber::registry().with(Saves).init());
    let mut settings = Settings::default();
    let command = std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params { mode: None, args: Vec::new() } }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

async fn settled(sessions: &Sessions, id: &str) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.meta(id).unwrap();
        if meta.status != Status::Running {
            return meta;
        }
        assert!(start.elapsed() < Duration::from_secs(60), "the turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// A session whose first turn, which starts the agent and names the session, is over.
async fn warm(sessions: &Arc<Sessions>, root: &Path) -> String {
    let new = New { attach: Vec::new(), dir: root.to_owned(), agent: "stub".into(), model: None, level: None, text: "one".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false };
    let id = sessions.create(new).unwrap().id;
    settled(sessions, &id).await;
    idle(sessions).await;
    id
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_outside_goal_saves_the_session_twice() {
    let root = workdir("writes-turn");
    let sessions = open(&root, &[]);
    let id = warm(&sessions, &root).await;
    let before = saves(&id);
    sessions.send(&id, "two".into(), Vec::new(), false).unwrap();
    settled(&sessions, &id).await;
    let turn = saves(&id) - before;
    sessions.delete(&id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    assert_eq!(turn, 2, "session.json writes of one turn");
}

/// The metadata pushed for one session, each with when it came.
type Seen = Arc<Mutex<Vec<(Instant, Meta)>>>;

/// Records what is pushed for `id` from now on, until the task is ended.
fn record(sessions: &Sessions, id: &str) -> (Seen, tokio::task::JoinHandle<()>) {
    let (mut notes, of, seen) = (sessions.subscribe(), id.to_owned(), Seen::default());
    let kept = seen.clone();
    let task = tokio::spawn(async move {
        while let Ok(note) = notes.recv().await {
            if let Note::Session { id, meta: Some(meta) } = note
                && id == of
            {
                kept.lock().unwrap().push((Instant::now(), *meta));
            }
        }
    });
    (seen, task)
}

/// How often usage alone is pushed at most.
const EVERY: Duration = Duration::from_secs(1);

/// 400 usage updates and an unchanged command list spread over some 4 s of one turn give at least 2 pushes of usage alone and at most one for each second it took and two more, and the last push is the session as it stands, with this turn's last usage.
#[tokio::test(flavor = "multi_thread")]
async fn usage_updates_push_the_metadata_a_few_times_not_each_time() {
    let root = workdir("writes-usage");
    let sessions = open(&root, &["--usage", "200", "--usage-gap", "10", "--commands", "100"]);
    let id = warm(&sessions, &root).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let (first, before) = (sessions.meta(&id).unwrap(), saves(&id));
    let (seen, task) = record(&sessions, &id);
    let start = Instant::now();
    sessions.send(&id, "two".into(), Vec::new(), false).unwrap();
    settled(&sessions, &id).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let (saved, listed, seen) = (saves(&id) - before, sessions.meta(&id).unwrap(), seen.lock().unwrap().clone());
    task.abort();
    sessions.delete(&id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    let rest = |meta: &Meta| Meta { context: None, rev: 0, ..meta.clone() };
    let usage: Vec<Instant> = seen.windows(2).filter(|w| rest(&w[0].1) == rest(&w[1].1)).map(|w| w[1].0).collect();
    let took = usage.last().map_or(Duration::ZERO, |last| *last - start);
    // One at once and one after each EVERY, and one to spare; late reading makes `took` longer, never the pushes more.
    let most = (took.as_secs_f64() / EVERY.as_secs_f64()) as usize + 2;
    println!("{} pushes, {} of usage alone in {took:?}, at most {most}, {saved} saves", seen.len(), usage.len());
    assert!((2..=most).contains(&usage.len()), "{} pushes of usage alone in {took:?}, not 2 to {most}", usage.len());
    assert_eq!(seen.last().map(|(_, meta)| meta), Some(&listed), "the last push is the session as it stands");
    let window = |meta: &Meta| meta.context.as_ref().map(|c| (c.used, c.size)).unwrap();
    assert_eq!(window(&first).0, 200, "the first turn's last usage");
    assert!(window(&listed).0 == 200 && window(&listed).1 > window(&first).1, "{:?} after {:?}", window(&listed), window(&first));
    assert_eq!((listed.commands.len(), saved), (100, 2), "an unchanged command list is not saved again");
}

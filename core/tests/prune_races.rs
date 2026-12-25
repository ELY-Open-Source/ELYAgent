//! I76: automation runs pruned while the user or another device changes what there is to prune.

mod common;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::automations;
use ely::protocol::{Automation, Creator, Rule, Update};
use ely::session::{New, Permission, Sessions};
use ely::store::{self, Kind, Status};
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

/// Runs past the newest 20 that are ended, read and unpinned once the last one ends.
const OLD: usize = 6;

type Change = Box<dyn FnOnce() + Send>;
/// What happens right after the next run was deleted, before the one after it is looked at.
static AFTER: Mutex<Option<Change>> = Mutex::new(None);
/// How many runs, and whether the oldest, were there as it happened.
static THERE: Mutex<Option<(usize, bool)>> = Mutex::new(None);

struct Hook;

#[derive(Default)]
struct Line(String);

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

impl<S: tracing::Subscriber> Layer<S> for Hook {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Line::default();
        event.record(&mut line);
        if line.0 == "automation run past the newest 20 deleted" {
            let change = AFTER.lock().unwrap().take();
            if let Some(change) = change {
                change();
            }
        }
    }
}

fn open(root: &Path) -> Arc<Sessions> {
    let mut settings = Settings::default();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into()], main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    Sessions::open(&root.join("data").join("sessions"), settings).unwrap()
}

async fn run(sessions: &Arc<Sessions>, dir: &Path, automation: &str) -> String {
    let new = New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, text: "go".into(), swarm: None, goal: false, permission: Permission::Auto, automation: Some((automation.to_owned(), None)), remote: false };
    let id = sessions.create(new).unwrap().id;
    let start = Instant::now();
    while sessions.meta(&id).unwrap().status == Status::Running {
        assert!(start.elapsed() < Duration::from_secs(60), "{id} never ended");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    id
}

fn update(session: &str) -> Update {
    Update { session: session.to_owned(), title: None, pinned: None, archived: None, seen: None }
}

/// What was read of a case at its end: whether the next run is pinned, whether it holds the user's words, and whether the automation is saved.
type Seen = (bool, bool, bool);

/// The runs left, oldest first, after the last of 20 + OLD runs ends and `change` happens once the oldest is deleted; then those left after all are read and one more ends; and what shows that `change` happened.
async fn left(root: &Path, change: &'static str) -> (Vec<usize>, Vec<usize>, Seen) {
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let sessions = open(root);
    let a = Automation { id: String::new(), name: "a".into(), prompt: "p".into(), dir: work.clone(), agent: "stub".into(), model: None, level: None, permission: Permission::Auto, goal: false, rule: Rule::Every { minutes: 60 }, enabled: true, creator: Creator::Person {} };
    let automation = automations::save(&root.join("data"), &jiff::tz::TimeZone::UTC, 1_797_552_000_000, a, Creator::Person {}).unwrap().0.automation.id;
    let mut ids = Vec::new();
    for _ in 0..19 + OLD {
        ids.push(run(&sessions, &work, &automation).await);
    }
    idle(&sessions).await;
    // Unread until now, so none was deleted yet.
    assert_eq!(sessions.list().len(), 19 + OLD, "{change}");
    for id in &ids {
        let ended = sessions.meta(id).unwrap().ended;
        sessions.update(Update { seen: ended, ..update(id) }).unwrap();
    }
    let (inside, handle, runs, data, of) = (Arc::downgrade(&sessions), tokio::runtime::Handle::current(), ids.clone(), root.join("data"), automation.clone());
    *AFTER.lock().unwrap() = Some(Box::new(move || {
        let sessions = inside.upgrade().unwrap();
        *THERE.lock().unwrap() = Some((sessions.list().len(), sessions.meta(&runs[0]).is_ok()));
        let delete = |id: &str| tokio::task::block_in_place(|| handle.block_on(sessions.delete(id))).unwrap();
        match change {
            "the next is pinned" => drop(sessions.update(Update { pinned: Some(true), ..update(&runs[1]) }).unwrap()),
            "the next is written in" => sessions.send(&runs[1], "more".into(), Vec::new(), false).unwrap(),
            "three newer ones are deleted" => runs[runs.len() - 3..].iter().for_each(|id| delete(id)),
            "the automation is deleted" => drop(automations::delete(&data, &jiff::tz::TimeZone::UTC, &of).unwrap()),
            _ => {}
        }
    }));
    ids.push(run(&sessions, &work, &automation).await);
    idle(&sessions).await;
    assert!(AFTER.lock().unwrap().is_none(), "{change}: no run was deleted");
    assert_eq!(THERE.lock().unwrap().take(), Some((19 + OLD, false)), "{change}: not right after the oldest went");
    let kept = |ids: &[String]| -> Vec<usize> {
        let list: Vec<String> = sessions.list().into_iter().map(|m| m.id).collect();
        ids.iter().enumerate().filter(|(_, id)| list.contains(id)).map(|(n, _)| n).collect()
    };
    let first = kept(&ids);
    for m in sessions.list() {
        sessions.update(Update { seen: m.ended, ..update(&m.id) }).unwrap();
    }
    ids.push(run(&sessions, &work, &automation).await);
    idle(&sessions).await;
    let words = |id: &str| store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap().iter().any(|e| matches!(&e.kind, Kind::User { text, .. } if text == "more"));
    let next = sessions.meta(&ids[1]).ok();
    let saved = !automations::list(&root.join("data"), &jiff::tz::TimeZone::UTC).unwrap().is_empty();
    (first, kept(&ids), (next.as_ref().is_some_and(|m| m.pinned), next.is_some() && words(&ids[1]), saved))
}

/// I76 (B617): when, after one old run was deleted, the next is pinned or written in, newer runs are deleted or the automation is, a run that may no longer be deleted stays.
#[tokio::test(flavor = "multi_thread")]
async fn i76_a_run_is_deleted_only_while_it_still_may_be() {
    tracing_subscriber::registry().with(Hook).init();
    let root = workdir("prune-races");
    let all = 20 + OLD;
    let from = |n: usize| (n..all).collect::<Vec<_>>();
    let cases = [
        ("nothing", from(OLD), (false, false, true)),
        ("the next is pinned", [vec![1], from(OLD)].concat(), (true, false, true)),
        ("the next is written in", [vec![1], from(OLD)].concat(), (false, true, true)),
        ("three newer ones are deleted", (OLD - 3..all).filter(|n| !(all - 4..all - 1).contains(n)).collect(), (false, false, true)),
        ("the automation is deleted", from(1), (false, false, false)),
    ];
    for (change, want, seen) in cases {
        let dir = root.join(change.replace(' ', "-"));
        std::fs::create_dir(&dir).unwrap();
        let start = Instant::now();
        // One more run pushes the oldest unprotected one out, unless the automation is gone.
        let goes = want.iter().copied().find(|n| *n > 1 && seen.2);
        let later: Vec<usize> = want.iter().copied().filter(|n| Some(*n) != goes).chain([all]).collect();
        assert_eq!(left(&dir, change).await, (want, later, seen), "{change}");
        println!("{change}: {:?}", start.elapsed());
    }
    std::fs::remove_dir_all(&root).unwrap();
}

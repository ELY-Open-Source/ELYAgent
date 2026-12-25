//! Messages offered to a running turn (`_session/steering`) while the agent's answers, the turns' ends and the user's other steps come in any order.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::{Attach, QueueAction};
use ely::session::{Attention, Meta, New, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Status};
use proptest::prelude::*;
use proptest::strategy::ValueTree;
use proptest::test_runner::TestRunner;
use serde_json::{Value, json};
use tokio::task::JoinHandle;

type Call = JoinHandle<Result<Meta, SessionError>>;

/// One session whose agent ends prompts and answers offers when the test says so.
struct Rig {
    root: PathBuf,
    gate: PathBuf,
    sessions: Arc<Sessions>,
    id: String,
    /// Prompts the agent got that have ended.
    ended: usize,
    offers: usize,
}

/// What names a message in these tests: its file, or its text.
fn key(text: &str, files: &[store::Attached]) -> String {
    files.first().map_or(text.to_owned(), |f| f.name.clone())
}

fn settings(gate: &Path) -> Settings {
    let mut settings = Settings::default();
    let command = [STUB, "--gate", gate.to_str().unwrap()].map(str::to_owned).to_vec();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings
}

async fn wait(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(30), "never saw {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

impl Rig {
    async fn new(name: &str) -> Self {
        Self::with(name, false, Permission::Auto).await
    }

    async fn with(name: &str, goal: bool, permission: Permission) -> Self {
        let root = workdir(name);
        let (gate, project) = (root.join("gate"), root.join("project"));
        fs::create_dir(&gate).unwrap();
        fs::create_dir(&project).unwrap();
        let sessions = Sessions::open(&root.join("sessions"), settings(&gate)).unwrap();
        let new = New { attach: Vec::new(), dir: project, agent: "stub".into(), model: None, level: None, text: "<a>".into(), swarm: None, goal, permission, automation: None, remote: false };
        let id = sessions.create(new).unwrap().id;
        let rig = Self { root, gate, sessions, id, ended: 0, offers: 0 };
        rig.settle().await;
        rig
    }

    fn meta(&self) -> Meta {
        self.sessions.list().remove(0)
    }

    fn queue(&self) -> Vec<String> {
        self.meta().queue.iter().map(|q| key(&q.text, &q.files)).collect()
    }

    fn item(&self, text: &str) -> String {
        self.meta().queue.iter().find(|q| key(&q.text, &q.files) == text).unwrap_or_else(|| panic!("{text} is not queued")).id.clone()
    }

    /// What the agent got: each prompt's text, and each message it took into one.
    fn heard(&self, how: &str) -> Vec<String> {
        let body = fs::read_to_string(self.gate.join("heard")).unwrap_or_default();
        body.lines().filter_map(|l| serde_json::from_str::<Value>(l).unwrap()[how].as_str().map(str::to_owned)).collect()
    }

    /// How often the agent got `text`, in a prompt or into one.
    fn times(&self, text: &str) -> usize {
        let shown = if text.starts_with('<') { text.to_owned() } else { format!("[link {text} ") };
        self.heard("prompt").iter().chain(&self.heard("took")).map(|t| t.matches(&shown).count()).sum()
    }

    /// The user's messages in the thread with their turns, those sent into one marked.
    fn users(&self, sessions: &Sessions) -> Vec<String> {
        let events = store::read(&sessions.thread_path(&self.id, "main").unwrap(), 0, 1000).unwrap();
        events.into_iter().filter_map(|e| if let Kind::User { text, files, turn, joined, .. } = e.kind { Some(format!("{} {}{}", key(&text, &files), turn.unwrap(), if joined { " joined" } else { "" })) } else { None }).collect()
    }

    /// Waits until the session rests or its running prompt is with the agent.
    async fn settle(&self) {
        wait("the session rest or prompt", || {
            let m = self.meta();
            m.status != Status::Running || m.retry_at.is_some() || self.heard("prompt").len() == self.ended + 1
        })
        .await;
    }

    /// Sends `look` with a file of its own, which names the message in place of its text.
    fn send_file(&self, name: &str) {
        fs::write(self.root.join("project").join(name), "x").unwrap();
        self.sessions.send(&self.id, "look".into(), vec![Attach::File { path: name.into() }], false).unwrap();
    }

    fn send(&self, text: &str) {
        self.sessions.send(&self.id, text.into(), Vec::new(), false).unwrap();
    }

    /// Offers `text`; true once the agent has the offer, false when Core refused it.
    async fn offer(&mut self, text: &str) -> (Call, bool) {
        let (sessions, id, item) = (self.sessions.clone(), self.id.clone(), self.item(text));
        let call = tokio::spawn(async move { sessions.queue(&id, &item, QueueAction::Steer, false).await });
        let asked = self.gate.join(format!("steer-{}", self.offers + 1));
        wait("the offer", || asked.exists() || call.is_finished()).await;
        let reached = asked.exists();
        self.offers += usize::from(reached);
        (call, reached)
    }

    fn answer(&self, n: usize, outcome: &str) {
        fs::write(self.gate.join(format!("answer-{n}")), outcome).unwrap();
    }

    async fn end(&mut self) {
        self.end_as("1").await;
    }

    async fn end_as(&mut self, how: &str) {
        self.ended += 1;
        fs::write(self.gate.join(format!("end-{}", self.ended)), how).unwrap();
        self.settle_after().await;
    }

    async fn stop(&mut self) {
        self.sessions.stop(&self.id).await.unwrap();
        self.ended = self.heard("prompt").len();
        self.settle_after().await;
    }

    /// `settle` once the prompt just ended is over for Core too.
    async fn settle_after(&self) {
        let ended = self.ended;
        wait("the turn's end", || {
            let events = store::read(&self.sessions.thread_path(&self.id, "main").unwrap(), 0, 1000).unwrap();
            let runs = events.iter().filter(|e| matches!(e.kind, Kind::Status { status: Status::Running, .. })).count();
            self.meta().status != Status::Running || runs > ended
        })
        .await;
        self.settle().await;
    }

    /// Opens a copy of the files as they are, then again with the thread that left and the session.json from before, as when that Core is cut off before it saves; each message sent is in the queue or the thread, once.
    async fn reopened(&self, sent: &[String], at: &Step) {
        let (from, root) = (self.root.join("sessions").join(&self.id), self.root.join("again"));
        let to = root.join(&self.id);
        fs::create_dir_all(&to).unwrap();
        fs::copy(from.join("session.json"), to.join("session.json")).unwrap();
        // The thread may have grown since; what it holds of a message not yet noted in session.json is the running Core's business.
        fs::copy(from.join("main.jsonl"), to.join("main.jsonl")).unwrap();
        for _ in 0..3 {
            {
                let core = Sessions::open(&root, settings(&self.gate)).unwrap();
                let meta = core.list().remove(0);
                let held: Vec<String> = self.users(&core).iter().map(|u| u.split(' ').next().unwrap().to_owned()).chain(meta.queue.iter().map(|q| key(&q.text, &q.files))).collect();
                for text in sent {
                    assert_eq!(held.iter().filter(|h| *h == text).count(), 1, "{text} after opening at {at:?}: {held:?}");
                }
            }
            fs::copy(from.join("session.json"), to.join("session.json")).unwrap();
        }
        fs::remove_dir_all(&root).unwrap();
    }

    /// Lets 11 seconds pass for Core's timers.
    async fn pass(&self) {
        tokio::time::pause();
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(Duration::from_secs(11)).await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        tokio::time::resume();
    }

    async fn close(self) {
        self.sessions.delete(&self.id).await.unwrap();
        idle(&self.sessions).await;
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[tokio::test]
async fn a_message_taken_as_the_turn_ends_is_not_sent_again() {
    let mut rig = Rig::new("steer-late").await;
    rig.send("<b>");
    let (call, _) = rig.offer("<b>").await;
    rig.end().await;
    let held = (rig.meta().status, rig.queue(), rig.sessions.close_if_idle());
    rig.answer(1, "injected");
    let after = call.await.unwrap().unwrap();
    rig.send("<c>");
    rig.settle().await;
    let pending = saved(&rig.root, &rig.id)["pending"].clone();
    rig.end().await;
    let (users, times) = (rig.users(&rig.sessions), rig.times("<b>"));
    rig.close().await;
    assert_eq!(held, (Status::Waiting, vec!["<b>".to_owned()], false), "it waits for the agent's answer, and Core does not quit meanwhile");
    assert_eq!((after.status, after.queue.len()), (Status::Waiting, 0));
    assert_eq!(users, ["<a> 1", "<b> 1 joined", "<c> 2"], "it belongs to the turn it was offered to");
    assert_eq!(pending, json!(["<c>"]), "and to no later one");
    assert_eq!(times, 1);
}

fn saved(root: &Path, id: &str) -> Value {
    serde_json::from_slice(&fs::read(root.join("sessions").join(id).join("session.json")).unwrap()).unwrap()
}

#[tokio::test]
async fn a_message_taken_after_a_stop_does_not_join_the_next_turn() {
    let mut rig = Rig::new("steer-stop").await;
    rig.send("<b>");
    let (call, _) = rig.offer("<b>").await;
    rig.stop().await;
    rig.send("<d>");
    rig.settle().await;
    rig.answer(1, "injected");
    call.await.unwrap().unwrap();
    let pending = saved(&rig.root, &rig.id)["pending"].clone();
    rig.end().await;
    let (users, times) = (rig.users(&rig.sessions), rig.times("<b>"));
    rig.close().await;
    assert_eq!(pending, json!(["<d>"]));
    assert_eq!(users, ["<a> 1", "<d> 2", "<b> 1 joined"]);
    assert_eq!(times, 1);
}

#[tokio::test]
async fn an_offer_never_answered_is_over_ten_seconds_after_its_turn_and_a_later_answer_changes_nothing() {
    let mut rig = Rig::new("steer-mute").await;
    rig.send("<b>");
    let (call, _) = rig.offer("<b>").await;
    rig.pass().await;
    let item = rig.item("<b>");
    let mut refused = Vec::new();
    for action in [QueueAction::Edit { text: "<x>".into() }, QueueAction::Move { to: 0 }, QueueAction::Cancel, QueueAction::Send, QueueAction::Steer] {
        refused.push(matches!(rig.sessions.queue(&rig.id, &item, action, false).await, Err(SessionError::Invalid(_))));
    }
    rig.end().await;
    let held = (call.is_finished(), rig.meta().status);
    rig.pass().await;
    call.await.unwrap().unwrap();
    rig.settle().await;
    rig.send("<c>");
    rig.answer(1, "injected");
    wait("the late answer", || rig.heard("took").len() == 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let queue = rig.queue();
    rig.end().await;
    rig.end().await;
    let users = rig.users(&rig.sessions);
    rig.close().await;
    assert_eq!(refused, [true; 5], "an offered message stays as it is, however long the turn runs");
    assert_eq!(held, (false, Status::Waiting));
    assert_eq!(queue, ["<c>"]);
    assert_eq!(users, ["<a> 1", "<b> 2", "<c> 3"]);
}

#[tokio::test]
async fn a_message_refused_after_its_turn_starts_the_next_one() {
    let mut rig = Rig::new("steer-refused-late").await;
    rig.send("<b>");
    let (call, _) = rig.offer("<b>").await;
    rig.end().await;
    rig.answer(1, "promptRequired");
    call.await.unwrap().unwrap();
    rig.settle().await;
    let prompts = rig.heard("prompt");
    rig.end().await;
    let users = rig.users(&rig.sessions);
    rig.close().await;
    assert_eq!(prompts, ["stub: <a>", "stub: <b>"]);
    assert_eq!(users, ["<a> 1", "<b> 2"]);
}

#[tokio::test]
async fn a_message_refused_after_a_stop_stays_queued() {
    let mut rig = Rig::new("steer-refused-stop").await;
    rig.send("<b>");
    let (call, _) = rig.offer("<b>").await;
    rig.stop().await;
    rig.answer(1, "promptRequired");
    let after = call.await.unwrap().unwrap();
    let (queue, times) = (rig.queue(), rig.times("<b>"));
    rig.close().await;
    assert_eq!((after.status, queue, times), (Status::Waiting, vec!["<b>".to_owned()], 0));
}

/// The runtime has one thread, so the offer is listed and the stop marked before the offer's own task runs.
#[tokio::test]
async fn an_offer_whose_turn_is_stopped_before_it_is_sent_never_reaches_the_agent() {
    let mut rig = Rig::new("steer-unsent").await;
    rig.send("<b>");
    let (sessions, item) = (rig.sessions.clone(), rig.item("<b>"));
    let mut call = Box::pin(sessions.queue(&rig.id, &item, QueueAction::Steer, false));
    let mut stop = Box::pin(sessions.stop(&rig.id));
    tokio::select! {
        biased;
        r = &mut call => panic!("settled before its task ran: {r:?}"),
        r = &mut stop => panic!("stopped at once: {r:?}"),
        () = std::future::ready(()) => {}
    }
    stop.await.unwrap();
    let kept = call.await.unwrap();
    drop(sessions);
    rig.ended = 1;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let reached = rig.gate.join("steer-1").exists();
    rig.close().await;
    assert_eq!((reached, kept.queue.len()), (false, 1));
}

/// Core died as turn 2 began, with a message of turn 1 the thread could not take before: both are written, each in its own turn.
#[tokio::test]
async fn a_message_owed_to_an_earlier_turn_does_not_stand_in_for_the_next_turns() {
    let mut rig = Rig::new("steer-owed").await;
    rig.end().await;
    let (from, to) = (rig.root.join("sessions").join(&rig.id), rig.root.join("owed").join(&rig.id));
    fs::create_dir_all(&to).unwrap();
    fs::copy(from.join("main.jsonl"), to.join("main.jsonl")).unwrap();
    let next = fs::read_to_string(from.join("main.jsonl")).unwrap().lines().count() + 1;
    let mut meta = saved(&rig.root, &rig.id);
    meta.as_object_mut().unwrap().extend(json!({"status": "running", "turns": 2, "pending": ["<d>"], "pending_seq": next, "joined": [{"item": "i", "message": "<b>", "turn": 1, "seq": next}]}).as_object().unwrap().clone());
    fs::write(to.join("session.json"), meta.to_string()).unwrap();
    let users = rig.users(&Sessions::open(&rig.root.join("owed"), settings(&rig.gate)).unwrap());
    rig.close().await;
    assert_eq!(users, ["<a> 1", "<b> 1 joined", "<d> 2"]);
}

/// Replacing the Goal during a retry wait drops the queue, but not a message the agent may have.
#[tokio::test]
async fn a_replaced_goal_keeps_a_message_the_agent_has_not_answered_for() {
    let mut rig = Rig::with("steer-goal", true, Permission::Auto).await;
    rig.send_file("b.txt");
    let (call, _) = rig.offer("b.txt").await;
    // The next turn cannot build its prompt, so Goal waits to retry it with the connection still open.
    rig.send_file("c.txt");
    fs::remove_file(rig.root.join("project/c.txt")).unwrap();
    rig.end().await;
    rig.send("<d>");
    let waiting = (rig.meta().retry_at.is_some(), rig.queue());
    rig.sessions.set_goal(&rig.id, true, true, None).unwrap();
    rig.settle().await;
    let kept = rig.queue();
    rig.answer(1, "injected");
    // The replaced turn's end closes the agent, so its answer may or may not still arrive.
    let told = call.await.unwrap();
    let (queued, users) = (rig.queue(), rig.users(&rig.sessions));
    rig.close().await;
    assert_eq!(waiting, (true, vec!["b.txt".to_owned(), "<d>".to_owned()]));
    assert_eq!(kept, ["b.txt"]);
    let joined = users.contains(&"b.txt 1 joined".to_owned());
    assert_eq!((joined, queued.contains(&"b.txt".to_owned())), (told.is_ok(), told.is_err()), "taken or still queued, never gone: {users:?} {queued:?}");
}

/// Turned off and replaced at once, the Goal's offered message is refused as the agent closes: it waits for the user, not sent as the new Goal's first.
#[tokio::test]
async fn a_goal_turned_off_then_replaced_does_not_send_its_offered_message() {
    let mut rig = Rig::with("steer-goal-off", true, Permission::Auto).await;
    rig.send_file("b.txt");
    let (call, _) = rig.offer("b.txt").await;
    rig.send_file("c.txt");
    fs::remove_file(rig.root.join("project/c.txt")).unwrap();
    rig.end().await;
    let waiting = rig.meta().retry_at.is_some();
    rig.sessions.set_goal(&rig.id, false, false, None).unwrap();
    rig.sessions.set_goal(&rig.id, true, true, None).unwrap();
    let told = call.await.unwrap();
    wait("the turn's end", || rig.meta().status != Status::Running || rig.queue().is_empty()).await;
    let (queue, times) = (rig.queue(), rig.times("b.txt"));
    rig.close().await;
    assert!(waiting && told.is_err(), "{told:?}");
    assert_eq!((queue, times), (vec!["b.txt".to_owned()], 0));
}

/// What the session waits for is the same whether the agent took the message just before its turn ended or just after.
#[tokio::test]
async fn a_message_taken_after_the_turn_leaves_what_the_turns_end_left() {
    for (how, permission, want) in [("1", Permission::Auto, Some(Attention::Done)), ("max", Permission::Auto, Some(Attention::Input)), ("1", Permission::Plan, Some(Attention::Plan)), ("stop", Permission::Auto, None), ("fail", Permission::Auto, Some(Attention::Failed))] {
        for late in [false, true] {
            let mut rig = Rig::with("steer-attention", false, permission).await;
            rig.send("<b>");
            let (call, _) = rig.offer("<b>").await;
            if !late {
                rig.answer(1, "injected");
                wait("the message taken", || rig.queue().is_empty()).await;
            }
            match how {
                "stop" => rig.stop().await,
                how => rig.end_as(how).await,
            }
            if late {
                rig.answer(1, "injected");
            }
            // A failed turn closes the connection, so its offer is refused and the message goes out next.
            let told = call.await.unwrap();
            let got = rig.meta();
            if late && how == "fail" {
                rig.settle().await;
                rig.end().await;
                assert!(told.is_err());
            } else {
                assert_eq!((got.attention, got.queue.len()), (want, 0), "{how} {permission:?}, late {late}");
            }
            rig.close().await;
        }
    }
}

/// The files as a power cut leaves them between the save of session.json and the thread's write, and just after both.
#[tokio::test]
async fn a_message_taken_before_a_power_cut_is_in_the_thread_once_and_not_queued() {
    for over in [false, true] {
        let mut rig = Rig::new("steer-cut").await;
        let home = rig.root.join("sessions").join(&rig.id);
        rig.send("<b>");
        let (call, _) = rig.offer("<b>").await;
        if over {
            rig.end().await;
        }
        rig.answer(1, "injected");
        call.await.unwrap().unwrap();
        let lines = fs::read_to_string(home.join("main.jsonl")).unwrap();
        let without: String = lines.lines().filter(|l| !l.contains("<b>")).map(|l| format!("{l}\n")).collect();
        assert_ne!(lines, without);
        let mut seen = Vec::new();
        for (n, thread) in [without, lines].into_iter().enumerate() {
            let to = rig.root.join(format!("cut{n}"));
            fs::create_dir_all(to.join(&rig.id)).unwrap();
            fs::copy(home.join("session.json"), to.join(&rig.id).join("session.json")).unwrap();
            fs::write(to.join(&rig.id).join("main.jsonl"), thread).unwrap();
            for _ in 0..2 {
                let core = Sessions::open(&to, settings(&rig.gate)).unwrap();
                seen.push((core.list()[0].queue.len(), rig.users(&core)));
            }
        }
        rig.close().await;
        for s in seen {
            assert_eq!(s, (0, vec!["<a> 1".to_owned(), "<b> 1 joined".to_owned()]), "turn over: {over}");
        }
    }
}

#[tokio::test]
async fn a_taken_message_that_cannot_be_saved_is_reported_and_not_sent_again() {
    let mut rig = Rig::new("steer-unsaved").await;
    let path = rig.root.join("sessions").join(&rig.id).join("session.json");
    rig.send("<b>");
    let (call, _) = rig.offer("<b>").await;
    let kept = fs::read(&path).unwrap();
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    rig.answer(1, "injected");
    let told = call.await.unwrap();
    let (queue, users) = (rig.queue(), rig.users(&rig.sessions));
    fs::remove_dir(&path).unwrap();
    fs::write(&path, kept).unwrap();
    rig.end().await;
    let times = rig.times("<b>");
    rig.close().await;
    assert!(matches!(told, Err(SessionError::Store(_))), "{told:?}");
    assert_eq!((queue.len(), users.last().map(String::as_str)), (0, Some("<b> 1 joined")));
    assert_eq!(times, 1);
}

#[derive(Debug, Clone)]
enum Step {
    Send,
    Offer(usize),
    Answer(usize, bool),
    End,
    Stop,
    Pass,
    Reopen,
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => Just(Step::Send),
        4 => (0..4usize).prop_map(Step::Offer),
        3 => (0..4usize, prop::bool::weighted(0.7)).prop_map(|(k, taken)| Step::Answer(k, taken)),
        3 => Just(Step::End),
        1 => Just(Step::Stop),
        1 => Just(Step::Pass),
        2 => Just(Step::Reopen),
    ]
}

struct Out {
    n: usize,
    text: String,
    /// The prompt it was offered to.
    prompt: usize,
    call: Call,
}

/// Answers one offer; counts what the answer met, and returns the text of a message the agent took after Core had given the offer up.
async fn answer(rig: &Rig, out: Out, taken: bool, met: &mut [usize; 7]) -> Option<String> {
    let given_up = out.call.is_finished();
    let running = rig.meta().status == Status::Running;
    rig.answer(out.n, if taken { "injected" } else { "failed" });
    if given_up {
        wait("the late answer", || !taken || rig.heard("took").iter().any(|t| t.contains(out.text.as_str()))).await;
        met[4] += usize::from(taken);
        return taken.then_some(out.text);
    }
    match (taken, out.prompt > rig.ended, running) {
        (true, true, _) => met[0] += 1,
        (true, false, false) => met[1] += 1,
        (true, false, true) => met[2] += 1,
        (false, false, false) => met[3] += 1,
        _ => {}
    }
    out.call.await.unwrap().unwrap();
    rig.settle().await;
    None
}

/// In any order of steps each message reaches the agent exactly once and is in the thread once; only one the agent takes after its offer was given up, 10 seconds past the turn, reaches it twice.
#[test]
fn a_message_reaches_the_agent_once_in_any_order() {
    let mut runner = TestRunner::deterministic();
    let met = std::cell::Cell::new([0usize; 7]);
    for case in 0..64 {
        let steps = prop::collection::vec(step(), 6..24).new_tree(&mut runner).unwrap().current();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let mut rig = Rig::new("steer-any").await;
            let (mut sent, mut outs, mut twice, mut counts) = (vec!["<a>".to_owned()], Vec::<Out>::new(), Vec::new(), met.get());
            for step in &steps {
                match step {
                    Step::Send => {
                        // Every other message has the same text and a file of its own.
                        let text = if sent.len() % 2 == 0 { format!("<{}>", sent.len()) } else { format!("f{}.txt", sent.len()) };
                        if text.starts_with('<') { rig.send(&text) } else { rig.send_file(&text) }
                        sent.push(text);
                        rig.settle().await;
                    }
                    Step::Offer(k) => {
                        let queue = rig.queue();
                        if queue.is_empty() {
                            continue;
                        }
                        let text = &queue[*k % queue.len()];
                        let (call, reached) = rig.offer(text).await;
                        if reached {
                            outs.push(Out { n: rig.offers, text: text.clone(), prompt: rig.ended + 1, call });
                        } else {
                            assert!(matches!(call.await.unwrap(), Err(SessionError::Invalid(_))));
                        }
                    }
                    Step::Answer(k, taken) if !outs.is_empty() => {
                        let out = outs.remove(*k % outs.len());
                        twice.extend(answer(&rig, out, *taken, &mut counts).await);
                    }
                    Step::Answer(..) => {}
                    Step::End if rig.meta().status == Status::Running => rig.end().await,
                    Step::Stop if rig.meta().status == Status::Running => rig.stop().await,
                    Step::End | Step::Stop => {}
                    Step::Reopen => {
                        rig.reopened(&sent, step).await;
                        counts[6] += usize::from(!saved(&rig.root, &rig.id)["joined"].is_null());
                    }
                    Step::Pass => {
                        let due: Vec<&Out> = outs.iter().filter(|o| o.prompt <= rig.ended && !o.call.is_finished()).collect();
                        rig.pass().await;
                        for out in due {
                            wait("the offer given up", || out.call.is_finished()).await;
                            counts[5] += 1;
                        }
                        rig.settle().await;
                    }
                }
            }
            for (i, out) in outs.into_iter().enumerate() {
                twice.extend(answer(&rig, out, i % 2 == 0, &mut counts).await);
            }
            loop {
                rig.settle().await;
                if rig.meta().status == Status::Running {
                    rig.end().await;
                } else if let Some(q) = rig.meta().queue.first() {
                    rig.sessions.queue(&rig.id, &q.id, QueueAction::Send, false).await.unwrap();
                } else {
                    break;
                }
            }
            met.set(counts);
            let users = rig.users(&rig.sessions);
            for text in &sent {
                let want = 1 + usize::from(twice.contains(text));
                assert_eq!(rig.times(text), want, "case {case}, {text} at the agent: {steps:?}");
                assert_eq!(users.iter().filter(|u| u.split(' ').next() == Some(text)).count(), 1, "case {case}, {text} in the thread {users:?}: {steps:?}");
            }
            rig.close().await;
        });
    }
    let names = ["taken while its turn runs", "taken after it with none running", "taken while a later turn runs", "refused after it", "taken after it was given up", "given up", "opened with a taken message noted"];
    for (name, n) in names.iter().zip(met.get()) {
        println!("{name}: {n}");
        assert!(n > 0, "never met: {name}");
    }
}

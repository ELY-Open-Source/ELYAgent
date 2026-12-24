//! I16: which prompts tell the agent about its Swarm, by how the turn that did so ended.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::Role;
use ely::session::{Meta, New, Permission, Sessions, Swarm};
use ely::store::{Kind, Resolution, Status};
use serde_json::Value;

const WAIT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq)]
enum End {
    /// The agent answers.
    Answers,
    /// The agent ends the turn as cancelled though nobody stopped it.
    CancelsItself,
    /// The agent ends the turn at a limit of its own.
    TurnLimit,
    /// The agent refuses the prompt with an error.
    Fails,
    /// The agent's process ends during the turn.
    Dies,
    /// The user stops the turn.
    Stopped,
}

const ENDS: [End; 6] = [End::Answers, End::CancelsItself, End::TurnLimit, End::Fails, End::Dies, End::Stopped];

/// What the next prompt has to say about the Swarm.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Notice {
    Workflow,
    Changed,
    Off,
    Nothing,
}

fn notice(prompt: &str) -> Notice {
    match (prompt.contains("Available Worker roles are now"), prompt.contains("Swarm mode is disabled"), prompt.contains("PROMPT")) {
        (true, false, true) => Notice::Changed,
        (false, true, false) => Notice::Off,
        (false, false, true) => Notice::Workflow,
        (false, false, false) => Notice::Nothing,
        odd => panic!("{odd:?}: {prompt}"),
    }
}

struct Bench {
    sessions: Arc<Sessions>,
    id: String,
    root: PathBuf,
    sent: usize,
}

impl Bench {
    /// The agent whose `at`th prompt ends as `end` says.
    fn new(root: &Path, end: End, at: usize) -> Self {
        for dir in ["work", "kept"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let path = |name: &str| root.join(name).to_str().unwrap().to_owned();
        let mut command = vec![STUB.to_owned(), "--load".into(), path("kept"), "--log".into(), path("log"), "--limit-file".into(), path("limit"), "--touch".into()];
        match end {
            End::CancelsItself => command.push(format!("--cancel-on={at}")),
            End::TurnLimit => command.push(format!("--max-turn-on={at}")),
            End::Dies => command.push("--exit-on-ask=0".into()),
            End::Answers | End::Fails | End::Stopped => {}
        }
        let mut settings = Settings::default();
        let decl = Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
        Self { sessions: Sessions::open(&root.join("sessions"), settings).unwrap(), id: String::new(), root: root.to_owned(), sent: 0 }
    }

    fn meta(&self) -> Meta {
        self.sessions.list().into_iter().find(|m| m.id == self.id).unwrap()
    }

    /// Runs the next turn to `end`, the first one by creating the session with a Swarm; gives what its prompt said of the Swarm, None when the agent refused it unread.
    async fn turn(&mut self, end: End) -> Option<Notice> {
        self.sent += 1;
        let text = match end {
            End::Dies | End::Stopped => format!("m{} `touch x.txt`", self.sent),
            _ => format!("m{}", self.sent),
        };
        let limit = self.root.join("limit");
        if end == End::Fails {
            fs::write(&limit, "out of order").unwrap();
        }
        let before = self.prompts().len();
        if self.sent == 1 {
            let new = New { attach: Vec::new(), dir: self.root.join("work"), agent: "stub".into(), model: None, level: None, text, swarm: Some(swarm("first")), goal: false, permission: Permission::Ask, automation: None, remote: false };
            self.id = self.sessions.create(new).unwrap().id;
        } else {
            self.sessions.send(&self.id, text, Vec::new(), false).unwrap();
        }
        let start = Instant::now();
        while self.meta().status == Status::Running {
            if end == End::Stopped && !self.meta().permits.is_empty() {
                self.sessions.stop(&self.id).await.unwrap();
            }
            assert!(start.elapsed() < WAIT, "{end:?}: the turn never ended");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let status = self.meta().status;
        assert_eq!(status == Status::Stuck, matches!(end, End::Fails | End::Dies), "{end:?}: {status:?}");
        if end == End::Fails {
            fs::remove_file(&limit).unwrap();
        }
        let prompts = self.prompts();
        assert_eq!(prompts.len(), before + usize::from(end != End::Fails), "{end:?}: {prompts:?}");
        assert_eq!(self.ended(), Some(end), "turn {} did not end as meant", self.sent);
        prompts.get(before).map(|p| notice(p))
    }

    /// How the last turn ended, by what only that end leaves behind; None when it left the marks of none or of more than one.
    fn ended(&self) -> Option<End> {
        let events = ely::store::read(&self.sessions.thread_path(&self.id, "main").unwrap(), 0, usize::MAX).unwrap();
        let since = events.iter().rposition(|e| matches!(e.kind, Kind::User { .. })).unwrap();
        let (mut texts, mut errors, mut cancelled) = (String::new(), String::new(), false);
        for event in &events[since..] {
            match &event.kind {
                Kind::Text { text } => texts += text,
                Kind::Error { message, .. } => errors += message,
                Kind::Permission { outcome: Some(Resolution::Cancelled), .. } => cancelled = true,
                _ => {}
            }
        }
        let log = fs::read_to_string(self.root.join("log")).unwrap();
        let last = &log[log.rfind("start stub: ").max(log.rfind("limit ")).unwrap()..];
        let (refused, over) = (last.starts_with("limit "), last.contains("\nend stub: "));
        let marks = [
            (End::Answers, errors.is_empty() && !cancelled && over && texts.starts_with("stub: ") && texts.contains(&format!("m{}", self.sent))),
            (End::CancelsItself, errors.is_empty() && !cancelled && over && texts.is_empty()),
            (End::TurnLimit, errors.is_empty() && !cancelled && over && texts.starts_with("stub: max-turn-")),
            (End::Fails, errors.contains("out of order") && refused),
            (End::Dies, !errors.is_empty() && !errors.contains("out of order") && !refused && !over && texts.is_empty()),
            (End::Stopped, errors.is_empty() && cancelled && over),
        ];
        let mut fit = marks.into_iter().filter(|(_, fits)| *fits).map(|(end, _)| end);
        fit.next().filter(|_| fit.next().is_none())
    }

    /// Every prompt the agent read.
    fn prompts(&self) -> Vec<String> {
        fs::read_to_string(self.root.join("log")).unwrap_or_default().split("start stub: ").skip(1).map(str::to_owned).collect()
    }

    fn told_on_disk(&self) -> bool {
        let saved: Value = serde_json::from_slice(&fs::read(self.root.join("sessions").join(&self.id).join("session.json")).unwrap()).unwrap();
        saved["had_swarm"] == true
    }
}

fn swarm(name: &str) -> Swarm {
    Swarm { workflow: name.into(), workers: vec![Role { name: "helper".into(), agent: "stub".into(), model: None, level: None }], prompt: format!("PROMPT {name}\n") }
}

/// One case: the notice under test is in the prompt of a turn that ends as `end` says; then what the next two prompts say.
async fn kept(root: PathBuf, wanted: Notice, end: End) {
    let case = format!("{wanted:?}, {end:?}");
    let mut bench = Bench::new(&root, end, if wanted == Notice::Workflow { 1 } else { 2 });
    if wanted != Notice::Workflow {
        assert_eq!(bench.turn(End::Answers).await, Some(Notice::Workflow), "{case}: creation");
        bench.sessions.set_swarm(&bench.id, (wanted == Notice::Changed).then(|| swarm("second"))).await.unwrap();
    }
    if let Some(said) = bench.turn(end).await {
        assert_eq!(said, wanted, "{case}: the turn itself");
    }
    let again = if end == End::Answers { Notice::Nothing } else { wanted };
    assert_eq!(bench.turn(End::Answers).await, Some(again), "{case}: the next prompt");
    assert_eq!(bench.turn(End::Answers).await, Some(Notice::Nothing), "{case}: the one after an answer");
    idle(&bench.sessions).await;
}

/// One case: the first turn ends as `end` says and Swarm is then turned off: session.json says that the agent was told, and the next prompt takes it back.
async fn taken_back(root: PathBuf, end: End) {
    let mut bench = Bench::new(&root, end, 1);
    bench.turn(end).await;
    assert!(bench.told_on_disk(), "{end:?}: session.json does not say that the prompt went out");
    bench.sessions.set_swarm(&bench.id, None).await.unwrap();
    assert_eq!(bench.turn(End::Answers).await, Some(Notice::Off), "{end:?}: after turning off");
    assert_eq!(bench.turn(End::Answers).await, Some(Notice::Nothing), "{end:?}: the one after");
    idle(&bench.sessions).await;
}

/// I16 (B170): when the turn that carried a Swarm notice ends without the agent's answer, the next prompt says it again, and once it was answered no more; a Swarm turned off after such a turn is taken back once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i16_a_notice_is_repeated_until_the_agent_answers() {
    let root = workdir("swarm-notices");
    let mut tasks = tokio::task::JoinSet::new();
    for end in ENDS {
        for wanted in [Notice::Workflow, Notice::Changed, Notice::Off] {
            tasks.spawn(kept(root.join(format!("{wanted:?}-{end:?}")), wanted, end));
        }
        tasks.spawn(taken_back(root.join(format!("back-{end:?}")), end));
    }
    let mut cases = 0;
    while let Some(done) = tasks.join_next().await {
        done.unwrap();
        cases += 1;
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(cases, 24);
}

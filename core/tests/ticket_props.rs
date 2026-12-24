//! I15, I16: the tickets of a live session's consults against a model, over turns, Swarm switches and deletes.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::task::Poll;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::Role;
use ely::session::{AskError, Asked, New, Permission, SessionError, Sessions, Swarm};
use ely::store::{Kind, Status};

const WAIT: Duration = Duration::from_secs(60);
const ROLES: [&str; 3] = ["alpha", "beta", "gamma"];

#[derive(Debug, Clone, Copy)]
enum Step {
    /// Consults the role; a slow Worker answers after 2 s.
    Ask(usize, bool),
    /// Waits for every open consult.
    Settle,
    /// Stops the main turn.
    End,
    /// Starts a main turn.
    Start,
    /// Switches to a workflow of the first so many roles; 0 turns Swarm off.
    Switch(usize),
    /// Starts a delete and gives it up while it stops the main turn.
    Abandon,
}

#[derive(Debug, Clone, PartialEq)]
enum State {
    Open,
    /// Read, with this reply.
    Done(String),
    Gone,
}

struct Ticket {
    id: String,
    role: usize,
    message: String,
    state: State,
    taken: bool,
}

/// How often each situation was seen to come out as the rule says.
type Seen = BTreeMap<&'static str, usize>;

struct Bench {
    sessions: Arc<Sessions>,
    id: String,
    work: PathBuf,
    running: bool,
    roles: usize,
    tickets: Vec<Ticket>,
    seen: Seen,
}

fn swarm(roles: usize, prompt: usize) -> Swarm {
    let workers = ROLES[..roles].iter().map(|name| Role { name: (*name).into(), agent: "worker".into(), model: None, level: None }).collect();
    Swarm { workflow: "wf".into(), workers, prompt: format!("prompt {prompt}\n") }
}

fn show(got: &Result<Asked, AskError>) -> String {
    match got {
        Ok(Asked::Reply(text)) => format!("the reply {text:?}"),
        Ok(Asked::Pending(text)) => format!("pending {text:?}"),
        Err(e) => format!("the error {e}"),
    }
}

impl Bench {
    fn new(root: &Path) -> Self {
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        let mut settings = Settings::default();
        for (id, args) in [("main", &["--delay", "600", "--ack"][..]), ("worker", &["--slow", "2"])] {
            let command = std::iter::once(&STUB).chain(args).map(|a| (*a).to_owned()).collect();
            let decl = Decl { id: id.into(), name: id.into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() };
            settings.add_custom(decl.clone()).unwrap();
            settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
            settings.set_agent(id, true, &[Found { id: id.into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
        }
        let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
        let id = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "main".into(), model: None, level: None, text: "go".into(), swarm: Some(swarm(2, 0)), goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
        Self { sessions, id, work, running: true, roles: 2, tickets: Vec::new(), seen: Seen::new() }
    }

    fn saw(&mut self, what: &'static str) {
        *self.seen.entry(what).or_insert(0) += 1;
    }

    async fn read(&self, n: usize, limit: Duration) -> Result<Asked, AskError> {
        self.sessions.wait(&self.tickets[n].id, limit).await
    }

    /// Whether ticket `n` can have had its answer before the last main turn ended: a role answers in the order asked and each consult is recorded just before its ticket has the answer, so that takes one recorded consult for it and for each of the role before it.
    fn recorded(&self, n: usize) -> bool {
        let role = self.tickets[n].role;
        let events = ely::store::read(&self.sessions.thread_path(&self.id, "main").unwrap(), 0, usize::MAX).unwrap();
        let end = events.iter().rposition(|e| matches!(e.kind, Kind::Status { status, .. } if status != Status::Running)).unwrap_or(0);
        let consults = events[..end].iter().filter(|e| matches!(&e.kind, Kind::Consult { role: r, .. } if r == ROLES[role])).count();
        consults > self.tickets[..n].iter().filter(|t| t.role == role && t.taken).count()
    }

    /// Whether the Worker was given the message of ticket `n`.
    fn told(&self, n: usize) -> bool {
        let thread = ely::store::read(&self.sessions.thread_path(&self.id, ROLES[self.tickets[n].role]).unwrap(), 0, usize::MAX).unwrap();
        thread.iter().any(|e| matches!(&e.kind, Kind::User { text, .. } if text.contains(&self.tickets[n].message)))
    }

    /// The open tickets of `role` still without an answer, oldest first.
    async fn unanswered(&self, role: usize) -> Vec<usize> {
        let mut left = Vec::new();
        for n in 0..self.tickets.len() {
            if self.tickets[n].role == role && self.tickets[n].state == State::Open && matches!(self.read(n, Duration::ZERO).await, Ok(Asked::Pending(_))) {
                left.push(n);
            }
        }
        left
    }

    /// Waits until the main agent answered `--ack` to the last prompt.
    async fn prompted(&self, at: &str) {
        let start = Instant::now();
        loop {
            let events = ely::store::read(&self.sessions.thread_path(&self.id, "main").unwrap(), 0, usize::MAX).unwrap();
            if events.iter().rev().take_while(|e| !matches!(e.kind, Kind::User { .. })).any(|e| matches!(&e.kind, Kind::Text { text } if text == "stub: started")) {
                return;
            }
            assert!(start.elapsed() < WAIT, "{at}: the main agent never took its prompt");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// The main turn is over: finished consults lost their tickets, open ones did not.
    async fn turn_over(&mut self, at: &str, kept: &'static str) {
        self.running = false;
        for n in 0..self.tickets.len() {
            match self.tickets[n].state {
                State::Done(_) => {
                    assert!(matches!(self.read(n, Duration::ZERO).await, Err(AskError::NoTicket(_))), "{at}: a finished consult outlives the turn");
                    self.tickets[n].state = State::Gone;
                    self.saw("a read consult's ticket ends with the turn");
                }
                State::Open => match self.read(n, Duration::ZERO).await {
                    // Its answer, if it has one, may have come after the turn ended, even when its consult was recorded before.
                    Ok(got) => {
                        // Not given to its Worker even now, so it was in the queue as the turn ended.
                        let queued = matches!(got, Asked::Pending(_)) && !self.told(n);
                        self.saw(if queued { "a queued consult outlives the turn" } else { kept });
                    }
                    // It may have finished just before the turn did.
                    Err(AskError::NoTicket(_)) if self.recorded(n) => self.tickets[n].state = State::Gone,
                    Err(e) => panic!("{at}: an open consult was lost: {e}"),
                },
                State::Gone => {}
            }
        }
    }

    /// Reads the open consults, waiting up to `limit` for each; without a wait those that have no answer yet stay open.
    async fn settle(&mut self, at: &str, limit: Duration) {
        for n in 0..self.tickets.len() {
            if self.tickets[n].state == State::Open {
                match self.read(n, limit).await {
                    Ok(Asked::Pending(_)) if limit.is_zero() => {}
                    Ok(Asked::Reply(text)) => {
                        assert!(text.contains(&self.tickets[n].message), "{at}: {text:?} answers {:?}", self.tickets[n].message);
                        self.tickets[n].state = State::Done(text);
                    }
                    other => panic!("{at}: {:?} ended with {}", self.tickets[n].message, show(&other)),
                }
            }
        }
    }

    async fn step(&mut self, n: usize, step: Step, at: &str) {
        match step {
            Step::Ask(role, slow) => {
                // So that the 2 s of a slow consult do not pass before the turn can be stopped.
                if slow && self.running {
                    self.prompted(at).await;
                }
                let (id, message) = (format!("{:032x}", self.tickets.len() + 1), format!("{}m{n}-", if slow { "SLOW " } else { "" }));
                let got = self.sessions.ask(None, &self.work, ROLES[role], &id, message.clone());
                let (fine, what) = match () {
                    _ if !self.running => (matches!(got, Err(AskError::NoSession(_))), "refused: no turn runs"),
                    _ if self.roles == 0 => (matches!(got, Err(AskError::NotSwarm(_))), "refused: no Swarm"),
                    _ if role >= self.roles => (matches!(got, Err(AskError::NoRole(_))), "refused: no such role now"),
                    _ => (got.is_ok(), "taken"),
                };
                assert!(fine, "{at}: {got:?}, not {what}");
                let state = if got.is_ok() { State::Open } else { State::Gone };
                self.tickets.push(Ticket { id, role, message, state, taken: got.is_ok() });
                self.saw(what);
            }
            Step::Settle => self.settle(at, WAIT).await,
            Step::End if self.running => {
                // What is answered here was so while the turn ran for certain, and its ticket has to go.
                self.settle(at, Duration::ZERO).await;
                self.sessions.stop(&self.id).await.unwrap();
                // The stop is told of the end before the tickets go, both under the session lock, which this waits for.
                self.sessions.list();
                self.turn_over(at, "an open consult outlives the turn").await;
            }
            Step::Start if !self.running => {
                self.sessions.send(&self.id, format!("turn {n}"), Vec::new(), false).unwrap();
                self.running = true;
            }
            Step::Switch(roles) => {
                let to = || (roles > 0).then(|| swarm(roles, n));
                if self.running {
                    assert!(matches!(self.sessions.set_swarm(&self.id, to()).await, Err(SessionError::Running(_))), "{at}: a switch during a turn");
                    return self.saw("a switch during a turn is refused");
                }
                self.settle(at, WAIT).await;
                let start = Instant::now();
                // A Worker is busy for a moment after its reply was read.
                while let Err(e) = self.sessions.set_swarm(&self.id, to()).await {
                    assert!(matches!(e, SessionError::Running(_)) && start.elapsed() < WAIT, "{at}: {e:?}");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let on = self.roles > 0;
                self.roles = roles;
                for t in 0..self.tickets.len() {
                    if !matches!(self.tickets[t].state, State::Done(_)) {
                        continue;
                    }
                    if roles == 0 && on {
                        assert!(matches!(self.read(t, Duration::ZERO).await, Err(AskError::NoTicket(_))), "{at}: a ticket outlives its Swarm");
                        self.tickets[t].state = State::Gone;
                        self.saw("turning Swarm off drops the tickets");
                    } else {
                        assert!(matches!(self.read(t, Duration::ZERO).await, Ok(Asked::Reply(_))), "{at}: a switch lost a reply");
                        self.saw("a reply outlives a switch");
                    }
                }
            }
            Step::Abandon if self.running => {
                // Stopping a turn that has its prompt waits for the agent, so the delete cannot get past it in one poll.
                self.prompted(at).await;
                self.settle(at, Duration::ZERO).await;
                let mut stood = 0;
                // Each Worker has the oldest consult of its queue before the delete comes.
                for role in 0..ROLES.len() {
                    let start = Instant::now();
                    while let Some(&oldest) = self.unanswered(role).await.first()
                        && !self.told(oldest)
                    {
                        assert!(start.elapsed() < WAIT, "{at}: the Worker never took its oldest consult");
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
                {
                    let mut delete = std::pin::pin!(self.sessions.delete(&self.id));
                    let pending = std::future::poll_fn(|cx| Poll::Ready(delete.as_mut().poll(cx).is_pending())).await;
                    assert!(pending, "{at}: the delete ended in its first poll");
                    // Not polled again, so it cannot go on; each oldest consult ends meanwhile and its runner looks at the queue.
                    for role in 0..ROLES.len() {
                        // The oldest runs, as it has no answer; those behind it are queued, and the delete is under way.
                        let left = self.unanswered(role).await;
                        let Some((&running, queued)) = left.split_first() else { continue };
                        assert!(!matches!(self.read(running, WAIT).await, Ok(Asked::Pending(_))), "{at}: a consult stood still");
                        // Far longer than a runner takes from one consult to the next.
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        for &n in queued {
                            assert!(!self.told(n) && matches!(self.read(n, Duration::ZERO).await, Ok(Asked::Pending(_))), "{at}: {:?} left the queue during a delete", self.tickets[n].message);
                            stood += 1;
                        }
                    }
                }
                let start = Instant::now();
                loop {
                    let listed = self.sessions.list().into_iter().find(|m| m.id == self.id);
                    if listed.unwrap_or_else(|| panic!("{at}: the given up delete went through")).status != Status::Running {
                        break;
                    }
                    assert!(start.elapsed() < WAIT, "{at}: the turn never ended");
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                for _ in 0..stood {
                    self.saw("a queue stands still during a delete");
                }
                self.turn_over(at, "an open consult outlives a given up delete").await;
            }
            Step::End | Step::Start | Step::Abandon => {}
        }
    }

    /// Every ticket reads as the model says.
    async fn check(&mut self, at: &str) {
        for n in 0..self.tickets.len() {
            let got = self.read(n, Duration::ZERO).await;
            match (&self.tickets[n].state, &got) {
                (State::Open, Ok(_)) => {}
                (State::Done(text), Ok(Asked::Reply(again))) if again == text => self.saw("a reply reads the same again"),
                (State::Gone, Err(AskError::NoTicket(_))) => {}
                (state, _) => panic!("{at}: ticket {n} is {state:?} but reads {}", show(&got)),
            }
        }
    }
}

async fn follow(root: PathBuf, steps: Vec<Step>) -> Seen {
    let mut bench = Bench::new(&root);
    for (n, step) in steps.iter().enumerate() {
        let at = format!("step {n} of {steps:?}");
        bench.step(n, *step, &at).await;
        bench.check(&at).await;
    }
    let left = bench.tickets.iter().filter(|t| t.state != State::Gone).count();
    bench.sessions.delete(&bench.id).await.unwrap();
    for n in 0..bench.tickets.len() {
        assert!(matches!(bench.read(n, Duration::ZERO).await, Err(AskError::NoTicket(_))), "{steps:?}: ticket {n} outlives its session");
    }
    for _ in 0..left {
        bench.saw("a delete drops the tickets");
    }
    let Bench { sessions, seen, .. } = bench;
    idle(&sessions).await;
    seen
}

/// I15, I16: a consult's reply reads the same again until the main turn ends (B041); its ticket goes with that turn or with its session (B042) and stays through a Swarm switch (B442); while a delete is under way no consult leaves the queue, and after one given up they are answered (B043).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i15_tickets_live_as_the_model_says() {
    use Step::{Abandon, Ask, End, Settle, Start, Switch};
    let mut runs = vec![
        vec![Ask(0, false), Settle, Switch(1), End, Ask(0, false), Start, Ask(1, true), End, Settle, Start, End],
        vec![Ask(0, true), Ask(0, true), Ask(1, true), Abandon, Settle, Start, Ask(0, false), Settle],
        vec![Ask(0, true), Ask(0, false), End, Switch(1), Switch(3), Switch(0), Start, Ask(0, false), End, Switch(1), Start, Ask(1, false), Ask(0, false), Settle],
        vec![Ask(0, true), Ask(1, true), Ask(1, true)],
    ];
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut pick = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    for _ in 0..12 {
        runs.push((0..10).map(|_| match pick(12) {
            0..5 => Ask(pick(3), pick(2) == 0),
            5 => Settle,
            6 | 7 => End,
            8 | 9 => Start,
            10 => Switch(pick(4)),
            _ => Abandon,
        }).collect());
    }
    let root = workdir("ticket-props");
    let tasks: Vec<_> = runs.into_iter().enumerate().map(|(n, steps)| tokio::spawn(follow(root.join(n.to_string()), steps))).collect();
    let mut seen = Seen::new();
    for task in tasks {
        for (what, n) in task.await.unwrap() {
            *seen.entry(what).or_insert(0) += n;
        }
    }
    fs::remove_dir_all(&root).unwrap();
    for what in [
        "taken", "refused: no turn runs", "refused: no Swarm", "refused: no such role now", "a reply reads the same again", "a read consult's ticket ends with the turn", "an open consult outlives the turn",
        "a queued consult outlives the turn", "an open consult outlives a given up delete", "a queue stands still during a delete", "a switch during a turn is refused", "a reply outlives a switch", "turning Swarm off drops the tickets", "a delete drops the tickets",
    ] {
        assert!(seen.contains_key(what), "never seen: {what}; {seen:#?}");
    }
}

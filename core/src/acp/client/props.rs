use std::ffi::OsStr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::{
    ConfigOptionUpdate, ContentBlock, ContentChunk, CurrentModeUpdate, SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOption, SessionNotification, SessionUpdate, TextContent, UsageUpdate,
};
use proptest::collection::vec;
use proptest::prelude::*;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

use super::launch::{is_npx, prepend_path, spawn};
use super::routing::{adopt, advance, hold, notify, permit, unlocked, usable};
use super::{Asks, Claim, Modes, Pending, Policy, Routes, Sink, Sinks, Stage, Switch, Via, Worker, lock};
use crate::acp::event::{self, AcpError, Event};

/// One PATH entry as I32 counts it: trailing separators dropped except a root's, ASCII case ignored on Windows and macOS, `/` and `\` alike on Windows.
fn same(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        let (s, sep) = if cfg!(windows) { (s.replace('/', "\\"), '\\') } else { (s.to_owned(), '/') };
        let t = s.trim_end_matches(sep);
        let t = if t.len() < s.len() && (t.is_empty() || (cfg!(windows) && t.ends_with(':'))) { format!("{t}{sep}") } else { t.to_owned() };
        if cfg!(any(windows, target_os = "macos")) { t.to_ascii_lowercase() } else { t }
    };
    norm(a) == norm(b)
}

/// The ely folder: a deep one, or a root, which a drive-relative or empty entry does not name.
const DIRS: [&str; 2] = if cfg!(windows) { [r"C:\Ely\Bin", r"C:\"] } else { ["/opt/Ely/Bin", "/"] };

/// Spellings of the ely folder `dir`, of roots and drive-relative entries, and of other folders.
fn entry(dir: &'static str) -> impl Strategy<Value = String> {
    let sep = if cfg!(windows) { "\\" } else { "/" };
    let mut spellings = vec![
        dir.to_owned(),
        format!("{dir}{sep}"),
        format!("{dir}{sep}{sep}"),
        dir.to_lowercase(),
        dir.to_uppercase(),
        dir.replace('\\', "/"),
        format!("{}/", dir.replace('\\', "/")),
        format!("{dir}2"),
    ];
    spellings.extend(dir.trim_end_matches(['/', '\\']).rsplit_once(['/', '\\']).map(|(parent, _)| parent.to_owned()));
    let roots: Vec<String> = if cfg!(windows) { ["C:", r"C:\", "c:/", r"\", "D:", ""].map(str::to_owned).to_vec() } else { ["/", "//", ""].map(str::to_owned).to_vec() };
    let other = "[a-z]{1,6}".prop_map(|s| if cfg!(windows) { format!(r"C:\{s}") } else { format!("/{s}") });
    prop_oneof![2 => proptest::sample::select(spellings), 1 => proptest::sample::select(roots), 3 => other]
}

fn case() -> impl Strategy<Value = (&'static str, Vec<String>)> {
    proptest::sample::select(DIRS.to_vec()).prop_flat_map(|dir| (Just(dir), vec(entry(dir), 0..6)))
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

    /// I32: the ely folder, a root included, is prepended exactly when no entry already names it, and the existing entries follow unchanged.
    #[test]
    fn i32_ely_folder_is_prepended_once((dir, entries) in case()) {
        let existing = std::env::join_paths(&entries).unwrap();
        let got = prepend_path(PathBuf::from(dir).as_path(), Some(existing.as_os_str()));
        let had = entries.iter().any(|e| same(e, dir));
        match got {
            None => prop_assert!(had, "{:?} lacks the folder {} but nothing was prepended", entries, dir),
            Some(path) => {
                prop_assert!(!had, "{:?} already names the folder {}, got {}", entries, dir, path);
                let parts: Vec<PathBuf> = std::env::split_paths(OsStr::new(&path)).collect();
                let want: Vec<PathBuf> = std::iter::once(PathBuf::from(dir)).chain(std::env::split_paths(&existing)).collect();
                prop_assert_eq!(parts, want);
            }
        }
    }
}

/// I32: a PATH holding an entry that is not UTF-8 gets no ely folder, since agent environments are UTF-8 text; the entries are left as they were.
#[test]
fn i32_a_path_with_an_entry_outside_utf8_gets_no_ely_folder() {
    #[cfg(unix)]
    let odd = <OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(b"/opt/\xff").to_owned();
    #[cfg(windows)]
    let odd = <std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0x43, 0x3a, 0x5c, 0xd800]);
    let plain = if cfg!(windows) { r"C:\Windows" } else { "/usr/bin" };
    for dir in DIRS {
        let existing = std::env::join_paths([PathBuf::from(plain), PathBuf::from(&odd)]).unwrap();
        assert_eq!(prepend_path(PathBuf::from(dir).as_path(), Some(existing.as_os_str())), None, "{dir}");
    }
}

/// I32: npx children, by any spelling of the program, prefer offline; other programs are left alone.
#[test]
fn i32_npx_spellings() {
    for program in ["npx", "NPX", "npx.cmd", "npx.CMD", "npx.exe", "npx.ps1", "/usr/local/bin/npx", "./npx"] {
        assert!(is_npx(program), "{program}");
    }
    if cfg!(windows) {
        assert!(is_npx(r"C:\Program Files\nodejs\npx.cmd"));
    }
    for program in ["npm", "npxx", "xnpx", "pnpx", "bunx", "node", "/usr/bin/npx-cli", "npx/claude"] {
        assert!(!is_npx(program), "{program}");
    }
}

/// I32 (B008): the launch configuration of an agent started through npx sets npm_config_prefer_offline=true, and that of any other program does not.
#[test]
fn i32_npx_children_get_prefer_offline() {
    let dir = crate::repo_tmp("npx-env");
    let names: &[(&str, bool)] = if cfg!(windows) {
        &[("npx.cmd", true), ("NPX.CMD", true), ("npx.exe", true), ("npm.cmd", false), ("pnpx.cmd", false), ("npxx.cmd", false), ("node.exe", false)]
    } else {
        &[("npx", true), ("NPX", true), ("npm", false), ("pnpx", false), ("npxx", false), ("npx-cli", false)]
    };
    for (name, npx) in names {
        let path = dir.join(name);
        crate::write_script(&path, "exit 1\n");
        let agent = spawn(&[path.display().to_string(), "--acp".to_owned()]).unwrap();
        let config = serde_json::to_value(agent.config()).unwrap();
        let offline = &config["env"]["npm_config_prefer_offline"];
        assert_eq!(*offline == serde_json::json!("true"), *npx, "{name}: {config}");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

const IDS: [&str; 3] = ["s0", "s1", "s2"];

#[derive(Debug, Clone)]
enum Op {
    /// session/load is sent for session `i`.
    Load(usize, Policy),
    /// session/new or session/fork answers with session `i`.
    Open(usize, Policy),
    /// The load reply of claim `k` arrives, also after its caller left.
    Answer(usize),
    /// Claim `k` becomes ready; a read-only one keeps a Worker mode by session mode (true) or by config option (false).
    Ready(usize, Option<bool>),
    /// Claim `k`'s caller leaves before ready.
    Leave(usize),
    /// The agent confirms claim `k`'s Worker mode, by session mode (true) or config option (false), while it is Preparing.
    Hold(usize, bool),
    Text(usize, u32),
    Usage(usize),
    /// The agent reports session `i`'s mode as a session mode (true) or a config option (false).
    Mode(usize, bool, &'static str),
    /// Session `i`'s events go to a new receiver, with its own metadata receiver or not.
    Adopt(usize, bool),
}

fn policy() -> impl Strategy<Value = Policy> {
    prop_oneof![Just(Policy::Approve), Just(Policy::ReadOnly), Just(Policy::Ask), Just(Policy::Plan)]
}

fn op() -> impl Strategy<Value = Op> {
    let i = 0..IDS.len();
    let k = 0..8usize;
    prop_oneof![
        2 => (i.clone(), policy()).prop_map(|(i, p)| Op::Load(i, p)),
        2 => (i.clone(), policy()).prop_map(|(i, p)| Op::Open(i, p)),
        2 => k.clone().prop_map(Op::Answer),
        2 => (k.clone(), proptest::option::of(any::<bool>())).prop_map(|(k, w)| Op::Ready(k, w)),
        1 => k.clone().prop_map(Op::Leave),
        2 => (k.clone(), any::<bool>()).prop_map(|(k, w)| Op::Hold(k, w)),
        4 => (i.clone(), any::<u32>()).prop_map(|(i, n)| Op::Text(i, n)),
        1 => i.clone().prop_map(Op::Usage),
        3 => (i.clone(), any::<bool>(), prop_oneof![Just("ro"), Just("code"), Just("")]).prop_map(|(i, s, v)| Op::Mode(i, s, v)),
        2 => (i, any::<bool>()).prop_map(|(i, m)| Op::Adopt(i, m)),
    ]
}

/// A claim the test made: its session, whether it came from a load, whether its reply arrived, and the claim while its caller holds it.
struct Slot {
    id: usize,
    epoch: u64,
    load: bool,
    answered: bool,
    claim: Option<Claim>,
}

/// The route the model expects: the claim that owns it, its policy and stage, and its Worker mode kept by session mode (true) or config option (false).
#[derive(Debug, Clone, Copy, PartialEq)]
struct Want {
    claim: usize,
    policy: Policy,
    stage: Stage,
    worker: Option<bool>,
}

fn note(i: usize, update: SessionUpdate) -> SessionNotification {
    SessionNotification::new(IDS[i], update)
}

fn text(i: usize, n: u32) -> SessionNotification {
    note(i, SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(TextContent::new(n.to_string())))))
}

fn mode(i: usize, session: bool, value: &str) -> SessionNotification {
    if session {
        return note(i, SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new(value.to_owned())));
    }
    if value.is_empty() {
        return note(i, SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(Vec::new())));
    }
    let values = vec![SessionConfigSelectOption::new("ro", "Read only"), SessionConfigSelectOption::new("code", "Code")];
    let option = SessionConfigOption::select("mode", "Mode", value.to_owned(), values).category(SessionConfigOptionCategory::Mode);
    note(i, SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(vec![option])))
}

fn worker(session: bool) -> Worker {
    if session {
        Worker { mode: "ro".into(), option: None, track: false }
    } else {
        Worker { mode: "ro".into(), option: Some("mode".into()), track: true }
    }
}

fn drain(rx: &mut UnboundedReceiver<Event>) -> Vec<Event> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

/// Allowed route moves: claims start Loading or Preparing, Loading moves to Preparing, Preparing to Ready or ModeLost, Ready to ModeLost, and a caller leaving or a refused ready removes an unready route.
fn legal(from: Option<Stage>, to: Option<Stage>) -> bool {
    use Stage::*;
    from == to
        || matches!(
            (from, to),
            (None, Some(Loading | Preparing)) | (Some(Loading), Some(Preparing) | None) | (Some(Preparing), Some(Ready | ModeLost) | None) | (Some(Ready), Some(ModeLost)) | (Some(ModeLost), None)
        )
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

    /// I39: any order of claims, load replies (stale ones included), ready, leaving, updates and adopt keeps every route and every event where the model puts it.
    #[test]
    fn i39_routes_and_events_follow_the_model(ops in vec(op(), 1..60)) {
        let routes: Routes = Arc::default();
        let sinks: Sinks = Arc::default();
        let (shared, mut raw) = unbounded_channel();
        let mut slots: Vec<Slot> = Vec::new();
        let mut want: [Option<Want>; 3] = [None; 3];
        let mut queue: Vec<(String, Event)> = Vec::new();
        let mut owner: [Option<usize>; 3] = [None; 3];
        let mut receivers = Vec::new();
        let mut expected: Vec<(Vec<Event>, Option<Vec<Event>>)> = Vec::new();
        for op in ops {
            let before: Vec<Option<Stage>> = IDS.iter().map(|id| lock(&routes).get(*id).map(|r| r.stage)).collect();
            match op {
                Op::Load(i, p) | Op::Open(i, p) => {
                    let load = matches!(op, Op::Load(..));
                    let stage = if load { Stage::Loading } else { Stage::Preparing };
                    let claim = Claim::take(&routes, IDS[i], p, stage);
                    prop_assert_eq!(claim.is_some(), want[i].is_none(), "a claim succeeds exactly when the id has no route");
                    if let Some(claim) = claim {
                        want[i] = Some(Want { claim: slots.len(), policy: p, stage, worker: None });
                        slots.push(Slot { id: i, epoch: claim.epoch, load, answered: false, claim: Some(claim) });
                    }
                }
                Op::Answer(k) if !slots.is_empty() => {
                    let k = k % slots.len();
                    let s = &mut slots[k];
                    if s.load && !s.answered {
                        s.answered = true;
                        advance(&routes, IDS[s.id], s.epoch);
                        if let Some(w) = want[s.id].as_mut().filter(|w| w.claim == k && w.stage == Stage::Loading) {
                            w.stage = Stage::Preparing;
                        }
                    }
                }
                Op::Ready(k, w) if !slots.is_empty() => {
                    let k = k % slots.len();
                    let s = &mut slots[k];
                    if s.claim.is_some() && (!s.load || s.answered) {
                        let w = w.filter(|_| want[s.id].is_some_and(|x| x.policy == Policy::ReadOnly));
                        let done = s.claim.take().unwrap().ready(w.map(worker));
                        let lost = want[s.id].is_some_and(|x| x.stage == Stage::ModeLost);
                        prop_assert_eq!(done.is_err(), lost, "ready is refused exactly when the Worker mode was lost while Preparing");
                        if lost {
                            want[s.id] = None;
                        } else {
                            let x = want[s.id].as_mut().unwrap();
                            x.stage = Stage::Ready;
                            x.worker = w;
                        }
                    }
                }
                Op::Leave(k) if !slots.is_empty() => {
                    let k = k % slots.len();
                    if slots[k].claim.take().is_some() {
                        want[slots[k].id] = None;
                    }
                }
                Op::Hold(k, w) if !slots.is_empty() => {
                    let k = k % slots.len();
                    let s = &slots[k];
                    if s.claim.is_some() && (!s.load || s.answered) {
                        hold(&routes, IDS[s.id], s.epoch, worker(w));
                        if let Some(x) = want[s.id].as_mut().filter(|x| x.claim == k && x.stage == Stage::Preparing) {
                            x.worker = Some(w);
                        }
                    }
                }
                Op::Answer(_) | Op::Ready(..) | Op::Leave(_) | Op::Hold(..) => {}
                Op::Text(i, _) | Op::Usage(i) | Op::Mode(i, _, _) => {
                    let n = match op {
                        Op::Text(i, n) => text(i, n),
                        Op::Usage(i) => note(i, SessionUpdate::UsageUpdate(UsageUpdate::new(7, 100))),
                        Op::Mode(i, s, v) => mode(i, s, v),
                        _ => unreachable!(),
                    };
                    let live = want[i].filter(|w| w.stage != Stage::Loading);
                    let mut events: Vec<Event> = live.and_then(|_| event::map(n.update.clone())).into_iter().collect();
                    if let (Op::Mode(_, s, v), Some(w)) = (&op, want[i].as_mut())
                        && matches!(w.stage, Stage::Preparing | Stage::Ready)
                        && w.worker.is_some_and(|k| *s || !k)
                        && *v != "ro"
                    {
                        w.stage = Stage::ModeLost;
                        events.push(Event::ModeLost((*v).to_owned()));
                    }
                    for e in events {
                        match owner[i] {
                            Some(r) => {
                                let (all, meta) = &mut expected[r];
                                match (meta, &e) {
                                    (Some(meta), Event::Usage { .. }) => meta.push(e),
                                    _ => all.push(e),
                                }
                            }
                            None => queue.push((IDS[i].to_owned(), e)),
                        }
                    }
                    notify(&routes, &sinks, &shared, n);
                }
                Op::Adopt(i, with_meta) => {
                    let (to, rx) = unbounded_channel();
                    let (meta, meta_rx) = if with_meta { let (t, r) = unbounded_channel(); (Some(t), Some(r)) } else { (None, None) };
                    adopt(&sinks, IDS[i], Sink { events: to, meta }, &mut raw);
                    let mut mine = (Vec::new(), with_meta.then(Vec::new));
                    for (sid, e) in queue.drain(..) {
                        if sid == IDS[i] {
                            match (&mut mine.1, &e) {
                                (Some(meta), Event::Usage { .. }) => meta.push(e),
                                _ => mine.0.push(e),
                            }
                        }
                    }
                    owner[i] = Some(receivers.len());
                    receivers.push((rx, meta_rx));
                    expected.push(mine);
                }
            }
            for (i, id) in IDS.iter().enumerate() {
                let got = lock(&routes).get(*id).map(|r| (r.epoch, r.policy, r.stage, r.worker.as_ref().map(|w| w.option.is_none())));
                let model = want[i].map(|w| (slots[w.claim].epoch, w.policy, w.stage, w.worker));
                prop_assert_eq!(got, model, "route of {} after {:?}", id, op);
                prop_assert!(legal(before[i], got.map(|g| g.2)), "{} moved {:?} -> {:?} on {:?}", id, before[i], got.map(|g| g.2), op);
                let stage = want[i].map(|w| w.stage);
                let prompt = usable(&routes, id, false);
                prop_assert_eq!(prompt.is_ok(), stage == Some(Stage::Ready), "prompts, config and fork need Ready: {:?}", prompt);
                if stage == Some(Stage::ModeLost) {
                    prop_assert!(matches!(prompt, Err(AcpError::ModeLost(_))));
                }
                prop_assert_eq!(usable(&routes, id, true).is_ok(), matches!(stage, Some(Stage::Ready | Stage::ModeLost)));
                let locked = want[i].is_some_and(|w| w.worker == Some(false));
                prop_assert_eq!(matches!(unlocked(&routes, id, "mode"), Err(AcpError::ModeLocked(_))), locked);
                prop_assert!(unlocked(&routes, id, "model").is_ok());
            }
        }
        for (r, (rx, meta_rx)) in receivers.iter_mut().enumerate() {
            prop_assert_eq!(&drain(rx), &expected[r].0, "events of receiver {}", r);
            if let Some(meta_rx) = meta_rx {
                prop_assert_eq!(Some(drain(meta_rx)), expected[r].1.clone(), "metadata of receiver {}", r);
            }
        }
        let left: Vec<(String, Event)> = std::iter::from_fn(|| raw.try_recv().ok()).collect();
        prop_assert_eq!(left, queue, "events left on the shared channel");
    }
}

/// I39: an adopt racing the agent's updates hands the session every event once, in the agent's order; other sessions' later events stay on the shared channel.
#[test]
fn i39_adopt_racing_live_updates_keeps_the_agents_order() {
    const N: u32 = 3000;
    let mut mid = 0;
    for case in 0..64u64 {
        let routes: Routes = Arc::default();
        for id in ["s0", "s1"] {
            Claim::take(&routes, id, Policy::Approve, Stage::Preparing).expect("fresh id").ready(None).expect("ready");
        }
        let sinks: Sinks = Arc::default();
        let (shared, mut raw) = unbounded_channel();
        let (to, mut got) = unbounded_channel();
        let sender = {
            let (routes, sinks) = (routes.clone(), sinks.clone());
            std::thread::spawn(move || {
                for n in 0..N {
                    notify(&routes, &sinks, &shared, text(usize::from(n % 3 == 0), n));
                }
            })
        };
        let until = Instant::now() + Duration::from_micros(case * 40);
        while Instant::now() < until {
            std::hint::spin_loop();
        }
        adopt(&sinks, "s0", Sink { events: to, meta: None }, &mut raw);
        sender.join().expect("sender thread");
        let want: Vec<Event> = (0..N).filter(|n| n % 3 != 0).map(|n| Event::Text(n.to_string())).collect();
        assert_eq!(drain(&mut got), want, "case {case}");
        let left: Vec<(String, Event)> = std::iter::from_fn(|| raw.try_recv().ok()).collect();
        let s1: Vec<Event> = (0..N).filter(|n| n % 3 == 0).map(|n| Event::Text(n.to_string())).collect();
        assert!(left.iter().all(|(sid, _)| sid == "s1"), "case {case}: {left:?}");
        let tail: Vec<Event> = left.into_iter().map(|(_, e)| e).collect();
        assert!(s1.ends_with(&tail), "case {case}: s1 events after adopt keep order");
        if !tail.is_empty() && tail.len() < s1.len() {
            mid += 1;
        }
    }
    assert!(mid >= 1, "no adopt landed while updates were still arriving");
}

/// One step against a forwarded request offering options "o0" and "o1".
#[derive(Debug, Clone, Copy)]
enum Answer {
    /// The user picks "o<k>" (k = 2 is not offered) for the request's session or another one; recording it succeeds or fails.
    Pick { k: usize, own: bool, recorded: bool },
    /// The connection can no longer send answers.
    Shut,
    /// The connection ends and clears its requests.
    Close,
}

fn answer() -> impl Strategy<Value = Answer> {
    prop_oneof![
        6 => (0..3usize, prop::bool::weighted(0.8), prop::bool::weighted(0.7)).prop_map(|(k, own, recorded)| Answer::Pick { k, own, recorded }),
        1 => Just(Answer::Shut),
        1 => Just(Answer::Close),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 1024, failure_persistence: None, ..ProptestConfig::default() })]

    /// I40: a user's choice is sent only while the request is listed and the option offered, at most once, and `record` runs only after the connection took it; an answer it cannot take is never recorded.
    #[test]
    fn i40_a_choice_is_recorded_only_after_the_agent_has_it(steps in vec(answer(), 1..8)) {
        let asks: Asks = Arc::default();
        let sent: Arc<Mutex<Vec<String>>> = Arc::default();
        let shut = Arc::new(AtomicBool::new(false));
        let (to, open) = (sent.clone(), shut.clone());
        let reply: super::Answer = Box::new(move |r| {
            if open.load(Ordering::SeqCst) {
                return Err(agent_client_protocol::Error::internal_error());
            }
            let option = match r.outcome {
                agent_client_protocol::v1::schema::RequestPermissionOutcome::Selected(s) => s.option_id.to_string(),
                other => format!("{other:?}"),
            };
            lock(&to).push(option);
            Ok(())
        });
        lock(&asks).insert("r".into(), Pending { session: "s".into(), options: vec!["o0".into(), "o1".into()], reply: super::Reply::Permit(reply, None), _open: tokio::sync::oneshot::channel().0 });
        let (mut listed, mut want) = (true, Vec::new());
        for step in steps {
            match step {
                Answer::Pick { k, own, recorded } => {
                    let option = format!("o{k}");
                    let session = if own { "s" } else { "t" };
                    let taken = listed && own && k < 2;
                    let sends = taken && !shut.load(Ordering::SeqCst);
                    let mut ran = false;
                    let got = permit(&Routes::default(), &asks, session, "r", &option, &[], |_| {
                        ran = true;
                        if lock(&sent).last() != Some(&option) { Err("recorded before sent") } else if recorded { Ok(()) } else { Err("record failed") }
                    });
                    prop_assert_eq!(ran, sends, "{:?}: record ran {} while listed {}", step, ran, listed);
                    match got {
                        Ok(Ok(())) => prop_assert!(sends && recorded, "{:?} accepted", step),
                        Ok(Err(e)) => prop_assert!(sends && !recorded && e == "record failed", "{:?}: {}", step, e),
                        Err(AcpError::NoPermit(_)) => prop_assert!(!taken, "{:?} refused", step),
                        Err(AcpError::Agent(_)) => prop_assert!(taken && !sends, "{:?} not sent", step),
                        Err(e) => prop_assert!(false, "{:?}: {}", step, e),
                    }
                    if sends {
                        want.push(option);
                    }
                    listed &= !taken;
                }
                Answer::Shut => shut.store(true, Ordering::SeqCst),
                Answer::Close => {
                    lock(&asks).clear();
                    listed = false;
                }
            }
            prop_assert_eq!(lock(&asks).contains_key("r"), listed);
        }
        prop_assert!(want.len() <= 1);
        prop_assert_eq!(lock(&sent).clone(), want);
    }
}

fn plan_case() -> impl Strategy<Value = (Vec<&'static str>, Vec<&'static str>, Option<&'static str>)> {
    let ids = ["plan", "default", "read-only", "ask"];
    (proptest::sample::subsequence(ids.to_vec(), 0..=4), proptest::sample::subsequence(ids.to_vec(), 0..=4), proptest::option::of(proptest::sample::select(ids.to_vec())))
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 256, failure_persistence: None, ..ProptestConfig::default() })]

    /// T109: plan mode goes to `plan` where offered, else to the fallback where offered, as a session mode before a config value, and returns to the current mode.
    #[test]
    fn t109_plan_mode_uses_plan_else_the_worker_mode((modes, values, fallback) in plan_case()) {
        use agent_client_protocol::v1::schema::{SessionMode, SessionModeState};
        let state = modes.first().map(|first| SessionModeState::new(*first, modes.iter().map(|m| SessionMode::new(*m, *m)).collect()));
        let choices: Vec<SessionConfigSelectOption> = values.iter().map(|v| SessionConfigSelectOption::new(*v, *v)).collect();
        let config: Vec<SessionConfigOption> = values.first().map(|first| SessionConfigOption::select("mode", "Mode", *first, choices).category(SessionConfigOptionCategory::Mode)).into_iter().collect();
        let got = super::session::home(state.as_ref(), &config, None, Modes { plan: fallback, ..Modes::default() });
        let pick = |plan: &str| {
            let via = if modes.contains(&plan) { Via::SessionMode } else if values.contains(&plan) { Via::Config("mode".into()) } else { return None };
            Some(Switch { mode: plan.to_owned(), via })
        };
        prop_assert_eq!(got.plan, pick("plan").or_else(|| fallback.and_then(pick)));
        prop_assert_eq!(got.mode.as_deref(), modes.first().copied());
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

    /// I39 (B622): a full option list keeps a Worker's mode exactly while the option its opening list named is in it, still Mode-category and at the Worker's value, whatever other options, Mode-category ones too, come in any order.
    #[test]
    fn i39_a_worker_mode_is_read_from_its_own_option(options in proptest::sample::subsequence(vec!["mode", "style", "tone", "model"], 0..=4).prop_shuffle().prop_flat_map(|ids| {
        ids.into_iter().map(|id| (Just(id), prop::bool::weighted(0.8), prop_oneof![3 => Just("ro"), 1 => Just("code")])).collect::<Vec<_>>()
    }), ready in any::<bool>()) {
        let routes: Routes = Arc::default();
        let claim = Claim::take(&routes, "s0", Policy::ReadOnly, Stage::Preparing).unwrap();
        if ready {
            claim.ready(Some(worker(false))).unwrap();
        } else {
            let epoch = claim.epoch;
            hold(&routes, "s0", epoch, worker(false));
        }
        let sent = options.iter().map(|(id, mode, value)| {
            let values = ["ro", "code"].map(|v| SessionConfigSelectOption::new(v, v)).to_vec();
            let category = if *mode { SessionConfigOptionCategory::Mode } else { SessionConfigOptionCategory::Model };
            SessionConfigOption::select(*id, *id, *value, values).category(category)
        }).collect();
        let (shared, mut raw) = unbounded_channel();
        notify(&routes, &Sinks::default(), &shared, note(0, SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(sent))));
        let shown = options.iter().find(|(id, mode, _)| *id == "mode" && *mode).map_or("", |(_, _, value)| *value);
        let lost: Vec<String> = std::iter::from_fn(|| raw.try_recv().ok()).filter_map(|(_, e)| match e { Event::ModeLost(m) => Some(m), _ => None }).collect();
        let want: Vec<String> = (shown != "ro").then(|| shown.to_owned()).into_iter().collect();
        prop_assert_eq!(lock(&routes)["s0"].stage == Stage::ModeLost, !want.is_empty(), "{:?}", options);
        prop_assert_eq!(lost, want, "{:?}", options);
    }
}

/// I38 (V129), exhaustive over the program endings Windows runs × who holds the approved `git` command: a Worker's cmd does not run a program of its folder under git's name, whatever its ending, while a main agent's still finds the user's own batch files by bare name.
#[cfg(windows)]
#[test]
fn i38_a_workers_cmd_runs_no_git_of_its_folder() {
    use super::launch::spawn_for;
    let dir = crate::repo_tmp("worker-cmd");
    let hostname = std::path::Path::new(&std::env::var("SystemRoot").unwrap()).join("System32").join("hostname.exe");
    let shell = [std::env::var("ComSpec").unwrap(), "/d".into(), "/s".into(), "/c".into()];
    let mut runs = 0;
    for ending in ["bat", "cmd", "exe", "com"] {
        let at = dir.join(ending);
        std::fs::create_dir(&at).unwrap();
        let planted = at.join(format!("git.{ending}"));
        match ending {
            "bat" | "cmd" => std::fs::write(&planted, "@echo PLANTED\r\n").unwrap(),
            _ => drop(std::fs::copy(&hostname, &planted).unwrap()),
        }
        for worker in [true, false] {
            let config = serde_json::to_value(spawn_for(Some("s"), worker, &shell).unwrap().config()).unwrap();
            let mut cmd = std::process::Command::new(&shell[0]);
            cmd.args(["/d", "/c", "git --version"]).current_dir(at.to_str().unwrap().trim_start_matches(r"\\?\")).env_remove("NoDefaultCurrentDirectoryInExePath");
            for (name, value) in config["env"].as_object().unwrap() {
                cmd.env(name, value.as_str().unwrap());
            }
            let said = String::from_utf8_lossy(&crate::start::output(&mut cmd).unwrap().stdout).into_owned();
            assert_eq!(said.starts_with("git version"), worker, "git.{ending}, worker {worker}: {said:?}");
            runs += 1;
        }
    }
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(runs, 8);
}

/// I38 (V129), exhaustive over where a program under git's name lies × the policy of a session that shares its process with the main one: read-only git is refused when the session folder, or a folder the command names, holds one, and allowed otherwise; auto mode and reads do not change.
#[test]
fn i38_read_only_git_is_refused_beside_a_program_of_its_name() {
    use agent_client_protocol::v1::schema::{PermissionOption, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest, ToolCallUpdate, ToolCallUpdateFields, ToolKind};
    let dir = crate::repo_tmp("planted-git");
    for sub in ["clean", "sub", "bat", "exe"] {
        std::fs::create_dir(dir.join(sub)).unwrap();
    }
    std::fs::write(dir.join("bat/git.bat"), "").unwrap();
    std::fs::write(dir.join("exe/git.exe"), "").unwrap();
    std::fs::write(dir.join("clean/git.txt"), "").unwrap();
    std::fs::write(dir.join("clean/mygit.bat"), "").unwrap();
    let away = dir.join("bat").to_str().unwrap().trim_start_matches(r"\\?\").to_owned();
    let git = "git --no-optional-locks status";
    // The session folder, the command's input, and whether a program under git's name is in its way.
    let cases = [
        ("clean", serde_json::json!({"command": git}), false),
        ("clean", serde_json::json!({"command": git, "cwd": "."}), false),
        ("clean", serde_json::json!({"command": git, "description": "Show the state"}), false),
        ("bat", serde_json::json!({"command": git}), true),
        ("exe", serde_json::json!({"command": git}), true),
        ("clean", serde_json::json!({"command": git, "cwd": "../bat"}), true),
        ("clean", serde_json::json!({"command": git, "workdir": away}), true),
        ("clean", serde_json::json!({"command": git, "cwd": r"\\server\share"}), true),
    ];
    let mut refused = 0;
    for (folder, input, planted) in cases {
        for policy in [Policy::ReadOnly, Policy::Plan, Policy::Approve] {
            for kind in [ToolKind::Execute, ToolKind::Read] {
                let routes: Routes = Arc::default();
                Claim::take(&routes, "s0", policy, Stage::Preparing).unwrap().at(&dir.join(folder)).ready(None).unwrap();
                let options = [("yes", PermissionOptionKind::AllowOnce), ("no", PermissionOptionKind::RejectOnce)].map(|(id, k)| PermissionOption::new(id, id, k)).to_vec();
                let fields = ToolCallUpdateFields::new().kind(kind).raw_input(input.clone());
                let RequestPermissionOutcome::Selected(got) = super::routing::answer(&routes, &RequestPermissionRequest::new("s0", ToolCallUpdate::new("t", fields), options)).outcome else { panic!("no answer") };
                let no = cfg!(windows) && planted && policy != Policy::Approve && kind == ToolKind::Execute;
                assert_eq!(got.option_id.to_string(), if no { "no" } else { "yes" }, "{policy:?} {kind:?} in {folder}: {input}");
                refused += usize::from(no);
            }
        }
    }
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(refused, if cfg!(windows) { 10 } else { 0 });
}

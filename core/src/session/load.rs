//! Opening the sessions of a previous Core: each thread is read back from its end as far as its last turn (the last events again when it opens for writing, and the start for the title), then settled with session.json.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use tracing::{info, warn};
use ts_rs::TS;

use super::disk::{MAIN, META, Stored, discard, now, prompt_file, prune_prompts, reconcile_joined, reconcile_pending, save, valid_prompt_file};
use super::{Attention, Live, META_BYTES, Meta, Note, cap_commands, life, meta_bytes, rewind, swarm, title};
use crate::store::{self, Event, Kind, Resolution, Status, Thread};

/// Events read per step from the end of a thread.
const STEP: usize = 128;
/// Longest reason kept for a skipped session, in characters.
const REASON: usize = 500;
/// Most bytes of JSON the skipped sessions take in a hello, so the frame stays far below the 8 MiB a client accepts.
pub const SKIPPED_BYTES: usize = 256 << 10;

/// A session Core could not open at startup; its files are left as they are.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(rename = "SkippedSession")]
pub struct Skipped {
    pub id: String,
    pub reason: String,
}

impl Skipped {
    pub(super) fn new(id: String, error: &anyhow::Error) -> Self {
        Self { id, reason: format!("{error:#}").chars().take(REASON).collect() }
    }
}

/// The leading `skipped` whose JSON fits SKIPPED_BYTES, and how many are left out.
pub(super) fn cap(mut skipped: Vec<Skipped>) -> serde_json::Result<(Vec<Skipped>, u64)> {
    let (mut bytes, mut fits) = (1, 0);
    for s in &skipped {
        bytes += serde_json::to_vec(s)?.len() + 1;
        if bytes > SKIPPED_BYTES {
            break;
        }
        fits += 1;
    }
    let more = skipped.split_off(fits).len();
    Ok((skipped, more as u64))
}

/// Hands `take` the events of a thread in pages, newest page first, until it returns false.
fn back(path: &Path, mut take: impl FnMut(Vec<Event>) -> bool) -> anyhow::Result<()> {
    let mut before = None;
    loop {
        let page = store::read_before(path, before, STEP)?;
        let Some(first) = page.first().map(|e| e.seq) else { return Ok(()) };
        if !take(page) {
            return Ok(());
        }
        before = Some(first);
    }
}

pub(super) fn last_status(path: &Path) -> anyhow::Result<Option<Status>> {
    let mut last = None;
    back(path, |page| {
        last = page.iter().rev().find_map(|e| if let Kind::Status { status, .. } = e.kind { Some(status) } else { None });
        last.is_none()
    })?;
    Ok(last)
}

/// What `tail` keeps, and the seq and time of the thread's newest event.
type Tail = (Vec<Event>, Option<(u64, u64)>);

/// The user messages, statuses and permission requests of the thread's last turn, and of what came before it back to the pending messages and every request session.json lists.
fn tail(path: &Path, meta: &Meta) -> anyhow::Result<Tail> {
    let mut asked: HashSet<&str> = meta.permits.iter().chain(meta.run.chosen.keys()).map(String::as_str).collect();
    let pending = meta.run.pending_seq.unwrap_or(u64::MAX);
    let (mut pages, mut started, mut last) = (Vec::new(), false, None);
    back(path, |mut page| {
        last = last.or(page.last().map(|e| (e.seq, e.at)));
        let reached = page.first().is_some_and(|e| e.seq <= pending);
        page.retain(|e| matches!(e.kind, Kind::User { .. } | Kind::Status { .. } | Kind::Permission { .. }));
        for e in &page {
            match &e.kind {
                Kind::Status { status: Status::Running, .. } => started = true,
                Kind::Permission { id, outcome: None, .. } => _ = asked.remove(id.as_str()),
                _ => {}
            }
        }
        pages.push(page);
        !(started && reached && asked.is_empty())
    })?;
    Ok((pages.into_iter().rev().flatten().collect(), last))
}

fn first_message(path: &Path) -> anyhow::Result<Option<String>> {
    let mut after = 0;
    loop {
        let page = store::read(path, after, STEP)?;
        let Some(last) = page.last().map(|e| e.seq) else { return Ok(None) };
        let text = page.into_iter().find_map(|e| if let Kind::User { text, .. } = e.kind { Some(text) } else { None });
        if text.is_some() {
            return Ok(text);
        }
        after = last;
    }
}

/// Ids of permission requests among `events` with no recorded end, in order.
fn unanswered(events: &[Event]) -> Vec<String> {
    let mut open: Vec<String> = Vec::new();
    for e in events {
        if let Kind::Permission { id, outcome, .. } = &e.kind {
            match outcome {
                None if !open.contains(id) => open.push(id.clone()),
                None => {}
                Some(_) => open.retain(|o| o != id),
            }
        }
    }
    open
}

/// The seq of the last turn end among a thread's `(seq, status)`: the first status after the last Running, as a later one (a Goal switch, a restart's alignment after that end) ends no turn; with no Running, the last status.
fn turn_end(statuses: &[(u64, Status)]) -> Option<u64> {
    match statuses.iter().rposition(|(_, s)| *s == Status::Running) {
        Some(start) => statuses.get(start + 1).map(|(seq, _)| *seq),
        None => statuses.last().map(|(seq, _)| *seq),
    }
}

/// Reads session.json of session `name` and checks what other code takes from it; None when there is none.
fn read_meta(home: &Path, name: &str) -> anyhow::Result<Option<Meta>> {
    let path = home.join(META);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("stat {}", path.display())),
        Ok(m) => ensure!(m.is_file(), "{} is not a regular file", path.display()),
    }
    let body = fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    let Stored { mut meta, run } = serde_json::from_slice::<Stored<Meta>>(&body).with_context(|| format!("parse {}", path.display()))?;
    meta.run = run;
    ensure!(meta.id == name, "{} holds session id {}", home.display(), meta.id);
    meta.commands = cap_commands(&meta.id, std::mem::take(&mut meta.commands));
    let size = meta_bytes(&meta).context("encode session")?;
    ensure!(size <= META_BYTES, "{} holds {size} bytes of session metadata, over {META_BYTES}", path.display());
    if let Some(pf) = meta.run.prompt_file.as_deref() {
        ensure!(valid_prompt_file(pf), "{} holds invalid prompt_file {:?}", home.display(), pf);
    }
    let mut files = HashSet::from([home.join(MAIN)]);
    for w in &meta.workers {
        ensure!(files.insert(swarm::seat_path(home, &w.role.name)?), "{} gives Worker {:?} the thread file of another", path.display(), w.role.name);
    }
    Ok(Some(meta))
}

/// Opens session `name` under `root`, a running one as waiting; None once a directory without session.json or without any event is removed. Every thread is opened and checked before any is written, so a session that cannot be opened keeps its files; at most a missing Worker file is left behind, empty, and when a write itself fails, the writes before it stay. The cut lines go here, before Core listens, so nothing reads a file while it shrinks.
pub(super) fn load(root: &Path, name: &str, notes: &broadcast::Sender<Note>, rev: &Arc<AtomicU64>) -> anyhow::Result<Option<Live>> {
    let dir = root.join(name);
    let Some(mut meta) = read_meta(&dir, name)? else {
        discard(&dir)?;
        warn!(dir = %dir.display(), "session directory without session.json removed");
        return Ok(None);
    };
    meta.rev = rev.fetch_add(1, Ordering::Relaxed);
    // No consult outlives the Core that ran it.
    meta.workers.iter_mut().for_each(|w| w.state = None);
    let path = dir.join(MAIN);
    let (mut events, last) = tail(&path, &meta)?;
    let named = meta.run.renamed || meta.run.titled;
    let first = if named { None } else { first_message(&path)? };
    let mut thread = Thread::open(&path)?;
    let seats = swarm::seats(&dir, meta.workers.iter().map(|w| &w.role))?;
    thread.drop_cut()?;
    if meta.status == Status::Running && meta.unsend(thread.next_seq())? {
        save(root, &meta)?;
        warn!(session = %meta.id, queued = meta.queue.len(), "messages saved but never written to the thread put back in the queue");
    }
    if meta.status == Status::Running && meta.run.cut_at.is_none() {
        // Saved before Core writes a line of its own, which would look like the turn's.
        meta.run.cut_at = Some(meta.cut(&events, last));
        save(root, &meta)?;
    }
    reconcile_joined(root, &mut thread, &mut meta, &mut events)?;
    reconcile_pending(&mut thread, &meta, &mut events)?;
    if !named {
        let added = events.iter().find_map(|e| if let Kind::User { text, .. } = &e.kind { Some(text) } else { None });
        meta.title = title(first.as_ref().or(added).unwrap_or(&meta.title));
    }
    if thread.next_seq() == 1 && meta.queue.is_empty() {
        drop((thread, seats));
        discard(&dir)?;
        warn!(dir = %dir.display(), "session without any event removed");
        return Ok(None);
    }
    rewind::settle(root, root.parent().unwrap_or(root), &mut meta)?;
    prune_prompts(&dir, prompt_file(&meta));
    let mut session = Live::new(meta, thread, seats, notes.clone(), rev.clone());
    settle(root, &mut session, &events)?;
    Ok(Some(session))
}

/// Closes the requests the last Core left open and makes the thread and session.json agree on how its last turn ended; one cut off is marked to go on when `Meta::goes_on` says so.
fn settle(root: &Path, session: &mut Live, events: &[Event]) -> anyhow::Result<()> {
    let name = session.meta.id.clone();
    let now = now()?;
    for id in unanswered(events) {
        let outcome = match session.meta.run.chosen.get(&id) {
            Some(option) => Resolution::Chosen(option.clone()),
            None => Resolution::Rejected,
        };
        info!(session = %name, permission = %id, ?outcome, "permission request of the last Core closed");
        session.record(Kind::Permission { id, tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: Some(outcome) })?;
    }
    if !session.meta.permits.is_empty() || !session.meta.run.chosen.is_empty() {
        session.meta.permits.clear();
        session.meta.run.chosen.clear();
        save(root, &session.meta)?;
    }
    let mut statuses: Vec<(u64, Status)> = events.iter().filter_map(|e| if let Kind::Status { status, .. } = e.kind { Some((e.seq, status)) } else { None }).collect();
    let last_end = turn_end(&statuses);
    let started = events.iter().rev().find_map(|e| match e.kind {
        Kind::Status { status: Status::Running, turn: Some(t) } if t == session.meta.run.turns => Some(e.seq),
        _ => None,
    });
    let this_turn = started.or(session.meta.run.pending_seq).or(session.meta.ended.map(|e| e.saturating_add(1)));
    match (session.meta.status, statuses.last().map(|(_, s)| *s)) {
        (Status::Running, Some(end)) if end != Status::Running && this_turn.is_some_and(|t| last_end >= Some(t)) => {
            session.meta.status = end;
            (session.meta.retry_at, session.meta.limit_wait) = (None, false);
            session.meta.run.pending_seq = None;
            session.meta.attention = life::after_restart(end, &session.meta);
            save(root, &session.meta)?;
            info!(session = %name, status = ?end, attention = ?session.meta.attention, "turn end the thread holds taken over by session.json");
        }
        (Status::Running, _) => {
            let retry_at = session.meta.retry_at.take();
            session.meta.limit_wait = false;
            session.meta.run.resume_at = retry_at;
            session.meta.run.resume = session.meta.goes_on(now);
            if !session.meta.run.resume {
                session.meta.run.resume_at = None;
            }
            session.meta.run.pending_seq = None;
            session.meta.attention = (!session.meta.run.resume).then_some(Attention::Input);
            if started.is_none() && session.meta.run.turns > 0 {
                statuses.push((session.thread.next_seq(), Status::Running));
                session.record(Kind::Status { status: Status::Running, turn: Some(session.meta.run.turns) })?;
                info!(session = %name, turn = session.meta.run.turns, "start of the turn the last Core ran recorded");
            }
            statuses.push((session.thread.next_seq(), Status::Waiting));
            session.set_status(root, Status::Waiting)?;
            info!(session = %name, goal = session.meta.goal, resume = session.meta.run.resume, "running session from the last Core marked waiting");
        }
        (status, last) => {
            // Marked by a Core that ended before it could go on.
            let stale = session.meta.run.resume && !session.meta.goes_on(now);
            if stale {
                session.meta.run.resume = false;
                session.meta.attention = Some(Attention::Input);
            }
            if stale || session.meta.retry_at.is_some() {
                (session.meta.retry_at, session.meta.limit_wait) = (None, false);
                save(root, &session.meta)?;
            }
            if last.is_some_and(|s| s != status) {
                statuses.push((session.thread.next_seq(), status));
                session.record(Kind::Status { status, turn: None })?;
                info!(session = %name, ?status, "thread status aligned with session.json");
            }
        }
    }
    let ended = turn_end(&statuses);
    if ended != session.meta.ended || session.meta.seen.is_none() {
        session.meta.seen = session.meta.seen.or(ended).or(Some(0));
        session.meta.ended = ended;
        save(root, &session.meta)?;
        info!(session = %name, ?ended, seen = ?session.meta.seen, "last turn end taken from the thread");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::attach::Message;
    use super::super::{Cost, Permission, Queued, Window};
    use super::super::goal::{Brief, Joined, Progress, Run, SwarmNotice};
    use super::*;
    use crate::protocol;
    use crate::store::{Attached, AttachedKind};
    use proptest::prelude::*;
    use serde_json::json;

    fn meta(body: serde_json::Value) -> Meta {
        let mut all = json!({"id": "s", "dir": "d", "agent": "a", "title": "t", "status": "running", "created": 1, "active": 1});
        all.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
        let Stored { meta, run } = serde_json::from_value::<Stored<Meta>>(all).unwrap();
        Meta { run, ..meta }
    }

    /// `n` lines of a thread; the kinds come from `pick`, requests take ids of their own and an answer ends the oldest open one.
    fn thread_of(picks: &[(u8, u8)]) -> Vec<Kind> {
        let (mut open, mut kinds) = (Vec::new(), Vec::new());
        for (i, &(kind, fill)) in picks.iter().enumerate() {
            kinds.extend((0..fill).map(|_| Kind::Text { text: "reply".into() }));
            kinds.push(match kind {
                0 => Kind::User { text: format!("m{i}"), files: Vec::new(), turn: None, joined: false, item: None },
                1 => Kind::Status { status: Status::Running, turn: Some(i as u64) },
                2 => Kind::Status { status: Status::Waiting, turn: None },
                3 if !open.is_empty() => Kind::Permission { id: open.remove(0), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: Some(Resolution::Cancelled) },
                _ => {
                    open.push(format!("p{i}"));
                    Kind::Permission { id: format!("p{i}"), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None }
                }
            });
        }
        kinds
    }

    /// T214: `tests/session.json`, whose every number `load_numbers.rs` puts in a session, holds every field session.json has, each number at its largest: a new field does not compile here until it is given.
    #[test]
    fn the_sample_of_session_json_has_every_field() {
        let some = |s: &str| Some(s.to_owned());
        let file = Attached { kind: AttachedKind::File, name: "TASKS.md".into(), mime: some("text/markdown"), path: "TASKS.md".into(), size: u64::MAX };
        let run = Run {
            stopped: true,
            renamed: true,
            remote: true,
            replied: true,
            titled: true,
            brief: Brief::Start,
            swarm_notice: SwarmNotice::Workflow,
            had_swarm: true,
            prompt_file: some("prompt.md"),
            idle: u32::MAX,
            goal_turns: u32::MAX,
            goal_tokens: u64::MAX,
            failures: u32::MAX,
            limited: Some(u64::MAX),
            resume_at: Some(u64::MAX),
            allowed: serde_json::from_value(json!([{"kind": "execute", "items": ["ls"]}])).unwrap(),
            away: serde_json::from_value(json!([{"mode": "m", "via": "session_mode", "switched": true}])).unwrap(),
            head: some("h"),
            pending: vec![Message { text: "again".into(), files: vec![file.clone()], remote: true }],
            joined: vec![Joined { item: "i".into(), message: Message::from("m"), turn: u64::MAX, seq: u64::MAX }],
            pending_seq: Some(u64::MAX),
            resume: true,
            resumes: u32::MAX,
            cut_at: Some(u64::MAX),
            due: Some(u64::MAX),
            own: true,
            turns: u64::MAX,
            git_dir: Some("g".into()),
            old_git_dirs: vec!["g".into()],
            chosen: [("p".to_owned(), "allow".to_owned())].into(),
            rewound: Some(rewind::Rewound::Turn(u64::MAX)),
            restoring: Some(rewind::Restoring { turn: Some(u64::MAX), undo: some("c") }),
            default_model: some("m"),
            default_levels: [("m".to_owned(), some("l"))].into(),
        };
        let meta = Meta {
            id: "s".into(),
            dir: "d".into(),
            agent: "a".into(),
            model: some("m"),
            level: some("l"),
            title: "t".into(),
            status: Status::Waiting,
            acp: some("x"),
            base: some("b"),
            workflow: some("w"),
            workers: vec![swarm::Worker { role: protocol::Role { name: "r".into(), agent: "a".into(), model: some("m"), level: some("l") }, acp: some("x"), state: None }],
            goal: true,
            tasks: Some("TASKS.md".into()),
            progress: Some(Progress { open: u32::MAX, done: u32::MAX, failed: u32::MAX }),
            limit: Some(protocol::GoalLimit { turns: Some(u32::MAX), tokens: Some(u64::MAX) }),
            run: Run::default(),
            created: u64::MAX,
            active: u64::MAX,
            rev: u64::MAX,
            commands: vec![crate::acp::Command { name: "n".into(), description: "d".into(), hint: some("h") }],
            offers: None,
            context: Some(Window { used: u64::MAX, size: u64::MAX, cost: Some(Cost { amount: f64::MAX, unit: "USD".into() }) }),
            retry_at: Some(u64::MAX),
            limit_wait: true,
            permission: Permission::Ask,
            permits: vec!["p".into()],
            queue: vec![Queued { id: "q".into(), text: "next".into(), files: vec![file], remote: true }],
            pinned: true,
            archived: true,
            seen: Some(u64::MAX),
            ended: Some(u64::MAX),
            attention: Some(Attention::Input),
            undoable: Some(u64::MAX),
            partly: true,
            pr: Some(protocol::Pr { number: u64::MAX, state: protocol::PrState::Open, url: "u".into() }),
            automation: some("o"),
        };
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/session.json")).unwrap();
        assert_eq!(serde_json::to_value(Stored { meta, run }).unwrap(), sample);
    }

    proptest! {
        /// T214: a hello lists the longest leading run of skipped sessions that fits SKIPPED_BYTES and counts the rest, whatever the reasons hold.
        #[test]
        fn the_skipped_list_is_cut_to_its_limit_and_the_rest_counted(reasons in prop::collection::vec((0usize..4, 0usize..600), 0..400)) {
            let all: Vec<Skipped> = reasons.iter().enumerate().map(|(i, (c, n))| Skipped::new(format!("{i:032x}"), &anyhow::anyhow!(["a", "\u{1}", "深", "\""][*c].repeat(*n)))).collect();
            let size = |s: &[Skipped]| serde_json::to_vec(s).unwrap().len();
            let (kept, more) = cap(all.clone()).unwrap();
            prop_assert_eq!(&kept[..], &all[..kept.len()]);
            prop_assert_eq!(kept.len() + more as usize, all.len());
            prop_assert!(size(&kept) <= SKIPPED_BYTES);
            prop_assert!(more == 0 || size(&all[..kept.len() + 1]) > SKIPPED_BYTES, "{} fit", kept.len() + 1);
        }
    }

    /// T214: a list that fills the limit to the byte is listed whole, and one byte more leaves its last out.
    #[test]
    fn a_skipped_list_of_exactly_the_limit_is_whole() {
        let list = |last: usize| {
            let mut all: Vec<Skipped> = (0..SKIPPED_BYTES / 500).map(|i| Skipped { id: format!("{i:032x}"), reason: "r".repeat(400) }).collect();
            let size = |s: &[Skipped]| serde_json::to_vec(s).unwrap().len();
            while size(&all) + 100 > SKIPPED_BYTES {
                all.pop();
            }
            all.push(Skipped { id: "f".repeat(32), reason: String::new() });
            let room = SKIPPED_BYTES - size(&all);
            all.last_mut().unwrap().reason = "r".repeat(room + last);
            (size(&all), all)
        };
        for (over, left_out) in [(0, 0), (1, 1)] {
            let (size, all) = list(over);
            let (kept, more) = cap(all.clone()).unwrap();
            assert_eq!((size, kept.len(), more), (SKIPPED_BYTES + over, all.len() - left_out, left_out as u64));
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 96, failure_persistence: None, ..ProptestConfig::default() })]

        /// T206, T214: what startup takes from the end of a thread is what the whole thread says, provided session.json lists every request without an end from before the last turn. This Core keeps that so; a thread of 0.1.8 or older may not (A113), see `a_request_an_older_core_lost_stays_without_an_end`.
        #[test]
        fn the_tail_says_what_the_whole_thread_says_when_earlier_requests_are_listed(picks in prop::collection::vec((0u8..5, 0u8..60), 0..40), pending in proptest::option::of(any::<prop::sample::Index>()), chosen in any::<bool>(), unlisted in prop::collection::vec(any::<bool>(), 40)) {
            let root = crate::repo_tmp("load-tail");
            let path = root.join(MAIN);
            let mut thread = Thread::open(&path).unwrap();
            let kinds = thread_of(&picks);
            thread.append_all(kinds.clone()).unwrap();
            let all = store::read(&path, 0, usize::MAX).unwrap();
            let asked = unanswered(&all);
            let pending = pending.map(|p| p.index(kinds.len() + 1) as u64 + 1);
            // A crash between a request's line and the save that lists it leaves one of the last turn unlisted; none of an earlier turn, as a turn ends its requests or keeps them listed.
            let turn = all.iter().rev().find(|e| matches!(e.kind, Kind::Status { status: Status::Running, .. })).map_or(0, |e| e.seq);
            let at = |id: &str| all.iter().find(|e| matches!(&e.kind, Kind::Permission { id: p, .. } if p == id)).unwrap().seq;
            let known: Vec<&String> = asked.iter().enumerate().filter(|(i, a)| at(a) < turn || !unlisted[*i]).map(|(_, a)| a).collect();
            let listed = if chosen { json!({"pending_seq": pending, "chosen": known.iter().map(|a| (a.as_str(), "yes")).collect::<std::collections::BTreeMap<_, _>>()}) } else { json!({"pending_seq": pending, "permits": known}) };
            let (end, last) = tail(&path, &meta(listed)).unwrap();
            prop_assert_eq!(last, all.last().map(|e| (e.seq, e.at)));
            let first = first_message(&path).unwrap();
            let last = last_status(&path).unwrap();
            drop(thread);
            fs::remove_dir_all(&root).unwrap();
            let statuses = |events: &[Event]| events.iter().filter_map(|e| if let Kind::Status { status, turn } = e.kind { Some((e.seq, status, turn)) } else { None }).collect::<Vec<_>>();
            let ends = |events: &[Event]| turn_end(&statuses(events).iter().map(|s| (s.0, s.1)).collect::<Vec<_>>());
            let running = |events: &[Event]| statuses(events).into_iter().rfind(|s| s.1 == Status::Running);
            let users = |events: &[Event]| events.iter().filter(|e| pending.is_some_and(|p| e.seq >= p) && matches!(e.kind, Kind::User { .. })).map(|e| e.seq).collect::<Vec<_>>();
            prop_assert_eq!(unanswered(&end), asked);
            prop_assert_eq!((ends(&end), running(&end), users(&end)), (ends(&all), running(&all), users(&all)));
            prop_assert_eq!(statuses(&end).pop(), statuses(&all).pop());
            prop_assert_eq!(last, statuses(&all).last().map(|s| s.1));
            prop_assert_eq!(first, all.iter().find_map(|e| if let Kind::User { text, .. } = &e.kind { Some(text.clone()) } else { None }));
        }
    }

    /// A113, as accepted: 0.1.8 took a request off session.json even when its end could not be written. Once the tail no longer reaches it, startup leaves it without an end, says nothing and lists no request, so no approval card shows; one the tail still holds is ended.
    #[test]
    fn a_request_an_older_core_lost_stays_without_an_end() {
        for (later, ends) in [(STEP, 0), (3, 1)] {
            let root = crate::repo_tmp("load-lost");
            let name = format!("{:032x}", 1);
            let home = root.join(&name);
            fs::create_dir(&home).unwrap();
            let status = |status, turn| Kind::Status { status, turn };
            let mut kinds = vec![
                Kind::User { text: "one".into(), files: Vec::new(), turn: Some(1), joined: false, item: None },
                status(Status::Running, Some(1)),
                Kind::Permission { id: "lost".into(), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None },
                status(Status::Waiting, None),
                status(Status::Running, Some(2)),
            ];
            kinds.extend((0..later).map(|_| Kind::Text { text: "reply".into() }));
            kinds.extend([status(Status::Waiting, None), status(Status::Running, Some(3)), status(Status::Waiting, None)]);
            let last = kinds.len() as u64;
            Thread::open(&home.join(MAIN)).unwrap().append_all(kinds).unwrap();
            fs::write(home.join(META), json!({"id": name, "dir": root, "agent": "a", "title": "one", "status": "waiting", "created": 1, "active": 1, "seen": last, "ended": last, "turns": 3}).to_string()).unwrap();
            let live = load(&root, &name, &broadcast::Sender::new(16), &Arc::default());
            let live = live.map(|l| l.map(|l| (l.meta.permits.clone(), l.meta.status, l.meta.attention)));
            let events = store::read(&home.join(MAIN), 0, usize::MAX).unwrap();
            fs::remove_dir_all(&root).unwrap();
            assert_eq!(live.unwrap(), Some((Vec::new(), Status::Waiting, None)), "{later} events later");
            assert_eq!(events.len() as u64, last + ends, "{later} events later");
            assert_eq!(unanswered(&events).len() as u64, 1 - ends, "{later} events later");
        }
    }

    /// T206: a long idle thread costs its first and last steps: lines between them that hold no event do not matter.
    #[test]
    fn startup_reads_only_the_ends_of_a_long_thread() {
        let root = crate::repo_tmp("load-ends");
        let name = format!("{:032x}", 1);
        let home = root.join(&name);
        fs::create_dir(&home).unwrap();
        let line = |seq: usize| match seq {
            1 => json!({"type": "user", "text": "first"}),
            _ if seq > 1000 && seq < 9000 => json!({"type": "unreadable"}),
            _ if seq % 100 == 1 => json!({"type": "status", "status": "running"}),
            _ if seq.is_multiple_of(100) => json!({"type": "status", "status": "waiting"}),
            _ => json!({"type": "text", "text": "x"}),
        };
        let lines: String = (1..=10_000).map(|seq| format!("{{\"seq\":{seq},\"at\":1,{}\n", &line(seq).to_string()[1..])).collect();
        for role in [MAIN, "helper.jsonl"] {
            fs::write(home.join(role), &lines).unwrap();
        }
        let worker = json!([{"role": {"name": "helper", "agent": "a"}}]);
        fs::write(home.join(META), json!({"id": name, "dir": root, "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 1, "workers": worker}).to_string()).unwrap();
        let live = load(&root, &name, &broadcast::Sender::new(16), &Arc::default());
        let live = live.map(|l| l.map(|l| (l.meta.title.clone(), l.meta.ended, l.thread.next_seq())));
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(live.unwrap(), Some(("first".to_owned(), Some(10_000), 10_001)));
    }

    /// T206: Core opens what it can read; every session it cannot is listed with why, and none of its files change, not even a cut last line.
    #[test]
    fn startup_skips_what_it_cannot_open_and_opens_the_rest() {
        let root = crate::repo_tmp("load-skip");
        let id = |n: u32| format!("{n:032x}");
        let file = |n: u32, name: &str| root.join(id(n)).join(name);
        let good = "{\"seq\":1,\"at\":1,\"type\":\"user\",\"text\":\"m\"}\n{\"seq\":2,\"at\":1,\"type\":\"status\",\"status\":\"running\"}\n";
        let cut = format!("{good}{{\"seq\":3,\"cut");
        let later = format!("{good}{{\"seq\":3,\"at\":1,\"type\":\"from_a_later_core\"}}\n{{\"seq\":4,\"cut");
        for n in 1..=8 {
            fs::create_dir(root.join(id(n))).unwrap();
            let workers = if n == 8 { json!([{"role": {"name": "fine", "agent": "a"}}, {"role": {"name": "odd", "agent": "a"}}]) } else { json!([]) };
            let named = if n == 2 { 9 } else { n };
            fs::write(file(n, META), json!({"id": id(named), "dir": root, "agent": "a", "title": "t", "status": "running", "created": 1, "active": 1, "workers": workers}).to_string()).unwrap();
            fs::write(file(n, MAIN), &cut).unwrap();
        }
        fs::write(file(3, META), "{").unwrap();
        fs::remove_file(file(4, META)).unwrap();
        fs::create_dir(file(4, META)).unwrap();
        fs::write(file(5, MAIN), &later).unwrap();
        fs::remove_file(file(6, MAIN)).unwrap();
        fs::write(file(8, "fine.jsonl"), &cut).unwrap();
        fs::write(file(8, "odd.jsonl"), &later).unwrap();
        fs::create_dir(root.join("backup")).unwrap();
        let skip = [2, 3, 4, 5, 6, 8];
        let tree = || {
            let entries = skip.iter().flat_map(|n| fs::read_dir(root.join(id(*n))).unwrap()).map(|e| e.unwrap().path());
            entries.map(|p| (p.clone(), p.is_file().then(|| fs::read(&p).unwrap()))).collect::<std::collections::BTreeMap<_, _>>()
        };
        let before = tree();
        let sessions = super::super::Sessions::open(&root, Default::default()).unwrap();
        let opened: Vec<String> = sessions.list().into_iter().map(|m| m.id).collect();
        let skipped = sessions.skipped().to_vec();
        let kept = (tree() == before, root.join("backup").is_dir());
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(opened, [id(1), id(7)]);
        assert_eq!(kept, (true, true), "files Core could not read stay as they were");
        assert_eq!(skipped.iter().map(|s| s.id.clone()).collect::<Vec<_>>(), skip.map(id), "a folder that is no session is not listed");
        for (s, why) in skipped.iter().zip(["holds session id", "parse", "not a regular file", "bad event", "open", "odd.jsonl"]) {
            assert!(s.reason.contains(why), "{s:?} does not say {why}");
        }
    }

    /// T214: a session whose threads cannot all be opened is skipped with every file as it was, its access included, for each thing that stops one: a Worker's repeated name or the main thread's, a file that may not be written, one that is no thread, a seq no file of its length can hold in a Worker's or the main thread. Only a Worker file that was missing may be left behind, empty, when a later Worker stops the session.
    #[test]
    fn a_session_with_a_thread_that_cannot_open_keeps_its_files() {
        let running = "{\"seq\":1,\"at\":1,\"type\":\"status\",\"status\":\"running\"}\n";
        let cut = format!("{running}{{\"seq\":2,\"cut");
        let restarted = format!("{running}{}", running.replace("running", "waiting"));
        let far = running.replace(":1,\"at", &format!(":{},\"at", u64::MAX - 1)) + &running.replace(":1,\"at", &format!(":{},\"at", u64::MAX));
        type Case<'a> = (&'a str, &'a [&'a str], &'a [(&'a str, &'a str)], &'a str, &'a [&'a str]);
        let cases: [Case<'_>; 8] = [
            ("impossible seq", &["fine", "odd"], &[("fine", &cut), ("odd", &far)], "can hold", &[]),
            ("main's impossible seq", &["fine"], &[("fine", &cut), ("main", &far)], "can hold", &[]),
            ("twice", &["fine", "fine"], &[("fine", &cut)], "the thread file of another", &[]),
            ("main", &["fine", "main"], &[("fine", &cut)], "the thread file of another", &[]),
            ("read-only", &["fine", "locked"], &[("fine", &cut), ("locked", &cut)], "locked.jsonl", &[]),
            ("restarted", &["fine", "odd"], &[("fine", &cut), ("odd", &restarted)], "odd.jsonl", &[]),
            ("no thread", &["fine", "odd"], &[("fine", &cut), ("odd", "no thread\n")], "odd.jsonl", &[]),
            ("missing", &["gone", "locked"], &[("locked", &cut)], "locked.jsonl", &["gone.jsonl"]),
        ];
        for (what, workers, files, why, left) in cases {
            let root = crate::repo_tmp("load-worker");
            let name = format!("{:032x}", 1);
            let home = root.join(&name);
            fs::create_dir(&home).unwrap();
            let workers: Vec<_> = workers.iter().map(|w| json!({"role": {"name": w, "agent": "a"}})).collect();
            fs::write(home.join(META), json!({"id": name, "dir": root, "agent": "a", "title": "t", "status": "running", "created": 1, "active": 1, "workers": workers}).to_string()).unwrap();
            fs::write(home.join(MAIN), &cut).unwrap();
            for (file, text) in files {
                fs::write(home.join(format!("{file}.jsonl")), text).unwrap();
            }
            #[cfg(unix)]
            for file in std::iter::once(MAIN.to_owned()).chain(files.iter().map(|(f, _)| format!("{f}.jsonl"))) {
                fs::set_permissions(home.join(file), std::os::unix::fs::PermissionsExt::from_mode(0o640)).unwrap();
            }
            let locked = home.join("locked.jsonl");
            let access = locked.exists().then(|| fs::metadata(&locked).unwrap().permissions());
            if let Some(mut access) = access.clone() {
                access.set_readonly(true);
                fs::set_permissions(&locked, access).unwrap();
            }
            #[cfg(unix)]
            let mode = |e: &fs::DirEntry| std::os::unix::fs::PermissionsExt::mode(&e.metadata().unwrap().permissions()) & 0o777;
            #[cfg(not(unix))]
            let mode = |_: &fs::DirEntry| 0o600;
            let tree = || fs::read_dir(&home).unwrap().map(|e| e.unwrap()).map(|e| (e.file_name().into_string().unwrap(), (fs::read_to_string(e.path()).unwrap(), mode(&e)))).collect::<std::collections::BTreeMap<_, _>>();
            let mut before = tree();
            let got = load(&root, &name, &broadcast::Sender::new(16), &Arc::default()).map(|l| l.is_some()).map_err(|e| format!("{e:#}"));
            let after = tree();
            if let Some(access) = access {
                fs::set_permissions(&locked, access).unwrap();
            }
            fs::remove_dir_all(&root).unwrap();
            before.extend(left.iter().map(|f| ((*f).to_owned(), (String::new(), 0o600))));
            assert!(got.as_ref().is_err_and(|e| e.contains(why)), "{what}: {got:?}");
            assert_eq!(after, before, "{what}");
        }
    }

    /// T214 (I03): once Core has opened its sessions no thread file of theirs ends in a cut line, though nothing was appended to it, so no reader can meet one being dropped.
    #[test]
    fn no_opened_thread_keeps_a_cut_line_for_a_reader_to_meet() {
        let root = crate::repo_tmp("load-cut");
        let name = format!("{:032x}", 1);
        let home = root.join(&name);
        fs::create_dir(&home).unwrap();
        let whole = "{\"seq\":1,\"at\":1,\"type\":\"status\",\"status\":\"waiting\"}\n";
        for file in [MAIN, "one.jsonl", "two.jsonl"] {
            fs::write(home.join(file), format!("{whole}{{\"seq\":2,\"cut")).unwrap();
        }
        let workers = ["one", "two"].map(|w| json!({"role": {"name": w, "agent": "a"}}));
        fs::write(home.join(META), json!({"id": name, "dir": root, "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 1, "seen": 1, "ended": 1, "workers": workers}).to_string()).unwrap();
        let sessions = super::super::Sessions::open(&root, Default::default()).unwrap();
        let left: Vec<String> = [MAIN, "one.jsonl", "two.jsonl"].iter().map(|f| fs::read_to_string(home.join(f)).unwrap()).collect();
        let opened = sessions.list().len();
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!((opened, left), (1, vec![whole.to_owned(); 3]));
    }
}

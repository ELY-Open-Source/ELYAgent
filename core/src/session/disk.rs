//! Session directory layout, metadata persistence, path canonicalization, and id helpers.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tracing::{debug, error, info, warn};

use super::goal::Joined;
use super::{META_BYTES, Meta, Permission, Run, SessionError, swarm};
use crate::home;
use crate::store::{self, Kind, Status, Thread};

pub(super) const META: &str = "session.json";
pub(super) const MAIN: &str = "main.jsonl";
/// The workflow prompt of a Swarm session, sent before the first message of each new main ACP session.
pub(super) const PROMPT: &str = "prompt.md";

/// session.json: the session as the app sees it plus Goal's own state.
#[derive(Serialize, Deserialize)]
pub(super) struct Stored<M> {
    #[serde(flatten)]
    pub(super) meta: M,
    #[serde(flatten)]
    pub(super) run: Run,
}

/// Creates a fresh session directory and writes its initial files; never removes a pre-existing directory if `create_dir` fails.
pub(super) fn init_home(root: &Path, meta: &Meta, prompt: Option<&str>) -> Result<(Thread, HashMap<String, swarm::Seat>), SessionError> {
    let home = root.join(&meta.id);
    fs::create_dir(&home).with_context(|| format!("create {}", home.display())).map_err(SessionError::Store)?;
    let made = Thread::open(&home.join(MAIN))
        .and_then(|thread| match prompt {
            Some(p) => home::write_file(&home.join(PROMPT), p.as_bytes()).with_context(|| format!("write {}", home.join(PROMPT).display())).map(|()| thread),
            None => Ok(thread),
        })
        .and_then(|thread| swarm::seats(&home, meta.workers.iter().map(|w| &w.role)).map(|seats| (thread, seats)))
        .and_then(|made| save(root, meta).map(|()| made));
    made.map_err(|e| {
        if let Err(r) = discard(&home) {
            error!(dir = %home.display(), error = %format!("{r:#}"), "cannot remove a half-created session");
        }
        SessionError::Store(e)
    })
}

/// Appends the messages the agent took into a turn that the thread lacks; `session.json` is then saved without them.
pub(super) fn reconcile_joined(root: &Path, thread: &mut Thread, meta: &mut Meta, events: &mut Vec<store::Event>) -> anyhow::Result<()> {
    if meta.run.joined.is_empty() {
        return Ok(());
    }
    let path = root.join(&meta.id).join(MAIN);
    // The end of the thread may have been lost, so a line written on open can lie before the seq first noted.
    let from = meta.run.joined.iter().map(|j| j.seq).fold(thread.next_seq(), u64::min);
    let (mut written, mut after) = (HashSet::new(), from.saturating_sub(1));
    loop {
        let page = store::read(&path, after, 128)?;
        let Some(last) = page.last() else { break };
        after = last.seq;
        written.extend(page.into_iter().filter_map(|e| if let Kind::User { item, .. } = e.kind { item } else { None }));
    }
    let missing: Vec<Joined> = meta.run.joined.iter().filter(|j| !written.contains(&j.item)).cloned().collect();
    if !missing.is_empty() {
        // Saved before the append, so an open cut off after it looks far enough back.
        meta.run.joined.iter_mut().for_each(|j| j.seq = from);
        save(root, meta)?;
        info!(session = %meta.id, from, count = missing.len(), "messages taken into a turn written to the thread on open");
        let users = missing.into_iter().map(|j| Kind::User { text: j.message.text, files: j.message.files, turn: Some(j.turn), joined: true, item: Some(j.item) });
        events.extend(thread.append_all(users.collect())?);
    }
    meta.run.joined.clear();
    save(root, meta)
}

/// Appends any `pending` User events starting at `pending_seq` that did not reach `main.jsonl` before a crash.
pub(super) fn reconcile_pending(thread: &mut Thread, meta: &Meta, events: &mut Vec<store::Event>) -> anyhow::Result<()> {
    let Some(start_seq) = meta.run.pending_seq else { return Ok(()) };
    if meta.status != Status::Running || meta.run.pending.is_empty() {
        return Ok(());
    }
    let present = events
        .iter()
        .filter(|e| e.seq >= start_seq && matches!(e.kind, Kind::User { turn, .. } if turn.is_none_or(|t| t == meta.run.turns)))
        .count();
    if present >= meta.run.pending.len() {
        return Ok(());
    }
    let missing: Vec<Kind> = meta.run.pending[present..].iter().cloned().map(|m| Kind::User { text: m.text, files: m.files, turn: (meta.run.turns > 0).then_some(meta.run.turns), joined: false, item: None }).collect();
    let appended = thread.append_all(missing)?;
    info!(session = %meta.id, start_seq, present, added = appended.len(), "reconciled unwritten pending user messages on open");
    events.extend(appended);
    Ok(())
}

/// Removes a session directory, session.json first so a partial removal is cleaned up on the next load.
pub(super) fn discard(dir: &Path) -> anyhow::Result<()> {
    match fs::remove_file(dir.join(META)) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e).with_context(|| format!("remove {}", dir.join(META).display())),
        _ => {}
    }
    fs::remove_dir_all(dir).with_context(|| format!("remove {}", dir.display()))
}

/// Bytes of the session's JSON with its fixed-size bookkeeping (status, marks, counts, times) left out: the part users and agents size.
pub fn meta_bytes(meta: &Meta) -> serde_json::Result<usize> {
    let sized = Meta {
        status: Status::Waiting,
        retry_at: None,
        limit_wait: false,
        attention: None,
        ended: None,
        seen: None,
        undoable: None,
        partly: false,
        rev: 0,
        active: 0,
        created: 0,
        context: None,
        progress: None,
        limit: None,
        goal: false,
        pinned: false,
        archived: false,
        permission: Permission::Auto,
        ..meta.clone()
    };
    Ok(serde_json::to_vec(&sized)?.len())
}

/// Refuses metadata over the size limit, the check every save makes.
pub(super) fn fits(meta: &Meta) -> anyhow::Result<()> {
    let size = meta_bytes(meta).context("encode session")?;
    if size > META_BYTES {
        error!(session = %meta.id, size, limit = META_BYTES, "session metadata over the size limit not saved");
        anyhow::bail!("session {} metadata of {size} bytes is over {META_BYTES}", meta.id);
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// How the next saves of this thread fail: after the new file is in place, or before.
    pub(super) static FAULTS: std::cell::RefCell<std::collections::VecDeque<bool>> = const { std::cell::RefCell::new(std::collections::VecDeque::new()) };
}

pub(super) fn save(root: &Path, meta: &Meta) -> anyhow::Result<()> {
    let path = root.join(&meta.id).join(META);
    fits(meta)?;
    let body = serde_json::to_vec_pretty(&Stored { meta, run: meta.run.clone() }).context("encode session")?;
    #[cfg(test)]
    if let Some(landed) = FAULTS.with_borrow_mut(std::collections::VecDeque::pop_front) {
        if landed {
            home::write_file(&path, &body)?;
        }
        anyhow::bail!("save refused by the test");
    }
    home::write_file(&path, &body).with_context(|| format!("write {}", path.display()))?;
    debug!(session = %meta.id, bytes = body.len(), "session saved");
    Ok(())
}

/// The resolved directory; on Windows a plain drive path drops the `\\?\` prefix agents may not accept, and network paths are refused.
pub(crate) fn canonical(dir: &Path) -> std::io::Result<PathBuf> {
    local(dir)?;
    let resolved = plain(fs::canonicalize(dir)?);
    local(&resolved)?;
    Ok(resolved)
}

/// Refuses a UNC or device path, so Core never opens a network share on its own.
#[cfg(windows)]
fn local(path: &Path) -> std::io::Result<()> {
    use std::path::{Component, Prefix};
    if let Some(Component::Prefix(p)) = path.components().next()
        && matches!(p.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..) | Prefix::DeviceNS(_))
    {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("{} is a network or device path", path.display())));
    }
    Ok(())
}

#[cfg(not(windows))]
fn local(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// `path` without the Windows `\\?\` prefix when it names a drive path; unchanged elsewhere.
pub(crate) fn plain(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(rest) = path.to_str().and_then(|p| p.strip_prefix(r"\\?\"))
            && rest.as_bytes().get(1) == Some(&b':')
        {
            return PathBuf::from(rest);
        }
    }
    path
}

/// Returns true for legacy `prompt.md` or immutable versioned `prompt.<32-hex>.md` filenames.
pub(super) fn valid_prompt_file(name: &str) -> bool {
    name == PROMPT || name.strip_prefix("prompt.").and_then(|s| s.strip_suffix(".md")).is_some_and(valid_id)
}

/// The committed prompt filename for `meta`, defaulting legacy Swarm sessions to `prompt.md`.
pub(super) fn prompt_file(meta: &Meta) -> Option<&str> {
    meta.workflow.is_some().then(|| meta.run.prompt_file.as_deref().unwrap_or(PROMPT))
}

/// Best-effort removal of a single obsolete prompt file after metadata commit or rollback; returns true only when removed.
pub(super) fn remove_prompt_file(dir: &Path, file: &str) -> bool {
    let path = dir.join(file);
    match fs::remove_file(&path) {
        Ok(()) => true,
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(e) => {
            warn!(path = %path.display(), error = %e, "cannot remove obsolete prompt snapshot");
            false
        }
    }
}

/// Removes unreferenced `prompt.md` / `prompt.<id>.md` files left behind by a crash around a Swarm commit.
pub(super) fn prune_prompts(dir: &Path, keep: Option<&str>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            warn!(dir = %dir.display(), error = %e, "cannot scan session directory for orphan prompt snapshots");
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                warn!(dir = %dir.display(), error = %e, "cannot read entry while scanning orphan prompt snapshots");
                continue;
            }
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if valid_prompt_file(name) && Some(name) != keep && remove_prompt_file(dir, name) {
            info!(dir = %dir.display(), file = name, "removed unreferenced prompt snapshot");
        }
    }
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 16 random bytes in hex; session ids and `ely ask` tickets.
pub(crate) fn new_id() -> anyhow::Result<String> {
    crate::random_hex::<16>().context("random session id")
}

pub(crate) fn now() -> anyhow::Result<u64> {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).context("system clock before 1970")?.as_millis();
    u64::try_from(ms).context("timestamp overflow")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Status;

    fn sample_meta(id: &str, dir: &Path, status: Status, run: Run) -> Meta {
        Meta {
            id: id.into(),
            dir: dir.to_owned(),
            agent: "stub".into(),
            model: None,
            level: None,
            title: "t".into(),
            status,
            retry_at: None,
            limit_wait: false,
            commands: Vec::new(),
            offers: None,
            context: None,
            acp: None,
            base: None,
            workflow: None,
            workers: Vec::new(),
            goal: false,
            permission: Default::default(),
            permits: Vec::new(),
            queue: Vec::new(),
            pinned: false,
            archived: false,
            seen: None,
            ended: None,
            attention: None,
            undoable: None,
            partly: false,
            pr: None,
            automation: None,
            tasks: None,
            progress: None,
            limit: None,
            run,
            created: 1,
            active: 1,
            rev: 1,
        }
    }

    #[test]
    fn init_home_does_not_delete_existing_directory_when_create_dir_fails() {
        let root = crate::repo_tmp("session-init-existing");
        let id = "0123456789abcdef0123456789abcdef";
        let existing = root.join(id);
        fs::create_dir(&existing).unwrap();
        let sentinel = existing.join("keep.txt");
        fs::write(&sentinel, "precious").unwrap();
        let meta = sample_meta(id, &root, Status::Waiting, Run::default());
        let err = init_home(&root, &meta, None).err();
        let kept = fs::read_to_string(&sentinel).ok();
        fs::remove_dir_all(&root).unwrap();
        assert!(matches!(err, Some(SessionError::Store(_))), "{err:?}");
        assert_eq!(kept.as_deref(), Some("precious"), "existing directory was deleted after create_dir failed");
    }

    /// I42: a session whose metadata grew past META_BYTES (a 5 MiB thinking level) is not saved, and the saved file stays as it was.
    #[test]
    fn metadata_over_the_size_limit_is_not_saved() {
        let root = crate::repo_tmp("session-meta-cap");
        let id = "0123456789abcdef0123456789abcdef";
        fs::create_dir(root.join(id)).unwrap();
        let meta = sample_meta(id, &root, Status::Waiting, Run::default());
        save(&root, &meta).unwrap();
        let before = fs::read(root.join(id).join(META)).unwrap();
        let fits = Meta { level: Some("l".repeat(META_BYTES / 2)), ..meta.clone() };
        let big = Meta { level: Some("l".repeat(5 << 20)), ..meta };
        let refused = save(&root, &big);
        let after = fs::read(root.join(id).join(META)).unwrap();
        let kept = save(&root, &fits);
        let pad = META_BYTES - meta_bytes(&fits).unwrap();
        let full = Meta { level: Some("l".repeat(META_BYTES / 2 + pad)), ..fits };
        let marked = Meta { status: Status::Running, attention: Some(super::super::Attention::Input), ended: Some(u64::MAX), rev: u64::MAX, active: u64::MAX, ..full.clone() };
        let at_limit = (save(&root, &full), save(&root, &marked), save(&root, &Meta { model: Some("m".into()), ..full }));
        fs::remove_dir_all(&root).unwrap();
        assert!(refused.is_err_and(|e| e.to_string().contains("is over")));
        assert_eq!(after, before);
        assert!(kept.is_ok(), "{kept:?}");
        assert!(at_limit.0.is_ok() && at_limit.1.is_ok(), "bookkeeping saves at the limit: {at_limit:?}");
        assert!(at_limit.2.is_err(), "a model name past the limit");
    }

    #[test]
    fn reconcile_pending_handles_missing_partial_complete_and_retry_cases() {
        let root = crate::repo_tmp("session-reconcile");
        let id = "0123456789abcdef0123456789abcdef";

        // 1. Missing: Running + pending + pending_seq on empty thread appends exactly 1 User.
        let p1 = root.join("t1.jsonl");
        let mut t1 = Thread::open(&p1).unwrap();
        let mut e1 = Vec::new();
        let m1 = sample_meta(id, &root, Status::Running, Run { pending: vec!["first".into()], pending_seq: Some(1), ..Run::default() });
        reconcile_pending(&mut t1, &m1, &mut e1).unwrap();
        assert_eq!(e1.len(), 1);
        assert_eq!(e1[0].kind, Kind::User { text: "first".into(), files: Vec::new(), turn: None, joined: false, item: None });
        drop(t1);

        // 2. Complete: thread already has all pending Users + Status -> appends nothing.
        let p2 = root.join("t2.jsonl");
        let mut t2 = Thread::open(&p2).unwrap();
        let mut e2 = t2.append_all(vec![Kind::User { text: "a".into(), files: Vec::new(), turn: None, joined: false, item: None }, Kind::Status { status: Status::Running, turn: None }]).unwrap();
        let m2 = sample_meta(id, &root, Status::Running, Run { pending: vec!["a".into()], pending_seq: Some(1), ..Run::default() });
        reconcile_pending(&mut t2, &m2, &mut e2).unwrap();
        assert_eq!(e2.len(), 2, "must not duplicate already-recorded User");
        drop(t2);

        // 3. Partial: 2 pending messages, thread has prior turn + only 1st of new turn -> appends only 2nd.
        let p3 = root.join("t3.jsonl");
        let mut t3 = Thread::open(&p3).unwrap();
        let mut e3 = t3.append_all(vec![
            Kind::User { text: "old".into(), files: Vec::new(), turn: None, joined: false, item: None },
            Kind::Status { status: Status::Running, turn: None },
            Kind::Text { text: "ok".into() },
            Kind::User { text: "b".into(), files: Vec::new(), turn: None, joined: false, item: None },
        ]).unwrap();
        let m3 = sample_meta(id, &root, Status::Running, Run { pending: vec!["b".into(), "c".into()], pending_seq: Some(4), ..Run::default() });
        reconcile_pending(&mut t3, &m3, &mut e3).unwrap();
        let kinds3: Vec<Kind> = e3.iter().map(|e| e.kind.clone()).collect();
        assert_eq!(kinds3.last(), Some(&Kind::User { text: "c".into(), files: Vec::new(), turn: None, joined: false, item: None }));
        assert_eq!(e3.len(), 5, "must append only the second missing pending message");
        drop(t3);

        // 4. Retry: pending_seq is None -> appends nothing even when pending is non-empty.
        let p4 = root.join("t4.jsonl");
        let mut t4 = Thread::open(&p4).unwrap();
        let mut e4 = t4.append_all(vec![Kind::User { text: "old".into(), files: Vec::new(), turn: None, joined: false, item: None }]).unwrap();
        let m4 = sample_meta(id, &root, Status::Running, Run { pending: vec!["old".into()], pending_seq: None, ..Run::default() });
        reconcile_pending(&mut t4, &m4, &mut e4).unwrap();
        assert_eq!(e4.len(), 1, "Retry (pending_seq: None) must not append User");
        drop(t4);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn remove_and_prune_prompts_report_removal_accurately_and_keep_target() {
        let root = crate::repo_tmp("session-prune-prompts");
        let keep = "prompt.11111111111111111111111111111111.md";
        let orphan = "prompt.22222222222222222222222222222222.md";
        let dir_trap = "prompt.33333333333333333333333333333333.md";
        fs::write(root.join(keep), "keep").unwrap();
        fs::write(root.join(orphan), "orphan").unwrap();
        fs::create_dir(root.join(dir_trap)).unwrap();
        fs::write(root.join(dir_trap).join("child"), "x").unwrap();

        assert!(!remove_prompt_file(&root, "prompt.44444444444444444444444444444444.md"));
        assert!(!remove_prompt_file(&root, dir_trap));
        prune_prompts(&root, Some(keep));
        assert!(root.join(keep).is_file());
        assert!(!root.join(orphan).exists());
        assert!(root.join(dir_trap).is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    /// The disk lost the line before a taken message's noted seq, so the message is written below it; a Core cut off right after that write leaves what it had saved by then, and the next open still finds the line.
    #[test]
    fn a_message_written_below_its_noted_seq_is_found_again() {
        let root = crate::repo_tmp("joined-below");
        let id = format!("{:032x}", 1);
        let home = root.join(&id);
        fs::create_dir(&home).unwrap();
        let body = serde_json::json!({"id": id, "dir": root, "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 1, "turns": 1,
            "joined": [{"item": "i", "message": "look", "turn": 1, "seq": 3}]});
        Thread::open(&home.join(MAIN)).unwrap().append(Kind::User { text: "go".into(), files: Vec::new(), turn: Some(1), joined: false, item: None }).unwrap();
        fs::write(home.join(META), body.to_string()).unwrap();
        let open = |refuse: bool| {
            let Stored { mut meta, run } = serde_json::from_slice::<Stored<Meta>>(&fs::read(home.join(META)).unwrap()).unwrap();
            meta.run = run;
            let mut thread = Thread::open(&home.join(MAIN)).unwrap();
            if refuse {
                thread.refuse_next(|| {});
            }
            reconcile_joined(&root, &mut thread, &mut meta, &mut Vec::new()).is_ok()
        };
        let refused = !open(true);
        let left = fs::read(home.join(META)).unwrap();
        let first = open(false);
        fs::write(home.join(META), left).unwrap();
        let second = open(false);
        let seqs: Vec<u64> = store::read(&home.join(MAIN), 0, 100).unwrap().into_iter().filter(|e| matches!(&e.kind, Kind::User { item: Some(i), .. } if i == "i")).map(|e| e.seq).collect();
        fs::remove_dir_all(&root).unwrap();
        assert!(refused && first && second);
        assert_eq!(seqs, [2]);
    }
}

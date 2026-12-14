//! Session directory layout, metadata persistence, path canonicalization, and id helpers.

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tracing::{error, info};

use super::{Meta, Run, SessionError, swarm};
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
        .and_then(|thread| swarm::seats(&home, &meta.workers).map(|seats| (thread, seats)))
        .and_then(|made| save(root, meta).map(|()| made));
    made.map_err(|e| {
        if let Err(r) = discard(&home) {
            error!(dir = %home.display(), error = %format!("{r:#}"), "cannot remove a half-created session");
        }
        SessionError::Store(e)
    })
}

/// Appends any `pending` User events starting at `pending_seq` that did not reach `main.jsonl` before a crash.
pub(super) fn reconcile_pending(thread: &mut Thread, meta: &Meta, events: &mut Vec<store::Event>) -> anyhow::Result<()> {
    let Some(start_seq) = meta.run.pending_seq else { return Ok(()) };
    if meta.status != Status::Running || meta.run.pending.is_empty() {
        return Ok(());
    }
    let present = events
        .iter()
        .filter(|e| e.seq >= start_seq && matches!(e.kind, Kind::User { .. }))
        .count();
    if present >= meta.run.pending.len() {
        return Ok(());
    }
    let missing: Vec<Kind> = meta.run.pending[present..].iter().cloned().map(|text| Kind::User { text }).collect();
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

pub(super) fn save(root: &Path, meta: &Meta) -> anyhow::Result<()> {
    let path = root.join(&meta.id).join(META);
    let body = serde_json::to_vec_pretty(&Stored { meta, run: meta.run.clone() }).context("encode session")?;
    home::write_file(&path, &body).with_context(|| format!("write {}", path.display()))
}

/// The resolved directory; on Windows a plain drive path drops the `\\?\` prefix agents may not accept.
pub(crate) fn canonical(dir: &Path) -> std::io::Result<PathBuf> {
    let path = fs::canonicalize(dir)?;
    #[cfg(windows)]
    {
        if let Some(rest) = path.to_str().and_then(|p| p.strip_prefix(r"\\?\"))
            && rest.as_bytes().get(1) == Some(&b':')
        {
            return Ok(PathBuf::from(rest));
        }
    }
    Ok(path)
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 16 random bytes in hex; session ids and `ely ask` tickets.
pub(crate) fn new_id() -> anyhow::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).context("random session id")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub(super) fn now() -> anyhow::Result<u64> {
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
            retrying: false,
            acp: None,
            base: None,
            workflow: None,
            workers: Vec::new(),
            goal: false,
            tasks: None,
            progress: None,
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
        assert_eq!(e1[0].kind, Kind::User { text: "first".into() });
        drop(t1);

        // 2. Complete: thread already has all pending Users + Status -> appends nothing.
        let p2 = root.join("t2.jsonl");
        let mut t2 = Thread::open(&p2).unwrap();
        let mut e2 = t2.append_all(vec![Kind::User { text: "a".into() }, Kind::Status { status: Status::Running }]).unwrap();
        let m2 = sample_meta(id, &root, Status::Running, Run { pending: vec!["a".into()], pending_seq: Some(1), ..Run::default() });
        reconcile_pending(&mut t2, &m2, &mut e2).unwrap();
        assert_eq!(e2.len(), 2, "must not duplicate already-recorded User");
        drop(t2);

        // 3. Partial: 2 pending messages, thread has prior turn + only 1st of new turn -> appends only 2nd.
        let p3 = root.join("t3.jsonl");
        let mut t3 = Thread::open(&p3).unwrap();
        let mut e3 = t3.append_all(vec![
            Kind::User { text: "old".into() },
            Kind::Status { status: Status::Running },
            Kind::Text { text: "ok".into() },
            Kind::User { text: "b".into() },
        ]).unwrap();
        let m3 = sample_meta(id, &root, Status::Running, Run { pending: vec!["b".into(), "c".into()], pending_seq: Some(4), ..Run::default() });
        reconcile_pending(&mut t3, &m3, &mut e3).unwrap();
        let kinds3: Vec<Kind> = e3.iter().map(|e| e.kind.clone()).collect();
        assert_eq!(kinds3.last(), Some(&Kind::User { text: "c".into() }));
        assert_eq!(e3.len(), 5, "must append only the second missing pending message");
        drop(t3);

        // 4. Retry: pending_seq is None -> appends nothing even when pending is non-empty.
        let p4 = root.join("t4.jsonl");
        let mut t4 = Thread::open(&p4).unwrap();
        let mut e4 = t4.append_all(vec![Kind::User { text: "old".into() }]).unwrap();
        let m4 = sample_meta(id, &root, Status::Running, Run { pending: vec!["old".into()], pending_seq: None, ..Run::default() });
        reconcile_pending(&mut t4, &m4, &mut e4).unwrap();
        assert_eq!(e4.len(), 1, "Retry (pending_seq: None) must not append User");
        drop(t4);

        fs::remove_dir_all(&root).unwrap();
    }
}

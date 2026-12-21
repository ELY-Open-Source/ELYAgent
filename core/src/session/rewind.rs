use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use serde::{Deserialize, Serialize};
use tracing::{error, info};

use super::disk::{canonical, plain, save};
use super::{GitCall, Live, Meta, SessionError, Sessions, busy};
use crate::checkpoint::{self, Partly, Spot};
use crate::files::FilesError;
use crate::store::Status;

const REWOUND: &str = include_str!("../rewound.md");
const REWOUND_UNDO: &str = include_str!("../rewound_undo.md");

/// A file rewind the agent is told about in its next prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Rewound {
    /// Back to before this turn.
    Turn(u64),
    /// The last rewind was undone.
    Undone,
}

impl Rewound {
    pub(super) fn text(self) -> String {
        match self {
            Self::Turn(n) => REWOUND.trim_end().replace("{turn}", &n.to_string()),
            Self::Undone => REWOUND_UNDO.trim_end().to_owned(),
        }
    }
}

/// A rewind (`turn`) or undo (None) under way, with the commit `undo` named before it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Restoring {
    pub turn: Option<u64>,
    pub undo: Option<String>,
}

/// Settles a rewind or undo the last Core left under way: an undo already saved only lacks the removal of its undo point; an unsaved undo, or a rewind that replaced `undo`, may have changed files and stays undoable part way; a rewind that left `undo` as it was changed none.
pub(super) fn settle(root: &Path, data: &Path, meta: &mut Meta) -> anyhow::Result<()> {
    let Some(left) = meta.run.restoring.clone() else { return Ok(()) };
    let home = plain(root.join(&meta.id));
    let spot = canonical(data).map_err(|e| FilesError::Io(format!("resolve {}: {e}", data.display()))).and_then(|data| inside(&meta.dir, &data));
    let moved = spot.and_then(|exclude| {
        let spot = Spot { dir: &meta.dir, home: &home, session: &meta.id, exclude };
        match (left.turn, &left.undo) {
            (None, Some(undo)) if meta.undoable.is_none() => spot.unmark_left(undo).map(|_| false),
            (None, _) => Ok(true),
            (Some(_), _) => spot.marked().map(|now| now != left.undo),
        }
    });
    let moved = match moved {
        Ok(moved) => moved,
        Err(e) => {
            error!(session = %meta.id, error = %e, "cannot read the undo point of the rewind the last Core left under way; it is settled on the next start");
            return Ok(());
        }
    };
    if moved {
        meta.undoable = left.turn.or(meta.undoable);
        meta.partly = true;
    }
    meta.run.restoring = None;
    save(root, meta)?;
    error!(session = %meta.id, turn = ?left.turn, moved, undoable = ?meta.undoable, "the last Core stopped during a rewind or undo; settled");
    Ok(())
}

/// What checkpoint work on one session needs, taken under the session lock.
#[derive(Clone)]
struct Tracked {
    dir: PathBuf,
    home: PathBuf,
    session: String,
    exclude: Option<String>,
    turns: u64,
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl Tracked {
    /// Runs `work` off the async threads holding the session's checkpoint lock until it ends, even when the awaiting turn is aborted.
    async fn run<T: Send + 'static>(self, what: &'static str, work: impl FnOnce(&Spot) -> Result<T, FilesError> + Send + 'static) -> Result<T, SessionError> {
        let held = self.lock.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let _held = held;
            work(&Spot { dir: &self.dir, home: &self.home, session: &self.session, exclude: self.exclude.clone() })
        })
        .await
        .map_err(|e| SessionError::Store(anyhow::anyhow!("{what} task failed: {e}")))?
        .map_err(SessionError::Files)
    }
}

/// Core's data directory relative to `dir` with `/` when `dir` contains it; refused when `dir` is the data directory or inside it, as a rewind would roll back sessions themselves.
fn inside(dir: &Path, data: &Path) -> Result<Option<String>, FilesError> {
    if dir.starts_with(data) {
        return Err(FilesError::NoCheckpoint(format!("for a directory inside Core's data directory {}", data.display())));
    }
    let Ok(rel) = data.strip_prefix(dir) else { return Ok(None) };
    let parts: Option<Vec<&str>> = rel.components().map(|c| c.as_os_str().to_str()).collect();
    parts.map(|p| Some(p.join("/"))).ok_or_else(|| FilesError::Git(format!("Core's data directory {} is not UTF-8", data.display())))
}

/// The session directory, Core's data directory inside it relative to it, and the session's `session.git` lock.
pub type GitSpot = (PathBuf, Option<String>, Arc<tokio::sync::Mutex<()>>);

impl Sessions {
    /// The session directory, Core's data directory inside it to leave out, and the lock `session.git` holds; a directory inside the data directory is refused.
    pub fn git_spot(&self, id: &str) -> Result<GitSpot, SessionError> {
        let live = self.lock();
        let s = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let data = self.root.parent().unwrap_or(&self.root);
        let data = canonical(data).map_err(|e| SessionError::Files(FilesError::Io(format!("resolve {}: {e}", data.display()))))?;
        if s.meta.dir.starts_with(&data) {
            return Err(SessionError::Files(FilesError::Git(format!("the session directory is inside Core's data directory {}", data.display()))));
        }
        Ok((s.meta.dir.clone(), inside(&s.meta.dir, &data).map_err(SessionError::Files)?, s.git.clone()))
    }

    /// Refuses `session.git` on a deleted session or once Core closes, and a write while this session's turn, rewind or Workers, or another session in its directory or one containing it or inside it, run; called with the session's git lock held, the call holds the returned guard until it ends, and a write keeps turns and rewinds from starting there meanwhile.
    pub fn git_check(&self, id: &str, write: bool) -> Result<GitCall, SessionError> {
        let live = self.lock();
        let s = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        if self.closing.load(Ordering::SeqCst) {
            return Err(SessionError::Closing);
        }
        if write {
            if s.turn.is_some() || s.meta.status == Status::Running || s.rewinding || s.seats.values().any(|seat| seat.running) {
                return Err(SessionError::Running(id.to_owned()));
            }
            busy(&live, &s.meta.dir, id, true)?;
            s.git_writing.store(true, Ordering::SeqCst);
        }
        Ok(GitCall { _working: self.work(), writing: write.then(|| s.git_writing.clone()) })
    }

    fn tracked(&self, id: &str, s: &Live) -> Result<Tracked, SessionError> {
        s.meta.base.as_ref().ok_or(SessionError::Files(FilesError::NoGit))?;
        let data = self.root.parent().unwrap_or(&self.root);
        let data = canonical(data).map_err(|e| SessionError::Files(FilesError::Io(format!("resolve {}: {e}", data.display()))))?;
        Ok(Tracked {
            dir: s.meta.dir.clone(),
            home: plain(self.root.join(id)),
            session: id.to_owned(),
            exclude: inside(&s.meta.dir, &data).map_err(SessionError::Files)?,
            turns: s.meta.run.turns,
            lock: s.checkpoints.clone(),
        })
    }

    /// Records the repository's common git directory, where delete finds the refs even after the session directory is gone, keeping earlier ones.
    fn remember_git(&self, id: &str, spot: &Spot) -> Result<(), FilesError> {
        let git = spot.common_dir()?;
        let mut live = self.lock();
        let Some(s) = live.get_mut(id).filter(|s| s.meta.run.git_dir.as_ref() != Some(&git)) else { return Ok(()) };
        let mut meta = s.meta.clone();
        meta.run.old_git_dirs.retain(|d| *d != git);
        if let Some(old) = meta.run.git_dir.replace(git.clone()) {
            info!(session = %id, old = %old.display(), new = %git.display(), "checkpoints now in another repository; the old one is kept for delete");
            meta.run.old_git_dirs.push(old);
        }
        s.save_meta(&self.root, &meta, false).map_err(|e| FilesError::Io(format!("save the session's git directory: {e:#}")))?;
        s.meta = meta;
        Ok(())
    }

    /// Takes the checkpoint before turn `turn` once when the session has a git base, also while it is deleted; once the checkpoint lock is held the git work is queued and runs to its end even if this call is cancelled, logging there a failure that leaves the turn without one, and a call cancelled while waiting for the lock leaves the turn to the next call.
    pub(super) async fn checkpoint(self: &Arc<Self>, id: &str, turn: u64) {
        let tracked = {
            let mut live = self.lock();
            let Some(s) = live.get_mut(id) else { return error!(session = %id, turn, "session gone; no checkpoint for this turn") };
            let tracked = self.tracked(id, s);
            if tracked.is_err() {
                s.checkpointed = turn;
            }
            tracked
        };
        let tracked = match tracked {
            Ok(tracked) => tracked,
            Err(SessionError::Files(FilesError::NoGit)) => return,
            Err(e) => return error!(session = %id, turn, error = %e, "no checkpoint for this turn"),
        };
        let (sessions, owned) = (self.clone(), id.to_owned());
        let taken = tracked.run("checkpoint", move |spot| {
            if sessions.lock().get(&owned).is_none_or(|s| s.checkpointed >= turn) {
                return Ok(());
            }
            let taken = sessions.remember_git(&owned, spot).and_then(|()| spot.take(&turn.to_string()).map(drop));
            if let Err(e) = &taken {
                error!(session = %owned, turn, error = %e, "checkpoint failed; this turn has no changes view or rewind point");
            }
            if let Some(s) = sessions.lock().get_mut(&owned) {
                s.checkpointed = turn;
            }
            Ok(())
        });
        if let Err(e) = taken.await {
            error!(session = %id, turn, error = %e, "checkpoint task failed; this turn has no changes view or rewind point");
        }
    }

    /// The file changes of turn `turn`: to the next turn's checkpoint, or to the files now for the latest turn.
    pub async fn turn_diff(&self, id: &str, turn: u64) -> Result<String, SessionError> {
        let tracked = {
            let live = self.lock();
            self.tracked(id, live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?)?
        };
        let turns = tracked.turns;
        tracked.run("turn diff", move |spot| spot.diff(turn, turns)).await
    }

    /// Restores the session's files to before turn `turn`, or undoes the last rewind when `turn` is None; refused while a turn or Worker runs, for an undo with no rewind to undo, and for a turn wholly rewound and not yet undone; a turn rewound part way is tried again keeping its undo point.
    pub async fn rewind(self: &Arc<Self>, id: &str, turn: Option<u64>) -> Result<(), SessionError> {
        let start = {
            let mut live = self.lock();
            let s = live.get(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            let tracked = self.tracked(id, s)?;
            if s.turn.is_some() || s.rewinding || s.git_writing.load(Ordering::SeqCst) || s.seats.values().any(|seat| seat.running) {
                return Err(SessionError::Running(id.to_owned()));
            }
            if self.closing.load(Ordering::SeqCst) {
                return Err(SessionError::Closing);
            }
            match turn {
                None if s.meta.undoable.is_none() => return Err(SessionError::Invalid("no rewind to undo".into())),
                Some(n) if Some(n) == s.meta.undoable && !s.meta.partly => return Err(SessionError::Invalid(format!("turn {n} is already rewound; undo it first"))),
                _ => {}
            }
            let retry = turn.is_some() && turn == s.meta.undoable;
            let check = !s.meta.partly;
            busy(&live, &s.meta.dir, id, true)?;
            live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?.rewinding = true;
            (tracked, retry, check)
        };
        let (tracked, retry, check) = start;
        let marked = tracked.clone().run("rewind start", |spot| spot.marked()).await;
        let begun = marked.and_then(|undo| {
            let mut live = self.lock();
            let s = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            s.meta.run.restoring = Some(Restoring { turn, undo });
            save(&self.root, &s.meta).map_err(SessionError::Store)
        });
        if let Err(e) = begun {
            if let Some(s) = self.lock().get_mut(id) {
                s.rewinding = false;
                s.meta.run.restoring = None;
            }
            return Err(e);
        }
        let restored = tracked
            .clone()
            .run("rewind", move |spot| match turn {
                Some(n) => spot.rewind(&n.to_string(), retry).map(|partly| (partly, None)),
                None => spot.undo(check).map(|(partly, undone)| (partly, Some(undone))),
            })
            .await;
        let undone = {
            let mut live = self.lock();
            let s = live.get_mut(id).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
            s.rewinding = false;
            if !matches!(&restored, Ok((None, Some(_)))) {
                s.meta.run.restoring = None;
            }
            if let (None, Err(SessionError::Files(FilesError::NoCheckpoint(_)))) = (turn, &restored) {
                error!(session = %id, undoable = ?s.meta.undoable, "the undo point is gone though the session offers it; the rewind is no longer undoable and the files stay as they are");
                s.meta.undoable = None;
                s.meta.partly = false;
                s.publish_meta();
                save(&self.root, &s.meta).map_err(SessionError::Store)?;
            }
            let (after, undone) = match restored {
                Ok(done) => done,
                Err(e) => {
                    save(&self.root, &s.meta).map_err(SessionError::Store)?;
                    return Err(e);
                }
            };
            let partly = after.is_some();
            s.meta.run.rewound = (!partly).then(|| turn.map_or(Rewound::Undone, Rewound::Turn));
            s.meta.undoable = turn.or(s.meta.undoable.filter(|_| partly));
            s.meta.partly = partly;
            s.publish_meta();
            info!(session = %id, ?turn, "session files rewound");
            save(&self.root, &s.meta).map_err(SessionError::Store)?;
            if let Some(Partly(e)) = after {
                error!(session = %id, ?turn, error = %e, "rewind or undo failed part way; the undo point stays, so an undo brings the files from before the rewind back");
                return Err(SessionError::Files(e));
            }
            let Some(undone) = undone else { return Ok(()) };
            s.rewinding = true;
            undone
        };
        let removed = tracked.run("unmark", move |spot| spot.unmark(&undone)).await;
        let mut live = self.lock();
        let Some(s) = live.get_mut(id) else { return removed };
        s.rewinding = false;
        if let Err(e) = &removed {
            error!(session = %id, error = %e, "undo saved but its undo point was not removed; the next start removes it");
            return removed;
        }
        s.meta.run.restoring = None;
        save(&self.root, &s.meta).map_err(SessionError::Store)
    }

    /// Deletes the checkpoint refs of a session being deleted, after any checkpoint work still running on it.
    pub(super) async fn remove_checkpoints(&self, id: &str) -> Result<(), SessionError> {
        let lock = self.lock().get(id).map(|s| s.checkpoints.clone()).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let _held = lock.lock_owned().await;
        let dirs: Vec<PathBuf> = self.lock().get(id).map(|s| s.meta.run.old_git_dirs.iter().chain(&s.meta.run.git_dir).cloned().collect()).unwrap_or_default();
        let session = id.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut done = Vec::new();
            for git in &dirs {
                match checkpoint::remove(git, &session) {
                    Ok(refs) => done.push((git, refs)),
                    Err(e) => {
                        for (git, refs) in &done {
                            if let Err(r) = checkpoint::put_back(git, refs) {
                                error!(session = %session, git = %git.display(), error = %r, "cannot put deleted checkpoint refs back; they are lost");
                            }
                        }
                        return Err(e);
                    }
                }
            }
            Ok(())
        })
        .await
            .map_err(|e| SessionError::Store(anyhow::anyhow!("checkpoint removal task failed: {e}")))?
            .map_err(SessionError::Files)
    }
}

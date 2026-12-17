//! Per-turn checkpoints of a session directory as commits under hidden refs `refs/ely/<session>/<turn>`, taken through a private index made afresh for each piece of work.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use tracing::{info, warn};

use crate::files::{FilesError, pinned, run_env, tree_diff};
use crate::session::new_id;

/// The checkpoint taken before the last rewind, so it can be undone.
pub const UNDO: &str = "undo";

const IDENTITY: [(&str, &str); 4] = [("GIT_AUTHOR_NAME", "ely"), ("GIT_AUTHOR_EMAIL", "ely@localhost"), ("GIT_COMMITTER_NAME", "ely"), ("GIT_COMMITTER_EMAIL", "ely@localhost")];

/// A session directory's checkpoints: the session home its private indexes live in and a path under the directory to leave out (Core's own data).
pub struct Spot<'a> {
    pub dir: &'a Path,
    pub home: &'a Path,
    pub session: &'a str,
    pub exclude: Option<String>,
}

fn text(out: Vec<u8>) -> Result<String, FilesError> {
    String::from_utf8(out).map(|s| s.trim().to_owned()).map_err(|_| FilesError::Git("git output is not UTF-8".to_owned()))
}

/// A private index file or its lock, `checkpoint.<name>.index[.lock]`; also the single `checkpoint.index` of older versions.
fn private(name: &str) -> bool {
    name.starts_with("checkpoint.") && (name.ends_with(".index") || name.ends_with(".index.lock"))
}

fn discard(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

impl Spot<'_> {
    fn reference(&self, name: &str) -> String {
        format!("refs/ely/{}/{name}", self.session)
    }

    fn pathspec(&self) -> Vec<String> {
        std::iter::once(".".to_owned()).chain(self.exclude.iter().map(|p| format!(":(exclude,literal){p}"))).collect()
    }

    fn git(&self, args: &[&str], ok: &[i32], index: Option<&Path>) -> Result<Vec<u8>, FilesError> {
        let mut env: Vec<(&str, &OsStr)> = IDENTITY.iter().map(|(k, v)| (*k, OsStr::new(v))).collect();
        if let Some(index) = index {
            env.push(("GIT_INDEX_FILE", index.as_os_str()));
        }
        run_env(self.dir, args, ok, &env)
    }

    /// Runs `work` with a private index under a new random name, after removing those earlier work left (a git of a killed Core may still write its own, never this one); removes it after.
    fn indexed<T>(&self, work: impl FnOnce(&Path) -> Result<T, FilesError>) -> Result<T, FilesError> {
        let list = |e: io::Error| FilesError::Io(format!("list {}: {e}", self.home.display()));
        for entry in fs::read_dir(self.home).map_err(list)? {
            let path = entry.map_err(list)?.path();
            if path.file_name().and_then(OsStr::to_str).is_some_and(private) {
                discard(&path).map_err(|e| FilesError::Io(format!("remove {}: {e}", path.display())))?;
                info!(path = %path.display(), "private index left by earlier checkpoint work removed");
            }
        }
        let name = new_id().map_err(|e| FilesError::Io(format!("name a private index: {e:#}")))?;
        let index = self.home.join(format!("checkpoint.{name}.index"));
        let done = work(&index);
        if let Err(e) = discard(&index) {
            warn!(path = %index.display(), error = %e, "private index not removed; the next checkpoint work removes it");
        }
        done
    }

    /// Records the files under the directory now as a commit through the new private index `index` started from `from` (HEAD when None): its files are recorded even if ignored now, other ignored files are not; the user's index, HEAD and branches stay as they are.
    fn commit(&self, index: &Path, from: Option<&str>) -> Result<String, FilesError> {
        let start = match from {
            Some(commit) => commit.to_owned(),
            None => text(self.git(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], &[0, 1], None)?)?,
        };
        if !start.is_empty() {
            self.git(&["read-tree", &start], &[0], Some(index))?;
        }
        let spec = self.pathspec();
        let mut add = vec!["-c", "core.autocrlf=false", "add", "-A", "--"];
        add.extend(spec.iter().map(String::as_str));
        self.git(&add, &[0], Some(index))?;
        let tree = text(self.git(&["write-tree"], &[0], Some(index))?)?;
        text(self.git(&["commit-tree", "--no-gpg-sign", &tree, "-m", "ely checkpoint"], &[0], None)?)
    }

    fn find(&self, name: &str) -> Result<Option<String>, FilesError> {
        let out = text(self.git(&["rev-parse", "--verify", "--quiet", &format!("{}^{{commit}}", self.reference(name))], &[0, 1], None)?)?;
        Ok((!out.is_empty()).then_some(out))
    }

    fn need(&self, name: &str) -> Result<String, FilesError> {
        self.find(name)?.ok_or_else(|| FilesError::NoCheckpoint(name.to_owned()))
    }

    fn mark(&self, name: &str, commit: &str) -> Result<(), FilesError> {
        self.git(&["update-ref", &self.reference(name), commit], &[0], None).map(drop)
    }

    /// Takes the checkpoint `name`; returns its commit.
    pub fn take(&self, name: &str) -> Result<String, FilesError> {
        pinned(self.dir, || {
            self.indexed(|index| {
                let id = self.commit(index, None)?;
                self.mark(name, &id)?;
                info!(dir = %self.dir.display(), session = %self.session, checkpoint = name, commit = %id, "checkpoint taken");
                Ok(id)
            })
        })
    }

    /// The changes of `turn` up to the checkpoint of the next turn, or to the files now when `turn` is the latest of `turns`.
    pub fn diff(&self, turn: u64, turns: u64) -> Result<String, FilesError> {
        pinned(self.dir, || {
            if turn == 0 || turn > turns {
                return Err(FilesError::NoCheckpoint(turn.to_string()));
            }
            let from = self.need(&turn.to_string())?;
            let to = if turn == turns { self.indexed(|index| self.commit(index, None))? } else { self.need(&(turn + 1).to_string())? };
            let out = tree_diff(self.dir, &[&from, &to])?;
            info!(dir = %self.dir.display(), session = %self.session, turn, bytes = out.len(), "turn diff taken");
            Ok(String::from_utf8_lossy(&out).into_owned())
        })
    }

    /// The repository's common git directory, where `refs/ely` lives for every linked work tree.
    pub fn common_dir(&self) -> Result<PathBuf, FilesError> {
        Ok(PathBuf::from(text(self.git(&["rev-parse", "--path-format=absolute", "--git-common-dir"], &[0], None)?)?))
    }

    /// Restores the files to checkpoint `name`. The files now become the `undo` checkpoint first, started from the target so it holds every path the restore rewrites or deletes; an undo keeps the old `undo` until it succeeds. `Ok(Some(e))` means the files were restored and only recording `undo` failed.
    pub fn rewind(&self, name: &str) -> Result<Option<FilesError>, FilesError> {
        pinned(self.dir, || self.indexed(|index| {
            let target = self.need(name)?;
            let now = self.commit(index, Some(&target))?;
            if name != UNDO {
                self.mark(UNDO, &now)?;
            }
            let tree = |c: &str| self.git(&["rev-parse", &format!("{c}^{{tree}}")], &[0], None).and_then(text);
            if tree(&target)? != tree(&now)? {
                let source = format!("--source={target}");
                let mut restore = vec!["-c", "core.autocrlf=false", "restore", &source, "--worktree", "--no-overlay", "--"];
                let spec = self.pathspec();
                restore.extend(spec.iter().map(String::as_str));
                self.git(&restore, &[0], Some(index))?;
                std::fs::create_dir_all(self.dir).map_err(|e| FilesError::Io(format!("recreate {} after git removed it as empty: {e}", self.dir.display())))?;
            }
            info!(dir = %self.dir.display(), session = %self.session, checkpoint = name, commit = %target, undo = %now, "files rewound");
            Ok(match name == UNDO {
                true => self.mark(UNDO, &now).err(),
                false => None,
            })
        }))
    }
}

/// Deletes every checkpoint ref of `session` in the common git directory `git`; one already gone has none left.
pub fn remove(git: &Path, session: &str) -> Result<(), FilesError> {
    if !git.exists() {
        info!(git = %git.display(), %session, "git directory gone; no checkpoint refs to remove");
        return Ok(());
    }
    let dir = format!("--git-dir={}", git.display());
    let out = text(run_env(git, [dir.as_str(), "for-each-ref", "--format=%(refname)", &format!("refs/ely/{session}/")], &[0], &[])?)?;
    for name in out.lines() {
        run_env(git, [dir.as_str(), "update-ref", "-d", name], &[0], &[])?;
    }
    info!(git = %git.display(), %session, refs = out.lines().count(), "checkpoints removed");
    Ok(())
}

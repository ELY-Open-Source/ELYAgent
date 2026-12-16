//! Per-turn checkpoints of a session directory as commits under hidden refs `refs/ely/<session>/<turn>`, taken through a private index.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use tracing::info;

use crate::files::{FilesError, pinned, run_env, tree_diff};

/// The checkpoint taken before the last rewind, so it can be undone.
pub const UNDO: &str = "undo";

const IDENTITY: [(&str, &str); 4] = [("GIT_AUTHOR_NAME", "ely"), ("GIT_AUTHOR_EMAIL", "ely@localhost"), ("GIT_COMMITTER_NAME", "ely"), ("GIT_COMMITTER_EMAIL", "ely@localhost")];

/// A session directory's checkpoints: its private index file and a path under it to leave out (Core's own data).
pub struct Spot<'a> {
    pub dir: &'a Path,
    pub index: &'a Path,
    pub session: &'a str,
    pub exclude: Option<String>,
}

fn text(out: Vec<u8>) -> Result<String, FilesError> {
    String::from_utf8(out).map(|s| s.trim().to_owned()).map_err(|_| FilesError::Git("git output is not UTF-8".to_owned()))
}

/// Removes an index file left by earlier work, if any.
fn clear(index: &Path) -> Result<(), FilesError> {
    match fs::remove_file(index) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(FilesError::Io(format!("remove {}: {e}", index.display()))),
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

    /// Records the files under the directory now as a commit through a fresh private index started from `from` (HEAD when None): its files are recorded even if ignored now, other ignored files are not; the user's index, HEAD and branches stay as they are.
    fn commit(&self, from: Option<&str>) -> Result<String, FilesError> {
        clear(self.index)?;
        let start = match from {
            Some(commit) => commit.to_owned(),
            None => text(self.git(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], &[0, 1], None)?)?,
        };
        if !start.is_empty() {
            self.git(&["read-tree", &start], &[0], Some(self.index))?;
        }
        let spec = self.pathspec();
        let mut add = vec!["-c", "core.autocrlf=false", "add", "-A", "--"];
        add.extend(spec.iter().map(String::as_str));
        self.git(&add, &[0], Some(self.index))?;
        let tree = text(self.git(&["write-tree"], &[0], Some(self.index))?)?;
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
            let id = self.commit(None)?;
            self.mark(name, &id)?;
            info!(dir = %self.dir.display(), session = %self.session, checkpoint = name, commit = %id, "checkpoint taken");
            Ok(id)
        })
    }

    /// The changes of `turn` up to the checkpoint of the next turn, or to the files now when `turn` is the latest of `turns`.
    pub fn diff(&self, turn: u64, turns: u64) -> Result<String, FilesError> {
        pinned(self.dir, || {
            if turn == 0 || turn > turns {
                return Err(FilesError::NoCheckpoint(turn.to_string()));
            }
            let from = self.need(&turn.to_string())?;
            let to = if turn == turns { self.commit(None)? } else { self.need(&(turn + 1).to_string())? };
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
        pinned(self.dir, || {
            let target = self.need(name)?;
            let now = self.commit(Some(&target))?;
            if name != UNDO {
                self.mark(UNDO, &now)?;
            }
            let tree = |c: &str| self.git(&["rev-parse", &format!("{c}^{{tree}}")], &[0], None).and_then(text);
            if tree(&target)? != tree(&now)? {
                let source = format!("--source={target}");
                let mut restore = vec!["-c", "core.autocrlf=false", "restore", &source, "--worktree", "--no-overlay", "--"];
                let spec = self.pathspec();
                restore.extend(spec.iter().map(String::as_str));
                self.git(&restore, &[0], Some(self.index))?;
                std::fs::create_dir_all(self.dir).map_err(|e| FilesError::Io(format!("recreate {} after git removed it as empty: {e}", self.dir.display())))?;
            }
            info!(dir = %self.dir.display(), session = %self.session, checkpoint = name, commit = %target, undo = %now, "files rewound");
            Ok(match name == UNDO {
                true => self.mark(UNDO, &now).err(),
                false => None,
            })
        })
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

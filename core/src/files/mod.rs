//! Read-only views of a session directory: its tree, one text file, and the diff since the session began.

use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use tracing::warn;

use crate::session::canonical;

mod git;
mod read;
#[cfg(test)]
mod props;
#[cfg(test)]
mod spawns;
#[cfg(test)]
mod tests;
mod tree;
#[cfg(all(test, target_os = "linux"))]
mod walk_opens;

#[cfg(test)]
pub(crate) use git::git_env;
pub(crate) use git::{LOCAL_ENV, path, run_env, run_input, run_input_env, run_user, tree_diff};
pub use git::{base, diff};
pub(crate) use read::open;
pub use read::{locate, read};
pub use tree::{FIND_ROWS, FIND_SCAN, find, tree};

/// Largest file `read` returns, in bytes.
pub const MAX_READ: u64 = 1024 * 1024;

#[derive(Debug)]
pub enum FilesError {
    NotFound(String),
    /// The path leaves the session directory, lexically or through a link.
    Outside(String),
    NotFile(String),
    TooLarge { path: String, len: u64, limit: u64 },
    NotText(String),
    /// Text whose JSON escaping takes `len` bytes, over the `limit` of one reply.
    ControlChars { path: String, len: u64, limit: u64 },
    /// No diff: the session has no base commit, or its directory is no longer in a git work tree, or git is not installed.
    NoGit,
    /// No checkpoint was taken for this point: a turn number, or `undo` for the state before the last rewind.
    NoCheckpoint(String),
    Git(String),
    Io(String),
    /// Files changed since the last rewind; an undo would overwrite them.
    Changed(Vec<String>),
    /// Files no checkpoint holds lie where a rewind or its undo puts others; it would delete them.
    WouldDelete(Vec<String>),
}

impl fmt::Display for FilesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let few = |paths: &[String]| {
            let more = paths.len().saturating_sub(10);
            (paths[..paths.len() - more].join(", "), if more > 0 { format!(" (and {more} more)") } else { String::new() })
        };
        match self {
            Self::NotFound(p) => write!(f, "{p} does not exist"),
            Self::Outside(p) => write!(f, "{p} is outside the session directory"),
            Self::NotFile(p) => write!(f, "{p} is not a regular file"),
            Self::TooLarge { path, len, limit } => write!(f, "{path} is {len} bytes; the limit is {limit}"),
            Self::NotText(p) => write!(f, "{p} is not UTF-8 text"),
            Self::ControlChars { path, len, limit } => write!(f, "{path} escapes to {len} bytes of JSON; the limit is {limit}"),
            Self::NoGit => write!(f, "the session has no diff base, its directory is no longer in a git work tree, or git is not installed"),
            Self::NoCheckpoint(at) => write!(f, "no checkpoint {at} in this session"),
            Self::Git(m) => write!(f, "git: {m}"),
            Self::Io(m) => f.write_str(m),
            Self::Changed(paths) => {
                let (shown, more) = few(paths);
                write!(f, "{shown} changed since the rewind; undo would overwrite them{more}")
            }
            Self::WouldDelete(paths) => {
                let (shown, more) = few(paths);
                write!(f, "continuing would delete unsaved {shown}{more}; nothing changed, move them away and try again")
            }
        }
    }
}

impl std::error::Error for FilesError {}

fn io(what: impl fmt::Display) -> impl FnOnce(io::Error) -> FilesError {
    move |e| FilesError::Io(format!("{what}: {e}"))
}

/// The session directory resolved; refused once it or a parent has become a link.
fn root(dir: &Path) -> Result<PathBuf, FilesError> {
    if canonical(dir).map_err(io(format!("resolve {}", dir.display())))? != dir {
        warn!(dir = %dir.display(), "session directory now resolves elsewhere; refused");
        return Err(FilesError::Outside(dir.display().to_string()));
    }
    fs::canonicalize(dir).map_err(io(format!("resolve {}", dir.display())))
}

/// Runs `work` on the session directory, checking before and after that it still resolves to itself.
pub(crate) fn pinned<T>(dir: &Path, work: impl FnOnce() -> Result<T, FilesError>) -> Result<T, FilesError> {
    root(dir)?;
    let out = work()?;
    root(dir)?;
    Ok(out)
}

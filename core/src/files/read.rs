use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use tracing::{debug, warn};

use super::{FilesError, MAX_READ, io, root};
use crate::store::identity;

/// The resolved path of the regular file `rel`, which may not leave `dir` by `..`, an absolute path or a link.
pub fn locate(dir: &Path, rel: &str) -> Result<PathBuf, FilesError> {
    let lexical = Path::new(rel);
    if lexical.as_os_str().is_empty() || lexical.components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) {
        warn!(dir = %dir.display(), path = rel, "path outside the session directory refused");
        return Err(FilesError::Outside(rel.to_owned()));
    }
    let path = resolve(dir, rel)?;
    if !fs::metadata(&path).map_err(io(format!("stat {rel}")))?.is_file() {
        return Err(FilesError::NotFile(rel.to_owned()));
    }
    Ok(path)
}

/// Most JSON-escaped bytes of a file's text, leaving room in a reply for its envelope.
const SHOWN: usize = crate::server::PAGE_BYTES - 1024;

/// A UTF-8 text file of at most MAX_READ bytes, whose JSON escaping fits SHOWN, found by `locate`.
pub fn read(dir: &Path, rel: &str) -> Result<String, FilesError> {
    let path = locate(dir, rel)?;
    let file = open(&path).map_err(io(format!("open {rel}")))?;
    let meta = file.metadata().map_err(io(format!("stat {rel}")))?;
    if !meta.is_file() {
        return Err(FilesError::NotFile(rel.to_owned()));
    }
    let now = open(&resolve(dir, rel)?).map_err(io(format!("open {rel}")))?;
    let id = |f: &File| identity(f, Path::new(rel)).map_err(|e| FilesError::Io(format!("{e:#}")));
    if id(&file)? != id(&now)? {
        warn!(dir = %dir.display(), path = rel, "file changed into another while it was opened; refused");
        return Err(FilesError::Outside(rel.to_owned()));
    }
    if meta.len() > MAX_READ {
        return Err(FilesError::TooLarge { path: rel.to_owned(), len: meta.len(), limit: MAX_READ });
    }
    let mut bytes = Vec::new();
    file.take(MAX_READ + 1).read_to_end(&mut bytes).map_err(io(format!("read {rel}")))?;
    if bytes.len() as u64 > MAX_READ {
        return Err(FilesError::TooLarge { path: rel.to_owned(), len: bytes.len() as u64, limit: MAX_READ });
    }
    if bytes.contains(&0) {
        return Err(FilesError::NotText(rel.to_owned()));
    }
    let text = String::from_utf8(bytes).map_err(|_| FilesError::NotText(rel.to_owned()))?;
    let escaped = serde_json::to_string(&text).map_err(|e| FilesError::Io(format!("encode {rel}: {e}")))?.len();
    if escaped > SHOWN {
        warn!(dir = %dir.display(), path = rel, bytes = text.len(), escaped, "file escapes past one reply");
        return Err(FilesError::ControlChars { path: rel.to_owned(), len: escaped as u64, limit: SHOWN as u64 });
    }
    debug!(dir = %dir.display(), path = rel, bytes = text.len(), "file read");
    Ok(text)
}

/// The resolved target of `rel`, refused unless it lies in the session directory.
pub(super) fn resolve(dir: &Path, rel: &str) -> Result<PathBuf, FilesError> {
    let root = root(dir)?;
    let path = match fs::canonicalize(root.join(rel)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(FilesError::NotFound(rel.to_owned())),
        Err(e) => return Err(FilesError::Io(format!("resolve {rel}: {e}"))),
        Ok(p) => p,
    };
    if !path.starts_with(&root) {
        warn!(dir = %dir.display(), path = rel, target = %path.display(), "read through a link out of the session directory refused");
        return Err(FilesError::Outside(rel.to_owned()));
    }
    Ok(path)
}

/// Opens without blocking on a FIFO swapped in after the check.
pub(crate) fn open(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    options.open(path)
}

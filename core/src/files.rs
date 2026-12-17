//! Read-only views of a session directory: its tree, one text file, and the diff since the session began.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};

use ignore::WalkBuilder;
use tracing::{debug, info, warn};

use crate::protocol::FileEntry;
use crate::server::PAGE_BYTES;
use crate::session::canonical;
use crate::store::identity;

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
    /// The session has no base commit: its directory was not in a git work tree when it was created.
    NoGit,
    /// No checkpoint was taken for this point: a turn number, or `undo` for the state before the last rewind.
    NoCheckpoint(String),
    Git(String),
    Io(String),
}

impl fmt::Display for FilesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(p) => write!(f, "{p} does not exist"),
            Self::Outside(p) => write!(f, "{p} is outside the session directory"),
            Self::NotFile(p) => write!(f, "{p} is not a regular file"),
            Self::TooLarge { path, len, limit } => write!(f, "{path} is {len} bytes; the limit is {limit}"),
            Self::NotText(p) => write!(f, "{p} is not UTF-8 text"),
            Self::NoGit => write!(f, "the session directory was not in a git work tree when the session began"),
            Self::NoCheckpoint(at) => write!(f, "no checkpoint {at} in this session"),
            Self::Git(m) => write!(f, "git: {m}"),
            Self::Io(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for FilesError {}

fn io(what: impl fmt::Display) -> impl FnOnce(io::Error) -> FilesError {
    move |e| FilesError::Io(format!("{what}: {e}"))
}

/// Variables that point git at another repository, index or object store (`git rev-parse --local-env-vars`).
pub(crate) const LOCAL_ENV: [&str; 15] = [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
];

fn git<I, S>(dir: &Path, args: I) -> io::Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    git_env(dir, args, &[])
}

/// Runs git in `dir` without the caller's repository variables, then with `env` set.
pub(crate) fn git_env<I, S>(dir: &Path, args: I, env: &[(&str, &OsStr)]) -> io::Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).arg("--no-optional-locks").arg("--no-lazy-fetch").args(args).stdin(Stdio::null()).env("LC_ALL", "C").env("LANGUAGE", "C");
    for name in LOCAL_ENV {
        cmd.env_remove(name);
    }
    for (name, value) in env {
        cmd.env(name, value);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    cmd.output()
}

/// Runs git and returns its stdout; an exit code outside `ok` is an error carrying stderr.
fn run<I, S>(dir: &Path, args: I, ok: &[i32]) -> Result<Vec<u8>, FilesError>
where
    I: IntoIterator<Item = S> + Clone,
    S: AsRef<OsStr>,
{
    run_env(dir, args, ok, &[])
}

/// `run` with `env` set for git.
pub(crate) fn run_env<I, S>(dir: &Path, args: I, ok: &[i32], env: &[(&str, &OsStr)]) -> Result<Vec<u8>, FilesError>
where
    I: IntoIterator<Item = S> + Clone,
    S: AsRef<OsStr>,
{
    let line = args.clone().into_iter().map(|a| a.as_ref().to_string_lossy().into_owned()).collect::<Vec<_>>().join(" ");
    let out = git_env(dir, args, env).map_err(|e| FilesError::Git(format!("run git {line}: {e}")))?;
    if !out.status.code().is_some_and(|c| ok.contains(&c)) {
        return Err(FilesError::Git(format!("git {line} exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    debug!(dir = %dir.display(), command = %line, bytes = out.stdout.len(), "git ran");
    Ok(out.stdout)
}

/// The commit a new session's diff is taken against: HEAD, the empty tree in a repository without commits, or None outside a work tree or without git.
pub fn base(dir: &Path) -> Result<Option<String>, FilesError> {
    let inside = match git(dir, ["rev-parse", "--is-inside-work-tree"]) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            info!(dir = %dir.display(), "git is not installed; the session has no diff base");
            return Ok(None);
        }
        Err(e) => return Err(FilesError::Git(format!("run git rev-parse: {e}"))),
        Ok(out) => out,
    };
    let stderr = String::from_utf8_lossy(&inside.stderr);
    if !inside.status.success() && !stderr.contains("not a git repository") {
        return Err(FilesError::Git(format!("git rev-parse --is-inside-work-tree exited with {}: {}", inside.status, stderr.trim())));
    }
    if inside.stdout.trim_ascii() != b"true" {
        info!(dir = %dir.display(), stderr = %stderr.trim(), "not a git work tree; the session has no diff base");
        return Ok(None);
    }
    let base = match run(dir, ["rev-parse", "--verify", "--quiet", "HEAD"], &[0, 1])?.trim_ascii() {
        b"" => run(dir, ["hash-object", "-t", "tree", "--stdin"], &[0])?,
        _ => run(dir, ["rev-parse", "--verify", "HEAD^{commit}"], &[0])?,
    };
    let base = String::from_utf8(base.trim_ascii().to_vec()).map_err(|_| FilesError::Git("commit id is not UTF-8".to_owned()))?;
    info!(dir = %dir.display(), %base, "session diff base");
    Ok(Some(base))
}

/// NUL-separated paths as git wrote them; on Unix they may be any bytes, on Windows git writes UTF-8.
fn paths(out: Vec<u8>) -> Result<Vec<OsString>, FilesError> {
    out.split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| -> Result<OsString, FilesError> {
            #[cfg(unix)]
            return Ok(<OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(p).to_owned());
            #[cfg(windows)]
            String::from_utf8(p.to_vec()).map(OsString::from).map_err(|_| FilesError::Git(format!("path {} is not UTF-8", String::from_utf8_lossy(p))))
        })
        .collect()
}

fn untracked(dir: &Path) -> Result<Vec<OsString>, FilesError> {
    paths(run(dir, ["ls-files", "--others", "--exclude-standard", "-z"], &[0])?)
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

/// The diff from `revs[0]` to the working tree, or to `revs[1]`, limited to `dir` and `PAGE_BYTES`.
pub(crate) fn tree_diff(dir: &Path, revs: &[&str]) -> Result<Vec<u8>, FilesError> {
    let mut args = vec!["-c", "diff.suppressBlankEmpty=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", "--relative"];
    args.extend(revs);
    args.push("--");
    let out = run(dir, args, &[0])?;
    if out.len() > PAGE_BYTES {
        warn!(dir = %dir.display(), bytes = out.len(), limit = PAGE_BYTES, "diff exceeds size limit");
        return Err(FilesError::TooLarge { path: "diff".into(), len: out.len() as u64, limit: PAGE_BYTES as u64 });
    }
    Ok(out)
}

/// The protocol form of `rel`, `/`-separated; None when a part is not UTF-8, as `files.read` could not take it back.
fn slash(rel: &Path) -> Option<String> {
    rel.components().map(|c| c.as_os_str().to_str()).collect::<Option<Vec<_>>>().map(|parts| parts.join("/"))
}

/// Non-root PermissionDenied errors are skipped so locked cache subdirectories do not break the whole file tree.
fn skippable_walk_error(e: &ignore::Error, root: &Path) -> bool {
    match e {
        ignore::Error::WithDepth { depth, err } => *depth > 0 && skippable_walk_error(err, root),
        ignore::Error::WithPath { path, err } => path != root && skippable_walk_error(err, root),
        ignore::Error::Partial(errs) => !errs.is_empty() && errs.iter().all(|err| skippable_walk_error(err, root)),
        ignore::Error::Io(io) => io.kind() == io::ErrorKind::PermissionDenied,
        _ => false,
    }
}

/// Collects relative paths of skipped non-root PermissionDenied entries so the tree omits them and their descendants.
fn skipped_paths(e: &ignore::Error, root: &Path, out: &mut HashSet<String>) {
    match e {
        ignore::Error::WithDepth { err, .. } => skipped_paths(err, root, out),
        ignore::Error::WithPath { path, .. } => {
            if let Ok(rel) = path.strip_prefix(root)
                && let Some(rel) = slash(rel)
                && !rel.is_empty()
            {
                out.insert(rel);
            }
        }
        ignore::Error::Partial(errs) => {
            for err in errs {
                skipped_paths(err, root, out);
            }
        }
        _ => {}
    }
}

/// Whether the walk to `folder` passes through `path` or lists it.
fn on_way(folder: &str, path: &str) -> bool {
    folder == path || folder.starts_with(&format!("{path}/")) || parent_of(path) == folder
}

/// The folder holding `path`, `""` at the root.
fn parent_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// True when `path` is itself a skipped unreadable entry or sits beneath one.
fn under_skipped(path: &str, skipped: &HashSet<String>) -> bool {
    if skipped.is_empty() {
        return false;
    }
    let mut cur = path;
    loop {
        if skipped.contains(cur) {
            return true;
        }
        match cur.rfind('/') {
            Some(i) => cur = &cur[..i],
            None => return false,
        }
    }
}

/// The files and directories directly in folder `sub` of `dir` (the root when None) that .gitignore does not exclude, changed files first; the root also lists every changed file below it; `.git` is left out.
pub fn tree(dir: &Path, base: Option<&str>, sub: Option<&str>) -> Result<Vec<FileEntry>, FilesError> {
    pinned(dir, || {
        let folder = folder(dir, sub)?;
        walk(dir, base, Some(&folder))
    })
}

/// Up to FIND_FILES files anywhere under `dir` that .gitignore does not exclude, for the composer's `@` menu; changed files first.
pub fn find(dir: &Path, base: Option<&str>) -> Result<Vec<FileEntry>, FilesError> {
    pinned(dir, || Ok(walk(dir, base, None)?.into_iter().filter(|e| !e.dir).take(FIND_FILES).collect()))
}

/// Most files `find` walks to and returns.
pub const FIND_FILES: usize = 5000;

/// The checked folder `sub` of `dir`, `/`-separated without a trailing `/`; `""` for the root.
fn folder(dir: &Path, sub: Option<&str>) -> Result<String, FilesError> {
    Ok(match sub.filter(|s| !s.is_empty()) {
        None => String::new(),
        Some(raw) => {
            let sub = raw.strip_suffix('/').unwrap_or(raw);
            let odd = sub.split('/').any(|s| s.is_empty() || s == "." || s == "..");
            if odd || sub.contains('\\') || Path::new(sub).components().any(|c| !matches!(c, Component::Normal(_))) {
                warn!(dir = %dir.display(), path = raw, "folder outside the session directory refused");
                return Err(FilesError::Outside(raw.to_owned()));
            }
            let path = resolve(dir, sub)?;
            if !fs::metadata(&path).map_err(io(format!("stat {sub}")))?.is_dir() {
                return Err(FilesError::NotFound(sub.to_owned()));
            }
            fs::read_dir(&path).map_err(io(format!("list {sub}")))?;
            sub.to_owned()
        }
    })
}

/// Entries directly in `folder`, the root also with every changed file; with no folder, every entry down to FIND_FILES files.
fn walk(dir: &Path, base: Option<&str>, folder: Option<&str>) -> Result<Vec<FileEntry>, FilesError> {
    let depth = folder.map(|f| if f.is_empty() { 1 } else { f.split('/').count() + 1 });

    let changed: Vec<OsString> = match base {
        Some(base) => {
            let mut changed = paths(run(dir, ["diff", "--name-only", "-z", "--relative", "--no-ext-diff", "--no-textconv", base, "--"], &[0])?)?;
            changed.extend(untracked(dir)?);
            changed
        }
        None => Vec::new(),
    };
    let names: HashSet<String> = changed.iter().filter_map(|p| slash(Path::new(p))).collect();
    let (root, want) = (dir.to_path_buf(), folder.map(str::to_owned));
    let walk = WalkBuilder::new(dir)
        .max_depth(depth)
        .standard_filters(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .parents(true)
        .require_git(false)
        .filter_entry(move |e| {
            let utf8 = e.file_name().to_str().is_some();
            if !utf8 {
                warn!(path = %e.path().display(), "name is not UTF-8; left out of the file tree");
            }
            utf8 && e.file_name() != ".git" && e.path().strip_prefix(&root).ok().and_then(slash).is_some_and(|p| p.is_empty() || want.as_deref().is_none_or(|w| on_way(w, &p)))
        })
        .build();
    let mut entries = Vec::new();
    let mut skipped = HashSet::new();
    let mut files = 0;
    for entry in walk {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) if skippable_walk_error(&e, dir) => {
                skipped_paths(&e, dir, &mut skipped);
                warn!(dir = %dir.display(), error = %e, "unreadable entry skipped in file tree");
                continue;
            }
            Err(e) => return Err(FilesError::Io(format!("list {}: {e}", dir.display()))),
        };
        if let Some(e) = entry.error() {
            return Err(FilesError::Io(format!("list {}: {e}", dir.display())));
        }
        let Ok(rel) = entry.path().strip_prefix(dir) else { continue };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let Some(path) = slash(rel) else { continue };
        if folder.is_some_and(|f| parent_of(&path) != f) {
            continue;
        }
        let is_dir = entry.file_type().is_some_and(|t| t.is_dir());
        if is_dir && folder.is_some() {
            match fs::read_dir(entry.path()) {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                    warn!(dir = %dir.display(), %path, error = %e, "unreadable folder skipped in file tree");
                    skipped.insert(path);
                    continue;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(FilesError::Io(format!("list {path}: {e}"))),
            }
        }
        entries.push(FileEntry { changed: !is_dir && names.contains(&path), path, dir: is_dir });
        if folder.is_none() && !is_dir {
            files += 1;
            if files == FIND_FILES {
                info!(dir = %dir.display(), limit = FIND_FILES, "file list stopped at its limit");
                break;
            }
        }
    }
    if !skipped.is_empty() {
        entries.retain(|e| !under_skipped(&e.path, &skipped));
    }
    let mut root_canon = None;
    let mut listed: HashSet<String> = entries.iter().map(|e| e.path.clone()).collect();
    let mut readable: HashSet<String> = entries.iter().filter(|e| e.dir).map(|e| e.path.clone()).collect();
    for rel in changed.iter().filter(|_| folder.is_none_or(str::is_empty)) {
        let rel = Path::new(rel);
        let Some(path) = slash(rel) else {
            warn!(dir = %dir.display(), path = %rel.display(), "changed name is not UTF-8; left out of the file tree");
            continue;
        };
        if listed.contains(&path) {
            continue;
        }
        if under_skipped(&path, &skipped) {
            warn!(dir = %dir.display(), %path, "changed entry under skipped unreadable directory omitted");
            continue;
        }
        if !folders_readable(dir, &path, &mut readable, &mut skipped)? {
            continue;
        }
        let full = dir.join(rel);
        let meta = match fs::symlink_metadata(&full) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                warn!(dir = %dir.display(), %path, error = %e, "unreadable changed entry skipped in file tree");
                continue;
            }
            Err(e) => return Err(FilesError::Io(format!("stat {path}: {e}"))),
            Ok(meta) if meta.is_dir() => {
                debug!(dir = %dir.display(), %path, "changed path is now a folder; its files are listed instead");
                continue;
            }
            Ok(meta) => meta,
        };
        // On case-insensitive volumes a git index entry may differ in casing from the on-disk unreadable directory.
        if !skipped.is_empty() && root_canon.is_none() {
            root_canon = Some(fs::canonicalize(dir).map_err(io(format!("canonicalize {}", dir.display())))?);
        }
        if let Some(root_c) = &root_canon {
            let probe = if meta.file_type().is_symlink() { full.parent().unwrap_or(dir) } else { &full };
            match fs::canonicalize(probe) {
                Ok(real) => {
                    if let Ok(real_rel) = real.strip_prefix(root_c)
                        && let Some(real_path) = slash(real_rel)
                        && under_skipped(&real_path, &skipped)
                    {
                        warn!(dir = %dir.display(), %path, resolved = %real_path, "changed entry resolving inside skipped unreadable directory omitted");
                        continue;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                    warn!(dir = %dir.display(), %path, error = %e, "unreadable changed entry skipped in file tree");
                    continue;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(FilesError::Io(format!("canonicalize {path}: {e}"))),
            }
        }
        debug!(dir = %dir.display(), %path, "changed file under an ignore rule listed");
        for parent in rel.ancestors().skip(1).filter_map(slash).filter(|p| !p.is_empty()) {
            if listed.insert(parent.clone()) {
                entries.push(FileEntry { path: parent, dir: true, changed: false });
            }
        }
        listed.insert(path.clone());
        entries.push(FileEntry { path, dir: false, changed: true });
    }
    entries.sort_by(|a, b| b.changed.cmp(&a.changed).then_with(|| a.path.cmp(&b.path)));
    info!(dir = %dir.display(), folder = folder.unwrap_or("*"), entries = entries.len(), changed = names.len(), "file tree listed");
    Ok(entries)
}

/// Whether every folder above changed entry `path` is a real folder that can be listed; an unreadable one joins `skipped`, as the walk would have left it out.
fn folders_readable(dir: &Path, path: &str, readable: &mut HashSet<String>, skipped: &mut HashSet<String>) -> Result<bool, FilesError> {
    let mut folders: Vec<&str> = Path::new(path).ancestors().skip(1).filter_map(|p| p.to_str()).filter(|p| !p.is_empty()).collect();
    folders.reverse();
    for folder in folders {
        if readable.contains(folder) {
            continue;
        }
        match fs::symlink_metadata(dir.join(folder)) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                debug!(dir = %dir.display(), %path, %folder, "changed entry under a link or a file omitted");
                return Ok(false);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                warn!(dir = %dir.display(), %path, %folder, error = %e, "changed entry under unreadable directory omitted");
                skipped.insert(folder.to_owned());
                return Ok(false);
            }
            Err(e) => return Err(FilesError::Io(format!("stat {folder}: {e}"))),
        }
        match fs::read_dir(dir.join(folder)) {
            Ok(_) => {
                readable.insert(folder.to_owned());
            }
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                warn!(dir = %dir.display(), %path, %folder, error = %e, "changed entry under unreadable directory omitted");
                skipped.insert(folder.to_owned());
                return Ok(false);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(FilesError::Io(format!("list {folder}: {e}"))),
        }
    }
    Ok(true)
}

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

/// A UTF-8 text file of at most MAX_READ bytes found by `locate`.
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
    debug!(dir = %dir.display(), path = rel, bytes = text.len(), "file read");
    Ok(text)
}

/// The resolved target of `rel`, refused unless it lies in the session directory.
fn resolve(dir: &Path, rel: &str) -> Result<PathBuf, FilesError> {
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
fn open(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    options.open(path)
}

/// The unified diff from the session's base commit to the working tree, untracked files included as new files.
pub fn diff(dir: &Path, base: Option<&str>) -> Result<String, FilesError> {
    let base = base.ok_or(FilesError::NoGit)?;
    pinned(dir, || {
        let mut out = tree_diff(dir, &[base])?;
        let new = untracked(dir)?;
        for path in &new {
            let mut args = ["-c", "diff.suppressBlankEmpty=false", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--", "/dev/null"]
                .map(OsStr::new)
                .to_vec();
            args.push(path);
            let new_file = git(dir, &args).map_err(|e| FilesError::Git(format!("run git diff --no-index {}: {e}", path.to_string_lossy())))?;
            let stderr = String::from_utf8_lossy(&new_file.stderr);
            if new_file.status.code() != Some(1) || new_file.stdout.is_empty() {
                return Err(FilesError::Git(format!("git diff --no-index {} exited with {}: {}", path.to_string_lossy(), new_file.status, stderr.trim())));
            }
            if !stderr.trim().is_empty() {
                warn!(dir = %dir.display(), path = %path.to_string_lossy(), stderr = %stderr.trim(), "git diff --no-index warned");
            }
            out.extend(new_file.stdout);
            if out.len() > PAGE_BYTES {
                warn!(dir = %dir.display(), bytes = out.len(), limit = PAGE_BYTES, "diff exceeds size limit");
                return Err(FilesError::TooLarge { path: "diff".into(), len: out.len() as u64, limit: PAGE_BYTES as u64 });
            }
        }
        info!(dir = %dir.display(), %base, untracked = new.len(), bytes = out.len(), "diff taken");
        Ok(String::from_utf8_lossy(&out).into_owned())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A test directory in the form sessions store: resolved, without the Windows `\\?\` prefix.
    fn tmp(name: &str) -> PathBuf {
        canonical(&crate::repo_tmp(name)).unwrap()
    }

    fn git_ok(dir: &Path, args: &[&str]) {
        let out = git(dir, [&["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=no-hooks"][..], args].concat()).unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo(name: &str) -> std::path::PathBuf {
        let dir = tmp(name);
        git_ok(&dir, &["init", "-q"]);
        fs::write(dir.join(".gitignore"), "out/\n").unwrap();
        fs::create_dir(dir.join("src")).unwrap();
        fs::write(dir.join("src/kept.txt"), "kept\n").unwrap();
        fs::write(dir.join("edited.txt"), "one\n").unwrap();
        fs::create_dir(dir.join("out")).unwrap();
        fs::write(dir.join("out/tracked.txt"), "a\n").unwrap();
        git_ok(&dir, &["add", "-f", "out/tracked.txt"]);
        dir
    }

    #[test]
    fn tree_lists_changed_files_first_and_skips_ignored_ones() {
        let dir = repo("files-tree");
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        let base = base(&dir).unwrap();
        fs::write(dir.join("edited.txt"), "two\n").unwrap();
        fs::write(dir.join("src/new.txt"), "new\n").unwrap();
        fs::write(dir.join("out/tracked.txt"), "b\n").unwrap();
        fs::write(dir.join("out/build.bin"), "x").unwrap();
        let entries = tree(&dir, base.as_deref(), None).unwrap();
        let src = tree(&dir, base.as_deref(), Some("src")).unwrap();
        let out = tree(&dir, base.as_deref(), Some("out/")).unwrap();
        let found = find(&dir, base.as_deref()).unwrap();
        let refused = [Some("../x"), Some("src/../.."), Some("edited.txt"), Some("missing"), Some("src\\kept.txt"), Some("/"), Some("src//x"), Some("src/./x")].map(|sub| tree(&dir, base.as_deref(), sub).err());
        let diff = diff(&dir, base.as_deref()).unwrap();
        let plain = tree(&dir, None, None).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        let listed: Vec<(&str, bool, bool)> = entries.iter().map(|e| (e.path.as_str(), e.dir, e.changed)).collect();
        assert_eq!(
            listed,
            [
                ("edited.txt", false, true),
                ("out/tracked.txt", false, true),
                ("src/new.txt", false, true),
                (".gitignore", false, false),
                ("out", true, false),
                ("src", true, false)
            ]
        );
        let src: Vec<(&str, bool)> = src.iter().map(|e| (e.path.as_str(), e.changed)).collect();
        assert_eq!(src, [("src/new.txt", true), ("src/kept.txt", false)]);
        assert!(out.is_empty(), "an ignored folder lists nothing; its changed files come with the root: {out:?}");
        let found: Vec<(&str, bool)> = found.iter().map(|e| (e.path.as_str(), e.changed)).collect();
        assert_eq!(found, [("edited.txt", true), ("out/tracked.txt", true), ("src/new.txt", true), (".gitignore", false), ("src/kept.txt", false)]);
        assert!(matches!(&refused, [Some(FilesError::Outside(_)), Some(FilesError::Outside(_)), Some(FilesError::NotFound(_)), Some(FilesError::NotFound(_)), Some(FilesError::Outside(_)), Some(FilesError::Outside(_)), Some(FilesError::Outside(_)), Some(FilesError::Outside(_))]), "{refused:?}");
        assert!(base.is_some_and(|b| b.len() >= 40));
        assert!(diff.contains("-one\n+two\n") && diff.contains("+++ b/src/new.txt") && diff.contains("+++ b/out/tracked.txt") && !diff.contains("build.bin"), "{diff}");
        assert!(plain.iter().all(|e| !e.changed) && plain.len() == 3, "{plain:?}");
    }

    #[test]
    fn find_stops_at_its_file_limit_even_with_more_changed_files() {
        let dir = repo("files-find-cap");
        let base = base(&dir).unwrap();
        fs::create_dir(dir.join("many")).unwrap();
        for i in 0..FIND_FILES + 10 {
            fs::write(dir.join("many").join(format!("{i}.txt")), "").unwrap();
        }
        let found = find(&dir, base.as_deref());
        let level = tree(&dir, None, Some("many"));
        fs::remove_dir_all(&dir).unwrap();
        let found = found.unwrap();
        assert_eq!(found.len(), FIND_FILES);
        assert!(found.iter().all(|e| e.changed), "changed files come first");
        assert_eq!(level.unwrap().len(), FIND_FILES + 10, "a folder lists all its entries");
    }

    #[test]
    fn changed_paths_behind_links_or_swapped_between_file_and_folder_are_not_backfilled() {
        let dir = repo("files-swapped");
        fs::create_dir(dir.join("nest")).unwrap();
        fs::write(dir.join("nest/a.txt"), "a\n").unwrap();
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        let base = base(&dir).unwrap();
        let outside = tmp("files-swapped-outside");
        fs::write(outside.join("kept.txt"), "outside\n").unwrap();
        fs::remove_dir_all(dir.join("src")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("src")).unwrap();
        #[cfg(windows)]
        assert!(Command::new("cmd").args(["/C", "mklink", "/J"]).arg(dir.join("src")).arg(&outside).output().unwrap().status.success());
        fs::remove_file(dir.join("edited.txt")).unwrap();
        fs::create_dir(dir.join("edited.txt")).unwrap();
        fs::write(dir.join("edited.txt/new.txt"), "new\n").unwrap();
        fs::remove_dir_all(dir.join("nest")).unwrap();
        fs::write(dir.join("nest"), "now a file\n").unwrap();
        let root = tree(&dir, base.as_deref(), None);
        let found = find(&dir, base.as_deref());
        fs::remove_dir(dir.join("src")).or_else(|_| fs::remove_file(dir.join("src"))).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&outside).unwrap();
        let (root, found) = (root.unwrap(), found.unwrap());
        assert!(root.iter().chain(&found).all(|e| !e.path.starts_with("src/")), "nothing is listed through a link: {root:?} {found:?}");
        assert!(root.iter().any(|e| e.path == "edited.txt" && e.dir && !e.changed), "{root:?}");
        assert!(found.iter().any(|e| e.path == "edited.txt/new.txt") && found.iter().all(|e| e.path != "edited.txt"), "{found:?}");
        assert!(root.iter().any(|e| e.path == "nest" && !e.dir && e.changed), "{root:?}");
    }

    #[test]
    fn repository_without_commits_diffs_against_the_empty_tree() {
        let dir = repo("files-empty");
        let base = base(&dir).unwrap();
        let diff = diff(&dir, base.as_deref()).unwrap();
        let no_git = super::diff(&dir, None);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(base.as_deref(), Some("4b825dc642cb6eb9a060e54bf8d69288fbee4904"));
        assert!(diff.contains("+++ b/edited.txt") && diff.contains("+++ b/src/kept.txt"), "{diff}");
        assert!(matches!(no_git, Err(FilesError::NoGit)), "{no_git:?}");
    }

    #[test]
    fn read_returns_text_and_refuses_paths_outside_the_directory() {
        let dir = tmp("files-read");
        let inner = dir.join("inner");
        fs::create_dir(&inner).unwrap();
        fs::write(inner.join("a.txt"), "hello\n").unwrap();
        fs::write(dir.join("secret.txt"), "secret\n").unwrap();
        fs::write(inner.join("big.txt"), vec![b'a'; MAX_READ as usize + 1]).unwrap();
        fs::write(inner.join("max.txt"), vec![b'a'; MAX_READ as usize]).unwrap();
        fs::write(inner.join("bin.dat"), [0u8, 159, 146, 150]).unwrap();
        let absolute = dir.join("secret.txt").to_string_lossy().into_owned();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("secret.txt"), inner.join("link.txt")).unwrap();
        let results = [
            ("a.txt", read(&inner, "a.txt").map(|t| t.len())),
            ("./a.txt", read(&inner, "./a.txt").map(|t| t.len())),
            ("max.txt", read(&inner, "max.txt").map(|t| t.len())),
        ];
        let refused = [
            ("../secret.txt", read(&inner, "../secret.txt")),
            ("a.txt/../../secret.txt", read(&inner, "a.txt/../../secret.txt")),
            ("absolute", read(&inner, &absolute)),
            ("", read(&inner, "")),
        ];
        let big = read(&inner, "big.txt");
        let bin = read(&inner, "bin.dat");
        let missing = read(&inner, "missing.txt");
        let directory = read(&dir, "inner");
        #[cfg(unix)]
        let link = read(&inner, "link.txt");
        fs::remove_dir_all(&dir).unwrap();
        for (name, r) in results {
            assert!(r.is_ok(), "{name}: {r:?}");
        }
        for (name, r) in refused {
            assert!(matches!(r, Err(FilesError::Outside(_))), "{name}: {r:?}");
        }
        assert!(matches!(big, Err(FilesError::TooLarge { len, .. }) if len == MAX_READ + 1), "{big:?}");
        assert!(matches!(bin, Err(FilesError::NotText(_))), "{bin:?}");
        assert!(matches!(missing, Err(FilesError::NotFound(_))), "{missing:?}");
        assert!(matches!(directory, Err(FilesError::NotFile(_))), "{directory:?}");
        #[cfg(unix)]
        assert!(matches!(link, Err(FilesError::Outside(_))), "{link:?}");
    }

    #[test]
    fn a_head_whose_commit_is_missing_is_an_error() {
        let dir = repo("files-badhead");
        git_ok(&dir, &["commit", "-qm", "init"]);
        let head = String::from_utf8(git(&dir, ["rev-parse", "HEAD"]).unwrap().stdout).unwrap();
        let object = dir.join(".git/objects").join(&head[..2]).join(head[2..].trim());
        let mut perms = fs::metadata(&object).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&object, perms).unwrap();
        fs::remove_file(&object).unwrap();
        let result = base(&dir);
        fs::remove_dir_all(&dir).unwrap();
        assert!(matches!(result, Err(FilesError::Git(_))), "{result:?}");
    }

    #[test]
    fn a_broken_ignore_rule_fails_the_listing() {
        let dir = tmp("files-badrule");
        fs::create_dir(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/.gitignore"), "[z-a]\n").unwrap();
        let root = tree(&dir, None, None);
        let listed = tree(&dir, None, Some("sub"));
        fs::remove_dir_all(&dir).unwrap();
        assert!(root.is_ok_and(|r| r.len() == 1), "the root does not read sub/.gitignore");
        assert!(matches!(listed, Err(FilesError::Io(_))), "{listed:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_session_directory_turned_into_a_link_is_refused() {
        let dir = repo("files-moved");
        git_ok(&dir, &["commit", "-qm", "init"]);
        let base = base(&dir).unwrap();
        let link = dir.with_extension("link");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        let results = [("read", read(&link, "edited.txt").map(|_| ())), ("tree", tree(&link, base.as_deref(), None).map(|_| ())), ("diff", diff(&link, base.as_deref()).map(|_| ()))];
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        for (name, r) in results {
            assert!(matches!(r, Err(FilesError::Outside(_))), "{name}: {r:?}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn names_that_are_not_utf8_are_left_out_of_the_tree_but_diffed() {
        use std::os::unix::ffi::OsStrExt;
        let dir = repo("files-bytes");
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        let base = base(&dir).unwrap();
        fs::write(dir.join(OsStr::from_bytes(b"bad\xff.txt")), "x\n").unwrap();
        let entries = tree(&dir, base.as_deref(), None);
        let diff = diff(&dir, base.as_deref());
        fs::remove_dir_all(&dir).unwrap();
        assert!(entries.as_ref().is_ok_and(|e| e.len() == 4 && e.iter().all(|e| !e.changed && !e.path.contains('\u{fffd}'))), "{entries:?}");
        assert!(diff.as_ref().is_ok_and(|d| d.contains("+++ \"b/bad\\377.txt\"")), "{diff:?}");
    }

    #[test]
    fn a_diff_over_the_frame_cap_returns_too_large() {
        let dir = repo("files-big-diff");
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        let base = base(&dir).unwrap();
        let line = format!("{}\n", "x".repeat(200));
        fs::write(dir.join("big.txt"), line.repeat(22_000)).unwrap();
        let res = diff(&dir, base.as_deref());
        fs::remove_dir_all(&dir).unwrap();
        assert!(matches!(res, Err(FilesError::TooLarge { limit, .. }) if limit == PAGE_BYTES as u64), "{res:?}");
    }

    #[test]
    fn diff_pins_submodule_short_even_when_repo_sets_submodule_log() {
        let dir = repo("files-submod-parent");
        let sub = tmp("files-submod-child");
        git_ok(&sub, &["init", "-q"]);
        fs::write(sub.join("a.txt"), "one\n").unwrap();
        git_ok(&sub, &["add", "-A"]);
        git_ok(&sub, &["commit", "-qm", "sub1"]);
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        git_ok(&dir, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.to_str().unwrap(), "sub"]);
        git_ok(&dir, &["commit", "-qm", "add sub"]);
        git_ok(&dir, &["config", "diff.submodule", "log"]);
        let base = base(&dir).unwrap();
        let work = dir.join("sub");
        fs::write(work.join("a.txt"), "two\n").unwrap();
        git_ok(&work, &["add", "-A"]);
        git_ok(&work, &["commit", "-qm", "sub2"]);
        let out = diff(&dir, base.as_deref()).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&sub).unwrap();
        assert!(out.contains("diff --git a/sub b/sub"), "{out}");
        assert!(out.contains("-Subproject commit ") && out.contains("+Subproject commit "), "{out}");
        assert!(!out.starts_with("Submodule "), "{out}");
    }

    #[test]
    fn skippable_walk_error_skips_only_non_root_permission_denied() {
        let root = Path::new("/work");
        let perm = || ignore::Error::Io(io::Error::from(io::ErrorKind::PermissionDenied));
        let child = || ignore::Error::WithDepth {
            depth: 1,
            err: Box::new(ignore::Error::WithPath { path: root.join("cache/locked"), err: Box::new(perm()) }),
        };
        let other = || ignore::Error::WithDepth {
            depth: 1,
            err: Box::new(ignore::Error::WithPath {
                path: root.join("sub"),
                err: Box::new(ignore::Error::Io(io::Error::from(io::ErrorKind::Other))),
            }),
        };
        let root_depth0 = ignore::Error::WithDepth {
            depth: 0,
            err: Box::new(ignore::Error::WithPath { path: root.to_path_buf(), err: Box::new(perm()) }),
        };
        let root_path = ignore::Error::WithPath { path: root.to_path_buf(), err: Box::new(perm()) };
        assert!(skippable_walk_error(&child(), root));
        assert!(!skippable_walk_error(&root_depth0, root));
        assert!(!skippable_walk_error(&root_path, root));
        assert!(!skippable_walk_error(&other(), root));
        assert!(skippable_walk_error(&ignore::Error::Partial(vec![child(), child()]), root));
        assert!(!skippable_walk_error(&ignore::Error::Partial(vec![child(), other()]), root));
        assert!(!skippable_walk_error(&ignore::Error::Partial(vec![]), root));
        let mut skipped = HashSet::new();
        skipped_paths(&child(), root, &mut skipped);
        assert!(under_skipped("cache/locked", &skipped));
        assert!(under_skipped("cache/locked/secret.txt", &skipped));
        assert!(!under_skipped("cache/locked2/ok.txt", &skipped));
        assert!(!under_skipped("cache", &skipped));
    }

    #[test]
    fn unreadable_subdirectory_and_its_changed_files_are_omitted_from_tree() {
        let dir = repo("files-unreadable-subdir");
        let locked = dir.join("locked");
        let locked_index = dir.join("LockedCase");
        let deep = dir.join("nest/locked");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("deep.txt"), "v1\n").unwrap();
        fs::create_dir(&locked).unwrap();
        fs::create_dir(&locked_index).unwrap();
        fs::write(locked.join("exact.txt"), "v1\n").unwrap();
        fs::write(locked_index.join("cased.txt"), "v1\n").unwrap();
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-qm", "init"]);
        let base = base(&dir).unwrap();
        fs::write(locked.join("exact.txt"), "v2\n").unwrap();
        fs::write(deep.join("deep.txt"), "v2\n").unwrap();
        fs::write(locked_index.join("cased.txt"), "v2\n").unwrap();
        git_ok(&dir, &["add", "LockedCase/cased.txt"]);
        // Rename LockedCase -> lockedcase via a temp name so case-insensitive volumes exercise git index vs on-disk casing mismatch.
        let temp_name = dir.join("lockedcase_tmp");
        let locked_case = dir.join("lockedcase");
        fs::rename(&locked_index, &temp_name).unwrap();
        fs::rename(&temp_name, &locked_case).unwrap();
        struct Unlock(Vec<PathBuf>);
        impl Drop for Unlock {
            fn drop(&mut self) {
                for p in &self.0 {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = fs::set_permissions(p, fs::Permissions::from_mode(0o755));
                    }
                    #[cfg(windows)]
                    {
                        let _ = Command::new("icacls").arg(p).arg("/reset").output();
                    }
                }
            }
        }
        let targets = vec![locked.clone(), locked_case.clone(), deep.clone()];
        let deep_hidden = |base: Option<&str>| {
            let listed: Vec<String> = [tree(&dir, base, None), tree(&dir, base, Some("nest")), find(&dir, base)].into_iter().flat_map(Result::unwrap).map(|e| e.path).collect();
            assert!(!listed.iter().any(|p| p.starts_with("nest/locked")), "a changed file below an unreadable folder at any depth is left out: {listed:?}");
            assert!(matches!(tree(&dir, base, Some("nest/locked")), Err(FilesError::Io(_))), "an unreadable folder itself is an error, not an empty listing");
        };
        let _unlock = Unlock(targets.clone());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for mode in [0o000u32, 0o111u32] {
                for p in &targets {
                    fs::set_permissions(p, fs::Permissions::from_mode(mode)).unwrap();
                }
                if fs::read_dir(&locked).is_ok() {
                    // Running as root bypasses POSIX directory read permission bits.
                    drop(_unlock);
                    fs::remove_dir_all(&dir).unwrap();
                    return;
                }
                if mode == 0o111 {
                    assert!(fs::symlink_metadata(locked.join("exact.txt")).is_ok(), "0111 should still stat child so backfill path is exercised");
                }
                let entries = tree(&dir, base.as_deref(), None).unwrap();
                let listed: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
                assert!(listed.contains(&"edited.txt"), "mode {mode:#o}: {listed:?}");
                assert!(
                    !listed.iter().any(|p| {
                        let lower = p.to_ascii_lowercase();
                        lower == "locked" || lower.starts_with("locked/") || lower == "lockedcase" || lower.starts_with("lockedcase/")
                    }),
                    "mode {mode:#o}: {listed:?}"
                );
                deep_hidden(base.as_deref());
            }
        }
        #[cfg(windows)]
        {
            for p in &targets {
                let out = Command::new("icacls").arg(p).args(["/deny", "*S-1-1-0:(R)"]).output().unwrap();
                assert!(out.status.success(), "icacls deny failed: {}", String::from_utf8_lossy(&out.stderr));
                assert!(fs::read_dir(p).is_err(), "locked directory should be unreadable");
            }
            assert!(fs::symlink_metadata(locked.join("exact.txt")).is_ok(), "NTFS traverse should still stat exact child");
            assert!(fs::symlink_metadata(dir.join("LockedCase").join("cased.txt")).is_ok(), "NTFS traverse should still stat index-cased child");
            let entries = tree(&dir, base.as_deref(), None).unwrap();
            let listed: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
            assert!(listed.contains(&"edited.txt"), "{listed:?}");
            assert!(
                !listed.iter().any(|p| {
                    let lower = p.to_ascii_lowercase();
                    lower == "locked" || lower.starts_with("locked/") || lower == "lockedcase" || lower.starts_with("lockedcase/")
                }),
                "{listed:?}"
            );
            deep_hidden(base.as_deref());
        }
        drop(_unlock);
        fs::remove_dir_all(&dir).unwrap();
    }
}

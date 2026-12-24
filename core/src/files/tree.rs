use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use ignore::WalkBuilder;
use tracing::{debug, info, warn};

use super::git::{SUBMODULES, paths, run, untracked, work_tree};
use super::read::resolve;
use super::{FilesError, io, pinned};
use crate::protocol::{FileEntry, FileMatches};

/// The protocol form of `rel`, `/`-separated; None when a part is not UTF-8, as `files.read` could not take it back.
fn slash(rel: &Path) -> Option<String> {
    rel.components().map(|c| c.as_os_str().to_str()).collect::<Option<Vec<_>>>().map(|parts| parts.join("/"))
}

/// Non-root PermissionDenied errors are skipped so locked cache subdirectories do not break the whole file tree.
pub(super) fn skippable_walk_error(e: &ignore::Error, root: &Path) -> bool {
    match e {
        ignore::Error::WithDepth { depth, err } => *depth > 0 && skippable_walk_error(err, root),
        ignore::Error::WithPath { path, err } => path != root && skippable_walk_error(err, root),
        ignore::Error::Partial(errs) => !errs.is_empty() && errs.iter().all(|err| skippable_walk_error(err, root)),
        ignore::Error::Io(io) => io.kind() == io::ErrorKind::PermissionDenied,
        _ => false,
    }
}

/// Collects relative paths of skipped non-root PermissionDenied entries so the tree omits them and their descendants.
pub(super) fn skipped_paths(e: &ignore::Error, root: &Path, out: &mut HashSet<String>) {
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
pub(super) fn under_skipped(path: &str, skipped: &HashSet<String>) -> bool {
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
        Ok(walk(dir, base, Some(&folder), usize::MAX)?.0)
    })
}

/// Up to FIND_ROWS files and folders under `dir` matching `query`, best first, for the composer's `@` menu.
pub fn find(dir: &Path, base: Option<&str>, query: &str) -> Result<FileMatches, FilesError> {
    pinned(dir, || {
        let (entries, truncated) = listing(dir, base, FIND_SCAN)?;
        Ok(FileMatches { entries: rank(entries, query), truncated })
    })
}

/// Most entries `find` returns.
pub const FIND_ROWS: usize = 50;
/// Most entries `find` walks; past it the reply says it stopped.
pub const FIND_SCAN: usize = 100_000;

/// Every entry under `dir` that .gitignore does not exclude, with the changed files, up to `cap` walked; true when the walk stopped there.
pub(super) fn listing(dir: &Path, base: Option<&str>, cap: usize) -> Result<(Vec<FileEntry>, bool), FilesError> {
    walk(dir, base, None, cap)
}

/// The best FIND_ROWS of `entries` for `query`, by tier (name starts with, name contains, path contains, path holds its characters in order; case-insensitive), then changed first, then shorter path, then path order; an empty query keeps the changed files.
pub(super) fn rank(entries: Vec<FileEntry>, query: &str) -> Vec<FileEntry> {
    let query = query.to_lowercase();
    let mut hits: Vec<(u8, usize, FileEntry)> = entries
        .into_iter()
        .filter_map(|e| {
            let tier = if query.is_empty() { e.changed.then_some(0) } else { tier(&e.path.to_lowercase(), &query) }?;
            Some((tier, e.path.chars().count(), e))
        })
        .collect();
    hits.sort_by(|(ta, la, a), (tb, lb, b)| ta.cmp(tb).then(b.changed.cmp(&a.changed)).then(la.cmp(lb)).then_with(|| a.path.cmp(&b.path)));
    hits.into_iter().take(FIND_ROWS).map(|(_, _, e)| e).collect()
}

/// The match tier of lower-cased `path` for lower-cased `query`, None when it does not match.
fn tier(path: &str, query: &str) -> Option<u8> {
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.starts_with(query) {
        return Some(0);
    }
    if name.contains(query) {
        return Some(1);
    }
    if path.contains(query) {
        return Some(2);
    }
    let mut rest = path.chars();
    query.chars().all(|q| rest.any(|c| c == q)).then_some(3)
}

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

/// Fails when an ignore file the walker reads would block it, as a FIFO or device anywhere does, or when one that applies exists and is not a regular file we can read to the end; one in a folder we cannot search is passed over, as that folder is not walked.
fn ignore_file(path: &Path, applies: bool) -> Result<(), FilesError> {
    let meta = match fs::metadata(path) {
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied) => return Ok(()),
        meta => meta.map_err(io(format!("stat {}", path.display())))?,
    };
    if meta.is_file() {
        if !applies {
            return Ok(());
        }
        let mut file = super::read::open(path).map_err(io(format!("open {}", path.display())))?;
        std::io::Read::read_to_end(&mut file, &mut Vec::new()).map_err(io(format!("read {}", path.display())))?;
        return Ok(());
    }
    if meta.is_dir() && !applies {
        return Ok(());
    }
    warn!(path = %path.display(), applies, "ignore file is not a regular file; the file tree is refused");
    Err(FilesError::Io(format!("{} is not a regular file", path.display())))
}

/// The first line of a file the walker reads for its .git pointers; None where it finds none, an error where it cannot read one.
fn first_line(path: &Path, applies: bool) -> Result<Option<String>, FilesError> {
    match fs::metadata(path) {
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied) => return Ok(None),
        _ => ignore_file(path, applies)?,
    }
    let bytes = fs::read(path).map_err(|e| {
        warn!(path = %path.display(), error = %e, "unreadable .git pointer file; the file tree is refused");
        io(format!("read {}", path.display()))(e)
    })?;
    Ok(String::from_utf8_lossy(&bytes).lines().next().map(str::to_owned))
}

/// Checks the exclude file the walker reads for `folder` as ignore 0.4.35 `resolve_git_commondir` finds it, with the .git and commondir files it opens on the way.
fn walker_exclude(folder: &Path, applies: bool) -> Result<(), FilesError> {
    let dot = folder.join(".git");
    let common = match fs::metadata(&dot) {
        Err(_) => return Ok(()),
        Ok(m) if !m.is_file() => dot,
        Ok(_) => {
            let Some(real) = first_line(&dot, applies)?.and_then(|l| l.strip_prefix("gitdir: ").map(std::path::PathBuf::from)) else { return Ok(()) };
            match first_line(&real.join("commondir"), applies)? {
                Some(c) if c.starts_with('.') => real.join(c),
                Some(c) => std::path::PathBuf::from(c),
                None => return Ok(()),
            }
        }
    };
    ignore_file(&common.join("info").join("exclude"), applies)
}

/// Checks the ignore files the walker reads on opening `folder`, its .gitignore and its exclude file; with `applies` false, only that none blocks.
fn folder_ignores(folder: &Path, applies: bool) -> Result<(), FilesError> {
    ignore_file(&folder.join(".gitignore"), applies)?;
    walker_exclude(folder, applies)
}

/// Checks the ignore files the walker reads for `dir` and its ancestors, the exclude file git reads in a repository, and the global excludes files git and the walker each find.
fn ignore_files(dir: &Path, in_repo: bool, repo_rules: bool) -> Result<(), FilesError> {
    let mut applies = true;
    for folder in dir.ancestors() {
        ignore_file(&folder.join(".gitignore"), applies)?;
        walker_exclude(folder, true)?;
        applies &= !(repo_rules && fs::symlink_metadata(folder.join(".git")).is_ok());
    }
    if in_repo {
        ignore_file(&dir.join(String::from_utf8_lossy(&run(dir, ["rev-parse", "--git-path", "info/exclude"], &[0])?).trim()), true)?;
    }
    let global = match run(dir, ["config", "--path", "--get", "core.excludesFile"], &[0, 1]) {
        Err(FilesError::NoGit) => String::new(),
        out => String::from_utf8_lossy(&out?).trim().to_owned(),
    };
    let global = match global.is_empty() {
        false => Some(dir.join(&global)),
        true => std::env::var_os("XDG_CONFIG_HOME").filter(|x| !x.is_empty()).map(|x| Path::new(&x).join("git")).or_else(|| std::env::home_dir().map(|h| h.join(".config/git"))).map(|g| g.join("ignore")),
    };
    match global {
        Some(global) => ignore_file(&global, true)?,
        None => warn!("no home folder; the global excludes file is not checked"),
    }
    match ignore::gitignore::gitconfig_excludes_path() {
        Some(walker) => ignore_file(&walker, true),
        None => {
            warn!("no home folder; the walker's global excludes file is not checked");
            Ok(())
        }
    }
}

/// Entries directly in `folder`, the root also with every changed file; with no folder, every entry, up to `cap` walked; true when the walk stopped there.
fn walk(dir: &Path, base: Option<&str>, folder: Option<&str>, cap: usize) -> Result<(Vec<FileEntry>, bool), FilesError> {
    let depth = folder.map(|f| if f.is_empty() { 1 } else { f.split('/').count() + 1 });

    let git = work_tree(dir)?;
    let in_repo = git == Some(true);
    let repo_rules = in_repo || (git.is_none() && dir.ancestors().any(|a| fs::symlink_metadata(a.join(".git")).is_ok()));
    ignore_files(dir, in_repo, repo_rules)?;
    let changed: Vec<OsString> = match base.filter(|_| in_repo) {
        Some(base) => {
            let mut changed = paths(run(dir, ["diff", "--name-only", "-z", "--relative", "--no-ext-diff", "--no-textconv", SUBMODULES, base, "--"], &[0])?)?;
            changed.extend(untracked(dir)?);
            changed
        }
        None => Vec::new(),
    };
    let names: HashSet<String> = changed.iter().filter_map(|p| slash(Path::new(p))).collect();
    let ignorecase = in_repo && String::from_utf8_lossy(&run(dir, ["config", "--type=bool", "--get", "core.ignorecase"], &[0, 1])?).trim() == "true";
    let (root, want) = (dir.to_path_buf(), folder.map(str::to_owned));
    let over = Arc::new(AtomicBool::new(false));
    let (stop, passed) = (over.clone(), AtomicUsize::new(0));
    let failed = Arc::new(Mutex::new(None));
    let fail = failed.clone();
    let walk = WalkBuilder::new(dir)
        .max_depth(depth)
        .ignore_case_insensitive(ignorecase)
        .standard_filters(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .parents(true)
        .require_git(repo_rules)
        .filter_entry(move |e| {
            let utf8 = e.file_name().to_str().is_some();
            if !utf8 {
                warn!(path = %e.path().display(), "name is not UTF-8; left out of the file tree");
            }
            let wanted = utf8 && e.file_name() != ".git" && e.path().strip_prefix(&root).ok().and_then(slash).is_some_and(|p| p.is_empty() || want.as_deref().is_none_or(|w| on_way(w, &p)));
            if !wanted {
                return false;
            }
            if passed.load(Ordering::Relaxed) == cap {
                stop.store(true, Ordering::Relaxed);
                return !e.file_type().is_some_and(|t| t.is_dir()) || folder_ignores(e.path(), false).is_ok();
            }
            passed.fetch_add(1, Ordering::Relaxed);
            let opened = e.file_type().is_some_and(|t| t.is_dir()) && depth.is_none_or(|d| e.depth() < d);
            if opened && let Err(err) = folder_ignores(e.path(), true) {
                warn!(path = %e.path().display(), error = %err, "unreadable ignore file; the file walk fails");
                fail.lock().unwrap().get_or_insert(err);
                return false;
            }
            true
        })
        .build();
    let mut entries = Vec::new();
    let mut skipped = HashSet::new();
    for entry in walk {
        if over.load(Ordering::Relaxed) {
            break;
        }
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
    }
    if let Some(err) = failed.lock().unwrap().take() {
        return Err(err);
    }
    let truncated = over.load(Ordering::Relaxed);
    if truncated {
        info!(dir = %dir.display(), limit = cap, "file walk stopped at its limit; past it only folders holding a FIFO or device ignore file were opened");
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
    info!(dir = %dir.display(), folder = folder.unwrap_or("*"), entries = entries.len(), changed = names.len(), truncated, "file tree listed");
    Ok((entries, truncated))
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

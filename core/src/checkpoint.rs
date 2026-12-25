//! Per-turn checkpoints of a session directory as commits under hidden refs `refs/ely/<session>/<turn>`, taken through a private index kept between them.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::ops::Bound::{Excluded, Unbounded};
use std::path::{Path, PathBuf};

use tracing::{error, info, warn};

use crate::files::{FilesError, path, pinned, run_env, run_input, run_input_env, tree_diff};

/// The checkpoint taken before the last rewind, so it can be undone.
pub const UNDO: &str = "undo";

const IDENTITY: [(&str, &str); 4] = [("GIT_AUTHOR_NAME", "ely"), ("GIT_AUTHOR_EMAIL", "ely@localhost"), ("GIT_COMMITTER_NAME", "ely"), ("GIT_COMMITTER_EMAIL", "ely@localhost")];

/// The repository (as a `--git-dir` option) and `undo` commit an undo restored from.
pub struct Undone {
    git_dir: String,
    commit: String,
}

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

/// The session's private index, kept between checkpoints so git rehashes only files changed since the last.
const INDEX: &str = "checkpoint.2.index";
/// Before each command: `add` passes over files outside a sparse checkout, and a restore writes them.
const WHOLE: &[&str] = &["-c", "core.sparseCheckout=false"];
/// The tree mode of a submodule; a restore leaves its folder as it is, so an undo neither writes nor checks it.
const GITLINK: &str = "160000";

/// Files by their path, each with its mode and hash.
type Files = BTreeMap<Vec<u8>, (String, String)>;

/// A private index lock, or an index of older versions, whose entries core.ignoreStat may have marked never to be looked at: left by killed work, removed before the next.
fn stale(name: &str) -> bool {
    name != INDEX && name.starts_with("checkpoint.") && (name.ends_with(".index") || name.ends_with(".index.lock"))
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
        #[cfg(test)]
        if tests::FAIL.with(|f| f.get()).is_some_and(|c| args.first() == Some(&c)) {
            return Err(FilesError::Git(format!("git {} refused by the test", args[0])));
        }
        // `guard` looks for the repository named first.
        let (at, rest) = args.split_at(args.iter().take_while(|a| a.starts_with("--git-dir=")).count());
        run_env(self.dir, [at, WHOLE, rest].concat(), ok, &env)
    }

    fn git_input(&self, args: &[&str], ok: &[i32], index: &Path, input: &[u8]) -> Result<Vec<u8>, FilesError> {
        let mut env: Vec<(&str, &OsStr)> = IDENTITY.iter().map(|(k, v)| (*k, OsStr::new(v))).collect();
        env.push(("GIT_INDEX_FILE", index.as_os_str()));
        run_input_env(self.dir, &[WHOLE, args].concat(), ok, &env, input)
    }

    /// Runs `work` with the session's private index, after removing its lock and older indexes killed work left; callers hold the session's checkpoint lock, so no two use it at once.
    fn indexed<T>(&self, work: impl FnOnce(&Path) -> Result<T, FilesError>) -> Result<T, FilesError> {
        let list = |e: io::Error| FilesError::Io(format!("list {}: {e}", self.home.display()));
        for entry in fs::read_dir(self.home).map_err(list)? {
            let path = entry.map_err(list)?.path();
            if path.file_name().and_then(OsStr::to_str).is_some_and(stale) {
                discard(&path).map_err(|e| FilesError::Io(format!("remove {}: {e}", path.display())))?;
                info!(path = %path.display(), "private index or lock left by earlier checkpoint work removed");
            }
        }
        work(&self.home.join(INDEX))
    }

    /// Makes `index` hold `tree`, whatever the disk has, keeping the file stats of entries whose content matches so `add` rehashes only changed files; an index git cannot read is rebuilt.
    fn load(&self, index: &Path, tree: &str) -> Result<(), FilesError> {
        if let Err(e) = self.git(&["read-tree", "-i", "-m", tree], &[0], Some(index)) {
            warn!(path = %index.display(), error = %e, "private index unreadable; rebuilt, so this checkpoint rehashes every file");
            discard(index).map_err(|e| FilesError::Io(format!("remove {}: {e}", index.display())))?;
            self.git(&["read-tree", tree], &[0], Some(index))?;
        }
        Ok(())
    }

    /// Adds the commits of submodules `.gitmodules` sets `ignore = all` for, which `add -A` passes over whatever other config says; only that file can, so nothing runs without it.
    fn add_ignored_submodules(&self, index: &Path) -> Result<(), FilesError> {
        let Some(top) = self.dir.ancestors().find(|d| fs::symlink_metadata(d.join(".git")).is_ok()) else { return Ok(()) };
        if !fs::symlink_metadata(top.join(".gitmodules")).is_ok_and(|m| m.is_file()) {
            return Ok(());
        }
        let listed = self.git(&["ls-files", "--stage", "-z", "--", "."], &[0], Some(index))?;
        let links = listed.split(|b| *b == 0).filter(|e| e.starts_with(b"160000 ")).filter_map(|e| e.splitn(2, |b| *b == b'\t').nth(1));
        let mut paths = Vec::new();
        for link in links {
            let link = path(link)?;
            if self.dir.join(&link).join(".git").exists() {
                paths.extend([b":(literal)", link.as_encoded_bytes(), b"\0"].concat());
            }
        }
        if paths.is_empty() {
            return Ok(());
        }
        self.git_input(&["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], &[0], index, &paths).map(drop)
    }

    /// Records the files under the directory now as a commit through the private index `index` started from `from` (HEAD when None), with `from` as its parent and never a commit made before: its files are recorded even if ignored now, other ignored files are not, and Core's data directory never is; the user's index, HEAD and branches stay as they are.
    fn commit(&self, index: &Path, from: Option<&str>) -> Result<String, FilesError> {
        let start = match from {
            Some(commit) => commit.to_owned(),
            None => text(self.git(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], &[0, 1], None)?)?,
        };
        if start.is_empty() {
            discard(index).map_err(|e| FilesError::Io(format!("remove {}: {e}", index.display())))?;
        } else {
            self.load(index, &start)?;
        }
        let ignored = match &self.exclude {
            Some(p) => !self.git(&["check-ignore", "--no-index", "--", p], &[0, 1], None)?.is_empty(),
            None => false,
        };
        let spec = if ignored { vec![".".to_owned()] } else { self.pathspec() };
        if ignored {
            info!(dir = %self.dir.display(), "Core's data directory is ignored here; git refuses to name it, so it is dropped after the add");
        }
        let mut add = vec!["-c", "core.autocrlf=false", "add", "-A", "--"];
        add.extend(spec.iter().map(String::as_str));
        self.git(&add, &[0], Some(index))?;
        self.add_ignored_submodules(index)?;
        if let Some(p) = &self.exclude {
            self.git(&["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", &format!(":(literal){p}")], &[0], Some(index))?;
        }
        let tree = text(self.git(&["write-tree"], &[0], Some(index))?)?;
        // Without a word of its own, a commit of the same files, parent and second is the same commit, and a new undo point could not be told from the old.
        let message = format!("ely checkpoint {}", crate::random_hex::<8>().map_err(|e| FilesError::Io(format!("name a checkpoint: {e}")))?);
        let mut commit = vec!["commit-tree", "--no-gpg-sign", &tree, "-m", &message];
        if let Some(parent) = from {
            commit.extend(["-p", parent]);
        }
        text(self.git(&commit, &[0], None)?)
    }

    /// Puts the .gitignore files back as `target` has them, then unstages the files the restore would delete that those rules ignore: they were there, ignored, at `target`, not made since.
    fn keep_ignored(&self, index: &Path, target: &str) -> Result<(), FilesError> {
        let named = |listed: Vec<u8>| listed.split(|b| *b == 0).any(|p| p.rsplit(|b| *b == b'/').next() == Some(b".gitignore".as_slice()));
        let mut spec = vec![":(glob)**/.gitignore".to_owned()];
        spec.extend(self.pathspec().into_iter().skip(1));
        let in_index = self.git(&[&["ls-files", "-z", "--"][..], &spec.iter().map(String::as_str).collect::<Vec<_>>()].concat(), &[0], Some(index))?;
        let in_target = self.git(&["ls-tree", "-r", "-z", "--name-only", target, "--", "."], &[0], None)?;
        if in_index.is_empty() && !named(in_target) {
            return Ok(());
        }
        let source = format!("--source={target}");
        let restore = [&["-c", "core.autocrlf=false", "restore", &source, "--worktree", "--no-overlay", "--"][..], &spec.iter().map(String::as_str).collect::<Vec<_>>()].concat();
        self.git(&restore, &[0], Some(index))?;
        let added = self.git(&["diff-index", "--cached", "-z", "--name-only", "--no-renames", "--diff-filter=A", "--relative", target, "--", "."], &[0], Some(index))?;
        // Git refuses to look behind a link, and deletes nothing there.
        let added = added.split(|b| *b == 0).filter(|p| !p.is_empty() && !self.behind_link(p)).flat_map(|p| p.iter().copied().chain([0])).collect::<Vec<u8>>();
        let ignored = self.git_input(&["check-ignore", "--no-index", "-z", "--stdin"], &[0, 1], index, &added)?;
        if !ignored.is_empty() {
            self.git_input(&["update-index", "--force-remove", "-z", "--stdin"], &[0], index, &ignored)?;
        }
        info!(dir = %self.dir.display(), session = %self.session, kept = ignored.split(|b| *b == 0).filter(|p| !p.is_empty()).count(), "ignore rules put back before the restore; files they ignore are kept");
        Ok(())
    }

    fn find(&self, name: &str) -> Result<Option<String>, FilesError> {
        let out = text(self.git(&["rev-parse", "--verify", "--quiet", &format!("{}^{{commit}}", self.reference(name))], &[0, 1], None)?)?;
        Ok((!out.is_empty()).then_some(out))
    }

    fn need(&self, name: &str) -> Result<String, FilesError> {
        self.find(name)?.ok_or_else(|| FilesError::NoCheckpoint(name.to_owned()))
    }

    /// The restore has a path to work on: the index or `source` holds a file under the directory.
    fn touches(&self, index: &Path, source: &str) -> Result<bool, FilesError> {
        let mut listed = vec!["ls-files", "--"];
        let spec = self.pathspec();
        listed.extend(spec.iter().map(String::as_str));
        if !self.git(&listed, &[0], Some(index))?.is_empty() {
            return Ok(true);
        }
        let any = !self.git(&["ls-tree", "-r", "--name-only", source, "--", "."], &[0], None)?.is_empty();
        if !any {
            info!(dir = %self.dir.display(), session = %self.session, "neither side of the restore has a file here; nothing to restore");
        }
        Ok(any)
    }

    fn tree(&self, commit: &str) -> Result<String, FilesError> {
        text(self.git(&["rev-parse", &format!("{commit}^{{tree}}")], &[0], None)?)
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

    /// Restores the files to checkpoint `name`. The files now become the `undo` checkpoint first, a child of the target so it holds every path the restore rewrites or deletes and names what was restored; an undo keeps `undo` (the caller removes it with `unmark` once the session no longer offers it, bound by `undo` to the repository and commit restored from) and deletes only files of its parent (of itself for one without a parent), so files that rewind merely stopped ignoring stay. A `retry` of a rewind that failed part way keeps an existing `undo`, which holds the files from before the first try, and deletes only files it holds. An error leaves the files and `undo` as they were; a restore that fails after changing files is `Partly`, and `undo` then holds the files from before the rewind.
    pub fn rewind(&self, name: &str, retry: bool) -> Result<Option<Partly>, FilesError> {
        pinned(self.dir, || self.indexed(|index| {
            let target = self.need(name)?;
            // The commit beside the target that keeps its ref, when the files now get none, else the undo point they replace.
            let (old, other) = if name == UNDO {
                let parent = text(self.git(&["rev-parse", "--verify", "--quiet", &format!("{target}^1")], &[0, 1], None)?)?;
                (None, Some(if parent.is_empty() { target.clone() } else { parent }))
            } else {
                match (retry, self.find(UNDO)?) {
                    (true, Some(undo)) => (None, Some(undo)),
                    (_, old) => (Some(old), None),
                }
            };
            // Drops the stats of all files the two differ in, so the commit reads those again, also one changed with its size and times kept.
            if let Some(other) = &other {
                self.load(index, other)?;
            }
            let now = self.commit(index, Some(&target))?;
            let (wanted, held) = (self.tree(&target)?, self.tree(&now)?);
            let missed = if wanted != held { self.missed(index)? } else { Vec::new() };
            // Not `load`: in a rebuilt index no file has stats, so the restore would write even those the commit did not read.
            if let Some(other) = &other {
                self.git(&["read-tree", "-i", "-m", other], &[0], Some(index))?;
            }
            let restore = wanted != held && self.touches(index, &target)?;
            let lost = if restore { self.lost(&target, &now, other.as_deref(), &missed)? } else { Vec::new() };
            if !lost.is_empty() {
                info!(dir = %self.dir.display(), session = %self.session, checkpoint = name, files = lost.len(), "restore refused: it would take what no checkpoint holds");
                return Err(FilesError::WouldDelete(lost));
            }
            if old.is_some() {
                self.mark(UNDO, &now)?;
            }
            if restore {
                let source = format!("--source={target}");
                let mut restore = vec!["-c", "core.autocrlf=false", "restore", &source, "--worktree", "--no-overlay", "--"];
                let spec = self.pathspec();
                restore.extend(spec.iter().map(String::as_str));
                let kept = if name != UNDO { self.keep_ignored(index, &target) } else { Ok(()) };
                let restored = kept.and_then(|_| self.git(&restore, &[0], Some(index))).and_then(|_| {
                    fs::create_dir_all(self.dir).map_err(|e| FilesError::Io(format!("recreate {} after git removed it as empty: {e}", self.dir.display())))
                });
                if let Err(e) = restored {
                    return match old {
                        Some(old) => self.unwind(index, &target, &held, old, e),
                        None if name != UNDO => Ok(Some(Partly(e))),
                        None => match self.changed(index, &target, &held).and_then(|c| Ok(c || self.took(&target, other.as_deref())?)) {
                            Ok(false) => Err(e),
                            Ok(true) => Ok(Some(Partly(e))),
                            Err(r) => {
                                error!(dir = %self.dir.display(), session = %self.session, error = %r, "cannot tell what the failed undo changed; it counts as part way and can be tried again");
                                Ok(Some(Partly(e)))
                            }
                        },
                    };
                }
            }
            info!(dir = %self.dir.display(), session = %self.session, checkpoint = name, commit = %target, undo = %now, "files rewound");
            Ok(None)
        }))
    }

    /// Undoes the last rewind and names the repository and `undo` commit it restored from, for `unmark`; with `check`, refused when files changed since the rewind, which the undo would overwrite.
    pub fn undo(&self, check: bool) -> Result<(Option<Partly>, Undone), FilesError> {
        pinned(self.dir, || {
            let undone = Undone { git_dir: format!("--git-dir={}", self.common_dir()?.display()), commit: self.need(UNDO)? };
            if check {
                let changed = self.since(&undone.commit)?;
                if !changed.is_empty() {
                    info!(dir = %self.dir.display(), session = %self.session, files = changed.len(), "undo refused: files changed since the rewind");
                    return Err(FilesError::Changed(changed));
                }
            }
            self.rewind(UNDO, false).map(|partly| (partly, undone))
        })
    }

    /// Removes `undo` while it still names `commit`, the point of an undo saved before a crash; gone or replaced, it is left alone.
    pub fn unmark_left(&self, commit: &str) -> Result<(), FilesError> {
        if self.find(UNDO)?.as_deref() != Some(commit) {
            return Ok(());
        }
        self.unmark(&Undone { git_dir: format!("--git-dir={}", self.common_dir()?.display()), commit: commit.to_owned() })
    }

    /// The commit `undo` names now, to tell after a crash whether a rewind replaced it.
    pub fn marked(&self) -> Result<Option<String>, FilesError> {
        self.find(UNDO)
    }

    /// The mode and hash of each file of `tree` by its path, submodules left out.
    fn listed(&self, tree: &str) -> Result<Files, FilesError> {
        let out = self.git(&["ls-tree", "-r", "-z", tree, "--", "."], &[0], None)?;
        Ok(out.split(|b| *b == 0).filter_map(|line| {
            let tab = line.iter().position(|b| *b == b'\t')?;
            let head = String::from_utf8_lossy(&line[..tab]);
            let mut head = head.split(' ');
            let mode = head.next()?.to_owned();
            let hash = head.nth(1)?.to_owned();
            (mode != GITLINK).then(|| (line[tab + 1..].to_vec(), (mode, hash)))
        }).collect())
    }

    /// The mode and hash git would record for each of `names` that is a file or link now; `recorded` gives what is known of one: its mode, for systems that keep none, and its hash.
    fn on_disk<'a>(&self, names: impl Iterator<Item = &'a Vec<u8>>, recorded: impl Fn(&Vec<u8>) -> Option<&'a (String, String)>) -> Result<Files, FilesError> {
        let (mut files, mut found) = (Vec::new(), Files::new());
        for name in names {
            let file = self.dir.join(path(name)?);
            let meta = match fs::symlink_metadata(&file) {
                Ok(m) => m,
                Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => continue,
                Err(e) => return Err(FilesError::Io(format!("stat {}: {e}", file.display()))),
            };
            if meta.file_type().is_symlink() {
                let target = fs::read_link(&file).map_err(|e| FilesError::Io(format!("read link {}: {e}", file.display())))?;
                let hash = self.indexed(|index| self.git_input(&["hash-object", "--stdin"], &[0], index, &link_text(&target)))?;
                found.insert(name.clone(), ("120000".to_owned(), String::from_utf8_lossy(&hash).trim().to_owned()));
            } else if meta.is_file() {
                files.push((name.clone(), file_mode(&meta, recorded(name).map(|(mode, _)| mode.as_str()))));
            }
        }
        // Where core.filemode is off git goes by the mode it knows; only a mode that differs costs the question.
        #[cfg(unix)]
        {
            let known = |name: &Vec<u8>| recorded(name).map(|(mode, _)| mode.as_str()).filter(|m| *m == "100755").unwrap_or("100644");
            if files.iter().any(|(name, mode)| mode != known(name)) && text(self.git(&["config", "--type=bool", "--get", "core.filemode"], &[0, 1], None)?)? == "false" {
                files.iter_mut().for_each(|(name, mode)| *mode = known(name).to_owned());
            }
        }
        // hash-object reads the paths on its stdin from the top of the work tree, not from the folder it runs in.
        let prefix = self.git(&["rev-parse", "--show-prefix"], &[0], None)?;
        let prefix = prefix.strip_suffix(b"\n").unwrap_or(&prefix);
        let hash = |files: Vec<(Vec<u8>, String)>, how: &[&str]| -> Result<Files, FilesError> {
            let input: Vec<u8> = files.iter().flat_map(|(p, _)| quoted(&[prefix, p.as_slice()].concat())).collect();
            let hashes = self.indexed(|index| self.git_input(&[&["-c", "core.autocrlf=false", "hash-object", "--stdin-paths"], how].concat(), &[0], index, &input))?;
            Ok(files.into_iter().zip(String::from_utf8_lossy(&hashes).lines()).map(|((name, mode), hash)| (name, (mode, hash.to_owned()))).collect())
        };
        let known = |name: &Vec<u8>, hash: &str| recorded(name).is_some_and(|(_, known)| known == hash);
        found.extend(hash(files.clone(), &[])?);
        // `add` leaves the CRs of a file recorded with them, which hash-object cannot know; the very bytes recorded are no other file.
        files.retain(|(name, _)| recorded(name).is_some() && !known(name, &found[name].1));
        if !files.is_empty() {
            found.extend(hash(files, &["--no-filters"])?.into_iter().filter(|(name, (_, hash))| known(name, hash)));
        }
        Ok(found)
    }

    /// The topmost folder above `name` that is a link now, a junction too: what is found there is not the session folder's own, and git refuses to look.
    fn link_above(&self, name: &[u8]) -> Option<PathBuf> {
        let name = PathBuf::from(path(name).ok()?);
        name.ancestors().skip(1).filter(|a| !a.as_os_str().is_empty() && fs::symlink_metadata(self.dir.join(a)).is_ok_and(|m| m.is_symlink())).last().map(Path::to_owned)
    }

    fn behind_link(&self, name: &[u8]) -> bool {
        self.link_above(name).is_some()
    }

    /// Adds to `out` what lies at `at`, if anything, and is no `known` file: a folder with files but no known one whole, else what is unknown in it.
    fn unknown(&self, at: PathBuf, known: &BTreeSet<PathBuf>, out: &mut BTreeSet<PathBuf>) -> Result<(), FilesError> {
        let full = self.dir.join(&at);
        let fail = |e: io::Error| FilesError::Io(format!("read {}: {e}", full.display()));
        match fs::symlink_metadata(&full) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => {
                out.extend((!known.contains(&at)).then_some(at));
                return Ok(());
            }
            Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => return Ok(()),
            Err(e) => return Err(fail(e)),
        }
        let part = known.range::<PathBuf, _>((Excluded(&at), Unbounded)).next().is_some_and(|k| k.starts_with(&at));
        for entry in fs::read_dir(&full).map_err(fail)? {
            let mut inside = BTreeSet::new();
            self.unknown(at.join(entry.map_err(fail)?.file_name()), known, &mut inside)?;
            if !part && !inside.is_empty() {
                out.insert(at);
                return Ok(());
            }
            out.append(&mut inside);
        }
        Ok(())
    }

    /// Files of `index`, just added to, that the disk still has otherwise: `add` passes over some, as where an ignored submodule took a file's place.
    fn missed(&self, index: &Path) -> Result<Vec<Vec<u8>>, FilesError> {
        let mut args = vec!["diff-files", "-z", "--name-only", "--relative", "--ignore-submodules=dirty", "--"];
        let spec = self.pathspec();
        args.extend(spec.iter().map(String::as_str));
        Ok(self.git(&args, &[0], Some(index))?.split(|b| *b == 0).filter(|p| !p.is_empty()).map(<[u8]>::to_vec).collect())
    }

    /// What a restore of `target` over the files of `now` would delete or overwrite for good: `now` itself keeps what it holds unless `other` is given, the only commit then that keeps its ref beside `target`; of the files `missed`, `now` tells nothing.
    fn lost(&self, target: &str, now: &str, other: Option<&str>, missed: &[Vec<u8>]) -> Result<Vec<String>, FilesError> {
        // Git takes a junction for a folder, so it would write and delete in what that points to.
        #[cfg(windows)]
        {
            let mut links: BTreeSet<_> = missed.iter().filter_map(|p| self.link_above(p)).map(|p| shown(&link_text(&p))).collect();
            for side in std::iter::once(now).chain(other) {
                let moved = self.git(&["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--relative", target, side, "--", "."], &[0], None)?;
                links.extend(moved.split(|b| *b == 0).filter_map(|p| self.link_above(p)).map(|p| shown(&link_text(&p))));
            }
            if !links.is_empty() {
                return Ok(links.into_iter().collect());
            }
        }
        let gone = self.git(&["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=DT", "--relative", target, now, "--", "."], &[0], None)?;
        let (mut gone, mut ways) = (gone.split(|b| *b == 0), BTreeSet::new());
        while let (Some(kinds), Some(file)) = (gone.next(), gone.next()) {
            let file = PathBuf::from(path(file)?);
            // Whatever lies at a path the restore makes, or above it, makes way, but a folder above it or where a submodule goes, which git leaves as it is.
            let own = !kinds.starts_with(format!(":{GITLINK}").as_bytes());
            let blocks = |at: &&Path| !at.as_os_str().is_empty() && fs::symlink_metadata(self.dir.join(at)).is_ok_and(|m| !m.is_dir() || (own && *at == file));
            ways.extend(file.ancestors().filter(blocks).last().map(Path::to_owned));
        }
        if ways.is_empty() && other.is_none() && missed.is_empty() {
            return Ok(Vec::new());
        }
        let (mut held, put, mut lost) = (self.listed(now)?, self.listed(target)?, BTreeSet::new());
        let missed: Vec<&Vec<u8>> = missed.iter().filter(|p| held.contains_key(*p)).collect();
        let there = self.on_disk(missed.iter().copied().filter(|p| !self.behind_link(p)), |p| held.get(p))?;
        for p in missed {
            let was = held.remove(p);
            match there.get(p) {
                Some(file) => {
                    if other.is_none() && Some(file) != was.as_ref() {
                        lost.insert(PathBuf::from(path(p)?));
                    }
                    held.insert(p.clone(), file.clone());
                }
                // A folder, or nothing.
                None if put.contains_key(p) => drop(ways.insert(PathBuf::from(path(p)?))),
                None => {}
            }
        }
        if let Some(other) = other {
            let kept = self.listed(other)?;
            // Ignored now, so `now` has it not.
            let hidden = self.on_disk(kept.keys().filter(|p| !held.contains_key(*p) && !self.behind_link(p)), |p| kept.get(p))?;
            held.extend(hidden);
            let stays = |p: &Vec<u8>, file: &(String, String)| put.get(p) == Some(file) || kept.get(p) == Some(file);
            for p in held.iter().filter(|(p, file)| !stays(p, file) && (put.contains_key(*p) || kept.contains_key(*p))).map(|(p, _)| p) {
                lost.insert(PathBuf::from(path(p)?));
            }
            held.retain(|p, file| stays(p, file));
        }
        let known = held.keys().map(|p| path(p).map(PathBuf::from)).collect::<Result<BTreeSet<_>, _>>()?;
        ways.into_iter().try_for_each(|way| self.unknown(way, &known, &mut lost))?;
        Ok(lost.iter().filter(|p| !p.ancestors().skip(1).any(|a| lost.contains(a))).map(|p| shown(&link_text(p))).collect())
    }

    /// Paths an undo writes or deletes whose files differ from what the finished rewind left: the restored checkpoint's file, or the `undo` file of one kept as ignored, or none.
    fn since(&self, undo: &str) -> Result<Vec<String>, FilesError> {
        let restored = text(self.git(&["rev-parse", "--verify", "--quiet", &format!("{undo}^1")], &[0, 1], None)?)?;
        let restored = if restored.is_empty() { undo.to_owned() } else { restored };
        let (was, held) = (self.listed(&restored)?, self.listed(undo)?);
        // A file and a folder cannot share a name: what one side has under a file of the restored one, or a file in its folder's place, the rewind took away.
        let under = |path: &[u8]| (0..path.len()).any(|i| path[i] == b'/' && was.contains_key(&path[..i]));
        let over = |path: &[u8]| was.range([path, b"/"].concat()..).next().is_some_and(|(p, _)| p.starts_with(&[path, b"/"].concat()));
        let only: Vec<&Vec<u8>> = held.keys().filter(|p| !was.contains_key(*p) && !under(p) && !self.behind_link(p)).collect();
        let input: Vec<u8> = only.iter().flat_map(|p| p.iter().copied().chain([0])).collect();
        let ignored = self.indexed(|index| self.git_input(&["check-ignore", "--no-index", "-z", "--stdin"], &[0, 1], index, &input))?;
        let kept: BTreeSet<&[u8]> = ignored.split(|b| *b == 0).filter(|p| !p.is_empty()).collect();
        // The rewind put every .gitignore as the restored checkpoint has it, ignored or not.
        let rules = |path: &[u8]| path.rsplit(|b| *b == b'/').next() == Some(b".gitignore".as_slice());
        let expected = |path: &Vec<u8>| was.get(path).or_else(|| (kept.contains(path.as_slice()) && !over(path) && !rules(path)).then(|| &held[path]));
        let actual = self.on_disk(was.keys().chain(only.iter().copied()), expected)?;
        let known = was.keys().map(|p| path(p).map(PathBuf::from)).collect::<Result<BTreeSet<_>, _>>()?;
        let mut changed = Vec::new();
        for name in was.keys().chain(only.iter().copied()) {
            // Where the undo writes a file, a folder is as the rewind left it while it holds the restored files alone.
            let mut new = BTreeSet::new();
            if !was.contains_key(name) && !actual.contains_key(name) {
                self.unknown(path(name)?.into(), &known, &mut new)?;
            }
            // What the undo brings back anyway, as a file the rewind could not delete, is no change.
            let there = actual.get(name);
            if (there != expected(name) && (there.is_none() || there != held.get(name))) || !new.is_empty() {
                changed.push(shown(name));
            }
        }
        changed.sort();
        Ok(changed)
    }

    /// Removes the `undo` an undo restored from, in that repository, only while the directory still resolves to itself and the ref still names that commit.
    pub fn unmark(&self, undone: &Undone) -> Result<(), FilesError> {
        pinned(self.dir, || self.git(&[&undone.git_dir, "update-ref", "-d", &self.reference(UNDO), &undone.commit], &[0], None).map(drop))
    }

    /// The files no longer match `held`, the tree they had before a restore that failed.
    fn changed(&self, index: &Path, target: &str, held: &str) -> Result<bool, FilesError> {
        Ok(self.tree(&self.commit(index, Some(target))?)? != held)
    }

    /// A file of `other`, the files a rewind left, that `target` has not is off the disk: a failed undo deleted it, though `changed` misses one ignored now.
    fn took(&self, target: &str, other: Option<&str>) -> Result<bool, FilesError> {
        let (put, left) = (self.listed(target)?, other.map(|o| self.listed(o)).transpose()?.unwrap_or_default());
        for p in left.keys().filter(|p| !put.contains_key(*p)) {
            if !fs::symlink_metadata(self.dir.join(path(p)?)).is_ok_and(|m| !m.is_dir()) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// After a failed restore: puts the previous `undo` back and fails when the files still match `held`, else keeps the new `undo` so the files can come back.
    fn unwind(&self, index: &Path, target: &str, held: &str, old: Option<String>, e: FilesError) -> Result<Option<Partly>, FilesError> {
        match self.changed(index, target, held) {
            Ok(false) => {
                let back = match &old {
                    Some(c) => self.mark(UNDO, c),
                    None => self.git(&["update-ref", "-d", &self.reference(UNDO)], &[0], None).map(drop),
                };
                match back {
                    Ok(()) => {
                        warn!(dir = %self.dir.display(), session = %self.session, error = %e, "rewind changed no file; the previous undo point stays");
                        Err(e)
                    }
                    Err(r) => {
                        error!(dir = %self.dir.display(), session = %self.session, error = %r, "cannot put the previous undo point back; undo returns to the files now");
                        Ok(Some(Partly(e)))
                    }
                }
            }
            Ok(true) => Ok(Some(Partly(e))),
            Err(r) => {
                error!(dir = %self.dir.display(), session = %self.session, error = %r, "cannot tell what the failed rewind changed; undo returns to the files before it");
                Ok(Some(Partly(e)))
            }
        }
    }
}

/// The bytes git stores for a symbolic link to `target`.
pub(crate) fn link_text(target: &Path) -> Vec<u8> {
    #[cfg(unix)]
    return std::os::unix::ffi::OsStrExt::as_bytes(target.as_os_str()).to_vec();
    #[cfg(not(unix))]
    return target.to_string_lossy().replace('\\', "/").into_bytes();
}

/// `name` for people: as is, or quoted like git with `core.quotePath=false` when it holds a quote, a backslash, a control byte or bytes that are not UTF-8, so each name shows one way.
pub(crate) fn shown(name: &[u8]) -> String {
    let plain = |c: char| c != '"' && c != '\\' && !c.is_ascii_control();
    if let Ok(text) = std::str::from_utf8(name)
        && text.chars().all(plain)
    {
        return text.to_owned();
    }
    let mut out = String::from('"');
    for chunk in name.utf8_chunks() {
        for c in chunk.valid().chars() {
            match c {
                '"' | '\\' => out.extend(['\\', c]),
                c if c.is_ascii_control() => out.push_str(&format!("\\{:03o}", c as u8)),
                c => out.push(c),
            }
        }
        for b in chunk.invalid() {
            out.push_str(&format!("\\{b:03o}"));
        }
    }
    out.push('"');
    out
}

/// `path` as a C-quoted line, which `hash-object --stdin-paths` unquotes, so newlines, a trailing CR or a leading quote stay in the path.
fn quoted(path: &[u8]) -> Vec<u8> {
    let mut line = vec![b'"'];
    for &b in path {
        match b {
            b'"' | b'\\' => line.extend([b'\\', b]),
            0..0x20 | 0x7f => line.extend(format!("\\{b:03o}").bytes()),
            _ => line.push(b),
        }
    }
    line.extend(*b"\"\n");
    line
}

/// The tree mode of a regular file: its executable bit on Unix; elsewhere the recorded executable or link mode, which that file system cannot show.
fn file_mode(meta: &fs::Metadata, recorded: Option<&str>) -> String {
    #[cfg(unix)]
    {
        let _ = recorded;
        let exec = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o100 != 0;
        if exec { "100755" } else { "100644" }.to_owned()
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        recorded.filter(|m| matches!(*m, "100755" | "120000")).unwrap_or("100644").to_owned()
    }
}

/// A rewind that changed something before it failed: `undo` holds the files from before the rewind; restoring them to the checkpoint then failed part way.
#[derive(Debug)]
pub struct Partly(pub FilesError);

/// Deletes every checkpoint ref of `session` in the common git directory `git` in one transaction; returns the refs and commits deleted, none when the directory is gone.
pub fn remove(git: &Path, session: &str) -> Result<Vec<(String, String)>, FilesError> {
    if !git.try_exists().map_err(|e| FilesError::Io(format!("check {}: {e}", git.display())))? {
        info!(git = %git.display(), %session, "git directory gone; no checkpoint refs to remove");
        return Ok(Vec::new());
    }
    let dir = format!("--git-dir={}", git.display());
    let out = text(run_env(git, [dir.as_str(), "for-each-ref", "--format=%(refname) %(objectname)", &format!("refs/ely/{session}/")], &[0], &[])?)?;
    let refs: Vec<(String, String)> = out.lines().filter_map(|l| l.split_once(' ')).map(|(r, c)| (r.to_owned(), c.to_owned())).collect();
    let deletes: String = refs.iter().map(|(r, c)| format!("delete {r} {c}\n")).collect();
    if !deletes.is_empty() {
        run_input(git, &[dir.as_str(), "update-ref", "--stdin"], deletes.as_bytes())?;
    }
    info!(git = %git.display(), %session, refs = refs.len(), "checkpoints removed");
    Ok(refs)
}

/// Creates again refs that `remove` deleted, in one transaction.
pub fn put_back(git: &Path, refs: &[(String, String)]) -> Result<(), FilesError> {
    let dir = format!("--git-dir={}", git.display());
    let creates: String = refs.iter().map(|(r, c)| format!("create {r} {c}\n")).collect();
    if !creates.is_empty() {
        run_input(git, &[dir.as_str(), "update-ref", "--stdin"], creates.as_bytes())?;
    }
    info!(git = %git.display(), refs = refs.len(), "checkpoint refs put back");
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::Cell;
    use std::process::Command;

    use super::*;

    thread_local! {
        /// The git subcommand `Spot::git` refuses on this thread.
        pub(crate) static FAIL: Cell<Option<&'static str>> = const { Cell::new(None) };
    }

    /// T149 review: a name shows as is unless it holds a quote, a backslash, a control byte or bytes that are not UTF-8; then it is quoted, so two names never show alike.
    #[test]
    fn a_name_shows_one_way() {
        assert_eq!(shown("文件 a.txt".as_bytes()), "文件 a.txt");
        assert_eq!(shown(b"n\nl"), "\"n\\012l\"");
        assert_eq!(shown(b"x\xff"), "\"x\\377\"");
        assert_eq!(shown("x\u{fffd}".as_bytes()), "x\u{fffd}");
        assert_eq!(shown(b"\"x\\377\""), "\"\\\"x\\\\377\\\"\"");
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = crate::start::output(Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).current_dir(dir)).unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    /// A repository `work` with `a.txt` committed, and a session home beside it.
    fn repo(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let root = crate::session::canonical(&crate::repo_tmp(name)).unwrap();
        let (dir, home) = (root.join("work"), root.join("home"));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&home).unwrap();
        git(&dir, &["init", "-q"]);
        fs::write(dir.join("a.txt"), "1").unwrap();
        (root, dir, home)
    }

    /// T118 ① (V06): a rewind that fails before restoring anything, here on the check of what it would touch, keeps the undo point of the rewind before it.
    #[test]
    fn a_rewind_failing_before_its_restore_keeps_the_earlier_undo() {
        let (root, dir, home) = repo("checkpoint-touch-fails");
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        spot.take("1").unwrap();
        fs::write(dir.join("a.txt"), "2").unwrap();
        assert!(spot.rewind("1", false).unwrap().is_none());
        let earlier = spot.need(UNDO).unwrap();
        fs::write(dir.join("a.txt"), "3").unwrap();
        FAIL.with(|f| f.set(Some("ls-files")));
        let failed = spot.rewind("1", false);
        FAIL.with(|f| f.set(None));
        let (undo, a) = (spot.need(UNDO).unwrap(), fs::read_to_string(dir.join("a.txt")).unwrap());
        fs::remove_dir_all(&root).unwrap();
        assert!(failed.is_err(), "{failed:?}");
        assert_eq!((undo, a.as_str()), (earlier, "3"));
    }

    /// T118 ③: Core's data directory with files tracked at HEAD stays out of every checkpoint, ignored or not, so a .gitignore change between turns shows no change there.
    #[test]
    fn a_tracked_data_directory_is_left_out_whether_ignored_or_not() {
        let (root, dir, home) = repo("checkpoint-tracked-data");
        fs::create_dir_all(dir.join("data")).unwrap();
        fs::write(dir.join("data").join("x.txt"), "x").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: Some("data".to_owned()) };
        let plain = spot.take("1").unwrap();
        fs::write(dir.join(".gitignore"), "data/\n").unwrap();
        let ignored = spot.take("2").unwrap();
        let diff = spot.diff(1, 2).unwrap();
        let listed: Vec<String> = [&plain, &ignored].iter().map(|c| git(&dir, &["ls-tree", "-r", "--name-only", c])).collect();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(listed, ["a.txt", ".gitignore\na.txt"]);
        assert!(!diff.contains("data/x.txt"), "{diff}");
    }
    /// A rewind of a turn that stopped ignoring files keeps those files: they were ignored at the checkpoint, not made by the turn.
    #[test]
    fn a_rewind_keeps_files_the_turn_only_stopped_ignoring() {
        let (root, dir, home) = repo("checkpoint-unignored");
        fs::write(dir.join(".gitignore"), "deps/\n").unwrap();
        fs::create_dir_all(dir.join("deps")).unwrap();
        fs::write(dir.join("deps").join("lib.js"), "lib").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        spot.take("1").unwrap();
        fs::remove_file(dir.join(".gitignore")).unwrap();
        fs::write(dir.join("a.txt"), "2").unwrap();
        fs::write(dir.join("new.txt"), "n").unwrap();
        let rewound = spot.rewind("1", false).unwrap();
        let after = (dir.join("deps").join("lib.js").exists(), fs::read_to_string(dir.join(".gitignore")).ok(), fs::read_to_string(dir.join("a.txt")).unwrap(), dir.join("new.txt").exists());
        let undone = spot.undo(false).unwrap().0;
        let back = (dir.join("deps").join("lib.js").exists(), dir.join(".gitignore").exists(), fs::read_to_string(dir.join("a.txt")).unwrap(), dir.join("new.txt").exists());
        fs::remove_dir_all(&root).unwrap();
        assert!(rewound.is_none() && undone.is_none(), "{rewound:?} {undone:?}");
        assert_eq!(after, (true, Some("deps/\n".to_owned()), "1".to_owned(), false), "rewind: deps kept, .gitignore back, turn's edits gone");
        assert_eq!(back, (true, false, "2".to_owned(), true), "undo: the turn's files return, deps kept");
    }

    /// A rewind of a turn that narrowed the ignore rules keeps the files they stopped ignoring, also when the rewind is tried again.
    #[test]
    fn a_rewind_keeps_files_a_narrowed_ignore_rule_exposed() {
        let (root, dir, home) = repo("checkpoint-narrowed");
        fs::write(dir.join(".gitignore"), "deps/\n.env\n").unwrap();
        fs::create_dir_all(dir.join("deps")).unwrap();
        fs::write(dir.join("deps").join("lib.js"), "lib").unwrap();
        fs::write(dir.join(".env"), "KEY=1").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
        spot.take("1").unwrap();
        fs::write(dir.join(".gitignore"), "deps/\n").unwrap();
        fs::write(dir.join("a.txt"), "2").unwrap();
        let first = spot.rewind("1", false).unwrap();
        let after = (dir.join(".env").exists(), fs::read_to_string(dir.join(".gitignore")).unwrap(), fs::read_to_string(dir.join("a.txt")).unwrap());
        fs::write(dir.join(".gitignore"), "deps/\n").unwrap();
        let again = spot.rewind("1", true).unwrap();
        let retried = (dir.join(".env").exists(), dir.join("deps").join("lib.js").exists());
        fs::remove_dir_all(&root).unwrap();
        assert!(first.is_none() && again.is_none(), "{first:?} {again:?}");
        assert_eq!(after, (true, "deps/\n.env\n".to_owned(), "1".to_owned()), "rewind: .env kept, the rules back, the turn's edit gone");
        assert_eq!(retried, (true, true), "a retried rewind keeps them too");
    }

    /// T206: in a folder at any depth of the repository an undo is refused for exactly the files edited since the rewind, whatever a file of the same name at the top holds.
    #[test]
    fn an_undo_reads_the_session_folders_own_files() {
        for (i, folder) in ["", "sub", "s p/深/it's"].into_iter().enumerate() {
            let twins: &[Option<&str>] = if folder.is_empty() { &[None] } else { &[None, Some("1"), Some("2"), Some("edited")] };
            for &twin in twins {
                for edited in [false, true] {
                    let (root, top, home) = repo(&format!("checkpoint-folder-{i}-{}-{edited}", twin.unwrap_or("none")));
                    let dir = if folder.is_empty() { top.clone() } else { top.join(folder) };
                    fs::create_dir_all(&dir).unwrap();
                    if !folder.is_empty() {
                        match twin {
                            Some(body) => fs::write(top.join("a.txt"), body).unwrap(),
                            None => fs::remove_file(top.join("a.txt")).unwrap(),
                        }
                    }
                    fs::write(dir.join("a.txt"), "1").unwrap();
                    git(&top, &["add", "-A"]);
                    git(&top, &["commit", "-q", "-m", "init"]);
                    let dir = crate::session::canonical(&dir).unwrap();
                    let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
                    spot.take("1").unwrap();
                    fs::write(dir.join("a.txt"), "2").unwrap();
                    let rewound = spot.rewind("1", false).map(|partly| partly.is_none());
                    if edited {
                        fs::write(dir.join("a.txt"), "edited").unwrap();
                    }
                    let undone = spot.undo(true).map(|(partly, _)| partly.is_none());
                    let left = fs::read_to_string(dir.join("a.txt")).unwrap();
                    fs::remove_dir_all(&root).unwrap();
                    let at = format!("{folder:?}, {twin:?} at the top, edited {edited}: {undone:?}");
                    assert!(matches!(rewound, Ok(true)), "{at}: {rewound:?}");
                    match edited {
                        true => assert!(matches!(&undone, Err(FilesError::Changed(files)) if files == &["a.txt"]) && left == "edited", "{at}, left {left}"),
                        false => assert!(matches!(undone, Ok(true)) && left == "2", "{at}, left {left}"),
                    }
                }
            }
        }
    }
}

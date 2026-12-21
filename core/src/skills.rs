use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};

use crate::home;
use crate::protocol::SkillEntry;
use crate::session::LIST_PAGE_BYTES;

/// Names turned off in settings, in the data directory.
pub const FILE: &str = "skills.json";
/// Largest `SKILL.md` body after its YAML header.
pub const BODY: usize = 64 * 1024;
/// Largest `SKILL.md` or `skills.json` Core reads.
pub const LARGEST: u64 = 1024 * 1024;
/// Longest name and description, in characters, as in the Agent Skills format.
const NAME: usize = 64;
const DESCRIPTION: usize = 1024;
/// Characters of a problem a listed skill carries, so one bad SKILL.md cannot outgrow a reply.
const PROBLEM: usize = 1024;
const BLOCK: &str = include_str!("skill.md");

#[derive(Debug)]
pub enum SkillError {
    Invalid(String),
    NotFound(String),
    Io(String),
}

impl fmt::Display for SkillError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(m) | Self::Io(m) => f.write_str(m),
            Self::NotFound(name) => write!(f, "no skill named {name}"),
        }
    }
}

/// The skills folder an agent reads: Claude Code its own, every other agent the shared one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dir {
    Claude,
    Agents,
}

impl Dir {
    /// The folder of the agent `id`; by the built-in id, since the folder is the agent's own convention.
    pub fn of(id: &str) -> Self {
        if id == "claude" { Self::Claude } else { Self::Agents }
    }

    fn key(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Agents => "agents",
        }
    }

    fn hidden(self) -> &'static str {
        match self {
            Self::Claude => ".claude",
            Self::Agents => ".agents",
        }
    }
}

/// Turned-off names by folder key; a bare list is the file Core wrote while it read only `.agents/skills`.
#[derive(Deserialize)]
#[serde(untagged)]
enum Off {
    Dirs(BTreeMap<String, BTreeSet<String>>),
    Agents(BTreeSet<String>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    #[serde(default)]
    disabled: Option<Off>,
}

#[derive(Serialize)]
struct Stored {
    disabled: BTreeMap<String, BTreeSet<String>>,
}

#[derive(Deserialize)]
struct Head {
    name: Option<String>,
    description: Option<String>,
}

/// One skill found on disk, its `SKILL.md` already read.
pub struct Found {
    pub entry: SkillEntry,
    body: String,
    size: u64,
}

/// `<base>/.claude/skills` or `<base>/.agents/skills`.
pub fn root(base: &Path, dir: Dir) -> PathBuf {
    base.join(dir.hidden()).join("skills")
}

/// Every folder's turned-off names, keyed `claude` or `agents`.
fn stored(data: &Path) -> Result<BTreeMap<String, BTreeSet<String>>, SkillError> {
    let file = data.join(FILE);
    let body = match bytes(&file) {
        Ok(body) => body,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(SkillError::Io(format!("read {}: {e}", file.display()))),
    };
    let read = serde_json::from_slice::<Saved>(&body).map_err(|e| SkillError::Invalid(format!("{}: {e}", file.display())))?;
    let all = match read.disabled {
        None => BTreeMap::new(),
        Some(Off::Agents(names)) => BTreeMap::from([(Dir::Agents.key().to_owned(), names)]),
        Some(Off::Dirs(all)) => all,
    };
    if let Some(key) = all.keys().find(|k| ![Dir::Claude.key(), Dir::Agents.key()].contains(&k.as_str())) {
        return Err(SkillError::Invalid(format!("{}: {key:?} is not a skills folder; use claude or agents", file.display())));
    }
    Ok(all)
}

fn off(data: &Path, dir: Dir) -> Result<BTreeSet<String>, SkillError> {
    Ok(stored(data)?.remove(dir.key()).unwrap_or_default())
}

/// A name Core can store and match: trimmed, without control characters, at most 64 characters.
fn usable(name: &str) -> bool {
    !name.is_empty() && name.trim() == name && !name.chars().any(char::is_control) && name.chars().count() <= NAME
}

/// Turns the skill `name` of the `dir` folders on or off, in the user's and every session's.
pub fn set(data: &Path, dir: Dir, name: &str, enabled: bool) -> Result<(), SkillError> {
    static WRITE: Mutex<()> = Mutex::new(());
    if !usable(name) {
        return Err(SkillError::Invalid(format!("{name:?} is not a skill name")));
    }
    let _write = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = stored(data)?;
    let disabled = all.entry(dir.key().to_owned()).or_default();
    let changed = if enabled { disabled.remove(name) } else { disabled.insert(name.to_owned()) };
    all.retain(|_, names| !names.is_empty());
    if changed {
        let file = data.join(FILE);
        let body = serde_json::to_vec_pretty(&Stored { disabled: all }).map_err(|e| SkillError::Io(format!("encode {}: {e}", file.display())))?;
        if body.len() as u64 > LARGEST {
            warn!(skill = %name, bytes = body.len(), "the list of turned-off skills would pass its limit; not written");
            return Err(SkillError::Invalid(format!("{} would pass {LARGEST} bytes; turn some skills back on first", file.display())));
        }
        home::write_file(&file, &body).map_err(|e| SkillError::Io(format!("write {}: {e}", file.display())))?;
    }
    info!(skill = %name, dir = dir.key(), enabled, changed, "skill switched");
    Ok(())
}

/// The `name` and `description` of the YAML header that opens `text`, and the text after it.
pub(crate) fn head(text: &str) -> Result<(String, String, String), String> {
    let mut lines = text.strip_prefix('\u{feff}').unwrap_or(text).split_inclusive('\n');
    if lines.next().map(str::trim_end) != Some("---") {
        return Err("SKILL.md does not open with a --- YAML header".to_owned());
    }
    let mut yaml = String::new();
    loop {
        match lines.next() {
            None => return Err("the YAML header of SKILL.md has no closing ---".to_owned()),
            Some(line) if line.trim_end() == "---" => break,
            Some(line) => yaml.push_str(line),
        }
    }
    let head: Head = serde_saphyr::from_str(&yaml).map_err(|e| format!("the YAML header of SKILL.md: {e}"))?;
    let field = |v: Option<String>, key: &str| v.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()).ok_or_else(|| format!("the YAML header of SKILL.md has no {key}"));
    let (name, description) = (field(head.name, "name")?, field(head.description, "description")?);
    if !usable(&name) {
        return Err(format!("the name {name:?} has a line break or control character, or is over {NAME} characters"));
    }
    if description.chars().count() > DESCRIPTION {
        return Err(format!("the description is over {DESCRIPTION} characters"));
    }
    Ok((name, description, lines.collect()))
}

/// A regular file of at most LARGEST bytes, opened without blocking on a FIFO.
fn bytes(file: &Path) -> std::io::Result<Vec<u8>> {
    let opened = crate::files::open(file)?;
    if !opened.metadata()?.is_file() {
        return Err(std::io::Error::new(ErrorKind::InvalidInput, "not a regular file"));
    }
    let mut body = Vec::new();
    opened.take(LARGEST + 1).read_to_end(&mut body)?;
    if body.len() as u64 > LARGEST {
        return Err(std::io::Error::new(ErrorKind::InvalidInput, format!("over {LARGEST} bytes")));
    }
    Ok(body)
}

/// The name, description, body and file size of `SKILL.md`, its body at most BODY bytes.
fn read(file: &Path) -> Result<(String, String, String, u64), String> {
    let raw = bytes(file).map_err(|e| format!("read {}: {e}", file.display()))?;
    let size = raw.len() as u64;
    let text = String::from_utf8(raw).map_err(|_| format!("{} is not UTF-8", file.display()))?;
    let (name, description, body) = head(&text)?;
    if body.len() > BODY {
        return Err(format!("the body of {} is over {BODY} bytes", file.display()));
    }
    Ok((name, description, body, size))
}

/// The skills under `root(base, which)`; `folder` marks `base` as a session folder, not the user's home.
fn scan(base: &Path, which: Dir, folder: bool, disabled: &BTreeSet<String>) -> Result<Vec<Found>, SkillError> {
    let dir = root(base, which);
    let Some(text) = base.to_str() else {
        warn!(path = %dir.display(), "skills under a path that is not UTF-8 are not listed");
        return Ok(Vec::new());
    };
    let folder = folder.then_some(text);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(SkillError::Io(format!("list {}: {e}", dir.display()))),
    };
    let mut found = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| SkillError::Io(format!("list {}: {e}", dir.display())))?.path();
        let (Some(shown), Some(leaf)) = (path.to_str(), path.file_name().and_then(|n| n.to_str())) else {
            warn!(path = %path.display(), "a skill folder whose path is not UTF-8 is not listed");
            continue;
        };
        let file = path.join("SKILL.md");
        let read = match fs::metadata(&path) {
            Ok(m) if !m.is_dir() => {
                debug!(path = %path.display(), "not a skill folder");
                continue;
            }
            Ok(_) => match fs::metadata(&file) {
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    debug!(path = %path.display(), "folder without SKILL.md");
                    continue;
                }
                Err(e) => Err(format!("stat {}: {e}", file.display())),
                Ok(_) => read(&file),
            },
            Err(e) => Err(format!("stat {}: {e}", path.display())),
        };
        let (name, description, body, size, problem) = match read {
            Ok((name, description, body, size)) => (name, description, body, size, None),
            Err(why) => (leaf.to_owned(), String::new(), String::new(), 0, Some(why.chars().take(PROBLEM).collect())),
        };
        let enabled = !disabled.contains(&name);
        found.push(Found { entry: SkillEntry { name, description, path: shown.to_owned(), folder: folder.map(str::to_owned), enabled, problem }, body, size });
    }
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for f in found.iter().filter(|f| f.entry.problem.is_none()) {
        *counts.entry(f.entry.name.clone()).or_default() += 1;
    }
    for f in &mut found {
        let n = counts.get(&f.entry.name).copied().unwrap_or(0);
        if f.entry.problem.is_none() && n > 1 {
            f.entry.problem = Some(format!("{n} skill folders in {} are named {}", dir.display(), f.entry.name));
            f.body.clear();
        }
    }
    for f in found.iter().filter(|f| f.entry.problem.is_some()) {
        warn!(path = %f.entry.path, why = f.entry.problem.as_deref().unwrap_or_default(), "skill cannot be used");
    }
    Ok(found)
}

/// The `dir` skills of `home` and of each folder in path order; with `one` set a usable folder skill hides the user's of its name.
pub fn list(data: &Path, home: Option<&Path>, folders: &[String], dir: Dir, one: bool) -> Result<Vec<SkillEntry>, SkillError> {
    let disabled = off(data, dir)?;
    let mut mine = Vec::new();
    for folder in folders {
        mine.extend(scan(Path::new(folder), dir, true, &disabled)?);
    }
    let user = match home {
        Some(home) => scan(home, dir, false, &disabled)?,
        None => Vec::new(),
    };
    let user: Vec<Found> = user.into_iter().filter(|u| !one || !mine.iter().any(|m| m.entry.problem.is_none() && m.entry.name == u.entry.name)).collect();
    let mut all = BTreeMap::new();
    for f in user.into_iter().chain(mine) {
        all.entry(f.entry.path.clone()).or_insert(f.entry);
    }
    Ok(all.into_values().collect())
}

/// The entries after `after` in path order, up to LIST_PAGE_BYTES of JSON and at least one, and whether more follow.
pub fn page(all: Vec<SkillEntry>, after: Option<&str>) -> Result<(Vec<SkillEntry>, bool), SkillError> {
    let (mut page, mut bytes) = (Vec::new(), 0);
    for entry in all.into_iter().filter(|e| after.is_none_or(|a| e.path.as_str() > a)) {
        let size = serde_json::to_vec(&entry).map_err(|e| SkillError::Io(format!("encode a skill: {e}")))?.len();
        if !page.is_empty() && bytes + size > LIST_PAGE_BYTES {
            return Ok((page, true));
        }
        bytes += size;
        page.push(entry);
    }
    Ok((page, false))
}

/// The enabled, usable `dir` skill `name` for a session in `folder`, the folder's before the user's.
pub fn find(data: &Path, home: Option<&Path>, folder: &Path, dir: Dir, name: &str) -> Result<Found, SkillError> {
    let disabled = off(data, dir)?;
    let mut sources = vec![scan(folder, dir, true, &disabled)?];
    if let Some(home) = home {
        sources.push(scan(home, dir, false, &disabled)?);
    }
    let mut broken = None;
    for found in sources.into_iter().flatten().filter(|f| f.entry.name == name) {
        match &found.entry.problem {
            None if found.entry.enabled => return Ok(found),
            None => return Err(SkillError::Invalid(format!("skill {name} is turned off"))),
            Some(why) => {
                broken.get_or_insert_with(|| why.clone());
            }
        }
    }
    Err(match broken {
        Some(why) => SkillError::Invalid(format!("skill {name}: {why}")),
        None => SkillError::NotFound(name.to_owned()),
    })
}

impl Found {
    /// The text block the agent gets for this skill.
    pub fn block(&self) -> String {
        let fields = [("{name}", self.entry.name.as_str()), ("{path}", self.entry.path.as_str()), ("{body}", self.body.as_str())];
        let (mut out, mut rest) = (String::new(), BLOCK.trim_end());
        while let Some(at) = rest.find('{') {
            out.push_str(&rest[..at]);
            rest = &rest[at..];
            let (value, len) = fields.iter().find(|(k, _)| rest.starts_with(k)).map_or(("{", 1), |(k, v)| (*v, k.len()));
            out.push_str(value);
            rest = &rest[len..];
        }
        out.push_str(rest);
        out
    }

    /// Its instructions, the text after the YAML header.
    pub fn body(&self) -> &str {
        &self.body
    }

    /// The bytes of its `SKILL.md`, header included.
    pub fn size(&self) -> u64 {
        self.size
    }
}

#[cfg(test)]
mod tests;

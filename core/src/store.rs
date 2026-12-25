use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use agent_client_protocol::v1::schema;
use anyhow::{Context, anyhow, ensure};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use tracing::{debug, info, warn};

use crate::acp::{Media, Permit, Question, QuestionAnswer, Step, Tool};
use crate::protocol::ErrorKind;

/// Bytes read per step when looking back for a line break.
const CHUNK: u64 = 64 * 1024;
/// Bytes that hold a line's `{"seq":` and any u64 after it.
const HEAD: u64 = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Running,
    Waiting,
    Stuck,
    Done,
}

/// A file attached to a user message: an image Core stored under the session's home, or a file in the session directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Attached {
    pub kind: AttachedKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    /// Relative to the session's home for an image, to the session directory for a file; empty for a skill, which the thread records by name only.
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AttachedKind {
    Image,
    File,
    Skill,
}

/// How a forwarded permission request ended: an option the user chose, cancelled by stop or turn end, or rejected because Core restarted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Resolution {
    Chosen(String),
    Cancelled,
    Rejected,
}

/// The tokens an agent reported for one turn, `tokens` in all; what it did not report, or a line written before it was kept, is left out.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Usage {
    pub tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub input: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub output: Option<u64>,
    /// Part of `output`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thought: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cached_read: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cached_write: Option<u64>,
}

impl From<&schema::Usage> for Usage {
    fn from(u: &schema::Usage) -> Self {
        Self { tokens: u.total_tokens, input: Some(u.input_tokens), output: Some(u.output_tokens), thought: u.thought_tokens, cached_read: u.cached_read_tokens, cached_write: u.cached_write_tokens }
    }
}

/// The 11 thread event types of the PRD.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Kind {
    User {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<Attached>,
        /// The number of the turn it started or, sent into a running turn, joined; absent in threads written before checkpoints.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        turn: Option<u64>,
        /// Sent into the running turn `turn`, so it starts none.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        joined: bool,
        /// The queue id of a message that joined a turn, by which a restart tells whether it was written.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        item: Option<String>,
    },
    Text { text: String },
    Thought { text: String },
    Media(Media),
    Tool(Tool),
    /// The agent's whole plan as of this event; each event replaces the last.
    Plan { steps: Vec<Step> },
    /// Tokens the agent reported for the turn that just ended.
    Usage(Usage),
    Consult { role: String, ms: u64 },
    /// A permission request forwarded to the user (no `outcome`), then its end under the same id.
    Permission {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        tool: Option<Box<Tool>>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        options: Vec<Permit>,
        /// The questions of an agent's form; its `options` then hold only what declines it.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<Question>>", optional)]
        questions: Vec<Question>,
        /// The answers a form ended with, those to secret questions left out.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<QuestionAnswer>>", optional)]
        answers: Vec<QuestionAnswer>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        outcome: Option<Resolution>,
    },
    Status {
        status: Status,
        /// The number of the turn a `running` status starts; absent on other statuses and in threads written before it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        turn: Option<u64>,
    },
    /// `kind` is set when the error has a protocol category, such as needs_login; lines written before it have none.
    Error {
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        kind: Option<ErrorKind>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(rename = "ThreadEvent")]
pub struct Event {
    pub seq: u64,
    /// Unix time in milliseconds.
    pub at: u64,
    #[serde(flatten)]
    pub kind: Kind,
}

/// Canonical paths and file identities of the threads open for writing here; `core.lock` keeps other processes out.
static OPEN: Mutex<BTreeSet<Key>> = Mutex::new(BTreeSet::new());

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Key {
    Path(PathBuf),
    File(u64, u64),
}

/// Registry keys held by one writer; the path is claimed before the file is opened or created.
struct Claim(Vec<Key>);

impl Claim {
    fn path(path: &Path) -> anyhow::Result<Self> {
        let (dir, name) = (path.parent().unwrap_or(Path::new(".")), path.file_name().with_context(|| format!("no file name in {}", path.display()))?);
        let key = fs::canonicalize(dir).with_context(|| format!("resolve {}", dir.display()))?.join(name);
        #[cfg(any(windows, target_os = "macos"))]
        let key = PathBuf::from(key.to_string_lossy().to_lowercase());
        let mut claim = Self(Vec::new());
        claim.add(Key::Path(key), path)?;
        Ok(claim)
    }

    fn add(&mut self, key: Key, path: &Path) -> anyhow::Result<()> {
        let fresh = OPEN.lock().unwrap_or_else(|e| e.into_inner()).insert(key.clone());
        ensure!(fresh, "thread {} is already open", path.display());
        self.0.push(key);
        Ok(())
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
        for key in &self.0 {
            open.remove(key);
        }
    }
}

#[cfg(unix)]
pub(crate) fn identity(file: &File, path: &Path) -> anyhow::Result<Key> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().with_context(|| format!("stat {}", path.display()))?;
    Ok(Key::File(meta.dev(), meta.ino()))
}

#[cfg(windows)]
pub(crate) fn identity(file: &File, path: &Path) -> anyhow::Result<Key> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error()).with_context(|| format!("file id of {}", path.display()));
    }
    Ok(Key::File(u64::from(info.dwVolumeSerialNumber), (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)))
}

/// Opens a regular file without following a last-component link or blocking on a FIFO.
pub(crate) fn open_regular(path: &Path, write: bool) -> anyhow::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    if write {
        options.write(true).create(true).truncate(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.open(path).with_context(|| format!("open {}", path.display()))?;
    let meta = file.metadata().with_context(|| format!("stat {}", path.display()))?;
    ensure!(meta.is_file(), "{} is not a regular file", path.display());
    Ok(file)
}

/// The only writer of one append-only JSONL thread file.
pub struct Thread {
    path: PathBuf,
    file: File,
    len: u64,
    /// The file goes on past `len` with a line cut by a crash, until `drop_cut`.
    cut: bool,
    next: u64,
    broken: bool,
    _claim: Claim,
    #[cfg(test)]
    refuse: Option<Box<dyn FnOnce() + Send>>,
    #[cfg(test)]
    pub(crate) syncs: usize,
}

impl Thread {
    /// Opens or creates a thread, checking its last event and that the line before has the seq before; neither a byte nor the access of a file that was there changes: a last line without a newline, a write cut by a crash, stays until `drop_cut`.
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        }
        let mut claim = Claim::path(path)?;
        let mut file = open_regular(path, true)?;
        claim.add(identity(&file, path)?, path)?;
        let len = complete(&mut file, path, None)?;
        let count = match last_line(&mut file, path, len)? {
            Some((start, seq)) => {
                let before = last_line(&mut file, path, start)?.map_or(0, |(_, seq)| seq);
                ensure!(before.checked_add(1) == Some(seq), "{}: seq {seq} of the last line breaks the sequence after {before}", path.display());
                file.seek(SeekFrom::Start(start)).with_context(|| format!("seek {}", path.display()))?;
                scan(&mut file, path, seq, |_| false)?;
                seq
            }
            None => 0,
        };
        let total = file.metadata().with_context(|| format!("stat {}", path.display()))?.len();
        if total > len {
            warn!(path = %path.display(), kept = len, cut = total - len, "incomplete last line");
        }
        file.seek(SeekFrom::Start(len)).with_context(|| format!("seek {}", path.display()))?;
        info!(path = %path.display(), events = count, "thread opened");
        Ok(Self {
            path: path.to_owned(),
            file,
            len,
            cut: total > len,
            next: count + 1,
            broken: false,
            _claim: claim,
            #[cfg(test)]
            refuse: None,
            #[cfg(test)]
            syncs: 0,
        })
    }

    /// Takes the thread over once its whole session is accepted: only the user can read it from then on, and the line a crash cut goes, which must happen before anything reads the file beside this writer: from then on the file only grows, as readers assume.
    pub fn drop_cut(&mut self) -> anyhow::Result<()> {
        #[cfg(unix)]
        self.file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600)).with_context(|| format!("chmod 600 {}", self.path.display()))?;
        if self.cut {
            self.file.set_len(self.len).with_context(|| format!("truncate {}", self.path.display()))?;
            self.cut = false;
            info!(path = %self.path.display(), len = self.len, "incomplete last line dropped");
        }
        Ok(())
    }

    pub fn next_seq(&self) -> u64 {
        self.next
    }

    pub fn append(&mut self, kind: Kind) -> anyhow::Result<Event> {
        let mut events = self.append_all(vec![kind])?;
        events.pop().context("no event appended")
    }

    fn sync(&mut self) -> std::io::Result<()> {
        #[cfg(test)]
        {
            self.syncs += 1;
        }
        self.file.sync_data()
    }

    /// Appends all events in one write, on disk before it returns when they hold a user message or a turn's end; on failure none of them stays in the file.
    pub fn append_all(&mut self, kinds: Vec<Kind>) -> anyhow::Result<Vec<Event>> {
        ensure!(!self.broken, "thread {} must be reopened after a failed rollback", self.path.display());
        ensure!(!self.cut, "thread {} still ends in a line cut by a crash", self.path.display());
        #[cfg(test)]
        if let Some(run) = self.refuse.take() {
            run();
            anyhow::bail!("append to {} refused by the test", self.path.display());
        }
        let durable = kinds.iter().any(|k| matches!(k, Kind::User { .. }) || matches!(k, Kind::Status { status, .. } if *status != Status::Running));
        let at = SystemTime::now().duration_since(UNIX_EPOCH).context("system clock before 1970")?.as_millis();
        let at = u64::try_from(at).context("timestamp overflow")?;
        let events = kinds.into_iter().zip(self.next..).map(|(kind, seq)| fit(Event { seq, at, kind })).collect::<anyhow::Result<Vec<_>>>()?;
        let mut lines = Vec::new();
        for event in &events {
            serde_json::to_writer(&mut lines, event).context("encode event")?;
            lines.push(b'\n');
        }
        if let Err(e) = self.file.write_all(&lines).and_then(|()| if durable { self.sync() } else { Ok(()) }) {
            if let Err(r) = self.file.set_len(self.len).and_then(|()| self.file.seek(SeekFrom::Start(self.len))) {
                self.broken = true;
                return Err(anyhow!("append to {}: {e}; roll back failed: {r}", self.path.display()));
            }
            return Err(e).with_context(|| format!("append to {}", self.path.display()));
        }
        self.len += lines.len() as u64;
        self.next += events.len() as u64;
        debug!(path = %self.path.display(), last = self.next - 1, count = events.len(), "events appended");
        Ok(events)
    }
}

/// Up to `limit` events with `seq > after`; a line still being written is not returned. Only the lines returned are checked, and finding them costs the same wherever `after` is.
pub fn read(path: &Path, after: u64, limit: usize) -> anyhow::Result<Vec<Event>> {
    let mut file = open_regular(path, false)?;
    let end = complete(&mut file, path, None)?;
    page(&mut file, path, after.saturating_add(1), limit, end)
}

/// Up to `limit` events with `seq < before`, or the newest without `before`, oldest first; checked and found as `read` does.
pub fn read_before(path: &Path, before: Option<u64>, limit: usize) -> anyhow::Result<Vec<Event>> {
    let mut file = open_regular(path, false)?;
    let end = complete(&mut file, path, None)?;
    let Some((_, last)) = last_line(&mut file, path, end)? else { return Ok(Vec::new()) };
    let to = before.map_or(last, |b| last.min(b.saturating_sub(1)));
    let limit = limit.min(usize::try_from(to).unwrap_or(usize::MAX));
    page(&mut file, path, to - limit as u64 + 1, limit, end)
}

/// Up to `limit` events from seq `first` on; none when no line before `end` has it.
fn page(file: &mut File, path: &Path, first: u64, limit: usize, end: u64) -> anyhow::Result<Vec<Event>> {
    let mut events = Vec::new();
    if limit == 0 {
        return Ok(events);
    }
    let start = if first == 1 {
        0
    } else {
        let Some(start) = find(file, path, first, end)? else { return Ok(events) };
        ensure!(start > 0, "{}: the first event does not have seq 1", path.display());
        start
    };
    file.seek(SeekFrom::Start(start)).with_context(|| format!("seek {}", path.display()))?;
    scan(file, path, first, |e| {
        events.push(e);
        events.len() < limit
    })?;
    Ok(events)
}

/// Where the last line break before `to` (or the end of the file) ends; 0 without one.
fn complete(file: &mut File, path: &Path, to: Option<u64>) -> anyhow::Result<u64> {
    let mut pos = match to {
        Some(to) => to,
        None => file.metadata().with_context(|| format!("stat {}", path.display()))?.len(),
    };
    while pos > 0 {
        let start = pos.saturating_sub(CHUNK);
        let mut chunk = vec![0; usize::try_from(pos - start).context("chunk size")?];
        file.seek(SeekFrom::Start(start)).and_then(|_| file.read_exact(&mut chunk)).with_context(|| format!("read {}", path.display()))?;
        if let Some(i) = chunk.iter().rposition(|&b| b == b'\n') {
            return Ok(start + i as u64 + 1);
        }
        pos = start;
    }
    Ok(0)
}

/// Where the line ending at `end` starts, and its seq; None at the start of the file.
fn last_line(file: &mut File, path: &Path, end: u64) -> anyhow::Result<Option<(u64, u64)>> {
    if end == 0 {
        return Ok(None);
    }
    let start = complete(file, path, Some(end - 1))?;
    Ok(Some((start, seq_at(file, path, start)?)))
}

/// Halves the bytes before `end` to the start of the first line whose seq is `seq` or more; seqs only grow along the file, so few other lines are looked at, and only at their seq.
fn find(file: &mut File, path: &Path, seq: u64, end: u64) -> anyhow::Result<Option<u64>> {
    let (mut low, mut high, mut found) = (0, end, None);
    while low < high {
        let mid = low + (high - low) / 2;
        let start = if mid == 0 {
            0
        } else {
            file.seek(SeekFrom::Start(mid - 1)).with_context(|| format!("seek {}", path.display()))?;
            mid - 1 + BufReader::new(&mut *file).skip_until(b'\n').with_context(|| format!("read {}", path.display()))? as u64
        };
        if start >= high {
            high = mid;
        } else if seq_at(file, path, start)? < seq {
            low = start + 1;
        } else {
            found = Some(start);
            high = mid;
        }
    }
    Ok(found)
}

/// The seq of the line at `start`; every event is written with it first. One above the file's length is refused, as every event before it takes a byte or more: so a seq Core goes on from never nears the largest.
fn seq_at(file: &mut File, path: &Path, start: u64) -> anyhow::Result<u64> {
    let mut head = Vec::new();
    file.seek(SeekFrom::Start(start)).and_then(|_| Read::by_ref(file).take(HEAD).read_to_end(&mut head)).with_context(|| format!("read {}", path.display()))?;
    let digits = head.strip_prefix(br#"{"seq":"#).unwrap_or_default();
    let len = digits.iter().position(|b| !b.is_ascii_digit()).unwrap_or(0);
    let seq = std::str::from_utf8(&digits[..len]).ok().and_then(|d| d.parse().ok()).with_context(|| format!("{}: bad event at byte {start}", path.display()))?;
    let bytes = file.metadata().with_context(|| format!("stat {}", path.display()))?.len();
    ensure!(seq <= bytes, "{}: seq {seq} at byte {start} is more than the file's {bytes} bytes can hold", path.display());
    Ok(seq)
}

/// Feeds complete lines from the file's position, the first of which must have seq `first`, to `keep` until it returns false; returns the event count and byte length read.
fn scan(file: &mut File, path: &Path, first: u64, mut keep: impl FnMut(Event) -> bool) -> anyhow::Result<(u64, u64)> {
    let mut reader = BufReader::new(file);
    let (mut count, mut len, mut line) = (0u64, 0u64, Vec::new());
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).with_context(|| format!("read {}", path.display()))?;
        if n == 0 || line.last() != Some(&b'\n') {
            return Ok((count, len));
        }
        let seq = first + count;
        let event: Event = serde_json::from_slice(&line).with_context(|| format!("{}:{seq}: bad event", path.display()))?;
        ensure!(event.seq == seq, "{}:{seq}: seq {} breaks the sequence", path.display(), event.seq);
        count += 1;
        len += n as u64;
        if !keep(event) {
            return Ok((count, len));
        }
    }
}

mod fit;
mod turns;
pub use turns::{Asked, Turns, turns};
pub use fit::EVENT_BYTES;
pub(crate) use fit::{fit, fit_read};

#[cfg(test)]
pub(crate) mod props;

#[cfg(test)]
impl Thread {
    /// Fails the next append after running `run`.
    pub(crate) fn refuse_next(&mut self, run: impl FnOnce() + Send + 'static) {
        self.refuse = Some(Box::new(run));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{ToolCallStatus, ToolKind};
    use serde_json::json;

    fn all_kinds() -> Vec<Kind> {
        let tool = Tool {
            id: "t1".into(),
            title: Some("Read a.txt".into()),
            kind: Some(ToolKind::Read),
            status: Some(ToolCallStatus::Completed),
            input: Some(json!({"path": "a.txt"})),
            output: Some(json!("hi")),
            content: None,
            terminal: None,
            exit: None,
            parent: None,
        };
        vec![
            Kind::User { text: "go".into(), files: Vec::new(), turn: None, joined: false, item: None },
            Kind::Text { text: "**ok**".into() },
            Kind::Tool(tool),
            Kind::Consult { role: "reviewer".into(), ms: 1500 },
            Kind::Status { status: Status::Waiting, turn: None },
            Kind::Error { message: "boom".into(), kind: Some(ErrorKind::NeedsLogin) },
        ]
    }

    #[test]
    fn six_kinds_round_trip_and_seq_continues_after_reopen() {
        let dir = crate::repo_tmp("store-reopen");
        let path = dir.join("s/main.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        for kind in all_kinds() {
            thread.append(kind).unwrap();
        }
        drop(thread);
        let mut thread = Thread::open(&path).unwrap();
        let more = thread.append_all(vec![Kind::Status { status: Status::Done, turn: None }, Kind::Status { status: Status::Waiting, turn: None }]).unwrap();
        let events = read(&path, 0, 200).unwrap();
        let body = fs::read_to_string(&path).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(more.iter().map(|e| e.seq).collect::<Vec<_>>(), [7, 8]);
        assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), (1..=8).collect::<Vec<_>>());
        assert_eq!(events[..6].iter().map(|e| e.kind.clone()).collect::<Vec<_>>(), all_kinds());
        assert!(body.lines().next().unwrap().starts_with(r#"{"seq":1,"at":"#), "{body}");
        assert!(body.contains(r#""type":"tool","id":"t1""#), "{body}");
    }

    #[test]
    fn read_pages_by_seq() {
        let dir = crate::repo_tmp("store-page");
        let path = dir.join("t.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        for i in 0..5 {
            thread.append(Kind::Text { text: i.to_string() }).unwrap();
        }
        let page = read(&path, 2, 2).unwrap();
        let none = read(&path, 0, 0).unwrap();
        let rest = read(&path, 4, 200).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(page.iter().map(|e| e.seq).collect::<Vec<_>>(), [3, 4]);
        assert!(none.is_empty());
        assert_eq!(rest.iter().map(|e| e.seq).collect::<Vec<_>>(), [5]);
    }

    #[test]
    fn read_before_pages_back_across_chunks_and_skips_a_cut_line() {
        let dir = crate::repo_tmp("store-before");
        let path = dir.join("t.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        let long = "x".repeat(3 * CHUNK as usize);
        for i in 1..=5 {
            thread.append(Kind::Text { text: if i == 2 { long.clone() } else { i.to_string() } }).unwrap();
        }
        drop(thread);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(br#"{"seq":6,"at":1,"type":"te"#).unwrap();
        drop(file);
        let seqs = |before, limit| read_before(&path, before, limit).unwrap().iter().map(|e| e.seq).collect::<Vec<_>>();
        let (newest, page, older, none) = (seqs(None, 2), seqs(Some(4), 2), seqs(Some(3), 200), seqs(Some(1), 200));
        let all = read_before(&path, None, 200).unwrap();
        let forward = read(&path, 0, 200).unwrap();
        let (old_line, new_line) = (r#"{"seq":1,"at":1,"type":"user","text":"a"}"#, r#"{"seq":3,"at":1,"type":"user","text":"b"}"#);
        let gap = dir.join("gap.jsonl");
        fs::write(&gap, format!("{old_line}\n{new_line}\n")).unwrap();
        let broken = read_before(&gap, None, 200).err().map(|e| format!("{e:#}"));
        let headless = dir.join("headless.jsonl");
        fs::write(&headless, format!("{new_line}\n")).unwrap();
        let forward_headless = read(&headless, 2, 200).is_err();
        let headless = (read_before(&headless, None, 200).err().map(|e| format!("{e:#}")), read_before(&headless, Some(3), 200).is_err());
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((newest, page, older, none), (vec![4, 5], vec![2, 3], vec![1, 2], vec![]));
        assert_eq!(all, forward);
        assert_eq!(all[1].kind, Kind::Text { text: long });
        assert!(broken.as_ref().is_some_and(|e| e.contains(":2: seq 3 breaks the sequence")), "{broken:?}");
        assert!(headless.0.as_ref().is_some_and(|e| e.contains(":1: seq 3 breaks the sequence")), "{headless:?}");
        assert!(headless.1 && forward_headless, "a page that starts at byte 0 checks the start too");
    }

    #[test]
    fn a_page_anywhere_reads_only_its_own_events() {
        let dir = crate::repo_tmp("store-find");
        let path = dir.join("t.jsonl");
        let line = |seq: u64, good: bool| format!("{{\"seq\":{seq},\"at\":{},\"type\":\"text\",\"text\":\"{}\"}}\n", if good { "1" } else { "bad" }, "a".repeat(seq as usize * 37 % 900));
        let n = 300;
        for first in [1, 2, 7, 150, 296, 300] {
            let page = first..(first + 5).min(n + 1);
            fs::write(&path, (1..=n).map(|seq| line(seq, page.contains(&seq))).collect::<String>()).unwrap();
            let seqs = |events: anyhow::Result<Vec<Event>>| events.unwrap().iter().map(|e| e.seq).collect::<Vec<_>>();
            let want: Vec<u64> = page.clone().collect();
            assert_eq!(seqs(read(&path, first - 1, want.len())), want, "read after {}", first - 1);
            assert_eq!(seqs(read_before(&path, Some(page.end), want.len())), want, "read before {}", page.end);
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn text_under_the_names_of_encoded_bytes_is_kept() {
        let text = "这是普通文本。".repeat(5);
        let words = "plain words, not bytes ".repeat(9);
        let output = json!([{"uri": "notes:1", "mimeType": "text/plain", "blob": text}, {"type": "image", "mimeType": "image/png", "data": words}, {"uri": "notes:2", "mimeType": "text/plain", "blob": "key=value\n".repeat(7)}, {"uri": "notes:3", "mimeType": "text/plain", "blob": "identifier".repeat(8)}, {"type": "image", "mimeType": "image/png", "data": "a".repeat(65)}]);
        let tool: Tool = serde_json::from_value(json!({"id": "t1", "output": output})).unwrap();
        let event = fit(Event { seq: 1, at: 1, kind: Kind::Tool(tool.clone()) }).unwrap();
        assert_eq!(event.kind, Kind::Tool(tool));
    }

    #[test]
    fn image_bytes_in_a_tool_call_are_neither_stored_nor_sent() {
        let dir = crate::repo_tmp("store-image");
        let (path, old) = (dir.join("t.jsonl"), dir.join("old.jsonl"));
        let bytes = "iVBORw0KGgoA".repeat(20_000);
        let tool: Tool = serde_json::from_value(json!({
            "id": "t1",
            "input": {"type": "image", "data": bytes},
            "output": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": bytes}}, {"type": "text", "text": bytes}],
            "content": [
                {"type": "content", "content": {"type": "image", "mimeType": "image/png", "data": bytes}},
                {"type": "content", "content": {"type": "resource", "resource": {"uri": "file:///a.bin", "blob": bytes}}},
                {"type": "content", "content": {"type": "text", "text": bytes}},
            ],
        }))
        .unwrap();
        let kinds = [Kind::Tool(tool.clone()), Kind::Permission { id: "p".into(), tool: Some(Box::new(tool)), options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None }];
        let appended = Thread::open(&path).unwrap().append_all(kinds.to_vec()).unwrap();
        let stored = read(&path, 0, 200).unwrap();
        let raw: String = kinds.into_iter().zip(1..).map(|(kind, seq)| serde_json::to_string(&Event { seq, at: appended[0].at, kind }).unwrap() + "\n").collect();
        fs::write(&old, raw).unwrap();
        let sent = crate::protocol::fit_page(read(&old, 0, 200).unwrap(), true, crate::server::PAGE_BYTES, 64).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((&stored, &sent), (&appended, &appended), "written, read back and read from a thread of an older Core are the same");
        let note = json!("[cut 240000 bytes]");
        for (event, at) in appended.iter().zip(["", "/tool"]) {
            let v = serde_json::to_value(event).unwrap();
            for cut in ["/output/0/source/data", "/content/0/content/data", "/content/1/content/resource/blob"] {
                assert_eq!(v.pointer(&format!("{at}{cut}")), Some(&note), "{cut}");
            }
            for kept in ["/input/data", "/output/1/text", "/content/2/content/text"] {
                assert_eq!(v.pointer(&format!("{at}{kept}")), Some(&json!(bytes)), "{kept}");
            }
        }
    }

    #[test]
    fn cut_last_line_is_dropped_and_overwritten() {
        let dir = crate::repo_tmp("store-cut");
        let path = dir.join("t.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        thread.append(Kind::User { text: "a".into(), files: Vec::new(), turn: None, joined: false, item: None }).unwrap();
        drop(thread);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(format!(r#"{{"seq":2,"at":1,"type":"text","text":"{}"#, "x".repeat(200)).as_bytes()).unwrap();
        drop(file);
        let unseen = read(&path, 0, 200).unwrap();
        let mut thread = Thread::open(&path).unwrap();
        thread.drop_cut().unwrap();
        let second = thread.append(Kind::Text { text: "b".into() }).unwrap();
        let events = read(&path, 0, 200).unwrap();
        let body = fs::read_to_string(&path).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(body.lines().count(), 2, "{body}");
        assert!(body.ends_with("\"b\"}\n"), "{body}");
        assert_eq!(unseen.len(), 1);
        assert_eq!(second.seq, 2);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].kind, Kind::Text { text: "b".into() });
    }

    #[test]
    fn bad_lines_and_seq_gaps_are_errors() {
        let dir = crate::repo_tmp("store-bad");
        let (bad, gap) = (dir.join("bad.jsonl"), dir.join("gap.jsonl"));
        fs::write(&bad, "{\"seq\":1,\"at\":1,\"type\":\"user\",\"text\":\"a\"}\nnot json\n").unwrap();
        fs::write(&gap, "{\"seq\":1,\"at\":1,\"type\":\"user\",\"text\":\"a\"}\n{\"seq\":3,\"at\":1,\"type\":\"user\",\"text\":\"b\"}\n").unwrap();
        let errors = [Thread::open(&bad).err(), read(&bad, 0, 200).err(), Thread::open(&gap).err(), read(&gap, 0, 200).err()];
        fs::remove_dir_all(&dir).unwrap();
        let errors: Vec<String> = errors.into_iter().map(|e| format!("{:#}", e.unwrap())).collect();
        assert!(errors[0].contains("bad.jsonl: bad event at byte 42") && errors[1].contains("bad.jsonl:2: bad event"), "{errors:?}");
        assert!(errors[2].contains("gap.jsonl: seq 3 of the last line breaks the sequence after 1") && errors[3].contains("gap.jsonl:2: seq 3"), "{errors:?}");
    }

    /// T214: a thread is opened for writing only when its last complete line is an event whose seq follows the line before it, or is 1 as the only line; opening changes nothing, and a cut line is refused by an append until `drop_cut` took it, and nothing else, away.
    #[test]
    fn opening_checks_the_last_event_and_changes_nothing() {
        let dir = crate::repo_tmp("store-last");
        let path = dir.join("t.jsonl");
        let line = |seq: u64, body: &str| format!("{{\"seq\":{seq},\"at\":1,{body}}}\n");
        let text = r#""type":"text","text":"a""#;
        let mut wrong = Vec::new();
        for n in 0..4u64 {
            let head: String = (1..=n).map(|seq| line(seq, text)).collect();
            for last in 0..6u64 {
                for (body, sound) in [(text, true), (r#""type":"text""#, false), (r#""type":"from_a_later_core""#, false)] {
                    for cut in ["", "{\"seq\":9,\"cu"] {
                        let whole = format!("{head}{}", line(last, body));
                        let file = format!("{whole}{cut}");
                        fs::write(&path, &file).unwrap();
                        let thread = Thread::open(&path);
                        let good = sound && last == n + 1;
                        if thread.is_ok() != good || fs::read_to_string(&path).unwrap() != file {
                            wrong.push(format!("{n} lines, then {last} {body} {cut}: {:?}", thread.as_ref().err()));
                        }
                        if let (true, Ok(mut thread)) = (good, thread) {
                            let early = thread.append(Kind::Text { text: "b".into() });
                            if early.is_ok() != cut.is_empty() || !cut.is_empty() && fs::read_to_string(&path).unwrap() != file {
                                wrong.push(format!("{n} lines and {cut:?}: an append before the cut line is dropped gave {early:?}"));
                            }
                            thread.drop_cut().unwrap();
                            if !cut.is_empty() {
                                if fs::read_to_string(&path).unwrap() != whole {
                                    wrong.push(format!("{n} lines and {cut:?}: dropping it left {:?}", fs::read_to_string(&path).unwrap()));
                                }
                                thread.append(Kind::Text { text: "b".into() }).unwrap();
                            }
                            let now = fs::read_to_string(&path).unwrap();
                            if !now.starts_with(&whole) || now.lines().count() as u64 != n + 2 || read(&path, 0, 99).unwrap().len() as u64 != n + 2 {
                                wrong.push(format!("{n} lines and {cut:?}, appended: {now}"));
                            }
                        }
                    }
                }
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// T214, exhaustive over lengths around the last seq: a thread opens and goes on when its last seq is at most its length in bytes, and is refused, by a read from the end too, when it is more, its file as it was; the largest seqs are among those; a page after the largest cursor and one of no events are empty.
    #[test]
    fn a_seq_above_the_length_of_the_file_is_refused() {
        let dir = crate::repo_tmp("store-far");
        let path = dir.join("t.jsonl");
        let text = |seq: u64, n: usize| format!("{{\"seq\":{seq},\"at\":1,\"type\":\"text\",\"text\":\"{}\"}}\n", "a".repeat(n));
        let of = |last: u64, bytes: usize| {
            let end = text(last - 1, 0) + &text(last, 0);
            text(1, bytes - text(1, 0).len() - end.len()) + &end
        };
        for (last, bytes) in [(999, 1000), (1000, 1000), (1001, 1000), (1002, 1000), (u64::MAX - 1, 1000), (u64::MAX, 1000)] {
            let body = of(last, bytes);
            assert_eq!(body.len(), bytes);
            fs::write(&path, &body).unwrap();
            let (thread, tail) = (Thread::open(&path), read_before(&path, None, 2));
            assert_eq!(fs::read_to_string(&path).unwrap(), body, "{last}");
            if last > bytes as u64 {
                for e in [thread.err(), tail.err()] {
                    assert!(e.as_ref().is_some_and(|e| e.to_string().contains("can hold")), "{last}: {e:?}");
                }
            } else {
                assert_eq!(thread.unwrap().append(Kind::Text { text: "b".into() }).unwrap().seq, last + 1);
                assert_eq!(read(&path, last - 1, 9).unwrap().iter().map(|e| e.seq).collect::<Vec<_>>(), [last, last + 1]);
                assert_eq!(Thread::open(&path).unwrap().next_seq(), last + 2);
            }
        }
        fs::write(&path, of(1000, 1000)).unwrap();
        assert_eq!((read(&path, u64::MAX, 9).unwrap(), read_before(&path, None, 0).unwrap()), (Vec::new(), Vec::new()));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn one_writer_per_thread() {
        let dir = crate::repo_tmp("store-writer");
        let path = dir.join("t.jsonl");
        let first = Thread::open(&path).unwrap();
        fs::hard_link(&path, dir.join("hard.jsonl")).unwrap();
        let dotted = Thread::open(&dir.join(".").join("t.jsonl")).err();
        let linked = Thread::open(&dir.join("hard.jsonl")).err();
        drop(first);
        let again = Thread::open(&path).map(drop);
        fs::remove_dir_all(&dir).unwrap();
        for e in [dotted, linked] {
            assert!(e.as_ref().is_some_and(|e| e.to_string().contains("already open")), "{e:?}");
        }
        again.unwrap();
    }

    #[test]
    fn replaced_file_gets_no_second_writer() {
        let dir = crate::repo_tmp("store-replace");
        let path = dir.join("t.jsonl");
        let first = Thread::open(&path).unwrap();
        fs::rename(&path, dir.join("moved.jsonl")).unwrap();
        let second = Thread::open(&path).err();
        let created = path.exists();
        drop(first);
        fs::remove_dir_all(&dir).unwrap();
        assert!(second.is_some_and(|e| e.to_string().contains("already open")));
        assert!(!created, "a refused open created the thread file");
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn case_variant_of_a_replaced_file_gets_no_second_writer() {
        let dir = crate::repo_tmp("store-case");
        let path = dir.join("t.jsonl");
        let first = Thread::open(&path).unwrap();
        fs::rename(&path, dir.join("moved.jsonl")).unwrap();
        let second = Thread::open(&dir.join("T.jsonl")).err();
        drop(first);
        fs::remove_dir_all(&dir).unwrap();
        assert!(second.is_some_and(|e| e.to_string().contains("already open")));
    }

    #[test]
    fn links_and_directories_are_not_opened() {
        let dir = crate::repo_tmp("store-link");
        let (target, link, sub) = (dir.join("other.jsonl"), dir.join("t.jsonl"), dir.join("d.jsonl"));
        fs::write(&target, "{\"seq\":1,\"at\":1,\"type\":\"user\",\"text\":\"keep\"}\n").unwrap();
        fs::create_dir(&sub).unwrap();
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&target, &link);
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(&target, &link);
        made.expect("symlink needs Developer Mode on Windows");
        let errors = [Thread::open(&link).err(), read(&link, 0, 200).err(), Thread::open(&sub).err(), read(&sub, 0, 200).err()];
        let kept = fs::read_to_string(&target).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(errors.iter().all(Option::is_some), "{errors:?}");
        assert!(kept.contains("keep"));
    }

    #[cfg(unix)]
    #[test]
    fn fifo_read_fails_without_blocking() {
        let dir = crate::repo_tmp("store-fifo");
        let fifo = dir.join("t.jsonl");
        let name = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0, "{}", std::io::Error::last_os_error());
        let (tx, rx) = std::sync::mpsc::channel();
        let path = fifo.clone();
        std::thread::spawn(move || tx.send(read(&path, 0, 200).is_err()).unwrap());
        let failed = rx.recv_timeout(std::time::Duration::from_secs(5));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(failed, Ok(true));
    }

    #[cfg(unix)]
    #[test]
    fn thread_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::repo_tmp("store-mode");
        let (fresh, old) = (dir.join("t.jsonl"), dir.join("old.jsonl"));
        fs::write(&old, "").unwrap();
        fs::set_permissions(&old, fs::Permissions::from_mode(0o644)).unwrap();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        Thread::open(&fresh).unwrap();
        let mut thread = Thread::open(&old).unwrap();
        let opened = [mode(&fresh), mode(&old)];
        thread.drop_cut().unwrap();
        let taken = mode(&old);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((opened, taken), ([0o600, 0o644], 0o600), "a thread that was there keeps its access until it is taken over");
    }
}

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, anyhow, ensure};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use tracing::{debug, info, warn};

use crate::acp::{Media, Permit, Step, Tool};
use crate::protocol::ErrorKind;

/// Bytes read per step when paging from the end of a thread.
const CHUNK: u64 = 64 * 1024;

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

/// The 11 thread event types of the PRD.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Kind {
    User {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<Attached>,
        /// The number of the turn it started; absent in threads written before checkpoints.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        turn: Option<u64>,
    },
    Text { text: String },
    Thought { text: String },
    Media(Media),
    Tool(Tool),
    /// The agent's whole plan as of this event; each event replaces the last.
    Plan { steps: Vec<Step> },
    /// Tokens the agent reported for the turn that just ended.
    Usage { tokens: u64 },
    Consult { role: String, ms: u64 },
    /// A permission request forwarded to the user (no `outcome`), then its end under the same id.
    Permission {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        tool: Option<Box<Tool>>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        options: Vec<Permit>,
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
    next: u64,
    broken: bool,
    _claim: Claim,
    #[cfg(test)]
    refuse: Option<Box<dyn FnOnce() + Send>>,
}

impl Thread {
    /// Opens or creates a thread; a last line without a newline is a write cut by a crash and is dropped.
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        }
        let mut claim = Claim::path(path)?;
        let mut file = open_regular(path, true)?;
        claim.add(identity(&file, path)?, path)?;
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))
            .with_context(|| format!("chmod 600 {}", path.display()))?;
        let (count, len) = scan(&file, path, |_| true)?;
        let total = file.metadata().with_context(|| format!("stat {}", path.display()))?.len();
        if total > len {
            warn!(path = %path.display(), kept = len, dropped = total - len, "dropping incomplete last line");
            file.set_len(len).with_context(|| format!("truncate {}", path.display()))?;
        }
        file.seek(SeekFrom::Start(len)).with_context(|| format!("seek {}", path.display()))?;
        info!(path = %path.display(), events = count, "thread opened");
        Ok(Self {
            path: path.to_owned(),
            file,
            len,
            next: count + 1,
            broken: false,
            _claim: claim,
            #[cfg(test)]
            refuse: None,
        })
    }

    pub fn next_seq(&self) -> u64 {
        self.next
    }

    pub fn append(&mut self, kind: Kind) -> anyhow::Result<Event> {
        let mut events = self.append_all(vec![kind])?;
        events.pop().context("no event appended")
    }

    /// Appends all events in one write; on failure none of them stays in the file.
    pub fn append_all(&mut self, kinds: Vec<Kind>) -> anyhow::Result<Vec<Event>> {
        ensure!(!self.broken, "thread {} must be reopened after a failed rollback", self.path.display());
        #[cfg(test)]
        if let Some(run) = self.refuse.take() {
            run();
            anyhow::bail!("append to {} refused by the test", self.path.display());
        }
        let at = SystemTime::now().duration_since(UNIX_EPOCH).context("system clock before 1970")?.as_millis();
        let at = u64::try_from(at).context("timestamp overflow")?;
        let events = kinds.into_iter().zip(self.next..).map(|(kind, seq)| fit(Event { seq, at, kind })).collect::<anyhow::Result<Vec<_>>>()?;
        let mut lines = Vec::new();
        for event in &events {
            serde_json::to_writer(&mut lines, event).context("encode event")?;
            lines.push(b'\n');
        }
        if let Err(e) = self.file.write_all(&lines) {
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

/// Up to `limit` events with `seq > after`; a line still being written is not returned.
pub fn read(path: &Path, after: u64, limit: usize) -> anyhow::Result<Vec<Event>> {
    let file = open_regular(path, false)?;
    let mut events = Vec::new();
    scan(&file, path, |e| {
        if events.len() == limit {
            return false;
        }
        if e.seq > after {
            events.push(e);
        }
        true
    })?;
    Ok(events)
}

/// Up to `limit` events with `seq < before`, or the newest without `before`, oldest first; it reads back from the end, so only the lines it passes are checked for a continuous sequence.
pub fn read_before(path: &Path, before: Option<u64>, limit: usize) -> anyhow::Result<Vec<Event>> {
    let mut file = open_regular(path, false)?;
    let mut pos = file.metadata().with_context(|| format!("stat {}", path.display()))?.len();
    let mut buf = Vec::new();
    loop {
        if let Some(i) = buf.iter().rposition(|&b| b == b'\n') {
            buf.truncate(i + 1);
            break;
        }
        if pos == 0 {
            return Ok(Vec::new());
        }
        prepend(&mut file, path, &mut pos, &mut buf)?;
    }
    let (mut events, mut newer) = (Vec::new(), None::<u64>);
    while events.len() < limit && !buf.is_empty() {
        let start = match buf[..buf.len() - 1].iter().rposition(|&b| b == b'\n') {
            Some(i) => i + 1,
            None if pos == 0 => 0,
            None => {
                prepend(&mut file, path, &mut pos, &mut buf)?;
                continue;
            }
        };
        let at = pos + start as u64;
        let event: Event = serde_json::from_slice(&buf[start..]).with_context(|| format!("{}: bad event at byte {at}", path.display()))?;
        if let Some(newer) = newer {
            ensure!(newer.checked_sub(1) == Some(event.seq), "{}: seq {} at byte {at} breaks the sequence", path.display(), event.seq);
        }
        newer = Some(event.seq);
        buf.truncate(start);
        if before.is_none_or(|b| event.seq < b) {
            events.push(event);
        }
    }
    ensure!(!buf.is_empty() || newer == Some(1), "{}: the first event has seq {newer:?}, not 1", path.display());
    events.reverse();
    Ok(events)
}

/// Reads the chunk before `pos` in front of `buf`.
fn prepend(file: &mut File, path: &Path, pos: &mut u64, buf: &mut Vec<u8>) -> anyhow::Result<()> {
    let start = pos.saturating_sub(CHUNK);
    let mut chunk = vec![0; usize::try_from(*pos - start).context("chunk size")?];
    file.seek(SeekFrom::Start(start)).and_then(|_| file.read_exact(&mut chunk)).with_context(|| format!("read {}", path.display()))?;
    chunk.append(buf);
    *buf = chunk;
    *pos = start;
    Ok(())
}

/// Feeds complete lines to `keep` until it returns false; returns the event count and byte length read.
fn scan(file: &File, path: &Path, mut keep: impl FnMut(Event) -> bool) -> anyhow::Result<(u64, u64)> {
    let mut reader = BufReader::new(file);
    let (mut count, mut len, mut line) = (0u64, 0u64, Vec::new());
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).with_context(|| format!("read {}", path.display()))?;
        if n == 0 || line.last() != Some(&b'\n') {
            return Ok((count, len));
        }
        let event: Event = serde_json::from_slice(&line).with_context(|| format!("{}:{}: bad event", path.display(), count + 1))?;
        ensure!(event.seq == count + 1, "{}:{}: seq {} breaks the sequence", path.display(), count + 1, event.seq);
        count += 1;
        len += n as u64;
        if !keep(event) {
            return Ok((count, len));
        }
    }
}

mod fit;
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
        };
        vec![
            Kind::User { text: "go".into(), files: Vec::new(), turn: None },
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
        let headless = (read_before(&headless, None, 200).err().map(|e| format!("{e:#}")), read_before(&headless, Some(3), 200).is_err());
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((newest, page, older, none), (vec![4, 5], vec![2, 3], vec![1, 2], vec![]));
        assert_eq!(all, forward);
        assert_eq!(all[1].kind, Kind::Text { text: long });
        assert!(broken.as_ref().is_some_and(|e| e.contains("seq 1 at byte 0 breaks the sequence")), "{broken:?}");
        assert!(headless.0.as_ref().is_some_and(|e| e.contains("the first event has seq Some(3), not 1")), "{headless:?}");
        assert!(headless.1, "a page that reads down to byte 0 checks the start too");
    }

    #[test]
    fn cut_last_line_is_dropped_and_overwritten() {
        let dir = crate::repo_tmp("store-cut");
        let path = dir.join("t.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        thread.append(Kind::User { text: "a".into(), files: Vec::new(), turn: None }).unwrap();
        drop(thread);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(format!(r#"{{"seq":2,"at":1,"type":"text","text":"{}"#, "x".repeat(200)).as_bytes()).unwrap();
        drop(file);
        let unseen = read(&path, 0, 200).unwrap();
        let mut thread = Thread::open(&path).unwrap();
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
        assert!(errors[0].contains("bad.jsonl:2: bad event") && errors[1].contains("bad.jsonl:2: bad event"), "{errors:?}");
        assert!(errors[2].contains("gap.jsonl:2: seq 3") && errors[3].contains("gap.jsonl:2: seq 3"), "{errors:?}");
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
        Thread::open(&fresh).unwrap();
        Thread::open(&old).unwrap();
        let modes = [&fresh, &old].map(|p| fs::metadata(p).unwrap().permissions().mode() & 0o777);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(modes, [0o600, 0o600]);
    }
}

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use agent_client_protocol::v1::schema::{PermissionOptionKind, PlanEntryPriority, PlanEntryStatus, PromptResponse, ToolCallStatus, ToolKind};
use proptest::prelude::*;
use proptest::sample::{Index, select};
use serde_json::{Value, json};

use super::*;
use crate::acp::{Media, Permit, Step, Tool};
use crate::protocol::{Frame, Reply, encode_frame, fit_page};

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

/// A fresh directory per generated case under the repo's `.tmp`.
pub(super) fn case_dir(name: &str) -> PathBuf {
    static CASE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = CASE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    crate::repo_tmp(&format!("{name}-{n}"))
}

fn text() -> impl Strategy<Value = String> {
    prop_oneof![4 => "\\PC{0,8}", 1 => "[\n\r\t\"\\\\{} ]{0,4}", 1 => Just(String::new())]
}

fn value() -> impl Strategy<Value = Value> {
    prop_oneof![text().prop_map(Value::from), any::<i64>().prop_map(Value::from), Just(json!({"a": [1, "b", null, true]}))]
}

fn tool() -> impl Strategy<Value = Tool> {
    let kinds = [ToolKind::Read, ToolKind::Edit, ToolKind::Delete, ToolKind::Move, ToolKind::Search, ToolKind::Execute, ToolKind::Think, ToolKind::Fetch, ToolKind::SwitchMode, ToolKind::Other];
    let statuses = [ToolCallStatus::Pending, ToolCallStatus::InProgress, ToolCallStatus::Completed, ToolCallStatus::Failed];
    (text(), proptest::option::of(text()), proptest::option::of(select(kinds.to_vec())), proptest::option::of(select(statuses.to_vec())), proptest::option::of(value()), proptest::option::of(value()), any::<bool>())
        .prop_map(|(id, title, kind, status, input, output, content)| Tool { id, title, kind, status, input, output, content: content.then(Vec::new), terminal: None, exit: None, parent: None })
}

fn attached() -> impl Strategy<Value = Attached> {
    (any::<bool>(), text(), proptest::option::of(text()), text(), any::<u64>())
        .prop_map(|(image, name, mime, path, size)| Attached { kind: if image { AttachedKind::Image } else { AttachedKind::File }, name, mime, path, size })
}

pub(crate) fn kind() -> impl Strategy<Value = Kind> {
    let media = (select(vec!["image", "audio", "resource", "resource_link"]), proptest::option::of(text()), proptest::option::of(text()), proptest::option::of(text()))
        .prop_map(|(kind, mime, uri, name)| Media { kind: kind.to_owned(), mime, uri, name });
    let step = (text(), select(vec![PlanEntryPriority::High, PlanEntryPriority::Medium, PlanEntryPriority::Low]), select(vec![PlanEntryStatus::Pending, PlanEntryStatus::InProgress, PlanEntryStatus::Completed]))
        .prop_map(|(content, priority, status)| Step { content, priority, status });
    let permit = (text(), text(), select(vec![PermissionOptionKind::AllowOnce, PermissionOptionKind::AllowAlways, PermissionOptionKind::RejectOnce, PermissionOptionKind::RejectAlways]))
        .prop_map(|(id, name, kind)| Permit { id, name, kind, scope: None, covers: Vec::new() });
    let outcome = prop_oneof![text().prop_map(Resolution::Chosen), Just(Resolution::Cancelled), Just(Resolution::Rejected)];
    let status = select(vec![Status::Running, Status::Waiting, Status::Stuck, Status::Done]);
    let error = select(vec![ErrorKind::BadRequest, ErrorKind::DirBusy, ErrorKind::Running, ErrorKind::GoalLimit, ErrorKind::NeedsLogin, ErrorKind::TooLarge]);
    prop_oneof![
        (text(), prop::collection::vec(attached(), 0..3), proptest::option::of(any::<u64>())).prop_map(|(text, files, turn)| Kind::User { text, files, turn, joined: turn.is_some_and(|t| t % 2 == 0), item: turn.filter(|t| t % 2 == 0).map(|t| format!("i{t}")) }),
        text().prop_map(|text| Kind::Text { text }),
        text().prop_map(|text| Kind::Thought { text }),
        media.prop_map(Kind::Media),
        tool().prop_map(Kind::Tool),
        prop::collection::vec(step, 0..3).prop_map(|steps| Kind::Plan { steps }),
        (any::<u64>(), prop::array::uniform5(proptest::option::of(any::<u64>()))).prop_map(|(tokens, [input, output, thought, cached_read, cached_write])| Kind::Usage(Usage { tokens, input, output, thought, cached_read, cached_write })),
        (text(), any::<u64>()).prop_map(|(role, ms)| Kind::Consult { role, ms }),
        (text(), proptest::option::of(tool().prop_map(Box::new)), prop::collection::vec(permit, 0..3), proptest::option::of(outcome))
            .prop_map(|(id, tool, options, outcome)| Kind::Permission { id, tool, options, questions: Vec::new(), answers: Vec::new(), outcome }),
        (status, proptest::option::of(any::<u64>())).prop_map(|(status, turn)| Kind::Status { status, turn }),
        (text(), proptest::option::of(error)).prop_map(|(message, kind)| Kind::Error { message, kind }),
    ]
}

/// The JSONL lines a writer would append for `kinds` starting at `seq`.
fn lines(seq: u64, kinds: &[Kind]) -> Vec<u8> {
    let mut out = Vec::new();
    for (kind, seq) in kinds.iter().zip(seq..) {
        serde_json::to_writer(&mut out, &Event { seq, at: 1, kind: kind.clone() }).unwrap();
        out.push(b'\n');
    }
    out
}

/// Both read directions return exactly `model`, numbered from 1.
fn reads_match(path: &Path, model: &[Kind]) -> Result<(), TestCaseError> {
    for events in [read(path, 0, usize::MAX).unwrap(), read_before(path, None, usize::MAX).unwrap()] {
        prop_assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), (1..=model.len() as u64).collect::<Vec<_>>());
        prop_assert_eq!(events.into_iter().map(|e| e.kind).collect::<Vec<_>>(), model.to_vec());
    }
    Ok(())
}

#[derive(Debug, Clone)]
enum Op {
    Append(Box<Kind>),
    All(Vec<Kind>),
    Reopen,
    /// A crash while appending these events: the file keeps a strict prefix of their lines.
    Crash(Vec<Kind>, Index),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => kind().prop_map(|k| Op::Append(Box::new(k))),
        2 => prop::collection::vec(kind(), 0..4).prop_map(Op::All),
        1 => Just(Op::Reopen),
        1 => (prop::collection::vec(kind(), 1..4), any::<Index>()).prop_map(|(kinds, cut)| Op::Crash(kinds, cut)),
    ]
}

proptest! {
    #![proptest_config(config(48))]

    /// I01: appends, batches, reopens and crash cuts keep the thread a numbered run of complete lines that reads return unchanged.
    #[test]
    fn i01_ops_and_crash_cuts_keep_complete_lines_numbered_from_one(ops in prop::collection::vec(op(), 1..20)) {
        let dir = case_dir("prop-store-ops");
        let path = dir.join("t.jsonl");
        let mut model: Vec<Kind> = Vec::new();
        let mut thread = Some(Thread::open(&path).unwrap());
        for op in ops {
            match op {
                Op::Append(kind) => {
                    let event = thread.as_mut().unwrap().append((*kind).clone()).unwrap();
                    prop_assert_eq!(event.seq, model.len() as u64 + 1);
                    model.push(*kind);
                }
                Op::All(kinds) => {
                    let events = thread.as_mut().unwrap().append_all(kinds.clone()).unwrap();
                    prop_assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), (model.len() as u64 + 1..).take(kinds.len()).collect::<Vec<_>>());
                    model.extend(kinds);
                }
                Op::Reopen => {
                    drop(thread.take());
                    thread = Some(Thread::open(&path).unwrap());
                    thread.as_mut().unwrap().drop_cut().unwrap();
                }
                Op::Crash(kinds, cut) => {
                    drop(thread.take());
                    let bytes = lines(model.len() as u64 + 1, &kinds);
                    let cut = cut.index(bytes.len());
                    fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(&bytes[..cut]).unwrap();
                    let complete = bytes[..cut].iter().filter(|&&b| b == b'\n').count();
                    model.extend(kinds.into_iter().take(complete));
                    reads_match(&path, &model)?;
                    thread = Some(Thread::open(&path).unwrap());
                    thread.as_mut().unwrap().drop_cut().unwrap();
                }
            }
            reads_match(&path, &model)?;
            prop_assert_eq!(thread.as_ref().unwrap().next_seq(), model.len() as u64 + 1);
            let body = fs::read(&path).unwrap();
            prop_assert!(body.is_empty() || body.ends_with(b"\n"), "a live thread ends with a complete line");
        }
        drop(thread);
        fs::remove_dir_all(&dir).unwrap();
    }
}

proptest! {
    #![proptest_config(config(12))]

    /// I01, exhaustive over every byte offset of one small thread: a cut drops only the incomplete tail, reopen numbers on from it.
    #[test]
    fn i01_every_cut_offset_drops_only_the_incomplete_tail(kinds in prop::collection::vec(kind(), 1..3)) {
        let dir = case_dir("prop-store-cut");
        let path = dir.join("t.jsonl");
        Thread::open(&path).unwrap().append_all(kinds).unwrap();
        let full = fs::read(&path).unwrap();
        let ends: Vec<usize> = full.iter().enumerate().filter(|&(_, &b)| b == b'\n').map(|(i, _)| i + 1).collect();
        for cut in 0..=full.len() {
            let copy = dir.join("cut.jsonl");
            fs::write(&copy, &full[..cut]).unwrap();
            let complete = ends.iter().filter(|&&end| end <= cut).count();
            let forward = read(&copy, 0, usize::MAX).unwrap();
            prop_assert_eq!(forward.len(), complete);
            prop_assert_eq!(read_before(&copy, None, usize::MAX).unwrap(), forward);
            let mut thread = Thread::open(&copy).unwrap();
            prop_assert_eq!(thread.next_seq(), complete as u64 + 1);
            prop_assert_eq!(fs::metadata(&copy).unwrap().len(), cut as u64, "opening leaves the cut line");
            thread.drop_cut().unwrap();
            prop_assert_eq!(fs::metadata(&copy).unwrap().len(), complete.checked_sub(1).map_or(0, |i| ends[i]) as u64);
            thread.append(Kind::Text { text: "after".into() }).unwrap();
            drop(thread);
            prop_assert_eq!(read(&copy, 0, usize::MAX).unwrap().len(), complete + 1);
            fs::remove_file(&copy).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}

fn size() -> impl Strategy<Value = usize> {
    prop_oneof![24 => 0usize..160, 1 => CHUNK as usize..CHUNK as usize + 2048]
}

proptest! {
    #![proptest_config(config(64))]

    /// I03: for every cursor 0..=n+1, read(after) holds after+1.. and read_before(before) the newest events below before, up to the limit; pages chained forward and backward through fit_page cover 1..n once each and never split an event; an oversize reply becomes too_large.
    #[test]
    fn i03_pages_chain_without_gap_or_duplicate(sizes in prop::collection::vec(size(), 0..30), limit in 1usize..8, page_bytes in 64usize..4096, envelope in 0usize..64) {
        let dir = case_dir("prop-store-pages");
        let path = dir.join("t.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        for size in &sizes {
            thread.append(Kind::Text { text: "x".repeat(*size) }).unwrap();
        }
        drop(thread);
        let n = sizes.len() as u64;
        let seqs = |events: Vec<Event>| events.into_iter().map(|e| e.seq).collect::<Vec<_>>();
        for c in 0..=n + 1 {
            prop_assert_eq!(seqs(read(&path, c, limit).unwrap()), (c + 1..=n.min(c + limit as u64)).collect::<Vec<_>>(), "read after {}", c);
            let b = c.min(n + 1);
            prop_assert_eq!(seqs(read_before(&path, Some(c), limit).unwrap()), (b.saturating_sub(limit as u64).max(1)..b).collect::<Vec<_>>(), "read before {}", c);
        }
        let mut pages = Vec::new();
        let mut after = 0;
        loop {
            let page = fit_page(read(&path, after, limit).unwrap(), true, page_bytes, envelope).unwrap();
            let Some(last) = page.last() else { break };
            after = last.seq;
            pages.push(page);
        }
        let mut before = None;
        let mut back = Vec::new();
        loop {
            let page = fit_page(read_before(&path, before, limit).unwrap(), false, page_bytes, envelope).unwrap();
            let Some(first) = page.first() else { break };
            before = Some(first.seq);
            back.push(page);
        }
        back.reverse();
        fs::remove_dir_all(&dir).unwrap();
        for chain in [&pages, &back] {
            prop_assert_eq!(chain.iter().flatten().map(|e| e.seq).collect::<Vec<_>>(), (1..=n).collect::<Vec<_>>());
            for page in chain.iter() {
                prop_assert!(page.len() <= limit);
                let bytes: usize = envelope + page.iter().map(|e| serde_json::to_vec(e).unwrap().len() + 1).sum::<usize>();
                prop_assert!(page.len() == 1 || bytes <= page_bytes, "a page of {} events holds {bytes} bytes over {page_bytes}", page.len());
                let frame = Frame::Reply { id: 7, reply: Reply::ThreadRead(page.clone()) };
                let whole = serde_json::to_string(&frame).unwrap();
                let sent = encode_frame(&frame, page_bytes).unwrap();
                if whole.len() > page_bytes {
                    prop_assert!(sent.contains("\"too_large\""), "{sent}");
                } else {
                    prop_assert_eq!(sent, whole);
                }
            }
        }
    }
}

/// Paths that name `dir/a/t.jsonl` through `.`, `x/..`, a parent link and, where names ignore case, a case variant.
fn aliases(dir: &Path, link: Option<&Path>) -> Vec<PathBuf> {
    let steps: [&[&str]; 3] = [&[], &["."], &["x", ".."]];
    let mut out = Vec::new();
    for outer in steps {
        for inner in steps {
            let mut p = dir.to_path_buf();
            p.extend(outer);
            p.push("a");
            p.extend(inner);
            out.push(p.join("t.jsonl"));
        }
    }
    if let Some(link) = link {
        out.push(link.join("t.jsonl"));
        out.push(link.join(".").join("t.jsonl"));
    }
    if cfg!(any(windows, target_os = "macos")) {
        out.push(dir.join("A").join("T.JSONL"));
        out.push(dir.join("a").join("t.JSONL"));
    }
    out
}

/// I02, exhaustive over the alias forms above: while a writer holds the thread every alias, the hard link and the renamed file are refused and nothing is created; once it closes each alias opens.
#[test]
fn i02_aliases_hard_links_and_renamed_files_get_no_second_writer() {
    let dir = crate::repo_tmp("prop-store-alias");
    fs::create_dir_all(dir.join("a")).unwrap();
    fs::create_dir_all(dir.join("x")).unwrap();
    fs::create_dir_all(dir.join("a").join("x")).unwrap();
    let link = dir.join("la");
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(dir.join("a"), &link);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_dir(dir.join("a"), &link);
    made.expect("directory symlink needs Developer Mode on Windows");
    let path = dir.join("a").join("t.jsonl");
    let names = |d: &Path| -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    };
    let first = Thread::open(&path).unwrap();
    fs::hard_link(&path, dir.join("a").join("h.jsonl")).unwrap();
    let mut refused = Vec::new();
    let held = aliases(&dir, Some(&link)).into_iter().chain([dir.join("a").join("h.jsonl")]);
    for alias in held {
        refused.push((alias.clone(), Thread::open(&alias).err().map(|e| e.to_string())));
    }
    fs::rename(&path, dir.join("a").join("moved.jsonl")).unwrap();
    for alias in aliases(&dir, Some(&link)).into_iter().chain([dir.join("a").join("moved.jsonl")]) {
        refused.push((alias.clone(), Thread::open(&alias).err().map(|e| e.to_string())));
    }
    let left = names(&dir.join("a"));
    drop(first);
    fs::rename(dir.join("a").join("moved.jsonl"), &path).unwrap();
    let mut reopened = Vec::new();
    for alias in aliases(&dir, Some(&link)) {
        reopened.push((alias.clone(), Thread::open(&alias).map(drop).err().map(|e| e.to_string())));
    }
    fs::remove_dir_all(&dir).unwrap();
    for (alias, error) in refused {
        assert!(error.as_ref().is_some_and(|e| e.contains("already open")), "{} was not refused: {error:?}", alias.display());
    }
    assert_eq!(left, ["h.jsonl", "moved.jsonl", "x"], "a refused open created a file");
    for (alias, error) in reopened {
        assert!(error.is_none(), "{} did not open after the writer closed: {error:?}", alias.display());
    }
}

fn huge() -> impl Strategy<Value = Kind> {
    let unit = select(vec!["a", "\u{1}", "\"", "é", "😀", "\n"]);
    let long = (unit, 1_100_000usize..1_300_000).prop_map(|(u, n)| u.repeat(n));
    let many = 120_000usize..150_000;
    prop_oneof![
        long.clone().prop_map(|text| Kind::Text { text }),
        long.clone().prop_map(|text| Kind::Thought { text }),
        long.clone().prop_map(|uri| Kind::Media(Media { kind: "image".into(), mime: Some("image/png".into()), uri: Some(uri), name: None })),
        (long.clone(), long.clone()).prop_map(|(a, b)| Kind::Tool(Tool { id: "t".into(), title: Some(a), kind: None, status: None, input: Some(json!({"cmd": b})), output: None, content: None, terminal: None, exit: None, parent: None })),
        many.clone().prop_map(|n| Kind::Tool(Tool { id: "t".into(), title: None, kind: None, status: None, input: None, output: Some(json!(vec!["\u{1}x"; n])), content: None, terminal: None, exit: None, parent: None })),
        many.clone().prop_map(|n| {
            let block: agent_client_protocol::v1::schema::ToolCallContent = serde_json::from_value(json!({"type": "content", "content": {"type": "text", "text": "\u{1}\u{1}line"}})).unwrap();
            Kind::Tool(Tool { id: "t".into(), title: None, kind: None, status: None, input: None, output: None, content: Some(vec![block; n]), terminal: None, exit: None, parent: None })
        }),
        many.clone().prop_map(|n| Kind::Tool(Tool { id: "t".into(), title: None, kind: None, status: None, input: None, output: Some(Value::Object((0..n).map(|i| (format!("key{i:06}"), json!(1))).collect())), content: None, terminal: None, exit: None, parent: None })),
        many.clone().prop_map(|n| Kind::Tool(Tool { id: "t".into(), title: None, kind: Some(ToolKind::Read), status: Some(ToolCallStatus::Completed), input: None, output: Some(Value::Object((0..n).map(|i| (format!("key{i:06}"), json!([0]))).collect())), content: None, terminal: None, exit: None, parent: None })),
        many.clone().prop_map(|n| {
            let options = vec![Permit { id: "allow".into(), name: "Allow".into(), kind: PermissionOptionKind::AllowOnce, scope: None, covers: Vec::new() }, Permit { id: "reject".into(), name: "Reject".into(), kind: PermissionOptionKind::RejectOnce, scope: None, covers: Vec::new() }];
            Kind::Permission { id: "p".into(), tool: Some(Box::new(Tool { id: "t".into(), title: Some("run".into()), kind: Some(ToolKind::Execute), status: Some(ToolCallStatus::Pending), input: Some(Value::Object((0..n).map(|i| (format!("key{i:06}"), json!(1))).collect())), output: None, content: None, terminal: None, exit: None, parent: None })), options, questions: Vec::new(), answers: Vec::new(), outcome: None }
        }),
        long.clone().prop_map(|text| {
            let diff: agent_client_protocol::v1::schema::ToolCallContent = serde_json::from_value(json!({"type": "diff", "path": "/a.txt", "oldText": "a", "newText": text})).unwrap();
            Kind::Tool(Tool { id: "t".into(), title: Some("edit".into()), kind: Some(ToolKind::Edit), status: None, input: None, output: None, content: Some(vec![diff]), terminal: None, exit: None, parent: None })
        }),
        long.clone().prop_map(|message| Kind::Error { message, kind: None }),
        many.prop_map(|n| Kind::Plan { steps: vec![Step { content: "\u{1}step".into(), priority: PlanEntryPriority::High, status: PlanEntryStatus::Pending }; n] }),
    ]
}

/// The event without its display fields: what a cut must leave as it was.
fn bones(kind: &Kind) -> Value {
    let mut value = serde_json::to_value(kind).unwrap();
    for at in ["/text", "/files", "/uri", "/name", "/title", "/input", "/output", "/content", "/steps", "/role", "/message", "/tool/title", "/tool/input", "/tool/output", "/tool/content", "/tool/terminal"] {
        if let Some(field) = value.pointer_mut(at) {
            *field = Value::Null;
        }
    }
    value
}

proptest! {
    #![proptest_config(config(24))]

    /// I87 (T133 T23④/T32①): every appended event's line fits EVENT_BYTES, so a one-event page is never too_large; events that fit stay as they are.
    #[test]
    fn i87_an_appended_event_always_fits_a_page(big in huge(), small in kind()) {
        let dir = case_dir("i87");
        let path = dir.join("t.jsonl");
        let mut thread = Thread::open(&path).unwrap();
        let started = std::time::Instant::now();
        let written = thread.append_all(vec![big.clone(), small.clone()]).unwrap();
        prop_assert!(started.elapsed() < std::time::Duration::from_secs(20), "append took {:?}", started.elapsed());
        prop_assert_eq!(&written[1].kind, &small);
        prop_assert!(written[0].kind != big);
        prop_assert_eq!(bones(&written[0].kind), bones(&big));
        let text = fs::read_to_string(&path).unwrap();
        for line in text.lines() {
            prop_assert!(line.len() < EVENT_BYTES, "line of {} bytes", line.len());
        }
        let back = read(&path, 0, 200).unwrap();
        prop_assert_eq!(&back, &written);
        drop(thread);
        // A line written before the limit existed is cut as it is read for a page.
        let old = dir.join("old.jsonl");
        fs::write(&old, lines(1, &[big, small])).unwrap();
        for page in [fit_page(read(&old, 0, 200).unwrap(), true, crate::server::PAGE_BYTES, 64).unwrap(), fit_page(read_before(&old, None, 200).unwrap(), false, crate::server::PAGE_BYTES, 64).unwrap()] {
            prop_assert_eq!(page.len(), 2);
            let sent = encode_frame(&Frame::Reply { id: 1, reply: Reply::ThreadRead(page) }, crate::server::PAGE_BYTES).unwrap();
            prop_assert_eq!(&serde_json::from_str::<Value>(&sent).unwrap()["type"], &json!("reply"));
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}

/// I87: a line of exactly EVENT_BYTES, newline included, is kept as it is; one byte more is cut to fit.
#[test]
fn i87_a_line_at_the_limit_stays_and_one_byte_over_is_cut() {
    let event = |n: usize| Event { seq: 1, at: 1_797_635_467_185, kind: Kind::Text { text: "a".repeat(n) } };
    let empty = serde_json::to_vec(&event(0)).unwrap().len() + 1;
    let at = event(EVENT_BYTES - empty);
    assert_eq!(fit(at.clone()).unwrap(), at);
    let over = fit(event(EVENT_BYTES - empty + 1)).unwrap();
    assert!(serde_json::to_vec(&over).unwrap().len() < EVENT_BYTES);
    let Kind::Text { text } = over.kind else { panic!("{over:?}") };
    assert!(text.ends_with(" bytes]"), "{}", &text[text.len() - 40..]);
}

/// A tool call whose id takes `id` bytes and whose input is over a line.
fn heavy_id(id: usize) -> Event {
    let tool = Tool { id: "i".repeat(id), title: None, kind: None, status: None, input: Some(json!("x".repeat(2_000_000))), output: None, content: None, terminal: None, exit: None, parent: None };
    Event { seq: 1, at: 1, kind: Kind::Tool(tool) }
}

/// I87 (T139a T133 ③): an event is refused only when its ids and options with every display field at its shortest cut exceed a line; at exactly a line it is cut to exactly a line.
#[test]
fn i87_only_the_shortest_cut_bounds_what_fits() {
    let note = serde_json::to_vec(&json!("[cut 2000002 bytes]")).unwrap().len();
    let bare = serde_json::to_vec(&heavy_id(0)).unwrap().len() + 1 - serde_json::to_vec(&json!("x".repeat(2_000_000))).unwrap().len();
    let id = EVENT_BYTES - bare - note;
    let cut = fit(heavy_id(id)).unwrap();
    assert_eq!(serde_json::to_vec(&cut).unwrap().len() + 1, EVENT_BYTES);
    let Kind::Tool(tool) = &cut.kind else { panic!("{cut:?}") };
    assert_eq!((tool.id.len(), tool.input.as_ref()), (id, Some(&json!("[cut 2000002 bytes]"))));
    let over = fit(heavy_id(id + 1)).unwrap_err();
    assert!(format!("{over:#}").contains("ids and options"), "{over:#}");
}

/// I87 (T139a T133 ②): a row written before the limit whose ids alone exceed a line is read whole while it fits the page; one over the page ends the page before it, and alone it fails.
#[test]
fn i87_an_old_row_with_long_ids_is_read_whole_and_an_unsendable_one_ends_the_page() {
    let room = crate::server::PAGE_BYTES - 64;
    let long = Event { seq: 2, ..heavy_id(2 * EVENT_BYTES) };
    let input = serde_json::to_vec(&json!("x".repeat(2_000_000))).unwrap().len();
    assert!(serde_json::to_vec(&long).unwrap().len() < room && fit(long.clone()).is_err());
    let small = Event { seq: 1, at: 1, kind: Kind::Text { text: "a".into() } };
    let page = fit_page(vec![small.clone(), long.clone()], true, crate::server::PAGE_BYTES, 64).unwrap();
    assert_eq!(page, [small.clone(), long.clone()]);
    let huge = Event { seq: 2, ..heavy_id(room - input + 1) };
    assert!(fit_read(huge.clone(), room).is_err());
    assert_eq!(fit_page(vec![small.clone(), huge.clone()], true, crate::server::PAGE_BYTES, 64).unwrap(), std::slice::from_ref(&small));
    assert_eq!(fit_page(vec![huge.clone(), Event { seq: 3, ..small.clone() }], false, crate::server::PAGE_BYTES, 64).unwrap(), [Event { seq: 3, ..small }]);
    assert!(fit_page(vec![huge], true, crate::server::PAGE_BYTES, 64).is_err());
}

proptest! {
    #![proptest_config(config(256))]

    /// B662: a tool result's image data goes when it is base64, however its lines break, and stays when one character makes it something else.
    #[test]
    fn b662_only_base64_is_left_out(bytes in prop::collection::vec(any::<u8>(), 60..200), width in 1usize..90, ending in select(vec!["\n", "\r\n"]), last in any::<bool>(), extra in select(vec!["a", "=", " ", "é", "-"]), at in any::<Index>()) {
        use base64::Engine;
        let plain = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let mut wrapped = plain.as_bytes().chunks(width).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>().join(ending);
        if last {
            wrapped.push_str(ending);
        }
        let mut other = plain.clone();
        other.insert_str(at.index(plain.len() + 1), extra);
        let through = |data: &str| {
            let output = json!([{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": data}}]);
            let tool = Tool { id: "t".into(), title: None, kind: None, status: None, input: None, output: Some(output), content: None, terminal: None, exit: None, parent: None };
            let Kind::Tool(tool) = fit(Event { seq: 1, at: 1, kind: Kind::Tool(tool) }).unwrap().kind else { panic!("not a tool") };
            tool.output.unwrap()[0]["source"]["data"].as_str().unwrap().to_owned()
        };
        prop_assert_eq!(through(&plain), format!("[cut {} bytes]", plain.len()));
        prop_assert_eq!(through(&wrapped), format!("[cut {} bytes]", wrapped.len()));
        prop_assert_eq!(through(&other), other);
    }
}

proptest! {
    #![proptest_config(config(48))]

    /// T206: a batch is synced to disk once when it holds a user message or a turn's end, and not at all otherwise.
    #[test]
    fn a_batch_is_synced_once_when_it_holds_a_user_message_or_a_turn_end(batches in prop::collection::vec(prop::collection::vec(kind(), 0..5), 1..12)) {
        let dir = case_dir("prop-store-sync");
        let mut thread = Thread::open(&dir.join("t.jsonl")).unwrap();
        for batch in batches {
            let due = batch.iter().any(|k| match k {
                Kind::User { .. } => true,
                Kind::Status { status, .. } => *status != Status::Running,
                _ => false,
            });
            let before = thread.syncs;
            thread.append_all(batch).unwrap();
            prop_assert_eq!(thread.syncs - before, usize::from(due));
        }
        drop(thread);
        fs::remove_dir_all(&dir).unwrap();
    }
}

/// T206, exhaustive over the display fields of a tool call: one of them over a line is cut to fit, in a tool event and in a permission request alike.
#[test]
fn every_display_field_of_a_tool_is_cut_wherever_the_tool_is() {
    let long = "x".repeat(2 * EVENT_BYTES);
    let blocks = json!([{"type": "content", "content": {"type": "text", "text": long}}]);
    for (field, value) in [("title", json!(long)), ("input", json!(long)), ("output", json!(long)), ("terminal", json!(long)), ("content", blocks)] {
        let mut tool = json!({"id": "t"});
        tool[field] = value;
        let tool: Tool = serde_json::from_value(tool).unwrap();
        for kind in [Kind::Tool(tool.clone()), Kind::Permission { id: "p".into(), tool: Some(Box::new(tool.clone())), options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None }] {
            let cut = fit(Event { seq: 1, at: 1, kind: kind.clone() });
            let cut = cut.unwrap_or_else(|e| panic!("{field} of {}: {e:#}", if matches!(kind, Kind::Tool(_)) { "a tool" } else { "a permission request" }));
            assert!(serde_json::to_vec(&cut).unwrap().len() < EVENT_BYTES, "{field}");
        }
    }
}

proptest! {
    #![proptest_config(config(256))]

    /// I01, I03 (B398, B662): a page either way holds exactly its seqs; it fails when one of its own lines is damaged, or when it reaches the start of a file that does not start at seq 1, and never for damage in a line outside it.
    #[test]
    fn i01_a_page_checks_its_own_lines_and_where_the_file_starts(
        first in prop_oneof![3 => Just(1u64), 1 => 2u64..6],
        sizes in prop::collection::vec(prop_oneof![12 => 0usize..300, 1 => Just(CHUNK as usize)], 1..40),
        damaged in prop::collection::vec(any::<Index>(), 0..4),
        (cursor, limit, back) in (prop::option::weighted(0.8, prop_oneof![0u64..8, 0u64..48]), 0usize..12, any::<bool>()),
    ) {
        let last = first + sizes.len() as u64 - 1;
        let bad: Vec<u64> = damaged.iter().map(|i| first + i.index(sizes.len()) as u64).collect();
        let body: String = (first..).zip(&sizes).map(|(seq, n)| match bad.contains(&seq) {
            true => format!("{{\"seq\":{seq},{}\n", "#".repeat(*n)),
            false => format!("{}\n", serde_json::to_string(&Event { seq, at: 1, kind: Kind::Text { text: "a".repeat(*n) } }).unwrap()),
        }).collect();
        let dir = case_dir("prop-store-page");
        let path = dir.join("t.jsonl");
        fs::write(&path, body).unwrap();
        let after = cursor.unwrap_or(0);
        let got = if back { read_before(&path, cursor, limit) } else { read(&path, after, limit) };
        fs::remove_dir_all(&dir).unwrap();
        let (from, to) = if back {
            let to = cursor.map_or(last, |c| last.min(c.saturating_sub(1)));
            ((to + 1).saturating_sub(limit as u64).max(1), to)
        } else {
            (after + 1, last.min(after + limit as u64))
        };
        let wrong = from <= to && (first > 1 && from <= first || (from..=to).any(|s| bad.contains(&s)));
        match got {
            Ok(events) => {
                prop_assert!(!wrong, "{}..={} of {}..={} with {:?} damaged was read", from, to, first, last, bad);
                prop_assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), (from..=to).collect::<Vec<_>>());
            }
            Err(e) => prop_assert!(wrong, "{}..={} of {}..={} with {:?} damaged: {:#}", from, to, first, last, bad, e),
        }
    }
}

/// The value of display field `field` at its shortest cut, spelled out from the rule: a marker, a note, or one note item.
fn shortest(field: &str, value: &Value) -> Value {
    let bytes = |v: &Value| serde_json::to_vec(v).unwrap().len();
    let cut = match field {
        "title" | "terminal" => json!(format!("…[cut {} bytes]", value.as_str().unwrap().len())),
        "content" => {
            let items = value.as_array().unwrap();
            let gone: usize = items.iter().map(|i| bytes(i) + 1).sum();
            json!([{"type": "content", "content": {"type": "text", "text": format!("[cut {} items, {gone} bytes]", items.len())}}])
        }
        _ => json!(format!("[cut {} bytes]", bytes(value))),
    };
    if bytes(&cut) < bytes(value) { cut } else { value.clone() }
}

proptest! {
    #![proptest_config(config(16))]

    /// I87 (B644, B645): whatever display fields a tool call or permission request has, it is written when its ids and options with each field at its shortest cut take at most a line, and refused one byte over; a refused row is still read whole on a page it fits.
    #[test]
    fn i87_an_event_is_refused_exactly_when_its_shortest_cut_passes_a_line(
        fields in prop::collection::vec(prop::option::of(prop_oneof![1 => 0usize..12, 2 => 100_000usize..300_000]), 5),
        permission in any::<bool>(),
        over in -40i64..40,
    ) {
        let mut tool = json!({"id": "t"});
        for (name, n) in ["title", "input", "output", "content", "terminal"].iter().zip(&fields) {
            let Some(n) = n else { continue };
            tool[*name] = match *name {
                "content" => Value::Array((0..n % 4).map(|_| json!({"type": "content", "content": {"type": "text", "text": "é\"".repeat(n / 3)}})).collect()),
                _ => json!("é\"".repeat(n / 3)),
            };
        }
        let event = |tool: &Value, pad: usize| {
            let tool = |id: String| serde_json::from_value::<Tool>(tool.clone()).map(|t| Tool { id, ..t }).unwrap();
            let kind = match permission {
                true => Kind::Permission { id: "p".into(), tool: Some(Box::new(tool("t".into()))), options: vec![Permit { id: "o".into(), name: "n".repeat(pad), kind: PermissionOptionKind::AllowOnce, scope: None, covers: Vec::new() }], questions: Vec::new(), answers: Vec::new(), outcome: None },
                false => Kind::Tool(tool("i".repeat(pad))),
            };
            Event { seq: 1, at: 1, kind }
        };
        let line = |e: &Event| serde_json::to_vec(e).unwrap().len() + 1;
        let mut least = tool.clone();
        for (name, value) in tool.as_object().unwrap().iter().filter(|(k, _)| *k != "id") {
            least[name] = shortest(name, value);
        }
        let pad = (EVENT_BYTES as i64 + over) as usize - line(&event(&least, 0));
        let whole = event(&tool, pad);
        let before = line(&whole);
        match fit(whole.clone()) {
            Ok(cut) => {
                prop_assert!(over <= 0, "written {} bytes over", over);
                prop_assert!(line(&cut) <= EVENT_BYTES);
                prop_assert!(before > EVENT_BYTES || cut == whole);
                prop_assert_eq!(fit_read(whole, before).unwrap(), cut);
            }
            Err(e) => {
                prop_assert!(over > 0, "refused {} bytes under: {:#}", -over, e);
                prop_assert!(fit_read(whole.clone(), before - 1).is_err());
                prop_assert_eq!(fit_read(whole.clone(), before).unwrap(), whole);
            }
        }
    }
}

proptest! {
    #![proptest_config(config(64))]

    /// T229: a turn's usage as the agent sends it, each of its six counts of any size or missing, is written with exactly the counts sent and read back the same, its total the agent's; one without a total, input or output is none to ACP, and a line of a total alone still reads.
    #[test]
    fn t229_a_turns_usage_is_kept_as_reported(counts in prop::array::uniform6(prop::option::weighted(0.8, prop_oneof![Just(0), Just(u64::MAX), any::<u64>()]))) {
        const SENT: [&str; 6] = ["totalTokens", "inputTokens", "outputTokens", "thoughtTokens", "cachedReadTokens", "cachedWriteTokens"];
        const KEPT: [&str; 6] = ["tokens", "input", "output", "thought", "cached_read", "cached_write"];
        let named = |names: [&str; 6]| names.iter().zip(counts).filter_map(|(k, n)| Some(((*k).to_owned(), json!(n?)))).collect::<serde_json::Map<_, _>>();
        let reply: PromptResponse = serde_json::from_value(json!({"stopReason": "end_turn", "usage": named(SENT)})).unwrap();
        prop_assert_eq!(reply.usage.is_some(), counts[..3].iter().all(Option::is_some));
        let dir = case_dir("usage");
        let path = dir.join("main.jsonl");
        if let Some(usage) = &reply.usage {
            let written = Thread::open(&path).unwrap().append(Kind::Usage(usage.into())).unwrap();
            let line: serde_json::Value = serde_json::from_str(fs::read_to_string(&path).unwrap().trim_end()).unwrap();
            let mut want = named(KEPT);
            want.extend([("seq".to_owned(), json!(1)), ("at".to_owned(), json!(written.at)), ("type".to_owned(), json!("usage"))]);
            prop_assert_eq!(line, serde_json::Value::Object(want));
            prop_assert_eq!(read(&path, 0, 8).unwrap(), vec![written]);
        }
        if let Some(tokens) = counts[0] {
            let old: Event = serde_json::from_value(json!({"seq": 1, "at": 1, "type": "usage", "tokens": tokens})).unwrap();
            prop_assert_eq!(old.kind, Kind::Usage(Usage { tokens, ..Usage::default() }));
        }
        fs::remove_dir_all(dir).unwrap();
    }
}

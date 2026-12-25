use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use proptest::prelude::*;
use proptest::sample::{Index, select};
use serde_json::json;
use unicode_segmentation::UnicodeSegmentation;

use super::attach::{self, MAX_IMAGE, Message};
use crate::acp;
use super::disk::{MAIN, META, canonical};
use super::life::Attention;
use super::{SessionError, Sessions, title};
use crate::agents::Settings;
use crate::protocol::Attach;
use crate::store::{self, Kind, Status, Thread};

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

/// A fresh directory per generated case under the repo's `.tmp`.
fn case_dir(name: &str) -> PathBuf {
    static CASE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = CASE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    crate::repo_tmp(&format!("{name}-{n}"))
}

fn message() -> impl Strategy<Value = String> {
    let piece = prop_oneof![
        "[a-z]{1,6}",
        Just(" ".to_owned()),
        Just("\t\n ".to_owned()),
        Just("\u{3000}".to_owned()),
        Just("\u{a0}".to_owned()),
        Just("e\u{301}".to_owned()),
        Just("\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}".to_owned()),
        Just("\u{1f1e8}\u{1f1f3}".to_owned()),
        Just("中文".to_owned()),
        Just("\u{200b}".to_owned()),
        Just("\u{301}".repeat(120)),
        "\\PC{0,3}",
    ];
    prop::collection::vec(piece, 0..40).prop_map(|p| p.concat())
}

proptest! {
    #![proptest_config(config(512))]

    /// I10: a title is the collapsed message cut after its 30th grapheme, then after its 200th character, with the trailing space dropped; at most 30 graphemes and 200 characters, non-empty iff the message has a word, and title() is idempotent.
    #[test]
    fn i10_title_is_an_idempotent_grapheme_prefix(text in message()) {
        let t = title(&text);
        let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let cut = collapsed.grapheme_indices(true).nth(29).map_or(collapsed.len(), |(i, g)| i + g.len());
        let cut = collapsed[..cut].char_indices().nth(200).map_or(cut, |(i, _)| i);
        prop_assert_eq!(&t, collapsed[..cut].trim_end());
        prop_assert_eq!(title(&t), t.clone(), "title() changed its own output");
        prop_assert!(t.graphemes(true).count() <= 30 && t.chars().count() <= 200);
        prop_assert_eq!(t.trim(), t.as_str());
        prop_assert!(!t.contains("  ") && !t.chars().any(|c| c.is_whitespace() && c != ' '));
        prop_assert_eq!(t.is_empty(), text.split_whitespace().next().is_none());
    }
}

/// I10 (V03): the cut lands after a space, inside a grapheme, or inside one grapheme of 4 MiB; restart must not change the title.
#[test]
fn i10_title_examples_keep_whole_graphemes_and_no_trailing_space() {
    let spaced = format!("{} bc", "a".repeat(29));
    let accent = format!("{}e\u{301}x", "a".repeat(29));
    assert_eq!(title(&spaced), "a".repeat(29));
    assert_eq!(title(&accent), format!("{}e\u{301}", "a".repeat(29)));
    assert_eq!(title(&title(&spaced)), title(&spaced));
    let marks = format!("a{}", "\u{301}".repeat(2_097_152));
    assert_eq!(title(&marks), format!("a{}", "\u{301}".repeat(199)), "one grapheme of 4 MiB is cut to 200 characters");
}

/// A path and the path its URI must parse back to, or None when it has no URI: a `.` or `..` segment, which a URL parser folds.
#[cfg(unix)]
fn path() -> impl Strategy<Value = (PathBuf, Option<PathBuf>)> {
    use std::os::unix::ffi::OsStringExt;
    let name = prop::collection::vec(1u8..=255, 1..6).prop_filter("one name", |p| !p.contains(&b'/') && p != b"." && p != b"..");
    let part = prop_oneof![9 => name, 1 => select(vec![b".".to_vec(), b"..".to_vec()])];
    prop::collection::vec(part, 0..4).prop_map(|parts| {
        let dots = parts.iter().any(|p| p == b"." || p == b"..");
        let mut bytes = Vec::new();
        for p in parts {
            bytes.push(b'/');
            bytes.extend(p);
        }
        if bytes.is_empty() {
            bytes.push(b'/');
        }
        let path = PathBuf::from(std::ffi::OsString::from_vec(bytes));
        (path.clone(), (!dots).then_some(path))
    })
}

/// A path and the path its URI must parse back to, or None when it has no URI: a `.` or `..` segment, which a URL parser folds, or a share whose host a URL parser rewrites (localhost, numbers, hexadecimal, a numeric last label).
#[cfg(windows)]
fn path() -> impl Strategy<Value = (PathBuf, Option<PathBuf>)> {
    let name = "[a-zA-Z0-9 #%?&=+,;@!$'()~._é中😀-]{1,6}".prop_filter("one name", |p| p != "." && p != "..");
    let part = prop_oneof![9 => name.prop_map(String::from), 1 => select(vec![".".to_owned(), "..".to_owned()])];
    let dots = |parts: &[String]| parts.iter().any(|p| p == "." || p == "..");
    let drive = (select(('A'..='Z').collect::<Vec<_>>()), prop::collection::vec(part.clone(), 0..4)).prop_map(move |(d, parts)| {
        let path = PathBuf::from(format!("{d}:\\{}", parts.join("\\")));
        (path.clone(), (!dots(&parts)).then_some(path))
    });
    let kept = prop_oneof![
        "[a-z][a-z0-9-]{0,7}(\\.[a-z][a-z0-9-]{0,5})?".prop_filter("not an IDNA label", |h| !h.split('.').any(|l| l.starts_with("xn--"))),
        "[A-Z][A-Za-z0-9]{0,7}",
        "[a-z]{1,4}_[a-z]{1,4}",
        any::<[u8; 4]>().prop_map(|[a, b, c, d]| format!("{a}.{b}.{c}.{d}")),
        Just("localhost1".to_owned()),
    ];
    let rewritten = prop_oneof![
        "[1-9][0-9]{0,3}",
        "0x[0-9a-f]{1,6}",
        "[a-z]{1,5}\\.[0-9]{1,3}",
        select(vec!["localhost".to_owned(), "LocalHost".to_owned(), "01.2.3.4".to_owned()]),
    ];
    let host = prop_oneof![4 => kept.prop_map(|h| (h, true)), 1 => rewritten.prop_map(|h| (h, false))];
    let unc = (host, "[a-z0-9]{1,8}", prop::collection::vec(part, 0..3)).prop_map(move |((host, kept), share, parts)| {
        let rest = parts.iter().map(|p| format!("\\{p}")).collect::<String>();
        let named = (kept && !dots(&parts)).then(|| PathBuf::from(format!(r"\\{}\{share}{rest}", host.to_ascii_lowercase())));
        (PathBuf::from(format!(r"\\?\UNC\{host}\{share}{rest}")), named)
    });
    prop_oneof![drive, unc]
}

proptest! {
    #![proptest_config(config(512))]

    /// I19 (V30, V95): uri(p) is a file URI that a URL parser turns back into the same path, bytes included, or is refused when the parser would read another host or path from it.
    #[test]
    fn i19_uri_names_the_path((path, named) in path()) {
        match (attach::uri(&path), named) {
            (Ok(uri), Some(named)) => prop_assert_eq!(url::Url::parse(&uri).unwrap().to_file_path(), Ok(named), "{}", uri),
            (Err(_), None) => {}
            (got, named) => prop_assert!(false, "{:?} for {:?}, expected {:?}", got, path, named),
        }
    }
}

/// I19 (V30, V95): verbatim forms other than drives and UNC shares, shares whose host a URL parser rewrites or that have no host, dot segments, and paths that are not Unicode have no file URI.
#[cfg(windows)]
#[test]
fn i19_paths_without_a_file_uri_are_refused() {
    use std::os::windows::ffi::OsStringExt;
    for p in [r"\\?\Volume{1}\a", r"\\?\GLOBALROOT\Device\x", r"\\.\pipe\x", r"\\server\share\x", r"\\?\UNC\localhost\share\a", r"\\?\UNC\0x7f000001\share\a", r"\\?\UNC\server.123\share\a", r"\\?\UNC\\share\a", r"\\?\UNC\server\share\..\a", r"C:\a\.\b"] {
        assert!(attach::uri(Path::new(p)).is_err(), "{p} got a URI");
    }
    let lone = PathBuf::from(std::ffi::OsString::from_wide(&[u16::from(b'C'), u16::from(b':'), u16::from(b'\\'), 0xD800]));
    assert!(attach::uri(&lone).is_err(), "a lone surrogate got a URI");
}

/// I19 (V30): a link to a file whose name is not UTF-8 is linked by its real bytes.
#[cfg(target_os = "linux")]
#[test]
fn i19_link_to_a_non_utf8_name_names_the_real_file() {
    use std::os::unix::ffi::OsStrExt;
    let dir = crate::repo_tmp("prop-attach-bytes");
    let real = dir.join(std::ffi::OsStr::from_bytes(b"caf\xe9.txt"));
    fs::write(&real, "x").unwrap();
    std::os::unix::fs::symlink(&real, dir.join("l.txt")).unwrap();
    let ready = attach::check(&dir, vec![Attach::File { path: "l.txt".to_owned() }], no_skill).unwrap();
    let Some(attach::Ready::File(a)) = ready.into_iter().next() else { panic!("no file") };
    let parts = attach::parts(&dir, &dir, &[a], false, no_skill).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    let Some(crate::acp::Part::Link { uri, .. }) = parts.into_iter().next() else { panic!("no link") };
    assert_eq!(url::Url::parse(&uri).unwrap().to_file_path(), Ok(real), "{uri}");
}

/// The PRD's image rule, written apart from attach.rs: an allowed type, its signature, at most MAX_IMAGE bytes.
fn image_ok(mime: &str, bytes: &[u8]) -> bool {
    let signed = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        _ => false,
    };
    signed && bytes.len() as u64 <= MAX_IMAGE
}

proptest! {
    #![proptest_config(config(256))]

    /// I19: an image is accepted iff its type is allowed, its bytes carry that type's signature and it decodes from base64.
    #[test]
    fn i19_images_are_accepted_iff_allowed_and_signed(
        mime in select(vec!["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "text/plain"]),
        magic in select(vec![&b"\x89PNG\r\n\x1a\n"[..], &[0xFF, 0xD8, 0xFF][..], b"GIF89a", b"GIF87a", b"RIFF\0\0\0\0WEBP", b"BM", b""]),
        tail in prop::collection::vec(any::<u8>(), 0..48),
        base64 in prop::bool::weighted(0.9),
    ) {
        let bytes = [magic, &tail].concat();
        let data = if base64 { STANDARD.encode(&bytes) } else { "not base64!".to_owned() };
        let dir = Path::new(".");
        let accepted = attach::check(dir, vec![Attach::Image { mime: mime.to_owned(), data, name: None }], no_skill).is_ok();
        prop_assert_eq!(accepted, base64 && image_ok(mime, &bytes));
    }
}

/// I19: the size limit holds at its boundary.
#[test]
fn i19_images_stop_at_the_size_limit() {
    let png = |len: u64| [&b"\x89PNG\r\n\x1a\n"[..], &vec![0; len as usize - 8]].concat();
    let check = |len| attach::check(Path::new("."), vec![Attach::Image { mime: "image/png".to_owned(), data: STANDARD.encode(png(len)), name: None }], no_skill).is_ok();
    assert!(check(MAX_IMAGE));
    assert!(!check(MAX_IMAGE + 1));
}

/// I19, exhaustive over paths of up to three parts from a fixed set: a file reference is accepted only if it resolves to a regular file inside the folder.
#[test]
fn i19_file_references_resolve_inside_the_folder() {
    let root = crate::repo_tmp("prop-attach-files");
    fs::create_dir_all(root.join("s").join("sub").join("c")).unwrap();
    let dir = canonical(&root.join("s")).unwrap();
    fs::write(dir.join("a.txt"), "a").unwrap();
    fs::write(dir.join("sub").join("b.txt"), "b").unwrap();
    fs::write(root.join("secret.txt"), "s").unwrap();
    #[cfg(unix)]
    let links = [std::os::unix::fs::symlink(dir.join("a.txt"), dir.join("in")), std::os::unix::fs::symlink(root.join("secret.txt"), dir.join("out"))];
    #[cfg(windows)]
    let links = [std::os::windows::fs::symlink_file(dir.join("a.txt"), dir.join("in")), std::os::windows::fs::symlink_file(root.join("secret.txt"), dir.join("out"))];
    links.into_iter().for_each(|l| l.expect("file symlink needs Developer Mode on Windows"));
    let parts = ["a.txt", "sub", "b.txt", "c", "..", ".", "in", "out", "missing"];
    let mut paths: Vec<String> = Vec::new();
    for a in parts {
        paths.push(a.to_owned());
        for b in parts {
            paths.push(format!("{a}/{b}"));
            for c in parts {
                paths.push(format!("{a}/{b}/{c}"));
            }
        }
    }
    paths.push(root.join("secret.txt").to_string_lossy().into_owned());
    let mut wrong = Vec::new();
    for rel in &paths {
        let accepted = attach::check(&dir, vec![Attach::File { path: rel.clone() }], no_skill).is_ok();
        let target = canonical(&dir.join(rel)).ok().filter(|t| t.is_file() && t.starts_with(&dir));
        if accepted && target.is_none() {
            wrong.push(rel.clone());
        }
    }
    let simple = ["a.txt", "./a.txt", "sub/b.txt", "in"].map(|rel| attach::check(&dir, vec![Attach::File { path: rel.to_owned() }], no_skill).is_ok());
    fs::remove_dir_all(&root).unwrap();
    assert!(wrong.is_empty(), "accepted outside the folder or not a file: {wrong:?}");
    assert_eq!(simple, [true; 4]);
}

/// The retry moment a crashed session.json may hold.
const RETRY_AT: u64 = 5_000;

/// One session directory as a crash can leave it: session.json maybe written, the thread maybe holding the pending messages, a turn's start and end, and a cut line.
#[derive(Debug, Clone)]
struct Disk {
    meta: bool,
    status: Status,
    goal: bool,
    retry_at: bool,
    before: Vec<u8>,
    pending: usize,
    written: Index,
    with_seq: bool,
    started: bool,
    end: Option<Status>,
    cut: bool,
    orphans: usize,
    seen: Option<Index>,
    numbered: bool,
}

fn disk() -> impl Strategy<Value = Disk> {
    let statuses = vec![Status::Running, Status::Waiting, Status::Stuck, Status::Done];
    (
        (prop::bool::weighted(0.85), select(statuses.clone()), any::<bool>(), any::<bool>(), prop::collection::vec(0u8..4, 0..5)),
        (0usize..3, any::<Index>(), any::<bool>(), any::<bool>(), proptest::option::of(select(vec![Status::Waiting, Status::Stuck, Status::Done]))),
        (any::<bool>(), 0usize..3, proptest::option::of(any::<Index>()), any::<bool>()),
    )
        .prop_map(|((meta, status, goal, retry_at, before), (pending, written, with_seq, started, end), (cut, orphans, seen, numbered))| Disk {
            meta,
            status,
            goal,
            retry_at,
            before,
            pending,
            written,
            with_seq,
            started,
            end,
            cut,
            orphans,
            seen,
            numbered,
        })
}

fn before_kind(k: u8) -> Kind {
    match k {
        0 => Kind::User { text: "old".into(), files: Vec::new(), turn: None, joined: false, item: None },
        1 => Kind::Text { text: "reply".into() },
        2 => Kind::Status { status: Status::Running, turn: None },
        _ => Kind::Status { status: Status::Waiting, turn: None },
    }
}

/// Writes `disk` as session `id` under `root`; returns the thread length, where the pending messages start, and the seen written.
fn lay(root: &Path, id: &str, disk: &Disk) -> (u64, u64, Option<u64>) {
    let home = root.join(id);
    fs::create_dir(&home).unwrap();
    let mut thread = Thread::open(&home.join(MAIN)).unwrap();
    let mut kinds: Vec<Kind> = disk.before.iter().map(|&k| before_kind(k)).collect();
    let pending_seq = kinds.len() as u64 + 1;
    let written = disk.written.index(disk.pending + 1);
    kinds.extend((0..written).map(|i| Kind::User { text: format!("p{i}"), files: Vec::new(), turn: None, joined: false, item: None }));
    if written == disk.pending && disk.started {
        kinds.push(Kind::Status { status: Status::Running, turn: disk.numbered.then_some(1) });
        kinds.extend(disk.end.map(|status| Kind::Status { status, turn: None }));
    }
    thread.append_all(kinds.clone()).unwrap();
    drop(thread);
    if disk.cut {
        let mut file = fs::OpenOptions::new().append(true).open(home.join(MAIN)).unwrap();
        std::io::Write::write_all(&mut file, br#"{"seq":99,"at":1,"type":"te"#).unwrap();
    }
    for i in 0..disk.orphans {
        fs::write(home.join(format!("prompt.{:032x}.md", i + 1)), "orphan").unwrap();
    }
    let seen = disk.seen.map(|s| s.index(kinds.len() + 1) as u64);
    if disk.meta {
        let pending: Vec<Message> = (0..disk.pending).map(|i| Message::from(format!("p{i}"))).collect();
        let body = json!({
            "id": id, "dir": root, "agent": "stub", "title": "t", "status": disk.status, "created": 1, "active": 1,
            "goal": disk.goal, "retry_at": disk.retry_at.then_some(RETRY_AT), "pending": pending,
            "pending_seq": disk.with_seq.then_some(pending_seq), "turns": 1, "seen": seen,
        });
        fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
    }
    (kinds.len() as u64, pending_seq, seen)
}

/// Every file under `root` with its bytes, and each session as listed without its revision.
fn snapshot(root: &Path, sessions: &Sessions) -> (BTreeMap<PathBuf, Vec<u8>>, Vec<serde_json::Value>) {
    let mut files = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else {
                files.insert(p.strip_prefix(root).unwrap().to_path_buf(), fs::read(&p).unwrap());
            }
        }
    }
    let mut metas: Vec<serde_json::Value> = sessions.list().into_iter().map(|mut m| {
        m.rev = 0;
        serde_json::to_value(&m).unwrap()
    }).collect();
    metas.sort_by_key(|m| m["id"].as_str().map(str::to_owned));
    (files, metas)
}

proptest! {
    #![proptest_config(config(128))]

    /// I04: reopening keeps exactly the sessions with session.json and an event, holds each committed pending message once and in order, ends a running turn by its own end in the thread or as waiting (recording its numbered start once when the thread lacks it), takes ended from the first status after the last start, keeps seen (an old session without it opens read), removes orphan prompts, keeps a running Goal session's retry moment for its resume, and a second open changes nothing.
    #[test]
    fn i04_reopen_after_any_crash_state(disks in prop::collection::vec(disk(), 1..4)) {
        let root = case_dir("prop-disk");
        let mut expect = Vec::new();
        for (i, disk) in disks.iter().enumerate() {
            let id = format!("{:032x}", i + 1);
            let (len, pending_seq, seen) = lay(&root, &id, disk);
            let written = disk.written.index(disk.pending + 1);
            let reconciled = disk.status == Status::Running && disk.with_seq && disk.pending > 0;
            let added = if reconciled { disk.pending - written } else { 0 };
            let texts: Vec<String> = (0..if reconciled { disk.pending } else { written }).map(|i| format!("p{i}")).collect();
            let ends_here = (disk.with_seq || disk.numbered) && disk.written.index(disk.pending + 1) == disk.pending && disk.started;
            let after = match (disk.status, disk.end) {
                (Status::Running, Some(end)) if ends_here => (end, Some(if end == Status::Stuck { Attention::Failed } else { Attention::Done }), false),
                (Status::Running, _) => (Status::Waiting, (!disk.goal).then_some(Attention::Input), disk.goal),
                (status, _) => (status, None, false),
            };
            let waits = (disk.retry_at && disk.goal && disk.status == Status::Running && !(disk.end.is_some() && ends_here)).then_some(RETRY_AT);
            let marked = disk.status == Status::Running && !(disk.end.is_some() && ends_here);
            expect.push((id, disk.meta && len + added as u64 > 0, pending_seq, texts, seen, after, waits, marked));
        }
        let sessions = Sessions::open(&root, Settings::default()).unwrap();
        let first = snapshot(&root, &sessions);
        let listed: Vec<_> = sessions.list();
        for (id, kept, pending_seq, texts, seen, (status, attention, resume), waits, marked) in &expect {
            let home = root.join(id);
            prop_assert_eq!(home.exists(), *kept, "session {} kept", id);
            let Some(meta) = listed.iter().find(|m| &m.id == id) else {
                prop_assert!(!kept);
                continue;
            };
            let events = store::read(&home.join(MAIN), 0, usize::MAX).unwrap();
            let users: Vec<String> = events.iter().filter(|e| e.seq >= *pending_seq).filter_map(|e| match &e.kind { Kind::User { text, .. } => Some(text.clone()), _ => None }).collect();
            prop_assert_eq!(&users, texts, "pending messages in the thread of {}", id);
            prop_assert_eq!((meta.status, meta.attention, meta.run.resume), (*status, *attention, *resume), "session {} after the restart", id);
            prop_assert_eq!((meta.retry_at, meta.run.resume_at), (None, *waits), "a Goal retry wait moves to the resume of {}", id);
            let last_status = events.iter().rev().find_map(|e| match e.kind { Kind::Status { status, .. } => Some(status), _ => None });
            prop_assert!(last_status.is_none_or(|s| s == meta.status), "thread ends in {:?}, session.json holds {:?}", last_status, meta.status);
            let statuses: Vec<(u64, Status)> = events.iter().filter_map(|e| if let Kind::Status { status, .. } = e.kind { Some((e.seq, status)) } else { None }).collect();
            let last_end = match statuses.iter().rposition(|(_, s)| *s == Status::Running) {
                Some(start) => statuses.get(start + 1).map(|(seq, _)| *seq),
                None => statuses.last().map(|(seq, _)| *seq),
            };
            prop_assert_eq!(meta.ended, last_end);
            let numbered = events.iter().filter(|e| matches!(e.kind, Kind::Status { status: Status::Running, turn: Some(1) })).count();
            if *marked {
                prop_assert_eq!(numbered, 1, "the turn the last Core ran has one numbered start in {}", id);
            }
            prop_assert_eq!(meta.seen, seen.or(last_end).or(Some(0)), "seen of {}", id);
            prop_assert!(fs::read_dir(&home).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().starts_with("prompt.")));
        }
        drop(listed);
        drop(sessions);
        let again = Sessions::open(&root, Settings::default()).unwrap();
        let second = snapshot(&root, &again);
        drop(again);
        fs::remove_dir_all(&root).unwrap();
        prop_assert_eq!(first, second, "a second open changed the sessions");
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = crate::start::output(std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// I05 (V12), over whether the write-back works: while delete removes the refs no metadata save recreates session.json; a failed ref removal writes it back, and when that fails too the session leaves memory, its home stays, and a restart removes it.
#[tokio::test(flavor = "multi_thread")]
async fn i05_only_the_write_back_recreates_session_json_and_a_failed_one_ends_the_session() {
    for write_back in [true, false] {
        let root = case_dir("prop-erase");
        let project = root.join("repo");
        fs::create_dir_all(&project).unwrap();
        git(&project, &["init", "-q"]);
        fs::write(project.join("a.txt"), "a").unwrap();
        git(&project, &["add", "-A"]);
        git(&project, &["commit", "-q", "-m", "a"]);
        let head = git(&project, &["rev-parse", "HEAD"]);
        let git_dir = PathBuf::from(git(&project, &["rev-parse", "--path-format=absolute", "--git-common-dir"]));
        let data = root.join("data").join("sessions");
        let id = format!("{:032x}", 1);
        let home = data.join(&id);
        fs::create_dir_all(&home).unwrap();
        Thread::open(&home.join(MAIN)).unwrap().append(Kind::Status { status: Status::Waiting, turn: None }).unwrap();
        let body = json!({"id": id, "dir": canonical(&project).unwrap(), "agent": "stub", "title": "t", "status": Status::Waiting, "created": 1, "active": 1, "base": head, "git_dir": git_dir, "turns": 1});
        fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
        git(&project, &["update-ref", &format!("refs/ely/{id}/1"), &head]);
        let lock = git_dir.join("refs").join("ely").join(&id).join("1.lock");
        fs::write(&lock, "").unwrap();
        let sessions = Sessions::open(&data, Settings::default()).unwrap();
        let checkpoints = sessions.lock()[&id].checkpoints.clone();
        let held = checkpoints.lock_owned().await;
        let (s, owned) = (sessions.clone(), id.clone());
        let deleting = tokio::spawn(async move { s.delete(&owned).await });
        let start = std::time::Instant::now();
        while home.join(META).exists() {
            assert!(start.elapsed() < std::time::Duration::from_secs(30), "delete never removed session.json");
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let saved = {
            let live = sessions.lock();
            live[&id].save_meta(&sessions.root, &live[&id].meta, false)
        };
        assert!(saved.is_err() && !home.join(META).exists(), "a metadata save during the delete wrote session.json: {saved:?}");
        if !write_back {
            fs::create_dir(home.join(META)).unwrap();
        }
        drop(held);
        let failed = deleting.await.unwrap();
        fs::remove_file(&lock).unwrap();
        let listed = sessions.list().iter().any(|m| m.id == id);
        let refs = git(&project, &["for-each-ref", "--format=%(refname)", &format!("refs/ely/{id}/")]);
        assert!(failed.is_err() && !refs.is_empty(), "{failed:?} {refs}");
        if write_back {
            assert!(listed && home.join(META).is_file(), "the failed delete did not keep the session");
            let saved = {
                let live = sessions.lock();
                live[&id].save_meta(&sessions.root, &live[&id].meta, false)
            };
            assert!(saved.is_ok(), "{saved:?}");
            sessions.delete(&id).await.unwrap();
            assert!(!home.exists(), "home left after the delete");
        } else {
            assert!(!listed && home.join(MAIN).is_file(), "listed {listed}, or the home is gone");
            drop(sessions);
            fs::remove_dir(home.join(META)).unwrap();
            let again = Sessions::open(&data, Settings::default()).unwrap();
            assert!(again.list().is_empty() && !home.exists(), "a restart kept the session the delete ended");
        }
        fs::remove_dir_all(&root).unwrap();
    }
}

proptest! {
    /// I42: the kept slash commands are the longest leading run whose JSON fits COMMANDS_BYTES.
    #[test]
    fn i42_kept_commands_are_the_longest_fitting_prefix(sizes in prop::collection::vec(prop_oneof![0usize..40_000, (super::COMMANDS_BYTES - 40)..super::COMMANDS_BYTES], 0..40)) {
        let commands: Vec<acp::Command> = sizes.iter().enumerate().map(|(i, n)| acp::Command { name: format!("c{i}"), description: "d".repeat(*n), hint: None }).collect();
        let kept = super::cap_commands("s", commands.clone());
        let size = |cs: &[acp::Command]| serde_json::to_vec(cs).unwrap().len();
        prop_assert_eq!(&kept[..], &commands[..kept.len()]);
        prop_assert!(size(&kept) <= super::COMMANDS_BYTES);
        prop_assert!(kept.len() == commands.len() || size(&commands[..kept.len() + 1]) > super::COMMANDS_BYTES);
    }
}

/// I42 (B387): a session.json whose session JSON is over META_BYTES even after its commands are cut is skipped at load, naming the file.
#[test]
fn a_session_over_the_metadata_limit_is_skipped_at_load() {
    let root = case_dir("prop-meta-load");
    let id = format!("{:032x}", 1);
    let home = root.join(&id);
    fs::create_dir(&home).unwrap();
    Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Text { text: "reply".into() }]).unwrap();
    let body = json!({"id": id, "dir": root, "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1, "level": "l".repeat(super::META_BYTES)});
    fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
    let skipped = Sessions::open(&root, Settings::default()).unwrap().skipped().to_vec();
    fs::remove_dir_all(&root).unwrap();
    assert!(skipped.len() == 1 && skipped[0].reason.contains(META), "{skipped:?}");
}

/// T70 (V-T118): a start whose thread append fails after session.json took the message, and whose restore fails too, keeps the message's images for the restart.
#[tokio::test]
async fn a_failed_start_that_cannot_be_put_back_keeps_its_images() {
    let root = case_dir("prop-unrestored");
    let id = format!("{:032x}", 1);
    let home = root.join(&id);
    fs::create_dir(&home).unwrap();
    Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Status { status: Status::Waiting, turn: None }]).unwrap();
    let body = json!({"id": id, "dir": canonical(&root).unwrap(), "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1});
    fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
    let sessions = Sessions::open(&root, Settings::default()).unwrap();
    {
        let mut live = sessions.lock();
        let s = live.get_mut(&id).unwrap();
        let meta = home.join(META);
        s.thread.refuse_next(move || {
            fs::rename(&meta, meta.with_extension("taken")).unwrap();
            fs::create_dir_all(meta.join("blocked")).unwrap();
        });
    }
    let png = STANDARD.encode(b"\x89PNG\r\n\x1a\n");
    let got = sessions.send(&id, "look".into(), vec![Attach::Image { mime: "image/png".into(), data: png, name: Some("a.png".into()) }], false);
    let kept: Vec<_> = fs::read_dir(home.join("attachments")).map(|d| d.map(|e| e.unwrap().file_name()).collect()).unwrap_or_default();
    let taken: serde_json::Value = serde_json::from_slice(&fs::read(home.join(META).with_extension("taken")).unwrap()).unwrap();
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(got.as_ref().is_err_and(|e| e.to_string().contains("attachments are kept")), "{got:?}");
    assert_eq!(kept.len(), 1, "the image session.json lists was removed");
    assert_eq!(taken["pending"][0]["files"].as_array().map(Vec::len), Some(1), "{taken}");
}

/// T214: ending the waiting permission requests is one write: when the thread refuses it every request stays listed and none is recorded; an answer to a listed request no agent waits on then fails and takes it off the list, also while a stop waits for the turn to end, and ending the rest works later.
#[tokio::test]
async fn permission_requests_whose_end_is_not_recorded_stay_listed_until_answered() {
    for stopping in [false, true] {
        let root = case_dir("prop-close-asks");
        let id = format!("{:032x}", 1);
        let home = root.join(&id);
        fs::create_dir(&home).unwrap();
        let asked = |id: &str| Kind::Permission { id: id.into(), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None };
        Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Status { status: Status::Waiting, turn: None }]).unwrap();
        let body = json!({"id": id, "dir": canonical(&root).unwrap(), "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1});
        fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
        let sessions = Sessions::open(&root, Settings::default()).unwrap();
        let all = ["p1", "p2", "p3"];
        let refused = {
            let mut live = sessions.lock();
            let s = live.get_mut(&id).unwrap();
            s.thread.append_all(all.map(asked).to_vec()).unwrap();
            s.meta.permits = all.map(str::to_owned).to_vec();
            s.stopping = stopping;
            s.thread.refuse_next(|| {});
            s.close_asks(store::Resolution::Cancelled).is_err()
        };
        let listed = sessions.meta(&id).unwrap().permits;
        let ended = || store::read(&home.join(MAIN), 0, 100).unwrap().into_iter().filter_map(|e| match e.kind {
            Kind::Permission { id, outcome: Some(store::Resolution::Cancelled), .. } => Some(id),
            _ => None,
        }).collect::<Vec<_>>();
        let before = ended();
        let answered = sessions.permit(&id, "p2", "allow", &[]).map(drop);
        let unknown = sessions.permit(&id, "p9", "allow", &[]).map(drop);
        let after = (sessions.meta(&id).unwrap().permits, ended());
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(home.join(META)).unwrap()).unwrap();
        sessions.lock().get_mut(&id).unwrap().close_asks(store::Resolution::Cancelled).unwrap();
        let rest = (sessions.meta(&id).unwrap().permits, ended());
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
        assert!(refused);
        assert_eq!((listed, before), (all.map(str::to_owned).to_vec(), Vec::new()));
        for got in [&answered, &unknown] {
            assert!(got.as_ref().is_err_and(|e| e.to_string().contains("no pending permission request")), "{got:?}");
        }
        assert_eq!(after, (vec!["p1".to_owned(), "p3".to_owned()], vec!["p2".to_owned()]));
        assert_eq!(saved["permits"], json!(["p1", "p3"]));
        assert_eq!(rest, (Vec::new(), vec!["p2".to_owned(), "p1".to_owned(), "p3".to_owned()]));
    }
}

/// T69 (V-T118): an answer the agent took but the thread failed to record is recorded as chosen by the restart, not rejected.
#[test]
fn a_restart_records_an_answer_the_thread_missed_as_chosen() {
    let root = case_dir("prop-chosen");
    let id = format!("{:032x}", 1);
    let home = root.join(&id);
    fs::create_dir(&home).unwrap();
    let asked = |id: &str| Kind::Permission { id: id.into(), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None };
    Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Status { status: Status::Waiting, turn: None }, asked("p1"), asked("p2")]).unwrap();
    let body = json!({"id": id, "dir": canonical(&root).unwrap(), "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1, "permits": ["p2"], "chosen": {"p1": "allow"}});
    fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
    drop(Sessions::open(&root, Settings::default()).unwrap());
    let outcomes: Vec<_> = store::read(&home.join(MAIN), 0, 100).unwrap().into_iter().filter_map(|e| match e.kind {
        Kind::Permission { id, outcome: Some(o), .. } => Some((id, o)),
        _ => None,
    }).collect();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(home.join(META)).unwrap()).unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(outcomes, [("p1".to_owned(), store::Resolution::Chosen("allow".into())), ("p2".to_owned(), store::Resolution::Rejected)]);
    assert!(saved.get("chosen").is_none() && saved["permits"].as_array().is_none_or(Vec::is_empty), "{saved}");
}

proptest! {
    #![proptest_config(config(24))]

    /// I42 (V52): sessions.list pages cover every session once in id order; each page holds at most LIST_PAGE_BYTES of sessions beyond its first and its reply frame fits 4 MiB, however many sessions with large slash-command lists there are, one of them over 4 MiB included.
    #[test]
    fn i42_session_pages_cover_every_session_and_fit_the_frame(sizes in prop::collection::vec(prop_oneof![12 => 0usize..90_000, 1 => (4usize << 20)..(5 << 20)], 1..60)) {
        let root = case_dir("prop-pages");
        for (i, size) in sizes.iter().enumerate() {
            let id = format!("{:032x}", i + 1);
            let home = root.join(&id);
            fs::create_dir(&home).unwrap();
            Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Text { text: "reply".into() }]).unwrap();
            let commands: Vec<_> = (0..size / 1000).map(|k| json!({"name": format!("c{k}"), "description": "d".repeat(1000)})).collect();
            let body = json!({"id": id, "dir": root, "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": i, "commands": commands});
            fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
        }
        let sessions = Sessions::open(&root, Settings::default()).unwrap();
        let (mut seen, mut after, mut pages) = (Vec::new(), None::<String>, 0);
        loop {
            let (page, more) = sessions.page(after.as_deref(), false).unwrap();
            pages += 1;
            prop_assert!(!page.is_empty() || (!more && seen.len() == sizes.len()), "an empty page only ends the list");
            let bytes: Vec<usize> = page.iter().map(|m| serde_json::to_vec(m).unwrap().len()).collect();
            prop_assert!(bytes.len() <= 1 || bytes.iter().sum::<usize>() <= super::LIST_PAGE_BYTES, "a page of {:?} bytes", bytes);
            let reply = crate::protocol::Frame::Reply { id: 1, reply: crate::protocol::Reply::SessionsList(crate::protocol::Sessions { sessions: page.clone(), more }) };
            prop_assert!(serde_json::to_vec(&reply).unwrap().len() <= crate::server::PAGE_BYTES);
            seen.extend(page.iter().map(|m| m.id.clone()));
            after = page.last().map(|m| m.id.clone());
            if !more {
                break;
            }
        }
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
        let want: Vec<String> = (1..=sizes.len()).map(|i| format!("{i:032x}")).collect();
        prop_assert_eq!(seen, want);
        let total: usize = sizes.iter().map(|s| (s / 1000 * 1030).min(super::COMMANDS_BYTES)).sum();
        prop_assert!(pages >= total / super::LIST_PAGE_BYTES, "{} pages for about {} bytes", pages, total);
    }
}

fn no_skill(name: &str) -> Result<crate::skills::Found, SessionError> {
    Err(SessionError::Invalid(format!("no skill {name} here")))
}

/// `text` with each ASCII letter's case picked by `upper`.
fn cased(text: &str, upper: &[bool]) -> String {
    text.chars().enumerate().map(|(i, c)| if upper.get(i).copied().unwrap_or(false) { c.to_ascii_uppercase() } else { c }).collect()
}

proptest! {
    #![proptest_config(config(256))]

    /// I78: a usage-limit error is told by its phrase in any case and never by a bare 429 or "quota"; its reset is read from `|<Unix seconds>`, `try again in <hours/minutes/seconds>`, `try again at <clock>` and an RFC 3339 moment inside JSON, escapes or a sentence exactly.
    #[test]
    fn i78_usage_limits_and_their_resets_are_read_exactly(
        mark in select(vec!["usage limit", "rate limit", "limit reached", "hit your limit", "quota exceeded", "exceeded your current quota", "resource_exhausted", "too many requests"]),
        upper in prop::collection::vec(any::<bool>(), 64),
        noise in "[0-9 :.,]{0,20}",
        secs in 1_000_000_000i64..4_000_000_000,
        (h, m, s) in (0i64..48, 0i64..60, 0i64..60),
        (hour, minute, pm) in (1i8..=12, 0i8..60, any::<bool>()),
        tail in select(vec!["\"}", "\\n\"", ".", "\\\"}}\"", " (UTC)", ""]),
    ) {
        use jiff::{Timestamp, tz::TimeZone};
        use super::limit::reset;
        use crate::acp::event::limited as hit;
        let now: Timestamp = "2026-12-17T10:20:30Z".parse().unwrap();
        let utc = TimeZone::UTC;
        let (marked, bare) = (format!("{noise}{}{noise}", cased(mark, &upper)), format!("HTTP 429 {noise} quota {noise}"));
        prop_assert!(hit(&marked), "{}", marked);
        prop_assert!(!hit(&bare), "{}", bare);
        prop_assert_eq!(reset(&cased(&format!("Claude AI {mark}|{secs}"), &upper), now, None), Timestamp::from_second(secs).ok());
        prop_assume!(h + m + s > 0);
        let span = format!("{h} hours {m} minutes and {s} seconds.");
        let expect = now.checked_add(jiff::SignedDuration::from_secs(h * 3600 + m * 60 + s)).ok();
        prop_assert_eq!(reset(&cased(&format!("{mark}. Try again in {span}"), &upper), now, None), expect);
        let clock = format!("{hour}:{minute:02} {}", if pm { "PM" } else { "AM" });
        let at = reset(&format!("{mark}. Try again at {clock}."), now, Some(&utc)).unwrap();
        let hour24 = hour % 12 + if pm { 12 } else { 0 };
        let (read, want) = (at.to_string(), format!("{hour24:02}:{minute:02}"));
        prop_assert!(at > now && at.duration_since(now) <= jiff::SignedDuration::from_hours(24), "{} read as {}", clock, read);
        prop_assert_eq!(read.get(11..16), Some(want.as_str()), "{} read as {}", clock, read);
        let moment = Timestamp::from_second(secs).unwrap();
        let wrapped = format!("Internal error: {{\"detail\":\"{mark}; try again at {moment}{tail}\"}}");
        prop_assert_eq!(reset(&wrapped, now, None), Some(moment), "{}", wrapped);
    }
}

/// One turn's outcome in the Goal model.
#[derive(Debug, Clone, Copy)]
enum Turn {
    Failed,
    /// A usage-limit failure whose error names a reset 5 minutes on, or none.
    Limited(bool),
    Stopped,
    Plan,
    /// Ended normally after ticking `tick` items, or every item when `all`.
    Ended { tick: u32, all: bool },
}

fn turn() -> impl Strategy<Value = Turn> {
    prop_oneof![
        2 => Just(Turn::Failed),
        1 => any::<bool>().prop_map(Turn::Limited),
        1 => Just(Turn::Stopped),
        1 => Just(Turn::Plan),
        4 => (prop_oneof![3 => Just(0u32), 1 => 1u32..3], prop::bool::weighted(0.05)).prop_map(|(tick, all)| Turn::Ended { tick, all }),
    ]
}

fn checklist(path: &Path, open: u32, done: u32) {
    let body: String = (0..done).map(|i| format!("- [x] d{i}\n")).chain((0..open).map(|i| format!("- [ ] o{i}\n"))).collect();
    fs::write(path, body).unwrap();
}

proptest! {
    #![proptest_config(config(64))]

    /// I12: after each turn Goal retries a failed turn after 60, 300 then 900 s and is stuck on the 4th failure, waits out usage limits without counting failures, leaves a stopped or plan-ready turn waiting, is done with no open item, stuck after 3 turns without progress, and stuck past its turn limit; a model of these rules agrees on every random turn sequence.
    #[test]
    fn i12_goal_decisions_follow_the_model(turns in prop::collection::vec(turn(), 1..14), limit in prop::option::of(1u32..12), open in 1u32..6) {
        use super::goal::{Origin, see};
        use crate::protocol::GoalLimit;
        use std::time::Duration;
        let dir = case_dir("i12-goal");
        fs::create_dir_all(&dir).unwrap();
        let list = dir.join("TASKS.md");
        checklist(&list, open, 0);
        let meta: super::Meta = serde_json::from_value(json!({
            "id": "g", "dir": dir, "agent": "stub", "title": "t", "status": "running", "goal": true, "tasks": list,
            "created": 1, "active": 1, "rev": 1,
        })).unwrap();
        let meta = super::Meta { limit: limit.map(|turns| GoalLimit { turns: Some(turns), tokens: None }), ..meta };
        let (notes, _) = tokio::sync::broadcast::channel(16);
        let thread = Thread::open(&dir.join(MAIN)).unwrap();
        let mut live = super::Live::new(meta, thread, Default::default(), notes, Default::default());
        let (mut open, mut done, mut failures, mut idle) = (open, 0u32, 0usize, 0u32);
        let retries = [60, 300, 900];
        for (i, t) in turns.iter().enumerate() {
            live.meta.run.goal_turns += 1;
            live.meta.run.pending = vec![Message::from(format!("m{i}").as_str())];
            let mut status = Status::Waiting;
            let (mut ended, mut hit) = ([true, false], None);
            match *t {
                Turn::Failed => (status, ended) = (Status::Stuck, [false, false]),
                Turn::Limited(reset) => {
                    let error = if reset { "You've hit your usage limit. Try again in 0 hours 5 minutes and 0 seconds." } else { "You've hit your usage limit" };
                    (status, ended, hit) = (Status::Stuck, [false, false], Some((error, jiff::Timestamp::now())));
                }
                Turn::Stopped => live.stopping = true,
                Turn::Plan => ended = [true, true],
                Turn::Ended { tick, all } => {
                    let tick = if all { open } else { tick.min(open) };
                    (open, done) = (open - tick, done + tick);
                    checklist(&list, open, done);
                }
            }
            let seen = (status == Status::Waiting && !live.stopping).then(|| see(&live.meta, live.registered));
            let next = live.next(status, seen, ended, hit);
            let got = (next.status, next.start.as_ref().map(|(m, wait, o)| (m.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), *wait, *o)));
            let (sent, resend) = (format!("m{i}"), [crate::text::CONTINUE]);
            let continued = Some((resend.to_vec(), Duration::ZERO, Origin::Goal));
            let over = limit.is_some_and(|l| live.meta.run.goal_turns + 1 > l);
            let mut want = match *t {
                Turn::Failed => {
                    failures += 1;
                    match retries.get(failures - 1) {
                        Some(s) => (Status::Stuck, Some((vec![sent.as_str()], Duration::from_secs(*s), Origin::Retry))),
                        None => { failures = 0; (Status::Stuck, None) }
                    }
                }
                Turn::Limited(reset) => {
                    let wait = next.start.as_ref().map(|(_, w, _)| *w).unwrap_or_default();
                    let fits = if reset { wait > Duration::from_secs(295) && wait <= Duration::from_secs(300) } else { wait == Duration::from_secs(1800) };
                    prop_assert!(over || fits, "turn {}: usage-limit wait {:?}", i, wait);
                    (Status::Stuck, Some((vec![sent.as_str()], wait, Origin::Retry)))
                }
                Turn::Stopped | Turn::Plan => (Status::Waiting, None),
                Turn::Ended { tick, all } => {
                    failures = 0;
                    if open == 0 {
                        (Status::Done, None)
                    } else {
                        idle = if tick > 0 || all { 0 } else { idle + 1 };
                        if idle >= 3 { idle = 0; (Status::Stuck, None) } else { (Status::Waiting, continued) }
                    }
                }
            };
            if want.1.is_some() && over {
                (want, failures) = ((Status::Stuck, None), 0);
            }
            prop_assert_eq!(&got, &want, "turn {} {:?} of {:?}", i, t, turns);
            prop_assert_eq!(live.meta.run.failures as usize, failures, "turn {}", i);
            prop_assert_eq!(live.meta.run.idle, idle, "turn {}", i);
            if want.1.is_none() {
                break;
            }
        }
        drop(live);
        fs::remove_dir_all(&dir).unwrap();
    }
}

proptest! {
    #![proptest_config(config(512))]

    /// I14: a checklist counts `- `, `* ` or `+ ` items after any indent whose text starts `[ ]`, `[x]`/`[X]` or `[!]`, and nothing else.
    #[test]
    fn i14_checklist_counts_match_a_line_oracle(lines in prop::collection::vec((select(vec!["", " ", "\t", "   "]), select(vec!["-", "*", "+", "1.", "", "--"]), select(vec![" ", "\t", "", "  "]), select(vec!["[ ]", "[x]", "[X]", "[!]", "[]", "[ x]", "[y]", "x", "(x)"]), "[a-z ]{0,6}"), 0..30)) {
        let dir = case_dir("i14-count");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("TASKS.md");
        let body: String = lines.iter().map(|(indent, bullet, gap, mark, text)| format!("{indent}{bullet}{gap}{mark}{text}\n")).collect();
        fs::write(&path, &body).unwrap();
        let got = super::goal::count(&path).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        let mut want = super::goal::Progress::default();
        for (_, bullet, gap, mark, _) in &lines {
            if !["-", "*", "+"].contains(bullet) || gap.is_empty() {
                continue;
            }
            match *mark {
                "[ ]" => want.open += 1,
                "[x]" | "[X]" => want.done += 1,
                "[!]" => want.failed += 1,
                _ => {}
            }
        }
        prop_assert_eq!(got, want, "{:?}", body);
    }
}

/// A running Goal session of three open items in `dir`, with `limit` turns.
fn goal_in(dir: &Path, limit: Option<u32>) -> super::Live {
    fs::create_dir_all(dir).unwrap();
    let list = dir.join("TASKS.md");
    checklist(&list, 3, 0);
    let limit = limit.map(|turns| json!({"turns": turns}));
    let meta = serde_json::from_value(json!({
        "id": "g", "dir": dir, "agent": "stub", "title": "t", "status": "running", "goal": true, "limit": limit, "tasks": list,
        "created": 1, "active": 1, "rev": 1,
    })).unwrap();
    let (notes, _) = tokio::sync::broadcast::channel(16);
    super::Live::new(meta, Thread::open(&dir.join(MAIN)).unwrap(), Default::default(), notes, Default::default())
}

proptest! {
    #![proptest_config(config(16))]

    /// I12 (B171): a Goal turn that ended without EndTurn counts toward the no-progress limit as one with it does, so a Goal that moves nothing is stuck after its 3rd turn however its turns end, and none of them waits like a failed one.
    #[test]
    fn i12_turns_without_end_turn_count_toward_the_limit(turns in prop::collection::vec((any::<bool>(), prop::bool::weighted(0.25)), 1..8)) {
        use super::goal::see;
        let dir = case_dir("i12-ends");
        let mut live = goal_in(&dir, None);
        let (mut open, mut idle) = (3u32, 0);
        for (i, (completed, tick)) in turns.iter().enumerate() {
            if *tick && open > 0 {
                open -= 1;
                checklist(&dir.join("TASKS.md"), open, 3 - open);
                idle = 0;
            } else {
                idle += 1;
            }
            let seen = Some(see(&live.meta, live.registered));
            let next = live.next(Status::Waiting, seen, [*completed, false], None);
            let want = if open == 0 { Status::Done } else if idle == 3 { Status::Stuck } else { Status::Waiting };
            prop_assert_eq!(next.status, want, "turn {} of {:?}", i, turns);
            prop_assert_eq!(next.start.map(|(_, wait, _)| wait.as_secs()), (want == Status::Waiting).then_some(0), "turn {} of {:?}", i, turns);
            if want != Status::Waiting {
                break;
            }
        }
        drop(live);
        fs::remove_dir_all(&dir).unwrap();
    }
}

proptest! {
    #![proptest_config(config(128))]

    /// I12 (B203): a turn held back at the Goal's limit ends stuck with the reason it was held for, whatever the limit or Goal becomes before the turn ends; messages queued meanwhile go next.
    #[test]
    fn i12_a_held_turn_keeps_the_reason_it_was_held_for(turns in 1u32..20, edit in 0..5, failed in any::<bool>(), queued in prop::collection::vec("[a-z]{1,4}", 0..3)) {
        use super::goal::Origin;
        let dir = case_dir("i12-held");
        let mut live = goal_in(&dir, Some(turns));
        live.meta.run.goal_turns = turns;
        live.limited = live.over(1);
        let reason = live.limited.clone().unwrap();
        match edit {
            0 => {}
            1 => live.meta.limit = None,
            2 => live.meta.limit = Some(crate::protocol::GoalLimit { turns: Some(turns + 5), tokens: None }),
            3 => live.meta.limit = Some(crate::protocol::GoalLimit { turns: None, tokens: Some(1_000) }),
            _ => live.meta.goal = false,
        }
        live.meta.queue = queued.iter().enumerate().map(|(i, text)| super::queue::Queued { id: i.to_string(), text: text.clone(), files: Vec::new(), remote: false }).collect();
        let next = live.next(if failed { Status::Stuck } else { Status::Waiting }, None, [false, false], None);
        let start = next.start.map(|(messages, wait, origin)| (messages.iter().map(|m| m.text.clone()).collect::<Vec<_>>(), wait.as_secs(), origin));
        drop(live);
        let noted: Vec<_> = store::read(&dir.join(MAIN), 0, 100).unwrap().into_iter().filter_map(|e| match e.kind { Kind::Error { message, kind } => Some((message, kind)), _ => None }).collect();
        fs::remove_dir_all(&dir).unwrap();
        prop_assert_eq!(noted, vec![(reason, Some(crate::protocol::ErrorKind::GoalLimit))]);
        if queued.is_empty() {
            prop_assert_eq!((next.status, start), (Status::Stuck, None));
        } else {
            prop_assert_eq!(start, Some((queued, 0, Origin::User)));
        }
    }
}

/// I16 (B174): an accepted consult whose ticket is not registered yet keeps the session locked, so a Swarm switch cannot come between and leave the ticket behind.
#[tokio::test]
async fn i16_an_accepted_consult_holds_off_a_switch_until_its_ticket_is_in() {
    use std::sync::TryLockError;
    use std::time::{Duration, Instant};
    let dir = canonical(&case_dir("i16-admission")).unwrap();
    let (root, id, ticket) = (dir.join("sessions"), "0123456789abcdef0123456789abcdef", "abcdefabcdefabcdefabcdefabcdef01");
    let home = root.join(id);
    fs::create_dir_all(&home).unwrap();
    Thread::open(&home.join(MAIN)).unwrap().append(Kind::Text { text: "hi".into() }).unwrap();
    let worker = json!({"role": {"name": "helper", "agent": "none"}, "acp": null});
    let body = json!({"id": id, "dir": dir, "agent": "none", "title": "t", "status": "waiting", "created": 1, "active": 1, "workflow": "wf", "workers": [worker], "turns": 1});
    fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
    let sessions = Sessions::open(&root, Settings::default()).unwrap();
    // Consults are taken while the session runs.
    sessions.lock().get_mut(id).unwrap().meta.status = Status::Running;
    let locked = || matches!(sessions.live.try_lock(), Err(TryLockError::WouldBlock));
    let (asking, held, early) = {
        let tickets = sessions.tickets.lock().unwrap();
        let asking = tokio::task::spawn_blocking({
            let (sessions, dir) = (sessions.clone(), dir.clone());
            move || sessions.ask(None, &dir, "helper", ticket, "q".into())
        });
        let start = Instant::now();
        while !locked() && start.elapsed() < Duration::from_secs(10) {
            std::thread::yield_now();
        }
        let mut held = locked();
        // Far longer than an ask that needs no other lock takes.
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(100) {
            held &= locked();
            std::thread::sleep(Duration::from_millis(1));
        }
        (asking, held, tickets.contains_key(ticket))
    };
    let asked = asking.await.unwrap();
    let registered = sessions.tickets.lock().unwrap().contains_key(ticket);
    let start = Instant::now();
    while std::sync::Arc::strong_count(&sessions) > 1 {
        assert!(start.elapsed() < Duration::from_secs(30), "the consult still holds the sessions");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    drop(sessions);
    fs::remove_dir_all(&dir).unwrap();
    assert!(asked.is_ok() && registered && !early, "{asked:?}, registered {registered}, before its turn {early}");
    assert!(held, "a switch could take the session while the accepted consult had no ticket");
}

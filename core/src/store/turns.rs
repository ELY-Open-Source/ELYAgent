use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::Path;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Event, Kind, complete, find, open_regular};

/// Messages per page: at most 800 KB as JSON, even when every character is escaped.
const PAGE: usize = 1000;
const LINE_CHARS: usize = 120;
/// Bytes that hold a line's `{"seq":…,"at":…,"type":"user"`.
const HEAD: usize = 80;
const USER: &[u8] = br#","type":"user""#;

/// A user message of a thread, for finding the way back to it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Asked {
    pub seq: u64,
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turn: Option<u64>,
    /// Its first line with text, at most 120 characters; its first file's name when it has none.
    pub text: String,
}

/// Up to 1000 user messages in order; `more` when others follow the last.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Turns {
    pub turns: Vec<Asked>,
    pub more: bool,
}

/// The user messages with `seq > after`; the other lines are passed over unread, and one still being written is not returned.
pub fn turns(path: &Path, after: u64) -> anyhow::Result<Turns> {
    let mut file = open_regular(path, false)?;
    let end = complete(&mut file, path, None)?;
    let Some(pos) = (if after == 0 { Some(0) } else { find(&mut file, path, after.saturating_add(1), end)? }) else {
        return Ok(Turns { turns: Vec::new(), more: false });
    };
    file.seek(SeekFrom::Start(pos)).with_context(|| format!("seek {}", path.display()))?;
    collect(BufReader::with_capacity(256 * 1024, file), path, pos, end)
}

/// The user messages on the lines from byte `pos` to `end`, or to where the file now ends when a failed append was cut back meanwhile.
fn collect(mut reader: impl BufRead, path: &Path, mut pos: u64, end: u64) -> anyhow::Result<Turns> {
    let mut turns = Vec::new();
    let mut line = Vec::new();
    while pos < end {
        line.clear();
        let start = pos;
        let read = reader.read_until(b'\n', &mut line).with_context(|| format!("read {}", path.display()))?;
        if read == 0 {
            break;
        }
        pos += read as u64;
        if !line[..line.len().min(HEAD)].windows(USER.len()).any(|w| w == USER) {
            continue;
        }
        let event: Event = serde_json::from_slice(&line).with_context(|| format!("{}: bad event at byte {start}", path.display()))?;
        let Kind::User { text, files, turn, .. } = event.kind else { continue };
        if turns.len() == PAGE {
            return Ok(Turns { turns, more: true });
        }
        let first = text.lines().map(str::trim).find(|l| !l.is_empty()).or(files.first().map(|f| f.name.as_str())).unwrap_or_default();
        turns.push(Asked { seq: event.seq, at: event.at, turn, text: first.chars().take(LINE_CHARS).collect() });
    }
    Ok(Turns { turns, more: false })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use proptest::prelude::*;
    use serde_json::json;

    use super::*;
    use crate::store::{Attached, AttachedKind, Thread, props::case_dir};

    /// A line rolled back after its end was read leaves the file shorter than `end`.
    #[test]
    fn a_thread_cut_back_while_it_is_read_ends_the_page() {
        let line = "{\"seq\":1,\"at\":2,\"type\":\"user\",\"text\":\"hi\"}\n";
        let got = collect(line.as_bytes(), Path::new("t"), 0, line.len() as u64 + 50).unwrap();
        assert_eq!(got, Turns { turns: vec![Asked { seq: 1, at: 2, turn: None, text: "hi".into() }], more: false });
    }

    struct Dir(PathBuf);

    impl Drop for Dir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn path() -> (Dir, PathBuf) {
        let dir = case_dir("turns");
        (Dir(dir.clone()), dir.join("main.jsonl"))
    }

    fn user(text: String) -> Kind {
        Kind::User { text, files: Vec::new(), turn: Some(1), joined: false, item: None }
    }

    fn other(i: u32) -> Kind {
        match i % 3 {
            0 => Kind::Text { text: r#"","type":"user""#.into() },
            1 => serde_json::from_value(json!({"type": "tool", "id": "t", "input": {"a": 1, "type": "user"}})).unwrap(),
            _ => serde_json::from_value(json!({"type": "usage", "tokens": 1})).unwrap(),
        }
    }

    fn expected(events: &[Event], after: u64) -> Vec<(u64, u64)> {
        events.iter().filter(|e| e.seq > after && matches!(e.kind, Kind::User { .. })).map(|e| (e.seq, e.at)).collect()
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 48, failure_persistence: None, ..ProptestConfig::default() })]
        /// T230: read page by page or from any seq, the user messages are exactly those of the whole thread, whatever the other events hold.
        #[test]
        fn turns_are_the_threads_user_messages(kinds in prop::collection::vec(prop::option::of(0u32..3), 0..60), after in 0u64..70) {
            let (_dir, path) = path();
            let events = Thread::open(&path).unwrap().append_all(kinds.into_iter().map(|k| k.map_or_else(|| user("q".into()), other)).collect()).unwrap();
            let got = turns(&path, after).unwrap();
            prop_assert_eq!(got.turns.iter().map(|t| (t.seq, t.at)).collect::<Vec<_>>(), expected(&events, after));
            prop_assert!(!got.more);
        }
    }

    /// T230: a line is the first with text, cut to 120 characters, or the first file's name; a message half written is left out.
    #[test]
    fn a_turns_line_is_its_first_text() {
        let (_dir, path) = path();
        let file = Attached { kind: AttachedKind::Image, name: "a.png".into(), mime: None, path: "p".into(), size: 1 };
        let mut thread = Thread::open(&path).unwrap();
        thread
            .append_all(vec![user("\n  \n  first \nsecond".into()), user("字".repeat(300)), Kind::User { text: " \n".into(), files: vec![file], turn: None, joined: false, item: None }, user(String::new())])
            .unwrap();
        drop(thread);
        let mut raw = std::fs::read(&path).unwrap();
        raw.extend_from_slice(br#"{"seq":5,"at":1,"type":"user","text":"ha"#);
        std::fs::write(&path, raw).unwrap();
        let lines: Vec<String> = turns(&path, 0).unwrap().turns.into_iter().map(|t| t.text).collect();
        assert_eq!(lines, ["first".to_owned(), "字".repeat(120), "a.png".into(), String::new()]);
    }

    /// T230: pages of 1000 follow each other without a gap, say whether more follows, and fit 1 MiB with every character escaped.
    #[test]
    fn pages_of_turns_join_and_fit() {
        for (count, sizes) in [(1000, vec![1000]), (2001, vec![1000, 1000, 1])] {
            let (_dir, path) = path();
            Thread::open(&path).unwrap().append_all((0..count).map(|_| user("\u{1}".repeat(200))).collect()).unwrap();
            let (mut seen, mut after) = (Vec::new(), 0);
            loop {
                let page = turns(&path, after).unwrap();
                assert!(serde_json::to_vec(&page).unwrap().len() < 1024 * 1024);
                after = page.turns.last().unwrap().seq;
                seen.push(page.turns.len());
                if !page.more {
                    break;
                }
            }
            assert_eq!((seen, after), (sizes, count));
        }
    }

    /// T230: prints how long 100,000 events take; run it by name in a release build.
    #[test]
    #[ignore = "a measurement, not a check"]
    fn time_turns_of_a_long_thread() {
        let (_dir, path) = path();
        let mut thread = Thread::open(&path).unwrap();
        for every in [20u32, 1] {
            thread.append_all((0..100_000u32).map(|i| if i % every == 0 { user(format!("question {i}")) } else { Kind::Text { text: "x".repeat(200) } }).collect()).unwrap();
            let (from, mut after, mut pages) = (std::time::Instant::now(), 0, 0);
            loop {
                let page = turns(&path, after).unwrap();
                (pages, after) = (pages + 1, page.turns.last().unwrap().seq);
                if !page.more {
                    break;
                }
            }
            println!("{} bytes, {pages} pages: {:?}", std::fs::metadata(&path).unwrap().len(), from.elapsed());
        }
    }
}

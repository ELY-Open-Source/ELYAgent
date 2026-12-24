//! I74, I87: what Core reads and writes stays within the sizes its replies and its own files can carry.

mod common;

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use ely::files::{FilesError, read};
use ely::skills::{BODY, Dir, FILE, list, set};
use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};
use serde_json::json;

/// The largest file Core gives as text, and the largest list of turned off skills: 1 MiB, written out so that a changed limit shows.
const MIB: u64 = 1_048_576;

/// JSON text one reply has room for: 4 MiB less 1 KiB for its envelope.
const SHOWN: usize = (4 << 20) - 1024;

/// Characters by the bytes they take in a file and in JSON.
const CHARS: [(char, usize, usize); 7] = [('a', 1, 1), ('\u{1}', 1, 6), ('"', 1, 2), ('\n', 1, 2), ('é', 2, 2), ('\u{7f}', 1, 1), ('𝄞', 4, 4)];

#[derive(Debug, Clone)]
enum Text {
    /// Escaping to this many bytes more than a reply takes, `control` first and the rest `other`.
    Reply { over: i64, other: usize },
    /// This many bytes more than Core reads.
    Raw { over: i64, char: usize },
    /// Short runs of any characters, and what makes it no text.
    Mixed { runs: Vec<(usize, usize)>, odd: Option<Vec<u8>> },
}

fn text() -> impl Strategy<Value = Text> {
    prop_oneof![
        2 => (-6i64..7, 0usize..CHARS.len()).prop_map(|(over, other)| Text::Reply { over, other }),
        1 => (-6i64..7, prop::sample::select(vec![0usize, 1, 4])).prop_map(|(over, char)| Text::Raw { over, char }),
        2 => (prop::collection::vec((0..CHARS.len(), 0usize..2000), 0..12), prop::option::weighted(0.4, prop::sample::select(vec![vec![0u8], vec![0xff], vec![0xc3], vec![0xed, 0xa0, 0x80]]))).prop_map(|(runs, odd)| Text::Mixed { runs, odd }),
    ]
}

/// The bytes of a text, those its JSON string takes, and whether it is text at all.
fn write(text: &Text) -> (Vec<u8>, usize, bool) {
    let (mut raw, mut escaped) = (String::new(), 2);
    let mut run = |c: usize, n: usize| {
        let (c, _, json) = CHARS[c];
        raw.extend(std::iter::repeat_n(c, n));
        escaped += n * json;
    };
    match text {
        Text::Reply { over, other } => {
            let want = (SHOWN as i64 + over) as usize - 2;
            let each = CHARS[*other].2;
            let rest = 600 / each;
            let control = (want - rest * each) / 6;
            run(1, control);
            run(*other, rest);
            run(0, want - rest * each - control * 6);
        }
        Text::Raw { over, char } => {
            let want = (MIB as i64 + over) as usize;
            run(*char, want / CHARS[*char].1);
            run(0, want % CHARS[*char].1);
        }
        Text::Mixed { runs, odd: _ } => runs.iter().for_each(|(c, n)| run(*c, *n)),
    }
    let mut bytes = raw.into_bytes();
    if let Text::Mixed { odd: Some(odd), .. } = text {
        bytes.splice(0..0, odd.iter().copied());
        return (bytes, escaped, false);
    }
    (bytes, escaped, true)
}

/// I87 (B536): a file is given as text exactly when it is UTF-8 without NUL, at most 1 MiB, and its JSON fits one reply; a file too large, one whose escaping is, and one that is no text are each told apart.
#[test]
fn i87_a_file_is_read_exactly_when_its_reply_can_carry_it() {
    let dir = PathBuf::from(common::workdir("bounds-read").to_str().unwrap().trim_start_matches(r"\\?\"));
    let seen = RefCell::new(BTreeMap::new());
    let mut runner = TestRunner::new(Config { cases: 160, failure_persistence: None, max_shrink_iters: 40, ..Config::default() });
    let check = |text: Text| {
        let (bytes, escaped, valid) = write(&text);
        fs::write(dir.join("f"), &bytes).unwrap();
        let got = match read(&dir, "f") {
            Ok(shown) => {
                prop_assert_eq!(shown.as_bytes(), &bytes[..]);
                "read"
            }
            Err(FilesError::TooLarge { .. }) => "too large",
            Err(FilesError::ControlChars { len, .. }) => {
                prop_assert_eq!(len as usize, escaped);
                "escapes past a reply"
            }
            Err(FilesError::NotText(_)) => "no text",
            Err(e) => return Err(TestCaseError::fail(format!("{e:?}"))),
        };
        let want = if bytes.len() as u64 > MIB { "too large" } else if !valid { "no text" } else if escaped > SHOWN { "escapes past a reply" } else { "read" };
        prop_assert_eq!(got, want, "{} bytes, {} escaped", bytes.len(), escaped);
        let edge = want == "read" && (bytes.len() as u64 + 6 >= MIB || escaped + 6 >= SHOWN);
        *seen.borrow_mut().entry(if edge { "read at the limit" } else { want }).or_insert(0) += 1;
        Ok(())
    };
    // The cases every run must hold, then drawn ones.
    let mut fixed = vec![Text::Mixed { runs: vec![(0, 5)], odd: None }, Text::Mixed { runs: vec![(0, 5)], odd: Some(vec![0xff]) }];
    for over in -1..=1 {
        fixed.extend([Text::Reply { over, other: 0 }, Text::Raw { over, char: 0 }]);
    }
    for text in fixed {
        let case = format!("{text:?}");
        check(text).unwrap_or_else(|e| panic!("{case}: {e}"));
    }
    runner.run(&text(), check).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    let seen = seen.into_inner();
    for case in ["read", "read at the limit", "too large", "escapes past a reply", "no text"] {
        assert!(seen.contains_key(case), "never {case}: {seen:?}");
    }
}

/// I74 (B616): turning skills off is refused exactly when the list would pass 1 MiB, whatever the names hold, leaves the file as it was then, and never makes a list Core cannot read again.
#[test]
fn i74_the_list_of_turned_off_skills_never_outgrows_what_core_reads() {
    let root = common::workdir("bounds-skills");
    let stored = |names: &BTreeSet<String>| serde_json::to_vec_pretty(&json!({ "disabled": { "agents": names } })).unwrap();
    let (n, taken, refused) = (Cell::new(0), Cell::new(0), Cell::new(0));
    let mut runner = TestRunner::new(Config { cases: 8, failure_persistence: None, max_shrink_iters: 20, ..Config::default() });
    let name = (prop::sample::select(vec!['a', '"', '\\', 'é', '𝄞']), 1usize..58);
    let check = |(room, names): (usize, Vec<(char, usize)>)| {
        n.set(n.get() + 1);
        let data = root.join(n.get().to_string());
        fs::create_dir(&data).unwrap();
        // Filled to `room` bytes or a little less under the limit.
        let mut off: BTreeSet<String> = (0..4000).map(|i| format!("{i:04}{}", "𝄞".repeat(58))).collect();
        // A name takes its bytes, two quotes, a comma, a line break and 6 spaces.
        let mut left = MIB as usize - room - stored(&off).len();
        for i in 0.. {
            if left < 80 {
                break;
            }
            off.insert(format!("z{i:05}{}", "b".repeat(54)));
            left -= 70;
        }
        fs::write(data.join(FILE), stored(&off)).unwrap();
        for (k, (c, len)) in names.into_iter().enumerate() {
            let name = format!("n{k}{}", c.to_string().repeat(len));
            let more: BTreeSet<String> = off.iter().cloned().chain([name.clone()]).collect();
            let fits = stored(&more).len() as u64 <= MIB;
            let got = set(&data, Dir::Agents, &name, false);
            prop_assert_eq!(got.is_ok(), fits, "{} bytes: {:?}", stored(&more).len(), got.map_err(|e| e.to_string()));
            if fits {
                off = more;
                taken.set(taken.get() + 1);
            } else {
                refused.set(refused.get() + 1);
            }
            let file: serde_json::Value = serde_json::from_slice(&fs::read(data.join(FILE)).unwrap()).unwrap();
            prop_assert!(file["disabled"]["agents"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).eq(off.iter().map(String::as_str)), "the file is not the names turned off");
            prop_assert!(list(&data, None, &[], Dir::Agents, false).is_ok(), "Core cannot read its own list");
        }
        fs::remove_dir_all(&data).unwrap();
        Ok(())
    };
    // One name that fits and one that does not in every run, then drawn ones.
    check((299, vec![('a', 1)])).unwrap();
    check((0, vec![('𝄞', 57)])).unwrap();
    runner.run(&(0usize..300, prop::collection::vec(name, 1..6)), check).unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(taken.get() > 0 && refused.get() > 0, "{taken:?} taken, {refused:?} refused");
}

/// I74 (B616), exhaustive over the ways a SKILL.md is wrong × how much text it is wrong with: the listed skill says why in at most 1024 characters.
#[test]
fn i74_a_broken_skill_says_why_in_at_most_1024_characters() {
    let folder = common::workdir("bounds-problem");
    let head = |yaml: &str| format!("---\n{yaml}\n---\nbody\n");
    let mut wrong = BTreeMap::new();
    for n in [1usize, 2000, 200_000] {
        let long = "é".repeat(n);
        let kinds = [
            ("no header", long.clone()),
            ("open header", format!("---\nname: {long}\n")),
            ("bad YAML", head(&format!("name: [{long}"))),
            ("bad key", head(&format!("name: a\n{long}: {{"))),
            ("wrong type", head(&format!("name: {{x: {long}}}\ndescription: d"))),
            ("no name", head(&format!("description: {long}"))),
            ("control name", head(&format!("name: \"{long}\\u0001\"\ndescription: d"))),
            ("no text", String::new()),
        ];
        for (kind, text) in kinds {
            let dir = folder.join(".agents/skills").join(format!("{}-{n}", kind.replace(' ', "-")));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("SKILL.md"), if kind == "no text" { [&b"---\n"[..], &vec![0xff; n]].concat() } else { text.into_bytes() }).unwrap();
            wrong.insert(dir.file_name().unwrap().to_str().unwrap().to_owned(), kind);
        }
    }
    let dir = folder.join(".agents/skills/body");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), format!("---\nname: body\ndescription: d\n---\n{}", "b".repeat(BODY + 1))).unwrap();
    wrong.insert("body".to_owned(), "long body");
    let listed = list(&folder, None, &[folder.to_str().unwrap().to_owned()], Dir::Agents, false).unwrap();
    fs::remove_dir_all(&folder).unwrap();
    assert_eq!((listed.len(), wrong.len()), (25, 25));
    let mut cut = 0;
    for skill in &listed {
        let why = skill.problem.as_ref().unwrap_or_else(|| panic!("{} passes", skill.path));
        let said = why.chars().count();
        assert!((1..=1024).contains(&said), "{}: {said} characters", skill.path);
        cut += usize::from(said == 1024);
    }
    assert!(cut > 0, "no problem was long enough to be cut");
}

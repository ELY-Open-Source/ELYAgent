//! I72: test directories stay inside the repository.
use std::fs;
use std::path::{Path, PathBuf};

use proptest::prelude::*;

/// What is already at the test directory's path.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Before {
    Absent,
    Empty,
    Full,
    /// A link to another directory holding a file.
    Link,
}

fn link(target: &Path, at: &Path) {
    #[cfg(windows)]
    {
        let plain = |p: &Path| p.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
        let out = crate::start::output(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(plain(at)).arg(plain(target))).unwrap();
        assert!(out.status.success(), "mklink /J: {}", String::from_utf8_lossy(&out.stderr));
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
}

/// Removes a path without following it when it is a link.
fn clear(path: &Path) {
    if fs::symlink_metadata(path).is_ok() {
        fs::remove_dir_all(path).unwrap();
    }
}

/// The repository and its `.tmp`, checked to resolve inside the repository before the test writes there.
fn tmp() -> (PathBuf, PathBuf) {
    let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    fs::create_dir_all(repo.join(".tmp")).unwrap();
    let tmp = fs::canonicalize(repo.join(".tmp")).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    (repo, tmp)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 48, failure_persistence: None, ..ProptestConfig::default() })]

    /// I72 (B023): whatever is at a test directory's path, repo_tmp returns a new empty directory, not a link, under the repository's .tmp, and leaves a link's target alone.
    #[test]
    fn i72_repo_tmp_is_a_fresh_directory_inside_the_repo(name in "[a-z0-9]{1,10}", before in prop_oneof![Just(Before::Absent), Just(Before::Empty), Just(Before::Full), Just(Before::Link)]) {
        let (repo, tmp) = tmp();
        let name = format!("i72-{name}");
        let at = tmp.join(format!("{name}-{}", std::process::id()));
        let target = tmp.join(format!("{name}-target-{}", std::process::id()));
        clear(&at);
        clear(&target);
        match before {
            Before::Absent => {}
            Before::Empty => fs::create_dir(&at).unwrap(),
            Before::Full => {
                fs::create_dir(&at).unwrap();
                fs::write(at.join("old"), "x").unwrap();
            }
            Before::Link => {
                fs::create_dir(&target).unwrap();
                fs::write(target.join("keep"), "x").unwrap();
                link(&target, &at);
            }
        }
        let got = crate::repo_tmp(&name);
        let meta = fs::symlink_metadata(&got).unwrap();
        let (is_dir, entries, canonical) = (meta.is_dir() && !meta.file_type().is_symlink(), fs::read_dir(&got).unwrap().count(), fs::canonicalize(&got).unwrap());
        let kept = before != Before::Link || target.join("keep").is_file();
        clear(&got);
        clear(&target);
        prop_assert_eq!(&got, &at);
        prop_assert!(is_dir, "{:?}: {} is not a plain directory", before, got.display());
        prop_assert_eq!(canonical, got.clone(), "the directory resolves elsewhere");
        prop_assert_eq!(entries, 0, "{:?}: not empty", before);
        prop_assert!(got.starts_with(&tmp) && tmp.starts_with(&repo) && tmp != repo);
        prop_assert!(kept, "the link's target lost its file");
    }
}

#[cfg(unix)]
type Unit = u8;
#[cfg(windows)]
type Unit = u16;

/// Characters that separators, case, drives and escapes are made of, and units outside UTF-8.
#[cfg(unix)]
const UNITS: [Unit; 9] = [b'/', b'/', b'\\', b'%', b'F', b'f', b'E', 0xfe, 0xff];
#[cfg(windows)]
const UNITS: [Unit; 12] = [b'0' as u16, b'1' as u16, b'/' as u16, b'\\' as u16, b'%' as u16, b'u' as u16, b'D' as u16, b'd' as u16, b'8' as u16, b':' as u16, 0xd800, 0xd801];

/// Units outside UTF-8 and `%`, each with the text its escape is spelled with.
#[cfg(unix)]
const SPELLED: [(Unit, &str); 3] = [(b'%', "%25"), (0xfe, "%FE"), (0xff, "%FF")];
#[cfg(windows)]
const SPELLED: [(Unit, &str); 3] = [(b'%' as u16, "%25"), (0xd800, "%uD800"), (0xd801, "%uD801")];

/// The units `text` is written with.
fn units(text: &str) -> Vec<Unit> {
    #[cfg(unix)]
    return text.as_bytes().to_vec();
    #[cfg(windows)]
    text.encode_utf16().collect()
}

fn os(units: &[Unit]) -> std::ffi::OsString {
    #[cfg(unix)]
    return std::os::unix::ffi::OsStringExt::from_vec(units.to_vec());
    #[cfg(windows)]
    std::os::windows::ffi::OsStringExt::from_wide(units)
}

/// A PATH entry's identity on its units: one separator on Windows, trailing ones dropped except a root's, ASCII case ignored on Windows and macOS.
fn identity(units: &[Unit]) -> Vec<Unit> {
    let (slash, back, colon) = (b'/' as Unit, b'\\' as Unit, b':' as Unit);
    let sep = if cfg!(windows) { back } else { slash };
    let all: Vec<Unit> = units.iter().map(|&u| if cfg!(windows) && u == slash { back } else { u }).collect();
    let end = all.iter().rposition(|&u| u != sep).map_or(0, |i| i + 1);
    let mut kept = all[..end].to_vec();
    if end < all.len() && (end == 0 || cfg!(windows) && kept[end - 1] == colon) {
        kept.push(sep);
    }
    if cfg!(any(windows, target_os = "macos")) {
        for u in &mut kept {
            if (b'A' as Unit..=b'Z' as Unit).contains(u) {
                *u += 32;
            }
        }
    }
    kept
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 8192, failure_persistence: None, ..ProptestConfig::default() })]

    /// I32 (B376): two PATH entries, bytes outside UTF-8 and escapes spelled out included, share a key exactly when they are the same entry.
    #[test]
    fn i32_path_entries_share_a_key_only_when_they_are_the_same(
        a in prop::collection::vec(prop::sample::select(UNITS.to_vec()), 0..6),
        other in prop::collection::vec(prop::sample::select(UNITS.to_vec()), 0..3),
        keep in 0usize..7,
    ) {
        let b: Vec<Unit> = a.iter().take(keep).chain(&other).copied().collect();
        let key = |units: &[Unit]| crate::env_path::dedup_key(Path::new(&os(units)));
        prop_assert_eq!(key(&a) == key(&b), identity(&a) == identity(&b), "{:?} and {:?}", os(&a), os(&b));
    }
}

/// I32 (B376), exhaustive over pairs of PATH entries of up to 3 parts, each a unit an escape stands for, that escape spelled out, or `a`: they share a key exactly when they are the same entry.
#[test]
fn i32_a_spelled_out_escape_is_not_the_unit_it_stands_for() {
    let parts: Vec<Vec<Unit>> = SPELLED.iter().flat_map(|(raw, text)| [vec![*raw], units(text)]).chain([vec![b'a' as Unit]]).collect();
    let mut entries: Vec<Vec<Unit>> = vec![Vec::new()];
    for from in [0, 1, 8] {
        for i in from..entries.len() {
            entries.extend(parts.iter().map(|part| [&entries[i][..], part].concat()).collect::<Vec<_>>());
        }
    }
    assert_eq!(entries.len(), 1 + 7 + 49 + 343);
    let known: Vec<_> = entries.iter().map(|units| (crate::env_path::dedup_key(Path::new(&os(units))), identity(units))).collect();
    let mut spelled = 0;
    for (i, a) in known.iter().enumerate() {
        for (j, b) in known.iter().enumerate() {
            assert_eq!(a.0 == b.0, a.1 == b.1, "{:?} and {:?}", os(&entries[i]), os(&entries[j]));
            spelled += usize::from(SPELLED.iter().any(|(raw, text)| entries[i] == [*raw] && entries[j] == units(text)));
        }
    }
    assert_eq!(spelled, 3, "each unit met its own spelled out escape");
}

//! I32: `resolve()` against the stated rule, with PATH and the home folder set per case; this binary has a single test, so setting the environment races nothing. On Windows resolve reads (never writes) the real registry PATH values.
mod common;

use std::fs;
use std::path::Path;

use ely::env_path::resolve;
use proptest::collection::vec;
use proptest::prelude::*;
use proptest::sample::select;
use proptest::test_runner::{Config, TestRunner};

use common::workdir;

#[cfg(windows)]
const USER_DIRS: &[&str] = &[r".local\bin", r".cargo\bin", r".volta\bin", r".bun\bin"];
#[cfg(unix)]
const USER_DIRS: &[&str] = &[".local/bin", ".cargo/bin", ".npm-global/bin", ".volta/bin", ".asdf/shims", ".mise/shims", ".fnm/current/bin", ".bun/bin", ".opencode/bin", "bin"];

/// One PATH entry as I32 counts it: trailing separators dropped except a root's, ASCII case ignored on Windows and macOS, `/` and `\` alike on Windows.
fn key(s: &str) -> String {
    let (s, sep) = if cfg!(windows) { (s.replace('/', "\\"), '\\') } else { (s.to_owned(), '/') };
    let t = s.trim_end_matches(sep);
    let t = if t.len() < s.len() && (t.is_empty() || (cfg!(windows) && t.ends_with(':'))) { format!("{t}{sep}") } else { t.to_owned() };
    if cfg!(any(windows, target_os = "macos")) { t.to_ascii_lowercase() } else { t }
}

/// Spellings of folders under `root`, some existing and some not, plus empty, relative, root and drive-relative entries.
fn entry(root: &Path) -> impl Strategy<Value = String> {
    let sep = std::path::MAIN_SEPARATOR;
    let bases: Vec<String> = ["Alpha", "beta", "missing"].iter().map(|n| root.join(n).display().to_string()).collect();
    let spell = (select(bases), 0..4usize).prop_map(move |(b, how)| match how {
        0 => b,
        1 => format!("{b}{sep}"),
        2 => b.to_uppercase(),
        _ => b.replace('\\', "/"),
    });
    let roots: Vec<String> = if cfg!(windows) { ["C:", r"C:\", "c:/", r"\"].map(str::to_owned).to_vec() } else { ["/", "//"].map(str::to_owned).to_vec() };
    prop_oneof![6 => spell, 1 => Just(String::new()), 1 => Just(".".to_owned()), 1 => select(roots)]
}

#[derive(Debug, Clone)]
struct Case {
    entries: Vec<String>,
    created: Vec<bool>,
    keep: bool,
}

fn check(home: &Path, case: &Case) -> Result<(), TestCaseError> {
    for (rel, made) in USER_DIRS.iter().zip(&case.created) {
        let dir = home.join(rel);
        if *made {
            fs::create_dir_all(&dir).unwrap();
        } else if dir.exists() {
            fs::remove_dir(&dir).unwrap();
        }
    }
    let path = std::env::join_paths(&case.entries).unwrap();
    // SAFETY: this binary runs one test on one thread, so nothing reads the environment meanwhile.
    unsafe {
        std::env::set_var("PATH", &path);
        if case.keep {
            std::env::set_var("ELY_KEEP_PATH", "1");
        } else {
            std::env::remove_var("ELY_KEEP_PATH");
        }
    }
    let resolved = resolve(home, &home.join("data"));
    if case.keep {
        prop_assert_eq!(&resolved.path, &path, "ELY_KEEP_PATH keeps PATH as it is");
        return Ok(());
    }
    let got: Vec<String> = std::env::split_paths(&resolved.path).map(|p| p.display().to_string()).collect();
    prop_assert_eq!(resolved.entries, got.len());
    let mut want: Vec<&String> = Vec::new();
    for e in case.entries.iter().filter(|e| !e.is_empty()) {
        if !want.iter().any(|w| key(w) == key(e)) {
            want.push(e);
        }
    }
    prop_assert!(got.len() >= want.len() && got.iter().zip(&want).all(|(g, w)| g == *w), "PATH {:?} must lead with its first occurrences {:?}, got {:?}", case.entries, want, got);
    let keys: Vec<String> = got.iter().map(|g| key(g)).collect();
    for (i, k) in keys.iter().enumerate() {
        prop_assert!(!keys[..i].contains(k), "{} appears twice in {:?}", k, got);
    }
    for added in &got[want.len()..] {
        prop_assert!(Path::new(added).is_dir(), "added entry {} is not a folder", added);
    }
    for (rel, made) in USER_DIRS.iter().zip(&case.created) {
        let dir = key(&home.join(rel).display().to_string());
        prop_assert_eq!(keys.contains(&dir), *made, "{} created {}: {:?}", rel, made, got);
    }
    Ok(())
}

/// I32: for any PATH (repeated spellings, empty and relative entries) and any set of existing user CLI folders, resolve keeps each entry's first occurrence in place, adds only existing folders, never twice, includes exactly the user CLI folders that exist, and ELY_KEEP_PATH keeps PATH as it is.
#[test]
fn i32_resolve_keeps_first_occurrences_and_adds_existing_user_folders_once() {
    let root = workdir("env-path-props");
    let home = root.join("home");
    for name in ["Alpha", "beta"] {
        fs::create_dir_all(root.join(name)).unwrap();
    }
    #[cfg(unix)]
    {
        fs::create_dir_all(&home).unwrap();
        // SAFETY: as below; the login shell resolve starts reads this home's profile, never the user's.
        unsafe {
            std::env::set_var("HOME", &home);
            std::env::set_var("SHELL", "/bin/sh");
            for name in ["ZDOTDIR", "BASH_ENV", "ENV"] {
                std::env::remove_var(name);
            }
        }
    }
    let original = std::env::var_os("PATH");
    let cases = (vec(entry(&root), 0..8), vec(any::<bool>(), USER_DIRS.len()), prop::bool::weighted(0.15)).prop_map(|(entries, created, keep)| Case { entries, created, keep });
    let mut runner = TestRunner::new(Config { cases: 48, failure_persistence: None, max_shrink_iters: 64, ..Config::default() });
    let result = runner.run(&cases, |case| check(&home, &case));
    // SAFETY: as above.
    unsafe {
        match original {
            Some(p) => std::env::set_var("PATH", p),
            None => std::env::remove_var("PATH"),
        }
        std::env::remove_var("ELY_KEEP_PATH");
    }
    result.unwrap();
    fs::remove_dir_all(&root).unwrap();
}

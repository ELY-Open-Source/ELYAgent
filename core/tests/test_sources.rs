//! I72: rules Core's own tests keep, read from their sources, since breaking one shows only now and then or outside the repository.

use std::fs;
use std::path::{Path, PathBuf};

fn sources(dir: &Path, into: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            sources(&path, into);
        } else if path.extension().is_some_and(|e| e == "rs") && !path.ends_with("test_sources.rs") {
            into.push(path);
        }
    }
}

/// The name a call's first argument starts with: `&dir.join("x")` gives `dir`.
fn subject(after: &str) -> &str {
    let after = after.trim_start_matches(['&', '(']);
    after.split(|c: char| !(c.is_alphanumeric() || c == '_')).next().unwrap_or_default()
}

/// Whether a cleanup's error is dealt with, `left` and `right` being its line before and after `remove_dir_all(`: only when the call itself is followed at once by `.unwrap()`, `.expect(`, or, its result not given to `_`, by `.map_err(` or `.with_context(`, or stands right behind `match ` or `Err(e) = `.
fn handled(left: &str, right: &str) -> bool {
    let mut depth = 1;
    let end = right.find(|c| {
        depth += i32::from(c == '(') - i32::from(c == ')');
        depth == 0
    });
    let after = end.map_or("", |at| &right[at + 1..]);
    let before = left.trim_end_matches("fs::").trim_end_matches("std::");
    [".unwrap()", ".expect("].iter().any(|way| after.starts_with(way))
        || !left.contains("let _ =") && [".map_err(", ".with_context("].iter().any(|way| after.starts_with(way))
        || ["match ", "Err(e) = "].iter().any(|way| before.ends_with(way))
}

/// Whether a line writes out an octal mode, `0o` with its digits grouped by `_` or not, that has an executable bit.
fn executable(line: &str) -> bool {
    line.split("0o").skip(1).any(|mode| {
        let digits: String = mode.chars().take_while(|c| c.is_digit(8) || *c == '_').filter(|c| *c != '_').collect();
        u32::from_str_radix(&digits, 8).is_ok_and(|mode| mode & 0o111 != 0)
    })
}

/// Why a line breaks a rule, given those before it in its file.
fn broken(file: &str, before: &[&str], line: &str) -> Option<&'static str> {
    let line = line.trim_start();
    if line.starts_with("//") {
        return None;
    }
    // A folder that only has to exist may be the system's; nothing is written there.
    if line.contains("temp_dir()") && !(["tests.rs", "props.rs"].iter().any(|f| file.ends_with(&format!("src/automations/{f}"))) && ["dir: std::env::temp_dir(),", "\"dir\": std::env::temp_dir(),"].iter().any(|value| line.contains(value))) {
        return Some("uses the system's temporary folder; take repo_tmp or common::workdir");
    }
    if let Some((left, right)) = line.split_once("remove_dir_all(") {
        let in_drop = before.iter().rev().take(4).any(|l| l.contains("fn drop("));
        if !handled(left, right) && !in_drop {
            return Some("drops the error of a cleanup");
        }
    }
    if let Some((_, right)) = line.split_once("set_permissions(")
        && executable(right)
    {
        let file = right.split(',').next().unwrap_or_default().trim_start_matches('&');
        // The mode of a text file is only looked at, never run.
        let wrote = |l: &&str| !file.contains(".txt\"") && l.split_once("fs::write(").is_some_and(|(_, r)| r.trim_start_matches('&').strip_prefix(file).is_some_and(|rest| rest.starts_with(',')) && !subject(r).is_empty());
        if before.iter().rev().take(4).any(wrote) {
            return Some("writes an executable in the test process; take write_script or common::write_exec");
        }
    }
    None
}

/// I72: a source line that makes a file just written there executable (B022), uses the system's temporary folder (B088) or removes a folder without dealing with the error (B089) is reported; `executable`, `broken` and `handled` say which ways of writing it they know.
#[test]
fn i72_tests_write_in_the_repository_and_clean_up_or_fail() {
    let broke = [
        (vec![], "let dir = std::env::temp_dir().join(\"x\");"),
        (vec![], "let new = New { dir: std::env::temp_dir(), agent };"),
        (vec![], "        dir: std::env::temp_dir(),"),
        (vec![], "let _ = std::fs::remove_dir_all(&dir);"),
        (vec![], "fs::remove_dir_all(&dir).ok();"),
        (vec![], "drop(fs::remove_dir_all(&dir));"),
        (vec![], "fs::remove_dir_all(&dir).unwrap_or_default();"),
        (vec![], "if fs::remove_dir_all(&dir).is_ok() {"),
        (vec![], "let _ = fs::remove_dir_all(dirs.pop().unwrap());"),
        (vec![], "let _ = fs::remove_dir_all(&dir).map_err(|e| e.to_string());"),
        (vec!["fs::write(&agent, body).unwrap();"], "fs::set_permissions(&agent, fs::Permissions::from_mode(0o755)).unwrap();"),
        (vec!["std::fs::write(&p, body).unwrap();", "use std::os::unix::fs::PermissionsExt;"], "std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();"),
        (vec!["fs::write(&tool, body).unwrap();"], "fs::set_permissions(&tool, fs::Permissions::from_mode(0o750)).unwrap();"),
        (vec!["fs::write(&tool, body).unwrap();"], "fs::set_permissions(&tool, fs::Permissions::from_mode(0o111)).unwrap();"),
        (vec!["fs::write(&tool, body).unwrap();"], "fs::set_permissions(&tool, fs::Permissions::from_mode(0o6_55)).unwrap();"),
    ];
    for (before, line) in broke {
        assert!(broken("tests/a.rs", &before, line).is_some(), "not seen: {line}");
    }
    let mut files = Vec::new();
    for dir in ["src", "tests", "examples"] {
        sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join(dir), &mut files);
    }
    let (mut found, mut cleanups) = (Vec::new(), 0);
    for file in &files {
        let text = fs::read_to_string(file).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        for (n, line) in lines.iter().enumerate() {
            cleanups += usize::from(line.contains("remove_dir_all("));
            if let Some(why) = broken(&file.to_string_lossy().replace('\\', "/"), &lines[..n], line) {
                found.push(format!("{}:{} {why}", file.file_name().unwrap().to_string_lossy(), n + 1));
            }
        }
    }
    assert!(files.len() > 100 && cleanups > 200, "read {} files with {cleanups} cleanups", files.len());
    assert!(found.is_empty(), "{found:#?}");
}

/// I24 (B736): clippy is told to refuse every way to start a process but `src/start.rs`, in the library with its unit tests and in the binary.
#[test]
fn i24_clippy_refuses_processes_started_past_start() {
    let read = |file: &str| fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(file)).unwrap();
    let refused = read("clippy.toml");
    for path in ["std", "tokio"].iter().flat_map(|of| ["spawn", "output", "status"].map(|way| format!("{{ path = \"{of}::process::Command::{way}\""))) {
        assert!(refused.lines().any(|l| l.trim_start().starts_with(&path)), "{path}");
    }
    for file in ["src/lib.rs", "src/main.rs"] {
        assert_eq!(read(file).lines().next(), Some("#![deny(clippy::disallowed_methods)]"), "{file}");
    }
}

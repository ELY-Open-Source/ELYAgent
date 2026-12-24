//! I32: where an agent is looked up; this binary has a single test, since it changes the working directory.
mod common;

use std::ffi::OsString;
use std::fs;
use std::collections::BTreeSet;
use std::path::PathBuf;

/// The working directory, a folder on PATH with the agent and one without.
const PLACES: [&str; 3] = ["cwd", "with", "without"];

/// I32 (B399), exhaustive over PATHs of up to 3 entries: a bare name is found in the first entry that has it, and never on a PATH that names no folder, not even in the working directory; whether an empty entry beside a folder means the working directory is the system's own, the same throughout.
#[test]
fn i32_a_path_naming_no_folder_finds_no_agent() {
    let root = common::workdir("which");
    let name = if cfg!(windows) { "agent-x.cmd" } else { "agent-x" };
    for place in PLACES {
        fs::create_dir(root.join(place)).unwrap();
    }
    for place in ["cwd", "with"] {
        common::write_exec(&root.join(place).join(name), if cfg!(windows) { "@exit /b 0\r\n" } else { "#!/bin/sh\n" });
    }
    let before = std::env::current_dir().unwrap();
    std::env::set_current_dir(root.join("cwd")).unwrap();
    let entries = [OsString::new(), root.join("with").into_os_string(), root.join("without").into_os_string()];
    let found = ["cwd", "with"].map(|place| fs::canonicalize(root.join(place).join(name)).unwrap());
    let mut got_by: Vec<(Vec<usize>, OsString, Option<PathBuf>)> = Vec::new();
    for n in 0..=3u32 {
        for pick in 0..3usize.pow(n) {
            let path: Vec<usize> = (0..n).map(|i| pick / 3usize.pow(i) % 3).collect();
            let joined = std::env::join_paths(path.iter().map(|&i| &entries[i])).unwrap();
            let got = ely::agents::which("agent-x", &joined).ok().map(|p| fs::canonicalize(p).unwrap());
            got_by.push((path, joined, got));
        }
    }
    std::env::set_current_dir(before).unwrap();
    fs::remove_dir_all(&root).unwrap();
    // An empty list and a list of one empty entry are one PATH.
    assert_eq!((got_by.len(), got_by.iter().map(|(_, joined, _)| joined).collect::<BTreeSet<_>>().len()), (40, 39));
    let here = got_by.iter().any(|(path, _, got)| *path == [0, 2] && got.is_some());
    for (path, joined, got) in got_by {
        let want = path.iter().any(|&i| i != 0).then(|| path.iter().find(|&&i| i == 1 || i == 0 && here)).flatten().map(|&i| &found[i]);
        assert_eq!(got.as_ref(), want, "{joined:?}, an empty entry means the working directory: {here}");
    }
}

//! T139a review (T117): FIFO ignore files that git or the walker would read, in a process of their own since they set the global git config.
#![cfg(unix)]

mod common;

use std::fs;
use std::process::Command;
use std::time::{Duration, Instant};

use common::workdir;

fn sh(dir: &std::path::Path, line: &str) {
    let out = Command::new("sh").arg("-c").arg(line).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "{line}: {}", String::from_utf8_lossy(&out.stderr));
}

/// The walker's global excludes file is checked when a repository's own config points git elsewhere, and a FIFO .gitignore in a subfolder ends `git ls-files` within its limit with an error.
#[test]
fn fifo_ignore_files_fail_the_listing_instead_of_holding_it() {
    let dir = workdir("fifo-ignores");
    let repo = dir.join("repo");
    fs::create_dir_all(repo.join("sub")).unwrap();
    sh(&dir, "mkfifo walker.ignore && printf '[core]\\n\\texcludesFile = %s/walker.ignore\\n' \"$PWD\" > global.config");
    unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", dir.join("global.config")) };
    unsafe { std::env::set_var("GIT_CONFIG_NOSYSTEM", "1") };
    sh(&repo, "git init -q && git config core.excludesFile local.ignore && touch local.ignore a.txt && git add a.txt && git -c user.name=t -c user.email=t@t commit -qm a");
    let walker = ely::files::tree(&repo, None, None);
    fs::remove_file(dir.join("walker.ignore")).unwrap();
    let plain = ely::files::tree(&repo, None, None).map(|e| e.len());
    sh(&repo, "mkfifo sub/.gitignore && touch sub/b.txt");
    let base = String::from_utf8(ely::start::output(Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&repo)).unwrap().stdout).unwrap();
    let t0 = Instant::now();
    let held = ely::files::tree(&repo, Some(base.trim()), None);
    let took = t0.elapsed();
    fs::remove_dir_all(&dir).unwrap();

    assert!(matches!(&walker, Err(e) if e.to_string().contains("walker.ignore")), "the walker's own global file is checked: {walker:?}");
    assert!(plain.is_ok(), "{plain:?}");
    assert!(matches!(&held, Err(e) if e.to_string().contains("did not finish")), "{held:?}");
    assert!(took < Duration::from_secs(45), "git is ended at its limit: {took:?}");
}

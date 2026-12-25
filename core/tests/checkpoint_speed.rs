mod common;

use std::fs;
use std::path::Path;
use std::process::Command;

use ely::checkpoint::Spot;
use common::workdir;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

/// How many times the clean filter ran while taking checkpoint `name`, read from the git trace.
fn hashed(spot: &Spot, trace: &Path, name: &str) -> usize {
    let runs = || fs::read_to_string(trace).unwrap_or_default().matches("run_command: 'sleep 2").count();
    let before = runs();
    spot.take(name).unwrap();
    runs() - before
}

/// T150 (A95): the session's private index is kept between checkpoints, so an unchanged file is not hashed again (the global clean filter `slow` of `slow.gitconfig` runs once per hash); a leftover lock is removed and an unreadable index is rebuilt.
#[test]
fn a_checkpoint_hashes_only_files_changed_since_the_last() {
    let root = std::path::PathBuf::from(workdir("checkpoint-speed").to_str().unwrap().trim_start_matches(r"\\?\"));
    let trace = root.join("trace.log");
    unsafe {
        std::env::set_var("GIT_CONFIG_GLOBAL", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/slow.gitconfig"));
        std::env::set_var("GIT_TRACE", &trace);
    }
    let (dir, home) = (root.join("repo"), root.join("home"));
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir_all(&home).unwrap();
    git(&dir, &["init", "-q"]);
    fs::write(dir.join(".gitattributes"), "*.slow filter=slow\n").unwrap();
    fs::write(dir.join("big.slow"), "big\n").unwrap();
    fs::write(dir.join("a.txt"), "committed").unwrap();
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "init"]);
    let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
    let first = hashed(&spot, &trace, "1");
    fs::write(dir.join("a.txt"), "a\n").unwrap();
    let second = hashed(&spot, &trace, "2");
    fs::write(home.join("checkpoint.2.index.lock"), "").unwrap();
    let locked = hashed(&spot, &trace, "3");
    fs::write(home.join("checkpoint.2.index"), "not an index").unwrap();
    let rebuilt = hashed(&spot, &trace, "4");
    let kept = git(&dir, &["show", "refs/ely/s/4:big.slow"]);
    // A file changed before every one of these.
    let edits: Vec<(usize, String)> = (5..9).map(|n| {
        fs::write(dir.join("a.txt"), format!("edit {n}")).unwrap();
        let count = hashed(&spot, &trace, &n.to_string());
        (count, git(&dir, &["show", &format!("refs/ely/s/{n}:a.txt")]))
    }).collect();
    let left: Vec<String> = fs::read_dir(&home).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((first, second, locked, rebuilt), (1, 0, 0, 1), "big.slow is hashed by the first checkpoint and after the rebuild only");
    assert_eq!(edits, (5..9).map(|n| (0, format!("edit {n}"))).collect::<Vec<_>>(), "B750: a.txt edited again and again costs big.slow no hash");
    assert_eq!(kept, "big\n", "the checkpoint holds the file as the filter gives it");
    assert_eq!(left, ["checkpoint.2.index"]);
}

//! I24: every way Core starts git, on a machine without it.
use std::ffi::OsStr;
use std::path::Path;
use std::process::Command;

use super::FilesError;
use super::git::{base, diff, new_file, run, run_env, run_input, run_input_env, run_user, tree_diff, untracked, work_tree};

/// I24 (B603): with no git on PATH, a call that runs git fails as git not installed, not as a failed git.
#[test]
fn i24_a_missing_git_is_told_apart_from_a_failing_one() {
    let root = crate::repo_tmp("files-no-git");
    let (repo, none) = (root.join("repo"), root.join("none"));
    std::fs::create_dir(&repo).unwrap();
    std::fs::create_dir(&none).unwrap();
    std::fs::write(repo.join("new.txt"), "new\n").unwrap();
    for args in [&["init", "-q", "-b", "main"][..], &["config", "user.name", "ely"], &["config", "user.email", "ely@test"], &["config", "commit.gpgSign", "false"], &["config", "core.hooksPath", "no-hooks"], &["commit", "-q", "--allow-empty", "-m", "base"]] {
        assert!(crate::start::output(Command::new("git").arg("-C").arg(&repo).args(args)).unwrap().status.success(), "{args:?}");
    }
    let mut said = Vec::new();
    for path in [none.into_os_string(), std::env::var_os("PATH").unwrap()] {
        let out = crate::start::output(Command::new(std::env::current_exe().unwrap()).args(["--exact", "files::spawns::asks_git", "--ignored", "--nocapture"]).env("PATH", path).env("ELY_ASKS_GIT", &repo)).unwrap();
        said.push((out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))));
    }
    std::fs::remove_dir_all(&root).unwrap();
    for ((ok, said), want) in said.iter().zip(["no git: 10 of 10, repositories 0", "no git: 0 of 10, repositories 2"]) {
        assert!(*ok && said.contains(want), "want {want}: {said}");
    }
}

#[test]
#[ignore = "run by i24_a_missing_git_is_told_apart_from_a_failing_one"]
fn asks_git() {
    let repo = crate::session::canonical(Path::new(&std::env::var_os("ELY_ASKS_GIT").expect("ELY_ASKS_GIT"))).unwrap();
    let (dir, env): (&Path, [(&str, &OsStr); 1]) = (&repo, [("ELY", OsStr::new("1"))]);
    let asked: [(&str, Result<(), FilesError>); 10] = [
        ("run", run(dir, ["status"], &[0]).map(drop)),
        ("run_env", run_env(dir, ["status"], &[0], &env).map(drop)),
        ("run_input", run_input(dir, &["hash-object", "--stdin"], b"x").map(drop)),
        ("run_input_env", run_input_env(dir, &["hash-object", "--stdin"], &[0], &env, b"x").map(drop)),
        ("run_user", run_user(dir, &["status"], &env).map(drop)),
        ("untracked", untracked(dir).map(drop)),
        ("tree_diff", tree_diff(dir, &["HEAD"]).map(drop)),
        ("new_file", new_file(dir, OsStr::new("new.txt")).map(drop)),
        ("diff", diff(dir, Some("HEAD")).map(drop)),
        ("session.git", crate::git::run(dir, None, crate::protocol::GitAction::Commit { message: "m".into(), branch: "main".into() }).map(drop)),
    ];
    for (what, got) in &asked {
        assert!(matches!(got, Ok(()) | Err(FilesError::NoGit)), "{what}: {got:?}");
    }
    let found = [work_tree(dir).unwrap().is_some(), base(dir).unwrap().is_some()];
    println!("no git: {} of {}, repositories {}", asked.iter().filter(|(_, got)| got.is_err()).count(), asked.len(), found.iter().filter(|f| **f).count());
}

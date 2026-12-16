//! The session folder's branch, commits and pull request, through the `git` and `gh` command lines.

use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

use serde::Deserialize;
use tracing::{error, info, warn};

use crate::files::{self, FilesError, LOCAL_ENV};
use crate::protocol::{GitAction, GitState, Pr, PrState};

fn git<S: AsRef<str>>(dir: &Path, args: &[S]) -> Result<String, FilesError> {
    files::run_env(dir, args.iter().map(|a| a.as_ref()), &[0], &[("GIT_TERMINAL_PROMPT", OsStr::new("0"))]).map(|out| String::from_utf8_lossy(&out).into_owned())
}

/// Runs the action in `dir`, leaving out `exclude` (Core's data directory relative to `dir`), then reads the state; None when a write succeeded but the state could not be read again.
pub fn run(dir: &Path, exclude: Option<&str>, action: GitAction) -> Result<Option<GitState>, FilesError> {
    if files::base(dir)?.is_none() {
        return Err(FilesError::NoGit);
    }
    let spec: Vec<String> = std::iter::once(".".to_owned()).chain(exclude.map(|p| format!(":(exclude,literal){p}"))).collect();
    if matches!(action, GitAction::Status) {
        return read(dir, &spec).map(Some);
    }
    write(dir, &spec, action)?;
    match read(dir, &spec) {
        Ok(st) => Ok(Some(st)),
        Err(e) => {
            error!(dir = %dir.display(), error = %e, "the write succeeded but the state could not be read again");
            Ok(None)
        }
    }
}

fn write(dir: &Path, spec: &[String], action: GitAction) -> Result<(), FilesError> {
    let with = |args: &[&str]| -> Vec<String> { args.iter().map(|a| (*a).to_owned()).chain(std::iter::once("--".to_owned())).chain(spec.iter().cloned()).collect() };
    match action {
        GitAction::Status => {}
        GitAction::Commit { message } => {
            let message = message.trim();
            if message.is_empty() {
                return Err(FilesError::Git("a commit message is required".to_owned()));
            }
            git(dir, &with(&["add", "-A"]))?;
            git(dir, &with(&["commit", "-m", message]))?;
            info!(dir = %dir.display(), "committed");
        }
        GitAction::Push => {
            let branch = branch(dir)?;
            let source = format!("refs/heads/{branch}");
            match upstream(dir, &branch)? {
                Some((remote, merge)) => git(dir, &["push", &remote, &format!("{source}:{merge}")])?,
                None => git(dir, &["push", "-u", "origin", &format!("{source}:{source}")])?,
            };
            info!(dir = %dir.display(), %branch, "pushed");
        }
        GitAction::Pr { title, body } => {
            let title = title.trim();
            if title.is_empty() {
                return Err(FilesError::Git("a pull request title is required".to_owned()));
            }
            let branch = branch(dir)?;
            let st = read_counts(dir, spec)?;
            if st.branch.as_deref() != Some(branch.as_str()) || st.upstream.is_none() || st.ahead > 0 {
                return Err(FilesError::Git(format!("push {branch} before creating a pull request")));
            }
            gh(dir, &["pr", "create", "--head", &branch, "--title", title, "--body", &body])?;
            info!(dir = %dir.display(), %branch, "pull request created");
        }
    }
    Ok(())
}

/// The checked-out branch's name, read once so every later step names it rather than HEAD.
fn branch(dir: &Path) -> Result<String, FilesError> {
    let out = files::run_env(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"], &[0, 1], &[])?;
    let name = String::from_utf8_lossy(&out).trim().to_owned();
    if name.is_empty() {
        return Err(FilesError::Git("HEAD is detached; check out a branch first".to_owned()));
    }
    Ok(name)
}

/// The remote and remote branch `branch` tracks, None when it tracks nothing or a local branch (remote `.`).
fn upstream(dir: &Path, branch: &str) -> Result<Option<(String, String)>, FilesError> {
    let get = |key: String| -> Result<String, FilesError> { files::run_env(dir, ["config", "--get", key.as_str()], &[0, 1], &[]).map(|o| String::from_utf8_lossy(&o).trim().to_owned()) };
    let (remote, merge) = (get(format!("branch.{branch}.remote"))?, get(format!("branch.{branch}.merge"))?);
    Ok((!remote.is_empty() && remote != "." && !merge.is_empty()).then_some((remote, merge)))
}

fn read(dir: &Path, spec: &[String]) -> Result<GitState, FilesError> {
    let mut st = read_counts(dir, spec)?;
    if let Some(branch) = st.branch.clone() {
        match pull_request(dir, &branch) {
            Ok(pr) => st.pr = pr,
            Err(e) => {
                warn!(dir = %dir.display(), error = %e, "pull request unknown");
                st.pr_error = Some(e.to_string());
            }
        }
    }
    Ok(st)
}

/// The branch and counts under `spec`; an upstream that is a local branch or that git no longer compares against (deleted on the remote) counts as none.
fn read_counts(dir: &Path, spec: &[String]) -> Result<GitState, FilesError> {
    let args: Vec<&str> = ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--"].into_iter().chain(spec.iter().map(String::as_str)).collect();
    let out = git(dir, &args)?;
    let mut st = GitState { branch: None, upstream: None, ahead: 0, changed: 0, pr: None, pr_error: None };
    let mut compared = false;
    for line in out.lines() {
        if let Some(head) = line.strip_prefix("# branch.head ") {
            st.branch = (head != "(detached)").then(|| head.to_owned());
        } else if let Some(up) = line.strip_prefix("# branch.upstream ") {
            st.upstream = Some(up.to_owned());
        } else if let Some(ab) = line.strip_prefix("# branch.ab +") {
            compared = true;
            st.ahead = ab.split(' ').next().and_then(|n| n.parse().ok()).ok_or_else(|| FilesError::Git(format!("unreadable branch.ab line: {line}")))?;
        } else if !line.starts_with('#') && !line.is_empty() {
            st.changed += 1;
        }
    }
    let published = match &st.branch {
        Some(b) if st.upstream.is_some() => upstream(dir, b)?.is_some(),
        _ => false,
    };
    if st.upstream.is_some() && (!compared || !published) {
        info!(dir = %dir.display(), upstream = ?st.upstream, compared, "the upstream is gone or local; the branch counts as unpublished");
        st.upstream = None;
        st.ahead = 0;
    }
    Ok(st)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct View {
    number: u64,
    state: String,
    is_draft: bool,
    url: String,
}

/// The pull request whose head is `branch`, None when gh finds none.
fn pull_request(dir: &Path, branch: &str) -> Result<Option<Pr>, FilesError> {
    let out = match gh(dir, &["pr", "view", branch, "--json", "number,state,isDraft,url"]) {
        Err(FilesError::Git(m)) if m.contains("no pull requests found") => return Ok(None),
        other => other?,
    };
    let v: View = serde_json::from_str(&out).map_err(|e| FilesError::Git(format!("gh pr view answered {out:?}: {e}")))?;
    let state = match (v.state.as_str(), v.is_draft) {
        ("OPEN", true) => PrState::Draft,
        ("OPEN", false) => PrState::Open,
        ("MERGED", _) => PrState::Merged,
        ("CLOSED", _) => PrState::Closed,
        (other, _) => return Err(FilesError::Git(format!("gh pr view gave the unknown state {other}"))),
    };
    Ok(Some(Pr { number: v.number, state, url: v.url }))
}

/// Runs gh in `dir` without prompts and returns its stdout; a failed run is an error carrying stderr.
fn gh(dir: &Path, args: &[&str]) -> Result<String, FilesError> {
    let mut cmd = Command::new("gh");
    cmd.current_dir(dir).args(args).stdin(Stdio::null()).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1").env("NO_COLOR", "1").env("GIT_TERMINAL_PROMPT", "0");
    for name in LOCAL_ENV {
        cmd.env_remove(name);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let line = args.join(" ");
    let out = cmd.output().map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => FilesError::Git("gh is not installed".to_owned()),
        _ => FilesError::Git(format!("run gh {line}: {e}")),
    })?;
    if !out.status.success() {
        return Err(FilesError::Git(format!("gh {line} exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::session::canonical;

    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = files::git_env(dir, args, &[]).unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[test]
    fn commit_and_push_stay_in_the_session_folder_and_its_branch() {
        let root = canonical(&crate::repo_tmp("git-act")).unwrap();
        let (remote, repo) = (root.join("remote.git"), root.join("repo"));
        let app = repo.join("app");
        let act = |action| run(&app, Some("data"), action).map(|st| st.expect("state read after the action"));
        fs::create_dir_all(&remote).unwrap();
        fs::create_dir_all(app.join("data")).unwrap();
        sh(&remote, &["init", "-q", "--bare", "-b", "trunk"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"], ["core.autocrlf", "false"], ["push.default", "matching"]] {
            sh(&repo, &["config", kv[0], kv[1]]);
        }
        fs::write(repo.join("top.txt"), "one\n").unwrap();
        sh(&repo, &["add", "top.txt"]);
        sh(&repo, &["commit", "-q", "-m", "base"]);
        fs::write(repo.join("top.txt"), "two\n").unwrap();
        sh(&repo, &["add", "top.txt"]);
        fs::write(app.join("a.txt"), "a\n").unwrap();
        fs::write(app.join("data/core.json"), "{\"token\":\"secret\"}\n").unwrap();

        let st = act(GitAction::Status).unwrap();
        assert_eq!((st.branch.as_deref(), st.upstream.as_deref(), st.ahead, st.changed), (Some("main"), None, 0, 1), "Core's data directory is not counted");
        assert!(matches!(act(GitAction::Commit { message: " ".to_owned() }), Err(FilesError::Git(_))));

        let st = act(GitAction::Commit { message: "add a".to_owned() }).unwrap();
        assert_eq!(st.changed, 0);
        assert_eq!(sh(&repo, &["show", "--name-only", "--format=%s", "HEAD"]).trim(), "add a\n\napp/a.txt");
        assert_eq!(sh(&repo, &["status", "--porcelain", "--untracked-files=all"]).trim(), "M  top.txt\n?? app/data/core.json", "staged changes outside the folder and Core's data stay out");

        sh(&repo, &["remote", "add", "origin", &remote.to_string_lossy()]);
        let st = act(GitAction::Push).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead), (Some("origin/main"), 0));
        sh(&repo, &["push", "-q", "origin", "main:other"]);
        sh(&repo, &["branch", "-q", "other", "origin/other"]);
        sh(&repo, &["commit", "-q", "--allow-empty", "-m", "local other"]);
        sh(&repo, &["update-ref", "refs/heads/other", "HEAD"]);
        sh(&repo, &["reset", "-q", "--soft", "HEAD~1"]);
        fs::write(app.join("b.txt"), "b\n").unwrap();
        let st = act(GitAction::Commit { message: "add b".to_owned() }).unwrap();
        assert_eq!((st.ahead, st.changed), (1, 0));
        assert!(matches!(act(GitAction::Pr { title: "b".to_owned(), body: String::new() }), Err(FilesError::Git(m)) if m.contains("push main")), "no PR before the commit is pushed");
        let st = act(GitAction::Push).unwrap();
        assert_eq!(st.ahead, 0);
        assert_eq!(sh(&remote, &["log", "-1", "--format=%s", "main"]).trim(), "add b");
        assert_eq!(sh(&remote, &["log", "-1", "--format=%s", "other"]).trim(), "add a", "push.default=matching does not push other branches");

        sh(&repo, &["push", "-q", "origin", "--delete", "main"]);
        sh(&repo, &["fetch", "-q", "--prune", "origin"]);
        let st = act(GitAction::Status).unwrap();
        assert_eq!(st.upstream, None, "a deleted upstream counts as unpublished");
        let st = act(GitAction::Push).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead), (Some("origin/main"), 0));

        sh(&repo, &["checkout", "-q", "-b", "feature", "--track", "main"]);
        fs::write(app.join("c.txt"), "c\n").unwrap();
        let st = act(GitAction::Commit { message: "add c".to_owned() }).unwrap();
        assert_eq!((st.branch.as_deref(), st.upstream.as_deref(), st.ahead), (Some("feature"), None, 0), "a branch tracking a local branch is unpublished");
        assert!(matches!(act(GitAction::Pr { title: "c".to_owned(), body: String::new() }), Err(FilesError::Git(m)) if m.contains("push feature")));
        let main = sh(&repo, &["rev-parse", "main"]);
        let st = act(GitAction::Push).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead), (Some("origin/feature"), 0));
        assert_eq!(sh(&repo, &["rev-parse", "main"]), main, "the local main the branch tracked is not moved");
        assert_eq!(sh(&remote, &["log", "-1", "--format=%s", "feature"]).trim(), "add c");
        sh(&repo, &["checkout", "-q", "--detach"]);
        assert!(matches!(act(GitAction::Push), Err(FilesError::Git(m)) if m.contains("detached")));
        fs::remove_dir_all(&root).unwrap();
    }
}

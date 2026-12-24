//! The session folder's branch, commits and pull request, through the `git` and `gh` command lines.

use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

use serde::Deserialize;
use tracing::{error, info, warn};

use crate::files::{self, FilesError, LOCAL_ENV};
use crate::protocol::{GitAction, GitState, Pr, PrState};

fn git<S: AsRef<str>>(dir: &Path, args: &[S]) -> Result<(), FilesError> {
    files::run_user(dir, &args.iter().map(|a| a.as_ref()).collect::<Vec<_>>(), &[("GIT_TERMINAL_PROMPT", OsStr::new("0"))]).map(drop)
}

/// Runs the action in `dir`, leaving out `exclude` (Core's data directory relative to `dir`), then reads the state; None when a write succeeded but the state could not be read again, the folder no longer resolving to itself included. A session folder that no longer resolves to itself is refused.
pub fn run(dir: &Path, exclude: Option<&str>, action: GitAction) -> Result<Option<GitState>, FilesError> {
    if matches!(action, GitAction::Status) {
        return files::pinned(dir, || act(dir, exclude, action));
    }
    files::pinned(dir, || Ok(()))?;
    act(dir, exclude, action)
}

fn act(dir: &Path, exclude: Option<&str>, action: GitAction) -> Result<Option<GitState>, FilesError> {
    if files::base(dir)?.is_none() {
        return Err(FilesError::NoGit);
    }
    let spec: Vec<String> = std::iter::once(".".to_owned()).chain(exclude.map(|p| format!(":(exclude,literal){p}"))).collect();
    if matches!(action, GitAction::Status) {
        return read(dir, &spec).map(Some);
    }
    write(dir, &spec, exclude, action)?;
    match files::pinned(dir, || read(dir, &spec)) {
        Ok(st) => Ok(Some(st)),
        Err(e) => {
            error!(dir = %dir.display(), error = %e, "the write succeeded but the state could not be read again");
            Ok(None)
        }
    }
}

fn write(dir: &Path, spec: &[String], exclude: Option<&str>, action: GitAction) -> Result<(), FilesError> {
    let with = |args: &[&str]| -> Vec<String> { args.iter().map(|a| (*a).to_owned()).chain(std::iter::once("--".to_owned())).chain(spec.iter().cloned()).collect() };
    let seen = match &action {
        GitAction::Status => return Ok(()),
        GitAction::Commit { branch, .. } | GitAction::Push { branch } | GitAction::Pr { branch, .. } => branch,
    };
    let branch = branch(dir)?;
    if branch != *seen {
        warn!(dir = %dir.display(), %branch, %seen, "write refused: another branch is checked out");
        return Err(FilesError::Git(format!("{branch} is checked out now, not {seen}")));
    }
    match action {
        GitAction::Status => {}
        GitAction::Commit { message, .. } => {
            let message = message.trim();
            if message.is_empty() {
                return Err(FilesError::Git("a commit message is required".to_owned()));
            }
            let ignored = match exclude {
                Some(p) => !files::run_env(dir, ["check-ignore", "--no-index", "--", p], &[0, 1], &[])?.is_empty(),
                None => false,
            };
            match exclude.filter(|_| ignored) {
                Some(p) => {
                    if !files::run_env(dir, ["ls-files", "--", &format!(":(literal){p}")], &[0], &[])?.is_empty() {
                        warn!(dir = %dir.display(), data = p, "commit refused: Core's data directory is ignored but holds tracked files");
                        return Err(FilesError::Git(format!("{p} holds Core's data and tracked files that .gitignore ignores; commit them with git yourself")));
                    }
                    info!(dir = %dir.display(), "Core's data directory is ignored here and holds no tracked file; git refuses to name it, so the add leaves it to .gitignore");
                    git(dir, &["add", "-A", "--", "."])?;
                }
                None => git(dir, &with(&["add", "-A"]))?,
            }
            git(dir, &with(&["commit", "-m", message]))?;
            info!(dir = %dir.display(), "committed");
        }
        GitAction::Push { .. } => {
            let source = format!("refs/heads/{branch}");
            match upstream(dir, &branch)? {
                Some((remote, merge)) if merge == source => git(dir, &["push", &remote, &format!("{source}:{merge}")])?,
                other => {
                    if let Some((remote, merge)) = other {
                        info!(dir = %dir.display(), %branch, %remote, %merge, "upstream has another name; pushing to origin under the branch's own name");
                    }
                    git(dir, &["push", "-u", "origin", &format!("{source}:{source}")])?
                }
            };
            info!(dir = %dir.display(), %branch, "pushed");
        }
        GitAction::Pr { title, body, .. } => {
            let title = title.trim();
            if title.is_empty() {
                return Err(FilesError::Git("a pull request title is required".to_owned()));
            }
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

/// The checked-out branch's name from its full ref, read once so every later step names it rather than HEAD; a short name would read `heads/<name>` beside a same-named tag.
fn branch(dir: &Path) -> Result<String, FilesError> {
    let out = files::run_env(dir, ["symbolic-ref", "--quiet", "HEAD"], &[0, 1], &[])?;
    let head = utf8(out, "the checked-out branch name")?.trim_end_matches('\n').to_owned();
    match head.strip_prefix("refs/heads/") {
        Some(name) if !name.is_empty() => Ok(name.to_owned()),
        _ if head.is_empty() => Err(FilesError::Git("HEAD is detached; check out a branch first".to_owned())),
        _ => Err(FilesError::Git(format!("HEAD points at {head}, not a branch"))),
    }
}

/// Command output as text; output that is not UTF-8 is refused rather than read with replacement characters, which could name another ref.
fn utf8(out: Vec<u8>, what: &str) -> Result<String, FilesError> {
    String::from_utf8(out).map_err(|e| {
        warn!(what, bytes = ?e.as_bytes(), "command output is not UTF-8");
        FilesError::Git(format!("{what} is not UTF-8"))
    })
}

/// The remote and remote branch `branch` tracks, None when it tracks nothing or a local branch (remote `.`).
fn upstream(dir: &Path, branch: &str) -> Result<Option<(String, String)>, FilesError> {
    let get = |key: String| -> Result<String, FilesError> { Ok(utf8(files::run_env(dir, ["config", "--get", key.as_str()], &[0, 1], &[])?, &key)?.trim_end_matches('\n').to_owned()) };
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

/// The branch and counts under `spec`; an upstream that is a local branch, has another name or that git no longer compares against (deleted on the remote) counts as none.
fn read_counts(dir: &Path, spec: &[String]) -> Result<GitState, FilesError> {
    let args: Vec<&str> = ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--"].into_iter().chain(spec.iter().map(String::as_str)).collect();
    let out = files::run_env(dir, &args, &[0], &[("GIT_TERMINAL_PROMPT", OsStr::new("0"))])?;
    let mut st = GitState { branch: None, upstream: None, ahead: 0, changed: 0, pr: None, pr_error: None };
    let mut compared = false;
    for raw in out.split(|b| *b == b'\n') {
        if let Some(head) = raw.strip_prefix(b"# branch.head ") {
            st.branch = match std::str::from_utf8(head) {
                Ok("(detached)") => {
                    let named = files::run_env(dir, ["symbolic-ref", "--quiet", "HEAD"], &[0, 1], &[])? == b"refs/heads/(detached)\n";
                    named.then(|| "(detached)".to_owned())
                }
                Ok(head) => Some(head.to_owned()),
                Err(_) => {
                    warn!(dir = %dir.display(), "the checked-out branch name is not UTF-8; shown as no branch");
                    None
                }
            };
            continue;
        }
        if let Some(up) = raw.strip_prefix(b"# branch.upstream ") {
            st.upstream = Some(utf8(up.to_vec(), "the upstream name")?);
        } else if let Some(ab) = raw.strip_prefix(b"# branch.ab +") {
            compared = true;
            st.ahead = std::str::from_utf8(ab).ok().and_then(|ab| ab.split(' ').next()?.parse().ok()).ok_or_else(|| FilesError::Git(format!("unreadable branch.ab line: {}", String::from_utf8_lossy(raw))))?;
        } else if !raw.starts_with(b"#") && !raw.is_empty() {
            st.changed += 1;
        }
    }
    let published = match &st.branch {
        Some(b) if st.upstream.is_some() => upstream(dir, b)?.is_some_and(|(_, merge)| merge == format!("refs/heads/{b}")),
        _ => false,
    };
    if st.upstream.is_some() && (!compared || !published) {
        info!(dir = %dir.display(), upstream = ?st.upstream, compared, "the upstream is gone, local or named differently; the branch counts as unpublished");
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

/// The pull request whose head branch is named `head`, an open one before the newest other, None when gh finds none; `--head` never reads a numeric name as a PR number.
fn pull_request(dir: &Path, head: &str) -> Result<Option<Pr>, FilesError> {
    let list = |state: &str| -> Result<Vec<View>, FilesError> {
        let args = ["pr", "list", "--head", head, "--state", state, "--limit", "1", "--json", "number,state,isDraft,url"];
        let out = utf8(gh(dir, &args)?, &format!("the output of gh {}", args.join(" ")))?;
        serde_json::from_str(&out).map_err(|e| FilesError::Git(format!("gh pr list answered {out:?}: {e}")))
    };
    let mut found = list("open")?;
    if found.is_empty() {
        found = list("all")?;
    }
    let Some(v) = found.first() else { return Ok(None) };
    let state = match (v.state.as_str(), v.is_draft) {
        ("OPEN", true) => PrState::Draft,
        ("OPEN", false) => PrState::Open,
        ("MERGED", _) => PrState::Merged,
        ("CLOSED", _) => PrState::Closed,
        (other, _) => return Err(FilesError::Git(format!("gh pr list gave the unknown state {other}"))),
    };
    Ok(Some(Pr { number: v.number, state, url: v.url.clone() }))
}

/// Runs gh in `dir` without prompts and returns its stdout as bytes; a failed run is an error carrying stderr.
fn gh(dir: &Path, args: &[&str]) -> Result<Vec<u8>, FilesError> {
    let mut cmd = Command::new("gh");
    cmd.current_dir(dir).args(args).stdin(Stdio::null()).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1").env("NO_COLOR", "1").env("GIT_TERMINAL_PROMPT", "0");
    for name in LOCAL_ENV {
        cmd.env_remove(name);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let line = args.join(" ");
    let out = crate::start::output(&mut cmd).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => FilesError::Git("gh is not installed".to_owned()),
        _ => FilesError::Git(format!("run gh {line}: {e}")),
    })?;
    if !out.status.success() {
        return Err(FilesError::Git(format!("gh {line} exited with {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    Ok(out.stdout)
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

    /// B426 in commit: a data directory the folder's .gitignore ignores is left out without naming it to git add; one holding tracked files is refused, keeping what the user staged.
    #[test]
    fn a_commit_leaves_out_an_ignored_data_directory() {
        let root = canonical(&crate::repo_tmp("git-ignored")).unwrap();
        fs::create_dir_all(root.join("data")).unwrap();
        sh(&root, &["init", "-q", "-b", "main"]);
        for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"], ["core.autocrlf", "false"]] {
            sh(&root, &["config", kv[0], kv[1]]);
        }
        fs::write(root.join(".gitignore"), "data/\n").unwrap();
        sh(&root, &["add", ".gitignore"]);
        sh(&root, &["commit", "-q", "-m", "base"]);
        let commit = || run(&root, Some("data"), GitAction::Commit { message: "add".to_owned(), branch: "main".into() });
        fs::write(root.join("a.txt"), "a\n").unwrap();
        fs::write(root.join("data/core.json"), "{}\n").unwrap();
        let clean = commit();
        let shown = sh(&root, &["show", "--name-only", "--format=%s", "HEAD"]);
        fs::write(root.join("data/old.txt"), "v1\n").unwrap();
        sh(&root, &["add", "-f", "data/old.txt"]);
        sh(&root, &["commit", "-q", "-m", "track"]);
        fs::write(root.join("data/old.txt"), "v2\n").unwrap();
        sh(&root, &["add", "-f", "data/old.txt"]);
        fs::write(root.join("data/old.txt"), "v3\n").unwrap();
        fs::write(root.join("b.txt"), "b\n").unwrap();
        let tracked = commit();
        let staged = sh(&root, &["show", ":data/old.txt"]);
        fs::remove_dir_all(&root).unwrap();
        assert!(clean.is_ok(), "{clean:?}");
        assert_eq!(shown.trim(), "add\n\na.txt");
        assert!(matches!(tracked, Err(FilesError::Git(ref m)) if m.contains("tracked files")), "{tracked:?}");
        assert_eq!(staged, "v2\n", "the user's staged version stays");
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
        assert!(matches!(act(GitAction::Commit { message: " ".to_owned(), branch: "main".into() }), Err(FilesError::Git(_))));

        let st = act(GitAction::Commit { message: "add a".to_owned(), branch: "main".into() }).unwrap();
        assert_eq!(st.changed, 0);
        assert_eq!(sh(&repo, &["show", "--name-only", "--format=%s", "HEAD"]).trim(), "add a\n\napp/a.txt");
        assert_eq!(sh(&repo, &["status", "--porcelain", "--untracked-files=all"]).trim(), "M  top.txt\n?? app/data/core.json", "staged changes outside the folder and Core's data stay out");

        sh(&repo, &["remote", "add", "origin", &remote.to_string_lossy()]);
        let st = act(GitAction::Push { branch: "main".into() }).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead), (Some("origin/main"), 0));
        sh(&repo, &["push", "-q", "origin", "main:other"]);
        sh(&repo, &["branch", "-q", "other", "origin/other"]);
        sh(&repo, &["commit", "-q", "--allow-empty", "-m", "local other"]);
        sh(&repo, &["update-ref", "refs/heads/other", "HEAD"]);
        sh(&repo, &["reset", "-q", "--soft", "HEAD~1"]);
        fs::write(app.join("b.txt"), "b\n").unwrap();
        let st = act(GitAction::Commit { message: "add b".to_owned(), branch: "main".into() }).unwrap();
        assert_eq!((st.ahead, st.changed), (1, 0));
        assert!(matches!(act(GitAction::Pr { title: "b".to_owned(), body: String::new(), branch: "main".into() }), Err(FilesError::Git(m)) if m.contains("push main")), "no PR before the commit is pushed");
        let st = act(GitAction::Push { branch: "main".into() }).unwrap();
        assert_eq!(st.ahead, 0);
        assert_eq!(sh(&remote, &["log", "-1", "--format=%s", "main"]).trim(), "add b");
        assert_eq!(sh(&remote, &["log", "-1", "--format=%s", "other"]).trim(), "add a", "push.default=matching does not push other branches");

        sh(&repo, &["push", "-q", "origin", "--delete", "main"]);
        sh(&repo, &["fetch", "-q", "--prune", "origin"]);
        let st = act(GitAction::Status).unwrap();
        assert_eq!(st.upstream, None, "a deleted upstream counts as unpublished");
        let st = act(GitAction::Push { branch: "main".into() }).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead), (Some("origin/main"), 0));

        sh(&repo, &["checkout", "-q", "-b", "feature", "--track", "main"]);
        sh(&repo, &["update-ref", "refs/tags/feature", "HEAD"]);
        fs::write(app.join("c.txt"), "c\n").unwrap();
        let st = act(GitAction::Commit { message: "add c".to_owned(), branch: "feature".into() }).unwrap();
        assert_eq!((st.branch.as_deref(), st.upstream.as_deref(), st.ahead), (Some("feature"), None, 0), "a branch tracking a local branch is unpublished");
        assert!(matches!(act(GitAction::Pr { title: "c".to_owned(), body: String::new(), branch: "feature".into() }), Err(FilesError::Git(m)) if m.contains("push feature")));
        let main = sh(&repo, &["rev-parse", "main"]);
        let st = act(GitAction::Push { branch: "feature".into() }).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead), (Some("origin/feature"), 0));
        assert_eq!(sh(&repo, &["rev-parse", "main"]), main, "the local main the branch tracked is not moved");
        assert_eq!(sh(&remote, &["log", "-1", "--format=%s", "feature"]).trim(), "add c");
        fs::write(app.join("d.txt"), "d\n").unwrap();
        assert!(matches!(act(GitAction::Commit { message: "add d".to_owned(), branch: "main".into() }), Err(FilesError::Git(m)) if m.contains("feature is checked out now")), "a write for the branch the user saw before is refused");
        sh(&repo, &["config", "branch.feature.merge", "refs/heads/1234"]);
        assert_eq!(act(GitAction::Status).unwrap().upstream, None, "an upstream with another name reads as unpublished");
        sh(&repo, &["checkout", "-q", "--detach"]);
        assert!(matches!(act(GitAction::Push { branch: "feature".into() }), Err(FilesError::Git(m)) if m.contains("detached")));
        assert!(matches!(act(GitAction::Commit { message: "add d".to_owned(), branch: "feature".into() }), Err(FilesError::Git(m)) if m.contains("detached")), "no commit on a detached HEAD");
        assert_eq!(sh(&repo, &["status", "--porcelain", "--", "app/d.txt"]).trim(), "?? app/d.txt");
        assert_eq!(act(GitAction::Status).unwrap().branch, None, "a detached HEAD has no branch");
        sh(&repo, &["checkout", "-q", "-b", "(detached)"]);
        let st = act(GitAction::Status).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(st.branch.as_deref(), Some("(detached)"), "a branch named (detached) is still a branch");
    }

    /// T107 review: a `gh pr create` that exits 0 created the pull request, whatever bytes it prints.
    #[cfg(unix)]
    #[test]
    fn a_pull_request_gh_created_is_not_failed_by_its_output() {
        let root = canonical(&crate::repo_tmp("git-pr")).unwrap();
        let (remote, repo, bin) = (root.join("remote.git"), root.join("repo"), root.join("bin"));
        for d in [&remote, &repo, &bin] {
            fs::create_dir_all(d).unwrap();
        }
        sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"]] {
            sh(&repo, &["config", kv[0], kv[1]]);
        }
        sh(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
        sh(&repo, &["remote", "add", "origin", &remote.to_string_lossy()]);
        sh(&repo, &["push", "-q", "-u", "origin", "main"]);
        crate::write_script(&bin.join("gh"), "#!/bin/sh\necho \"$@\" >> \"$0.log\"\ncase \"$2\" in create) printf '\\377\\n' ;; *) printf '[]' ;; esac\n");
        let path = std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
        let out = crate::start::output(Command::new(std::env::current_exe().unwrap()).args(["--exact", "git::tests::pr_child", "--ignored", "--nocapture"]).env("PATH", path).env("ELY_PR_REPO", &repo)).unwrap();
        let log = fs::read_to_string(bin.join("gh.log")).unwrap_or_default();
        fs::remove_dir_all(&root).unwrap();
        assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(log.contains("pr create --head main --title t"), "gh was asked to create the pull request: {log}");
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "run by a_pull_request_gh_created_is_not_failed_by_its_output with a fake gh first on PATH"]
    fn pr_child() {
        let repo = std::path::PathBuf::from(std::env::var_os("ELY_PR_REPO").expect("ELY_PR_REPO"));
        let st = run(&repo, None, GitAction::Pr { title: "t".to_owned(), body: String::new(), branch: "main".into() });
        assert!(st.is_ok(), "{st:?}");
    }

    /// I25 (B255): a commit whose post-commit hook turns the session folder into a link still reports success, with no state.
    #[cfg(unix)]
    #[test]
    fn a_commit_that_succeeds_before_the_folder_moves_is_not_reported_as_failed() {
        let root = canonical(&crate::repo_tmp("git-moved")).unwrap();
        let (repo, hooks) = (root.join("repo"), root.join("hooks"));
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&hooks).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", &hooks.to_string_lossy()]] {
            sh(&repo, &["config", kv[0], kv[1]]);
        }
        fs::write(repo.join("a.txt"), "a\n").unwrap();
        sh(&repo, &["add", "a.txt"]);
        sh(&repo, &["commit", "-q", "-m", "base"]);
        let moved = root.join("moved");
        crate::write_script(&hooks.join("post-commit"), &format!("#!/bin/sh\nmv '{}' '{}' && ln -s '{}' '{}'\n", repo.display(), moved.display(), moved.display(), repo.display()));
        fs::write(repo.join("b.txt"), "b\n").unwrap();
        let done = run(&repo, None, GitAction::Commit { message: "add b".to_owned(), branch: "main".into() });
        assert!(matches!(done, Ok(None)), "{done:?}");
        assert_eq!(sh(&moved, &["log", "-1", "--format=%s"]).trim(), "add b");
        fs::remove_dir_all(&root).unwrap();
    }

    /// I25 (B382): a checked-out branch whose name is not UTF-8 is refused for push and shown as no branch, never read as the U+FFFD branch beside it.
    #[cfg(unix)]
    #[test]
    fn a_branch_name_outside_utf8_is_refused_not_replaced() {
        use std::os::unix::ffi::OsStrExt;
        let root = canonical(&crate::repo_tmp("git-odd-branch")).unwrap();
        let (remote, repo) = (root.join("remote.git"), root.join("repo"));
        fs::create_dir_all(&remote).unwrap();
        fs::create_dir_all(&repo).unwrap();
        sh(&remote, &["init", "-q", "--bare"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"]] {
            sh(&repo, &["config", kv[0], kv[1]]);
        }
        sh(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
        sh(&repo, &["remote", "add", "origin", &remote.to_string_lossy()]);
        sh(&repo, &["branch", "topic\u{fffd}"]);
        let head = sh(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join(".git/packed-refs"), [format!("# pack-refs with: peeled\n{} ", head.trim()).as_bytes(), b"refs/heads/topic\xff\n"].concat()).unwrap();
        let odd = std::ffi::OsStr::from_bytes(b"refs/heads/topic\xff");
        let made = files::git_env(&repo, [OsStr::new("symbolic-ref"), OsStr::new("HEAD"), odd], &[]).unwrap();
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        let status = run(&repo, None, GitAction::Status).unwrap().unwrap();
        let pushed = run(&repo, None, GitAction::Push { branch: "topic".into() });
        let remote_refs = sh(&remote, &["for-each-ref", "--format=%(refname)"]);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(status.branch, None);
        assert!(matches!(&pushed, Err(FilesError::Git(m)) if m.contains("not UTF-8")), "{pushed:?}");
        assert_eq!(remote_refs.trim(), "", "nothing was pushed");
    }

    proptest::proptest! {
        #![proptest_config(proptest::test_runner::Config { cases: 24, ..Default::default() })]

        /// I25 (B382): the branch read for a push is exactly the checked-out one, beside a same-named tag and a branch named with its trailing whitespace trimmed.
        #[test]
        fn i25_the_branch_is_the_checked_out_name_exactly(name in "[a1_\u{3000}\u{a0}\u{e9}-]{1,6}(/[a1\u{3000}]{1,3})?") {
            let root = canonical(&crate::repo_tmp("git-branch")).unwrap();
            sh(&root, &["init", "-q", "-b", "main"]);
            for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"]] {
                sh(&root, &["config", kv[0], kv[1]]);
            }
            sh(&root, &["commit", "-q", "--allow-empty", "-m", "base"]);
            let valid = files::git_env(&root, ["check-ref-format", "--branch", name.as_str()], &[]).unwrap().status.success() && !name.starts_with('-');
            proptest::prop_assume!(valid);
            let trimmed = name.trim();
            if trimmed != name && !trimmed.is_empty() && files::git_env(&root, ["check-ref-format", "--branch", trimmed], &[]).unwrap().status.success() {
                sh(&root, &["branch", trimmed]);
            }
            sh(&root, &["checkout", "-q", "-b", &name]);
            sh(&root, &["update-ref", &format!("refs/tags/{name}"), "HEAD"]);
            proptest::prop_assert_eq!(branch(&root).unwrap(), name);
            fs::remove_dir_all(&root).unwrap();
        }
    }
    /// A branch made from `origin/main` tracks it by default; a push publishes the branch under its own name and tracks that, leaving the remote's `main` alone.
    #[test]
    fn a_push_of_a_branch_tracking_another_name_publishes_it_under_its_own() {
        let root = canonical(&crate::repo_tmp("git-push-other")).unwrap();
        let (remote, repo) = (root.join("remote.git"), root.join("repo"));
        fs::create_dir_all(&remote).unwrap();
        fs::create_dir_all(&repo).unwrap();
        sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"], ["core.autocrlf", "false"]] {
            sh(&repo, &["config", kv[0], kv[1]]);
        }
        sh(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
        sh(&repo, &["remote", "add", "origin", &remote.to_string_lossy()]);
        sh(&repo, &["push", "-q", "-u", "origin", "main"]);
        sh(&repo, &["checkout", "-q", "-b", "feature", "origin/main"]);
        sh(&repo, &["commit", "-q", "--allow-empty", "-m", "feature work"]);
        let before = read_counts(&repo, &[]).unwrap();
        let pushed = run(&repo, None, GitAction::Push { branch: "feature".into() });
        let main = sh(&remote, &["log", "-1", "--format=%s", "main"]);
        let feature = files::git_env(&remote, ["log", "-1", "--format=%s", "feature"], &[]).unwrap();
        let tracked = sh(&repo, &["rev-parse", "--abbrev-ref", "feature@{upstream}"]);
        let after = read_counts(&repo, &[]).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!((before.upstream, before.ahead), (None, 0), "tracking origin/main reads as unpublished");
        assert!(pushed.is_ok(), "{pushed:?}");
        assert_eq!((after.upstream.as_deref(), after.ahead), (Some("origin/feature"), 0));
        assert_eq!(main.trim(), "base", "the remote's main is not moved");
        assert_eq!(String::from_utf8_lossy(&feature.stdout).trim(), "feature work");
        assert_eq!(tracked.trim(), "origin/feature");
    }
}

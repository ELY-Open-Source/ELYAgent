use std::path::Path;

use agent_client_protocol::v1::schema::PromptRequest;
use agent_client_protocol::Error;
use tracing::{error, info};

use crate::prompt::reply;
use crate::swarm::ask_one;
use crate::{Script, State};

/// Lists Git local repository env vars so temporary-repo commits never leak into an outer repository.
async fn git_local_env_vars(cwd: &Path) -> Result<Vec<String>, Error> {
    let out = tokio::process::Command::new("git")
        .args(["rev-parse", "--local-env-vars"])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| {
            error!(dir = %cwd.display(), error = %e, "git rev-parse --local-env-vars spawn failed");
            Error::internal_error().data(format!("git rev-parse --local-env-vars failed: {e}"))
        })?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        error!(dir = %cwd.display(), status = %out.status, %stderr, "git rev-parse --local-env-vars failed");
        return Err(Error::internal_error().data(format!("git rev-parse --local-env-vars exited {}: {stderr}", out.status)));
    }
    let text = String::from_utf8(out.stdout).map_err(|e| {
        error!(dir = %cwd.display(), error = %e, "git rev-parse --local-env-vars output not UTF-8");
        Error::internal_error().data(format!("git rev-parse --local-env-vars non-UTF-8: {e}"))
    })?;
    Ok(text.lines().map(str::to_owned).collect())
}

/// Runs git in `cwd` isolated from any outer Git environment and returns an ACP error on any failure.
async fn git_commit(cwd: &Path, message: &str) -> Result<(), Error> {
    let local_vars = git_local_env_vars(cwd).await?;
    info!(dir = %cwd.display(), message, "git add starting");
    let mut add_cmd = tokio::process::Command::new("git");
    for name in &local_vars {
        add_cmd.env_remove(name);
    }
    let add = add_cmd
        .args(["-c", "core.autocrlf=false", "-c", "core.hooksPath=no-hooks", "add", "-A"])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| {
            error!(dir = %cwd.display(), error = %e, "git add spawn failed");
            Error::internal_error().data(format!("git add failed: {e}"))
        })?;
    info!(status = %add.status, stderr = %String::from_utf8_lossy(&add.stderr), "git add finished");
    if !add.status.success() {
        let stderr = String::from_utf8_lossy(&add.stderr).trim().to_owned();
        error!(dir = %cwd.display(), status = %add.status, %stderr, "git add exited non-zero");
        return Err(Error::internal_error().data(format!("git add exited {}: {stderr}", add.status)));
    }
    let mut commit_cmd = tokio::process::Command::new("git");
    for name in &local_vars {
        commit_cmd.env_remove(name);
    }
    let commit = commit_cmd
        .args([
            "-c",
            "user.name=Ely Test",
            "-c",
            "user.email=ely@test.local",
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.hooksPath=no-hooks",
            "commit",
            "-m",
            message,
        ])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| {
            error!(dir = %cwd.display(), error = %e, "git commit spawn failed");
            Error::internal_error().data(format!("git commit failed: {e}"))
        })?;
    info!(status = %commit.status, stderr = %String::from_utf8_lossy(&commit.stderr), "git commit finished");
    if !commit.status.success() {
        let stderr = String::from_utf8_lossy(&commit.stderr).trim().to_owned();
        error!(dir = %cwd.display(), status = %commit.status, %stderr, "git commit exited non-zero");
        return Err(Error::internal_error().data(format!("git commit exited {}: {stderr}", commit.status)));
    }
    Ok(())
}

/// Extracts numbered task titles (`1. Title`, `2. Title`, ...) from a PRD markdown file.
fn parse_prd_tasks(prd: &str) -> Vec<String> {
    prd.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            let (num, rest) = trimmed.split_once(". ")?;
            if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
                let title = rest.trim();
                if !title.is_empty() {
                    return Some(title.to_owned());
                }
            }
            None
        })
        .collect()
}

/// Writes and registers TASKS.md on the Goal brief, else ticks its first open item; returns an ACP error on I/O, Worker, or Git failures.
pub(super) async fn checklist(script: &Script, state: &State, prompt: &PromptRequest, ely: &Path) -> Result<String, Error> {
    let sid = prompt.session_id.to_string();
    let cwd = state
        .cwds
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&sid)
        .cloned()
        .ok_or_else(|| {
            error!(session = %sid, "missing cwd for checklist session");
            Error::internal_error().data(format!("missing cwd for session {sid}"))
        })?;
    let file = cwd.join("TASKS.md");
    let text = reply(prompt);
    if !text.contains("ely tasks") {
        if !state.task_sessions.lock().unwrap_or_else(|e| e.into_inner()).contains(&sid) {
            return Ok(String::new());
        }
        let body = std::fs::read_to_string(&file).map_err(|e| {
            error!(path = %file.display(), error = %e, "failed to read registered TASKS.md");
            Error::internal_error().data(format!("read {}: {e}", file.display()))
        })?;
        let Some(open_line) = body.lines().find(|l| l.starts_with("- [ ] ")) else {
            return Ok(String::new());
        };
        let title = open_line.trim_start_matches("- [ ] ").trim().to_owned();
        let next = body.replacen("- [ ]", "- [x]", 1);
        let step = next.matches("- [x]").count();
        let mut out = String::new();
        if script.commit {
            if let Some(ask_bin) = &script.ask {
                if step == 1 {
                    match ask_one(script, Some(&cwd), ask_bin, "writer", &format!("Copy for {title}")).await {
                        Ok(s) => out.push_str(&s),
                        Err(e) => {
                            error!(step, error = %e, "writer consult failed");
                            return Err(Error::internal_error().data(format!("writer consult failed: {e}")));
                        }
                    }
                }
                match ask_one(script, Some(&cwd), ask_bin, "reviewer", &format!("Review {title}")).await {
                    Ok(s) => out.push_str(&s),
                    Err(e) => {
                        error!(step, error = %e, "reviewer consult failed");
                        return Err(Error::internal_error().data(format!("reviewer consult failed: {e}")));
                    }
                }
            }
            let task_file = cwd.join(format!("task-{step}.txt"));
            std::fs::write(&task_file, format!("{title}\n")).map_err(|e| {
                error!(path = %task_file.display(), error = %e, "failed to write task file");
                Error::internal_error().data(format!("write {}: {e}", task_file.display()))
            })?;
        }
        std::fs::write(&file, &next).map_err(|e| {
            error!(path = %file.display(), error = %e, "failed to update TASKS.md");
            Error::internal_error().data(format!("write {}: {e}", file.display()))
        })?;
        if script.commit {
            let msg = format!("task {step}: {title}");
            git_commit(&cwd, &msg).await?;
            out.push_str(&format!(" [commit -> {msg}]"));
        }
        out.push_str(" [tasks -> ticked]");
        return Ok(out);
    }
    let items: Vec<String> = if script.commit {
        if !text.contains("ely ask") {
            error!(session = %sid, "workflow prompt missing ely ask guidance");
            return Err(Error::internal_error().data("workflow prompt missing ely ask guidance"));
        }
        let prd_path = cwd.join("PRD.md");
        let prd = std::fs::read_to_string(&prd_path).map_err(|e| {
            error!(path = %prd_path.display(), error = %e, "failed to read PRD.md");
            Error::internal_error().data(format!("read {}: {e}", prd_path.display()))
        })?;
        let parsed = parse_prd_tasks(&prd);
        if parsed.is_empty() {
            error!(path = %prd_path.display(), "PRD.md has no numbered tasks");
            return Err(Error::internal_error().data(format!("no numbered tasks in {}", prd_path.display())));
        }
        parsed
    } else {
        (1..=5).map(|i| format!("step {i}")).collect()
    };
    let mut out = String::new();
    if script.commit
        && let Some(ask_bin) = &script.ask
    {
        match ask_one(script, Some(&cwd), ask_bin, "advisor", &format!("Review plan for {} tasks", items.len())).await {
            Ok(s) => out.push_str(&s),
            Err(e) => {
                error!(error = %e, "advisor consult failed");
                return Err(Error::internal_error().data(format!("advisor consult failed: {e}")));
            }
        }
    }
    state.task_sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(sid);
    let body: String = items.iter().map(|t| format!("- [ ] {t}\n")).collect();
    std::fs::write(&file, format!("# Tasks\n\n{body}")).map_err(|e| {
        error!(path = %file.display(), error = %e, "failed to write TASKS.md");
        Error::internal_error().data(format!("write {}: {e}", file.display()))
    })?;
    let mut command = tokio::process::Command::new(ely);
    command.args(["tasks", "TASKS.md"]).current_dir(&cwd).stdin(std::process::Stdio::null());
    if let Some(home) = &script.home {
        command.env("HOME", home).env("USERPROFILE", home);
    }
    let output = command.output().await.map_err(|e| {
        error!(dir = %cwd.display(), error = %e, "ely tasks spawn failed");
        Error::internal_error().data(format!("run ely tasks: {e}"))
    })?;
    info!(status = %output.status, "ely tasks ran");
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        error!(status = %output.status, %stderr, "ely tasks exited non-zero");
        return Err(Error::internal_error().data(format!("ely tasks exited {}: {stderr}", output.status)));
    }
    Ok(format!(" [tasks -> {}]{out}", String::from_utf8_lossy(&output.stdout).trim()))
}

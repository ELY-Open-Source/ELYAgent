use std::path::{Path, PathBuf};

use agent_client_protocol::v1::schema::PromptRequest;
use tokio::io::AsyncWriteExt;
use tracing::info;

use crate::prompt::reply;
use crate::{Script, State};

/// Runs one `ely ask <role>` invocation (following `PENDING` with `ely wait`), returning `Ok(summary)` or `Err(summary)`.
pub(super) async fn ask_one(script: &Script, cwd: Option<&PathBuf>, ely: &Path, role: &str, message: &str) -> Result<String, String> {
    let mut steps = Vec::new();
    let mut args = vec!["ask".to_owned(), role.to_owned()];
    loop {
        let mut command = tokio::process::Command::new(ely);
        command.args(&args).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        if let Some(home) = &script.home {
            command.env("HOME", home).env("USERPROFILE", home);
        }
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        let mut child = command.spawn().expect("spawn ely");
        let mut stdin = child.stdin.take().expect("ely stdin");
        if args[0] == "ask" {
            stdin.write_all(message.as_bytes()).await.expect("write ely stdin");
        }
        drop(stdin);
        let output = child.wait_with_output().await.expect("run ely");
        let stdout = String::from_utf8_lossy(&output.stdout).trim_end().to_owned();
        info!(?args, status = %output.status, %stdout, "ely ran");
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            steps.push(format!("failed: {err}"));
            return Err(format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
        }
        match stdout.strip_prefix("PENDING ") {
            Some(ticket) => {
                steps.push("PENDING".to_owned());
                args = vec!["wait".to_owned(), ticket.to_owned()];
            }
            None => {
                if stdout.is_empty() {
                    steps.push("failed: empty reply".to_owned());
                    return Err(format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
                }
                steps.push(stdout);
                return Ok(format!(" [ask {role} -> {}]", steps.join("; wait -> ")));
            }
        }
    }
}

/// Runs `ely ask` for each `` `ask <role>: <message>` `` in the prompt and `ely wait` after each `PENDING`.
pub(super) async fn consult(script: &Script, state: &State, prompt: &PromptRequest, ely: &Path) -> String {
    let text = reply(prompt);
    let cwd = state.cwds.lock().unwrap_or_else(|e| e.into_inner()).get(&prompt.session_id.to_string()).cloned();
    let mut out = String::new();
    for part in text.split("`ask ").skip(1) {
        let Some((role, message)) = part.split_once('`').and_then(|(call, _)| call.split_once(": ")) else { continue };
        match ask_one(script, cwd.as_ref(), ely, role, message).await {
            Ok(s) | Err(s) => out.push_str(&s),
        }
    }
    out
}

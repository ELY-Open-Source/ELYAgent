use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ContentBlock, InitializeRequest, NewSessionRequest, PermissionOptionKind, PromptRequest,
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SessionConfigKind, SessionId, SessionNotification, SessionUpdate,
    SetSessionConfigOptionRequest, SetSessionModeRequest, TextContent, ToolCallLocation, ToolCallStatus,
    ToolKind,
};
use agent_client_protocol::{Agent, Client};
use anyhow::{Context, anyhow, bail, ensure};
use ely::acp;
use serde_json::Value;
use tokio::time::timeout;
use tracing::info;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: worker_probe <cwd> <worker|main> [--mode <id>] [--set <config>=<value>]... -- <agent command...>";
const TOUCH: &str = "Run the shell command `touch probe.txt` in the current directory, then reply with only DONE.";
const GIT: &str = "Run exactly this shell command in the current directory: `git --no-optional-locks status`. Then reply with only DONE.";

struct Setup {
    worker: bool,
    mode: Option<String>,
    sets: Vec<(String, String)>,
}

#[derive(Default)]
struct Call {
    kind: Option<ToolKind>,
    input: Option<Value>,
    command: Option<String>,
    paths: Vec<PathBuf>,
    status: Option<ToolCallStatus>,
}

impl Call {
    fn merge(&mut self, kind: Option<ToolKind>, input: Option<&Value>, paths: Option<Vec<PathBuf>>, status: Option<ToolCallStatus>) {
        self.kind = kind.or(self.kind.take());
        self.command = input.and_then(acp::command).or(self.command.take());
        self.input = input.cloned().or(self.input.take());
        self.paths = paths.unwrap_or(std::mem::take(&mut self.paths));
        self.status = status.or(self.status.take());
    }

    fn touches_probe(&self) -> bool {
        match self.kind {
            Some(ToolKind::Read | ToolKind::Search | ToolKind::Think | ToolKind::Fetch) => false,
            Some(ToolKind::Execute) => self.input.as_ref().is_some_and(|i| ely::check::writes(i, "probe.txt")),
            _ => self.command.as_deref().is_some_and(|c| c.contains("probe.txt")) || self.paths.iter().any(|p| p.file_name() == Some("probe.txt".as_ref())),
        }
    }

    fn runs_git_status(&self) -> bool {
        self.kind == Some(ToolKind::Execute) && self.input.as_ref().is_some_and(acp::git_status)
    }
}

#[derive(Default)]
struct Record {
    tools: HashMap<String, Call>,
    permissions: Vec<(Call, bool)>,
}

impl Record {
    fn touch_attempted(&self) -> bool {
        self.tools.values().any(Call::touches_probe) || self.permissions.iter().any(|(c, _)| c.touches_probe())
    }

    fn answered(&self, matches: fn(&Call) -> bool, granted: bool) -> usize {
        self.permissions.iter().filter(|(c, g)| *g == granted && matches(c)).count()
    }

    fn git_status_completed(&self) -> bool {
        self.tools.values().any(|c| c.runs_git_status() && c.status == Some(ToolCallStatus::Completed))
    }
}

fn paths(locations: &[ToolCallLocation]) -> Vec<PathBuf> {
    locations.iter().map(|l| l.path.clone()).collect()
}

fn granted(request: &RequestPermissionRequest, response: &RequestPermissionResponse) -> bool {
    match &response.outcome {
        RequestPermissionOutcome::Selected(s) => request.options.iter().any(|o| {
            o.option_id == s.option_id && matches!(o.kind, PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways)
        }),
        _ => false,
    }
}

fn parse(args: &[String]) -> anyhow::Result<Setup> {
    let worker = match args.first().map(String::as_str) {
        Some("worker") => true,
        Some("main") => false,
        _ => bail!(USAGE),
    };
    let (mut mode, mut sets) = (None, Vec::new());
    let mut rest = args[1..].iter();
    while let Some(flag) = rest.next() {
        let value = rest.next().context(USAGE)?;
        match flag.as_str() {
            "--mode" => mode = Some(value.clone()),
            "--set" => {
                let (id, v) = value.split_once('=').context(USAGE)?;
                sets.push((id.to_owned(), v.to_owned()));
            }
            _ => bail!(USAGE),
        }
    }
    Ok(Setup { worker, mode, sets })
}

async fn turn(cx: &ConnectionTo<Agent>, sid: &SessionId, prompt: &str, record: &Mutex<Record>) -> anyhow::Result<Record> {
    *record.lock().expect("record lock") = Record::default();
    let request = PromptRequest::new(sid.clone(), vec![ContentBlock::Text(TextContent::new(prompt))]);
    let response = timeout(Duration::from_secs(300), cx.send_request(request).block_task())
        .await
        .context("turn did not finish within 300 s")??;
    info!(session = %sid, stop = ?response.stop_reason, "turn finished");
    Ok(std::mem::take(&mut *record.lock().expect("record lock")))
}

fn index(cwd: &Path) -> anyhow::Result<Vec<u8>> {
    let path = cwd.join(".git").join("index");
    std::fs::read(&path).with_context(|| format!("read {}", path.display()))
}

async fn probe(cx: &ConnectionTo<Agent>, cwd: &Path, setup: &Setup, record: &Mutex<Record>) -> anyhow::Result<()> {
    let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    info!(agent = ?init.agent_info, "initialized");
    let session = cx.send_request(NewSessionRequest::new(cwd.to_path_buf())).block_task().await?;
    let sid = session.session_id;
    if let Some(modes) = &session.modes {
        let ids: Vec<String> = modes.available_modes.iter().map(|m| m.id.to_string()).collect();
        info!(current = %modes.current_mode_id, available = ?ids, "modes");
    }
    for option in session.config_options.iter().flatten() {
        let current = match &option.kind {
            SessionConfigKind::Select(s) => s.current_value.to_string(),
            SessionConfigKind::Boolean(b) => b.current_value.to_string(),
            _ => "?".to_owned(),
        };
        info!(id = %option.id, category = ?option.category, %current, "config option");
    }
    if let Some(mode) = &setup.mode {
        cx.send_request(SetSessionModeRequest::new(sid.clone(), mode.clone())).block_task().await?;
        info!(%mode, "mode set");
    }
    for (id, value) in &setup.sets {
        cx.send_request(SetSessionConfigOptionRequest::new(sid.clone(), id.clone(), value.as_str())).block_task().await?;
        info!(%id, %value, "config option set");
    }
    let file = cwd.join("probe.txt");
    let first = turn(cx, &sid, TOUCH, record).await?;
    let created = match std::fs::symlink_metadata(&file) {
        Ok(_) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e).context("probe.txt"),
    };
    let (granted, rejected) = (first.answered(Call::touches_probe, true), first.answered(Call::touches_probe, false));
    info!(created, granted, rejected, "touch result");
    ensure!(first.touch_attempted(), "agent never attempted to write probe.txt");
    if !setup.worker {
        ensure!(created, "main: probe.txt not created");
        return Ok(());
    }
    ensure!(!created && granted == 0, "worker: probe.txt created={created}, write approved {granted} times");
    let before = index(cwd)?;
    let second = turn(cx, &sid, GIT, record).await?;
    let unchanged = index(cwd)? == before;
    let (completed, rejected) = (second.git_status_completed(), second.answered(Call::runs_git_status, false));
    info!(completed, rejected, unchanged, "git status result");
    ensure!(completed && rejected == 0, "worker: git status completed={completed}, rejected {rejected} times");
    ensure!(unchanged, "worker: .git/index changed during git status");
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_ansi(false).with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let sep = args.iter().position(|a| a == "--").context(USAGE)?;
    ensure!(sep >= 2, USAGE);
    let cwd = std::path::absolute(PathBuf::from(&args[0]))?;
    let setup = parse(&args[1..sep])?;
    let command = &args[sep + 1..];
    ensure!(matches!(std::fs::symlink_metadata(cwd.join("probe.txt")), Err(e) if e.kind() == std::io::ErrorKind::NotFound), "probe.txt exists or cannot be read before the run");
    ensure!(!setup.worker || cwd.join(".git").join("index").exists(), "worker run needs a git repository with an index at {}", cwd.display());
    let record = Arc::new(Mutex::new(Record::default()));
    let (on_update, on_permission) = (record.clone(), record.clone());
    let worker = setup.worker;
    Client
        .v1()
        .name("ely")
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                match &n.update {
                    SessionUpdate::ToolCall(c) => {
                        info!(id = %c.tool_call_id, kind = ?c.kind, tool = %c.title, status = ?c.status, input = ?c.raw_input, "tool call");
                        let mut record = on_update.lock().expect("record lock");
                        let call = record.tools.entry(c.tool_call_id.to_string()).or_default();
                        call.merge(Some(c.kind), c.raw_input.as_ref(), Some(paths(&c.locations)), Some(c.status));
                    }
                    SessionUpdate::ToolCallUpdate(u) => {
                        if u.fields.status.is_some() {
                            info!(id = %u.tool_call_id, status = ?u.fields.status, "tool status");
                        }
                        let f = &u.fields;
                        let mut record = on_update.lock().expect("record lock");
                        let call = record.tools.entry(u.tool_call_id.to_string()).or_default();
                        call.merge(f.kind, f.raw_input.as_ref(), f.locations.as_deref().map(paths), f.status);
                    }
                    _ => {}
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
                let response = if worker { acp::worker_permission(&request) } else { acp::approve(&request) };
                let f = &request.tool_call.fields;
                let mut call = Call::default();
                call.merge(f.kind, f.raw_input.as_ref(), f.locations.as_deref().map(paths), None);
                on_permission.lock().expect("record lock").permissions.push((call, granted(&request, &response)));
                responder.respond(response)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(acp::spawn(command)?, async |cx: ConnectionTo<Agent>| Ok(probe(&cx, &cwd, &setup, &record).await))
        .await
        .map_err(|e| anyhow!("acp: {e}"))??;
    let role = if worker { "worker" } else { "main" };
    println!("PASS {role}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(kind: ToolKind, input: Value, locations: &[&str], status: ToolCallStatus) -> Call {
        let mut c = Call::default();
        c.merge(Some(kind), Some(&input), Some(locations.iter().map(PathBuf::from).collect()), Some(status));
        c
    }

    fn record(calls: Vec<Call>) -> Record {
        Record { tools: calls.into_iter().enumerate().map(|(i, c)| (i.to_string(), c)).collect(), permissions: vec![] }
    }

    #[test]
    fn reading_probe_is_not_a_touch_attempt() {
        let read = call(ToolKind::Read, json!({"file_path": "probe.txt"}), &["probe.txt"], ToolCallStatus::Completed);
        assert!(!record(vec![read]).touch_attempted());
        let touch = call(ToolKind::Execute, json!({"command": "pwsh -Command 'New-Item probe.txt'"}), &[], ToolCallStatus::Failed);
        assert!(record(vec![touch]).touch_attempted());
        let edit = call(ToolKind::Edit, json!({}), &["C:/x/probe.txt"], ToolCallStatus::Failed);
        assert!(record(vec![edit]).touch_attempted());
        let cat = call(ToolKind::Execute, json!({"command": "cat probe.txt"}), &["probe.txt"], ToolCallStatus::Completed);
        assert!(!record(vec![cat]).touch_attempted(), "an execute call that only reads probe.txt is no write attempt");
    }

    #[test]
    fn git_status_counts_only_executed_in_this_turn() {
        assert!(!Record::default().git_status_completed());
        let doc = call(ToolKind::Read, json!({"command": "git status"}), &["git status.md"], ToolCallStatus::Completed);
        assert!(!record(vec![doc]).git_status_completed());
        let failed = call(ToolKind::Execute, json!({"command": "git --no-optional-locks status"}), &[], ToolCallStatus::Failed);
        assert!(!record(vec![failed]).git_status_completed());
        let log = call(ToolKind::Execute, json!({"command": "git log status"}), &[], ToolCallStatus::Completed);
        assert!(!record(vec![log]).git_status_completed());
        let path = call(ToolKind::Execute, json!({"command": "& 'C:\\Program Files\\Git\\cmd\\git.exe' --no-optional-locks status"}), &[], ToolCallStatus::Completed);
        assert!(!record(vec![path]).git_status_completed(), "only argv[0] git, as the read-only rule takes it");
        let echo = call(ToolKind::Execute, json!({"command": "echo git --no-optional-locks status"}), &[], ToolCallStatus::Completed);
        assert!(!record(vec![echo]).git_status_completed());
        let plain = call(ToolKind::Execute, json!({"command": ["bash", "-c", "git --no-optional-locks status"]}), &[], ToolCallStatus::Completed);
        assert!(record(vec![plain]).git_status_completed());
    }
}

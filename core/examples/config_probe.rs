use std::path::PathBuf;
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ContentBlock, InitializeRequest, NewSessionRequest, PromptRequest, RequestPermissionRequest,
    SessionConfigKind, SessionConfigOption, SessionConfigSelectOptions, SessionNotification,
    SetSessionConfigOptionRequest, StopReason, TextContent,
};
use agent_client_protocol::{Agent, Client};
use anyhow::{Context, anyhow, bail, ensure};
use ely::acp;
use tokio::time::timeout;
use tracing::info;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: config_probe <cwd> [--set <config>=<value>]... -- <agent command...>";
const PROMPT: &str = "Reply with only OK.";

fn current(option: &SessionConfigOption) -> String {
    match &option.kind {
        SessionConfigKind::Select(s) => s.current_value.to_string(),
        SessionConfigKind::Boolean(b) => b.current_value.to_string(),
        other => format!("{other:?}"),
    }
}

fn values(option: &SessionConfigOption) -> Vec<String> {
    match &option.kind {
        SessionConfigKind::Select(s) => match &s.options {
            SessionConfigSelectOptions::Ungrouped(o) => o.iter().map(|v| v.value.to_string()).collect(),
            SessionConfigSelectOptions::Grouped(g) => g.iter().flat_map(|g| &g.options).map(|v| v.value.to_string()).collect(),
            other => vec![format!("{other:?}")],
        },
        _ => Vec::new(),
    }
}

fn log_options(options: &[SessionConfigOption], stage: &str) {
    for o in options {
        info!(stage, id = %o.id, category = ?o.category, current = %current(o), values = ?values(o), "config option");
    }
}

fn parse(args: &[String]) -> anyhow::Result<Vec<(String, String)>> {
    let mut sets = Vec::new();
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        ensure!(flag == "--set", USAGE);
        let (id, v) = rest.next().and_then(|s| s.split_once('=')).context(USAGE)?;
        sets.push((id.to_owned(), v.to_owned()));
    }
    Ok(sets)
}

async fn probe(cx: ConnectionTo<Agent>, cwd: PathBuf, sets: Vec<(String, String)>) -> anyhow::Result<()> {
    let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
    info!(agent = ?init.agent_info, "initialized");
    let session = cx.send_request(NewSessionRequest::new(cwd)).block_task().await?;
    let sid = session.session_id;
    info!(session = %sid, "session ready");
    log_options(session.config_options.as_deref().unwrap_or_default(), "new");
    for (id, value) in &sets {
        let response = cx
            .send_request(SetSessionConfigOptionRequest::new(sid.clone(), id.clone(), value.as_str()))
            .block_task()
            .await?;
        log_options(&response.config_options, "set");
        let option = response.config_options.iter().find(|o| o.id.to_string() == *id).with_context(|| format!("{id} missing from set response"))?;
        ensure!(current(option) == *value, "{id}: agent reports {} after set {value}", current(option));
        info!(%id, %value, "config option set");
    }
    let request = PromptRequest::new(sid.clone(), vec![ContentBlock::Text(TextContent::new(PROMPT))]);
    let response = timeout(Duration::from_secs(300), cx.send_request(request).block_task())
        .await
        .context("turn did not finish within 300 s")??;
    info!(session = %sid, stop = ?response.stop_reason, "turn finished");
    ensure!(response.stop_reason == StopReason::EndTurn, "turn stopped with {:?}", response.stop_reason);
    println!("\nSESSION {sid}");
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let sep = args.iter().position(|a| a == "--").context(USAGE)?;
    let Some((cwd, flags)) = args[..sep].split_first() else { bail!(USAGE) };
    let sets = parse(flags)?;
    let cwd = std::path::absolute(PathBuf::from(cwd))?;
    Client
        .v1()
        .name("ely")
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                if let Some(acp::Event::Text(text)) = acp::event::map(n.update) {
                    print!("{text}");
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| responder.respond(acp::approve(&request)),
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(acp::spawn(&args[sep + 1..])?, async |cx: ConnectionTo<Agent>| Ok(probe(cx, cwd, sets).await))
        .await
        .map_err(|e| anyhow!("acp: {e}"))?
}

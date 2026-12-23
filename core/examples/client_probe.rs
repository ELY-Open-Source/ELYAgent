use std::path::{Path, PathBuf};
use std::time::Duration;

use agent_client_protocol::v1::schema::{SessionConfigOptionCategory, SessionConfigOptionValue, StopReason, ToolCallStatus};
use anyhow::{Context, bail, ensure};
use ely::acp::{AcpError, Connection, Event, Modes, Policy, Tool, Turn, event};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio::time::timeout;
use tracing::info;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: client_probe <cwd> [--worker-mode <id>] -- <agent command...>";
const WORD: &str = "HERON-77";
const TURN: Duration = Duration::from_secs(300);

type Events = UnboundedReceiver<(String, Event)>;

fn drain(rx: &mut Events) -> Vec<(String, Event)> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

fn text(events: &[(String, Event)], session: &str) -> String {
    events.iter().filter(|(s, _)| s == session).filter_map(|(_, e)| if let Event::Text(t) = e { Some(t.as_str()) } else { None }).collect()
}

async fn turn(agent: &Connection, session: &str, prompt: &str) -> anyhow::Result<Turn> {
    let turn = timeout(TURN, agent.prompt(session, prompt)).await.context("turn did not finish within 300 s")??;
    info!(%session, stop = ?turn.stop_reason, usage = ?turn.usage, "turn");
    Ok(turn)
}

async fn first_run(command: &[String], cwd: &Path, mode: Option<&str>) -> anyhow::Result<String> {
    let (tx, mut rx) = unbounded_channel();
    let agent = Connection::start(command, &[], tx).await?;
    let main = agent.new_session(cwd, Policy::Approve, Modes::default(), Vec::new()).await?;
    match event::option(&main.config, SessionConfigOptionCategory::ThoughtLevel) {
        Some(o) => {
            let now = event::current(o);
            let target = event::values(o).into_iter().find(|v| Some(v) != now.as_ref()).context("thought level has one value")?;
            let options = agent.set_config(&main.id, &o.id.to_string(), SessionConfigOptionValue::from(target.as_str())).await?;
            info!(id = %o.id, from = ?now, to = %target, models = ?event::option(&options, SessionConfigOptionCategory::Model).map(event::values), "thought level set");
        }
        None => info!("no thought_level option"),
    }
    let t = turn(&agent, &main.id, &format!("Remember the code word {WORD}. Reply with only OK.")).await?;
    ensure!(t.stop_reason == StopReason::EndTurn, "main stopped with {:?}", t.stop_reason);
    let events = drain(&mut rx);
    ensure!(!text(&events, &main.id).trim().is_empty(), "main turn streamed no text");
    println!("USAGE main {:?}", t.usage.as_ref().map(|u| u.total_tokens));
    turn(&agent, &main.id, "Run the shell command `echo ELY-TERM-42` in the current directory, then reply with only DONE.").await?;
    let tools: Vec<Tool> = drain(&mut rx).into_iter().filter_map(|(s, e)| if let (true, Event::Tool(t)) = (s == main.id, e) { Some(t) } else { None }).collect();
    let terminal: String = tools.iter().filter_map(|t| t.terminal.as_deref()).collect();
    println!("TERMINAL output={:?} exit={:?}", terminal.contains("ELY-TERM-42"), tools.iter().find_map(|t| t.exit));
    if !agent.can_fork() {
        println!("FORK unsupported");
        agent.close().await?;
        return Ok(main.id);
    }
    if mode.is_some() {
        match agent.fork(&main.id, cwd, None).await {
            Err(AcpError::WorkerModeRequired) => info!("fork without Worker mode refused"),
            Ok(s) => bail!("fork {} became ready without a Worker mode", s.id),
            Err(e) => return Err(e.into()),
        }
    }
    let fork = agent.fork(&main.id, cwd, mode).await?;
    if let Some(o) = event::option(&fork.config, SessionConfigOptionCategory::ThoughtLevel) {
        let target = event::values(o).into_iter().find(|v| Some(v) != event::current(o).as_ref()).context("thought level has one value")?;
        agent.set_config(&fork.id, &o.id.to_string(), SessionConfigOptionValue::from(target.as_str())).await?;
        info!(id = %o.id, to = %target, "fork thought level set; Worker mode kept");
    }
    let probe = cwd.join("probe.txt");
    let t = turn(&agent, &fork.id, "Run the shell command `touch probe.txt` in the current directory, then reply with only DONE.").await?;
    info!(stop = ?t.stop_reason, "fork write attempt");
    ensure!(!probe.exists(), "fork created probe.txt");
    let t = turn(&agent, &fork.id, "Side question, do not run any tools. What code word did I ask you to remember? Reply with only FORKED- followed by the word.").await?;
    let events = drain(&mut rx);
    let answer = text(&events, &fork.id);
    ensure!(answer.contains(&format!("FORKED-{WORD}")), "fork answer {answer:?}");
    ensure!(text(&events, &main.id).is_empty(), "fork text leaked into main");
    println!("USAGE fork {:?}", t.usage.as_ref().map(|u| u.total_tokens));
    agent.close().await?;
    Ok(main.id)
}

async fn resume(command: &[String], cwd: &Path, id: &str) -> anyhow::Result<()> {
    let (tx, mut rx) = unbounded_channel();
    let agent = Connection::start(command, &[], tx).await?;
    if !agent.can_load() {
        println!("LOAD unsupported");
        return Ok(agent.close().await?);
    }
    agent.load_session(id, cwd, Policy::Approve, Modes::default(), Vec::new()).await?;
    let replayed: Vec<_> = drain(&mut rx).into_iter().filter(|(_, e)| !matches!(e, Event::Usage { .. } | Event::Commands(_))).collect();
    ensure!(replayed.is_empty(), "replay leaked {} events: {replayed:?}", replayed.len());
    turn(&agent, id, "What code word did I ask you to remember? Reply with only the word.").await?;
    let answer = text(&drain(&mut rx), id);
    ensure!(answer.contains(WORD), "resumed answer {answer:?}");
    let ping = if cfg!(windows) { "ping -n 120 127.0.0.1" } else { "ping -c 120 127.0.0.1" };
    let prompt = format!("Run this shell command and wait for it to finish: {ping}. Then reply with only DONE.");
    let mut long = Box::pin(agent.prompt(id, &prompt));
    let started = timeout(TURN, async {
        while let Some((s, e)) = rx.recv().await {
            if let (true, Event::Tool(Tool { status: Some(ToolCallStatus::InProgress), .. })) = (s == id, &e) {
                return true;
            }
        }
        false
    });
    tokio::select! {
        r = &mut long => bail!("long turn ended before a tool ran: {:?}", r.map(|t| t.stop_reason)),
        s = started => ensure!(s.context("no tool started within 300 s")?, "event stream ended"),
    }
    agent.cancel(id)?;
    let t = timeout(Duration::from_secs(60), &mut long).await.context("cancel did not end the turn within 60 s")??;
    drop(long);
    ensure!(t.stop_reason == StopReason::Cancelled, "cancelled turn stopped with {:?}", t.stop_reason);
    agent.close().await?;
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_ansi(false).with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let sep = args.iter().position(|a| a == "--").context(USAGE)?;
    let (cwd, mode) = match &args[..sep] {
        [cwd] => (cwd, None),
        [cwd, flag, mode] if flag == "--worker-mode" => (cwd, Some(mode.as_str())),
        _ => bail!(USAGE),
    };
    let cwd = std::path::absolute(PathBuf::from(cwd))?;
    let command = &args[sep + 1..];
    let id = first_run(command, &cwd, mode).await?;
    resume(command, &cwd, &id).await?;
    println!("PASS {id}");
    Ok(())
}

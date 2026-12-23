use std::io::Write;
use std::path::PathBuf;

use agent_client_protocol::v1::schema::StopReason;
use anyhow::{bail, ensure};
use ely::acp::{Connection, Event, Modes, Policy};
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

/// Printed between the events that arrive while the session opens and the prompt's answer.
const TURN: &str = "\n<<ely-probe: turn>>\n";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(sep) = args.iter().position(|a| a == "--") else {
        bail!("usage: acp_probe <cwd> <new|SESSION_ID> <prompt> -- <agent command...>");
    };
    let Ok([cwd, session, prompt]) = <[String; 3]>::try_from(args[..sep].to_vec()) else {
        bail!("expected <cwd> <new|SESSION_ID> <prompt>");
    };
    let cwd = std::path::absolute(PathBuf::from(cwd))?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let printer = tokio::spawn(async move {
        let mut out = std::io::stdout();
        while let Some((_, event)) = rx.recv().await {
            if let Event::Text(text) = event {
                write!(out, "{text}")?;
                out.flush()?;
            }
        }
        anyhow::Ok(())
    });
    let mark = tx.clone();
    let agent = Connection::start(&args[sep + 1..], &[], tx).await?;
    let session = match session.as_str() {
        "new" => agent.new_session(&cwd, Policy::Approve, Modes::default(), Vec::new()).await?,
        id => agent.load_session(id, &cwd, Policy::Approve, Modes::default(), Vec::new()).await?,
    };
    mark.send((session.id.clone(), Event::Text(TURN.into())))?;
    drop(mark);
    let turn = agent.prompt(&session.id, &prompt).await?;
    agent.close().await?;
    printer.await??;
    println!("\nSESSION {} STOP {:?}", session.id, turn.stop_reason);
    ensure!(turn.stop_reason == StopReason::EndTurn, "turn stopped with {:?}", turn.stop_reason);
    Ok(())
}

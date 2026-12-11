use std::io::Write;
use std::path::PathBuf;

use ely::acp::{self, Start};
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder()
        .with_default_directive(LevelFilter::INFO.into())
        .from_env_lossy();
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let sep = args.iter().position(|a| a == "--").ok_or_else(|| {
        anyhow::anyhow!("usage: acp_probe <cwd> <new|SESSION_ID> <prompt> -- <agent command...>")
    })?;
    let [cwd, session, prompt] = <[String; 3]>::try_from(args[..sep].to_vec())
        .map_err(|_| anyhow::anyhow!("expected <cwd> <new|SESSION_ID> <prompt>"))?;
    let start = if session == "new" {
        Start::New
    } else {
        Start::Load(session)
    };
    let cwd = std::path::absolute(PathBuf::from(cwd))?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let printer = tokio::spawn(async move {
        let mut out = std::io::stdout();
        while let Some(update) = rx.recv().await {
            if let Some(text) = acp::chunk_text(&update) {
                write!(out, "{text}")?;
                out.flush()?;
            }
        }
        anyhow::Ok(())
    });
    let turn = acp::run_turn(acp::spawn(&args[sep + 1..])?, &cwd, start, &prompt, tx).await?;
    printer.await??;
    println!("\nSESSION {} STOP {:?}", turn.session_id, turn.stop_reason);
    acp::ensure_end_turn(&turn)
}

use std::path::PathBuf;

use anyhow::Context;
use ely::agents;
use ely::check;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: check_probe <empty dir> <built-in agent id>";

/// Runs the 6 self-checks of a built-in agent in a given directory and prints the results as JSON, for `core/support.json`.
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(EnvFilter::new("info")).with_ansi(false).with_writer(std::io::stderr).init();
    let mut args = std::env::args().skip(1);
    let dir = PathBuf::from(args.next().context(USAGE)?);
    let id = args.next().context(USAGE)?;
    let decl = agents::builtin().into_iter().find(|d| d.id == id).context(USAGE)?;
    let (checks, _) = check::run(&decl, &dir).await;
    println!("{}", serde_json::json!({ id: checks }));
    Ok(())
}

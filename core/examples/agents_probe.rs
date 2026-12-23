use std::path::PathBuf;

use anyhow::{Context, ensure};
use agent_client_protocol::v1::schema::{SessionConfigOptionCategory, SessionConfigOptionValue};
use ely::acp::{Connection, Modes, Policy, event};
use ely::agents::{self, Settings};
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: agents_probe <cwd> [agent id...]";

/// Sets another model in a live session and reads its levels from the set_config response.
async fn refresh(decl: &ely::agents::Decl, cwd: &std::path::Path, catalog: &agents::Catalog) -> anyhow::Result<()> {
    let Some(other) = catalog.models.iter().find(|m| Some(&m.id) != catalog.current.as_ref()) else {
        println!("REFRESH {} single model", decl.id);
        return Ok(());
    };
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let agent = Connection::start(&decl.command, &decl.main.args, tx).await?;
    let session = agent.new_session(cwd, Policy::Approve, Modes::default(), Vec::new()).await?;
    let option = event::option(&session.config, SessionConfigOptionCategory::Model).context("model option")?.id.to_string();
    let set = agent.set_config(&session.id, &option, SessionConfigOptionValue::from(other.id.as_str())).await;
    agent.close().await?;
    let after = agents::read(&set?);
    ensure!(after.current.as_ref() == Some(&other.id), "{}: current {:?} after set {}", decl.id, after.current, other.id);
    println!("REFRESH {} model={} levels={:?}", decl.id, other.id, after.levels.iter().map(|l| &l.id).collect::<Vec<_>>());
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy();
    tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).init();
    let mut args = std::env::args().skip(1);
    let cwd = std::path::absolute(PathBuf::from(args.next().context(USAGE)?))?;
    let ids: Vec<String> = args.collect();
    let decls = agents::builtin();
    let found = agents::scan(&decls, &std::env::var_os("PATH").context("PATH is not set")?).await?;
    for f in &found {
        println!("FOUND {} {} {:?}", f.id, f.path.display(), f.version);
    }
    let mut settings = Settings::default();
    for id in &ids {
        let decl = decls.iter().find(|d| d.id == *id).with_context(|| format!("no built-in agent {id}"))?;
        let (caps, catalog) = agents::catalog(decl, &cwd).await;
        println!("MODES {id} {:?}", caps.map(|c| c.modes));
        let catalog = catalog?;
        ensure!(!catalog.models.is_empty(), "{id}: no model option");
        let ids = |c: &[ely::acp::Choice]| c.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        println!("CATALOG {id} current={:?} models={:?} levels={:?}", catalog.current, ids(&catalog.models), ids(&catalog.levels));
        let current = catalog.current.clone().context("no current model")?;
        settings.set_agent(id, true, &found)?;
        settings.set_model(id, &current, true, &catalog.models)?;
        refresh(decl, &cwd, &catalog).await?;
    }
    println!("SELECTABLE {:?}", settings.selectable(&found));
    Ok(())
}

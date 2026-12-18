use std::ffi::OsString;
use std::fs::{self, File, TryLockError};
use std::path::Path;

use anyhow::{Context, bail};
use tracing::{error, info, warn};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};

use crate::{autostart, env_path, home, link, server, text};

/// Sends this process's log to `<dir>/logs/<prefix>.<date>.log` without colour codes; keep the guard until exit.
pub fn log_to(dir: &Path, prefix: &str) -> anyhow::Result<WorkerGuard> {
    let logs = dir.join("logs");
    fs::create_dir_all(&logs)
        .with_context(|| text::ERR_DATA_DIR.replace("{path}", &logs.display().to_string()))?;
    let appender = RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix(prefix)
        .filename_suffix("log")
        .build(&logs)
        .with_context(|| logs.display().to_string())?;
    let (writer, guard) = tracing_appender::non_blocking(appender);
    tracing_subscriber::fmt().with_ansi(false).with_writer(writer).init();
    Ok(guard)
}

pub fn run() -> anyhow::Result<()> {
    let home = home::home()?;
    let dir = home::data_dir(&home);
    // Resolve and apply enriched PATH before `log_to` spawns its background writer thread (keeps `set_var` strictly single-threaded).
    let resolved = env_path::resolve_and_apply(&home, &dir);
    let _guard = log_to(&dir, "core")?;
    info!(version = env!("CARGO_PKG_VERSION"), dir = %dir.display(), path_entries = resolved.entries, "starting");
    if let Some(warning) = &resolved.warning {
        warn!("{warning}");
    }
    start(&home, &dir, resolved.path).inspect_err(|e| error!("{e:#}"))
}

fn start(home: &Path, dir: &Path, path: OsString) -> anyhow::Result<()> {
    let lock_path = dir.join("core.lock");
    let lock = link::open_lock(&lock_path).with_context(|| lock_path.display().to_string())?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => {
            info!("another core holds {}", lock_path.display());
            bail!(text::ERR_RUNNING)
        }
        Err(TryLockError::Error(e)) => {
            return Err(e).with_context(|| lock_path.display().to_string());
        }
    }

    autostart::register(home)?;
    tokio::runtime::Runtime::new()?.block_on(serve(home, dir, path))
}

async fn serve(home: &Path, dir: &Path, path: OsString) -> anyhow::Result<()> {
    let mut token = [0u8; 32];
    getrandom::fill(&mut token)?;
    let token: String = token.iter().map(|b| format!("{b:02x}")).collect();
    if path.is_empty() {
        warn!("PATH is empty; no agent will be found");
    }
    let core = server::Core::open(home, dir, token, path)?;
    core.resume_checks().await;
    let listener = core.listen(dir).await?;
    let live_path = dir.join("core.live.lock");
    let _live_lock = tokio::task::spawn_blocking(move || {
        let file = link::open_lock(&live_path)?;
        file.lock()?;
        Ok::<File, std::io::Error>(file)
    })
    .await?
    .with_context(|| dir.join("core.live.lock").display().to_string())?;
    core.start_link();
    tokio::spawn(core.clone().scan());
    tokio::spawn(core.clone().schedule());
    let result = tokio::select! {
        r = server::serve(listener, core.clone()) => r.context(text::ERR_LISTEN),
        r = tokio::signal::ctrl_c() => {
            info!("stopping on ctrl-c");
            Ok(r?)
        }
        () = core.quitting() => {
            info!("stopping on /api/quit");
            Ok(())
        }
    };
    core.stop_link();
    result
}

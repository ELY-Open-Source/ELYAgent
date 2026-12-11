use std::fs::{self, File, TryLockError};
use std::net::Ipv4Addr;
use std::path::Path;

use anyhow::{Context, bail};
use tokio::net::TcpListener;
use tracing::{error, info, warn};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};

use crate::{autostart, home, server, text};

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
    let _guard = log_to(&dir, "core")?;
    info!(version = env!("CARGO_PKG_VERSION"), dir = %dir.display(), "starting");
    start(&home, &dir).inspect_err(|e| error!("{e:#}"))
}

fn start(home: &Path, dir: &Path) -> anyhow::Result<()> {
    let lock_path = dir.join("core.lock");
    let lock = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .with_context(|| lock_path.display().to_string())?;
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
    tokio::runtime::Runtime::new()?.block_on(serve(home, dir))
}

async fn serve(home: &Path, dir: &Path) -> anyhow::Result<()> {
    let mut token = [0u8; 32];
    getrandom::fill(&mut token)?;
    let token: String = token.iter().map(|b| format!("{b:02x}")).collect();
    let path = std::env::var_os("PATH").unwrap_or_else(|| {
        warn!("PATH is not set; no agent will be found");
        Default::default()
    });
    let core = server::Core::open(home, dir, token.clone(), path)?;
    core.resume_checks().await;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.context(text::ERR_LISTEN)?;
    let addr = listener.local_addr().context(text::ERR_LISTEN)?;
    let core_file = home::write_core_file(dir, addr.port(), &token)?;
    info!(%addr, file = %core_file.display(), "listening");
    tokio::spawn(core.clone().scan());
    tokio::select! {
        r = server::serve(listener, core) => r.context(text::ERR_LISTEN),
        r = tokio::signal::ctrl_c() => {
            info!("stopping on ctrl-c");
            Ok(r?)
        }
    }
}

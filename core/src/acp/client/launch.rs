use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use agent_client_protocol::{AcpAgent, AcpAgentConfig, Channel, Client, ConnectTo, ConnectionDriver, Error, LineDirection, Role};
use tracing::{debug, info, warn};

use crate::acp::event::AcpError;

/// Names the Ely session a process works for.
pub const SESSION_ENV: &str = "ELY_SESSION";

/// Directory holding the running `ely` binary, if present beside the current executable.
fn ely_bin_dir() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let bin = if cfg!(windows) { "ely.exe" } else { "ely" };
    dir.join(bin).is_file().then_some(dir)
}

/// Prepends `dir` to `existing` PATH unless an entry already names it (as `resolve` counts entries); returns None when unchanged or unrepresentable as UTF-8.
pub(super) fn prepend_path(dir: &Path, existing: Option<&OsStr>) -> Option<String> {
    let mut paths: Vec<PathBuf> = existing.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    let key = crate::env_path::dedup_key(dir);
    let already = paths.iter().any(|p| crate::env_path::dedup_key(p) == key);
    if already {
        return None;
    }
    paths.insert(0, dir.to_path_buf());
    let joined = match std::env::join_paths(&paths) {
        Ok(j) => j,
        Err(e) => {
            warn!(dir = %dir.display(), error = %e, "cannot join PATH for agent child");
            return None;
        }
    };
    match joined.into_string() {
        Ok(s) => Some(s),
        Err(_) => {
            warn!(dir = %dir.display(), "PATH is not valid UTF-8; ely bin dir not injected");
            None
        }
    }
}

pub(super) fn is_npx(program: &str) -> bool {
    let stem = std::path::Path::new(program).file_stem().and_then(|s| s.to_str()).unwrap_or(program);
    stem.eq_ignore_ascii_case("npx")
}

/// An agent whose process is started as every other of Core's; a connection starts it through `into_channel_and_future`.
pub(super) struct Launch(pub(super) AcpAgent);

impl ConnectTo<Client> for Launch {
    async fn connect_to(self, client: impl ConnectTo<<Client as Role>::Counterpart>) -> Result<(), Error> {
        ConnectTo::<Client>::connect_to(self.0, client).await
    }

    fn into_channel_and_future(self) -> (Channel, Option<ConnectionDriver>) {
        crate::start::alone(|| ConnectTo::<Client>::into_channel_and_future(self.0))
    }
}

pub fn spawn(command: &[String]) -> Result<AcpAgent, AcpError> {
    spawn_for(None, false, command)
}

/// Keeps cmd, and programs that look one up as cmd does, from running a program of the current folder that is named without a path.
const PATH_ONLY: &str = "NoDefaultCurrentDirectoryInExePath";

/// `spawn` with `ELY_SESSION` naming the Ely session the agent works for, which the `ely` commands its shell runs send to Core. On Windows a `worker`, whose read-only git commands are approved by their name, runs no `git.bat` of the folder it reads; other agents keep cmd's own lookup, since the user's batch files may call one another by bare name.
pub(super) fn spawn_for(session: Option<&str>, worker: bool, command: &[String]) -> Result<AcpAgent, AcpError> {
    let (program, args) = command.split_first().ok_or_else(|| AcpError::NotFound(String::new()))?;
    let resolved = which::which(program).map_err(|e| {
        warn!(%program, error = %e, "agent executable not resolved");
        AcpError::NotFound(program.clone())
    })?;
    info!(program = %resolved.display(), ?args, "spawn agent");
    let mut config = AcpAgentConfig::new(resolved).args(args.iter().cloned());
    if is_npx(program) {
        config = config.env("npm_config_prefer_offline", "true");
    }
    if let Some(id) = session {
        config = config.env(SESSION_ENV, id);
    }
    if cfg!(windows) && worker {
        config = config.env(PATH_ONLY, "1");
    }
    if let Some(dir) = ely_bin_dir()
        && let Some(path) = prepend_path(&dir, std::env::var_os("PATH").as_deref())
    {
        config = config.env(crate::env_path::path_env_key().to_string_lossy(), path);
    }
    let agent = AcpAgent::new(config);
    Ok(agent.with_debug(|line, direction| {
        if matches!(direction, LineDirection::Stderr) {
            debug!(target: "agent_stderr", "{line}");
        }
    }))
}

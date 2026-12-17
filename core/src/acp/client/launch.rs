use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use agent_client_protocol::{AcpAgent, AcpAgentConfig, LineDirection};
use tracing::{debug, info, warn};

use crate::acp::event::AcpError;

/// Directory holding the running `ely` binary, if present beside the current executable.
fn ely_bin_dir() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let bin = if cfg!(windows) { "ely.exe" } else { "ely" };
    dir.join(bin).is_file().then_some(dir)
}

/// Prepends `dir` to `existing` PATH unless already present; returns None when unchanged or unrepresentable as UTF-8.
pub(super) fn prepend_path(dir: &Path, existing: Option<&OsStr>) -> Option<String> {
    let mut paths: Vec<PathBuf> = existing.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    let already = paths.iter().any(|p| {
        if cfg!(windows) {
            p.to_string_lossy().eq_ignore_ascii_case(&dir.to_string_lossy())
        } else {
            p == dir
        }
    });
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

fn path_env_key() -> String {
    #[cfg(windows)]
    {
        std::env::vars_os()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .and_then(|(k, _)| k.into_string().ok())
            .unwrap_or_else(|| "PATH".to_owned())
    }
    #[cfg(not(windows))]
    {
        "PATH".to_owned()
    }
}

fn is_npx(program: &str) -> bool {
    let stem = std::path::Path::new(program).file_stem().and_then(|s| s.to_str()).unwrap_or(program);
    stem.eq_ignore_ascii_case("npx")
}

pub fn spawn(command: &[String]) -> Result<AcpAgent, AcpError> {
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
    if let Some(dir) = ely_bin_dir()
        && let Some(path) = prepend_path(&dir, std::env::var_os("PATH").as_deref())
    {
        config = config.env(path_env_key(), path);
    }
    let agent = AcpAgent::new(config);
    Ok(agent.with_debug(|line, direction| {
        if matches!(direction, LineDirection::Stderr) {
            debug!(target: "agent_stderr", "{line}");
        }
    }))
}

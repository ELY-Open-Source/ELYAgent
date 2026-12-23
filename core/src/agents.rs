use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use agent_client_protocol::v1::schema::{SessionConfigOption, SessionConfigOptionCategory};
use anyhow::Context;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use tokio::process::Command;
use tokio::sync::mpsc::unbounded_channel;
use tokio::task::JoinSet;
use tracing::{info, warn};

use crate::acp::{self, AcpError, Caps, Choice, Connection, Modes, OPEN, Policy, event};
use crate::check::{self, Checks, Fit};
use crate::home;

const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
const SETTINGS: &str = "agents.json";

/// Role settings: an ACP session mode (or `mode` config value) and extra start-command arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Params {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Decl {
    pub id: String,
    pub name: String,
    pub detect: String,
    pub command: Vec<String>,
    #[serde(default, skip_serializing_if = "Params::is_unset")]
    pub main: Params,
    #[serde(default, skip_serializing_if = "Params::is_unset")]
    pub worker: Params,
}

impl Params {
    fn is_unset(&self) -> bool {
        self.mode.is_none() && self.args.is_empty()
    }
}

fn decl(id: &str, name: &str, command: &[&str], mode: Option<&str>, args: &[&str]) -> Decl {
    Decl {
        id: id.to_owned(),
        name: name.to_owned(),
        detect: id.to_owned(),
        command: command.iter().map(|&s| s.to_owned()).collect(),
        main: Params::default(),
        worker: Params { mode: mode.map(str::to_owned), args: args.iter().map(|&s| s.to_owned()).collect() },
    }
}

/// The 10 built-in agents of the PRD core table, with the Worker params measured in experiment 4 and T12.
pub fn builtin() -> Vec<Decl> {
    vec![
        decl("claude", "Claude Code", &["npx", "-y", "@agentclientprotocol/claude-agent-acp"], Some("default"), &[]),
        decl("codex", "Codex", &["npx", "-y", "@agentclientprotocol/codex-acp"], Some("read-only"), &[]),
        decl("agy", "Antigravity", &["agy", "acp"], Some("default"), &["--sandbox"]),
        decl("opencode", "OpenCode", &["opencode", "acp"], Some("plan"), &[]),
        decl("pi", "pi", &["npx", "-y", "pi-acp"], None, &[]),
        decl("omp", "omp", &["omp", "--mode", "acp"], None, &[]),
        decl("devin", "Devin", &["devin", "acp"], None, &[]),
        decl("grok", "Grok Build", &["npx", "-y", "@xai-official/grok", "agent", "stdio"], None, &[]),
        decl("droid", "Factory", &["droid", "exec", "--output-format", "acp-daemon"], None, &[]),
        decl("kimi", "Kimi Code", &["kimi", "acp"], None, &[]),
    ]
}

/// The session modes in which `agent` runs everything without asking (A108); Kimi's `yolo` still asks and the `auto` of others is not one.
pub fn full_modes(agent: &str) -> &'static [&'static str] {
    match agent {
        "kimi" => &["auto"],
        _ => &["bypassPermissions", "agent-full-access", "bypass", "auto-high"],
    }
}

/// An agent whose detect executable resolved on PATH.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Found {
    pub id: String,
    pub path: PathBuf,
    pub version: Result<String, String>,
}

/// Finds `detect` on `path`; a bare name is not looked up on a PATH that names no directory, where the lookup would fall back to the working directory.
pub fn which(detect: &str, path: &OsStr) -> Result<PathBuf, String> {
    if Path::new(detect).components().count() == 1 && std::env::split_paths(path).all(|p| p.as_os_str().is_empty()) {
        return Err(format!("PATH {path:?} names no directory"));
    }
    which::which_in(detect, Some(path), ".").map_err(|e| e.to_string())
}

/// Resolves every declaration's detect executable on `path` (a PATH value) and reads `--version` concurrently.
pub async fn scan(decls: &[Decl], path: &OsStr) -> Result<Vec<Found>, AcpError> {
    #[cfg(windows)]
    crate::job::contain().map_err(AcpError::ProcessGroup)?;
    let mut jobs = JoinSet::new();
    for (i, d) in decls.iter().enumerate() {
        match which(&d.detect, path) {
            Ok(path) => {
                let id = d.id.clone();
                jobs.spawn(async move { (i, Found { version: version(&path, VERSION_TIMEOUT).await, id, path }) });
            }
            Err(e) => info!(agent = %d.id, detect = %d.detect, error = %e, "agent not installed"),
        }
    }
    let mut found = jobs.join_all().await;
    found.sort_by_key(|(i, _)| *i);
    for (_, f) in &found {
        match &f.version {
            Ok(v) => info!(agent = %f.id, path = %f.path.display(), version = %v, "agent found"),
            Err(e) => warn!(agent = %f.id, path = %f.path.display(), error = %e, "agent found; version unknown"),
        }
    }
    Ok(found.into_iter().map(|(_, f)| f).collect())
}

/// Probes `<path> --version` with the standard timeout and process-tree cleanup.
pub(crate) async fn probe_version(path: &Path) -> Result<String, String> {
    version(path, VERSION_TIMEOUT).await
}

/// Runs `--version`; on timeout the whole process tree is killed, including children of PATH shims.
async fn version(path: &Path, limit: Duration) -> Result<String, String> {
    let mut cmd = Command::new(path);
    cmd.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Unix leaves the leader to the group kill: a leader killed first turns the group into a zombie, which macOS refuses with EPERM.
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED).kill_on_drop(true);
    }
    #[cfg_attr(windows, allow(unused_mut))]
    let mut child = cmd.spawn().map_err(|e| format!("--version: {e}"))?;
    let pid = child.id().ok_or("--version exited before it was tracked")?;
    #[cfg(windows)]
    let _tree = crate::job::adopt(child.raw_handle().ok_or("--version has no process handle")?, pid)?;
    #[cfg(windows)]
    let out = tokio::time::timeout(limit, child.wait_with_output()).await;
    #[cfg(unix)]
    let mut group = Group(Some(pid));
    #[cfg(unix)]
    let out = tokio::time::timeout(limit, exited(&mut child, pid)).await;
    let out = match out {
        Ok(out) => out.map_err(|e| format!("--version: {e}"))?,
        Err(_) => return Err(format!("--version did not exit within {} s; its process tree was killed", limit.as_secs())),
    };
    let stream = if out.stdout.trim_ascii().is_empty() { &out.stderr } else { &out.stdout };
    let text = String::from_utf8_lossy(stream);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty());
    let result = match (out.status.success(), line) {
        (true, Some(l)) => Ok(l.to_owned()),
        (true, None) => Err("--version printed nothing".to_owned()),
        (false, l) => Err(format!("--version exited with {}: {}", out.status, l.unwrap_or_default())),
    };
    #[cfg(unix)]
    {
        if result.is_ok() {
            group.0.take();
        }
        drop(group);
        child.wait().await.map_err(|e| format!("--version: {e}"))?;
    }
    result
}

/// Reads the probe's output and waits for it to exit without reaping it, so its group id stays reserved until the group is killed.
#[cfg(unix)]
async fn exited(child: &mut tokio::process::Child, pid: u32) -> std::io::Result<std::process::Output> {
    use std::os::unix::process::ExitStatusExt;
    use tokio::io::AsyncReadExt;
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let read = async {
        if let Some(o) = out.as_mut() {
            o.read_to_end(&mut stdout).await?;
        }
        std::io::Result::Ok(())
    };
    let read_err = async {
        if let Some(e) = err.as_mut() {
            e.read_to_end(&mut stderr).await?;
        }
        std::io::Result::Ok(())
    };
    let wait = tokio::task::spawn_blocking(move || loop {
        // SAFETY: zeroed siginfo_t is a valid out-parameter; WNOWAIT leaves the child for `Child::wait` to reap.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        if unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT) } == 0 {
            // SAFETY: waitid filled `info` for an exited child.
            let (code, status) = unsafe { (info.si_code, info.si_status()) };
            let raw = if code == libc::CLD_EXITED { (status & 0xff) << 8 } else { status & 0x7f };
            return Ok(std::process::ExitStatus::from_raw(raw));
        }
        let e = std::io::Error::last_os_error();
        if e.kind() != std::io::ErrorKind::Interrupted {
            return Err(e);
        }
    });
    let (read, read_err, status) = tokio::join!(read, read_err, wait);
    read?;
    read_err?;
    let status = status.map_err(std::io::Error::other)??;
    Ok(std::process::Output { status, stdout, stderr })
}

/// Kills the probe's process group unless the probe gave a version: timeout, error, failure exit, no output, or a cancelled future.
#[cfg(unix)]
pub(crate) struct Group(pub(crate) Option<u32>);

#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        let Some(pid) = self.0 else { return };
        let Ok(group) = i32::try_from(pid) else { return warn!(pid, "process group id out of range") };
        // SAFETY: killpg only sends a signal; the group was created for this probe by process_group(0).
        if unsafe { libc::killpg(group, libc::SIGKILL) } == 0 {
            return info!(pid, "--version process group killed");
        }
        let error = std::io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::ESRCH) => {}
            // macOS answers EPERM when the group holds only exited, unreaped members.
            Some(libc::EPERM) if cfg!(target_os = "macos") => info!(pid, "--version process group holds only exited processes"),
            _ => warn!(pid, %error, "cannot kill --version process group"),
        }
    }
}

/// Models (`model` category) and the current model's thought levels (`thought_level` category).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
pub struct Catalog {
    pub models: Vec<Choice>,
    pub current: Option<String>,
    pub levels: Vec<Choice>,
}

/// Reads a catalog from any option list; after setting a model, the response's list gives its levels.
pub fn read(options: &[SessionConfigOption]) -> Catalog {
    let model = event::option(options, SessionConfigOptionCategory::Model);
    Catalog {
        models: model.map(event::choices).unwrap_or_default(),
        current: model.and_then(event::current),
        levels: event::option(options, SessionConfigOptionCategory::ThoughtLevel).map(event::choices).unwrap_or_default(),
    }
}

/// Opens a main session on a fresh agent process and reads its catalog; the capabilities survive a failed session (such as one needing login) once `initialize` succeeded. Each step fails after `OPEN`.
pub async fn catalog(decl: &Decl, cwd: &Path) -> (Option<Caps>, Result<Catalog, AcpError>) {
    let (tx, _rx) = unbounded_channel();
    let agent = match acp::within(OPEN, "initialize", Connection::start(&decl.command, &decl.main.args, tx)).await {
        Ok(agent) => agent,
        Err(e) => {
            warn!(agent = %decl.id, error = %e, "catalog agent did not start");
            return (None, Err(e));
        }
    };
    let session = acp::within(OPEN, "session/new", agent.new_session(cwd, Policy::Approve, Modes { main: decl.main.mode.as_deref(), ..Modes::default() }, Vec::new())).await;
    if let Err(e) = agent.close().await {
        warn!(agent = %decl.id, error = %e, "agent exited uncleanly after the catalog session");
    }
    let caps = agent.caps(session.as_ref().map(|s| s.modes.clone()).unwrap_or_default());
    info!(agent = %decl.id, resume = caps.resume, fork = caps.fork, image = caps.image, resource = caps.resource, modes = caps.modes.len(), auth = caps.auth.len(), opened = session.is_ok(), "agent capabilities read");
    let session = match session {
        Ok(session) => session,
        Err(e) => return (Some(caps), Err(e)),
    };
    let catalog = read(&session.config);
    if catalog.models.is_empty() {
        info!(agent = %decl.id, "agent offers no model option; models are added by id");
    }
    info!(agent = %decl.id, models = catalog.models.len(), current = ?catalog.current, levels = catalog.levels.len(), "model catalog read");
    (Some(caps), Ok(catalog))
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Enabled {
    pub on: bool,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub manual: Vec<String>,
}

/// User choices kept in `agents.json`: added agents, enabled agents, enabled and hand-added models.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub custom: Vec<Decl>,
    #[serde(default)]
    pub agents: BTreeMap<String, Enabled>,
    /// Self-check results of added agents.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub checks: BTreeMap<String, Checks>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentError {
    Unknown(String),
    Builtin(String),
    Duplicate(String),
    Invalid { field: &'static str, value: String },
    NotInstalled(String),
    Disabled(String),
    UnknownModel { agent: String, model: String },
    ModelDisabled { agent: String, model: String },
    Unusable(String),
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unknown(id) => write!(f, "no agent declared with id {id}"),
            Self::Builtin(id) => write!(f, "{id} is a built-in agent"),
            Self::Duplicate(id) => write!(f, "agent id {id} is already declared"),
            Self::Invalid { field, value } => write!(f, "invalid {field}: {value:?}"),
            Self::NotInstalled(id) => write!(f, "agent {id} is not installed"),
            Self::Disabled(id) => write!(f, "agent {id} is not enabled"),
            Self::UnknownModel { agent, model } => write!(f, "agent {agent} has no model {model}"),
            Self::ModelDisabled { agent, model } => write!(f, "model {model} of agent {agent} is not enabled"),
            Self::Unusable(id) => write!(f, "agent {id} failed streaming, resume or full-auto in its self-check"),
        }
    }
}

impl std::error::Error for AgentError {}

fn word(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_graphic())
}

fn check(field: &'static str, value: &str, ok: bool) -> Result<(), AgentError> {
    if ok { Ok(()) } else { Err(AgentError::Invalid { field, value: value.to_owned() }) }
}

fn check_params(params: &Params) -> Result<(), AgentError> {
    if let Some(mode) = &params.mode {
        check("mode", mode, word(mode))?;
    }
    params.args.iter().try_for_each(|a| check("args", a, !a.is_empty()))
}

fn check_model(model: &str) -> Result<(), AgentError> {
    check("model", model, word(model))
}

/// Field rules for any declaration, built-in or custom.
fn check_decl(decl: &Decl) -> Result<(), AgentError> {
    let id_ok = !decl.id.is_empty() && decl.id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    check("id", &decl.id, id_ok)?;
    check("name", &decl.name, !decl.name.trim().is_empty())?;
    check("detect", &decl.detect, word(&decl.detect))?;
    let program = decl.command.first().map(String::as_str).unwrap_or_default();
    check("command", program, word(program))?;
    decl.command.iter().try_for_each(|a| check("command", a, !a.is_empty()))?;
    check_params(&decl.main)?;
    check_params(&decl.worker)
}

impl Settings {
    /// Reads `agents.json` and applies the same checks as the editing calls, after dropping what a release that adds or removes built-in agents left behind.
    pub fn load(dir: &Path) -> anyhow::Result<Self> {
        let path = dir.join(SETTINGS);
        let raw: Self = match std::fs::read(&path) {
            Ok(body) => serde_json::from_slice(&body).with_context(|| path.display().to_string())?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e).with_context(|| path.display().to_string()),
        };
        raw.upgraded().checked().with_context(|| path.display().to_string())
    }

    /// Drops an added agent whose id a built-in agent now has (the built-in takes over its enabled state) and the enabled state and self-check results of ids nothing declares, logging each.
    fn upgraded(mut self) -> Self {
        let builtin = builtin();
        self.custom.retain(|d| {
            let taken = builtin.iter().any(|b| b.id == d.id);
            if taken {
                warn!(agent = %d.id, "added agent dropped: a built-in agent now has its id");
            }
            !taken
        });
        let custom = &self.custom;
        self.agents.retain(|id, _| {
            let declared = builtin.iter().chain(custom).any(|d| d.id == *id);
            if !declared {
                warn!(agent = %id, "enabled state dropped: no agent has this id");
            }
            declared
        });
        self.checks.retain(|id, _| {
            let added = custom.iter().any(|d| d.id == *id);
            if !added {
                warn!(agent = %id, "self-check results dropped: no added agent has this id");
            }
            added
        });
        self
    }

    /// The rules `load` and `save` share, so a saved file always loads again.
    fn checked(self) -> Result<Self, AgentError> {
        let mut settings = Self::default();
        for decl in self.custom {
            settings.check_new(&decl)?;
            settings.custom.push(decl);
        }
        for (id, entry) in self.agents {
            settings.declared(&id)?;
            entry.models.iter().chain(&entry.manual).try_for_each(|m| check_model(m))?;
            settings.agents.insert(id, entry);
        }
        for (id, checks) in self.checks {
            if !settings.custom.iter().any(|d| d.id == id) {
                return Err(AgentError::Unknown(id));
            }
            settings.checks.insert(id, checks);
        }
        Ok(settings)
    }

    pub fn save(&self, dir: &Path) -> anyhow::Result<()> {
        let path = dir.join(SETTINGS);
        self.clone().checked().with_context(|| path.display().to_string())?;
        let body = serde_json::to_vec_pretty(self)?;
        home::write_file(&path, &body).with_context(|| path.display().to_string())
    }

    /// Built-in declarations followed by the user's.
    pub fn decls(&self) -> Vec<Decl> {
        builtin().into_iter().chain(self.custom.iter().cloned()).collect()
    }

    fn declared(&self, id: &str) -> Result<(), AgentError> {
        if self.decls().iter().any(|d| d.id == id) { Ok(()) } else { Err(AgentError::Unknown(id.to_owned())) }
    }

    fn check_new(&self, decl: &Decl) -> Result<(), AgentError> {
        check_decl(decl)?;
        if self.decls().iter().any(|d| d.id == decl.id) { Err(AgentError::Duplicate(decl.id.clone())) } else { Ok(()) }
    }

    pub fn add_custom(&mut self, decl: Decl) -> Result<(), AgentError> {
        self.check_new(&decl)?;
        info!(agent = %decl.id, command = ?decl.command, "custom agent added");
        self.custom.push(decl);
        Ok(())
    }

    pub fn remove_custom(&mut self, id: &str) -> Result<(), AgentError> {
        if builtin().iter().any(|d| d.id == id) {
            return Err(AgentError::Builtin(id.to_owned()));
        }
        let before = self.custom.len();
        self.custom.retain(|d| d.id != id);
        if self.custom.len() == before {
            return Err(AgentError::Unknown(id.to_owned()));
        }
        self.agents.remove(id);
        self.checks.remove(id);
        info!(agent = %id, "custom agent removed");
        Ok(())
    }

    /// Self-check results: shipped for built-in agents, stored for added ones; None when never checked.
    pub fn checks(&self, id: &str) -> Option<Checks> {
        match builtin().iter().any(|d| d.id == id) {
            true => check::shipped(id),
            false => self.checks.get(id).cloned(),
        }
    }

    pub fn fit(&self, id: &str) -> Fit {
        Fit::of(self.checks(id).as_ref())
    }

    /// Stores results for `decl` if it is still the added declaration with that id; false when it was removed or replaced.
    pub fn set_checks(&mut self, decl: &Decl, checks: Checks) -> bool {
        if !self.custom.contains(decl) {
            return false;
        }
        self.checks.insert(decl.id.clone(), checks);
        true
    }

    /// Turns an agent on or off; turning on needs it found on PATH and not failed by its self-check. Model choices survive turning off.
    pub fn set_agent(&mut self, id: &str, on: bool, found: &[Found]) -> Result<(), AgentError> {
        self.declared(id)?;
        if on && !found.iter().any(|f| f.id == id) {
            return Err(AgentError::NotInstalled(id.to_owned()));
        }
        if on && self.fit(id) == Fit::Unusable {
            return Err(AgentError::Unusable(id.to_owned()));
        }
        self.agents.entry(id.to_owned()).or_default().on = on;
        info!(agent = %id, on, "agent enabled state set");
        Ok(())
    }

    fn enabled(&mut self, agent: &str) -> Result<&mut Enabled, AgentError> {
        self.declared(agent)?;
        self.agents.get_mut(agent).filter(|e| e.on).ok_or_else(|| AgentError::Disabled(agent.to_owned()))
    }

    /// Turns a model on or off; turning on needs it in the agent's catalog or added by id.
    pub fn set_model(&mut self, agent: &str, model: &str, on: bool, catalog: &[Choice]) -> Result<(), AgentError> {
        check_model(model)?;
        let entry = self.enabled(agent)?;
        if on && !catalog.iter().any(|m| m.id == model) && !entry.manual.iter().any(|m| m == model) {
            return Err(AgentError::UnknownModel { agent: agent.to_owned(), model: model.to_owned() });
        }
        entry.models.retain(|m| m != model);
        if on {
            entry.models.push(model.to_owned());
        }
        info!(%agent, %model, on, "model enabled state set");
        Ok(())
    }

    /// Adds a model id the agent does not list, and turns it on.
    pub fn add_model(&mut self, agent: &str, model: &str) -> Result<(), AgentError> {
        check_model(model)?;
        let entry = self.enabled(agent)?;
        if !entry.manual.iter().any(|m| m == model) {
            entry.manual.push(model.to_owned());
        }
        if !entry.models.iter().any(|m| m == model) {
            entry.models.push(model.to_owned());
        }
        info!(%agent, %model, "model added by id");
        Ok(())
    }

    /// The declaration a session may start: an enabled agent and, if given, one of its enabled models.
    pub fn usable(&self, agent: &str, model: Option<&str>) -> Result<Decl, AgentError> {
        let decl = self.decls().into_iter().find(|d| d.id == agent).ok_or_else(|| AgentError::Unknown(agent.to_owned()))?;
        let entry = self.agents.get(agent).filter(|e| e.on).ok_or_else(|| AgentError::Disabled(agent.to_owned()))?;
        if self.fit(agent) == Fit::Unusable {
            return Err(AgentError::Unusable(agent.to_owned()));
        }
        match model {
            Some(m) if !entry.models.iter().any(|x| x == m) => Err(AgentError::ModelDisabled { agent: agent.to_owned(), model: m.to_owned() }),
            _ => Ok(decl),
        }
    }

    /// Enabled agents that are installed, with their enabled models: what selectors may offer.
    pub fn selectable(&self, found: &[Found]) -> Vec<(String, Vec<String>)> {
        self.decls()
            .into_iter()
            .filter(|d| found.iter().any(|f| f.id == d.id))
            .filter_map(|d| self.agents.get(&d.id).filter(|e| e.on).map(|e| (d.id, e.models.clone())))
            .collect()
    }
}

#[cfg(test)]
mod props;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn found(id: &str) -> Found {
        Found { id: id.to_owned(), path: PathBuf::from(id), version: Ok("1.0".to_owned()) }
    }

    fn custom(id: &str) -> Decl {
        decl(id, "Mine", &["mine", "acp"], Some("ask"), &["--read-only"])
    }

    fn model(id: &str) -> Choice {
        Choice { id: id.to_owned(), name: id.to_uppercase() }
    }

    #[test]
    fn builtin_matches_prd_table_and_worker_params() {
        let all = builtin();
        let ids: Vec<&str> = all.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, ["claude", "codex", "agy", "opencode", "pi", "omp", "devin", "grok", "droid", "kimi"]);
        assert!(all.iter().all(|d| d.detect == d.id && d.main == Params::default()));
        all.iter().try_for_each(check_decl).unwrap();
        let worker = |id: &str| all.iter().find(|d| d.id == id).map(|d| (d.worker.mode.clone(), d.worker.args.clone())).unwrap();
        assert_eq!(worker("claude"), (Some("default".into()), vec![]));
        assert_eq!(worker("codex"), (Some("read-only".into()), vec![]));
        assert_eq!(worker("agy"), (Some("default".into()), vec!["--sandbox".into()]));
        assert_eq!(worker("opencode"), (Some("plan".into()), vec![]));
        assert_eq!(all[0].command, ["npx", "-y", "@agentclientprotocol/claude-agent-acp"]);
        assert_eq!(all[8].command, ["droid", "exec", "--output-format", "acp-daemon"]);
    }

    #[test]
    fn custom_agents_are_validated_and_unique() {
        let mut s = Settings::default();
        s.add_custom(custom("mine")).unwrap();
        assert_eq!(s.decls().len(), 11);
        assert_eq!(s.add_custom(custom("mine")), Err(AgentError::Duplicate("mine".into())));
        assert_eq!(s.add_custom(custom("claude")), Err(AgentError::Duplicate("claude".into())));
        assert!(matches!(s.add_custom(custom("My Agent")), Err(AgentError::Invalid { field: "id", .. })));
        let mut no_command = custom("bare");
        no_command.command.clear();
        assert!(matches!(s.add_custom(no_command), Err(AgentError::Invalid { field: "command", .. })));
        let mut spaced = custom("spaced");
        spaced.detect = "my agent".into();
        assert!(matches!(s.add_custom(spaced), Err(AgentError::Invalid { field: "detect", .. })));
        let mut blank_mode = custom("blank");
        blank_mode.worker.mode = Some(String::new());
        assert!(matches!(s.add_custom(blank_mode), Err(AgentError::Invalid { field: "mode", .. })));
        assert_eq!(s.remove_custom("claude"), Err(AgentError::Builtin("claude".into())));
        assert_eq!(s.remove_custom("none"), Err(AgentError::Unknown("none".into())));
        s.set_agent("mine", true, &[found("mine")]).unwrap();
        s.remove_custom("mine").unwrap();
        assert_eq!((s.decls().len(), s.agents.get("mine")), (10, None));
    }

    #[test]
    fn self_checks_belong_to_the_added_declaration_and_gate_enabling() {
        let fail = || check::Outcome::Fail { detail: "x".into() };
        let unusable: Checks = check::ITEMS.into_iter().map(|i| (i, if i == check::Item::Auto { fail() } else { check::Outcome::Pass })).collect();
        let mut s = Settings::default();
        s.add_custom(custom("mine")).unwrap();
        assert_eq!(s.fit("mine"), Fit::MainOnly);
        assert!(!s.set_checks(&custom("other"), unusable.clone()));
        let mut replaced = custom("mine");
        replaced.command.push("--x".into());
        assert!(!s.set_checks(&replaced, unusable.clone()));
        assert!(s.set_checks(&custom("mine"), unusable.clone()));
        assert_eq!(s.fit("mine"), Fit::Unusable);
        assert_eq!(s.set_agent("mine", true, &[found("mine")]), Err(AgentError::Unusable("mine".into())));
        let body = serde_json::to_value(&s).unwrap();
        assert_eq!(body["checks"]["mine"]["auto"], json!({"result": "fail", "detail": "x"}));
        let back: Settings = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(back.checked().unwrap(), s);
        s.remove_custom("mine").unwrap();
        assert!(s.checks.is_empty());
        let mut orphan = body;
        orphan["custom"] = json!([]);
        orphan["agents"] = json!({});
        let orphan: Settings = serde_json::from_value(orphan).unwrap();
        assert_eq!(orphan.checked(), Err(AgentError::Unknown("mine".into())));
    }

    #[test]
    fn agents_enable_before_models_and_only_when_installed() {
        let mut s = Settings::default();
        let catalog = [model("opus"), model("sonnet")];
        assert_eq!(s.set_agent("ghost", true, &[]), Err(AgentError::Unknown("ghost".into())));
        assert_eq!(s.set_agent("claude", true, &[found("codex")]), Err(AgentError::NotInstalled("claude".into())));
        assert_eq!(s.set_model("claude", "opus", true, &catalog), Err(AgentError::Disabled("claude".into())));
        s.set_agent("claude", true, &[found("claude")]).unwrap();
        s.set_model("claude", "opus", true, &catalog).unwrap();
        s.set_model("claude", "opus", true, &catalog).unwrap();
        let unknown = AgentError::UnknownModel { agent: "claude".into(), model: "gpt".into() };
        assert_eq!(s.set_model("claude", "gpt", true, &catalog), Err(unknown));
        s.add_model("claude", "opus-preview").unwrap();
        s.add_model("claude", "opus-preview").unwrap();
        assert!(matches!(s.add_model("claude", "two words"), Err(AgentError::Invalid { field: "model", .. })));
        let odd = [model("two words"), model("模型")];
        assert!(odd.iter().all(|m| matches!(s.set_model("claude", &m.id, true, &odd), Err(AgentError::Invalid { field: "model", .. }))));
        s.set_model("claude", "opus-preview", false, &[]).unwrap();
        s.set_model("claude", "opus-preview", true, &[]).unwrap();
        s.set_model("claude", "retired", false, &[]).unwrap();
        let e = &s.agents["claude"];
        assert_eq!((e.models.as_slice(), e.manual.as_slice()), (&["opus".to_owned(), "opus-preview".to_owned()][..], &["opus-preview".to_owned()][..]));
        s.set_agent("claude", false, &[]).unwrap();
        assert_eq!(s.agents["claude"].models.len(), 2);
        assert_eq!(s.selectable(&[found("claude")]), []);
        assert_eq!(s.usable("claude", None), Err(AgentError::Disabled("claude".into())));
        assert_eq!(s.usable("ghost", None), Err(AgentError::Unknown("ghost".into())));
        s.set_agent("claude", true, &[found("claude")]).unwrap();
        assert_eq!(s.usable("claude", None).map(|d| d.id), Ok("claude".to_owned()));
        assert_eq!(s.usable("claude", Some("opus")).map(|d| d.id), Ok("claude".to_owned()));
        assert_eq!(s.usable("claude", Some("sonnet")), Err(AgentError::ModelDisabled { agent: "claude".into(), model: "sonnet".into() }));
        assert_eq!(s.selectable(&[found("claude")]), [("claude".to_owned(), vec!["opus".to_owned(), "opus-preview".to_owned()])]);
        assert_eq!(s.selectable(&[]), []);
    }

    #[test]
    fn settings_round_trip_and_reject_invalid_files() {
        let dir = crate::repo_tmp("agents-settings");
        assert_eq!(Settings::load(&dir).unwrap(), Settings::default());
        let mut s = Settings::default();
        s.add_custom(custom("mine")).unwrap();
        s.set_agent("mine", true, &[found("mine")]).unwrap();
        s.add_model("mine", "m1").unwrap();
        s.save(&dir).unwrap();
        assert_eq!(Settings::load(&dir).unwrap(), s);
        let mut bad = s.clone();
        bad.agents.get_mut("mine").unwrap().models.push("two words".into());
        let refused = bad.save(&dir).map_err(|e| format!("{e:#}"));
        assert_eq!(Settings::load(&dir).unwrap(), s);
        let invalid = [
            "{".to_owned(),
            json!({"custom": [custom("mine"), custom("mine")]}).to_string(),
            json!({"agents": {"claude": {"on": true, "models": ["two words"]}}}).to_string(),
        ];
        let load = |body: &str| {
            std::fs::write(dir.join(SETTINGS), body).unwrap();
            Settings::load(&dir).map_err(|e| format!("{e:#}"))
        };
        let errors: Vec<String> = invalid.iter().map(|body| load(body).map_or_else(|e| e, |s| format!("loaded {s:?}"))).collect();
        let taken = load(&json!({"custom": [custom("claude")], "agents": {"claude": {"on": true}}, "checks": {"claude": {}}}).to_string());
        let gone = load(&json!({"agents": {"ghost": {"on": true}}, "checks": {"ghost": {}}}).to_string());
        std::fs::remove_dir_all(&dir).unwrap();
        for e in &errors {
            assert!(e.contains(SETTINGS) && !e.starts_with("loaded"), "{e}");
        }
        assert!(errors[1].contains("already declared") && errors[2].contains("model"), "{errors:?}");
        let on = Enabled { on: true, ..Enabled::default() };
        assert_eq!(taken, Ok(Settings { agents: BTreeMap::from([("claude".to_owned(), on)]), ..Settings::default() }), "the built-in takes over its id");
        assert_eq!(gone, Ok(Settings::default()), "entries of an id nothing declares are dropped");
        assert!(refused.as_ref().is_err_and(|e| e.contains(SETTINGS) && e.contains("model")), "{refused:?}");
    }

    #[test]
    fn catalog_reads_models_and_levels_by_category() {
        use agent_client_protocol::v1::schema::SessionConfigSelectOption;
        let select = |id: &'static str, category, current: &'static str, values: &[(&'static str, &'static str)]| {
            let options: Vec<SessionConfigSelectOption> = values.iter().map(|(v, n)| SessionConfigSelectOption::new(*v, *n)).collect();
            SessionConfigOption::select(id, id, current, options).category(category)
        };
        let options = [
            select("effort", SessionConfigOptionCategory::ThoughtLevel, "high", &[("low", "Low"), ("high", "High")]),
            select("llm", SessionConfigOptionCategory::Model, "opus", &[("opus", "OPUS"), ("haiku", "HAIKU")]),
        ];
        let c = read(&options);
        assert_eq!(c.models, [model("opus"), model("haiku")]);
        assert_eq!(c.current.as_deref(), Some("opus"));
        assert_eq!(c.levels.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(), ["low", "high"]);
        assert_eq!(read(&options[..1]).models, []);
        assert_eq!(read(&[]), Catalog::default());
    }

    /// Runs a probe whose shim and its child both write a marker after 4 s; `cancel` drops the probe future instead of timing out.
    async fn probe_leaves_no_process(name: &str, cancel: bool) -> Result<String, String> {
        let dir = crate::repo_tmp(name);
        let marker = dir.join("marker");
        #[cfg(windows)]
        let (agent, body) = (dir.join("slow.cmd"), "@start /b cmd /c \"ping -n 5 127.0.0.1 >nul & echo late > \"%~dp0marker\"\"\r\n@ping -n 6 127.0.0.1 >nul\r\n@echo late > \"%~dp0marker\"\r\n");
        #[cfg(unix)]
        let (agent, body) = (dir.join("slow"), "#!/bin/sh\n(sleep 4; touch \"$(dirname \"$0\")/marker\") &\nsleep 4\ntouch \"$(dirname \"$0\")/marker\"\n");
        crate::write_script(&agent, body);
        let started = std::time::Instant::now();
        let r = if cancel {
            let cancelled = tokio::time::timeout(Duration::from_secs(1), version(&agent, Duration::from_secs(30))).await;
            cancelled.map_or_else(|_| Err("probe future cancelled".to_owned()), |r| Ok(format!("probe returned {r:?}")))
        } else {
            version(&agent, Duration::from_secs(1)).await
        };
        let took = started.elapsed();
        tokio::time::sleep(Duration::from_secs(6)).await;
        let late = marker.exists();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(took < Duration::from_secs(3), "{took:?}");
        assert!(!late, "the probe or a descendant kept running");
        r
    }

    /// I43 (V56): an agent that never answers initialize ends the catalog with an error after OPEN instead of holding agents.list forever.
    #[tokio::test(start_paused = true)]
    async fn a_catalog_from_an_agent_that_never_initializes_fails_after_open() {
        let dir = crate::repo_tmp("agents-mute");
        #[cfg(windows)]
        let (agent, body) = (dir.join("mute.cmd"), "@ping -n 8 127.0.0.1 >nul\r\n");
        #[cfg(unix)]
        let (agent, body) = (dir.join("mute"), "#!/bin/sh\nsleep 7\n");
        crate::write_script(&agent, body);
        let d = decl("mute", "Mute", &[agent.to_str().unwrap()], None, &[]);
        let started = std::time::Instant::now();
        let (paused, real) = (tokio::time::Instant::now(), started);
        let (caps, r) = catalog(&d, &dir).await;
        let (waited, took) = (paused.elapsed(), real.elapsed());
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(caps.is_none(), "{caps:?}");
        assert!(r.as_ref().is_err_and(|e| e.to_string().contains("no answer to initialize within 300 s")), "{r:?}");
        assert!(waited >= crate::acp::OPEN && took < Duration::from_secs(5), "{waited:?} {took:?}");
    }

    /// I33 (V47): a probe that fails, by its exit code or by printing nothing, after starting a child with closed pipes leaves no process.
    #[cfg(unix)]
    #[tokio::test]
    async fn failed_version_probe_kills_its_detached_children() {
        let child = "(sleep 3; touch \"$(dirname \"$0\")/marker\") >/dev/null 2>&1 </dev/null &\n";
        for (name, tail, want) in [("agents-failed", "echo broken >&2\nexit 3\n", "--version exited with exit status: 3: broken"), ("agents-silent", "exit 0\n", "--version printed nothing")] {
            let dir = crate::repo_tmp(name);
            let agent = dir.join("failing");
            crate::write_script(&agent, &format!("#!/bin/sh\n{child}{tail}"));
            let r = version(&agent, Duration::from_secs(30)).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
            let late = dir.join("marker").exists();
            std::fs::remove_dir_all(&dir).unwrap();
            assert_eq!(r, Err(want.to_owned()), "{name}");
            assert!(!late, "{name}: a child of the failed probe kept running");
        }
    }

    #[tokio::test]
    async fn version_timeout_kills_the_whole_tree() {
        let r = probe_leaves_no_process("agents-version", false).await;
        assert!(r.as_ref().is_err_and(|e| e.contains("process tree was killed")), "{r:?}");
    }

    #[tokio::test]
    async fn cancelled_version_probe_kills_the_whole_tree() {
        let r = probe_leaves_no_process("agents-cancel", true).await;
        assert_eq!(r, Err("probe future cancelled".to_owned()));
    }

    #[tokio::test]
    async fn scan_reports_installed_agents_with_versions() {
        let cargo = decl("cargo", "Cargo", &["cargo"], None, &[]);
        let missing = decl("ely-missing-agent", "Missing", &["ely-missing-agent"], None, &[]);
        let found = scan(&[missing, cargo], &std::env::var_os("PATH").unwrap()).await.unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "cargo");
        assert!(found[0].version.as_ref().is_ok_and(|v| v.starts_with("cargo ")), "{:?}", found[0].version);
    }

    /// T17: a PATH without a directory looks no bare name up, so no agent comes from the working directory; a full path still resolves.
    #[tokio::test]
    async fn a_path_without_directories_finds_no_agent() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let real = std::env::var_os("PATH").unwrap();
        let cargo_path = which("cargo", &real).unwrap();
        assert!(which("cargo", OsStr::new("")).is_err() && which("cargo", OsStr::new(sep)).is_err());
        assert_eq!(which(cargo_path.to_str().unwrap(), OsStr::new("")), Ok(cargo_path.clone()), "a full path needs no PATH");
        let cargo = decl("cargo", "Cargo", &["cargo"], None, &[]);
        for path in ["", sep] {
            assert!(scan(std::slice::from_ref(&cargo), OsStr::new(path)).await.unwrap().is_empty());
            assert!(std::sync::Arc::new(crate::agents_cache::ScanCache::new()).scan(std::slice::from_ref(&cargo), OsStr::new(path), true).await.unwrap().is_empty());
        }
    }
}

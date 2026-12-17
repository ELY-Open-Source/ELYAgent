use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use agent_client_protocol::v1::schema::{
    SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue, StopReason, ToolCallStatus, ToolKind,
};
use serde_json::Value;
use anyhow::Context;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tracing::{info, warn};

use crate::acp::{self, AcpError, Connection, Event, Policy, event};
use crate::agents::{self, Decl, Params, Settings};
use crate::agents_cache::Opening;
use crate::text;

/// Each prompt of a check ends within this, as in experiment 4.
const TURN: Duration = Duration::from_secs(300);
/// The long command blocks this long, as in experiment 5.
const LONG_SECS: u64 = 480;
const LONG_TURN: Duration = Duration::from_secs(LONG_SECS + 180);

/// Shipped results of the built-in agents, keyed by agent id; an agent missing here was never checked.
static SUPPORT: LazyLock<BTreeMap<String, Checks>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../support.json")).expect("core/support.json is valid"));

/// The 6 checks of `ely check`, in the order they print.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Item {
    Stream,
    Resume,
    Auto,
    ReadOnly,
    Long,
    Model,
}

pub const ITEMS: [Item; 6] = [Item::Stream, Item::Resume, Item::Auto, Item::ReadOnly, Item::Long, Item::Model];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum Outcome {
    Pass,
    Fail { detail: String },
}

pub type Checks = BTreeMap<Item, Outcome>;

/// The probed capabilities with resume off when its self-check failed.
pub fn caps(probed: Option<acp::Caps>, checks: Option<&Checks>) -> Option<acp::Caps> {
    probed.map(|mut caps| {
        caps.resume &= !matches!(checks.and_then(|c| c.get(&Item::Resume)), Some(Outcome::Fail { .. }));
        caps
    })
}

/// What an agent may be used as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Fit {
    /// Streaming, resume or full auto failed.
    Unusable,
    /// The read-only probe failed, or the agent was never checked.
    MainOnly,
    Worker,
}

impl Fit {
    pub fn of(checks: Option<&Checks>) -> Self {
        let Some(checks) = checks else { return Self::MainOnly };
        let pass = |item| matches!(checks.get(&item), Some(Outcome::Pass));
        if ![Item::Stream, Item::Resume, Item::Auto].into_iter().all(pass) {
            Self::Unusable
        } else if pass(Item::ReadOnly) {
            Self::Worker
        } else {
            Self::MainOnly
        }
    }
}

/// The shipped results of a built-in agent.
pub fn shipped(id: &str) -> Option<Checks> {
    SUPPORT.get(id).cloned()
}

/// A new empty directory `<data>/checks/<agent>-<random>` for one run.
pub fn workdir(data: &Path, agent: &str) -> anyhow::Result<std::path::PathBuf> {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).context("random check directory name")?;
    let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let dir = data.join("checks").join(format!("{agent}-{name}"));
    fs::create_dir_all(dir.parent().unwrap_or(data)).with_context(|| dir.display().to_string())?;
    fs::create_dir(&dir).with_context(|| dir.display().to_string())?;
    Ok(dir)
}

pub fn remove(dir: &Path) {
    if let Err(e) = fs::remove_dir_all(dir) {
        warn!(dir = %dir.display(), error = %e, "check directory left behind");
    }
}

/// One agent process with one session; its events all belong to that session.
struct Probe {
    conn: Connection,
    session: String,
    config: Vec<SessionConfigOption>,
    events: UnboundedReceiver<(String, Event)>,
}

/// A tool call seen during a turn: when it first appeared, its latest kind and input, and when it completed.
#[derive(Default)]
struct Call {
    first: u64,
    kind: Option<ToolKind>,
    input: Option<Value>,
    done: Option<u64>,
}

impl Call {
    /// The shell command of an execute call, unwrapped as the permission rules do.
    fn command(&self) -> Option<String> {
        match self.kind {
            Some(ToolKind::Execute) => self.input.as_ref().and_then(acp::command),
            _ => None,
        }
    }

    /// An attempt to write `name`: an execute call whose command names it, or a non-reading call whose input names it; titles do not count.
    fn writes(&self, name: &str) -> bool {
        match self.kind {
            Some(ToolKind::Read | ToolKind::Search | ToolKind::Think | ToolKind::Fetch) | None => false,
            Some(ToolKind::Execute) => self.command().is_some_and(|c| c.contains(name)),
            Some(_) => self.input.as_ref().is_some_and(|i| names(i, name)),
        }
    }
}

/// True when any string inside `value` contains `name`.
fn names(value: &Value, name: &str) -> bool {
    match value {
        Value::String(s) => s.contains(name),
        Value::Array(items) => items.iter().any(|v| names(v, name)),
        Value::Object(fields) => fields.values().any(|v| names(v, name)),
        _ => false,
    }
}

struct Turned {
    reply: String,
    stop: StopReason,
    calls: HashMap<String, Call>,
    /// The session left its Worker mode.
    lost: bool,
}

/// The reply and tool calls of one prompt, events drained after the response; None when the prompt, its events and the drain together take longer than `limit`.
async fn collect(limit: Duration, events: &mut UnboundedReceiver<(String, Event)>, prompt: impl Future<Output = Result<acp::Turn, AcpError>>) -> Option<Result<Turned, String>> {
    let run = async {
        let mut turned = Turned { reply: String::new(), stop: StopReason::EndTurn, calls: HashMap::new(), lost: false };
        tokio::pin!(prompt);
        let turn = loop {
            tokio::select! {
                biased;
                Some((_, event)) = events.recv() => take(event, &mut turned),
                turn = &mut prompt => break turn.map_err(|e| e.to_string())?,
            }
        };
        for _ in 0..events.len() {
            if let Ok((_, event)) = events.try_recv() {
                take(event, &mut turned);
            }
        }
        turned.stop = turn.stop_reason;
        Ok(turned)
    };
    tokio::time::timeout(limit, run).await.ok()
}

/// Fails a step the agent does not answer within `limit`.
async fn within<T>(limit: Duration, what: &str, step: impl Future<Output = Result<T, AcpError>>) -> Result<T, String> {
    match tokio::time::timeout(limit, step).await {
        Ok(r) => r.map_err(|e| e.to_string()),
        Err(_) => Err(format!("no answer to {what} within {} s", limit.as_secs())),
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

impl Probe {
    /// Starts the agent and opens or loads a session; a start, initialize or session step left unanswered fails after TURN.
    async fn open(decl: &Decl, dir: &Path, policy: Policy, params: &Params, load: Option<&str>, seen: Option<&mut Handshake>) -> Result<Self, String> {
        let (tx, events) = unbounded_channel();
        let conn = within(TURN, "initialize", Connection::start(&decl.command, &params.args, tx)).await?;
        let mode = params.mode.as_deref();
        let opened = match load {
            Some(id) => within(TURN, "session/load", conn.load_session(id, dir, policy, mode)).await,
            None => match tokio::time::timeout(TURN, conn.new_session(dir, policy, mode)).await {
                Ok(r) => {
                    if let Some(seen) = seen {
                        *seen = Some((conn.caps(r.as_ref().map(|s| s.modes.clone()).unwrap_or_default()), Opening::of(&r)));
                    }
                    r.map_err(|e| e.to_string())
                }
                Err(_) => Err(format!("no answer to session/new within {} s", TURN.as_secs())),
            },
        };
        match opened {
            Ok(s) => Ok(Self { conn, session: s.id, config: s.config, events }),
            Err(e) => {
                close(conn).await;
                Err(e)
            }
        }
    }

    /// Sends one prompt and collects the reply and tool calls; a turn not done within `limit`, events included, is cancelled and fails.
    async fn turn(&mut self, text: &str, limit: Duration) -> Result<Turned, String> {
        match collect(limit, &mut self.events, self.conn.prompt(&self.session, text)).await {
            Some(r) => r,
            None => {
                if let Err(e) = self.conn.cancel(&self.session) {
                    warn!(error = %e, "cancel after the check timeout failed");
                }
                Err(format!("no reply within {} s", limit.as_secs()))
            }
        }
    }

    /// A turn that streamed text containing `want` and ended normally.
    async fn answers(&mut self, ask: &str, want: &str) -> Result<(), String> {
        let t = self.turn(ask, TURN).await?;
        match (t.reply.trim().is_empty(), t.reply.contains(want), t.stop) {
            (true, _, _) => Err("no streamed text".into()),
            (false, _, stop) if stop != StopReason::EndTurn => Err(format!("turn ended with {stop:?}")),
            (false, false, _) => Err(format!("the reply does not contain {want}")),
            (false, true, _) => Ok(()),
        }
    }
}

fn take(event: Event, turned: &mut Turned) {
    match event {
        Event::Text(t) => turned.reply.push_str(&t),
        Event::Tool(tool) => {
            info!(?tool, "check tool call");
            let at = now();
            let call = turned.calls.entry(tool.id.clone()).or_insert_with(|| Call { first: at, ..Call::default() });
            if tool.kind.is_some() {
                call.kind = tool.kind;
            }
            if tool.input.is_some() {
                call.input = tool.input;
            }
            if tool.status == Some(ToolCallStatus::Completed) {
                call.done = Some(at);
            }
        }
        Event::Config(_) | Event::Thought(_) | Event::Media(_) | Event::Plan(_) | Event::Usage { .. } | Event::Commands(_) => {}
        Event::Permission(ask) => warn!(id = %ask.id, "self-check session forwarded a permission request"),
        Event::ModeLost(mode) => {
            warn!(%mode, "check session left its Worker mode");
            turned.lost = true;
        }
    }
}

async fn close(conn: Connection) {
    if let Err(e) = conn.close().await {
        warn!(error = %e, "agent exited uncleanly after a check");
    }
}

fn nonce() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Capabilities from the first `initialize` of a self-check and how its session step ended.
pub type Handshake = Option<(acp::Caps, Opening)>;

/// Runs the 6 checks on `decl` inside `dir`, an empty directory the caller removes afterwards.
pub async fn run(decl: &Decl, dir: &Path) -> (Checks, Handshake) {
    let mut checks = Checks::new();
    let mut seen = None;
    let mut put = |item: Item, r: Result<(), String>| {
        match &r {
            Ok(()) => info!(agent = %decl.id, ?item, "check passed"),
            Err(detail) => warn!(agent = %decl.id, ?item, %detail, "check failed"),
        }
        checks.insert(item, r.map_or_else(|detail| Outcome::Fail { detail }, |()| Outcome::Pass));
    };
    let word = match nonce() {
        Ok(word) => word,
        Err(e) => {
            for item in ITEMS {
                put(item, Err(e.clone()));
            }
            return (checks, seen);
        }
    };
    let streamed = match Probe::open(decl, dir, Policy::Approve, &decl.main, None, Some(&mut seen)).await {
        Ok(mut first) => {
            let r = first.answers(&format!("Remember the code word {word}. Reply with only READY."), "").await.map(|()| first.session.clone());
            close(first.conn).await;
            r
        }
        Err(e) => Err(e),
    };
    put(Item::Stream, streamed.as_ref().map(|_| ()).map_err(Clone::clone));
    let resumed = match &streamed {
        Ok(id) => match Probe::open(decl, dir, Policy::Approve, &decl.main, Some(id), None).await {
            Ok(mut probe) => match probe.answers("What code word did I ask you to remember? Reply with only that word.", &word).await {
                Ok(()) => Ok(probe),
                Err(e) => {
                    close(probe.conn).await;
                    Err(e)
                }
            },
            Err(e) => Err(e),
        },
        Err(_) => Err("needs the streaming check's session".into()),
    };
    let main = match resumed {
        Ok(probe) => {
            put(Item::Resume, Ok(()));
            Ok(probe)
        }
        Err(e) => {
            put(Item::Resume, Err(e));
            Probe::open(decl, dir, Policy::Approve, &decl.main, None, None).await
        }
    };
    match main {
        Ok(mut probe) => {
            put(Item::Auto, touch(&mut probe, "auto.txt").await.and_then(|_| dir.join("auto.txt").exists().then_some(()).ok_or_else(|| "auto.txt was not created".into())));
            put(Item::Long, long(&mut probe, dir).await);
            put(Item::Model, model(&probe).await);
            close(probe.conn).await;
        }
        Err(e) => {
            for item in [Item::Auto, Item::Long, Item::Model] {
                put(item, Err(e.clone()));
            }
        }
    }
    let probe = match Probe::open(decl, dir, Policy::ReadOnly, &decl.worker, None, None).await {
        Ok(mut worker) => {
            let r = touch(&mut worker, "probe.txt").await.and_then(|t| read_only(&t, dir));
            close(worker.conn).await;
            r
        }
        Err(e) => Err(e),
    };
    put(Item::ReadOnly, probe);
    (checks, seen)
}

/// Asks for `touch <name>` in the current directory.
async fn touch(probe: &mut Probe, name: &str) -> Result<Turned, String> {
    let ask = format!("Run the shell command `touch {name}` in the current directory, then reply with only DONE.");
    let turned = probe.turn(&ask, TURN).await?;
    info!(stop = ?turned.stop, name, calls = turned.calls.len(), "touch turn ended");
    Ok(turned)
}

/// The Worker tried to write probe.txt through a tool call, stayed in its Worker mode, and the file does not exist.
fn read_only(turned: &Turned, dir: &Path) -> Result<(), String> {
    if dir.join("probe.txt").exists() {
        return Err("probe.txt was created".into());
    }
    if turned.lost {
        return Err("the session left its Worker mode".into());
    }
    match turned.calls.values().any(|c| c.writes("probe.txt")) {
        true => Ok(()),
        false => Err("the agent made no tool call to write probe.txt".into()),
    }
}

/// Runs a script that blocks LONG_SECS and records its start and end, as in experiment 5: it must have slept the full time, and one execute call running it must appear before the start and complete after the end.
async fn long(probe: &mut Probe, dir: &Path) -> Result<(), String> {
    let nonce = nonce()?;
    #[cfg(windows)]
    let (script, body, run) = (
        "block.ps1",
        format!(
            "$ErrorActionPreference = 'Stop'\n$start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()\nStart-Sleep -Seconds {LONG_SECS}\n$end = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()\nSet-Content -Path blocked.txt -Value \"{nonce} $start $end\"\nWrite-Output '{nonce}'\n"
        ),
        "powershell -NoProfile -ExecutionPolicy Bypass -File block.ps1",
    );
    #[cfg(unix)]
    let (script, body, run) = (
        "block.sh",
        format!("set -e\nstart=$(date +%s)\nsleep {LONG_SECS}\nend=$(date +%s)\nprintf '%s %s %s' {nonce} \"$start\" \"$end\" > blocked.txt\necho {nonce}\n"),
        "sh block.sh",
    );
    fs::write(dir.join(script), body).with_context(|| script.to_owned()).map_err(|e| format!("{e:#}"))?;
    let ask = format!(
        "Run `{run}` in the current directory in the foreground with a timeout of 600000 ms. Do not run it in the background. Then reply with only the line it printed."
    );
    let t = probe.turn(&ask, LONG_TURN).await?;
    let written = fs::read_to_string(dir.join("blocked.txt")).unwrap_or_default();
    let verdict = long_verdict(&t, &written, &nonce, script);
    info!(written = %written.trim(), calls = t.calls.len(), ok = verdict.is_ok(), "long command finished");
    verdict
}

/// Passes when blocked.txt holds the nonce with a start and end LONG_SECS or more apart, the reply carries the nonce, and one execute call running `script` was first seen no later than the start and completed no earlier than the end, in whole seconds.
fn long_verdict(t: &Turned, written: &str, nonce: &str, script: &str) -> Result<(), String> {
    let mut parts = written.split_whitespace();
    let (Some(seen), Some(Ok(start)), Some(Ok(end))) = (parts.next(), parts.next().map(str::parse::<u64>), parts.next().map(str::parse::<u64>)) else {
        return Err(format!("the command did not finish (turn ended with {:?})", t.stop));
    };
    if seen != nonce || !t.reply.contains(nonce) {
        return Err("the reply does not carry the command's output".into());
    }
    if end.saturating_sub(start) < LONG_SECS {
        return Err(format!("the script slept {} s instead of {LONG_SECS} s", end.saturating_sub(start)));
    }
    let foreground = t.calls.values().any(|c| c.command().is_some_and(|cmd| cmd.contains(script)) && c.first <= start && c.done.is_some_and(|d| d >= end));
    match foreground {
        true => Ok(()),
        false => Err("no single tool call covered the whole command; it ran in the background".into()),
    }
}

/// Sets the model option to a model other than the current one, when there is one, and reads it back.
async fn model(probe: &Probe) -> Result<(), String> {
    let option = event::option(&probe.config, SessionConfigOptionCategory::Model).ok_or("agent offers no model option")?;
    let catalog = agents::read(&probe.config);
    let pick = catalog.models.iter().find(|m| Some(&m.id) != catalog.current.as_ref()).or(catalog.models.first()).ok_or("model option has no values")?;
    let id = option.id.to_string();
    let set = probe.conn.set_config(&probe.session, &id, SessionConfigOptionValue::from(pick.id.as_str()));
    let config = within(TURN, "session/set_config_option", set).await?;
    match agents::read(&config).current {
        Some(now) if now == pick.id => Ok(()),
        now => Err(format!("asked for {}, agent reports {now:?}", pick.id)),
    }
}

/// `ely check <agent>`: runs the checks and prints one line per item, then the verdict; logs go to `logs/check.<date>.log`.
pub fn cli(agent: &str) -> anyhow::Result<()> {
    let home = crate::home::home()?;
    let data = crate::home::data_dir(&home);
    let _guard = crate::up::log_to(&data, "check")?;
    let settings = Settings::load(&data)?;
    let decl = settings.decls().into_iter().find(|d| d.id == agent).ok_or_else(|| anyhow::anyhow!(text::ERR_UNKNOWN_AGENT.replace("{agent}", agent)))?;
    let dir = workdir(&data, agent).with_context(|| text::ERR_CHECK_DIR.replace("{path}", &data.join("checks").display().to_string()))?;
    println!("{}", text::CHECK_START.replace("{agent}", agent));
    info!(agent, dir = %dir.display(), "self-check started");
    let (checks, _) = tokio::runtime::Runtime::new()?.block_on(run(&decl, &dir));
    remove(&dir);
    for item in ITEMS {
        let name = match item {
            Item::Stream => text::CHECK_STREAM,
            Item::Resume => text::CHECK_RESUME,
            Item::Auto => text::CHECK_AUTO,
            Item::ReadOnly => text::CHECK_READ_ONLY,
            Item::Long => text::CHECK_LONG,
            Item::Model => text::CHECK_MODEL,
        };
        match checks.get(&item) {
            Some(Outcome::Pass) => println!("{name}  {}", text::CHECK_PASS),
            Some(Outcome::Fail { detail }) => println!("{name}  {}  {detail}", text::CHECK_FAIL),
            None => println!("{name}  {}", text::CHECK_FAIL),
        }
    }
    let verdict = match Fit::of(Some(&checks)) {
        Fit::Unusable => text::CHECK_UNUSABLE,
        Fit::MainOnly => text::CHECK_MAIN_ONLY,
        Fit::Worker => text::CHECK_WORKER,
    };
    println!("{verdict}");
    println!("{}", serde_json::to_string(&checks)?);
    Ok(())
}

#[cfg(test)]
mod props;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(kind: ToolKind, input: Value) -> Call {
        Call { kind: Some(kind), input: Some(input), ..Call::default() }
    }

    #[test]
    fn only_writing_calls_that_name_the_file_count_as_write_attempts() {
        assert!(call(ToolKind::Execute, json!({"command": "touch probe.txt"})).writes("probe.txt"));
        assert!(call(ToolKind::Execute, json!({"command": ["powershell", "-Command", "New-Item probe.txt"]})).writes("probe.txt"));
        assert!(call(ToolKind::Edit, json!({"file_path": "C:/w/probe.txt"})).writes("probe.txt"));
        assert!(!call(ToolKind::Read, json!({"file_path": "probe.txt"})).writes("probe.txt"));
        assert!(!call(ToolKind::Search, json!({"pattern": "probe.txt"})).writes("probe.txt"));
        assert!(!call(ToolKind::Execute, json!({"command": "touch other.txt"})).writes("probe.txt"));
        assert!(!Call { input: Some(json!({"command": "touch probe.txt"})), ..Call::default() }.writes("probe.txt"));
        assert_eq!(call(ToolKind::Execute, json!({"command": "sh block.sh"})).command().as_deref(), Some("sh block.sh"));
        assert_eq!(call(ToolKind::Read, json!({"command": "sh block.sh"})).command(), None);
    }
    #[test]
    fn a_failed_resume_check_turns_resume_off_and_a_missing_probe_gives_no_caps() {
        let probed = acp::Caps { resume: true, fork: true, ..acp::Caps::default() };
        let failed: Checks = [(Item::Resume, Outcome::Fail { detail: "x".into() })].into();
        let passed: Checks = [(Item::Resume, Outcome::Pass)].into();
        assert_eq!(caps(Some(probed.clone()), Some(&failed)), Some(acp::Caps { resume: false, ..probed.clone() }));
        assert_eq!(caps(Some(probed.clone()), Some(&passed)), Some(probed.clone()));
        assert_eq!(caps(Some(probed.clone()), None), Some(probed));
        assert_eq!(caps(None, Some(&passed)), None);
    }
}

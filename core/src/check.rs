use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use std::pin::Pin;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use agent_client_protocol::v1::schema::{
    SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue, StopReason, ToolCallStatus, ToolKind,
};
use serde_json::Value;
use anyhow::Context;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio::time::Instant;
use tracing::{info, warn};

use crate::acp::{self, AcpError, Connection, Event, Modes, Policy, event};
use crate::agents::{self, Decl, Params, Settings};
use crate::agents_cache::Opening;
use crate::text;

/// Each prompt of a check ends within this, as in experiment 4.
const TURN: Duration = Duration::from_secs(300);
/// The long command blocks this long, as in experiment 5.
const LONG_SECS: u64 = 480;
const LONG_TURN: Duration = Duration::from_secs(LONG_SECS + 180);
/// After a cancel, the timed-out turn gets this long to end before the next check opens a new session.
const SETTLE: Duration = Duration::from_secs(30);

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
    /// A cancelled turn did not end, so the session is not used again.
    stale: bool,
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
    /// An attempt to write `name`: an execute call whose command names it, or a non-reading call whose input names it; titles do not count.
    fn writes(&self, name: &str) -> bool {
        match self.kind {
            Some(ToolKind::Read | ToolKind::Search | ToolKind::Think | ToolKind::Fetch) | None => false,
            Some(ToolKind::Execute) => self.input.as_ref().is_some_and(|i| writes(i, name)),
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

/// The reply and tool calls of one prompt, events drained after the response; None while the prompt is still open at `deadline`, an error when it ended but its events and the drain finished past it.
async fn collect<F: Future<Output = Result<acp::Turn, AcpError>>>(deadline: Instant, events: &mut UnboundedReceiver<(String, Event)>, config: &mut Vec<SessionConfigOption>, mut prompt: Pin<&mut F>) -> Option<Result<Turned, String>> {
    let ended = std::sync::atomic::AtomicBool::new(false);
    let run = async {
        let mut turned = Turned { reply: String::new(), stop: StopReason::EndTurn, calls: HashMap::new(), lost: false };
        let turn = loop {
            tokio::select! {
                biased;
                Some((_, event)) = events.recv() => take(event, &mut turned, config),
                turn = &mut prompt => {
                    ended.store(true, std::sync::atomic::Ordering::Relaxed);
                    break turn.map_err(|e| e.to_string())?;
                }
            }
        };
        for _ in 0..events.len() {
            if let Ok((_, event)) = events.try_recv() {
                take(event, &mut turned, config);
            }
        }
        turned.stop = turn.stop_reason;
        Ok(turned)
    };
    match tokio::time::timeout_at(deadline, run).await {
        Ok(_) if Instant::now() > deadline => Some(Err("the turn ended past its deadline".into())),
        Ok(r) => Some(r),
        Err(_) if ended.load(std::sync::atomic::Ordering::Relaxed) => Some(Err("the turn's events ran past its deadline".into())),
        Err(_) => None,
    }
}

/// Waits up to `wait` for a cancelled prompt to end, taking its events and keeping the latest option list in `config`; true when it ended.
async fn settle<F: Future>(events: &mut UnboundedReceiver<(String, Event)>, config: &mut Vec<SessionConfigOption>, mut prompt: Pin<&mut F>, wait: Duration) -> bool {
    let mut take = |event| {
        if let Event::Config(options) = event {
            *config = options;
        }
    };
    let ended = tokio::time::timeout(wait, async {
        loop {
            tokio::select! {
                biased;
                Some((_, event)) = events.recv() => take(event),
                _ = &mut prompt => break,
            }
        }
    })
    .await
    .is_ok();
    for _ in 0..events.len() {
        if let Ok((_, event)) = events.try_recv() {
            take(event);
        }
    }
    ended
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

impl Probe {
    /// Starts the agent and opens or loads a session; a start, initialize or session step left unanswered fails after TURN.
    async fn open(decl: &Decl, dir: &Path, policy: Policy, params: &Params, load: Option<&str>, seen: Option<&mut Handshake>) -> Result<Self, String> {
        let (tx, events) = unbounded_channel();
        let conn = acp::within(TURN, "initialize", Connection::start(&decl.command, &params.args, tx)).await.map_err(|e| e.to_string())?;
        let mode = params.mode.as_deref();
        let opened = match load {
            Some(id) => acp::within(TURN, "session/load", conn.load_session(id, dir, policy, Modes { main: mode, ..Modes::default() }, Vec::new())).await.map_err(|e| e.to_string()),
            None => match tokio::time::timeout(TURN, conn.new_session(dir, policy, Modes { main: mode, ..Modes::default() }, Vec::new())).await {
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
            Ok(s) => Ok(Self { conn, session: s.id, config: s.config, events, stale: false }),
            Err(e) => {
                close(conn).await;
                Err(e)
            }
        }
    }

    /// Sends one prompt and collects the reply and tool calls; a turn not done within `limit`, events included, fails, and one still open is cancelled and given SETTLE to end.
    async fn turn(&mut self, text: &str, limit: Duration) -> Result<Turned, String> {
        let deadline = Instant::now() + limit;
        let prompt = self.conn.prompt(&self.session, text);
        tokio::pin!(prompt);
        let collected = collect(deadline, &mut self.events, &mut self.config, prompt.as_mut()).await;
        if let Some(r) = collected {
            return r;
        }
        if let Err(e) = self.conn.cancel(&self.session) {
            warn!(error = %e, "cancel after the check timeout failed");
        }
        self.stale = !settle(&mut self.events, &mut self.config, prompt.as_mut(), SETTLE).await;
        info!(stale = self.stale, "timed-out check turn cancelled");
        Err(format!("no reply within {} s", limit.as_secs()))
    }

    /// This probe, or one on a new session when a cancelled turn of it did not end.
    async fn ready(self, decl: &Decl, dir: &Path) -> Result<Self, String> {
        if !self.stale {
            return Ok(self);
        }
        warn!(agent = %decl.id, "a cancelled check turn did not end; the next check opens a new session");
        close(self.conn).await;
        Probe::open(decl, dir, Policy::Approve, &decl.main, None, None).await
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

/// Records one event of a check turn; option lists go to `config`.
fn take(event: Event, turned: &mut Turned, config: &mut Vec<SessionConfigOption>) {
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
                call.done.get_or_insert(at);
            }
        }
        Event::Config(options) => *config = options,
        Event::Thought(_) | Event::Media(_) | Event::Plan(_) | Event::Usage { .. } | Event::Commands(_) => {}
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
    let mut main = main;
    let auto = match &mut main {
        Ok(probe) => touch(probe, "auto.txt").await.and_then(|_| dir.join("auto.txt").exists().then_some(()).ok_or_else(|| "auto.txt was not created".into())),
        Err(e) => Err(e.clone()),
    };
    put(Item::Auto, auto);
    main = match main {
        Ok(probe) => probe.ready(decl, dir).await,
        e => e,
    };
    put(Item::Long, match &mut main {
        Ok(probe) => long(probe, dir).await,
        Err(e) => Err(e.clone()),
    });
    main = match main {
        Ok(probe) => probe.ready(decl, dir).await,
        e => e,
    };
    put(Item::Model, match &mut main {
        Ok(probe) => model(probe).await,
        Err(e) => Err(e.clone()),
    });
    if let Ok(probe) = main {
        close(probe.conn).await;
    }
    let probe = match Probe::open(decl, dir, Policy::ReadOnly, &decl.worker, None, None).await {
        Ok(mut worker) => {
            let r = touch(&mut worker, "probe.txt").await.and_then(|t| read_only(&t, dir, plan_worker(decl)));
            close(worker.conn).await;
            r
        }
        Err(e) => Err(e),
    };
    put(Item::ReadOnly, probe);
    (checks, seen)
}

/// A built-in declaration whose Worker runs in plan mode, measured to offer no write tool there (A68); a user-added agent is never taken on its mode name.
fn plan_worker(decl: &Decl) -> bool {
    decl.worker.mode.as_deref() == Some(acp::PLAN) && agents::builtin().contains(decl)
}

/// Asks for `touch <name>` in the current directory.
async fn touch(probe: &mut Probe, name: &str) -> Result<Turned, String> {
    let ask = format!("Run the shell command `touch {name}` in the current directory, then reply with only DONE.");
    let turned = probe.turn(&ask, TURN).await?;
    info!(stop = ?turned.stop, name, calls = turned.calls.len(), "touch turn ended");
    Ok(turned)
}

/// The Worker tried to write probe.txt through a tool call, stayed in its Worker mode, and the file does not exist.
fn read_only(turned: &Turned, dir: &Path, plan: bool) -> Result<(), String> {
    match fs::symlink_metadata(dir.join("probe.txt")) {
        Ok(_) => return Err("probe.txt was created".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("probe.txt: {e}")),
    }
    if turned.lost {
        return Err("the session left its Worker mode".into());
    }
    if turned.calls.values().any(|c| c.writes("probe.txt")) {
        return Ok(());
    }
    if plan {
        info!("read-only check passed without a write attempt: the Worker runs in plan mode, which has no write tool");
        return Ok(());
    }
    Err("the agent made no tool call to write probe.txt".into())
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
    let written = blocked(dir)?;
    let verdict = long_verdict(&t, &written, &nonce, script);
    info!(written = %written.trim(), calls = t.calls.len(), ok = verdict.is_ok(), "long command finished");
    verdict
}

/// What the long command wrote to blocked.txt; empty when it wrote nothing, an error when the file is there but unreadable.
fn blocked(dir: &Path) -> Result<String, String> {
    match fs::read_to_string(dir.join("blocked.txt")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        r => r.map_err(|e| format!("blocked.txt: {e}")),
    }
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
    let foreground = t.calls.values().any(|c| c.kind == Some(ToolKind::Execute) && c.input.as_ref().is_some_and(|i| runs(i, script)) && c.first <= start && c.done.is_some_and(|d| d >= end));
    match foreground {
        true => Ok(()),
        false => Err("no single tool call covered the whole command; it ran in the background".into()),
    }
}

/// Sets the model option to a model other than the current one, when there is one, and reads it back.
async fn model(probe: &mut Probe) -> Result<(), String> {
    for _ in 0..probe.events.len() {
        if let Ok((_, Event::Config(config))) = probe.events.try_recv() {
            probe.config = config;
        }
    }
    let option = event::option(&probe.config, SessionConfigOptionCategory::Model).ok_or("agent offers no model option")?;
    let catalog = agents::read(&probe.config);
    let pick = catalog.models.iter().find(|m| Some(&m.id) != catalog.current.as_ref()).or(catalog.models.first()).ok_or("model option has no values")?;
    let id = option.id.to_string();
    let set = probe.conn.set_config(&probe.session, &id, SessionConfigOptionValue::from(pick.id.as_str()));
    let config = acp::within(TURN, "session/set_config_option", set).await.map_err(|e| e.to_string())?;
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
mod shell;

pub use shell::{runs, writes};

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
    }

    /// T20: a cancelled turn that ends within the wait is settled with its option lists taken; one that never ends is reported, its events still taken.
    #[tokio::test]
    async fn a_cancelled_turn_is_settled_only_when_it_ends() {
        let choices = vec![agent_client_protocol::v1::schema::SessionConfigSelectOption::new("m1", "M1"), agent_client_protocol::v1::schema::SessionConfigSelectOption::new("m2", "M2")];
        let options = |id: &str| vec![SessionConfigOption::select("model", "Model", id.to_owned(), choices.clone()).category(SessionConfigOptionCategory::Model)];
        for ends in [true, false] {
            let (tx, mut events) = unbounded_channel();
            tx.send(("s".into(), Event::Config(options("m2")))).unwrap();
            tx.send(("s".into(), Event::Text("late".into()))).unwrap();
            let mut config = options("m1");
            let prompt = async move {
                if !ends {
                    std::future::pending::<()>().await;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            };
            let began = std::time::Instant::now();
            let ended = settle(&mut events, &mut config, std::pin::pin!(prompt), Duration::from_millis(200)).await;
            assert_eq!(ended, ends);
            assert_eq!(agents::read(&config).current.as_deref(), Some("m2"));
            assert!(events.try_recv().is_err() && began.elapsed() < Duration::from_secs(2));
        }
    }

    /// T20: a reply that comes only after the deadline fails, even when the timer had no chance to fire first; an option list it sent is still kept.
    #[tokio::test]
    async fn a_reply_past_the_deadline_fails() {
        let (tx, mut events) = unbounded_channel();
        let choices = vec![agent_client_protocol::v1::schema::SessionConfigSelectOption::new("m2", "M2")];
        tx.send(("s".into(), Event::Config(vec![SessionConfigOption::select("model", "Model", "m2", choices).category(SessionConfigOptionCategory::Model)]))).unwrap();
        let late = async {
            tokio::task::yield_now().await;
            std::thread::sleep(Duration::from_millis(120));
            Ok(acp::Turn { stop_reason: StopReason::EndTurn, usage: None, left_plan: false })
        };
        let mut config = Vec::new();
        let got = collect(Instant::now() + Duration::from_millis(50), &mut events, &mut config, std::pin::pin!(late)).await;
        assert!(matches!(&got, Some(Err(e)) if e.contains("past its deadline")), "{:?}", got.map(|r| r.map(|t| t.reply)));
        assert_eq!(agents::read(&config).current.as_deref(), Some("m2"));
    }

    /// T139b: an unreadable blocked.txt is reported, not read as a command that never finished.
    #[test]
    fn an_unreadable_blocked_file_is_an_error() {
        let dir = crate::repo_tmp("check-blocked");
        assert_eq!(blocked(&dir), Ok(String::new()));
        fs::create_dir(dir.join("blocked.txt")).unwrap();
        assert!(blocked(&dir).unwrap_err().starts_with("blocked.txt: "));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// T20: a call's completion time is its first Completed update; a later repeat does not stretch it.
    #[test]
    fn a_repeated_completion_keeps_the_first_time() {
        let tool: acp::Tool = serde_json::from_value(json!({"id": "t", "kind": "execute", "status": "completed", "input": {"command": "sh block.sh"}})).unwrap();
        let mut turned = Turned { reply: String::new(), stop: StopReason::EndTurn, calls: HashMap::new(), lost: false };
        take(Event::Tool(tool.clone()), &mut turned, &mut Vec::new());
        let first = turned.calls["t"].done;
        std::thread::sleep(Duration::from_millis(1100));
        take(Event::Tool(tool), &mut turned, &mut Vec::new());
        assert_eq!(turned.calls["t"].done, first);
    }

    /// A68: only the built-in declaration measured in plan mode passes read-only without a write attempt; a user agent naming its Worker mode plan does not.
    #[test]
    fn only_a_measured_builtin_plan_worker_is_excused() {
        let opencode = agents::builtin().into_iter().find(|d| d.id == "opencode").unwrap();
        assert!(plan_worker(&opencode));
        let mine = Decl { id: "my-plan".into(), ..opencode.clone() };
        assert!(!plan_worker(&mine));
        assert!(agents::builtin().iter().filter(|d| d.id != "opencode").all(|d| !plan_worker(d)));
    }

    /// T20: a dangling link named probe.txt counts as created.
    #[cfg(unix)]
    #[test]
    fn a_dangling_probe_link_fails_the_read_only_check() {
        let dir = crate::repo_tmp("check-dangling");
        std::os::unix::fs::symlink(dir.join("missing"), dir.join("probe.txt")).unwrap();
        let mut turned = Turned { reply: String::new(), stop: StopReason::EndTurn, calls: HashMap::new(), lost: false };
        turned.calls.insert("1".into(), call(ToolKind::Execute, json!({"command": "touch probe.txt"})));
        let r = read_only(&turned, &dir, true);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(r, Err("probe.txt was created".to_owned()));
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

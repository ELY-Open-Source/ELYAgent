//! `ely ask`, `ely wait` and `ely tasks` talk to Core over loopback HTTP; `ely ask` prints `PENDING <ticket>` only once Core holds the ticket.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::protocol::{AutomationEntry, Rule, SkillEntry};
use crate::session::{AskError, Asked, BLOCK, new_id};
use crate::{home, text};

/// Core is asked to answer this much before the command's limit, so its answer arrives in time.
const MARGIN: Duration = Duration::from_secs(10);

#[derive(Debug, Serialize, Deserialize)]
pub struct AskRequest {
    /// Made by the command, so after a lost acknowledgement it can still ask Core whether the consult was queued.
    pub ticket: String,
    /// The session whose agent runs the command, from `ELY_SESSION`; without it the folder decides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    pub cwd: PathBuf,
    pub role: String,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WaitRequest {
    pub ticket: String,
    /// How long Core may wait for the reply; at most 480 s.
    pub ms: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TasksRequest {
    /// The session whose agent runs the command, from `ELY_SESSION`; without it the folder decides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    pub cwd: PathBuf,
    /// As given on the command line; relative paths start at `cwd`.
    pub path: PathBuf,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TasksReply {
    Registered { path: PathBuf, open: u32, done: u32, failed: u32 },
    Error(String),
}

/// What a main session asks of the automations in its folder; one it creates takes the session's folder, agent, model, level and permission mode.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum AutomationRequest {
    Create {
        session: String,
        name: String,
        prompt: String,
        rule: Rule,
        #[serde(default)]
        goal: bool,
    },
    List {
        session: String,
    },
    Delete {
        session: String,
        id: String,
    },
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationReply {
    Saved(Box<AutomationEntry>),
    Listed(Vec<AutomationEntry>),
    Deleted(String),
    Error(String),
}

/// The enabled skills a main session can use, or with `name` that one skill.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillRequest {
    pub session: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillReply {
    Listed(Vec<SkillEntry>),
    Skill { name: String, dir: String, body: String },
    Error(String),
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AskReply {
    /// The ticket is registered and the consult queued.
    Accepted,
    Reply(String),
    Pending(String),
    Error(String),
    NoTicket(String),
}

impl From<Result<Asked, AskError>> for AskReply {
    fn from(r: Result<Asked, AskError>) -> Self {
        match r {
            Ok(Asked::Reply(text)) => Self::Reply(text),
            Ok(Asked::Pending(ticket)) => Self::Pending(ticket),
            Err(e @ AskError::NoTicket(_)) => Self::NoTicket(e.to_string()),
            Err(e) => Self::Error(e.to_string()),
        }
    }
}

impl From<Result<(), AskError>> for AskReply {
    fn from(r: Result<(), AskError>) -> Self {
        match r {
            Ok(()) => Self::Accepted,
            Err(e) => Self::from(Err::<Asked, _>(e)),
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct CoreFile {
    pub(crate) port: u16,
    pub(crate) token: String,
}

/// How one request ended.
enum Sent<T = AskReply> {
    Answer(T),
    /// The request went out whole but no answer came: `timed_out` when the deadline passed.
    Unanswered { timed_out: bool, error: anyhow::Error },
}

pub fn ask(role: &str) -> anyhow::Result<()> {
    let deadline = Instant::now() + BLOCK;
    let message = stdin(deadline)?;
    if message.trim().is_empty() {
        bail!(text::ERR_EMPTY_MESSAGE);
    }
    let core = core()?;
    let cwd = std::env::current_dir().context("current directory")?;
    let ticket = new_id()?;
    let body = serde_json::to_string(&AskRequest { ticket: ticket.clone(), session: session(), cwd, role: role.to_owned(), message })?;
    match post(&core, "/api/ask", &body, deadline - MARGIN)? {
        Sent::Answer(AskReply::Accepted) => {}
        Sent::Answer(AskReply::Error(e) | AskReply::NoTicket(e)) => bail!(e),
        Sent::Answer(other) => bail!("unexpected answer from Core to ely ask: {other:?}"),
        Sent::Unanswered { error, .. } => match wait_until(&core, &ticket, deadline)? {
            Sent::Answer(AskReply::NoTicket(_)) => return Err(error.context("Core did not queue the request")),
            Sent::Unanswered { error: unread, .. } => return Err(unread.context(format!("Core confirmed neither the request nor ticket {ticket}: {error:#}"))),
            sent => return show(sent, &ticket),
        },
    }
    show(wait_until(&core, &ticket, deadline)?, &ticket)
}

pub fn wait(ticket: &str) -> anyhow::Result<()> {
    let deadline = Instant::now() + BLOCK;
    let core = core()?;
    show(wait_until(&core, ticket, deadline)?, ticket)
}

pub fn tasks(path: &std::path::Path) -> anyhow::Result<()> {
    let deadline = Instant::now() + BLOCK;
    let core = core()?;
    let cwd = std::env::current_dir().context("current directory")?;
    let body = serde_json::to_string(&TasksRequest { session: session(), cwd, path: path.to_owned() })?;
    match post(&core, "/api/tasks", &body, deadline)? {
        Sent::Answer(TasksReply::Registered { path, open, done, failed }) => {
            let line = text::TASKS_REGISTERED.replace("{path}", &path.display().to_string());
            println!("{}", line.replace("{open}", &open.to_string()).replace("{done}", &done.to_string()).replace("{failed}", &failed.to_string()));
            Ok(())
        }
        Sent::Answer(TasksReply::Error(e)) => bail!(e),
        Sent::Unanswered { error, .. } => Err(error),
    }
}

/// The session this command's agent works for.
fn session() -> Option<String> {
    std::env::var(crate::acp::SESSION_ENV).ok()
}

fn wait_until(core: &CoreFile, ticket: &str, deadline: Instant) -> anyhow::Result<Sent> {
    let ms = left(deadline).map_or(0, |d| d.saturating_sub(MARGIN).as_millis());
    let body = serde_json::to_string(&WaitRequest { ticket: ticket.to_owned(), ms: u64::try_from(ms)? })?;
    post(core, "/api/wait", &body, deadline)
}

/// Prints the reply, or `PENDING <ticket>` when the deadline passed; any other end exits non-zero.
fn show(sent: Sent, ticket: &str) -> anyhow::Result<()> {
    match sent {
        Sent::Answer(AskReply::Reply(text)) => println!("{text}"),
        Sent::Answer(AskReply::Pending(held)) if held == ticket => println!("PENDING {ticket}"),
        Sent::Answer(AskReply::Pending(held)) => bail!("Core answered for ticket {held} instead of {ticket}"),
        Sent::Unanswered { timed_out: true, .. } => println!("PENDING {ticket}"),
        Sent::Answer(AskReply::Error(e) | AskReply::NoTicket(e)) => bail!(e),
        Sent::Answer(AskReply::Accepted) => bail!("unexpected answer from Core to ely wait: accepted"),
        Sent::Unanswered { error, .. } => return Err(error),
    }
    Ok(())
}

fn left(deadline: Instant) -> Option<Duration> {
    deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero())
}

/// Reads all of stdin; input still open at the deadline is an error and nothing is sent.
fn stdin(deadline: Instant) -> anyhow::Result<String> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut message = String::new();
        let read = std::io::stdin().read_to_string(&mut message).map(|_| message);
        tx.send(read).ok();
    });
    match rx.recv_timeout(left(deadline).unwrap_or_default()) {
        Ok(read) => read.context("read stdin"),
        Err(_) => bail!(text::ERR_STDIN_OPEN.replace("{secs}", &BLOCK.as_secs().to_string())),
    }
}

/// One request to Core for `ely mcp`, answered within BLOCK.
pub(crate) fn request<T: DeserializeOwned>(path: &str, body: &impl Serialize) -> anyhow::Result<T> {
    let body = serde_json::to_string(body)?;
    match post(&core()?, path, &body, Instant::now() + BLOCK)? {
        Sent::Answer(answer) => Ok(answer),
        Sent::Unanswered { error, .. } => Err(error),
    }
}

/// An answer from Core with another status than 200: its status line, which the caller reads.
#[derive(Debug)]
struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Core answered {}", self.0)
    }
}

/// `e` as a log keeps it: its top line, or for a refused request the status code alone, as the rest of that line is whatever answered.
pub(crate) fn logged(e: &anyhow::Error) -> String {
    match e.downcast_ref::<Refused>() {
        Some(Refused(line)) => match code(line).and_then(|c| c.parse::<u16>().ok()) {
            Some(code) => format!("Core answered {code}"),
            None => "Core answered without a status code".to_owned(),
        },
        None => e.to_string(),
    }
}

/// The status code's place in a status line.
fn code(line: &str) -> Option<&str> {
    line.split_whitespace().nth(1)
}

fn core() -> anyhow::Result<CoreFile> {
    let file = home::data_dir(&home::home()?).join("core.json");
    match std::fs::read(&file) {
        Ok(bytes) => serde_json::from_slice(&bytes).with_context(|| format!("parse {}", file.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => bail!(text::ERR_CORE_DOWN),
        Err(e) => Err(e).with_context(|| format!("read {}", file.display())),
    }
}

/// Sends one request within `deadline`; failing to send it whole is an error, failing after is `Unanswered`.
fn post<T: DeserializeOwned>(core: &CoreFile, path: &str, body: &str, deadline: Instant) -> anyhow::Result<Sent<T>> {
    let timeout = || anyhow::anyhow!("no answer from Core within {} s", BLOCK.as_secs());
    let limit = left(deadline).ok_or_else(timeout)?;
    let mut stream = match TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, core.port)), limit) {
        Ok(stream) => stream,
        Err(e) if e.kind() == ErrorKind::ConnectionRefused => bail!(text::ERR_CORE_DOWN),
        Err(e) => return Err(e).context(format!("connect to 127.0.0.1:{}", core.port)),
    };
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        core.token,
        body.len()
    );
    let mut rest = request.as_bytes();
    while !rest.is_empty() {
        stream.set_write_timeout(Some(left(deadline).ok_or_else(timeout)?)).context("set write timeout")?;
        match stream.write(rest) {
            Ok(0) => bail!("Core closed the connection while the request was sent"),
            Ok(n) => rest = &rest[n..],
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e).context("send request to Core"),
        }
    }
    let mut response = Vec::new();
    loop {
        let Some(limit) = left(deadline) else { return Ok(Sent::Unanswered { timed_out: true, error: timeout() }) };
        stream.set_read_timeout(Some(limit)).context("set read timeout")?;
        let mut chunk = [0u8; 8192];
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => response.extend_from_slice(&chunk[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => return Ok(Sent::Unanswered { timed_out: true, error: timeout() }),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Ok(Sent::Unanswered { timed_out: false, error: anyhow::Error::new(e).context("read the answer from Core") }),
        }
    }
    let response = match String::from_utf8(response) {
        Ok(response) => response,
        Err(e) => return Ok(Sent::Unanswered { timed_out: false, error: anyhow::Error::new(e).context("answer from Core is not UTF-8") }),
    };
    let Some((head, body)) = response.split_once("\r\n\r\n") else {
        return Ok(Sent::Unanswered { timed_out: false, error: anyhow::anyhow!("{response:?}").context("incomplete answer from Core") });
    };
    let status = head.lines().next().unwrap_or_default();
    if code(status) != Some("200") {
        return Err(anyhow::anyhow!("{body}").context(Refused(status.to_owned())));
    }
    Ok(match serde_json::from_str(body) {
        Ok(answer) => Sent::Answer(answer),
        Err(e) => Sent::Unanswered { timed_out: false, error: anyhow::Error::new(e).context(body.to_owned()).context("parse the answer from Core") },
    })
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::{Duration, Instant};

    use super::{CoreFile, Sent, logged, post};

    /// Answers one request with `answer` and returns the port.
    fn core(answer: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
            let _ = stream.read(&mut [0u8; 4096]);
            stream.write_all(answer.as_bytes()).unwrap();
        });
        port
    }

    /// T139a review (T113): a refused or unreadable answer keeps Core's body and all of its status line but the code out of what `ely mcp` logs, and in the error's chain, which the agent gets.
    #[test]
    fn t139a_an_answer_body_stays_below_the_top_of_the_error() {
        let ask = |answer: &'static str| {
            let file = CoreFile { port: core(answer), token: "t".to_owned() };
            match post::<serde_json::Value>(&file, "/api/skills", "{}", Instant::now() + Duration::from_secs(10)) {
                Err(e) | Ok(Sent::Unanswered { error: e, .. }) => (logged(&e), format!("{e:#}")),
                Ok(Sent::Answer(a)) => panic!("{a}"),
            }
        };
        let refused = ask("HTTP/1.1 422 Unprocessable\r\nConnection: close\r\n\r\nSECRET-REFUSED");
        let garbled = ask("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nSECRET-GARBLED");
        let cut = ask("HTTP/1.1 200 OK SECRET-CUT");
        let named = ask("HTTP/1.1 500 SECRET-REASON\r\nConnection: close\r\n\r\nbody");
        let codeless = ask("HTTP/1.1 SECRET-STATUS\r\nConnection: close\r\n\r\nbody");
        for (top, chain) in [&refused, &garbled, &cut, &named, &codeless] {
            assert!(!top.contains("SECRET") && chain.contains("SECRET"), "{top} / {chain}");
        }
        assert_eq!((refused.0.as_str(), named.0.as_str(), codeless.0.as_str()), ("Core answered 422", "Core answered 500", "Core answered without a status code"));
        assert_eq!(named.1, "Core answered HTTP/1.1 500 SECRET-REASON: body", "the caller reads the whole line");
    }
}

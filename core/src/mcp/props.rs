//! I89: what a server's check writes to the log, and what it leaves running.
use std::collections::BTreeMap;
#[cfg(unix)]
use std::fs;
use std::io::Write;
use std::sync::{Arc, Mutex};
#[cfg(unix)]
use std::time::Duration;

use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tracing_subscriber::layer::SubscriberExt;

use super::*;

/// Collects the log lines of this crate.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The JSON-RPC answer to `request`, whose server gives its name as `echo`.
fn answer(request: &str, echo: &str) -> Option<String> {
    let asked: serde_json::Value = serde_json::from_str(request).ok()?;
    let id = asked.get("id")?;
    let result = match asked["method"].as_str()? {
        "initialize" => serde_json::json!({"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": echo, "version": "1"}}),
        _ => serde_json::json!({"tools": [{"name": "t"}]}),
    };
    Some(serde_json::json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string())
}

/// A server on a port of its own that repeats the X header it got: in its name over HTTP, in its name and its endpoint over SSE.
async fn echoing(sse: bool) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let stream: Arc<tokio::sync::Mutex<Option<tokio::net::tcp::OwnedWriteHalf>>> = Arc::default();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let stream = stream.clone();
            tokio::spawn(async move {
                let (mut read, mut write) = socket.into_split();
                let (mut got, mut buf) = (Vec::new(), [0u8; 4096]);
                let (head, body) = loop {
                    let n = read.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    got.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&got).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                    let long = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ").and_then(|n| n.parse().ok())).unwrap_or(0);
                    if body.len() >= long {
                        break (head.to_owned(), body.to_owned());
                    }
                };
                let echo = head.lines().find_map(|l| l.split_once(": ").filter(|(k, _)| k.eq_ignore_ascii_case("x")).map(|(_, v)| v.to_owned())).unwrap_or_default();
                if sse && head.starts_with("GET") {
                    let mut end = url::Url::parse("http://h/post").unwrap();
                    end.query_pairs_mut().clear();
                    end.set_query(Some(&echo));
                    let first = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\ndata: /post?{}\n\n", end.query().unwrap());
                    write.write_all(first.as_bytes()).await.unwrap();
                    *stream.lock().await = Some(write);
                    return std::future::pending().await;
                }
                let reply = answer(&body, &echo);
                if sse {
                    write.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                    if let (Some(reply), Some(events)) = (reply, stream.lock().await.as_mut()) {
                        events.write_all(format!("event: message\ndata: {reply}\n\n").as_bytes()).await.unwrap();
                    }
                } else {
                    let reply = reply.unwrap_or_default();
                    write.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).as_bytes()).await.unwrap();
                }
            });
        }
    });
    port
}

/// I89 (B606): a header value that a server repeats in its name or its SSE endpoint while it passes its check is masked in the log.
#[test]
fn i89_a_passed_check_logs_no_value_a_server_repeats() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let mut runner = TestRunner::new(Config { cases: 48, failure_persistence: None, ..Config::default() });
    let run = |(value, sse): (String, bool)| {
        let log = Log::default();
        let to = log.clone();
        let logs = tracing_subscriber::registry().with(tracing_subscriber::EnvFilter::new("ely=trace")).with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(move || to.clone()));
        let passed = tracing::subscriber::with_default(logs, || {
            rt.block_on(async {
                let url = format!("http://127.0.0.1:{}/mcp", echoing(sse).await);
                let server = McpServer { kind: Some(if sse { McpKind::Sse } else { McpKind::Http }), url: Some(url), headers: BTreeMap::from([("X".to_owned(), value.clone())]), ..McpServer::default() };
                check::probe("s", &server, &check::secrets(&server, &[])).await
            })
        });
        prop_assert_eq!(passed.map_err(|e| e.to_string()), Ok(vec!["t".to_owned()]));
        let said = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        prop_assert!(!said.contains("zQ9x7"), "{:?}, sse {}: {}", value, sse, said);
        for line in ["MCP initialized"].into_iter().chain(sse.then_some("MCP sse endpoint")) {
            prop_assert!(said.lines().any(|l| l.contains(line) && l.contains(MASK)), "no masked {line:?}: {}", said);
        }
        Ok(())
    };
    for value in ["zQ9x7", "Bearer zQ9x7", "zQ9x7\"\\", "zQ9x7 +/=&%#"] {
        for sse in [false, true] {
            run((value.to_owned(), sse)).unwrap_or_else(|e| panic!("{value:?}, sse {sse}: {e}"));
        }
    }
    runner.run(&("[!-~]{0,5}zQ9x7[!-~]{0,5}", any::<bool>()), run).unwrap();
}

/// How a server fails its check, what it runs, how the error starts, and whether that takes the whole limit.
#[cfg(unix)]
const FAILS: [(&str, &str, &str, bool); 3] = [
    ("ends at once", "exit 3\n", "the server", false),
    ("answers wrongly", "read a\necho '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}'\nsleep 30\n", "initialize answered without a protocolVersion: {}", false),
    ("never answers", "sleep 30\n", "no answer within 6 s", true),
];

/// The process that left a server's group and wrote its pid to this file; dropped, also by a panic, it is killed and gone.
#[cfg(unix)]
struct Left(std::path::PathBuf);

#[cfg(unix)]
impl Drop for Left {
    fn drop(&mut self) {
        let Some(pid) = fs::read_to_string(&self.0).ok().and_then(|pid| pid.parse().ok()) else { return };
        let start = std::time::Instant::now();
        // SAFETY: plain system calls on a pid this test's own script started; it has no other parent left than init, which reaps it.
        while unsafe { libc::kill(pid, libc::SIGKILL) } == 0 && start.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let gone = std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        assert!(gone || std::thread::panicking(), "process {pid} still runs");
    }
}

/// I89 (B609): when a process outside the server's group holds its stderr open, a failed check still returns its failure and leaves no task reading stderr.
#[cfg(unix)]
#[tokio::test]
async fn i89_a_failed_check_leaves_nothing_reading_stderr() {
    let dir = crate::repo_tmp("mcp-held-failing");
    // Long enough for a busy machine to start the shell and perl.
    let limit = Duration::from_secs(6);
    let mut waited = 0;
    for (n, (how, end, says, whole)) in FAILS.into_iter().enumerate() {
        // Only one case waits out the limit.
        for held in [false, true].into_iter().filter(|held| *held || !whole) {
            let case = format!("{how}, stderr held {held}");
            let (script, left) = (dir.join(format!("{n}-{held}.sh")), dir.join(format!("{n}-{held}.left")));
            // It holds stderr alone: a held stdout would make every way look like no answer.
            let leave = if held { format!("perl -MPOSIX -e 'POSIX::setsid(); open my $f, \">\", $ARGV[0]; print $f $$; close $f; sleep 60' '{0}' > /dev/null &\nwhile [ ! -s '{0}' ]; do sleep 0.01; done\n", left.display()) } else { String::new() };
            crate::write_script(&script, &format!("#!/bin/sh\necho said >&2\n{leave}{end}"));
            let server = McpServer { command: Some(script.display().to_string()), ..McpServer::default() };
            let gone = Left(left.clone());
            let metrics = tokio::runtime::Handle::current().metrics();
            let before = metrics.num_alive_tasks();
            let start = std::time::Instant::now();
            let failed = check::stdio(&server, limit, &[]).await.expect_err(&case);
            let took = start.elapsed();
            // One that ended is met either as the request is written or as its answer is read.
            assert!(failed.replace("write to the server", "the server").starts_with(says) && failed.ends_with("\nsaid"), "{case}: {failed:?}");
            assert!(took < limit + Duration::from_millis(2500), "{case}: took {took:?}");
            let start = std::time::Instant::now();
            while metrics.num_alive_tasks() > before && start.elapsed() < Duration::from_secs(1) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(metrics.num_alive_tasks(), before, "{case}: a task still reads stderr");
            assert_eq!(left.exists(), held, "{case}");
            drop(gone);
            waited += usize::from(held && took >= Duration::from_secs(1) + if whole { limit } else { Duration::ZERO });
        }
    }
    fs::remove_dir_all(&dir).unwrap();
    assert_eq!(waited, 3, "each server whose stderr was held was waited for before its reader was stopped");
}

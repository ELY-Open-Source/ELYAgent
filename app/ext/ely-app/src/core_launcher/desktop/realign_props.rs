//! I56: what `realign` asks of the Core `core.json` names, run in a child of the test with a home and a bundled `ely` of its own; Unix, where a script stands in for `ely`.
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

const BUNDLED: &str = "9.9.9";

/// Run by the test below as the app: prints what `realign` came to.
#[test]
#[ignore = "run by i56_realign_judges_and_quits_the_core_of_one_read"]
fn child() {
    println!("REALIGN {:?}", super::realign());
}

/// A stand-in Core on a port of its own, which it lets go of when dropped.
struct Core {
    port: u16,
    asked: Arc<Mutex<Vec<String>>>,
    over: Arc<AtomicBool>,
    serving: Option<JoinHandle<()>>,
}

impl Drop for Core {
    fn drop(&mut self) {
        self.over.store(true, Ordering::SeqCst);
        // Wakes the thread that waits for a connection; one that already ended refuses it.
        let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port));
        let ended = self.serving.take().unwrap().join();
        assert!(ended.is_ok() || std::thread::panicking(), "the stand-in Core failed");
    }
}

/// Starts a stand-in Core: it keeps the first line and the token of each request with the token `file` holds by then, answers after `delay` with `status`, then lets go of `lock` unless it is busy.
fn core(delay: Duration, status: &'static str, lock: Option<std::fs::File>, file: &Path) -> Core {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (asked, over) = (Arc::<Mutex<Vec<String>>>::default(), Arc::new(AtomicBool::new(false)));
    let (kept, done, held, file) = (asked.clone(), over.clone(), Mutex::new(lock), file.to_owned());
    let serving = std::thread::spawn(move || std::thread::scope(|answers| {
        for conn in listener.incoming() {
            if done.load(Ordering::SeqCst) {
                return;
            }
            let (mut conn, kept, held, file) = (conn.unwrap(), &kept, &held, &file);
            answers.spawn(move || {
                let (mut got, mut buf) = (Vec::new(), [0u8; 1024]);
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match conn.read(&mut buf) {
                        // A connection that says nothing only looks whether the port answers.
                        Ok(0) | Err(_) => return,
                        Ok(n) => got.extend_from_slice(&buf[..n]),
                    }
                }
                let text = String::from_utf8_lossy(&got).into_owned();
                let token = text.lines().find_map(|l| l.strip_prefix("Authorization: Bearer ")).unwrap_or("none");
                kept.lock().unwrap().push(format!("{} {token}, file {}", text.lines().next().unwrap(), named(file)));
                std::thread::sleep(delay);
                // The app may have stopped reading.
                let _ = conn.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").as_bytes());
                if !status.starts_with("409") {
                    held.lock().unwrap().take();
                }
            });
        }
    }));
    Core { port, asked, over, serving: Some(serving) }
}

/// The token in `core.json`, which tells whose it is.
fn named(file: &Path) -> String {
    let text = std::fs::read_to_string(file).unwrap();
    text.split_once("\"token\":\"").and_then(|(_, rest)| rest.split_once('"')).unwrap().0.to_owned()
}

/// A new, empty folder of this run's own under the repository's `.tmp`, as `common::workdir` of Core's tests makes one.
fn workdir(name: &str) -> PathBuf {
    let repo = std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")).unwrap();
    std::fs::create_dir_all(repo.join(".tmp")).unwrap();
    let tmp = std::fs::canonicalize(repo.join(".tmp")).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    let dir = (0..).map(|n| tmp.join(format!("{name}-{}-{n}", std::process::id()))).find(|dir| match std::fs::create_dir(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
        made => made.map(|()| true).unwrap(),
    });
    dir.unwrap()
}

fn json(port: u16, token: &str, version: Option<&str>) -> String {
    let version = version.map_or_else(String::new, |v| format!(",\"version\":\"{v}\""));
    format!("{{\"port\":{port},\"token\":\"{token}\"{version}}}")
}

#[derive(Debug, Clone, Copy)]
struct Case {
    version: Option<&'static str>,
    /// Seconds the Core takes to answer; the app reads for 5.
    delay: u64,
    busy: bool,
    /// `core.json` names another Core by the time the bundled version is known.
    swapped: bool,
}

/// What `realign` printed, whose `core.json` is at the end, how long it took, and what the Core of its read and the other one were asked.
fn realigned(home: &Path, case: Case) -> (String, String, Duration, Vec<String>, Vec<String>) {
    let config = home.join(".config/ely");
    std::fs::create_dir_all(&config).unwrap();
    let file = config.join("core.json");
    let lock = std::fs::File::create(config.join("core.lock")).unwrap();
    lock.lock().unwrap();
    let judged = core(Duration::from_secs(case.delay), if case.busy { "409 Conflict" } else { "204 No Content" }, Some(lock), &file);
    let other = core(Duration::ZERO, "204 No Content", None, &file);
    let next = core(Duration::ZERO, "204 No Content", None, &file);
    std::fs::write(&file, json(judged.port, "first", case.version)).unwrap();
    std::fs::write(home.join("other.json"), json(other.port, "other", Some("0.0.2"))).unwrap();
    std::fs::write(home.join("next.json"), json(next.port, "next", Some(BUNDLED))).unwrap();
    // Asked for its version between the read and the request to quit, it can put another Core's file in place; started, it says it runs.
    let swap = if case.swapped { "cp \"$HOME/other.json\" \"$HOME/.config/ely/core.json\"" } else { ":" };
    let body = format!("#!/bin/sh\ncase \"$1\" in --version) {swap}; echo 'ely {BUNDLED}' ;; up) cp \"$HOME/next.json\" \"$HOME/.config/ely/core.json\" ;; esac\n");
    let bin = home.join("ely");
    // Written by a child, so that no process started meanwhile holds it open for writing.
    let mut sh = Command::new("sh").args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"]).arg(&bin).stdin(Stdio::piped()).spawn().unwrap();
    sh.stdin.take().unwrap().write_all(body.as_bytes()).unwrap();
    assert!(sh.wait().unwrap().success());
    let start = std::time::Instant::now();
    let out = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "core_launcher::desktop::realign_props::child", "--ignored", "--nocapture"])
        .env("HOME", home)
        .env("ELY_CORE_BIN", &bin)
        .output()
        .unwrap();
    let took = start.elapsed();
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let came = said.lines().find_map(|l| l.split_once("REALIGN ").map(|(_, came)| came.to_owned())).unwrap_or(said);
    let (asked, others) = (judged.asked.lock().unwrap().clone(), other.asked.lock().unwrap().clone());
    (came, named(&file), took, asked, others)
}

/// I56 (B315, B316): when `core.json` comes to name another Core while the bundled version is read, or its Core is slow to answer, realign asks only the Core it judged to quit, and once.
#[test]
fn i56_realign_judges_and_quits_the_core_of_one_read() {
    let root = workdir("ely-app-realign");
    let mut cases = Vec::new();
    for version in [Some(BUNDLED), Some("0.0.1"), None] {
        for (delay, busy) in [(0, false), (0, true), (2, false), (2, true), (6, false)] {
            cases.extend([false, true].map(|swapped| Case { version, delay, busy, swapped }));
        }
    }
    assert_eq!(cases.len(), 3 * 5 * 2);
    let results: Vec<_> = std::thread::scope(|threads| {
        let runs: Vec<_> = cases.iter().enumerate().map(|(n, &case)| {
            let home = root.join(n.to_string());
            threads.spawn(move || realigned(&home, case))
        }).collect();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    std::fs::remove_dir_all(&root).unwrap();
    let (mut left, mut quit) = (0, 0);
    for (case, (came, end, took, asked, others)) in cases.into_iter().zip(results) {
        assert_eq!(others, Vec::<String>::new(), "{case:?}: the Core that was not judged was asked");
        // The file as the version was known, still so at the end unless a new Core was started.
        let by_then = if case.swapped { "other" } else { "first" };
        if case.version == Some(BUNDLED) {
            assert_eq!((came.as_str(), end.as_str(), asked), ("Ok(Current)", by_then, Vec::new()), "{case:?}");
            left += 1;
        } else {
            let (want, last) = if case.busy { ("Ok(Busy)", by_then) } else { ("Ok(Restarted)", "next") };
            assert_eq!((came.as_str(), end.as_str(), asked), (want, last, vec![format!("POST /api/quit HTTP/1.1 first, file {by_then}")]), "{case:?}");
            assert!(took >= Duration::from_secs(case.delay), "{case:?}: did not wait for the Core, {took:?}");
            quit += 1;
        }
    }
    assert_eq!((left, quit), (10, 20));
}

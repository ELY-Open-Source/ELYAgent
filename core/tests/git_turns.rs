//! I08: `session.git` calls of one session take turns. This binary has a single test, since it puts its own gh first on PATH; `gh` is a script, so only on Unix.
#![cfg(unix)]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use common::{STUB, workdir, write_exec};
use ely::agents::{Decl, Found, Params, Settings};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const WAIT: Duration = Duration::from_secs(60);

async fn connect(port: u16) -> Ws {
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    tokio_tungstenite::connect_async(req).await.unwrap().0
}

/// Sends one call on a connection of its own and gives its answer.
async fn call(port: u16, method: &str, params: Value) -> Value {
    let mut ws = connect(port).await;
    ws.send(Message::text(json!({"id": 1, "method": method, "params": params}).to_string())).await.unwrap();
    loop {
        let msg = tokio::time::timeout(WAIT, ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        let Message::Text(text) = msg else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == 1 {
            return frame;
        }
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

async fn session(port: u16, repo: &Path) -> String {
    fs::create_dir(repo).unwrap();
    git(repo, &["init", "-q", "-b", "main"]);
    for (key, value) in [("user.name", "ely"), ("user.email", "ely@test"), ("commit.gpgSign", "false"), ("core.hooksPath", "no-hooks")] {
        git(repo, &["config", key, value]);
    }
    git(repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
    let made = call(port, "session.create", json!({"dir": repo, "agent": "stub", "text": "hi"})).await;
    let id = made["reply"]["result"]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    let start = Instant::now();
    while meta(port, &id).await.unwrap()["status"] == "running" {
        assert!(start.elapsed() < WAIT, "the first turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    id
}

async fn meta(port: u16, id: &str) -> Option<Value> {
    let list = call(port, "sessions.list", json!({})).await;
    list["reply"]["result"]["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id).cloned()
}

/// Keeps gh waiting until dropped, also by a failed test: the runtime waits for it as it ends.
struct Shut(PathBuf);

impl Shut {
    fn new(file: &Path) -> Self {
        fs::write(file, "").unwrap();
        Self(file.to_owned())
    }
}

impl Drop for Shut {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_file(&self.0) {
            eprintln!("cannot let gh go on: {e}");
        }
    }
}

fn lines(log: &Path) -> Vec<String> {
    fs::read_to_string(log).unwrap_or_default().lines().map(str::to_owned).collect()
}

/// I08: `session.git` reads sent at once run one after another, and the session keeps the last one's pull request (B244); a call that waited while its session was deleted is refused and leaves HEAD and the remote as they were (B254).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i08_git_calls_of_a_session_take_turns_and_end_with_it() {
    let root = workdir("git-turns");
    let (data, bin) = (root.join("data"), root.join("bin"));
    for dir in [&data, &bin] {
        fs::create_dir_all(dir).unwrap();
    }
    let gh = bin.join("gh");
    let (log, shut) = (bin.join("gh.log"), bin.join("gh.shut"));
    // The pull request's number is the process id, so each run gives its own; it waits a minute at most.
    write_exec(&gh, "#!/bin/sh\necho \"start $$\" >> \"$0.log\"\nsleep 0.05\nn=0\nwhile [ -e \"$0.shut\" ] && [ $n -lt 3000 ]; do sleep 0.02; n=$((n + 1)); done\necho \"end $$\" >> \"$0.log\"\nprintf '[{\"number\":%d,\"state\":\"OPEN\",\"isDraft\":false,\"url\":\"http://h/1\"}]' $$\n");
    let path = std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
    // SAFETY: the only test of this binary, before any other thread reads the environment.
    unsafe { std::env::set_var("PATH", &path) };
    let mut settings = Settings::load(&data).unwrap();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into()], main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings.save(&data).unwrap();
    let core = Core::open(&root, &data, "tok".into(), path).unwrap();
    let listener = core.listen(&data).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));

    let id = session(port, &root.join("serial")).await;
    let status = |id: &str| json!({"session": id, "action": {"kind": "status"}});
    let reads: Vec<_> = (0..8).map(|_| tokio::spawn(call(port, "session.git", status(&id)))).collect();
    let mut numbers = Vec::new();
    for read in reads {
        let got = read.await.unwrap();
        numbers.push(got["reply"]["result"]["pr"]["number"].as_u64().unwrap_or_else(|| panic!("{got}")));
    }
    let ran = lines(&log);
    assert_eq!(ran.len(), 16, "{ran:?}");
    for pair in ran.chunks(2) {
        assert_eq!(pair[0].strip_prefix("start "), pair[1].strip_prefix("end "), "two reads ran at once: {ran:?}");
    }
    let last: u64 = ran[15].strip_prefix("end ").unwrap().parse().unwrap();
    assert!(numbers.contains(&last), "{numbers:?} without {last}");
    assert_eq!(meta(port, &id).await.unwrap()["pr"]["number"], last, "{ran:?}");

    let mut refused = 0;
    for (kind, action) in [("status", json!({"kind": "status"})), ("commit", json!({"kind": "commit", "message": "late", "branch": "main"})), ("push", json!({"kind": "push", "branch": "main"}))] {
        let (repo, remote) = (root.join(kind), root.join(format!("{kind}.git")));
        let id = session(port, &repo).await;
        fs::create_dir(&remote).unwrap();
        git(&remote, &["init", "-q", "--bare", "-b", "main"]);
        git(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        fs::write(repo.join("a.txt"), "changed").unwrap();
        let head = git(&repo, &["rev-parse", "HEAD"]);
        let held = Shut::new(&shut);
        let before = lines(&log).len();
        let first = tokio::spawn(call(port, "session.git", status(&id)));
        let start = Instant::now();
        while lines(&log).len() == before {
            assert!(start.elapsed() < WAIT, "{kind}: the first read never reached gh");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let waiting = tokio::spawn(call(port, "session.git", json!({"session": id, "action": action})));
        // Time for the second call to come to the lock; nothing outside Core shows it there.
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!waiting.is_finished(), "{kind}: the second call did not wait");
        let deleted = call(port, "session.delete", json!({"session": id})).await;
        assert!(deleted.get("error").is_none() && meta(port, &id).await.is_none(), "{kind}: {deleted}");
        drop(held);
        first.await.unwrap();
        let got = waiting.await.unwrap();
        assert_eq!(got["error"]["kind"], "session_not_found", "{kind}: {got}");
        assert_eq!(lines(&log).len(), before + 2, "{kind}: gh ran for a deleted session");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head, "{kind}");
        assert_eq!(git(&remote, &["for-each-ref"]), "", "{kind}");
        refused += 1;
    }
    served.abort();
    drop(core);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(refused, 3);
}

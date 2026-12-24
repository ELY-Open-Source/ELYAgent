//! I25: what `session.git` answers when the pull request it read cannot be recorded; this binary has a single test, since it changes PATH.
#![cfg(unix)]

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn call(ws: &mut Ws, id: u64, method: &str, params: Value) -> Value {
    ws.send(Message::text(json!({"id": id, "method": method, "params": params}).to_string())).await.unwrap();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(60), ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        let Message::Text(text) = msg else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == json!(id) {
            return frame;
        }
    }
}

fn git(dir: &Path, args: &[&str]) {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// The commit `main` is at in `dir`.
fn head(dir: &Path) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["rev-parse", "main"])).unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// I25 (B256): when the pull request `session.git` read cannot be recorded, its reply still carries that pull request and the session keeps showing the one it had.
#[tokio::test(flavor = "multi_thread")]
async fn i25_a_pull_request_that_cannot_be_recorded_fails_no_reply() {
    let root = workdir("pr-record");
    let (data, bin, config, repo, remote) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root), root.join("repo"), root.join("remote.git"));
    for dir in [&data, &bin, &config, &repo, &remote] {
        fs::create_dir_all(dir).unwrap();
    }
    git(&remote, &["init", "-q", "--bare", "-b", "main"]);
    git(&repo, &["init", "-q", "-b", "main"]);
    for (key, value) in [("user.name", "ely"), ("user.email", "ely@test"), ("commit.gpgSign", "false"), ("core.hooksPath", "no-hooks")] {
        git(&repo, &["config", key, value]);
    }
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
    git(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    // Each read gives a pull request with a number of its own, so each is to be recorded.
    common::write_exec(&bin.join("gh"), "#!/bin/sh\ncase \"$2\" in create) echo x >> \"$0.made\"; echo made; exit 0 ;; esac\necho x >> \"$0.reads\"\nprintf '[{\"number\":%d,\"state\":\"OPEN\",\"isDraft\":false,\"url\":\"http://h/1\"}]' $(wc -l < \"$0.reads\")\n");
    let path = std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
    // SAFETY: the only test of this binary, before any other thread reads the environment.
    unsafe { std::env::set_var("PATH", &path) };

    let mut settings = Settings::load(&data).unwrap();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into()], main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    settings.save(&data).unwrap();
    let core = Core::open(&root, &data, "tok".to_owned(), path).unwrap();
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    let mut ws = tokio_tungstenite::connect_async(req).await.unwrap().0;

    let made = call(&mut ws, 1, "session.create", json!({"dir": repo, "agent": "stub", "text": "hi"})).await;
    let id = made["reply"]["result"]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    let mut n = 1;
    let start = Instant::now();
    let meta = loop {
        n += 1;
        let list = call(&mut ws, n, "sessions.list", json!({})).await;
        let meta = list["reply"]["result"]["sessions"][0].clone();
        if meta["status"] != json!("running") {
            break meta;
        }
        assert!(start.elapsed() < Duration::from_secs(60), "{meta}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(meta["pr"], Value::Null);
    let home = data.join("sessions").join(&id);
    assert!(home.join("session.json").is_file(), "{}", home.display());

    let (mut failed, mut recorded) = (0, 0);
    for writable in [false, true] {
        for action in ["status", "commit", "push", "pr"] {
            let case = format!("{action}, writable {writable}");
            fs::write(repo.join("a.txt"), format!("{case}\n")).unwrap();
            if action != "commit" {
                git(&repo, &["commit", "-qam", "more", "--allow-empty"]);
            }
            if action == "pr" {
                git(&repo, &["push", "-q", "origin", "main"]);
            }
            let asked = match action {
                "status" => json!({"kind": "status"}),
                "commit" => json!({"kind": "commit", "message": "m", "branch": "main"}),
                "push" => json!({"kind": "push", "branch": "main"}),
                _ => json!({"kind": "pr", "title": "t", "body": "", "branch": "main"}),
            };
            let lines = |of: &str| fs::read_to_string(bin.join(of)).unwrap_or_default().lines().count();
            let did = || (head(&repo), head(&remote), lines("gh.made"));
            let (local, there, made) = did();
            let reads = lines("gh.reads");
            n += 1;
            let before = call(&mut ws, n, "sessions.list", json!({})).await["reply"]["result"]["sessions"][0]["pr"].clone();
            fs::set_permissions(&home, fs::Permissions::from_mode(if writable { 0o700 } else { 0o500 })).unwrap();
            let blocked = fs::write(home.join("probe"), "").is_err();
            n += 1;
            let got = call(&mut ws, n, "session.git", json!({"session": id, "action": asked})).await;
            n += 1;
            let after = call(&mut ws, n, "sessions.list", json!({})).await["reply"]["result"]["sessions"][0]["pr"].clone();
            fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(blocked, !writable, "{case}: the home's mode does not hold, as for root");
            let state = &got["reply"]["result"];
            // Only the action asked for was done: a commit moves the branch, a push the remote's, "pr" asks gh for one.
            let now = did();
            assert_eq!((now.0 != local, now.1 != there, now.2 - made), (action == "commit", action == "push", usize::from(action == "pr")), "{case}");
            assert_eq!(now.1 == now.0, matches!(action, "push" | "pr"), "{case}: what the remote has");
            assert!(lines("gh.reads") > reads, "{case}: no pull request was read");
            assert_eq!(state["pr"]["number"], json!(lines("gh.reads")), "{case}: {got}");
            if writable {
                assert_eq!(after, state["pr"], "{case}: recorded");
                recorded += 1;
            } else {
                assert_eq!(after, before, "{case}: a pull request not recorded is on no session");
                assert_ne!(after, state["pr"], "{case}");
                failed += 1;
            }
        }
    }
    ws.close(None).await.unwrap();
    served.abort();
    drop(core);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((failed, recorded), (4, 4));
}

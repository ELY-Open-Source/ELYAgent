mod common;

use std::ffi::OsString;
use std::fs::{self, File};
use std::path::Path;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderName, HeaderValue};

use ely::link::{SavedLink, cli_tailscale_in};
use ely::protocol::{Call, ErrorKind, LinkChoice, Machine, Request, SessionsPage};
use ely::server::{self, Core};
use ely::text;

const TAILNET_STUB: &str = env!("CARGO_BIN_EXE_ely-tailnet-stub");

struct EnvGuard {
    key: &'static str,
    prev: Option<OsString>,
}

impl EnvGuard {
    fn set(val: &Path) -> Self {
        Self::set_var("ELY_TAILNET_BIN", val.as_os_str())
    }

    fn set_var(key: &'static str, val: &std::ffi::OsStr) -> Self {
        let prev = std::env::var_os(key);
        // Safety: tests in this binary run serialized in one test function.
        unsafe { std::env::set_var(key, val) };
        Self { key, prev }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // Safety: restores process env var on scope exit.
        unsafe {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

fn write_state(dir: &Path, value: Value) {
    let ts_dir = dir.join("tailnet");
    fs::create_dir_all(&ts_dir).unwrap();
    let tmp = ts_dir.join("mock_state.json.tmp");
    fs::write(&tmp, serde_json::to_vec(&value).unwrap()).unwrap();
    fs::rename(&tmp, ts_dir.join("mock_state.json")).unwrap();
}

async fn read_started(dir: &Path, prev_pid: Option<u32>) -> Value {
    let path = dir.join("tailnet").join("mock_started.json");
    for _ in 0..80 {
        if let Ok(raw) = fs::read_to_string(&path)
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
            && prev_pid.is_none_or(|p| v["pid"].as_u64() != Some(p as u64))
        {
            return v;
        }
        sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {}", path.display());
}

async fn connect_ws(url: &str, headers: &[(&str, &str)]) -> Result<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>, u16> {
    let mut req = url.into_client_request().unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
    }
    match connect_async(req).await {
        Ok((ws, _)) => Ok(ws),
        Err(WsError::Http(resp)) => Err(resp.status().as_u16()),
        Err(e) => panic!("unexpected ws dial error for {url}: {e}"),
    }
}

async fn call_ws(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    id: u64,
    call: Call,
) -> Value {
    ws.send(WsMsg::Text(serde_json::to_string(&Request { id, call }).unwrap().into())).await.unwrap();
    loop {
        let msg = timeout(Duration::from_secs(5), ws.next()).await.unwrap().unwrap().unwrap();
        let WsMsg::Text(t) = msg else { continue };
        let v: Value = serde_json::from_str(t.as_str()).unwrap();
        if v["id"].as_u64() == Some(id) {
            return v;
        }
    }
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill").args(["-9", &pid.to_string()]).output();
    }
}

#[tokio::test]
async fn tailscale_helper_supervision_same_login_gate_expiry_and_cli() {
    let root = common::workdir("tailscale-e2e");
    let dir = root.join(".config").join("ely");
    fs::create_dir_all(&dir).unwrap();
    let core = Core::open(&root, &dir, "local_tok".into(), OsString::new()).unwrap();
    let listener = core.listen(&dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_task = tokio::spawn(server::serve(listener, core.clone()));

    let mut ws = connect_ws(&format!("ws://127.0.0.1:{port}/api/m/local"), &[("authorization", "Bearer local_tok")]).await.unwrap();
    let _ = ws.next().await.unwrap().unwrap();

    // 1. Missing or failing helper binary fails without clobbering link.json or an existing Cloudflare link.
    let saved_cf = SavedLink::Cloudflare { url: "https://hub.example.com".into(), id: "m1".into(), token: "tok1".into() };
    saved_cf.save(&dir).unwrap();
    {
        let _missing = EnvGuard::set(&dir.join("no-such-helper"));
        let res = call_ws(&mut ws, 1, Call::LinkSet(LinkChoice::Tailscale)).await;
        assert_eq!(res["error"]["kind"], serde_json::to_value(ErrorKind::Unavailable).unwrap());
        assert_eq!(res["error"]["message"], text::ERR_TAILNET_MISSING);
        assert_eq!(SavedLink::load(&dir).unwrap(), Some(saved_cf.clone()));
    }
    let bad_bin = dir.join(if cfg!(windows) { "bad-helper.cmd" } else { "bad-helper.sh" });
    common::write_exec(&bad_bin, if cfg!(windows) { "@exit /b 1\r\n" } else { "#!/bin/sh\nexit 1\n" });
    {
        let _failing = EnvGuard::set(&bad_bin);
        let res = call_ws(&mut ws, 10, Call::LinkSet(LinkChoice::Tailscale)).await;
        assert_eq!(res["error"]["kind"], serde_json::to_value(ErrorKind::Upstream).unwrap());
        assert_eq!(SavedLink::load(&dir).unwrap(), Some(saved_cf));
    }
    fs::remove_file(dir.join("link.json")).unwrap();

    let _stub = EnvGuard::set(Path::new(TAILNET_STUB));

    // 2. Interactive login & loopback helper calls ignore HTTP_PROXY; once Running, link.get goes online and machines lists peers.
    let _bad_proxy = EnvGuard::set_var("HTTP_PROXY", std::ffi::OsStr::new("http://127.0.0.1:1"));
    let _no_proxy = EnvGuard::set_var("NO_PROXY", std::ffi::OsStr::new(""));
    write_state(&dir, json!({ "online": false, "expired": false, "login": "", "auth_url": "https://login.tailscale.com/a/first" }));
    let res = call_ws(&mut ws, 2, Call::LinkSet(LinkChoice::Tailscale)).await;
    assert_eq!(res["type"], "reply");
    assert_eq!(res["reply"]["result"]["login"], "https://login.tailscale.com/a/first");
    assert_eq!(SavedLink::load(&dir).unwrap(), Some(SavedLink::Tailscale));

    let started = read_started(&dir, None).await;
    assert_eq!(started["core_port"].as_u64(), Some(port as u64));
    let helper_tok = started["helper_token"].as_str().unwrap().to_owned();
    let first_pid = started["pid"].as_u64().unwrap() as u32;

    write_state(
        &dir,
        json!({
            "online": true,
            "expired": false,
            "login": "alice@example.com",
            "machines": [{ "id": "ely-macbook", "name": "macbook", "online": true }],
        }),
    );
    for _ in 0..40 {
        let st = call_ws(&mut ws, 3, Call::LinkGet).await;
        if st["reply"]["result"]["online"] == true {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    let st = call_ws(&mut ws, 4, Call::LinkGet).await;
    assert_eq!(st["reply"]["result"], json!({ "via": { "via": "tailscale", "login": "alice@example.com" }, "online": true, "revoked": false, "expired": false }));

    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let machines: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(machines.len(), 2);
    assert_eq!(machines[1], Machine { id: "ely-macbook".into(), name: "macbook".into(), online: true, login: None });

    // Outbound tunnel /api/m/ely-macbook relays frames through the helper.
    let mut peer_ws = connect_ws(&format!("ws://127.0.0.1:{port}/api/m/ely-macbook"), &[("authorization", "Bearer local_tok")]).await.unwrap();
    let WsMsg::Text(peer_hello) = timeout(Duration::from_secs(5), peer_ws.next()).await.unwrap().unwrap().unwrap() else {
        panic!("expected hello from peer");
    };
    assert_eq!(serde_json::from_str::<Value>(peer_hello.as_str()).unwrap()["type"], "hello");
    peer_ws.send(WsMsg::Text("ping-peer".into())).await.unwrap();
    let WsMsg::Text(echo) = timeout(Duration::from_secs(5), peer_ws.next()).await.unwrap().unwrap().unwrap() else {
        panic!("expected echo from peer");
    };
    assert_eq!(echo.as_str(), "ping-peer");
    drop(peer_ws);

    // 3. Acceptance 19: Core /api/tailnet rejects wrong helper token (401), mismatched peer or self-login header (403), accepts same login (101) without loopback privileges.
    let ingress_url = format!("ws://127.0.0.1:{port}/api/tailnet");
    assert_eq!(connect_ws(&ingress_url, &[("authorization", "Bearer wrong"), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap_err(), 401);
    assert_eq!(connect_ws(&ingress_url, &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "bob@example.com")]).await.unwrap_err(), 403);
    assert_eq!(
        connect_ws(
            &ingress_url,
            &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "alice@example.com"), ("x-ely-tailnet-self-login", "bob@example.com")],
        )
        .await
        .unwrap_err(),
        403
    );
    assert_eq!(connect_ws(&ingress_url, &[("authorization", &format!("Bearer {helper_tok}"))]).await.unwrap_err(), 403);

    // 3b. Consecutive /status failures invalidate cached authorization and drop active /api/tailnet until /status recovers.
    let mut ts_stale = connect_ws(
        &ingress_url,
        &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "alice@example.com"), ("x-ely-tailnet-self-login", "alice@example.com")],
    )
    .await
    .unwrap();
    let _ = timeout(Duration::from_secs(5), ts_stale.next()).await.unwrap().unwrap().unwrap();
    write_state(&dir, json!({ "online": true, "expired": false, "login": "alice@example.com", "status_error": true }));
    for _ in 0..50 {
        let st = call_ws(&mut ws, 11, Call::LinkGet).await;
        if st["reply"]["result"]["online"] == false {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(call_ws(&mut ws, 12, Call::LinkGet).await["reply"]["result"]["online"], false);
    assert!(timeout(Duration::from_secs(5), async {
        while let Some(item) = ts_stale.next().await {
            if matches!(item, Ok(WsMsg::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .unwrap());
    assert_eq!(connect_ws(&ingress_url, &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap_err(), 403);
    write_state(&dir, json!({ "online": true, "expired": false, "login": "alice@example.com", "machines": [{ "id": "ely-macbook", "name": "macbook", "online": true }] }));
    for _ in 0..40 {
        let st = call_ws(&mut ws, 13, Call::LinkGet).await;
        if st["reply"]["result"]["online"] == true {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }

    let mut ts_in = connect_ws(
        &ingress_url,
        &[
            ("authorization", &format!("Bearer {helper_tok}")),
            ("x-ely-tailnet-login", "alice@example.com"),
            ("x-ely-tailnet-self-login", "alice@example.com"),
            ("x-ely-tailnet-peer", "ely-macbook"),
        ],
    )
    .await
    .unwrap();
    let WsMsg::Text(h) = timeout(Duration::from_secs(5), ts_in.next()).await.unwrap().unwrap().unwrap() else {
        panic!("expected hello");
    };
    assert_eq!(serde_json::from_str::<Value>(h.as_str()).unwrap()["type"], "hello");
    let listed = call_ws(&mut ts_in, 1, Call::SessionsList(SessionsPage { after: None, lean: false })).await;
    assert_eq!(listed["reply"]["method"], "sessions.list");
    let forbidden = call_ws(&mut ts_in, 2, Call::LinkGet).await;
    assert_eq!(forbidden["error"]["kind"], "forbidden");

    // 4. Paused /api/tailnet reader with backpressured large replies still drops promptly on expiry without flushing remaining replies.
    let big_dir = dir.join("bigdirs");
    fs::create_dir_all(&big_dir).unwrap();
    for i in 0..200 {
        fs::create_dir(big_dir.join(format!("sub-{i:03}-{}", "x".repeat(60)))).unwrap();
    }
    let mut ts_paused = connect_ws(
        &ingress_url,
        &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "alice@example.com"), ("x-ely-tailnet-self-login", "alice@example.com")],
    )
    .await
    .unwrap();
    let _ = timeout(Duration::from_secs(5), ts_paused.next()).await.unwrap().unwrap().unwrap();
    let big_path = big_dir.to_string_lossy().into_owned();
    for req_id in 1..=250u64 {
        let req = serde_json::to_string(&Request { id: req_id, call: Call::DirsList(ely::protocol::DirsList { path: Some(big_path.clone()) }) }).unwrap();
        let _ = ts_paused.send(WsMsg::Text(req.into())).await;
    }
    sleep(Duration::from_millis(150)).await;

    // Login expiry marks expired=true, drops both active and paused /api/tailnet connections, blocks new /api/tailnet, clears /api/machines, and supports re-login.
    write_state(&dir, json!({ "online": false, "expired": true, "login": "alice@example.com", "auth_url": "https://login.tailscale.com/a/relogin" }));
    for _ in 0..40 {
        let st = call_ws(&mut ws, 5, Call::LinkGet).await;
        if st["reply"]["result"]["expired"] == true {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    let exp = call_ws(&mut ws, 6, Call::LinkGet).await;
    assert_eq!(exp["reply"]["result"], json!({ "via": { "via": "tailscale", "login": "alice@example.com" }, "online": false, "revoked": false, "expired": true }));

    // Existing incoming /api/tailnet session closes promptly when expired clears remote_epoch.
    let closed = timeout(Duration::from_secs(5), async {
        while let Some(item) = ts_in.next().await {
            if matches!(item, Ok(WsMsg::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .unwrap();
    assert!(closed);
    // Paused reader sees connection end well before receiving all 250 queued large replies.
    let mut paused_replies = 0usize;
    let paused_closed = timeout(Duration::from_secs(5), async {
        while let Some(item) = ts_paused.next().await {
            match item {
                Ok(WsMsg::Text(_)) => paused_replies += 1,
                Ok(WsMsg::Close(_)) | Err(_) => return true,
                _ => {}
            }
        }
        true
    })
    .await
    .unwrap();
    assert!(paused_closed && paused_replies < 250, "expected paused connection to close early, got {paused_replies} replies");
    assert_eq!(connect_ws(&ingress_url, &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap_err(), 403);
    let m_exp: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(m_exp.len(), 1);
    assert_eq!(m_exp[0].id, "local");

    // 4b. Real App.tsx connected to this Core shows sidebar expired notice and opens Settings -> Connection (normal + reduced motion).
    let real_home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(std::path::PathBuf::from).unwrap();
    let cargo = std::env::var_os("CARGO_HOME").map_or(real_home.join(".cargo"), std::path::PathBuf::from);
    let rustup = std::env::var_os("RUSTUP_HOME").map_or(real_home.join(".rustup"), std::path::PathBuf::from);
    let app_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app");
    let mut nsh = tokio::process::Command::new(common::nsh());
    nsh.args(["test", "src/.e2e/tailscale.test.tsx"]).current_dir(app_dir);
    for (key, _) in std::env::vars_os().filter(|(k, _)| {
        k.to_str().is_some_and(|k| k.starts_with("CARGO") || k.starts_with("RUST") || k == "OUT_DIR" || k == "HTTP_PROXY" || k == "NO_PROXY")
    }) {
        nsh.env_remove(key);
    }
    let cfg = ely::home::data_dir(&root);
    fs::copy(cfg.join("core.json"), cfg.join("e2e.json")).unwrap();
    let home_dir = root.to_str().unwrap().trim_start_matches(r"\\?\");
    nsh.env("HOME", home_dir).env("USERPROFILE", home_dir).env("CARGO_HOME", cargo).env("RUSTUP_HOME", rustup).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let run = ely::start::spawn_async(&mut nsh).unwrap().wait_with_output().await.unwrap();
    let out = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
    assert!(run.status.success(), "tailscale App e2e failed:\n{out}");

    let relogin = call_ws(&mut ws, 7, Call::LinkSet(LinkChoice::Tailscale)).await;
    assert_eq!(relogin["reply"]["result"]["login"], "https://login.tailscale.com/a/relogin");
    write_state(&dir, json!({ "online": true, "expired": false, "login": "alice@example.com", "machines": [{ "id": "ely-macbook", "name": "macbook", "online": true }] }));
    for _ in 0..40 {
        let st = call_ws(&mut ws, 8, Call::LinkGet).await;
        if st["reply"]["result"]["online"] == true && st["reply"]["result"]["expired"] == false {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }

    // 5. Killing the helper triggers automatic supervisor restart with a rotated helper_token.
    kill_pid(first_pid);
    let restarted = read_started(&dir, Some(first_pid)).await;
    let new_tok = restarted["helper_token"].as_str().unwrap().to_owned();
    assert_ne!(new_tok, helper_tok);
    for _ in 0..40 {
        let st = call_ws(&mut ws, 9, Call::LinkGet).await;
        if st["reply"]["result"]["online"] == true {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(connect_ws(&ingress_url, &[("authorization", &format!("Bearer {helper_tok}")), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap_err(), 401);
    let mut ts_re = connect_ws(&ingress_url, &[("authorization", &format!("Bearer {new_tok}")), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap();
    let _ = timeout(Duration::from_secs(5), ts_re.next()).await.unwrap().unwrap().unwrap();
    drop(ts_re);

    // 6. CLI `ely link tailscale` respects dual locks: core.lock only -> ERR_LINK_BUSY; both locks -> live link.set; free -> offline login.
    let lock = File::options().read(true).write(true).create(true).truncate(false).open(dir.join("core.lock")).unwrap();
    lock.try_lock().unwrap();
    let busy = cli_tailscale_in(&dir, "Workstation").await.unwrap_err();
    assert_eq!(busy.to_string(), text::ERR_LINK_BUSY);

    let live_lock = File::options().read(true).write(true).create(true).truncate(false).open(dir.join("core.live.lock")).unwrap();
    live_lock.try_lock().unwrap();
    let ok_line = cli_tailscale_in(&dir, "Workstation").await.unwrap();
    assert_eq!(ok_line, text::LINK_TAILSCALE_OK);

    // 6b. Calling core.stop_link() while HTTP stays up closes active /api/tailnet, clears remote backend, and rejects new ingress.
    let mut ts_stop = connect_ws(&ingress_url, &[("authorization", &format!("Bearer {new_tok}")), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap();
    let _ = timeout(Duration::from_secs(5), ts_stop.next()).await.unwrap().unwrap().unwrap();
    let live_list = call_ws(&mut ts_stop, 1, Call::SessionsList(SessionsPage { after: None, lean: false })).await;
    assert_eq!(live_list["reply"]["method"], "sessions.list");
    let before_stop: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(before_stop.iter().any(|m| m.id == "ely-macbook"), "expected remote machine before stop_link: {before_stop:?}");

    drop(live_lock);
    drop(lock);
    drop(ws);
    core.stop_link();
    assert!(timeout(Duration::from_secs(5), async {
        while let Some(item) = ts_stop.next().await {
            if matches!(item, Ok(WsMsg::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .unwrap());
    let after_stop: Vec<Machine> = http
        .get(format!("http://127.0.0.1:{port}/api/machines"))
        .header(AUTHORIZATION, "Bearer local_tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_stop.len(), 1);
    assert_eq!(after_stop[0].id, "local");
    assert_eq!(connect_ws(&ingress_url, &[("authorization", &format!("Bearer {new_tok}")), ("x-ely-tailnet-login", "alice@example.com")]).await.unwrap_err(), 401);
    server_task.abort();
    drop(core);

    let off_dir = common::workdir("tailscale-cli-offline");
    write_state(&off_dir, json!({ "online": false, "expired": false, "login": "", "auth_url": "https://login.tailscale.com/a/off1" }));
    let off_dir_bg = off_dir.clone();
    let flipper = tokio::spawn(async move {
        sleep(Duration::from_millis(400)).await;
        write_state(&off_dir_bg, json!({ "online": true, "expired": false, "login": "offline@example.com" }));
    });
    let saved_line = cli_tailscale_in(&off_dir, "Headless").await.unwrap();
    flipper.await.unwrap();
    assert_eq!(saved_line, text::LINK_TAILSCALE_SAVED.replace("{login}", "offline@example.com"));
    assert_eq!(SavedLink::load(&off_dir).unwrap(), Some(SavedLink::Tailscale));

    // 7. Failed link.set(Tailscale) while saved Tailscale supervisor is in backoff re-arms supervision so recovery comes online automatically.
    let retry_dir = common::workdir("tailscale-rearm");
    SavedLink::Tailscale.save(&retry_dir).unwrap();
    write_state(&retry_dir, json!({ "online": true, "expired": false, "login": "rearm@example.com", "fail_login": true }));
    let retry_core = Core::open(&retry_dir, &retry_dir, "rtok".into(), OsString::new()).unwrap();
    let retry_ln = retry_core.listen(&retry_dir).await.unwrap();
    let retry_port = retry_ln.local_addr().unwrap().port();
    let retry_srv = tokio::spawn(server::serve(retry_ln, retry_core.clone()));
    {
        let _bad = EnvGuard::set(&bad_bin);
        retry_core.start_link();
        sleep(Duration::from_millis(200)).await;
    }
    let mut rws = connect_ws(&format!("ws://127.0.0.1:{retry_port}/api/m/local"), &[("authorization", "Bearer rtok")]).await.unwrap();
    let _ = rws.next().await.unwrap().unwrap();
    let fail_res = call_ws(&mut rws, 1, Call::LinkSet(LinkChoice::Tailscale)).await;
    assert_eq!(fail_res["error"]["kind"], serde_json::to_value(ErrorKind::Upstream).unwrap());
    write_state(&retry_dir, json!({ "online": true, "expired": false, "login": "rearm@example.com" }));
    for _ in 0..60 {
        let st = call_ws(&mut rws, 2, Call::LinkGet).await;
        if st["reply"]["result"]["online"] == true {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    let recovered = call_ws(&mut rws, 3, Call::LinkGet).await;
    assert_eq!(recovered["reply"]["result"]["online"], true);
    assert_eq!(recovered["reply"]["result"]["via"]["login"], "rearm@example.com");
    drop(rws);
    retry_core.stop_link();
    retry_srv.abort();
    drop(retry_core);

    // 8. I49: the stub holds each /status poll until the test releases it with the next scripted outcome, so as poll k+1 arrives Core has applied outcomes 0..k, the last one included; it is online exactly when the last success reported online, unexpired, with a login known then or before, and fewer than 3 failures (errors or hangs) followed it; a poll comes within 2.5 s of the release before it, and 0.9–1.7 s after a hung one arrived, so a hung one is given up at the 1 s request timeout (V63), while one answered after 600 ms counts as a success; a test that holds a poll near the timeout fails.
    let poll_dir = common::workdir("tailscale-polls");
    SavedLink::Tailscale.save(&poll_dir).unwrap();
    let gate = poll_dir.join("tailnet");
    let state = |tag: &str| match tag {
        "on" => json!({ "online": true, "login": "poll@example.com" }),
        "slow" => json!({ "online": true, "login": "poll@example.com", "status_delay_ms": 600 }),
        "anon" => json!({ "online": true, "login": "" }),
        "off" => json!({ "online": false, "login": "poll@example.com" }),
        "exp" => json!({ "online": true, "expired": true, "login": "poll@example.com" }),
        "fail" => json!({ "online": true, "login": "poll@example.com", "status_error": true }),
        _ => json!({ "online": true, "login": "poll@example.com", "status_hang": true }),
    };
    let put = |tag: &str| {
        let mut v = state(tag);
        v["gate"] = json!(true);
        write_state(&poll_dir, v);
    };
    let starts = || match fs::read_to_string(gate.join("status_log")) {
        Ok(text) => text.lines().map(|l| l.split_once(' ').map(|(n, at)| (n.parse::<usize>().unwrap(), at.parse::<u128>().unwrap())).unwrap()).collect::<Vec<_>>(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => panic!("read status_log: {e}"),
    };
    let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let mut tags = vec!["anon", "on", "fail", "fail", "fail", "slow", "hang", "fail", "on", "anon", "fail", "fail", "on", "exp", "off", "hang", "hang", "hang", "slow"];
    for seed in 1..=2u64 {
        let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        tags.extend((0..12).map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            ["on", "slow", "anon", "off", "exp", "fail", "hang"][(x % 7) as usize]
        }));
    }
    put("on");
    let poll_core = Core::open(&poll_dir, &poll_dir, "ptok".into(), OsString::new()).unwrap();
    let poll_ln = poll_core.listen(&poll_dir).await.unwrap();
    let poll_port = poll_ln.local_addr().unwrap().port();
    let poll_srv = tokio::spawn(server::serve(poll_ln, poll_core.clone()));
    let mut pws = connect_ws(&format!("ws://127.0.0.1:{poll_port}/api/m/local"), &[("authorization", "Bearer ptok")]).await.unwrap();
    let _ = pws.next().await.unwrap().unwrap();
    poll_core.start_link();
    let (mut online, mut failures, mut known) = (false, 0, false);
    let mut last: Option<(u128, u128)> = None;
    for k in 0..=tags.len() {
        let at = timeout(Duration::from_secs(10), async {
            loop {
                if let Some(&(n, at)) = starts().get(k) {
                    assert_eq!(n, k);
                    return at;
                }
                sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no poll {k}"));
        if let Some((arrived, released)) = last {
            assert!(released < arrived + 300, "the test held poll {} for {} ms; with a 600 ms answer that nears Core's 1 s request timeout", k - 1, released - arrived);
            assert!(at >= released, "poll {k} came before poll {} was released", k - 1);
            assert!(at - released <= 2500, "poll {k} came {} ms after the release before it", at - released);
            if tags[k - 1] == "hang" {
                assert!((900..=1700).contains(&(at - arrived)), "poll {k} came {} ms after hung poll {} arrived; Core gives one up at its 1 s request timeout", at - arrived, k - 1);
            }
        }
        let got = call_ws(&mut pws, k as u64 + 1, Call::LinkGet).await["reply"]["result"]["online"].clone();
        assert_eq!(got, json!(online), "at poll {k}, after {:?}", &tags[k.saturating_sub(5)..k]);
        let Some(tag) = tags.get(k).copied() else { break };
        put(tag);
        last = Some((at, now()));
        File::create(gate.join(format!("go{k}"))).unwrap();
        match tag {
            "fail" | "hang" => {
                failures += 1;
                online &= failures < 3;
            }
            t => {
                failures = 0;
                known |= t != "anon";
                online = matches!(t, "on" | "slow" | "anon") && known;
            }
        }
    }
    drop(pws);
    poll_core.stop_link();
    poll_srv.abort();
    drop(poll_core);
    fs::remove_dir_all(&poll_dir).unwrap();

    fs::remove_dir_all(&retry_dir).unwrap();
    fs::remove_dir_all(&off_dir).unwrap();
    fs::remove_dir_all(&root).unwrap();
}

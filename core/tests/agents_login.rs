mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::acp::Caps;
use ely::agents::{Decl, Found, Params, Settings};
use ely::agents_cache::{CatalogCache, Opening};
use ely::check::{Checks, ITEMS, Outcome};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn call(ws: &mut Ws, id: u64, method: &str, params: Value) -> Value {
    ws.send(Message::Text(json!({"id": id, "method": method, "params": params}).to_string().into())).await.unwrap();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(30), ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        if let Message::Text(text) = msg {
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == json!(id) {
                return frame;
            }
        }
    }
}

fn seed(data: &Path, marker: &Path) {
    fs::create_dir_all(data).unwrap();
    let mut settings = Settings::load(data).unwrap();
    for (id, args) in [("stub", vec!["--rich", "--config-models", "m1,m2", "--login-file", marker.to_str().unwrap()]), ("locked", vec!["--rich", "--login"])] {
        let args = args.into_iter().map(str::to_owned).collect();
        let decl = Decl { id: id.into(), name: id.into(), command: vec![STUB.to_owned()], detect: STUB.to_owned(), main: Params { args, mode: None }, worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        let mut checks: Checks = ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect();
        if id == "stub" {
            checks.insert(ITEMS[0], Outcome::Fail { detail: "agent needs login".into() });
        }
        settings.set_checks(&decl, checks);
        if id == "locked" {
            let found = [Found { id: id.into(), path: STUB.into(), version: Ok("1.0.0".into()) }];
            settings.set_agent(id, true, &found).unwrap();
        }
    }
    settings.save(data).unwrap();
}

fn agent<'a>(agents: &'a Value, id: &str) -> &'a Value {
    listed(agents, id).unwrap()
}

fn listed<'a>(agents: &'a Value, id: &str) -> Option<&'a Value> {
    agents["reply"]["result"]["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == json!(id))
}

fn models(agent: &Value) -> Vec<String> {
    agent["catalog"]["models"].as_array().map(|m| m.iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect()).unwrap_or_default()
}

/// A stub declaration with `args`; `checked` stores passing self-check results so Core does not check it, and `on` enables it.
fn stub(settings: &mut Settings, id: &str, args: &[&str], checked: bool, on: bool) {
    let args = args.iter().map(|a| (*a).to_owned()).collect();
    let decl = Decl { id: id.into(), name: id.into(), command: vec![STUB.to_owned()], detect: STUB.to_owned(), main: Params { args, mode: None }, worker: Params::default() };
    settings.add_custom(decl.clone()).unwrap();
    if checked {
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    }
    if on {
        settings.set_agent(id, true, &[Found { id: id.into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    }
}

/// A Core with its own data folder, serving WebSocket clients on a random port.
struct Bench {
    root: PathBuf,
    data: PathBuf,
    core: Arc<Core>,
    port: u16,
    handle: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Bench {
    async fn open(name: &str, seed: impl FnOnce(&mut Settings, &Path)) -> Self {
        let root = workdir(name);
        let (data, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root));
        for dir in [&data, &bin, &config] {
            fs::create_dir_all(dir).unwrap();
        }
        let mut settings = Settings::load(&data).unwrap();
        seed(&mut settings, &root);
        settings.save(&data).unwrap();
        let core = Core::open(&root, &data, TOKEN.to_owned(), bin.into_os_string()).unwrap();
        let listener = core.listen(&config).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(server::serve(listener, core.clone()));
        Self { root, data, core, port, handle }
    }

    async fn client(&self) -> Ws {
        let mut req = format!("ws://127.0.0.1:{}/api/m/local", self.port).into_client_request().unwrap();
        req.headers_mut().insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
        tokio_tungstenite::connect_async(req).await.unwrap().0
    }

    /// Polls agents.list until `done` holds for agent `id`, or 30 s pass; returns the last listing.
    async fn until(&self, ws: &mut Ws, id: &str, done: impl Fn(Option<&Value>) -> bool) -> Value {
        let start = Instant::now();
        let mut n = 10_000;
        loop {
            n += 1;
            let list = call(ws, n, "agents.list", json!({})).await;
            if done(listed(&list, id)) || start.elapsed() > Duration::from_secs(30) {
                return list;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn close(self, clients: Vec<Ws>) {
        for mut ws in clients {
            ws.close(None).await.unwrap();
        }
        let weak = Arc::downgrade(&self.core);
        drop(self.core);
        self.handle.abort();
        let _ = self.handle.await;
        while weak.strong_count() > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[tokio::test]
async fn login_runs_authenticate_and_reads_the_catalog_again() {
    let root = workdir("agents-login");
    let (data, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root));
    let marker = root.join("logged-in");
    seed(&data, &marker);
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();
    let core = Core::open(&root, &data, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    let weak = Arc::downgrade(&core);
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(server::serve(listener, core));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();

    let before = call(&mut ws, 1, "agents.list", json!({"catalog": "stub", "refresh": true})).await;
    let listed = call(&mut ws, 2, "agents.list", json!({})).await;
    let terminal = call(&mut ws, 3, "agents.login", json!({"agent": "stub", "method": "ely-terminal"})).await;
    let unknown = call(&mut ws, 4, "agents.login", json!({"agent": "stub", "method": "nope"})).await;
    let missing = call(&mut ws, 5, "agents.login", json!({"agent": "ghost", "method": "ely-login"})).await;
    let marked_early = marker.exists();
    let login = call(&mut ws, 6, "agents.login", json!({"agent": "stub", "method": "ely-login"})).await;
    let project = root.join("project");
    fs::create_dir_all(&project).unwrap();
    let created = call(&mut ws, 7, "session.create", json!({"dir": project, "agent": "locked", "text": "hi"})).await;
    let mut locked = Value::Null;
    for n in 0..300 {
        let list = call(&mut ws, 100 + n, "agents.list", json!({})).await;
        locked = agent(&list, "locked").clone();
        if locked["login"] == json!(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let decl = json!({"id": "fresh", "name": "Fresh", "detect": STUB, "command": [STUB, "--rich", "--login"]});
    let added = call(&mut ws, 8, "agents.update", json!({"op": "add", "decl": decl})).await;
    let mut fresh = Value::Null;
    for n in 0..300 {
        let list = call(&mut ws, 1000 + n, "agents.list", json!({})).await;
        fresh = agent(&list, "fresh").clone();
        if fresh["checking"] == json!(false) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    ws.close(None).await.unwrap();
    handle.abort();
    let _ = handle.await;
    while weak.strong_count() > 0 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    fs::remove_dir_all(&root).unwrap();

    assert_eq!(before["error"]["kind"], json!("needs_login"), "{before}");
    let stub = agent(&listed, "stub");
    assert_eq!(stub["login"], json!(true), "a needs_login probe marks the agent");
    let auth = &stub["caps"]["auth"];
    assert_eq!(auth[0]["id"], json!("ely-login"), "{listed}");
    assert_eq!(auth[1]["terminal"]["args"], json!(["login"]), "{listed}");
    assert_eq!(terminal["error"]["kind"], json!("bad_request"), "{terminal}");
    assert_eq!(unknown["error"]["kind"], json!("bad_request"), "{unknown}");
    assert_eq!(missing["error"]["kind"], json!("unknown_agent"), "{missing}");
    assert!(!marked_early, "refused methods never reach authenticate");
    assert_eq!(login["type"], json!("reply"), "{login}");
    let models: Vec<&str> = login["reply"]["result"]["catalog"]["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(models, ["m1", "m2"], "{login}");
    let after = agent(&login, "stub");
    assert_eq!(after["login"], json!(false), "{login}");
    assert_eq!(after["checking"], json!(true), "a failed self-check runs again after login: {login}");
    assert_eq!(created["type"], json!("reply"), "{created}");
    assert_eq!(locked["login"], json!(true), "a session that fails with needs_login marks the agent: {locked}");
    assert_eq!(added["type"], json!("reply"), "{added}");
    assert_eq!(fresh["fit"], json!("unusable"), "{fresh}");
    assert_eq!(fresh["login"], json!(true), "a self-check that needs a login records it with the methods: {fresh}");
    assert_eq!(fresh["caps"]["auth"][0]["id"], json!("ely-login"), "{fresh}");
}

/// I28 (B038): while agents.json cannot be written, adding an agent fails without starting its self-check, removing one fails keeping its model catalog and running self-check, and a self-check that ends then keeps its results in memory; once saves work again the removal goes through.
#[tokio::test]
async fn i28_failed_saves_leave_agents_checks_and_catalogs_as_they_were() {
    let bench = Bench::open("agents-save", |s, _| stub(s, "kept", &["--config-models", "m1,m2"], true, true)).await;
    let mut ws = bench.client().await;
    let log = bench.root.join("fresh.log");
    let probed = call(&mut ws, 1, "agents.list", json!({"catalog": "kept", "refresh": true})).await;
    let slow = json!({"id": "slow", "name": "Slow", "detect": STUB, "command": [STUB, "--delay", "1"]});
    let added_slow = call(&mut ws, 2, "agents.update", json!({"op": "add", "decl": slow})).await;
    let file = bench.data.join("agents.json");
    let saved = fs::read(&file).unwrap();
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    let fresh = json!({"id": "fresh", "name": "Fresh", "detect": STUB, "command": [STUB, "--log", log]});
    let added = call(&mut ws, 3, "agents.update", json!({"op": "add", "decl": fresh})).await;
    let removed = call(&mut ws, 4, "agents.update", json!({"op": "remove", "id": "kept"})).await;
    let removed_slow = call(&mut ws, 5, "agents.update", json!({"op": "remove", "id": "slow"})).await;
    let during = call(&mut ws, 6, "agents.list", json!({})).await;
    let checked = bench.until(&mut ws, "slow", |a| a.is_some_and(|a| a["checking"] == json!(false))).await;
    let fresh_ran = log.exists();
    fs::remove_dir(&file).unwrap();
    fs::write(&file, saved).unwrap();
    let removed_later = call(&mut ws, 7, "agents.update", json!({"op": "remove", "id": "kept"})).await;
    let after = call(&mut ws, 8, "agents.list", json!({})).await;
    bench.close(vec![ws]).await;

    assert_eq!(models(&agent(&probed, "kept").clone()), ["m1", "m2"], "{probed}");
    assert_eq!(added_slow["type"], json!("reply"), "{added_slow}");
    for failed in [&added, &removed, &removed_slow] {
        assert!(failed["error"]["kind"].is_string(), "a change that cannot be saved fails: {failed}");
    }
    assert!(listed(&during, "fresh").is_none(), "{during}");
    assert_eq!(models(agent(&during, "kept")), ["m1", "m2"], "a failed removal keeps the catalog: {during}");
    assert_eq!(agent(&during, "slow")["checking"], json!(true), "a failed removal keeps the running self-check: {during}");
    let slow = agent(&checked, "slow");
    assert_eq!(slow["checking"], json!(false), "{checked}");
    assert!(slow["checks"].is_object(), "a self-check whose save failed keeps its results in memory: {checked}");
    assert!(!fresh_ran, "an add that was not saved never starts a self-check");
    assert_eq!(removed_later["type"], json!("reply"), "{removed_later}");
    assert!(listed(&after, "kept").is_none(), "{after}");
}

/// I28 (B200): a login whose agent was removed, or removed and added again with another command, while it ran is answered unknown_agent.
#[tokio::test]
async fn i28_a_login_whose_agent_changed_meanwhile_is_unknown_agent() {
    let gates: Vec<PathBuf> = ["gate-a", "gate-b"].iter().map(|g| workdir(&format!("agents-auth-{g}"))).collect();
    let (a, b) = (gates[0].to_string_lossy().into_owned(), gates[1].to_string_lossy().into_owned());
    let bench = Bench::open("agents-auth", |s, _| {
        stub(s, "replaced", &["--rich", "--auth-gate", &a], true, false);
        stub(s, "gone", &["--rich", "--auth-gate", &b], true, false);
    })
    .await;
    let mut ws = bench.client().await;
    let mut replies = Vec::new();
    for (n, (id, gate)) in ["replaced", "gone"].into_iter().zip(&gates).enumerate() {
        let mut login = bench.client().await;
        let id = id.to_owned();
        let pending = tokio::spawn(async move {
            let reply = call(&mut login, 1, "agents.login", json!({"agent": id, "method": "ely-login"})).await;
            login.close(None).await.unwrap();
            reply
        });
        let start = Instant::now();
        while !gate.join("asked").exists() {
            assert!(start.elapsed() < Duration::from_secs(30), "authenticate never started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let id = ["replaced", "gone"][n];
        let removed = call(&mut ws, 10 * n as u64 + 1, "agents.update", json!({"op": "remove", "id": id})).await;
        assert_eq!(removed["type"], json!("reply"), "{removed}");
        if n == 0 {
            let decl = json!({"id": id, "name": id, "detect": STUB, "command": [STUB, "--rich", "--login"]});
            let added = call(&mut ws, 2, "agents.update", json!({"op": "add", "decl": decl})).await;
            assert_eq!(added["type"], json!("reply"), "{added}");
        }
        fs::write(gate.join("release"), "").unwrap();
        replies.push(pending.await.unwrap());
    }
    bench.until(&mut ws, "replaced", |a| a.is_some_and(|a| a["checking"] == json!(false))).await;
    bench.close(vec![ws]).await;
    for gate in &gates {
        fs::remove_dir_all(gate).unwrap();
    }
    for reply in &replies {
        assert_eq!(reply["error"]["kind"], json!("unknown_agent"), "{reply}");
    }
}

/// I29 (B199): the background warm-up of an enabled agent marked needs-login probes it again rather than serving its cached catalog, so a login done outside Ely clears the mark.
#[tokio::test]
async fn i29_a_warm_up_probes_a_needs_login_agent_again() {
    let bench = Bench::open("agents-warm", |s, root| {
        let marker = root.join("logged-in");
        fs::write(&marker, "1").unwrap();
        stub(s, "warm", &["--rich", "--config-models", "m1,m2", "--login-file", marker.to_str().unwrap()], true, true);
    })
    .await;
    let mut ws = bench.client().await;
    let marker = bench.root.join("logged-in");
    let first = call(&mut ws, 1, "agents.list", json!({"catalog": "warm", "refresh": true})).await;
    fs::remove_file(&marker).unwrap();
    let refused = call(&mut ws, 2, "agents.list", json!({"catalog": "warm", "refresh": true})).await;
    let marked = call(&mut ws, 3, "agents.list", json!({})).await;
    fs::write(&marker, "1").unwrap();
    bench.core.clone().scan().await;
    let warmed = bench.until(&mut ws, "warm", |a| a.is_some_and(|a| a["login"] == json!(false))).await;
    bench.close(vec![ws]).await;

    assert_eq!(models(agent(&first, "warm")), ["m1", "m2"], "{first}");
    assert_eq!(refused["error"]["kind"], json!("needs_login"), "{refused}");
    assert_eq!(agent(&marked, "warm")["login"], json!(true), "{marked}");
    assert_eq!(models(agent(&marked, "warm")), ["m1", "m2"], "the cached catalog stays: {marked}");
    assert_eq!(agent(&warmed, "warm")["login"], json!(false), "the warm-up probed again: {warmed}");
}

/// I29 (V43): a warm-up whose call generation predates a needs-login probe but that starts after the login records its own result and clears the mark.
#[tokio::test]
async fn i29_a_warm_up_started_after_a_login_clears_the_mark() {
    let root = workdir("agents-warm-login");
    let cache = CatalogCache::load(&root);
    let args = ["--rich", "--config-models", "m1,m2"].into_iter().map(str::to_owned).collect();
    let decl = Decl { id: "warm".into(), name: "warm".into(), command: vec![STUB.to_owned()], detect: STUB.to_owned(), main: Params { args, mode: None }, worker: Params::default() };
    let found = Found { id: "warm".into(), path: STUB.into(), version: Ok("1.0.0".into()) };
    let (warm, probe) = (cache.next_generation(), cache.next_generation());
    cache.store_caps(&decl, &found, Caps::default(), Opening::NeedsLogin, probe, probe);
    assert!(cache.login(&decl, &found));
    cache.forget_probe("warm");
    let first = cache.load_or_probe(&decl, &found, &root, false, warm).await.map(|c| c.models.len()).map_err(|e| e.to_string());
    let (login, caps) = (cache.login(&decl, &found), cache.caps(&decl, &found));
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(first, Ok(2), "the warm-up reads the catalog");
    assert!(!login, "the warm-up that opened a session clears the login mark");
    assert!(caps.is_some_and(|c| c.image), "the warm-up's capabilities are recorded");
}

/// Waits in real time until `gate` holds `name`, failing if `step` ends first.
async fn reach<T: std::fmt::Debug>(gate: &Path, name: &str, step: &mut std::pin::Pin<&mut impl std::future::Future<Output = T>>) {
    let start = Instant::now();
    while !gate.join(name).exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "the agent never got {name}");
        tokio::select! {
            r = step.as_mut() => panic!("answered before {name}: {r:?}"),
            _ = tokio::time::sleep(Duration::from_millis(10)) => {}
        }
    }
}

/// I43 (V56): an agent that answers initialize but never session/new ends the catalog with an error after OPEN.
#[tokio::test]
async fn a_catalog_whose_session_never_opens_fails_after_open() {
    let gate = workdir("agents-new-gate");
    let args = vec!["--new-gate".to_owned(), gate.to_string_lossy().into_owned()];
    let decl = Decl { id: "held".into(), name: "held".into(), command: vec![STUB.to_owned()], detect: STUB.to_owned(), main: Params { args, mode: None }, worker: Params::default() };
    let step = ely::agents::catalog(&decl, &gate);
    tokio::pin!(step);
    reach(&gate, "new", &mut step).await;
    tokio::time::pause();
    let (paused, real) = (tokio::time::Instant::now(), Instant::now());
    let (caps, r) = step.await;
    let (waited, took) = (paused.elapsed(), real.elapsed());
    fs::remove_dir_all(&gate).unwrap();
    assert!(caps.is_some(), "initialize was answered");
    assert!(r.as_ref().is_err_and(|e| e.to_string().contains("no answer to session/new within 300 s")), "{r:?}");
    assert!(waited + Duration::from_secs(1) >= ely::acp::OPEN && took < Duration::from_secs(10), "{waited:?} {took:?}");
}

/// I43 (V56): a login whose authenticate is never answered fails after 600 s.
#[tokio::test]
async fn a_login_never_authenticated_fails_after_ten_minutes() {
    let gate = workdir("agents-auth-held");
    let g = gate.to_string_lossy().into_owned();
    let bench = Bench::open("agents-auth-timeout", |s, _| stub(s, "held", &["--rich", "--auth-gate", &g], true, false)).await;
    let mut ws = bench.client().await;
    ws.send(Message::Text(json!({"id": 1, "method": "agents.login", "params": {"agent": "held", "method": "ely-login"}}).to_string().into())).await.unwrap();
    let answer = async {
        loop {
            if let Message::Text(text) = ws.next().await.expect("socket open").unwrap() {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["id"] == json!(1) {
                    return frame;
                }
            }
        }
    };
    tokio::pin!(answer);
    reach(&gate, "asked", &mut answer).await;
    tokio::time::pause();
    let (paused, real) = (tokio::time::Instant::now(), Instant::now());
    let frame = answer.await;
    let (waited, took) = (paused.elapsed(), real.elapsed());
    bench.close(vec![ws]).await;
    fs::remove_dir_all(&gate).unwrap();
    assert_eq!(frame["type"], json!("fail"), "{frame}");
    assert!(frame["error"]["message"].as_str().is_some_and(|m| m.contains("no answer to authenticate within 600 s")), "{frame}");
    assert!(waited + Duration::from_secs(1) >= Duration::from_secs(600) && took < Duration::from_secs(10), "{waited:?} {took:?}");
}

/// T71 (2): a first prompt that reports a needed login marks the agent even when it fails right after the session opened.
#[tokio::test(flavor = "multi_thread")]
async fn a_prompt_needing_login_right_after_opening_marks_the_agent() {
    for round in 0..5 {
        let bench = Bench::open("agents-login-first-prompt", |settings, root| {
            let gate = root.join("gate.txt");
            fs::write(&gate, "Please log in").unwrap();
            stub(settings, "gate", &["--limit-file", gate.to_str().unwrap()], true, true);
        })
        .await;
        let project = bench.root.join("project");
        fs::create_dir(&project).unwrap();
        let mut ws = bench.client().await;
        let made = call(&mut ws, 1, "session.create", json!({"dir": project, "agent": "gate", "text": "hi"})).await;
        assert!(made["reply"]["result"]["id"].is_string(), "{made}");
        let list = bench.until(&mut ws, "gate", |a| a.is_some_and(|a| a["login"] == json!(true))).await;
        assert_eq!(agent(&list, "gate")["login"], json!(true), "round {round}: {list}");
        let gone = call(&mut ws, 2, "session.delete", json!({"session": made["reply"]["result"]["id"]})).await;
        assert!(gone["reply"]["error"].is_null(), "{gone}");
        bench.close(vec![ws]).await;
    }
}

/// T71 (3): a refresh of the whole list runs a failed self-check of an added agent again, so a login done in a terminal is seen; a plain listing and an already passing agent do not check.
#[tokio::test(flavor = "multi_thread")]
async fn a_refresh_runs_a_failed_self_check_again() {
    let bench = Bench::open("agents-recheck", |settings, root| {
        let marker = root.join("logged-in");
        stub(settings, "term", &["--rich", "--login-file", marker.to_str().unwrap()], false, false);
        let decl = settings.decls().into_iter().find(|d| d.id == "term").unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Fail { detail: "agent needs login".into() })).collect());
        stub(settings, "fine", &["--rich"], true, false);
    })
    .await;
    let mut ws = bench.client().await;
    let plain = call(&mut ws, 1, "agents.list", json!({})).await;
    fs::write(bench.root.join("logged-in"), "").unwrap();
    let refreshed = call(&mut ws, 2, "agents.list", json!({"refresh": true})).await;
    let done = bench.until(&mut ws, "term", |a| a.is_some_and(|a| a["checking"] == json!(false))).await;
    bench.close(vec![ws]).await;
    assert_eq!(agent(&plain, "term")["checking"], json!(false), "{plain}");
    assert_eq!(agent(&refreshed, "term")["checking"], json!(true), "{refreshed}");
    assert_eq!(agent(&refreshed, "fine")["checking"], json!(false), "{refreshed}");
    let term = agent(&done, "term");
    assert_eq!(term["checks"]["stream"]["result"], json!("pass"), "the check ran again with the login: {done}");
    assert_eq!(term["login"], json!(false), "{done}");
}

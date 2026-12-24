//! I29: a prompt that asks for a login marks the agent although the session's first capabilities take long to be written.

mod common;

use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::check::ITEMS;
use ely::protocol::ErrorKind;
use ely::server::{self, Core};
use ely::store::{self, Kind};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// How many of the runtime's blocking threads are kept busy, all it has, as an agent's session opens.
const THREADS: usize = 4;
static HELD: AtomicUsize = AtomicUsize::new(0);

struct Hold;

#[derive(Default)]
struct Line(String);

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

impl<S: tracing::Subscriber> Layer<S> for Hold {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        let mut line = Line::default();
        event.record(&mut line);
        // The last line before the capabilities are written: what is written next waits for a thread.
        if line.0 == "session ready" {
            for _ in 0..THREADS {
                tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(600)));
            }
            HELD.fetch_add(1, Ordering::Relaxed);
        }
    }
}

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

/// I29 (B420): when an agent's first prompt asks for a login while the write of its first capabilities still waits for a thread, the agent is listed as needing a login.
#[test]
fn i29_a_first_prompt_that_asks_for_a_login_marks_the_agent() {
    tracing_subscriber::registry().with(Hold).init();
    tokio::runtime::Builder::new_multi_thread().enable_all().max_blocking_threads(THREADS).build().unwrap().block_on(marked());
}

async fn marked() {
    let root = workdir("login-mark");
    let (data, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root));
    for dir in [&data, &bin, &config] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut settings = Settings::load(&data).unwrap();
    let ids: Vec<String> = (0..5).map(|n| format!("stub{n}")).collect();
    for id in &ids {
        let decl = Decl { id: id.clone(), name: id.clone(), detect: STUB.into(), command: vec![STUB.into()], main: Params { mode: None, args: vec!["--rich".into(), "--login-prompt".into()] }, worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, ely::check::Outcome::Pass)).collect());
        settings.set_agent(id, true, &[Found { id: id.clone(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    }
    settings.save(&data).unwrap();
    let core = Core::open(&root, &data, "tok".to_owned(), bin.into_os_string()).unwrap();
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    let mut ws = tokio_tungstenite::connect_async(req).await.unwrap().0;
    let mut n = 0;
    for (k, id) in ids.iter().enumerate() {
        let dir = root.join(format!("w{k}"));
        fs::create_dir(&dir).unwrap();
        assert_eq!(HELD.load(Ordering::Relaxed), k, "{id}: the threads were taken for another session");
        n += 1;
        let made = call(&mut ws, n, "session.create", json!({"dir": dir, "agent": id, "text": "hi"})).await;
        let session = made["reply"]["result"]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
        let start = Instant::now();
        loop {
            n += 1;
            let list = call(&mut ws, n, "sessions.list", json!({})).await;
            let meta = list["reply"]["result"]["sessions"].as_array().unwrap().iter().find(|s| s["id"] == json!(session)).unwrap().clone();
            if meta["status"] != json!("running") {
                break;
            }
            assert!(start.elapsed() < Duration::from_secs(60), "{meta}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let thread = store::read(&data.join("sessions").join(&session).join("main.jsonl"), 0, usize::MAX).unwrap();
        let errors: Vec<_> = thread.iter().filter_map(|e| if let Kind::Error { kind, .. } = &e.kind { Some(*kind) } else { None }).collect();
        assert_eq!(errors, [Some(ErrorKind::NeedsLogin)], "{id}: the first prompt asked for no login");
    }
    // What a late write would still change is written by now.
    tokio::time::sleep(Duration::from_secs(2)).await;
    n += 1;
    let list = call(&mut ws, n, "agents.list", json!({})).await;
    let agents = list["reply"]["result"]["agents"].as_array().unwrap().clone();
    ws.close(None).await.unwrap();
    served.abort();
    drop(core);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(HELD.load(Ordering::Relaxed), 5, "each session opened once with the blocking threads busy");
    for id in &ids {
        let agent = agents.iter().find(|a| a["decl"]["id"] == json!(id)).unwrap();
        assert_eq!((&agent["login"], agent["caps"]["auth"][0]["id"].as_str()), (&json!(true), Some("ely-login")), "{agent}");
    }
}

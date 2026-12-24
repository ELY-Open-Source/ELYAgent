//! I48: what the log gets when a remote link fails. This binary has a single test, since it reads the log and names the Tailscale helper by an environment variable.

mod common;

use std::fmt::Write;
use std::fs;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use ely::link::SavedLink;
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;

const WAIT: Duration = Duration::from_secs(30);

type Lines = Arc<Mutex<Vec<String>>>;

/// Keeps the warnings and errors, each with its fields.
struct Loud(Lines);

struct Line(String);

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        write!(self.0, " {}={value:?}", field.name()).unwrap();
    }
}

impl<S: tracing::Subscriber> Layer<S> for Loud {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        if *event.metadata().level() <= tracing::Level::WARN {
            let mut line = Line(event.metadata().target().to_owned());
            event.record(&mut line);
            self.0.lock().unwrap().push(line.0);
        }
    }
}

/// A hub that fails as the first part of its address says.
async fn pair(State(asked): State<Lines>, UrlPath(how): UrlPath<String>) -> Response {
    asked.lock().unwrap().push(format!("pair {how}"));
    let good = |kind: &str| axum::Json(json!({"id": "m_1", "kind": kind, "token": "t"})).into_response();
    match how.as_str() {
        "junk" => "not json".into_response(),
        "phone" => good("phone"),
        "machine" => good("machine"),
        "long" => "x".repeat(70_000).into_response(),
        status => StatusCode::from_u16(status.parse().unwrap()).unwrap().into_response(),
    }
}

async fn uplink(State(tokens): State<Lines>, UrlPath(how): UrlPath<String>, upgrade: WebSocketUpgrade) -> Response {
    tokens.lock().unwrap().push(how.clone());
    if let Ok(status) = how.parse() {
        return StatusCode::from_u16(status).unwrap().into_response();
    }
    upgrade.on_upgrade(async move |mut ws| {
        use axum::extract::ws::{CloseFrame, Message};
        let frame = match how.as_str() {
            "stray" => Message::Text("what".into()),
            "revoked" => Message::Close(Some(CloseFrame { code: 4001, reason: "".into() })),
            _ => return,
        };
        ws.send(frame).await.ok();
        while let Some(Ok(_)) = ws.recv().await {}
    })
}

struct Bench {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    id: u64,
    lines: Lines,
    refusals: usize,
    /// What the hub was asked for.
    asked: Lines,
    /// Written by the helper as it starts.
    mark: PathBuf,
}

impl Bench {
    /// Sets the link, which fails for `reason` as a `kind` once the hub was asked for the pairings `asked`, or for Tailscale the helper `started` or not, and finds the reason among the lines logged since.
    async fn refused(&mut self, case: &str, choice: Value, (kind, reason): (&str, &str), asked: &[&str], started: bool) {
        let before = self.lines.lock().unwrap().len();
        self.asked.lock().unwrap().clear();
        match fs::remove_file(&self.mark) {
            Err(e) if !matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => panic!("{case}: {e}"),
            _ => {}
        }
        self.id += 1;
        self.ws.send(Message::text(json!({"id": self.id, "method": "link.set", "params": choice}).to_string())).await.unwrap();
        let frame = loop {
            let msg = tokio::time::timeout(WAIT, self.ws.next()).await.unwrap_or_else(|_| panic!("{case}: no answer")).unwrap().unwrap();
            let Message::Text(text) = msg else { continue };
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == self.id {
                break frame;
            }
        };
        let said = frame["error"]["message"].as_str().unwrap_or_else(|| panic!("{case}: the link was set: {frame}")).to_owned();
        let lines = self.lines.lock().unwrap()[before..].to_vec();
        let told: String = said.chars().take(40).collect();
        assert!(lines.iter().any(|l| l.contains(&told)), "{case}: {said:?} is not in the log: {lines:#?}");
        assert!(frame["error"]["kind"] == kind && said.contains(reason), "{case}: refused for another reason than {kind}, {reason:?}: {frame}");
        assert_eq!((&*self.asked.lock().unwrap(), self.mark.exists()), (&asked.iter().map(|how| format!("pair {how}")).collect::<Vec<_>>(), started), "{case}: pairings the hub was asked for, whether the helper started");
        self.refusals += 1;
    }
}

/// Starts a Core with `saved` as its link and waits until the log says `expect`.
async fn logged(dir: &Path, case: &str, saved: SavedLink, lines: &Lines, expect: &str) {
    fs::create_dir_all(dir).unwrap();
    let before = lines.lock().unwrap().len();
    saved.save(dir).unwrap();
    let core = Core::open(dir, dir, "tok".into(), Default::default()).unwrap();
    let _listener = core.listen(dir).await.unwrap();
    core.start_link();
    let start = Instant::now();
    while !lines.lock().unwrap()[before..].iter().any(|l| l.contains(expect)) {
        assert!(start.elapsed() < WAIT, "{case}: no line has {expect:?}: {:#?}", &lines.lock().unwrap()[before..]);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    core.stop_link();
}

/// I48 (B097, B102, B103): when setting a link, its uplink or its helper fails, the log gets a warning or an error that says why.
#[tokio::test(flavor = "multi_thread")]
async fn i48_a_failed_link_is_logged() {
    let lines = Lines::default();
    tracing_subscriber::registry().with(Loud(lines.clone())).init();
    let root = common::workdir("link-failures");
    let helper = root.join(if cfg!(windows) { "helper.exe" } else { "helper" });
    // SAFETY: the only test of this binary, before any Core reads it.
    unsafe { std::env::set_var("ELY_TAILNET_BIN", &helper) };
    let dials = Lines::default();
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let hub = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let app = Router::new().route("/{how}/api/pair", post(pair)).route("/{how}/api/uplink", get(uplink)).with_state(dials.clone());
    let hubbed = tokio::spawn(async move { axum::serve(listener, app).await });
    let dead = {
        let gone = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        format!("http://127.0.0.1:{}", gone.local_addr().unwrap().port())
    };

    let data = root.join("data");
    fs::create_dir_all(&data).unwrap();
    let core = Core::open(&root, &data, "tok".into(), Default::default()).unwrap();
    let listener = core.listen(&data).await.unwrap();
    let mut req = format!("ws://127.0.0.1:{}/api/m/local", listener.local_addr().unwrap().port()).into_client_request().unwrap();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    let mut bench = Bench { ws: tokio_tungstenite::connect_async(req).await.unwrap().0, id: 0, lines: lines.clone(), refusals: 0, asked: dials.clone(), mark: data.join("tailnet/mock_started.json") };

    let code = "ABCD2345";
    let cloudflare = |url: &str, code: &str| json!({"via": "cloudflare", "url": url, "code": code});
    bench.refused("an address without TLS", cloudflare("http://example.com", code), ("bad_request", "http://example.com"), &[], false).await;
    bench.refused("a short code", cloudflare(&format!("{hub}/500"), "short"), ("bad_request", "invalid pairing code format"), &[], false).await;
    bench.refused("nothing listens", cloudflare(&dead, code), ("upstream", &dead), &[], false).await;
    let answers = [
        ("junk", "upstream", "invalid hub reply"),
        ("phone", "upstream", "invalid machine credentials"),
        ("long", "upstream", "exceeded 64 KiB"),
        ("302", "upstream", "HTTP 302"),
        ("400", "bad_request", "invalid pairing code format"),
        ("401", "invalid_code", "Pairing code is invalid"),
        ("403", "upstream", "HTTP 403"),
        ("429", "rate_limited", "Too many failed"),
        ("500", "upstream", "HTTP 500"),
        ("503", "upstream", "HTTP 503"),
    ];
    for (how, kind, reason) in answers {
        bench.refused(how, cloudflare(&format!("{hub}/{how}"), code), (kind, reason), &[how], false).await;
    }
    // A link that cannot be saved, for both ways.
    fs::create_dir(data.join("link.json")).unwrap();
    bench.refused("Cloudflare, not saved", cloudflare(&format!("{hub}/machine"), code), ("io", "link.json"), &["machine"], false).await;

    let tailscale = json!({"via": "tailscale"});
    bench.refused("no helper", tailscale.clone(), ("unavailable", "Cannot find the ely-tailnet helper"), &[], false).await;
    fs::write(&helper, "not a program").unwrap();
    bench.refused("a helper that does not run", tailscale.clone(), ("upstream", "spawn "), &[], false).await;
    fs::remove_file(&helper).unwrap();
    common::copy_exec(Path::new(env!("CARGO_BIN_EXE_ely-tailnet-stub")), &helper);
    fs::write(data.join("tailnet"), "in the way").unwrap();
    bench.refused("a helper that ends before it is ready", tailscale.clone(), ("upstream", "exited before ready"), &[], false).await;
    fs::remove_file(data.join("tailnet")).unwrap();
    fs::create_dir(data.join("tailnet")).unwrap();
    fs::write(data.join("tailnet/mock_state.json"), r#"{"fail_login": true}"#).unwrap();
    bench.refused("a helper that fails the login", tailscale.clone(), ("upstream", "simulated login failure"), &[], true).await;
    fs::write(data.join("tailnet/mock_state.json"), r#"{"online": true, "login": "a@b"}"#).unwrap();
    bench.refused("Tailscale, not saved", tailscale, ("io", "link.json"), &[], true).await;
    assert_eq!(bench.refusals, 19);
    bench.ws.close(None).await.unwrap();
    served.abort();
    drop(core);

    for (how, expect) in [("500", "uplink connect failed"), ("401", "uplink rejected"), ("drop", "closed soon after connecting"), ("stray", "unrecognized frame"), ("revoked", "machine revoked")] {
        let saved = SavedLink::Cloudflare { url: format!("{hub}/{how}"), id: "m_1".into(), token: "t".into() };
        logged(&root.join(format!("uplink-{how}")), how, saved, &lines, expect).await;
        assert!(dials.lock().unwrap().iter().any(|d| d == how), "{how}: the hub was not dialled");
    }
    for (state, expect) in [(r#"{"status_error": true}"#, "status poll failed"), (r#"{"exit_once_started": true}"#, "exited unexpectedly"), ("", "helper start failed")] {
        let dir = root.join(expect.replace(' ', "-"));
        fs::create_dir(&dir).unwrap();
        if state.is_empty() {
            fs::write(dir.join("tailnet"), "in the way").unwrap();
        } else {
            fs::create_dir(dir.join("tailnet")).unwrap();
            fs::write(dir.join("tailnet/mock_state.json"), state).unwrap();
        }
        logged(&dir, expect, SavedLink::Tailscale, &lines, expect).await;
    }
    hubbed.abort();
    let start = Instant::now();
    // On Windows the helper's file is held until its last process has ended.
    while let Err(e) = fs::remove_dir_all(&root) {
        assert!(start.elapsed() < WAIT, "{e}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

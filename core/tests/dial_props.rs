//! I48, I51: what Core makes of a hub's answers to its uplink dials and to a deploy's pairings.

mod common;

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use ely::link::{SavedLink, pair_hub};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const WAIT: Duration = Duration::from_secs(60);

/// How the hub meets one dial.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Dial {
    /// Refused with this status.
    Refuse(u16),
    /// Taken, then closed with this code.
    Close(u16),
    /// Taken, then dropped without a Close.
    Drop,
    /// Taken, then sent a frame no hub sends.
    Garbage,
}

/// The dials the hub ends the link with; every other one is to be tried again.
const ENDS: [Dial; 2] = [Dial::Refuse(401), Dial::Close(4001)];
const RETRIED: [Dial; 14] = [
    Dial::Refuse(302), Dial::Refuse(400), Dial::Refuse(403), Dial::Refuse(404), Dial::Refuse(407), Dial::Refuse(429), Dial::Refuse(500), Dial::Refuse(503),
    Dial::Close(1000), Dial::Close(1011), Dial::Close(4000), Dial::Close(4003), Dial::Drop, Dial::Garbage,
];

type Script = Arc<(Vec<Dial>, Mutex<Vec<Instant>>)>;

async fn uplink(State(script): State<Script>, upgrade: WebSocketUpgrade) -> Response {
    let n = {
        let mut dials = script.1.lock().unwrap();
        dials.push(Instant::now());
        dials.len() - 1
    };
    let dial = script.0[n.min(script.0.len() - 1)];
    if let Dial::Refuse(status) = dial {
        return StatusCode::from_u16(status).unwrap().into_response();
    }
    upgrade.on_upgrade(move |mut socket| async move {
        match dial {
            Dial::Close(code) => {
                let _ = socket.send(Message::Close(Some(CloseFrame { code, reason: "".into() }))).await;
                while let Some(Ok(_)) = socket.recv().await {}
            }
            Dial::Garbage => {
                let _ = socket.send(Message::Text("? what".into())).await;
                while let Some(Ok(_)) = socket.recv().await {}
            }
            _ => {}
        }
    })
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// Whether Core reports its link as revoked, over the connection the app uses.
async fn revoked(port: u16) -> bool {
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("Authorization", "Bearer tok".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws.send(WsMsg::text(json!({"id": 1, "method": "link.get"}).to_string())).await.unwrap();
    loop {
        let WsMsg::Text(text) = ws.next().await.expect("Core closed the connection").unwrap() else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == 1 {
            return frame["reply"]["result"]["revoked"].as_bool().unwrap();
        }
    }
}

/// Runs one script to its end; gives each dial's answer but the last, and how long after that dial the next one came.
async fn dialled(dir: &Path, dials: Vec<Dial>) -> Vec<(Dial, Duration)> {
    let case = format!("{dials:?}");
    let script: Script = Arc::new((dials, Mutex::default()));
    let url = serve(Router::new().route("/api/uplink", get(uplink)).with_state(script.clone())).await;
    std::fs::create_dir(dir).unwrap();
    SavedLink::Cloudflare { url, id: "m_1".into(), token: "tok_m".into() }.save(dir).unwrap();
    let core = Core::open(dir, dir, "tok".into(), OsString::new()).unwrap();
    let listener = core.listen(dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    core.start_link();
    let start = Instant::now();
    while !tokio::time::timeout(WAIT, revoked(port)).await.unwrap_or_else(|_| panic!("{case}: Core does not answer")) {
        assert!(start.elapsed() < WAIT, "{case}: after {} dials the link is not revoked", script.1.lock().unwrap().len());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // A link marked before its last answer has dials still to come here.
    let marked = script.1.lock().unwrap().len();
    // Longer than the wait before one more dial would be: the link ends by itself, nothing here stops it.
    tokio::time::sleep(Duration::from_millis((500 << (script.0.len() - 1)) + 1000)).await;
    let at = script.1.lock().unwrap().clone();
    core.stop_link();
    served.abort();
    assert_eq!((marked, at.len()), (script.0.len(), script.0.len()), "{case}: dials when the link was marked revoked, and after");
    let waits: Vec<Duration> = at.windows(2).map(|pair| pair[1] - pair[0]).collect();
    for (n, wait) in waits.iter().enumerate() {
        assert!(*wait >= Duration::from_millis(500 << n), "{case}: dial {} came {wait:?} after the one before", n + 2);
    }
    script.0.iter().copied().zip(waits).collect()
}

/// I48 (B581, B582): whichever of 9 statuses, 5 Close codes, a drop and a stray frame a hub answers a dial with, Core dials again, never sooner than 0.5, 1 and 2 s in turn and, by the shortest wait after refused dials and after ended uplinks each, no more than 0.45 s later; only a 401 or a Close 4001 marks the link revoked, and no dial follows it. Each answer alone before one of those two, and seeded runs of three.
#[tokio::test(flavor = "multi_thread")]
async fn i48_only_the_hub_refusing_the_token_ends_the_dialling() {
    let mut runs: Vec<Vec<Dial>> = ENDS.map(|end| vec![end]).to_vec();
    runs.extend(RETRIED.iter().enumerate().map(|(i, dial)| vec![*dial, ENDS[i % 2]]));
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut pick = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    runs.extend((0..24).map(|_| vec![RETRIED[pick(14)], RETRIED[pick(14)], RETRIED[pick(14)], ENDS[pick(2)]]));
    // Each wait after each of the two ways a dial fails, whatever the draws gave.
    runs.extend([Dial::Refuse(500), Dial::Drop].map(|dial| vec![dial, dial, dial, ENDS[0]]));
    // 2 ends alone, each of the 14 other answers before one, 24 drawn runs of three and these 2.
    assert_eq!((runs.len(), runs.iter().map(Vec::len).max()), (42, Some(4)));
    let root = common::workdir("dial-props");
    let tasks: Vec<_> = runs.into_iter().enumerate().map(|(n, run)| {
        let dir = root.join(n.to_string());
        tokio::spawn(async move { dialled(&dir, run).await })
    }).collect();
    // By whether the dial was refused or taken and then ended.
    let mut shortest = [[Duration::MAX; 3]; 2];
    for task in tasks {
        for (n, (dial, wait)) in task.await.unwrap().into_iter().enumerate() {
            let least = &mut shortest[usize::from(!matches!(dial, Dial::Refuse(_)))][n];
            *least = wait.min(*least);
        }
    }
    std::fs::remove_dir_all(&root).unwrap();
    // A busy machine delays some dials, so the longest a wait may be is asked of the shortest of its kind.
    for (how, waits) in ["a refused dial", "an ended uplink"].iter().zip(shortest) {
        for (n, wait) in waits.into_iter().enumerate() {
            assert!(wait < Duration::from_millis((500 << n) + 450), "wait {} after {how} is never under {wait:?}", n + 1);
        }
    }
}

/// How the hub meets one pairing.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Pair {
    /// The code is used up, the answer lost behind a gateway error.
    Lost,
    /// The code is used up, the answer cut off.
    Cut,
    /// The hub fails before it looks at the code.
    Down,
}

#[derive(Default)]
struct Codes {
    issued: u8,
    open: HashSet<String>,
    tried: Vec<String>,
}

type Pairing = Arc<(Vec<Pair>, Mutex<Codes>)>;

async fn issue(State(hub): State<Pairing>) -> Json<Value> {
    let mut codes = hub.1.lock().unwrap();
    codes.issued += 1;
    let code = format!("AAAAAAA{}", codes.issued + 1);
    codes.open.insert(code.clone());
    Json(json!({ "code": code, "minutes": 10 }))
}

async fn pair(State(hub): State<Pairing>, Json(body): Json<Value>) -> Response {
    let mut codes = hub.1.lock().unwrap();
    let code = body["code"].as_str().unwrap().to_owned();
    let step = hub.0.get(codes.tried.len()).copied();
    codes.tried.push(code.clone());
    if step == Some(Pair::Down) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if !codes.open.remove(&code) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "invalid_code" }))).into_response();
    }
    match step {
        Some(Pair::Cut) => Body::from_stream(futures_util::stream::iter([Ok("{\"id\":"), Err(std::io::Error::other("cut"))])).into_response(),
        Some(_) => StatusCode::BAD_GATEWAY.into_response(),
        None => Json(json!({ "id": "m-1", "kind": "machine", "name": "pc", "token": "t" })).into_response(),
    }
}

/// I51 (B657), exhaustive over runs of up to two failed pairings, each of three kinds: a deploy's pairing goes through once the hub answers, and never sends a code twice.
#[tokio::test(flavor = "multi_thread")]
async fn i51_a_deploys_pairing_never_sends_a_code_twice() {
    let kinds = [Pair::Lost, Pair::Cut, Pair::Down];
    let mut runs: Vec<Vec<Pair>> = vec![vec![]];
    runs.extend(kinds.map(|k| vec![k]));
    runs.extend(kinds.iter().flat_map(|a| kinds.map(|b| vec![*a, b])));
    assert_eq!(runs.len(), 1 + 3 + 9);
    let tasks: Vec<_> = runs.into_iter().map(|run| tokio::spawn(async move {
        let case = format!("{run:?}");
        let hub: Pairing = Arc::new((run, Mutex::default()));
        let url = serve(Router::new().route("/", post(issue)).route("/api/pair", post(pair)).with_state(hub.clone())).await;
        let first = issue(State(hub.clone())).await.0["code"].as_str().unwrap().to_owned();
        let (_keep, mut cancel) = tokio::sync::watch::channel(false);
        let got = tokio::time::timeout(WAIT, pair_hub(&url, "s3cret", first, "pc", false, &mut cancel)).await.unwrap_or_else(|_| panic!("{case}: the pairing never ended"));
        let tried = hub.1.lock().unwrap().tried.clone();
        assert!(matches!(&got, Ok(SavedLink::Cloudflare { id, .. }) if id == "m-1"), "{case}: {got:?} after {tried:?}");
        assert_eq!(tried.len(), hub.0.len() + 1, "{case}: {tried:?}");
        assert_eq!(tried.iter().collect::<HashSet<_>>().len(), tried.len(), "{case}: {tried:?}");
    })).collect();
    for task in tasks {
        task.await.unwrap();
    }
}

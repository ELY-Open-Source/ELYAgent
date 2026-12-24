//! I20, I43: calls sent back to back on one connection that must take effect in the order they were sent.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Puts a call in the buffer, so that those before a flush reach Core together.
async fn put(ws: &mut Ws, id: usize, method: &str, params: Value) {
    ws.feed(Message::text(json!({"id": id, "method": method, "params": params}).to_string())).await.unwrap();
}

async fn send(ws: &mut Ws, id: usize, method: &str, params: Value) {
    ws.send(Message::text(json!({"id": id, "method": method, "params": params}).to_string())).await.unwrap();
}

async fn answer(ws: &mut Ws) -> (usize, Value) {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(60), ws.next()).await.expect("frame in time").expect("socket open").unwrap();
        let Message::Text(text) = msg else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if let Some(id) = frame["id"].as_u64() {
            return (id as usize, frame);
        }
    }
}

/// I20, I43: when follow-ups and renames are sent without waiting for answers, the agent is asked the questions in the order sent (B447), and the renames apply and are answered in the order sent (B456).
// Of 1, 2, 4 and 16 workers, two mix up tasks started together the most; one never does.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn i43_mixed_followups_and_updates_take_effect_in_order() {
    let root = workdir("call-order");
    let (data, work, log) = (root.join("data"), root.join("work"), root.join("prompts"));
    for dir in [&data, &work] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut settings = Settings::load(&data).unwrap();
    let command = [STUB, "--fork", "--log", log.to_str().unwrap()].map(str::to_owned).to_vec();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    settings.save(&data).unwrap();
    let core = Core::open(&root, &data, "tok".into(), Default::default()).unwrap();
    let listener = core.listen(&data).await.unwrap();
    let mut req = format!("ws://127.0.0.1:{}/api/m/local", listener.local_addr().unwrap().port()).into_client_request().unwrap();
    req.headers_mut().insert("authorization", "Bearer tok".parse().unwrap());
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut ws = tokio_tungstenite::connect_async(req).await.unwrap().0;
    send(&mut ws, 1, "session.create", json!({"dir": work, "agent": "stub", "text": "hi"})).await;
    let made = answer(&mut ws).await.1;
    let id = made["reply"]["result"]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    let (mut n, start) = (1, Instant::now());
    loop {
        n += 1;
        send(&mut ws, n, "sessions.list", json!({})).await;
        if answer(&mut ws).await.1["reply"]["result"]["sessions"][0]["status"] != "running" {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(60), "the first turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let (mut asked, mut turns) = (Vec::new(), 0);
    for mix in 0..4 {
        let (mut left, mut sent, mut before) = ([40, 80], Vec::new(), None);
        while left != [0, 0] {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            let update = usize::from(x % (left[0] + left[1]) as u64 >= left[0] as u64);
            left[update] -= 1;
            n += 1;
            let text = format!("mix {mix} call {n}.");
            if update == 1 {
                put(&mut ws, n, "session.update", json!({"session": id, "title": text})).await;
            } else {
                put(&mut ws, n, "followup.ask", json!({"session": id, "question": text})).await;
                asked.push(text.clone());
            }
            turns += usize::from(before.replace(update).is_some_and(|b| b != update));
            sent.push((n, update == 1, text));
        }
        ws.flush().await.unwrap();
        let (mut got, mut came) = (BTreeMap::new(), Vec::new());
        while got.len() < sent.len() {
            let (id, frame) = answer(&mut ws).await;
            came.push(id);
            assert!(got.insert(id, frame).is_none(), "{id} answered twice");
        }
        let renames: Vec<usize> = sent.iter().filter(|(_, update, _)| *update).map(|(n, ..)| *n).collect();
        came.retain(|n| renames.contains(n));
        assert_eq!(came, renames, "mix {mix}: the order the renames were answered in");
        let mut last = (0, String::new());
        for (n, update, text) in sent {
            let result = &got[&n]["reply"]["result"];
            if update {
                let rev = result["rev"].as_u64().unwrap_or_else(|| panic!("{}", got[&n]));
                assert!(rev > last.0 && result["title"] == *text, "{text} after {last:?}: revision {rev}, {}", result["title"]);
                last = (rev, text);
            } else {
                assert!(result["text"].as_str().is_some_and(|t| t.contains(&text)), "{text}: {}", got[&n]);
            }
        }
        n += 1;
        send(&mut ws, n, "sessions.list", json!({})).await;
        assert_eq!(answer(&mut ws).await.1["reply"]["result"]["sessions"][0]["title"], *last.1);
    }
    let read: Vec<String> = fs::read_to_string(&log).unwrap().lines().filter_map(|l| l.strip_prefix("start stub: mix")).map(|l| format!("mix{l}")).collect();
    ws.close(None).await.unwrap();
    served.abort();
    drop(core);
    let start = Instant::now();
    // On Windows the log is held until the agent has ended.
    while let Err(e) = fs::remove_dir_all(&root) {
        assert!(start.elapsed() < Duration::from_secs(30), "{e}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(read, asked);
    assert!(turns > 80, "follow-ups and updates hardly mixed: {turns}");
}

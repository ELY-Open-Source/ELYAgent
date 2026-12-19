use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::server::{self, Core};
use futures_util::SinkExt;
use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use crate::common::{STUB, workdir};
use crate::{Client, TOKEN, session_push};

#[derive(Debug, Clone)]
enum Op {
    Read { session: usize, main: bool, after: Option<u64>, before: Option<u64>, unwatch: bool },
    List,
    Unknown,
    Garbage,
    Binary,
}

fn op() -> impl Strategy<Value = Op> {
    let at = proptest::option::weighted(0.3, 0u64..4);
    prop_oneof![
        6 => (0usize..3, prop::bool::weighted(0.85), at.clone(), at, prop::bool::weighted(0.15)).prop_map(|(session, main, after, before, unwatch)| Op::Read { session, main, after, before, unwatch }),
        2 => Just(Op::List),
        1 => Just(Op::Unknown),
        1 => Just(Op::Garbage),
        1 => Just(Op::Binary),
    ]
}

/// Core with an enabled, checked stub agent, serving on a random port.
async fn start(root: &Path) -> u16 {
    let (dir, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(root));
    for d in [&dir, &bin, &config] {
        fs::create_dir_all(d).unwrap();
    }
    let mut settings = Settings::load(&dir).unwrap();
    let decl = Decl { id: "stub".into(), name: "stub".into(), command: vec![STUB.to_owned()], detect: STUB.to_owned(), main: Params::default(), worker: Params::default() };
    settings.add_custom(decl.clone()).unwrap();
    settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("1.0.0".into()) }]).unwrap();
    settings.save(&dir).unwrap();
    let core = Core::open(root, &dir, TOKEN.to_owned(), bin.into_os_string()).unwrap();
    let listener = core.listen(&config).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(server::serve(listener, core));
    port
}

/// Sends `ops` pipelined, then checks each id's single answer, the read order, and that a turn in each session pushes events only for the modeled watch.
async fn case(port: u16, sessions: &[String; 2], ops: &[Op]) -> Result<(), TestCaseError> {
    let mut client = Client::connect(port).await;
    let mut watch: Option<String> = None;
    let (mut expect, mut reads, mut zero) = (BTreeMap::new(), Vec::new(), 0);
    for (i, op) in ops.iter().enumerate() {
        let id = i as u64 + 1;
        match op {
            Op::Read { session, main, after, before, unwatch } => {
                let name = sessions.get(*session).cloned().unwrap_or_else(|| "0".repeat(32));
                let mut params = json!({"session": name, "thread": if *main { "main" } else { "nope" }});
                for (key, at) in [("after", after), ("before", before)] {
                    if let Some(at) = at {
                        params[key] = json!(at);
                    }
                }
                let ok = if *unwatch {
                    params["unwatch"] = json!(true);
                    after.is_none() && before.is_none()
                } else {
                    !(after.is_some() && before.is_some()) && *session < 2 && *main
                };
                if ok {
                    watch = (!*unwatch).then_some(name);
                } else if !(*unwatch || (*main && watch.as_deref() == Some(name.as_str()))) {
                    watch = None;
                }
                client.send(json!({"id": id, "method": "thread.read", "params": params}).to_string()).await;
                expect.insert(id, ok);
                reads.push(id);
            }
            Op::List => {
                client.send(json!({"id": id, "method": "sessions.list", "params": {}}).to_string()).await;
                expect.insert(id, true);
            }
            Op::Unknown => {
                client.send(json!({"id": id, "method": "session.teleport"}).to_string()).await;
                expect.insert(id, false);
            }
            Op::Garbage => {
                client.send(format!("{{\"id\": {id}, \"method\"")).await;
                zero += 1;
            }
            Op::Binary => {
                client.ws.send(Message::Binary(vec![1, 2].into())).await.unwrap();
                zero += 1;
            }
        }
    }
    let sync = ops.len() as u64 + 1;
    client.send(json!({"id": sync, "method": "sessions.list", "params": {}}).to_string()).await;
    expect.insert(sync, true);
    let (mut got, mut order, mut zeros, mut events) = (BTreeMap::new(), Vec::new(), 0, Vec::new());
    while got.len() < expect.len() || zeros < zero {
        let frame = client.frame().await;
        match frame["type"].as_str().unwrap() {
            "reply" | "fail" => {
                let id = frame["id"].as_u64().unwrap();
                if id == 0 {
                    zeros += 1;
                    prop_assert_eq!(&frame["error"]["kind"], &json!("bad_request"));
                    continue;
                }
                prop_assert!(got.insert(id, frame["type"] == "reply").is_none(), "second answer for {}: {}", id, frame);
                if reads.contains(&id) {
                    order.push(id);
                }
            }
            "event" | "events" => events.push(frame),
            _ => {}
        }
    }
    prop_assert_eq!(zeros, zero);
    prop_assert_eq!(&got, &expect);
    prop_assert_eq!(&order, &reads);
    prop_assert!(events.iter().all(|e| watch.as_deref() == e["session"].as_str() && e["thread"] == "main"), "pushes {:?} with watch {:?}", events, watch);
    for (n, s) in sessions.iter().enumerate() {
        client.send(json!({"id": sync + 1 + n as u64, "method": "session.send", "params": {"session": s, "text": "again"}}).to_string()).await;
    }
    let (mut tail, mut stage) = (std::mem::take(&mut client.pushes), [0u8; 2]);
    let step = |stage: &mut [u8; 2], f: &Value| {
        for (n, s) in sessions.iter().enumerate() {
            let want = if stage[n] == 0 { "running" } else { "waiting" };
            if stage[n] < 2 && session_push(s, Some(want))(f) {
                stage[n] += 1;
            }
        }
    };
    tail.iter().for_each(|f| step(&mut stage, f));
    while stage != [2, 2] {
        let frame = client.frame().await;
        step(&mut stage, &frame);
        tail.push(frame);
    }
    let last = sync + 3;
    client.send(json!({"id": last, "method": "sessions.list", "params": {}}).to_string()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    loop {
        let frame = client.frame().await;
        let end = frame["id"] == last;
        tail.push(frame);
        if end {
            break;
        }
    }
    let answered: Vec<u64> = tail.iter().filter(|f| matches!(f["type"].as_str(), Some("reply" | "fail"))).map(|f| f["id"].as_u64().unwrap()).collect();
    prop_assert_eq!(&answered.iter().copied().collect::<std::collections::BTreeSet<_>>(), &[sync + 1, sync + 2, last].into(), "answers after the first sync: {:?}", answered);
    prop_assert_eq!(answered.len(), 3, "a request answered twice: {:?}", answered);
    let pushed: Vec<&Value> = tail.iter().filter(|f| matches!(f["type"].as_str(), Some("event" | "events"))).collect();
    prop_assert!(pushed.iter().all(|e| watch.as_deref() == e["session"].as_str() && e["thread"] == "main"), "pushes {:?} with watch {:?}", pushed, watch);
    prop_assert_eq!(pushed.is_empty(), watch.is_none(), "watch {:?} got {} pushes", watch, pushed.len());
    Ok(())
}

/// I43: on one socket every request id gets exactly one reply or fail (unreadable ones id 0), thread.read answers keep send order, and events are pushed only for the thread the last successful read watches, none after a failed read of another thread (V55).
#[test]
fn i43_one_answer_per_request_reads_in_order_and_pushes_follow_the_watch() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let root = workdir("protocol-conn-model");
    let (port, sessions) = rt.block_on(async {
        let port = start(&root).await;
        let mut client = Client::connect(port).await;
        let mut ids = Vec::new();
        for name in ["a", "b"] {
            let dir = root.join(name);
            fs::create_dir(&dir).unwrap();
            let meta = client.ok("session.create", json!({"dir": dir, "agent": "stub", "text": "hi"})).await;
            ids.push(meta["id"].as_str().unwrap().to_owned());
        }
        for id in &ids {
            client.push(session_push(id, Some("waiting"))).await;
        }
        (port, [ids[0].clone(), ids[1].clone()])
    });
    let mut runner = TestRunner::new(Config { cases: 24, failure_persistence: None, ..Config::default() });
    let result = runner.run(&prop::collection::vec(op(), 0..10), |ops| rt.block_on(case(port, &sessions, &ops)));
    drop(rt);
    fs::remove_dir_all(&root).unwrap();
    result.unwrap();
}

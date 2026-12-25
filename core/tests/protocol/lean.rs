//! T229 f: a frontend that asks for sessions without their slash commands gets their names instead, everywhere on its connection, and any other gets them whole.
use super::*;

/// A session id that ends in `short`.
fn full(short: &str) -> String {
    format!("{short:0>32}")
}

/// A session.json with `n` commands of about 300 bytes, `tag` in each; sessions of one tag offer the same table.
fn seed(root: &Path, id: &str, tag: &str, n: usize) {
    let id = &full(id);
    let dir = root.join("data").join("sessions").join(id);
    fs::create_dir_all(&dir).unwrap();
    let commands: Vec<Value> = (0..n).map(|i| json!({"name": format!("{tag}-{i}"), "description": "d".repeat(270)})).collect();
    let meta = json!({"id": id, "dir": root, "agent": "stub", "title": format!("Session {id}"), "status": "waiting", "goal": false, "created": 1, "active": 2, "commands": commands});
    fs::write(dir.join("session.json"), meta.to_string()).unwrap();
    fs::write(dir.join("main.jsonl"), "{\"seq\":1,\"at\":1,\"type\":\"status\",\"status\":\"waiting\"}\n").unwrap();
}

/// Every page of the list, and the bytes they came in.
async fn listed(client: &mut Client, lean: bool) -> (Vec<Value>, usize, usize) {
    let (mut all, mut bytes, mut pages) = (Vec::new(), 0, 0);
    loop {
        let mut params = json!({});
        if lean {
            params["lean"] = json!(true);
        }
        if let Some(last) = all.last() {
            let last: &Value = last;
            params["after"] = last["id"].clone();
        }
        let page = client.ok("sessions.list", params).await;
        (bytes, pages) = (bytes + page.to_string().len(), pages + 1);
        all.extend(page["sessions"].as_array().unwrap().iter().cloned());
        if page["more"] != json!(true) {
            return (all, bytes, pages);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions_come_without_their_commands_only_where_that_was_asked_for() {
    let root = common::workdir("lean");
    seed(&root, "a", "one", 3);
    seed(&root, "b", "one", 3);
    seed(&root, "c", "two", 3);
    seed(&root, "d", "none", 0);
    let port = start(&root).await;
    let (mut old, mut new) = (Client::connect(port).await, Client::connect(port).await);

    let (whole, _, _) = listed(&mut old, false).await;
    let (lean, _, _) = listed(&mut new, true).await;
    assert!(whole.iter().all(|s| s.get("offers").is_none()), "{whole:?}");
    assert_eq!(whole.iter().map(|s| s["commands"].as_array().map_or(0, Vec::len)).collect::<Vec<_>>(), [3, 3, 3, 0]);
    assert!(lean.iter().all(|s| s.get("commands").is_none()), "{lean:?}");
    let name = |i: usize| lean[i]["offers"].as_str();
    assert!(name(0).is_some() && name(0) == name(1) && name(2).is_some() && name(0) != name(2) && name(3).is_none(), "{lean:?}");
    for (mut l, mut w) in lean.clone().into_iter().zip(whole.clone()) {
        l.as_object_mut().unwrap().remove("offers");
        w.as_object_mut().unwrap().remove("commands");
        assert_eq!(l, w, "nothing else differs");
    }
    // A later page is as the first one was asked for, whether it says so again or not.
    let next = new.ok("sessions.list", json!({"after": full("a")})).await;
    assert_eq!(next["sessions"].as_array().unwrap(), &lean[1..]);
    let table = new.ok("session.commands", json!({"session": full("c")})).await;
    assert_eq!((&table["offers"], &table["commands"]), (&lean[2]["offers"], &whole[2]["commands"]));
    assert_eq!(new.ok("session.commands", json!({"session": full("d")})).await["commands"], json!([]));
    assert_eq!(new.fails("session.commands", Some(json!({"session": "z"}))).await, "session_not_found");

    // A reply and the push of the same change, on both connections.
    let reply = new.ok("session.update", json!({"session": full("a"), "title": "Renamed"})).await;
    let pushed = |f: &Value| f["type"] == "session" && f["session"]["title"] == "Renamed";
    let (to_new, to_old) = (new.push(pushed).await, old.push(pushed).await);
    for s in [&reply, &to_new["session"]] {
        assert_eq!((s.get("commands"), &s["offers"]), (None, &lean[0]["offers"]), "{s}");
    }
    assert_eq!((&to_old["session"]["commands"], to_old["session"].get("offers")), (&whole[0]["commands"], None));

    // Another connection starts whole again until it asks.
    let mut next = Client::connect(port).await;
    assert_eq!(listed(&mut next, false).await.0[1]["commands"], whole[1]["commands"]);
    let saved = fs::read_to_string(root.join(format!("data/sessions/{}/session.json", full("a")))).unwrap();
    assert!(saved.contains("one-0") && !saved.contains("offers"), "{saved}");
    fs::remove_dir_all(&root).unwrap();
}

/// Prints what a reconnect's list costs; run it by name.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement, not a check"]
async fn measure_lists() {
    for count in [100, 1000] {
        let root = common::workdir(&format!("lean-measure-{count}"));
        for i in 0..count {
            seed(&root, &format!("{i:04}"), &format!("t{}", i % 5), 130);
        }
        let port = start(&root).await;
        for lean in [false, true] {
            let mut client = Client::connect(port).await;
            let begun = std::time::Instant::now();
            let (all, bytes, pages) = listed(&mut client, lean).await;
            println!("LIST {} sessions lean {lean}: {bytes} bytes, {pages} pages, {:?}", all.len(), begun.elapsed());
            client.ok("session.update", json!({"session": full("0001"), "title": format!("n{lean}")})).await;
            let push = client.push(|f| f["type"] == "session" && f["session"]["title"] == format!("n{lean}")).await;
            println!("PUSH lean {lean}: {} bytes", push.to_string().len());
        }
        fs::remove_dir_all(&root).unwrap();
    }
}

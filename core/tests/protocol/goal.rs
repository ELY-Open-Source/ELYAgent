use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::common::{STUB, workdir};
use crate::{Client, ELY, checked, ely, start, thread};

/// Polls until the session has `status`.
async fn reaches(client: &mut Client, id: &str, status: &str) -> Value {
    let start = std::time::Instant::now();
    loop {
        let list = client.ok("sessions.list", json!({})).await["sessions"].clone();
        if let Some(meta) = list.as_array().unwrap().iter().find(|m| m["id"] == id && m["status"] == status) {
            return meta.clone();
        }
        assert!(start.elapsed() < Duration::from_secs(60), "session {id} never became {status}: {list}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn goal_runs_a_registered_checklist_to_done() {
    let root = workdir("protocol-goal");
    let (first, second) = (root.join("first"), root.join("second"));
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    let port = start(&root).await;
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let mut client = Client::connect(port).await;
    let decl = json!({"id": "tasker", "name": "Tasker", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--tasks", ELY, "--home", root]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "tasker").await;
    client.ok("agents.update", json!({"op": "enable", "id": "tasker", "on": true})).await;

    let outside = ely(&root, &root, &["tasks", "TASKS.md"], "");
    let a = client.ok("session.create", json!({"dir": first, "agent": "tasker", "text": "five steps", "goal": true})).await;
    assert_eq!(a["goal"], true);
    let done = reaches(&mut client, a["id"].as_str().unwrap(), "done").await;
    let a_users: Vec<Value> = thread(&mut client, a["id"].as_str().unwrap(), "main").await.into_iter().filter(|e| e["type"] == "user").map(|e| e["text"].clone()).collect();
    let a_texts: Vec<Value> = thread(&mut client, a["id"].as_str().unwrap(), "main").await.into_iter().filter(|e| e["type"] == "text").map(|e| e["text"].clone()).collect();

    let b = client.ok("session.create", json!({"dir": second, "agent": "tasker", "text": "plain"})).await;
    let b_id = b["id"].as_str().unwrap().to_owned();
    reaches(&mut client, &b_id, "waiting").await;
    client.ok("session.goal", json!({"session": b_id, "on": true})).await;
    client.ok("session.send", json!({"session": b_id, "text": "now with goal"})).await;
    let b_done = reaches(&mut client, &b_id, "done").await;
    client.ok("session.goal", json!({"session": b_id, "on": false})).await;
    let b_off = client.ok("sessions.list", json!({})).await["sessions"].clone().as_array().unwrap().iter().find(|m| m["id"] == b_id).unwrap().clone();
    let lists = [&first, &second].map(|d| fs::read_to_string(d.join("TASKS.md")).unwrap());
    drop(client);
    fs::remove_dir_all(&root).unwrap();

    assert!(!outside.0 && outside.2.contains("No Ely session found in"), "{outside:?}");
    assert_eq!(done["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    assert_eq!(a_users, [json!("five steps"), json!("Continue"), json!("Continue"), json!("Continue"), json!("Continue"), json!("Continue")]);
    let registered = format!(" [tasks -> Registered {} (5 open, 0 done, 0 failed)]", Path::new(a["dir"].as_str().unwrap()).join("TASKS.md").display());
    assert!(a_texts[0].as_str().unwrap().ends_with(&registered), "{}", a_texts[0]);
    assert_eq!(a_texts[1..].iter().filter(|t| t.as_str().unwrap().ends_with("[tasks -> ticked]")).count(), 5, "{a_texts:?}");
    assert_eq!(b_done["progress"], json!({"open": 0, "done": 5, "failed": 0}));
    assert_eq!((&b_off["goal"], &b_off["status"]), (&json!(false), &json!("done")));
    for list in lists {
        assert!(!list.contains("[ ]") && list.matches("- [x]").count() == 5, "{list}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restarted_core_resumes_goal_sessions_with_their_unfinished_turn() {
    let root = workdir("protocol-restart");
    let (before, after, project, state) = (root.join("before"), root.join("after"), root.join("project"), root.join("state"));
    for dir in [&project, &state, &after.join("data").join("sessions")] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut client = Client::connect(start(&before).await).await;
    let decl = json!({"id": "stub", "name": "Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "stub").await;
    client.ok("agents.update", json!({"op": "enable", "id": "stub", "on": true})).await;
    drop(client);
    fs::copy(before.join("data").join("agents.json"), after.join("data").join("agents.json")).unwrap();
    let (goal_id, plain) = ("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210");
    for (id, goal) in [(goal_id, true), (plain, false)] {
        let dir = after.join("data").join("sessions").join(id);
        fs::create_dir(&dir).unwrap();
        let mut thread = ely::store::Thread::open(&dir.join("main.jsonl")).unwrap();
        thread.append_all(vec![ely::store::Kind::User { text: "the task".into(), files: Vec::new(), turn: None, joined: false, item: None }, ely::store::Kind::Status { status: ely::store::Status::Running, turn: None }]).unwrap();
        drop(thread);
        let meta = json!({"id": id, "dir": project, "agent": "stub", "title": "t", "status": "running", "goal": goal, "created": 1, "active": 1, "brief": if goal { "start" } else { "none" }, "pending": ["the task"]});
        fs::write(dir.join("session.json"), meta.to_string()).unwrap();
    }

    let mut client = Client::connect(start(&after).await).await;
    reaches(&mut client, goal_id, "stuck").await;
    let events = thread(&mut client, goal_id, "main").await;
    let untouched = thread(&mut client, plain, "main").await;
    let plain_meta = client.ok("sessions.list", json!({})).await["sessions"].clone().as_array().unwrap().iter().find(|m| m["id"] == plain).unwrap().clone();
    drop(client);
    fs::remove_dir_all(&root).unwrap();

    let seqs: Vec<u64> = events.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>(), "{events:?}");
    let pick = |kind: &str| events.iter().filter(|e| e["type"] == kind).map(|e| e["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(pick("user"), ["the task", "Continue", "Continue"], "{events:?}");
    let texts = pick("text");
    let note = include_str!("../../src/retry.md").trim_end();
    assert!(texts[0].starts_with(&format!("stub: {note}\n\nthe task\n\nGoal mode is enabled.")), "the resumed turn goes behind the retry note: {texts:?}");
    assert_eq!(texts[1..], ["stub: Continue", "stub: Continue"]);
    assert_eq!(events[2]["status"], "waiting", "the restart ends the cut turn first: {events:?}");
    assert_eq!(plain_meta["status"], "waiting");
    assert_eq!(untouched.len(), 3, "{untouched:?}");
}

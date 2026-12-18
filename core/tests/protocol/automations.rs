use std::fs;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::common::{STUB, workdir};
use crate::{Client, TOKEN, WAIT, checked, post, start};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccc";
const D: &str = "dddddddddddddddddddddddddddddddd";

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64
}

fn record(id: &str, dir: &std::path::Path, prompt: &str, rule: Value, since: u64) -> Value {
    json!({"automation": {"id": id, "name": id, "prompt": prompt, "dir": dir, "agent": "runner", "goal": false, "rule": rule, "enabled": true, "creator": {"kind": "person"}}, "since": since})
}

/// Polls the session list until `want` holds for it.
pub(crate) async fn sessions_until(client: &mut Client, want: impl Fn(&[Value]) -> bool) -> Vec<Value> {
    let start = Instant::now();
    loop {
        let list = client.ok("sessions.list", json!({})).await["sessions"].as_array().unwrap().clone();
        if want(&list) {
            return list;
        }
        assert!(start.elapsed() < WAIT, "sessions never matched: {list:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn runs<'a>(list: &'a [Value], id: &str) -> Vec<&'a Value> {
    list.iter().filter(|m| m["automation"] == id).collect()
}

/// T112: a due automation opens one run however many it missed, a busy folder holds a run until the folder is free, a failed open is recorded and not retried, a one-time rule turns off after its run, automations.run opens one more now, and a session creates automations for its folder that its runs cannot.
#[tokio::test(flavor = "multi_thread")]
async fn t112_due_automations_run_once_wait_for_a_busy_folder_and_record_failures() {
    let root = workdir("protocol-automations-run");
    let (project, second, other) = (root.join("project"), root.join("second"), root.join("other"));
    for d in [&project, &second, &other] {
        fs::create_dir(d).unwrap();
    }
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let decl = json!({"id": "runner", "name": "Runner", "detect": STUB, "command": [STUB, "--load", state, "--touch", "--slow", "3", "--config-models", "m1:low|high"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "runner").await;
    client.ok("agents.update", json!({"op": "enable", "id": "runner", "on": true})).await;
    client.ok("agents.list", json!({"catalog": "runner"})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "runner", "model": "m1", "on": true})).await;
    let at = now();
    let past = jiff::ZonedDateTime::now().checked_sub(jiff::SignedDuration::from_mins(2)).unwrap().strftime("%Y-%m-%dT%H:%M").to_string();
    let records = [
        record(D, &project, "after", json!({"kind": "every", "minutes": 5}), at - 6 * 60_000),
        record(A, &project, "SLOW nightly", json!({"kind": "every", "minutes": 5}), at - 16 * 60_000),
        record(B, &second, "once", json!({"kind": "once", "at": past}), at - 10 * 60_000),
        record(C, &root.join("gone"), "fails", json!({"kind": "every", "minutes": 5}), at - 6 * 60_000),
    ];
    fs::write(root.join("data").join("automations.json"), serde_json::to_vec_pretty(&json!({"automations": records})).unwrap()).unwrap();
    let wake = json!({"name": "wake", "prompt": "p", "dir": project, "agent": "runner", "rule": {"kind": "every", "minutes": 60}, "enabled": false});
    client.ok("automations.save", wake).await;
    let list = sessions_until(&mut client, |l| [A, B, D].iter().all(|id| runs(l, id).iter().any(|m| m["status"] != "running"))).await;
    let (a, b, d) = (runs(&list, A)[0].clone(), runs(&list, B)[0].clone(), runs(&list, D)[0].clone());
    let entries = client.ok("automations.list", Value::Null).await;
    let entry = |id: &str| entries.as_array().unwrap().iter().find(|e| e["automation"]["id"] == id).unwrap().clone();
    let now_run = client.ok("automations.run", json!({"id": A})).await;
    let missing = client.fails("automations.run", Some(json!({"id": "nope"}))).await;
    let after = sessions_until(&mut client, |l| runs(l, A).len() == 2 && runs(l, A).iter().all(|m| m["status"] != "running")).await;
    let kept = client.ok("automations.list", Value::Null).await;
    let person = client.ok("session.create", json!({"dir": other, "agent": "runner", "model": "m1", "level": "high", "permission": "ask", "text": "hi"})).await;
    let mine = json!({"op": "create", "session": person["id"], "name": "daily", "prompt": "check", "rule": {"kind": "daily", "at": "09:00", "days": [1]}});
    let (made_status, made) = post(port, "/api/automations", Some(TOKEN), &mine).await;
    let pushed = client.push(|f| f["type"] == "automations" && f["automations"].as_array().unwrap().iter().any(|e| e["automation"]["name"] == "daily")).await;
    let (_, from_run) = post(port, "/api/automations", Some(TOKEN), &json!({"op": "create", "session": a["id"], "name": "copy", "prompt": "p", "rule": {"kind": "every", "minutes": 5}})).await;
    let (_, unknown) = post(port, "/api/automations", Some(TOKEN), &json!({"op": "create", "session": "nope", "name": "x", "prompt": "p", "rule": {"kind": "every", "minutes": 5}})).await;
    client.ok("automations.delete", json!({"id": A})).await;
    let kept_runs = client.ok("sessions.list", json!({})).await["sessions"].as_array().unwrap().clone();
    let (_, orphan) = post(port, "/api/automations", Some(TOKEN), &json!({"op": "create", "session": a["id"], "name": "copy", "prompt": "p", "rule": {"kind": "every", "minutes": 5}})).await;
    drop(client);
    fs::remove_dir_all(&root).unwrap();

    assert_eq!([runs(&list, A).len(), runs(&list, B).len(), runs(&list, C).len(), runs(&list, D).len()], [1, 1, 0, 1], "three missed runs merge into one and a failed open opens nothing: {list:?}");
    assert!(a["dir"].as_str().unwrap().ends_with("project") && a["title"] == "SLOW nightly", "{a}");
    assert!(d["created"].as_u64() >= a["active"].as_u64(), "the longest due run opens first and the next waits for its folder, whatever the saving order: {a} {d}");
    assert!(b["dir"].as_str().unwrap().ends_with("second"), "{b}");
    assert_eq!((&entry(B)["automation"]["enabled"], &entry(B)["next"]), (&json!(false), &Value::Null), "a one-time rule turns off after its run");
    assert!(entry(C)["error"].as_str().is_some_and(|e| e.contains("gone")), "{}", entry(C));
    assert!(entry(C)["next"].as_u64() > Some(at), "a failed run is not retried until its next time: {}", entry(C));
    assert!(entry(A)["next"].as_u64() > Some(at) && entry(A)["error"].is_null(), "{}", entry(A));
    assert_eq!((&now_run["automation"], &now_run["title"]), (&json!(A), &json!("SLOW nightly")));
    assert_eq!(missing, "automation_not_found");
    assert_eq!(runs(&after, A).len(), 2);
    assert_eq!(kept.as_array().unwrap().iter().find(|e| e["automation"]["id"] == A).unwrap()["next"], entry(A)["next"], "a run now leaves the schedule as it was");
    assert_eq!(made_status, 200);
    let made: Value = serde_json::from_str(&made).unwrap();
    let saved = &made["saved"]["automation"];
    assert_eq!((&saved["dir"], &saved["agent"], &saved["creator"], &saved["enabled"]), (&person["dir"], &json!("runner"), &json!({"kind": "session", "id": person["id"]}), &json!(true)), "{made}");
    assert_eq!((&saved["model"], &saved["level"], &saved["permission"]), (&json!("m1"), &json!("high"), &json!("ask")), "a session's automation takes its model, level and permission mode: {made}");
    assert!(pushed["automations"].as_array().unwrap().iter().any(|e| e == &made["saved"]), "{pushed}");
    assert!(from_run.contains("a run cannot create automations"), "{from_run}");
    assert!(unknown.contains("not found"), "{unknown}");
    assert_eq!(runs(&kept_runs, A).len(), 2, "a deleted automation's runs stay and keep its id");
    assert!(orphan.contains("a run cannot create automations"), "a run still cannot create one after its automation is deleted: {orphan}");
}

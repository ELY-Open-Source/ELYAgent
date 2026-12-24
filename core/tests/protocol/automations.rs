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
    let stored: Value = serde_json::from_slice(&fs::read(root.join("data").join("automations.json")).unwrap()).unwrap();
    let last = |id: &str| stored["automations"].as_array().unwrap().iter().find(|s| s["automation"]["id"] == id).unwrap()["last"].as_u64();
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
    // Core still runs; a session at work would write in the folder while it is deleted.
    sessions_until(&mut client, |l| l.iter().all(|m| m["status"] != "running")).await;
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
    assert!(last(A) >= a["created"].as_u64() && last(D) >= d["created"].as_u64(), "a run is recorded when its session has opened, so a slow open does not leave it due (T153): {:?} {a} {:?} {d}", last(A), last(D));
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

/// Makes `automations.json` impossible to replace, or possible again: read-only on Windows, a read-only data folder on Unix.
fn writable(data: &std::path::Path, on: bool) {
    #[cfg(windows)]
    {
        let file = data.join("automations.json");
        let mut p = fs::metadata(&file).unwrap().permissions();
        p.set_readonly(!on);
        fs::set_permissions(&file, p).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(data, fs::Permissions::from_mode(if on { 0o700 } else { 0o500 })).unwrap();
    }
}

/// Runs one due automation while `automations.json` cannot be written, in `dir` (a missing folder makes the run fail); midway the file also stops parsing, so the automation list cannot be read while paused; returns sessions while paused, the automation as pushed once it resumes, and sessions after that.
async fn unrecorded(name: &str, missing: bool) -> (Vec<Value>, Value, Vec<Value>, u64) {
    let root = workdir(name);
    let (project, other) = (root.join("project"), root.join("other"));
    for d in [&project, &other] {
        fs::create_dir(d).unwrap();
    }
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let decl = json!({"id": "runner", "name": "Runner", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "runner").await;
    client.ok("agents.update", json!({"op": "enable", "id": "runner", "on": true})).await;
    let data = root.join("data");
    let at = now();
    let dir = if missing { root.join("gone") } else { project.clone() };
    let file = data.join("automations.json");
    let content = serde_json::to_vec_pretty(&json!({"automations": [record(A, &dir, "p", json!({"kind": "every", "minutes": 5}), at - 6 * 60_000)]})).unwrap();
    fs::write(&file, &content).unwrap();
    writable(&data, false);
    client.ok("session.create", json!({"dir": other, "agent": "runner", "text": "wake"})).await;
    let paused = client.push(|f| f["type"] == "halted").await;
    let mut late = Client { ws: crate::open(port, "local", Some(TOKEN)).await.unwrap(), next: 0, pushes: Vec::new(), joined: Default::default() };
    let hello = late.frame().await;
    writable(&data, true);
    fs::write(&file, b"{").unwrap();
    let unreadable = client.push(|f| f["type"] == "halted" && f["halted"] != paused["halted"]).await;
    let listed = client.fails("automations.list", None).await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    let while_paused = sessions_until(&mut client, |_| true).await;
    fs::write(&file, &content).unwrap();
    let resumed = client.push(|f| f["type"] == "halted").await;
    let pushed = client.push(|f| f["type"] == "automations" && f["automations"].as_array().unwrap().iter().any(|e| e["automation"]["id"] == A && e["next"].as_u64() > Some(at + 60_000))).await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    let after = sessions_until(&mut client, |_| true).await;
    drop((client, late));
    fs::remove_dir_all(&root).unwrap();
    assert!(paused["halted"].as_str().unwrap().contains("automations.json"), "{paused}");
    assert_eq!(hello["halted"], paused["halted"], "a connection opened while paused learns why in its hello: {hello}");
    assert!(unreadable["halted"].is_string() && !listed.is_empty(), "a new reason reaches open connections even while the list cannot be read: {unreadable} / {listed}");
    assert!(resumed["halted"].is_null(), "resuming is pushed: {resumed}");
    let entry = pushed["automations"].as_array().unwrap().iter().find(|e| e["automation"]["id"] == A).unwrap().clone();
    (while_paused, entry, after, at)
}

/// T153: a run that opens but cannot be recorded pauses the scheduler instead of stopping it; the reason reaches open and new connections, and once the file can be written the run is recorded, the pause clears and nothing opens twice.
#[tokio::test(flavor = "multi_thread")]
async fn t153_an_unrecorded_run_pauses_the_scheduler_until_the_file_can_be_written() {
    let (while_paused, entry, after, at) = unrecorded("protocol-automations-halt", false).await;
    assert_eq!(runs(&while_paused, A).len(), 1, "a paused scheduler opens nothing more: {while_paused:?}");
    assert!(entry["next"].as_u64() > Some(at + 60_000), "the opened run is recorded once the file can be written, so the next is minutes away: {entry}");
    assert_eq!(runs(&after, A).len(), 1, "the recorded run does not open again: {after:?}");
}

/// T153: a run that fails and whose failure cannot be recorded pauses the same way and is recorded with its error, not tried again at once.
#[tokio::test(flavor = "multi_thread")]
async fn t153_an_unrecorded_failed_run_pauses_and_keeps_its_error() {
    let (_, e, _, at) = unrecorded("protocol-automations-halt-failed", true).await;
    assert!(e["next"].as_u64() > Some(at + 60_000) && e["error"].as_str().is_some_and(|m| m.contains("gone")), "the failed run is recorded with its error: {e}");
}

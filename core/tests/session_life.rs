mod common;

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::{Role, Update};
use ely::session::{Asked, Attention, Meta, New, Permission, SessionError, Sessions, Swarm};
use ely::store::Status;
use common::{STUB, alive, idle, pid, workdir};

fn open(root: &Path, args: &[&str]) -> Arc<Sessions> {
    open_as(root, args, None)
}

/// Sessions with one stub agent whose Worker mode is `worker`.
fn open_as(root: &Path, args: &[&str], worker: Option<&str>) -> Arc<Sessions> {
    open_with(root, args, worker, &[])
}

/// `open_as` with `models` of the stub enabled.
fn open_with(root: &Path, args: &[&str], worker: Option<&str>, models: &[&str]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".to_owned(),
        name: "stub".to_owned(),
        detect: STUB.to_owned(),
        command: std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect(),
        main: Params::default(),
        worker: Params { mode: worker.map(str::to_owned), args: Vec::new() },
    };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    for m in models {
        settings.add_model("stub", m).unwrap();
        settings.set_model("stub", m, true, &[]).unwrap();
    }
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

fn update(session: &str) -> Update {
    Update { session: session.to_owned(), title: None, pinned: None, archived: None, seen: None }
}

async fn settled(sessions: &Sessions, id: &str) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).expect("session listed");
        if meta.status != Status::Running {
            return meta;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never settled");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn sessions_can_be_renamed_pinned_archived_and_read_and_turns_leave_attention() {
    let root = workdir("life");
    let (a, b, c) = (root.join("a"), root.join("b"), root.join("c"));
    for d in [&a, &b, &c] {
        std::fs::create_dir_all(d).unwrap();
    }
    let sessions = open(&root, &["--slow", "30"]);
    let done = sessions.create(new(&a, "hi")).unwrap();
    let done = settled(&sessions, &done.id).await;
    let mut renamed = update(&done.id);
    (renamed.title, renamed.pinned, renamed.archived) = (Some(format!("  New   name {}", "y".repeat(150))), Some(true), Some(true));
    let renamed = sessions.update(renamed).unwrap();
    let empty = sessions.update(Update { title: Some(" ".into()), ..update(&done.id) });
    let long = sessions.update(Update { title: Some("x".repeat(201)), ..update(&done.id) });
    let ended = done.ended.unwrap();
    let early = sessions.update(Update { seen: Some(ended - 1), ..update(&done.id) }).unwrap();
    let read = sessions.update(Update { seen: Some(ended), ..update(&done.id) }).unwrap();
    let queued = sessions.create(new(&b, "SLOW first")).unwrap();
    sessions.send(&queued.id, "later".into(), Vec::new(), false).unwrap();
    sessions.stop(&queued.id).await.unwrap();
    let input = settled(&sessions, &queued.id).await;
    let cleared = sessions.queue(&queued.id, &input.queue[0].id, ely::protocol::QueueAction::Cancel, false).await.unwrap();
    let bare = sessions.create(new(&c, "SLOW first")).unwrap();
    sessions.stop(&bare.id).await.unwrap();
    let bare = settled(&sessions, &bare.id).await;
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, &["--slow", "30"]);
    let reopened = sessions.list().into_iter().find(|m| m.id == done.id).unwrap();
    for id in [&done.id, &queued.id, &bare.id] {
        sessions.delete(id).await.unwrap();
    }
    std::fs::remove_dir_all(&root).unwrap();

    assert_eq!((done.attention, done.seen), (Some(Attention::Done), Some(0)), "a clean turn end is done and unread");
    let title = format!("New name {}", "y".repeat(150));
    assert_eq!((renamed.title.as_str(), renamed.pinned, renamed.archived), (title.as_str(), true, true));
    assert!(matches!(empty, Err(SessionError::Invalid(_))), "{empty:?}");
    assert!(matches!(long, Err(SessionError::Invalid(_))), "{long:?}");
    assert_eq!(early.attention, Some(Attention::Done), "done stays until the turn end is read");
    assert_eq!((read.attention, read.seen), (None, Some(ended)));
    assert_eq!(input.attention, Some(Attention::Input), "a stop with messages left in the queue waits for input");
    assert_eq!(cleared.attention, None, "cancelling the last message left by a stop clears input");
    assert_eq!(bare.attention, None, "a stop with an empty queue needs nothing");
    assert_eq!((reopened.title.as_str(), reopened.pinned, reopened.archived, reopened.seen), (title.as_str(), true, true, Some(ended)), "a long title the user chose survives a restart");
}

#[tokio::test]
async fn a_failed_turn_and_a_plan_mode_turn_leave_their_attention() {
    let root = workdir("life-end");
    let (a, b) = (root.join("a"), root.join("b"));
    for d in [&a, &b] {
        std::fs::create_dir_all(d).unwrap();
    }
    let crash = open(&root.join("crash"), &["--crash-on", "1"]);
    let failed = crash.create(new(&a, "hi")).unwrap();
    let failed = settled(&crash, &failed.id).await;
    crash.delete(&failed.id).await.unwrap();
    let sessions = open(&root, &[]);
    let plan = sessions.create(New { permission: Permission::Plan, ..new(&b, "hi") }).unwrap();
    let plan = settled(&sessions, &plan.id).await;
    sessions.delete(&plan.id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    assert_eq!((failed.status, failed.attention), (Status::Stuck, Some(Attention::Failed)));
    assert_eq!(plan.attention, Some(Attention::Plan), "{plan:?}");
}

fn lines(path: &Path) -> Vec<serde_json::Value> {
    std::fs::read_to_string(path).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

fn rewrite(path: &Path, values: &[serde_json::Value]) {
    std::fs::write(path, values.iter().map(|v| format!("{v}\n")).collect::<String>()).unwrap();
}

fn edit_meta(dir: &Path, change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>)) {
    let path = dir.join("session.json");
    let mut meta: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    change(meta.as_object_mut().unwrap());
    std::fs::write(&path, serde_json::to_vec_pretty(&meta).unwrap()).unwrap();
}

#[tokio::test]
async fn a_restart_rebuilds_the_turn_end_from_the_thread() {
    let root = workdir("life-restart");
    let (a, b) = (root.join("a"), root.join("b"));
    for d in [&a, &b] {
        std::fs::create_dir_all(d).unwrap();
    }
    let crash = open(&root, &["--crash-on", "1"]);
    let failed = crash.create(new(&a, "hi")).unwrap();
    settled(&crash, &failed.id).await;
    drop(crash);
    let sessions = open(&root, &[]);
    let plan = sessions.create(New { permission: Permission::Plan, ..new(&b, "hi") }).unwrap();
    settled(&sessions, &plan.id).await;
    drop(sessions);
    let (plan_dir, failed_dir) = (root.join("sessions").join(&plan.id), root.join("sessions").join(&failed.id));
    let mut thread = lines(&plan_dir.join("main.jsonl"));
    assert_eq!(thread.pop().unwrap()["type"], "status");
    rewrite(&plan_dir.join("main.jsonl"), &thread);
    let user = thread.iter().find(|e| e["type"] == "user").unwrap()["seq"].as_u64().unwrap();
    edit_meta(&plan_dir, |m| {
        m.remove("ended");
        m.insert("seen".into(), user.into());
    });
    let stuck = lines(&failed_dir.join("main.jsonl")).last().unwrap().clone();
    assert_eq!((&stuck["type"], &stuck["status"]), (&"status".into(), &"stuck".into()));
    edit_meta(&failed_dir, |m| {
        m.insert("status".into(), "running".into());
        m.insert("pending_seq".into(), user.into());
        m.remove("attention");
        m.remove("ended");
    });
    let sessions = open(&root, &[]);
    let first: Vec<Meta> = sessions.list();
    drop(sessions);
    let refilled = lines(&plan_dir.join("main.jsonl")).last().unwrap().clone();
    edit_meta(&plan_dir, |m| {
        m.remove("ended");
    });
    let sessions = open(&root, &[]);
    let second: Vec<Meta> = sessions.list();
    let after_failed = lines(&failed_dir.join("main.jsonl"));
    for id in [&plan.id, &failed.id] {
        sessions.delete(id).await.unwrap();
    }
    std::fs::remove_dir_all(&root).unwrap();

    let get = |list: &[Meta], id: &str| list.iter().find(|m| m.id == id).unwrap().clone();
    let (plan1, failed1, plan2) = (get(&first, &plan.id), get(&first, &failed.id), get(&second, &plan.id));
    assert_eq!((refilled["type"].as_str(), refilled["status"].as_str()), (Some("status"), Some("waiting")), "the missing turn end is appended");
    assert_eq!((plan1.attention, plan1.ended, plan1.seen), (Some(Attention::Plan), refilled["seq"].as_u64(), Some(user)), "a saved turn end keeps its attention and is unread");
    assert_eq!(plan2.ended, plan1.ended, "a second restart finds the same turn end");
    assert_eq!((failed1.status, failed1.attention, failed1.ended), (Status::Stuck, Some(Attention::Failed), stuck["seq"].as_u64()), "a stuck end the thread holds wins over a running session.json");
    assert!(failed1.seen < failed1.ended, "{failed1:?}");
    assert_eq!(after_failed.last().unwrap()["seq"], stuck["seq"], "no waiting is added after the stuck end");
}

/// T74 (B449): a restart finds the end of a turn started without new messages by its number; a status a Goal switch or the restart itself adds after a turn end is not a turn end; a turn whose start never reached the thread gets one, also a Goal retry right after a failed turn; a second restart finds the same end.
#[tokio::test]
async fn a_restart_ends_a_retry_by_its_number_and_skips_goal_switch_statuses() {
    let root = workdir("life-restart-retry");
    let dirs: Vec<_> = ["a", "b", "c", "d", "e"].iter().map(|n| root.join(n)).collect();
    for d in &dirs {
        std::fs::create_dir_all(d).unwrap();
    }
    let crash = open(&root, &["--crash-on", "1"]);
    let mut switched = Vec::new();
    for d in &dirs[..2] {
        let failed = crash.create(new(d, "hi")).unwrap();
        let stuck = settled(&crash, &failed.id).await;
        crash.update(Update { seen: stuck.ended, ..update(&failed.id) }).unwrap();
        crash.set_goal(&failed.id, true, false, None).unwrap();
        switched.push((failed.id, stuck.ended));
    }
    drop(crash);
    let home = |id: &str| root.join("sessions").join(id);
    let mut thread = lines(&home(&switched[1].0).join("main.jsonl"));
    assert_eq!(thread.pop().unwrap()["status"], "waiting");
    rewrite(&home(&switched[1].0).join("main.jsonl"), &thread);
    let sessions = open(&root, &[]);
    let retried = sessions.create(new(&dirs[2], "hi")).unwrap();
    let retried_end = settled(&sessions, &retried.id).await.ended;
    let unstarted = sessions.create(new(&dirs[3], "hi")).unwrap();
    settled(&sessions, &unstarted.id).await;
    let retry = sessions.create(new(&dirs[4], "hi")).unwrap();
    settled(&sessions, &retry.id).await;
    idle(&sessions).await;
    drop(sessions);
    edit_meta(&home(&retried.id), |m| {
        m.insert("status".into(), "running".into());
        m.insert("goal".into(), true.into());
        m.insert("pending".into(), serde_json::json!(["hi"]));
        m.remove("pending_seq");
        m.remove("ended");
    });
    // Its message reached the thread, its start did not.
    let mut thread = lines(&home(&unstarted.id).join("main.jsonl"));
    let next = thread.len() as u64 + 1;
    thread.push(serde_json::json!({"seq": next, "at": thread[0]["at"], "type": "user", "text": "again", "turn": 2}));
    rewrite(&home(&unstarted.id).join("main.jsonl"), &thread);
    edit_meta(&home(&unstarted.id), |m| {
        m.insert("status".into(), "running".into());
        m.insert("pending".into(), serde_json::json!(["again"]));
        m.insert("pending_seq".into(), next.into());
        m.insert("turns".into(), 2.into());
    });
    let mut thread = lines(&home(&retry.id).join("main.jsonl"));
    assert_eq!(thread.pop().unwrap()["status"], "waiting");
    rewrite(&home(&retry.id).join("main.jsonl"), &thread);
    edit_meta(&home(&retry.id), |m| {
        m.insert("status".into(), "running".into());
        m.insert("goal".into(), true.into());
        m.insert("pending".into(), serde_json::json!(["hi"]));
        m.insert("turns".into(), 2.into());
        m.remove("pending_seq");
    });
    let first = open(&root, &[]).list();
    let sessions = open(&root, &[]);
    let second = sessions.list();
    let restarted_thread = lines(&home(&unstarted.id).join("main.jsonl"));
    let retry_thread = lines(&home(&retry.id).join("main.jsonl"));
    for id in [&switched[0].0, &switched[1].0, &retried.id, &unstarted.id, &retry.id] {
        sessions.delete(id).await.unwrap();
    }
    std::fs::remove_dir_all(&root).unwrap();

    let get = |list: &[Meta], id: &str| list.iter().find(|m| m.id == id).unwrap().clone();
    for (id, ended) in &switched {
        let meta = get(&first, id);
        assert_eq!((meta.status, meta.ended, meta.seen), (Status::Waiting, *ended, *ended), "a Goal switch after the turn end keeps the session read");
    }
    let restarted = get(&first, &retried.id);
    assert_eq!((restarted.status, restarted.ended, restarted.run.resume), (Status::Waiting, retried_end, false), "the turn the thread ended is not run again");
    let tail: Vec<_> = restarted_thread[restarted_thread.len() - 3..].iter().map(|e| (e["type"].clone(), e["status"].clone(), e["turn"].clone())).collect();
    assert_eq!(tail, [("user".into(), serde_json::Value::Null, 2.into()), ("status".into(), "running".into(), 2.into()), ("status".into(), "waiting".into(), serde_json::Value::Null)], "{restarted_thread:?}");
    assert_eq!(get(&first, &unstarted.id).ended, restarted_thread.last().unwrap()["seq"].as_u64(), "the restart ends the turn it closes");
    let tail: Vec<_> = retry_thread[retry_thread.len() - 3..].iter().map(|e| (e["status"].clone(), e["turn"].clone())).collect();
    assert_eq!(tail, [(serde_json::Value::Null, serde_json::Value::Null), ("running".into(), 2.into()), ("waiting".into(), serde_json::Value::Null)], "a retry right after a failed turn keeps its start: {retry_thread:?}");
    assert_eq!(get(&first, &retry.id).ended, retry_thread.last().unwrap()["seq"].as_u64());
    for meta in &first {
        assert_eq!(get(&second, &meta.id).ended, meta.ended, "a second restart finds the same turn end for {}", meta.id);
    }
}

async fn titled(sessions: &Sessions, id: &str) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).expect("session listed");
        if meta.title.starts_with("stub:") || start.elapsed() > Duration::from_secs(5) {
            return meta;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn the_first_turn_names_the_session_unless_renamed_or_unforkable() {
    let root = workdir("life-title");
    let (a, b, c) = (root.join("a"), root.join("b"), root.join("c"));
    for d in [&a, &b, &c] {
        std::fs::create_dir_all(d).unwrap();
    }
    let sessions = open(&root, &["--fork", "--slow", "2"]);
    let named = sessions.create(new(&a, "hello there")).unwrap();
    settled(&sessions, &named.id).await;
    let named = titled(&sessions, &named.id).await;
    let renamed = sessions.create(new(&b, "SLOW hello")).unwrap();
    sessions.update(Update { title: Some("Mine".into()), ..update(&renamed.id) }).unwrap();
    settled(&sessions, &renamed.id).await;
    let renamed = titled(&sessions, &renamed.id).await;
    drop(sessions);
    let plain = open(&root.join("plain"), &[]);
    let kept = plain.create(new(&c, "hello there")).unwrap();
    settled(&plain, &kept.id).await;
    let kept = titled(&plain, &kept.id).await;
    plain.delete(&kept.id).await.unwrap();
    let sessions = open(&root, &["--fork"]);
    let reopened = sessions.list().into_iter().find(|m| m.id == named.id).unwrap();
    for id in [&named.id, &renamed.id] {
        sessions.delete(id).await.unwrap();
    }
    std::fs::remove_dir_all(&root).unwrap();

    assert!(named.title.starts_with("stub: Write a title for this conversation"), "{:?}", named.title);
    assert_eq!(reopened.title, named.title, "a restart keeps a generated title whole");
    assert_eq!(renamed.title, "Mine", "a rename stops the generated title");
    assert_eq!(kept.title, "hello there", "an agent without fork keeps the first message");
}

#[tokio::test]
async fn a_pull_request_read_by_session_git_is_kept_and_survives_a_restart() {
    let root = workdir("life-pr");
    let dir = root.join("a");
    std::fs::create_dir_all(&dir).unwrap();
    let sessions = open(&root, &[]);
    let id = sessions.create(new(&dir, "hi")).unwrap().id;
    settled(&sessions, &id).await;
    let pr = ely::protocol::Pr { number: 12, state: ely::protocol::PrState::Open, url: "https://github.com/ely/app/pull/12".to_owned() };
    sessions.set_pr(&id, Some(pr.clone())).unwrap();
    let kept = sessions.list().into_iter().find(|m| m.id == id).unwrap().pr;
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, &[]);
    let reopened = sessions.list().into_iter().find(|m| m.id == id).unwrap().pr;
    sessions.set_pr(&id, None).unwrap();
    let cleared = sessions.list().into_iter().find(|m| m.id == id).unwrap().pr;
    let missing = sessions.set_pr("nope", None);
    sessions.delete(&id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    assert_eq!((kept.as_ref(), reopened.as_ref(), cleared), (Some(&pr), Some(&pr), None));
    assert!(matches!(missing, Err(SessionError::NotFound(_))), "{missing:?}");
}

#[tokio::test]
async fn git_writes_wait_for_the_turn_and_a_deleted_session_takes_none() {
    let root = workdir("life-git");
    let dir = root.join("a");
    std::fs::create_dir_all(&dir).unwrap();
    let sessions = open(&root, &["--slow", "30"]);
    let id = sessions.create(new(&dir, "SLOW first")).unwrap().id;
    let running_write = sessions.git_check(&id, true);
    let running_read = sessions.git_check(&id, false);
    sessions.stop(&id).await.unwrap();
    settled(&sessions, &id).await;
    let idle_write = sessions.git_check(&id, true).map(drop);
    sessions.delete(&id).await.unwrap();
    let deleted = sessions.git_check(&id, false);
    std::fs::remove_dir_all(&root).unwrap();

    assert!(matches!(running_write, Err(SessionError::Running(_))), "{running_write:?}");
    assert!(running_read.is_ok() && idle_write.is_ok(), "{running_read:?} {idle_write:?}");
    assert!(matches!(deleted, Err(SessionError::NotFound(_))), "{deleted:?}");
}

#[tokio::test]
async fn t109_plan_mode_falls_back_to_the_worker_mode_and_a_refused_exit_is_plan_ready() {
    let root = workdir("life-plan-fallback");
    let dirs: Vec<_> = ["a", "b", "c", "d", "e", "f"].iter().map(|n| root.join(n)).collect();
    for d in &dirs {
        std::fs::create_dir_all(d).unwrap();
    }
    let sessions = open_as(&root, &["--modes", "default,read-only", "--report-mode"], Some("read-only"));
    let mut ended = Vec::new();
    for (dir, permission, text) in [(&dirs[0], Permission::Plan, "hi"), (&dirs[1], Permission::Auto, "hi"), (&dirs[2], Permission::Plan, "`exit plan`"), (&dirs[3], Permission::Auto, "`exit plan`")] {
        let made = sessions.create(New { permission, ..new(dir, text) }).unwrap();
        let meta = settled(&sessions, &made.id).await;
        let thread = std::fs::read_to_string(sessions.thread_path(&made.id, "main").unwrap()).unwrap();
        ended.push((meta.status, meta.attention, thread));
    }
    let goal = sessions.create(New { permission: Permission::Plan, goal: true, ..new(&dirs[4], "`exit plan`") }).unwrap();
    let goal = settled(&sessions, &goal.id).await;
    let goal_users = std::fs::read_to_string(sessions.thread_path(&goal.id, "main").unwrap()).unwrap().matches("\"type\":\"user\"").count();
    let drift = sessions.create(New { permission: Permission::Plan, ..new(&dirs[5], "hi `leave to default`") }).unwrap();
    settled(&sessions, &drift.id).await;
    sessions.send(&drift.id, "again".into(), Vec::new(), false).unwrap();
    settled(&sessions, &drift.id).await;
    let drifted = std::fs::read_to_string(sessions.thread_path(&drift.id, "main").unwrap()).unwrap();
    for meta in sessions.list() {
        sessions.delete(&meta.id).await.unwrap();
    }
    let mid = open_as(&root.join("mid"), &["--ack", "--delay", "2"], None);
    let switched = mid.create(new(&dirs[0], "`exit plan`")).unwrap();
    let start = Instant::now();
    while !std::fs::read_to_string(mid.thread_path(&switched.id, "main").unwrap()).unwrap().contains("stub: started") {
        assert!(start.elapsed() < Duration::from_secs(30), "the agent never got the prompt");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    mid.set_config(&switched.id, None, None, Some(Permission::Plan)).unwrap();
    let switched = settled(&mid, &switched.id).await;
    mid.delete(&switched.id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    assert_eq!((switched.status, switched.attention), (Status::Waiting, Some(Attention::Input)), "a turn that started outside plan mode is not plan ready");
    assert_eq!((goal.status, goal.attention, goal_users), (Status::Waiting, Some(Attention::Plan), 1), "Goal waits once the plan is ready");
    assert!(drifted.contains("stub: again [mode: read-only]"), "plan mode is set again after the agent left it between turns: {drifted}");
    let [plan, auto, refused, allowed] = ended.try_into().unwrap();
    assert!(plan.2.contains("stub: hi [mode: read-only]"), "plan mode without a plan mode uses the Worker mode: {}", plan.2);
    assert_eq!((plan.0, plan.1), (Status::Waiting, Some(Attention::Plan)));
    assert!(auto.2.contains("stub: hi [mode: default]"), "{}", auto.2);
    assert_eq!((refused.0, refused.1), (Status::Waiting, Some(Attention::Plan)), "a refused exit from plan mode ends Cancelled with the plan ready: {}", refused.2);
    assert!(!refused.2.contains("stub: `exit plan`"), "{}", refused.2);
    assert_eq!((allowed.0, allowed.1), (Status::Waiting, Some(Attention::Done)), "auto approves the switch: {}", allowed.2);
}

/// T109 review: an agent that resets its model whenever its mode option is set still gets a plan turn out, in plan mode with the chosen model, and a later plan turn too, after the agent left plan mode on its own.
#[tokio::test]
async fn a_plan_mode_option_that_resets_the_model_does_not_loop() {
    let root = workdir("life-plan-resets");
    let dir = root.join("p");
    std::fs::create_dir_all(&dir).unwrap();
    let sessions = open_with(&root, &["--config-models", "m1,m2", "--modes", "solo", "--mode-option", "solo", "--mode-resets-model", "--report-mode", "--report-config"], None, &["m2"]);
    let made = sessions.create(New { permission: Permission::Plan, model: Some("m2".to_owned()), ..new(&dir, "hi `leave to build`") }).unwrap();
    let first = settled(&sessions, &made.id).await;
    sessions.send(&made.id, "again".into(), Vec::new(), false).unwrap();
    let second = settled(&sessions, &made.id).await;
    let thread = std::fs::read_to_string(sessions.thread_path(&made.id, "main").unwrap()).unwrap();
    sessions.delete(&made.id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    assert_eq!((first.status, first.attention, second.status, second.attention), (Status::Waiting, Some(Attention::Plan), Status::Waiting, Some(Attention::Plan)), "{thread}");
    assert!(thread.contains("stub: hi `leave to build` [cfg: m2/medium] [mode: plan]") && thread.contains("stub: again [cfg: m2/medium] [mode: plan]"), "{thread}");
}

/// A new agent process that resumes the session leaves the commands and context shown until it reports its own.
#[tokio::test]
async fn a_resumed_session_never_shows_its_commands_gone() {
    let root = workdir("life-keep-push");
    let project = root.join("project");
    let load = root.join("load");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&load).unwrap();
    let sessions = open(&root, &["--rich", "--crash-on", "2", "--load", load.to_str().unwrap()]);
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().commands.is_empty() {
        assert!(start.elapsed() < Duration::from_secs(30), "the first agent's commands never arrived");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.send(&meta.id, "crash".into(), Vec::new(), false).unwrap();
    assert_eq!(settled(&sessions, &meta.id).await.status, Status::Stuck);
    let mut notes = sessions.subscribe();
    sessions.send(&meta.id, "again".into(), Vec::new(), false).unwrap();
    settled(&sessions, &meta.id).await;
    let (mut cleared, mut seen) = (false, 0);
    loop {
        let note = match notes.try_recv() {
            Ok(note) => note,
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(n)) => panic!("lost {n} notes"),
            Err(_) => break,
        };
        if let ely::session::Note::Session { id, meta: Some(m) } = note {
            seen += usize::from(id == meta.id);
            cleared |= id == meta.id && (m.commands.is_empty() || m.context.is_none());
        }
    }
    sessions.delete(&meta.id).await.unwrap();
    idle(&sessions).await;
    std::fs::remove_dir_all(&root).unwrap();
    assert!(!cleared && seen > 1, "{seen} notes");
}

/// T144: an agent that exits between turns is resumed in a new process by the next message, which the old connection would fail with "send failed because receiver is gone".
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_that_exits_between_turns_is_resumed_by_the_next_message() {
    let root = workdir("life-exited");
    let (dir, state) = (root.join("a"), root.join("state"));
    for d in [&dir, &state] {
        std::fs::create_dir_all(d).unwrap();
    }
    let sessions = open(&root, &["--exit-after", "1", "--load", state.to_str().unwrap()]);
    let first = sessions.create(new(&dir, "first")).unwrap();
    let first = settled(&sessions, &first.id).await;
    let start = Instant::now();
    while alive(pid(&first)) {
        assert!(start.elapsed() < Duration::from_secs(30), "the stub never exited");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.send(&first.id, "second".into(), Vec::new(), false).unwrap();
    let second = settled(&sessions, &first.id).await;
    let thread = std::fs::read_to_string(sessions.thread_path(&first.id, "main").unwrap()).unwrap();
    sessions.delete(&first.id).await.unwrap();
    idle(&sessions).await;
    std::fs::remove_dir_all(&root).unwrap();

    assert_eq!(first.status, Status::Waiting);
    assert_eq!(second.status, Status::Waiting, "{thread}");
    assert!(!thread.contains("receiver is gone"), "{thread}");
    assert!(thread.contains("(earlier:"), "a new agent process resumed the session: {thread}");
}

/// T144: a Worker agent that exits between consults is resumed in a new process by the next consult.
#[tokio::test(flavor = "multi_thread")]
async fn a_worker_agent_that_exits_between_consults_is_resumed_by_the_next_one() {
    let root = workdir("life-worker-exited");
    let (work, state) = (root.join("w"), root.join("state"));
    for d in [&work, &state] {
        std::fs::create_dir_all(d).unwrap();
    }
    let mut settings = Settings::default();
    for (id, args) in [("main", vec!["--delay", "60"]), ("helper", vec!["--exit-after", "1", "--load", state.to_str().unwrap()])] {
        let command = std::iter::once(STUB).chain(args).map(str::to_owned).collect();
        let decl = Decl { id: id.to_owned(), name: id.to_owned(), detect: STUB.to_owned(), command, main: Params::default(), worker: Params::default() };
        settings.add_custom(decl.clone()).unwrap();
        settings.set_checks(&decl, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        settings.set_agent(id, true, &[Found { id: id.to_owned(), path: STUB.into(), version: Ok("stub".to_owned()) }]).unwrap();
    }
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    let swarm = Swarm { workflow: "wf".into(), workers: vec![Role { name: "helper".into(), agent: "helper".into(), model: None, level: None }], prompt: "P\n".into() };
    let id = sessions.create(New { agent: "main".to_owned(), swarm: Some(swarm), ..new(&work, "go") }).unwrap().id;
    let (t1, t2) = ("abcdefabcdefabcdefabcdefabcdef01", "abcdefabcdefabcdefabcdefabcdef02");
    sessions.ask(None, &work, "helper", t1, "first".into()).unwrap();
    let first = sessions.wait(t1, Duration::from_secs(30)).await;
    let acp = sessions.list().into_iter().find(|m| m.id == id).unwrap().workers[0].acp.clone().expect("Worker ACP session");
    let worker = acp.split('-').nth(1).and_then(|p| p.parse::<u32>().ok()).expect("stub pid");
    let start = Instant::now();
    while alive(worker) {
        assert!(start.elapsed() < Duration::from_secs(30), "the Worker stub never exited");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.ask(None, &work, "helper", t2, "second".into()).unwrap();
    let second = sessions.wait(t2, Duration::from_secs(30)).await;
    sessions.stop(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    std::fs::remove_dir_all(&root).unwrap();

    let reply = |r: Result<Asked, ely::session::AskError>| match r {
        Ok(Asked::Reply(text)) => Ok(text),
        Ok(Asked::Pending(t)) => Err(format!("pending {t}")),
        Err(e) => Err(format!("{e:?}")),
    };
    assert!(reply(first).is_ok());
    let second = reply(second);
    assert!(second.as_ref().is_ok_and(|t| t.contains("(earlier:")), "the consult after the Worker exited is answered by a resumed agent: {second:?}");
}

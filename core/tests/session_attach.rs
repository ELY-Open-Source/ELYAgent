mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::files::FilesError;
use ely::protocol::{Attach, QueueAction};
use ely::session::{Meta, New, Permission, SessionError, Sessions};
use ely::store::{self, Attached, AttachedKind, Kind, Status};
use common::{STUB, workdir};

const PNG: &str = "iVBORw0KGgo=";

fn open(root: &Path, args: &[&str]) -> Arc<Sessions> {
    open_models(root, args, &[])
}

fn open_models(root: &Path, args: &[&str], models: &[&str]) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".to_owned(),
        name: "stub".to_owned(),
        detect: STUB.to_owned(),
        command: std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect(),
        main: Params::default(),
        worker: Params::default(),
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

fn new(dir: &Path, text: &str, attach: Vec<Attach>) -> New {
    New { attach, dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

fn image() -> Attach {
    Attach::Image { mime: "image/png".into(), data: PNG.into(), name: Some("shot.png".into()) }
}

fn kinds(sessions: &Sessions, id: &str) -> Vec<Kind> {
    store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap().into_iter().map(|e| e.kind).collect()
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
async fn images_and_files_reach_the_agent_and_the_thread() {
    let root = workdir("attach-ok");
    let project = root.join("project");
    fs::create_dir_all(project.join("src")).unwrap();
    fs::write(project.join("src").join("a b.rs"), "fn main() {}").unwrap();
    let sessions = open(&root, &["--rich"]);
    let file = Attach::File { path: "src/a b.rs".into() };
    let meta = sessions.create(new(&project, "look", vec![image(), file])).unwrap();
    settled(&sessions, &meta.id).await;
    sessions.send(&meta.id, "again".into(), vec![Attach::File { path: "src/a b.rs".into() }], false).unwrap();
    settled(&sessions, &meta.id).await;
    let events = kinds(&sessions, &meta.id);
    let home = root.join("sessions").join(&meta.id);
    let users: Vec<&Vec<Attached>> = events.iter().filter_map(|k| if let Kind::User { files, .. } = k { Some(files) } else { None }).collect();
    let texts: Vec<&String> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text) } else { None }).collect();
    let stored = fs::read(home.join(&users[0][0].path)).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(users.len(), 2);
    let img = &users[0][0];
    assert!(img.kind == AttachedKind::Image && img.name == "shot.png" && img.mime.as_deref() == Some("image/png") && img.path.starts_with("attachments/") && img.size == 8, "{img:?}");
    assert_eq!(stored.len(), 8);
    assert_eq!(users[0][1], Attached { kind: AttachedKind::File, name: "a b.rs".into(), mime: None, path: "src/a b.rs".into(), size: 12 });
    assert!(texts[0].contains(&format!("[image image/png {}]", PNG.len())) && texts[0].contains("[link a b.rs file:///"), "{}", texts[0]);
    assert!(texts[0].contains("/src/a%20b.rs]") && texts[1].contains("[link a b.rs ") && !texts[1].contains("[image"), "{texts:?}");
}

#[tokio::test]
async fn bad_attachments_are_refused_before_a_session_starts() {
    let root = workdir("attach-bad");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    fs::write(root.join("outside.txt"), "x").unwrap();
    let sessions = open(&root, &[]);
    let gif = Attach::Image { mime: "image/svg+xml".into(), data: PNG.into(), name: None };
    let big = Attach::Image { mime: "image/png".into(), data: "A".repeat(7 * 1024 * 1024), name: None };
    let junk = Attach::Image { mime: "image/png".into(), data: "!!!".into(), name: None };
    let text = Attach::Image { mime: "image/png".into(), data: "aGVsbG8=".into(), name: None };
    let results = [
        sessions.create(new(&project, "x", vec![gif])),
        sessions.create(new(&project, "x", vec![big])),
        sessions.create(new(&project, "x", vec![junk])),
        sessions.create(new(&project, "x", vec![text])),
        sessions.create(new(&project, "x", vec![Attach::File { path: "../outside.txt".into() }])),
        sessions.create(new(&project, "x", vec![Attach::File { path: "missing.txt".into() }])),
    ];
    let left = sessions.list().len();
    let homes = fs::read_dir(root.join("sessions")).unwrap().filter(|e| e.as_ref().unwrap().path().is_dir()).count();
    fs::remove_dir_all(&root).unwrap();
    for r in &results[..4] {
        assert!(matches!(r, Err(SessionError::Invalid(_))), "{r:?}");
    }
    assert!(matches!(results[4], Err(SessionError::Files(FilesError::Outside(_)))), "{:?}", results[4]);
    assert!(matches!(results[5], Err(SessionError::Files(FilesError::NotFound(_)))), "{:?}", results[5]);
    assert_eq!((left, homes), (0, 0));
}

#[tokio::test]
async fn an_agent_without_image_support_fails_the_turn_and_keeps_the_session() {
    let root = workdir("attach-noimage");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open(&root, &[]);
    let meta = sessions.create(new(&project, "see", vec![image()])).unwrap();
    let done = settled(&sessions, &meta.id).await;
    let refused = kinds(&sessions, &meta.id);
    sessions.send(&meta.id, "plain".into(), Vec::new(), false).unwrap();
    let after = settled(&sessions, &meta.id).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(done.status, Status::Stuck);
    assert!(refused.iter().any(|k| matches!(k, Kind::Error { message, .. } if message.contains("does not accept images"))), "{refused:?}");
    assert!(!refused.iter().any(|k| matches!(k, Kind::Text { .. })), "{refused:?}");
    assert_eq!(after.status, Status::Waiting);
    assert!(events.iter().any(|k| matches!(k, Kind::Text { text } if text == "stub: plain")), "{events:?}");
}

#[tokio::test]
async fn images_that_will_never_be_sent_are_removed() {
    let root = workdir("attach-unsent");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open(&root, &["--rich", "--slow", "30"]);
    let idle = sessions.create(new(&project, "first", Vec::new())).unwrap();
    settled(&sessions, &idle.id).await;
    let busy = sessions.create(new(&project, "SLOW", Vec::new()));
    let other = root.join("other");
    fs::create_dir(&other).unwrap();
    let held = sessions.create(new(&other, "SLOW", Vec::new())).unwrap();
    let refused = sessions.send(&idle.id, "x".into(), vec![image()], false);
    sessions.send(&held.id, "queued".into(), vec![image()], false).unwrap();
    let queued = fs::read_dir(root.join("sessions").join(&held.id).join("attachments")).unwrap().count();
    sessions.stop(&held.id).await.unwrap();
    let count = |id: &str| fs::read_dir(root.join("sessions").join(id).join("attachments")).map(|d| d.count()).unwrap_or(0);
    let kept = count(&held.id);
    let item = sessions.list().into_iter().find(|m| m.id == held.id).unwrap().queue[0].id.clone();
    sessions.queue(&held.id, &item, QueueAction::Cancel, false).await.unwrap();
    let (left_idle, left_held) = (count(&idle.id), count(&held.id));
    let busy = busy.unwrap();
    sessions.stop(&busy.id).await.unwrap();
    for id in [&idle.id, &busy.id, &held.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(refused, Err(SessionError::DirBusy { .. })), "{refused:?}");
    assert_eq!((queued, kept, left_idle, left_held), (1, 1, 0, 0), "stop keeps a queued image, cancel deletes it");
}

#[tokio::test]
async fn t110_a_skill_reaches_the_agent_as_one_text_block_and_the_thread_keeps_its_name() {
    let root = workdir("attach-skill");
    let (project, home) = (root.join("project"), root.join("home"));
    let skill = |base: &Path, name: &str, body: &str| {
        let d = base.join(".agents").join("skills").join(name);
        fs::create_dir_all(&d).unwrap();
        let text = format!("---\nname: {name}\ndescription: d\n---\n{body}");
        fs::write(d.join("SKILL.md"), &text).unwrap();
        (d, text.len() as u64)
    };
    let (mine, size) = skill(&project, "demo", "FOLDER-BODY");
    skill(&home, "demo", "USER-BODY");
    skill(&home, "only", "ONLY-USER-BODY");
    skill(&home, "off", "OFF-BODY");
    let sessions = open(&root, &[]);
    sessions.set_home(&home);
    ely::skills::set(&root, ely::skills::Dir::Agents, "off", false).unwrap();
    let meta = sessions.create(new(&project, "use it", vec![Attach::Skill { name: "demo".into() }])).unwrap();
    settled(&sessions, &meta.id).await;
    sessions.send(&meta.id, "again".into(), vec![Attach::Skill { name: "only".into() }], false).unwrap();
    settled(&sessions, &meta.id).await;
    let off = sessions.send(&meta.id, "x".into(), vec![Attach::Skill { name: "off".into() }], false).map_err(|e| e.to_string());
    let missing = sessions.send(&meta.id, "x".into(), vec![Attach::Skill { name: "nope".into() }], false);
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    let users: Vec<String> = events.iter().filter(|k| matches!(k, Kind::User { .. })).map(|k| serde_json::to_string(k).unwrap()).collect();
    let files: Vec<&Vec<Attached>> = events.iter().filter_map(|k| if let Kind::User { files, .. } = k { Some(files) } else { None }).collect();
    let texts: Vec<&String> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text) } else { None }).collect();
    assert_eq!(files.len(), 2, "refused attachments start no turn");
    assert_eq!(files[0], &vec![Attached { kind: AttachedKind::Skill, name: "demo".into(), mime: None, path: String::new(), size }]);
    assert!(users.iter().all(|u| !u.contains("BODY")), "the thread keeps the name only: {users:?}");
    assert!(texts[0].contains("FOLDER-BODY") && texts[0].contains(mine.display().to_string().trim_start_matches(r"\\?\")) && !texts[0].contains("USER-BODY"), "the folder's skill wins: {}", texts[0]);
    assert!(texts[0].contains("The user attached the skill `demo` to this message."), "{}", texts[0]);
    assert!(texts[1].contains("ONLY-USER-BODY"), "{}", texts[1]);
    assert!(off.unwrap_err().contains("turned off"));
    assert!(matches!(missing, Err(SessionError::Skill(ely::skills::SkillError::NotFound(_)))), "{missing:?}");
}

#[tokio::test]
async fn t110_a_skill_turned_off_while_the_turn_waits_for_its_config_is_not_sent() {
    let root = workdir("attach-skill-gate");
    let (project, gate) = (root.join("project"), root.join("gate"));
    let d = project.join(".agents").join("skills").join("demo");
    fs::create_dir_all(&d).unwrap();
    fs::create_dir_all(&gate).unwrap();
    fs::write(d.join("SKILL.md"), "---\nname: demo\ndescription: d\n---\nGATE-BODY").unwrap();
    let sessions = open_models(&root, &["--config-models", "m1,m2", "--config-gate", gate.to_str().unwrap()], &["m1", "m2"]);
    let meta = sessions.create(New { model: Some("m1".into()), ..new(&project, "first", Vec::new()) }).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(gate.join("hold-m2"), b"1").unwrap();
    sessions.set_config(&meta.id, Some("m2".into()), None, None).unwrap();
    sessions.send(&meta.id, "use it".into(), vec![Attach::Skill { name: "demo".into() }], false).unwrap();
    let start = Instant::now();
    while !gate.join("entered-m2").exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "the model switch never reached the gate");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    ely::skills::set(&root, ely::skills::Dir::Agents, "demo", false).unwrap();
    fs::write(gate.join("release-m2"), b"1").unwrap();
    let ended = settled(&sessions, &meta.id).await;
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    let texts: Vec<&String> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text) } else { None }).collect();
    assert!(texts.iter().all(|t| !t.contains("GATE-BODY")), "the skill is read again when the prompt goes out: {texts:?}");
    assert!(events.iter().any(|k| matches!(k, Kind::Error { message, .. } if message.contains("turned off"))), "{events:?}");
    assert_ne!(ended.status, Status::Running);
}

#[tokio::test]
async fn t114_a_local_refusal_naming_a_rate_limit_is_no_usage_limit() {
    let root = workdir("attach-skill-limit");
    let (project, gate) = (root.join("project"), root.join("gate"));
    let d = project.join(".agents").join("skills").join("rate limit");
    fs::create_dir_all(&d).unwrap();
    fs::create_dir_all(&gate).unwrap();
    fs::write(d.join("SKILL.md"), "---\nname: rate limit\ndescription: d\n---\nBODY").unwrap();
    let sessions = open_models(&root, &["--config-models", "m1,m2", "--config-gate", gate.to_str().unwrap()], &["m1", "m2"]);
    let meta = sessions.create(New { model: Some("m1".into()), ..new(&project, "first", Vec::new()) }).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(gate.join("hold-m2"), b"1").unwrap();
    sessions.set_config(&meta.id, Some("m2".into()), None, None).unwrap();
    sessions.send(&meta.id, "use it".into(), vec![Attach::Skill { name: "rate limit".into() }], false).unwrap();
    let start = Instant::now();
    while !gate.join("entered-m2").exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "the model switch never reached the gate");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    sessions.set_goal(&meta.id, true, false, None).unwrap();
    ely::skills::set(&root, ely::skills::Dir::Agents, "rate limit", false).unwrap();
    fs::write(gate.join("release-m2"), b"1").unwrap();
    let start = Instant::now();
    let refused = loop {
        let meta = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
        if meta.retry_at.is_some() || meta.status == Status::Stuck {
            break meta;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "the refused Goal turn never settled: {meta:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let disk = fs::read_to_string(root.join("sessions").join(&meta.id).join("session.json")).unwrap();
    let events = kinds(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(events.iter().any(|k| matches!(k, Kind::Error { message, .. } if message.contains("skill rate limit is turned off"))), "{events:?}");
    assert!(refused.retry_at.is_some_and(|at| at <= now + 61_000), "the refusal takes the 1-minute failure retry, not a limit wait: {refused:?}");
    assert!(!disk.contains("\"limited\""), "{disk}");
}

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
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn new(dir: &Path, text: &str, attach: Vec<Attach>) -> New {
    New { attach, dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto }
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
    sessions.send(&meta.id, "again".into(), vec![Attach::File { path: "src/a b.rs".into() }]).unwrap();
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
    sessions.send(&meta.id, "plain".into(), Vec::new()).unwrap();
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
    let refused = sessions.send(&idle.id, "x".into(), vec![image()]);
    sessions.send(&held.id, "queued".into(), vec![image()]).unwrap();
    let queued = fs::read_dir(root.join("sessions").join(&held.id).join("attachments")).unwrap().count();
    sessions.stop(&held.id).await.unwrap();
    let count = |id: &str| fs::read_dir(root.join("sessions").join(id).join("attachments")).map(|d| d.count()).unwrap_or(0);
    let kept = count(&held.id);
    let item = sessions.list().into_iter().find(|m| m.id == held.id).unwrap().queue[0].id.clone();
    sessions.queue(&held.id, &item, QueueAction::Cancel).await.unwrap();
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

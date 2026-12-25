mod common;

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::protocol::QueueAction;
use ely::session::{Meta, New, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Status};
use common::{STUB, idle, workdir};

fn open(root: &Path) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".to_owned(),
        name: "stub".to_owned(),
        detect: STUB.to_owned(),
        command: [STUB, "--slow", "30"].map(str::to_owned).to_vec(),
        main: Params::default(),
        worker: Params::default(),
    };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).expect("session listed")
}

fn texts(meta: &Meta) -> Vec<&str> {
    meta.queue.iter().map(|q| q.text.as_str()).collect()
}

fn users(sessions: &Sessions, id: &str) -> Vec<String> {
    let events = store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap();
    events.into_iter().filter_map(|e| if let Kind::User { text, .. } = e.kind { Some(text) } else { None }).collect()
}

async fn until(sessions: &Sessions, id: &str, done: impl Fn(&Meta) -> bool) -> Meta {
    let start = Instant::now();
    loop {
        let m = meta(sessions, id);
        if done(&m) {
            return m;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never reached the state: {m:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn queued_messages_can_be_edited_moved_cancelled_sent_now_and_outlive_stop_and_restart() {
    let root = workdir("queue");
    let sessions = open(&root);
    let s = sessions.create(new(&root, "SLOW first")).unwrap();
    for text in ["a", "b", "c", "d"] {
        sessions.send(&s.id, text.into(), Vec::new(), false).unwrap();
    }
    let queued = meta(&sessions, &s.id);
    let id = |m: &Meta, text: &str| m.queue.iter().find(|q| q.text == text).unwrap().id.clone();
    sessions.queue(&s.id, &id(&queued, "b"), QueueAction::Edit { text: "b2".into() }, false).await.unwrap();
    sessions.queue(&s.id, &id(&queued, "c"), QueueAction::Move { to: 0 }, false).await.unwrap();
    let cancelled = sessions.queue(&s.id, &id(&queued, "d"), QueueAction::Cancel, false).await.unwrap();
    let far = sessions.queue(&s.id, &id(&queued, "a"), QueueAction::Move { to: 3 }, false).await;
    let unknown = sessions.queue(&s.id, "nope", QueueAction::Cancel, false).await;
    sessions.stop(&s.id).await.unwrap();
    let stopped = meta(&sessions, &s.id);
    idle(&sessions).await;
    drop(sessions);

    let sessions = open(&root);
    let reopened = meta(&sessions, &s.id);
    let sent = sessions.queue(&s.id, &id(&reopened, "a"), QueueAction::Send, false).await.unwrap();
    let alone = until(&sessions, &s.id, |m| m.status != Status::Running).await;
    sessions.send(&s.id, "SLOW second".into(), Vec::new(), false).unwrap();
    until(&sessions, &s.id, |m| m.status == Status::Running).await;
    sessions.send(&s.id, "e".into(), Vec::new(), false).unwrap();
    sessions.send(&s.id, "f".into(), Vec::new(), false).unwrap();
    let running = meta(&sessions, &s.id);
    let kept = sessions.queue(&s.id, &id(&running, "e"), QueueAction::Send, false).await.unwrap();
    let after = until(&sessions, &s.id, |m| m.status != Status::Running).await;
    let thread = users(&sessions, &s.id);
    sessions.delete(&s.id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    assert_eq!(texts(&queued), ["a", "b", "c", "d"]);
    assert_eq!(texts(&cancelled), ["c", "a", "b2"], "edit, move and cancel apply in place");
    assert!(matches!(far, Err(SessionError::Invalid(_))), "{far:?}");
    assert!(matches!(unknown, Err(SessionError::Invalid(_))), "{unknown:?}");
    assert_eq!((stopped.status, texts(&stopped)), (Status::Waiting, vec!["c", "a", "b2"]), "stop keeps the queue");
    assert_eq!(texts(&reopened), ["c", "a", "b2"], "the queue survives a restart");
    assert_eq!((sent.status, texts(&sent)), (Status::Running, vec!["c", "b2"]), "send now starts one message at once when idle");
    assert!(alone.queue.is_empty(), "the rest of the queue follows the turn it waited behind: {alone:?}");
    assert_eq!(texts(&kept), ["f"], "send now starts only that message after the stop; the others wait for it");
    assert!(after.queue.is_empty(), "{after:?}");
    assert_eq!(thread, ["SLOW first", "a", "c", "b2", "SLOW second", "e", "f"], "send now stops the running turn and starts that message");
}

#[tokio::test]
async fn the_queue_is_capped_so_session_lists_fit_one_reply() {
    let root = workdir("queue-cap");
    let sessions = open(&root);
    let s = sessions.create(new(&root, "SLOW first")).unwrap();
    let big = "x".repeat(40 << 10);
    sessions.send(&s.id, big.clone(), Vec::new(), false).unwrap();
    let over = sessions.send(&s.id, big.clone(), Vec::new(), false);
    sessions.send(&s.id, "small".into(), Vec::new(), false).unwrap();
    let small = meta(&sessions, &s.id).queue[1].id.clone();
    let edit = sessions.queue(&s.id, &small, QueueAction::Edit { text: big }, false).await;
    let kept = meta(&sessions, &s.id);
    sessions.stop(&s.id).await.unwrap();
    sessions.delete(&s.id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    assert!(matches!(over, Err(SessionError::Files(ely::files::FilesError::TooLarge { .. }))), "{over:?}");
    assert!(matches!(edit, Err(SessionError::Files(ely::files::FilesError::TooLarge { .. }))), "{edit:?}");
    assert_eq!(kept.queue.len(), 2);
    assert_eq!(kept.queue[1].text, "small", "a refused edit leaves the message as it was");
}

#[tokio::test]
async fn a_message_being_sent_now_cannot_be_changed_and_its_sender_hears_it_went_out() {
    let root = workdir("queue-send");
    let sessions = open(&root);
    let s = sessions.create(new(&root, "SLOW first")).unwrap();
    sessions.send(&s.id, "e".into(), Vec::new(), false).unwrap();
    let item = meta(&sessions, &s.id).queue[0].id.clone();
    let sending = tokio::spawn({
        let (sessions, id, item) = (sessions.clone(), s.id.clone(), item.clone());
        async move { sessions.queue(&id, &item, QueueAction::Send, false).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let cancel = sessions.queue(&s.id, &item, QueueAction::Cancel, false).await;
    let again = sessions.queue(&s.id, &item, QueueAction::Send, false).await;
    let sent = sending.await.unwrap();
    until(&sessions, &s.id, |m| m.status != Status::Running).await;
    let thread = users(&sessions, &s.id);
    sessions.delete(&s.id).await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    assert!(matches!(cancel, Err(SessionError::Invalid(_))), "{cancel:?}");
    assert!(matches!(again, Err(SessionError::Invalid(_))), "{again:?}");
    assert!(sent.is_ok(), "{sent:?}");
    assert_eq!(thread, ["SLOW first", "e"]);
}

#[tokio::test]
async fn full_queues_in_many_sessions_are_all_kept_and_listed_page_by_page() {
    let root = workdir("queue-all");
    let sessions = open(&root);
    let text = "x".repeat(60 << 10);
    let mut ids = Vec::new();
    let mut sent = Vec::new();
    for n in 0..24 {
        let dir = root.join(format!("p{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        let s = sessions.create(new(&dir, "SLOW first")).unwrap();
        ids.push(s.id.clone());
        sent.push(sessions.send(&s.id, text.clone(), Vec::new(), false).map_err(|e| e.to_string()));
    }
    let (mut pages, mut after, mut listed) = (Vec::new(), None::<String>, Vec::new());
    loop {
        let (page, more) = sessions.page(after.as_deref(), false).unwrap();
        pages.push(serde_json::to_vec(&page).unwrap().len());
        after = page.last().map(|m| m.id.clone());
        listed.extend(page.into_iter().filter(|m| m.queue.len() == 1).map(|m| m.id));
        if !more {
            break;
        }
    }
    for id in &ids {
        sessions.stop(id).await.unwrap();
        sessions.delete(id).await.unwrap();
    }
    std::fs::remove_dir_all(&root).unwrap();

    assert!(sent.iter().all(Result::is_ok), "{sent:?}");
    ids.sort();
    assert_eq!(listed, ids);
    assert!(pages.len() >= 2 && pages.iter().all(|&b| b <= ely::session::LIST_PAGE_BYTES), "{pages:?}");
}

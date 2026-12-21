mod common;

use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::files::FilesError;
use ely::session::{New, Permission, SessionError, Sessions};
use ely::store::Status;
use common::{STUB, workdir};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

fn open(data: &Path) -> std::sync::Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl { id: "stub".to_owned(), name: "stub".to_owned(), detect: STUB.to_owned(), command: vec![STUB.to_owned()], main: Params::default(), worker: Params::default() };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    Sessions::open(data, settings).unwrap()
}

/// A repository with `a.txt` and an ignore rule for `deps/`, holding the session data, with one finished turn of a session in it.
async fn repo(root: &Path) -> (std::sync::Arc<Sessions>, String) {
    git(root, &["init", "-q"]);
    fs::write(root.join("a.txt"), "v1\n").unwrap();
    fs::write(root.join(".gitignore"), "deps/\ndata/\n").unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let id = sessions.create(new(root, "hi")).unwrap().id;
    settled(&sessions, &id).await;
    (sessions, id)
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

async fn settled(sessions: &Sessions, id: &str) {
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == id).expect("session listed").status == Status::Running {
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never settled");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// T149: while a session rewinds, a session in a folder inside its folder starts no turn; the global smudge filter `lag` of `slow.gitconfig` holds the rewind open.
#[tokio::test]
async fn a_rewind_holds_off_turns_in_a_folder_inside_it() {
    let root = workdir("rewind-busy");
    let project = root.join("project");
    fs::create_dir_all(project.join("sub")).unwrap();
    unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/slow.gitconfig")) };
    git(&project, &["init", "-q"]);
    fs::write(project.join(".gitattributes"), "a.txt filter=lag\n").unwrap();
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join("sub").join("keep.txt"), "k\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let data = root.join("data").join("sessions");
    let sessions = open(&data);
    let outer = sessions.create(new(&project, "outer")).unwrap();
    settled(&sessions, &outer.id).await;
    let inner = sessions.create(new(&project.join("sub"), "inner")).unwrap();
    settled(&sessions, &inner.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    let rewinding = {
        let sessions = sessions.clone();
        let id = outer.id.clone();
        tokio::spawn(async move { sessions.rewind(&id, Some(1)).await })
    };
    let meta = data.join(&outer.id).join("session.json");
    let start = Instant::now();
    while !fs::read_to_string(&meta).unwrap().contains("\"restoring\"") {
        assert!(start.elapsed() < Duration::from_secs(10), "the rewind never started");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let during = sessions.send(&inner.id, "during".into(), Vec::new(), false);
    let rewound = rewinding.await.unwrap();
    let after = sessions.send(&inner.id, "after".into(), Vec::new(), false);
    settled(&sessions, &inner.id).await;
    let a = fs::read_to_string(project.join("a.txt")).unwrap();
    for id in [&outer.id, &inner.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(during, Err(SessionError::DirBusy { .. })), "{during:?}");
    assert!(rewound.is_ok(), "{rewound:?}");
    assert!(after.is_ok(), "{after:?}");
    assert_eq!(a, "v1\n");
}

/// T149 review: a file the rewind kept as ignored (its turn deleted `.gitignore`) and then edited is one the undo would overwrite, so the undo is refused and names it.
#[tokio::test]
async fn an_undo_over_an_edited_file_the_rewind_kept_as_ignored_is_refused() {
    let root = workdir("rewind-kept-edit");
    let (sessions, id) = repo(&root).await;
    fs::remove_file(root.join(".gitignore")).unwrap();
    fs::create_dir_all(root.join("deps")).unwrap();
    fs::write(root.join("deps").join("x"), "dep\n").unwrap();
    sessions.rewind(&id, Some(1)).await.unwrap();
    let kept = fs::read_to_string(root.join("deps").join("x")).unwrap();
    fs::write(root.join("deps").join("x"), "edited\n").unwrap();
    let refused = sessions.rewind(&id, None).await;
    let x = fs::read_to_string(root.join("deps").join("x")).unwrap();
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(kept, "dep\n", "the rewind kept the file");
    assert!(matches!(&refused, Err(SessionError::Files(FilesError::Changed(p))) if *p == ["deps/x"]), "{refused:?}");
    assert_eq!(x, "edited\n");
}

/// T149 review: Core stopping after an undo is saved and before its undo point is removed removes that point on the next start, so the session and the refs agree.
#[tokio::test]
async fn an_undo_point_left_by_a_crash_after_the_save_is_removed_on_the_next_start() {
    let root = workdir("rewind-unmark-crash");
    let (sessions, id) = repo(&root).await;
    fs::write(root.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&id, Some(1)).await.unwrap();
    let undo = format!("refs/ely/{id}/undo");
    let point = git(&root, &["rev-parse", &undo]);
    sessions.rewind(&id, None).await.unwrap();
    drop(sessions);
    let file = root.join("data").join("sessions").join(&id).join("session.json");
    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    saved["restoring"] = serde_json::json!({ "turn": null, "undo": point.trim() });
    fs::write(&file, serde_json::to_vec(&saved).unwrap()).unwrap();
    git(&root, &["update-ref", &undo, point.trim()]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.list().into_iter().find(|m| m.id == id).unwrap();
    let left = git(&root, &["for-each-ref", &undo]);
    let stored: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((meta.undoable, meta.partly), (None, false));
    assert_eq!(left.trim(), "", "the undo point is gone");
    assert!(stored.get("restoring").is_none(), "{stored}");
}

/// T149 review: the undo check reads a symbolic link as its target text, as git stores it, so an untouched link does not refuse the undo and a retargeted one does.
#[cfg(unix)]
#[tokio::test]
async fn an_undo_reads_links_as_git_stores_them() {
    let root = workdir("rewind-link");
    let (sessions, id) = repo(&root).await;
    std::os::unix::fs::symlink("a.txt", root.join("ln")).unwrap();
    git(&root, &["add", "ln"]);
    git(&root, &["commit", "-q", "-m", "link"]);
    let next = sessions.send(&id, "two".into(), Vec::new(), false);
    settled(&sessions, &id).await;
    fs::write(root.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&id, Some(2)).await.unwrap();
    let untouched = sessions.rewind(&id, None).await;
    sessions.rewind(&id, Some(2)).await.unwrap();
    fs::remove_file(root.join("ln")).unwrap();
    std::os::unix::fs::symlink(".gitignore", root.join("ln")).unwrap();
    let retargeted = sessions.rewind(&id, None).await;
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(next.is_ok(), "{next:?}");
    assert!(untouched.is_ok(), "{untouched:?}");
    assert!(matches!(&retargeted, Err(SessionError::Files(FilesError::Changed(p))) if *p == ["ln"]), "{retargeted:?}");
}

/// T149 review: the undo check sees a file whose executable bit changed after the rewind.
#[cfg(unix)]
#[tokio::test]
async fn an_undo_sees_an_executable_bit_changed_after_the_rewind() {
    use std::os::unix::fs::PermissionsExt;
    let root = workdir("rewind-exec");
    let (sessions, id) = repo(&root).await;
    fs::write(root.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&id, Some(1)).await.unwrap();
    fs::set_permissions(root.join("a.txt"), fs::Permissions::from_mode(0o755)).unwrap();
    let refused = sessions.rewind(&id, None).await;
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(&refused, Err(SessionError::Files(FilesError::Changed(p))) if *p == ["a.txt"]), "{refused:?}");
}

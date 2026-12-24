//! I21: what tells one undo point from another; this binary has a single test, since it stops git's clock by environment variables.

mod common;

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::Status;
use serde_json::{Value, json};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn open(root: &Path) -> Arc<Sessions> {
    let mut settings = Settings::default();
    settings.add_custom(Decl { id: "stub".into(), name: "stub".into(), detect: STUB.into(), command: vec![STUB.into()], main: Params::default(), worker: Params::default() }).unwrap();
    settings.set_agent("stub", true, &[Found { id: "stub".into(), path: STUB.into(), version: Ok("stub".into()) }]).unwrap();
    Sessions::open(&root.join("data/sessions"), settings).unwrap()
}

fn meta(sessions: &Sessions, id: &str) -> Meta {
    sessions.list().into_iter().find(|m| m.id == id).unwrap()
}

/// I21 (V134): two rewinds to one turn from the same files within one second leave different undo points, although the first one's could not be removed after its undo; so when Core dies during the second, the next start sees that files may have changed and offers the undo, which brings them back.
#[tokio::test(flavor = "multi_thread")]
async fn i21_a_rewind_in_the_same_second_leaves_an_undo_point_of_its_own() {
    // SAFETY: set before any other thread of this single test reads the environment.
    unsafe {
        std::env::set_var("GIT_AUTHOR_DATE", "2026-12-24T00:00:00Z");
        std::env::set_var("GIT_COMMITTER_DATE", "2026-12-24T00:00:00Z");
    }
    let root = workdir("undo-point");
    let (project, file) = (root.join("repo"), root.join("repo/a.txt"));
    fs::create_dir(&project).unwrap();
    fs::write(&file, "before\n").unwrap();
    git(&project, &["init", "-q"]);
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root);
    let id = sessions.create(New { attach: Vec::new(), dir: project.clone(), agent: "stub".into(), model: None, level: None, text: "hi".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    let start = Instant::now();
    while meta(&sessions, &id).status == Status::Running {
        assert!(start.elapsed() < Duration::from_secs(30), "the first turn never ended");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    fs::write(&file, "edited\n").unwrap();
    let undo = format!("refs/ely/{id}/undo");
    let point = || git(&project, &["rev-parse", &undo]);

    sessions.rewind(&id, Some(1)).await.unwrap();
    let first = point();
    let lock = project.join(".git").join(format!("{undo}.lock"));
    fs::write(&lock, "").unwrap();
    let unremoved = sessions.rewind(&id, None).await;
    fs::remove_file(&lock).unwrap();
    assert!(unremoved.is_err() && point() == first && fs::read_to_string(&file).unwrap() == "edited\n", "the undo brought the files back but kept its point: {unremoved:?}");
    sessions.rewind(&id, Some(1)).await.unwrap();
    let second = point();
    idle(&sessions).await;
    drop(sessions);

    // What a Core that died during the second rewind leaves: session.json as saved before it touched files.
    let path = root.join("data/sessions").join(&id).join("session.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    saved["restoring"] = json!({"turn": 1, "undo": first});
    for key in ["undoable", "partly", "rewound"] {
        saved.as_object_mut().unwrap().remove(key);
    }
    fs::write(&path, saved.to_string()).unwrap();
    let sessions = open(&root);
    let settled = meta(&sessions, &id);
    let undone = sessions.rewind(&id, None).await;
    let back = fs::read_to_string(&file).unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((settled.undoable, settled.partly), (Some(1), true), "the next start takes the rewind for one that changed nothing; undo points {first} and {second}");
    assert!(undone.is_ok() && back == "edited\n", "{undone:?}: {back:?}");
    assert_ne!(first, second);
}

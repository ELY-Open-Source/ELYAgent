mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::files::FilesError;
use ely::session::{Meta, New, Permission, Rewound, Run, SessionError, Sessions};
use ely::store::{self, Kind, Status};
use common::{STUB, workdir};

fn open(sessions: &Path) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".to_owned(),
        name: "stub".to_owned(),
        detect: STUB.to_owned(),
        command: [STUB, "--touch", "--slow", "3"].map(str::to_owned).to_vec(),
        main: Params::default(),
        worker: Params::default(),
    };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    Sessions::open(sessions, settings).unwrap()
}

fn new(dir: &Path, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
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

/// Every file under `dir` outside `.git` and Core's `data`, with its bytes.
fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        for entry in fs::read_dir(&d).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap();
            if name == ".git" || name == "data" {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else {
                out.insert(path.strip_prefix(dir).unwrap().to_owned(), fs::read(&path).unwrap());
            }
        }
    }
    out
}

#[tokio::test]
async fn turns_have_checkpoints_their_own_diff_and_a_rewind_that_can_be_undone() {
    let _ = tracing_subscriber::fmt().with_test_writer().try_init();
    let root = workdir("rewind");
    let project = root.clone();
    fs::create_dir_all(&project).unwrap();
    git(&project, &["init", "-q"]);
    fs::write(project.join(".gitignore"), "ignored.txt\n*.log\n").unwrap();
    fs::write(project.join("a.txt"), "one\n").unwrap();
    fs::write(project.join("a.log"), "l1\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["add", "-f", "a.log"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let head = git(&project, &["rev-parse", "HEAD"]);
    fs::write(project.join("x.txt"), "x1\n").unwrap();
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "make `touch b.txt`")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "two\n").unwrap();
    fs::write(project.join("a.log"), "l2\n").unwrap();
    fs::write(project.join("ignored.txt"), "keep\n").unwrap();
    fs::write(project.join(".gitignore"), "ignored.txt\n*.log\nx.txt\n").unwrap();
    fs::write(project.join("x.txt"), "x2\n").unwrap();
    sessions.send(&meta.id, "make `touch c.txt`".into(), Vec::new()).unwrap();
    settled(&sessions, &meta.id).await;

    let first = sessions.turn_diff(&meta.id, 1).await.unwrap();
    let second = sessions.turn_diff(&meta.id, 2).await.unwrap();
    let missing = sessions.turn_diff(&meta.id, 9).await;
    sessions.send(&meta.id, "SLOW wait".into(), Vec::new()).unwrap();
    let running = sessions.rewind(&meta.id, Some(1)).await;
    settled(&sessions, &meta.id).await;
    let before = files(&project);
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let rewound = files(&project);
    let marked = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().undoable;
    let thread_kept = kinds(&sessions, &meta.id).len();
    sessions.send(&meta.id, "after".into(), Vec::new()).unwrap();
    settled(&sessions, &meta.id).await;
    let prompted = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().undoable;
    let undo_ref = git(&project, &["rev-parse", "--git-path", &format!("refs/ely/{}/undo", meta.id)]);
    let lock = project.join(format!("{}.lock", undo_ref.trim()));
    fs::write(&lock, "").unwrap();
    let locked = sessions.rewind(&meta.id, None).await;
    fs::remove_file(&lock).unwrap();
    let undone = files(&project);
    sessions.send(&meta.id, "again".into(), Vec::new()).unwrap();
    settled(&sessions, &meta.id).await;
    let staged = git(&project, &["diff", "--cached", "--name-only"]);
    let head_after = git(&project, &["rev-parse", "HEAD"]);
    let refs = git(&project, &["for-each-ref", "--format=%(refname)", "refs/ely/"]);
    let events = kinds(&sessions, &meta.id);
    git(&project, &["update-ref", "-d", &format!("refs/ely/{}/2", meta.id)]);
    let gap = sessions.turn_diff(&meta.id, 1).await;
    sessions.delete(&meta.id).await.unwrap();
    let refs_after = git(&project, &["for-each-ref", "refs/ely/"]);

    fs::remove_dir_all(&root).unwrap();

    assert!(first.contains("b/b.txt") && first.contains("b/a.txt") && first.contains("b/a.log") && !first.contains("c.txt"), "turn 1 ends at turn 2's checkpoint: {first}");
    assert!(second.contains("b/c.txt") && !second.contains("b.txt\n") && !second.contains("a.txt"), "{second}");
    assert!(matches!(missing, Err(SessionError::Files(FilesError::NoCheckpoint(_)))), "{missing:?}");
    assert!(matches!(&gap, Err(SessionError::Files(FilesError::NoCheckpoint(n))) if n == "2"), "a missing next checkpoint is not skipped: {gap:?}");
    assert!(matches!(running, Err(SessionError::Running(_))), "{running:?}");
    let text = |m: &BTreeMap<PathBuf, Vec<u8>>, f: &str| m.get(Path::new(f)).map(|b| String::from_utf8_lossy(b).into_owned());
    assert_eq!(
        [&rewound, &rewound, &rewound, &rewound, &rewound, &rewound].iter().zip(["b.txt", "c.txt", "a.txt", "a.log", "x.txt", "ignored.txt"]).map(|(m, f)| text(m, f)).collect::<Vec<_>>(),
        [None, None, Some("one\n".into()), Some("l1\n".into()), Some("x1\n".into()), Some("keep\n".into())],
        "rewind restores every checkpoint file, tracked ignored ones and ones ignored since included; untracked ignored files stay"
    );
    assert!(thread_kept > 10, "Core's data inside the directory is left out: {thread_kept}");
    assert!(!first.contains("data/") && !second.contains("data/"), "{first}{second}");
    assert!(matches!(locked, Err(SessionError::Files(_))), "recording the undo point failed: {locked:?}");
    assert_eq!(marked, Some(1), "the session publishes the rewind it is in");
    assert_eq!(prompted, None, "the next prompt ends the published rewind");
    assert_eq!(undone, before, "undo puts back every file the rewind changed, byte for byte");
    assert_eq!((staged.as_str(), head_after), ("", head), "the user's index and HEAD are untouched");
    assert!(refs.lines().any(|r| r.ends_with("/undo")) && refs.lines().filter(|r| !r.ends_with("/undo")).count() == 5, "{refs}");
    assert_eq!(refs_after, "", "delete removes the session's refs");
    let turns: Vec<Option<u64>> = events.iter().filter_map(|k| if let Kind::User { turn, .. } = k { Some(*turn) } else { None }).collect();
    assert_eq!(turns, [Some(1), Some(2), Some(3), Some(4), Some(5)]);
    let replies: Vec<&str> = events.iter().filter_map(|k| if let Kind::Text { text } = k { Some(text.as_str()) } else { None }).collect();
    let after = replies.iter().position(|t| t.contains("after")).unwrap();
    assert!(replies[after].contains("restored to how they were before turn 1"), "{replies:?}");
    assert!(replies[after + 1].contains("rewind in this directory was undone"), "an undo whose undo point failed is still told: {replies:?}");
}

#[tokio::test]
async fn a_subdirectory_session_rewinds_from_empty_and_delete_clears_refs_after_a_rename() {
    let _ = tracing_subscriber::fmt().with_test_writer().try_init();
    let root = workdir("rewind-sub");
    let repo = root.join("repo");
    let sub = repo.join("sub");
    fs::create_dir_all(&sub).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("top.txt"), "top\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&sub, "make `touch b.txt`")).unwrap();
    settled(&sessions, &meta.id).await;
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let emptied = files(&sub);
    let reload = || {
        let text = fs::read_to_string(root.join("data").join("sessions").join(&meta.id).join("session.json")).unwrap();
        let run: Run = serde_json::from_str(&text).unwrap();
        (serde_json::from_str::<Meta>(&text).unwrap().undoable, run.rewound)
    };
    let after_rewind = reload();
    sessions.rewind(&meta.id, None).await.unwrap();
    let after_undo = reload();
    let undone = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().undoable;
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let top = fs::read_to_string(repo.join("top.txt")).unwrap();
    fs::rename(&sub, repo.join("moved")).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    let refs_after = git(&repo, &["for-each-ref", "refs/ely/"]);
    let inside = open(&repo.join("sessions"));
    let own = inside.create(new(&repo, "hi")).unwrap();
    settled(&inside, &own.id).await;
    let refused = inside.turn_diff(&own.id, 1).await;
    let own_refs = git(&repo, &["for-each-ref", "refs/ely/"]);

    fs::remove_dir_all(&root).unwrap();

    assert!(emptied.is_empty(), "rewind to an empty directory removes the turn's files: {emptied:?}");
    assert_eq!(undone, None, "an undo ends the published rewind");
    assert_eq!((after_rewind, after_undo), ((Some(1), Some(Rewound::Turn(1))), (None, Some(Rewound::Undone))), "session.json reads back after a rewind and after an undo");
    assert_eq!(top, "top\n", "files outside the session directory are untouched");
    assert_eq!(refs_after, "", "delete finds the refs through the recorded git directory");
    assert!(matches!(refused, Err(SessionError::Files(FilesError::NoCheckpoint(_)))), "no checkpoints in Core's own data directory: {refused:?}");
    assert_eq!(own_refs, "");
}

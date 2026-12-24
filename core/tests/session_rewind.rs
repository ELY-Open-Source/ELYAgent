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
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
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

/// Keeps git from rewriting `file` until dropped: held open without write sharing on Windows, its folder read-only on Unix; None when this user writes into read-only folders anyway (root).
struct Hold {
    #[cfg(windows)]
    _file: fs::File,
    #[cfg(unix)]
    dir: PathBuf,
}

fn hold(file: &Path) -> Option<Hold> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        Some(Hold { _file: fs::OpenOptions::new().read(true).share_mode(1).open(file).unwrap() })
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = file.parent().unwrap().to_owned();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
        let held = Hold { dir };
        let probe = held.dir.join(".probe");
        if fs::write(&probe, "").is_ok() {
            fs::remove_file(&probe).unwrap();
            eprintln!("skipped: this user writes into read-only folders");
            return None;
        }
        Some(held)
    }
}

#[cfg(unix)]
impl Drop for Hold {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o755)).unwrap();
    }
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
    sessions.send(&meta.id, "make `touch c.txt`".into(), Vec::new(), false).unwrap();
    settled(&sessions, &meta.id).await;

    let first = sessions.turn_diff(&meta.id, 1).await.unwrap();
    let second = sessions.turn_diff(&meta.id, 2).await.unwrap();
    let missing = sessions.turn_diff(&meta.id, 9).await;
    sessions.send(&meta.id, "SLOW wait".into(), Vec::new(), false).unwrap();
    let running = sessions.rewind(&meta.id, Some(1)).await;
    settled(&sessions, &meta.id).await;
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let rewound = files(&project);
    let marked = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().undoable;
    let thread_kept = kinds(&sessions, &meta.id).len();
    sessions.send(&meta.id, "after".into(), Vec::new(), false).unwrap();
    settled(&sessions, &meta.id).await;
    let prompted = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().undoable;
    let late = sessions.rewind(&meta.id, None).await;
    fs::write(project.join("a.txt"), "three\n").unwrap();
    let before = files(&project);
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let undo_ref = git(&project, &["rev-parse", "--git-path", &format!("refs/ely/{}/undo", meta.id)]);
    let lock = project.join(format!("{}.lock", undo_ref.trim()));
    fs::write(&lock, "").unwrap();
    let locked = sessions.rewind(&meta.id, None).await;
    fs::remove_file(&lock).unwrap();
    let undone = files(&project);
    sessions.send(&meta.id, "again".into(), Vec::new(), false).unwrap();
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
    assert!(matches!(late, Err(SessionError::Invalid(_))), "an undo after the prompt ended the rewind: {late:?}");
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

/// T72 ①: an undo keeps a file that the rewound .gitignore merely stopped ignoring, and deletes the files the rewind brought.
#[tokio::test]
async fn an_undo_keeps_files_the_rewind_stopped_ignoring() {
    let root = workdir("rewind-ignore");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "one\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join(".gitignore"), "build/\ndata/\n").unwrap();
    fs::create_dir_all(project.join("build")).unwrap();
    fs::write(project.join("build").join("out.bin"), "built\n").unwrap();
    fs::remove_file(project.join("a.txt")).unwrap();
    let before = files(&project);
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let rewound = files(&project);
    sessions.rewind(&meta.id, None).await.unwrap();
    let undone = files(&project);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(rewound.contains_key(Path::new("a.txt")) && !rewound.contains_key(Path::new(".gitignore")), "{rewound:?}");
    assert_eq!(undone, before, "the undo brings back the files from before the rewind");
}

/// T72 ②: a rewind whose restore fails part way stays undoable, and its undo brings back the files from before it.
#[tokio::test]
async fn a_rewind_that_fails_part_way_can_be_undone() {
    let root = workdir("rewind-partial");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::create_dir_all(project.join("sub")).unwrap();
    let (a, b) = (project.join("a.txt"), project.join("sub").join("b.txt"));
    let write = |v: &str| {
        fs::write(&a, v).unwrap();
        fs::write(&b, v).unwrap();
    };
    write("one\n");
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    write("two\n");
    sessions.send(&meta.id, "two".into(), Vec::new(), false).unwrap();
    settled(&sessions, &meta.id).await;
    write("three\n");
    sessions.rewind(&meta.id, Some(2)).await.unwrap();
    let before = files(&project);
    let Some(held) = hold(&b) else {
        sessions.delete(&meta.id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        return;
    };
    let failed = sessions.rewind(&meta.id, Some(1)).await;
    drop(held);
    let mixed = (fs::read_to_string(&a).unwrap(), fs::read_to_string(&b).unwrap());
    let state = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let undone = sessions.rewind(&meta.id, None).await;
    let after = files(&project);
    let cleared = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().partly;
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(failed.is_err(), "the restore did not fail: {failed:?}");
    assert_eq!(mixed, ("one\n".to_owned(), "two\n".to_owned()), "a.txt went back, b.txt stayed");
    assert_eq!(state.run.rewound, None, "neither this rewind nor the earlier one is told to the agent");
    assert_eq!((state.undoable, state.partly), (Some(1), true));
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!(after, before);
    assert!(!cleared);
}

/// T118 ②: an undo that fails part way stays on offer as part way, tells the agent nothing, and a second undo brings back the files from before the rewind.
#[tokio::test]
async fn an_undo_that_fails_part_way_can_be_tried_again() {
    let root = workdir("undo-partial");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::create_dir_all(project.join("sub")).unwrap();
    let (a, b) = (project.join("a.txt"), project.join("sub").join("b.txt"));
    let write = |v: &str| {
        fs::write(&a, v).unwrap();
        fs::write(&b, v).unwrap();
    };
    write("one\n");
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    write("two\n");
    let before = files(&project);
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let Some(held) = hold(&b) else {
        sessions.delete(&meta.id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        return;
    };
    let failed = sessions.rewind(&meta.id, None).await;
    drop(held);
    let mixed = (fs::read_to_string(&a).unwrap(), fs::read_to_string(&b).unwrap());
    let state = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let undone = sessions.rewind(&meta.id, None).await;
    let after = files(&project);
    let end = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(failed.is_err(), "the undo did not fail: {failed:?}");
    assert_eq!(mixed, ("two\n".to_owned(), "one\n".to_owned()), "a.txt came back, b.txt stayed");
    assert_eq!((state.undoable, state.partly, state.run.rewound), (Some(1), true, None));
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!(after, before);
    assert_eq!((end.undoable, end.partly), (None, false));
}

/// T72 ① (B437): an undo deletes the files its rewind brought back; once a prompt ends the rewind, an undo is refused and moves no file (T134 T81②).
#[tokio::test]
async fn an_undo_deletes_files_the_rewind_brought_back_and_a_prompt_ends_it() {
    let root = workdir("rewind-late-undo");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "a\n").unwrap();
    fs::write(project.join("b.txt"), "b\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::remove_file(project.join("a.txt")).unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let back = project.join("a.txt").exists();
    let undone = sessions.rewind(&meta.id, None).await;
    let gone = !project.join("a.txt").exists();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    sessions.send(&meta.id, "again".into(), Vec::new(), false).unwrap();
    let offered = settled(&sessions, &meta.id).await.undoable;
    let late = sessions.rewind(&meta.id, None).await;
    let kept = project.join("a.txt").exists();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(back && offered.is_none(), "back {back}, offered {offered:?}");
    assert!(undone.is_ok(), "{undone:?}");
    assert!(gone, "the undo left a.txt the rewind brought back");
    assert!(matches!(late, Err(SessionError::Invalid(_))), "{late:?}");
    assert!(kept, "a refused undo moved files");
}

/// T72 ① (B438): in an empty folder, an undo with nothing on either side of the restore keeps the new files.
#[tokio::test]
async fn an_undo_in_an_empty_folder_keeps_new_files() {
    let root = workdir("rewind-empty-undo");
    let (repo, sub) = (root.join("repo"), root.join("repo").join("sub"));
    fs::create_dir_all(&sub).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("top.txt"), "t\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&sub, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    fs::write(sub.join("keep.txt"), "k\n").unwrap();
    let undone = sessions.rewind(&meta.id, None).await;
    let kept = sub.join("keep.txt").exists();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(undone.is_ok(), "{undone:?}");
    assert!(kept);
}

/// T72 ② (V06): a rewind that fails before it changes any file keeps the undo of the rewind before it.
#[tokio::test]
async fn a_rewind_that_changes_nothing_keeps_the_earlier_undo() {
    let root = workdir("rewind-chain");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::create_dir_all(project.join("sub")).unwrap();
    let b = project.join("sub").join("b.txt");
    fs::write(&b, "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(&b, "v2\n").unwrap();
    sessions.send(&meta.id, "two".into(), Vec::new(), false).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(&b, "v3\n").unwrap();
    sessions.rewind(&meta.id, Some(2)).await.unwrap();
    let Some(held) = hold(&b) else {
        sessions.delete(&meta.id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        return;
    };
    let failed = sessions.rewind(&meta.id, Some(1)).await;
    drop(held);
    let (still, undoable) = (fs::read_to_string(&b).unwrap(), sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().undoable);
    let undone = sessions.rewind(&meta.id, None).await;
    let back = fs::read_to_string(&b).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(failed.is_err(), "{failed:?}");
    assert_eq!((still.as_str(), undoable), ("v2\n", Some(2)));
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!(back, "v3\n", "the undo of the first rewind was lost");
}

/// T72 ③ ④: a session folder that later becomes its own repository keeps the parent's checkpoints for delete; a delete that cannot remove one ref removes none, and the next delete removes all from both.
#[tokio::test]
async fn delete_removes_checkpoints_from_every_repository_and_all_or_none() {
    let root = workdir("rewind-repos");
    let (repo, sub) = (root.join("repo"), root.join("repo").join("sub"));
    fs::create_dir_all(&sub).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(sub.join("a.txt"), "a\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&sub, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    git(&sub, &["init", "-q"]);
    git(&sub, &["add", "-A"]);
    git(&sub, &["commit", "-q", "-m", "own"]);
    for text in ["two", "three"] {
        sessions.send(&meta.id, text.into(), Vec::new(), false).unwrap();
        settled(&sessions, &meta.id).await;
    }
    let names = |dir: &Path| git(dir, &["for-each-ref", "--format=%(refname)", &format!("refs/ely/{}/", meta.id)]);
    let (outer, inner) = (names(&repo), names(&sub));
    let lock = sub.join(".git").join("refs").join("ely").join(&meta.id).join("3.lock");
    fs::write(&lock, "").unwrap();
    let failed = sessions.delete(&meta.id).await;
    let kept = (names(&repo), names(&sub));
    fs::remove_file(&lock).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    let left = (names(&repo), names(&sub));
    fs::remove_dir_all(&root).unwrap();
    assert!(outer.contains("/1\n") && inner.contains("/2\n") && inner.contains("/3\n"), "outer {outer:?}, inner {inner:?}");
    assert!(failed.is_err(), "{failed:?}");
    assert_eq!(kept, (outer, inner), "a failed delete removed some refs");
    assert_eq!(left, (String::new(), String::new()));
}

/// T72 ④: a git directory whose existence cannot be checked is an error, not a directory that is gone.
#[cfg(unix)]
#[test]
fn a_git_directory_that_cannot_be_checked_is_an_error() {
    use std::os::unix::fs::PermissionsExt;
    let root = workdir("rewind-unreadable");
    let git_dir = root.join("locked").join(".git");
    fs::create_dir_all(&git_dir).unwrap();
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(root.join("locked")).is_ok() {
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&root).unwrap();
        eprintln!("skipped: this user reads unreadable folders");
        return;
    }
    let got = ely::checkpoint::remove(&git_dir, "0123456789abcdef0123456789abcdef");
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(got.is_err(), "{got:?}");
}

/// T87 (2): while a session.git write runs, no turn, rewind or delete starts in that session, and no turn in another one in the folder or a folder inside it; a read blocks nothing.
#[tokio::test]
async fn a_git_write_holds_off_turns_and_rewinds_until_it_ends() {
    let root = workdir("rewind-git-write");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "a\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    let other = sessions.create(new(&project, "other")).unwrap();
    settled(&sessions, &other.id).await;
    fs::create_dir(project.join("sub")).unwrap();
    let read = sessions.git_check(&meta.id, false).unwrap();
    let during_read = sessions.send(&meta.id, "read".into(), Vec::new(), false);
    settled(&sessions, &meta.id).await;
    drop(read);
    let write = sessions.git_check(&meta.id, true).unwrap();
    let sent = sessions.send(&meta.id, "during".into(), Vec::new(), false);
    let rewound = sessions.rewind(&meta.id, Some(1)).await;
    let beside = sessions.send(&other.id, "beside".into(), Vec::new(), false);
    let inside = sessions.create(new(&project.join("sub"), "inside"));
    let deleted = sessions.delete(&meta.id).await;
    drop(write);
    let after = sessions.send(&meta.id, "after".into(), Vec::new(), false);
    settled(&sessions, &meta.id).await;
    for id in [&meta.id, &other.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(during_read.is_ok(), "{during_read:?}");
    assert!(matches!(sent, Err(SessionError::Running(_))), "{sent:?}");
    assert!(matches!(rewound, Err(SessionError::Running(_))), "{rewound:?}");
    assert!(matches!(beside, Err(SessionError::DirBusy { .. })), "{beside:?}");
    assert!(matches!(inside, Err(SessionError::DirBusy { .. })), "{inside:?}");
    assert!(matches!(deleted, Err(SessionError::Running(_))), "{deleted:?}");
    assert!(after.is_ok(), "{after:?}");
}

/// T134 T81② (V09): a second rewind of the turn already rewound is refused and a second undo finds nothing, so neither moves the files or the undo point.
#[tokio::test]
async fn a_repeated_rewind_or_undo_changes_nothing() {
    let root = workdir("rewind-twice");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let rewound = fs::read_to_string(project.join("a.txt")).unwrap();
    let undo_ref = |p: &Path| git(p, &["rev-parse", &format!("refs/ely/{}/undo", meta.id)]);
    let point = undo_ref(&project);
    let again = sessions.rewind(&meta.id, Some(1)).await;
    let point_after = undo_ref(&project);
    sessions.rewind(&meta.id, None).await.unwrap();
    let removed = git(&project, &["for-each-ref", &format!("refs/ely/{}/undo", meta.id)]);
    let undone = files(&project);
    let undone_a = fs::read_to_string(project.join("a.txt")).unwrap();
    let twice = sessions.rewind(&meta.id, None).await;
    let still = files(&project);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(again, Err(SessionError::Invalid(_))), "{again:?}");
    assert_eq!(point_after, point);
    assert_eq!((rewound.as_str(), undone_a.as_str()), ("v1\n", "v2\n"));
    assert_eq!(removed.trim(), "", "a done undo removes its undo point");
    assert!(matches!(twice, Err(SessionError::Invalid(_))), "a second undo brought the rewind back: {twice:?}");
    assert_eq!(still, undone);
}

/// T134 T81② round 2: a rewind that failed part way is tried again keeping the undo point it set, so undo still returns to the files before the first try.
#[tokio::test]
async fn a_part_way_rewind_tried_again_keeps_its_undo_point() {
    let root = workdir("rewind-retry");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::create_dir_all(project.join("sub")).unwrap();
    let (a, b) = (project.join("a.txt"), project.join("sub").join("b.txt"));
    fs::write(&a, "one\n").unwrap();
    fs::write(&b, "one\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(&a, "two\n").unwrap();
    fs::write(&b, "two\n").unwrap();
    let before = files(&project);
    let Some(held) = hold(&b) else {
        sessions.delete(&meta.id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        return;
    };
    let failed = sessions.rewind(&meta.id, Some(1)).await;
    drop(held);
    let retried = sessions.rewind(&meta.id, Some(1)).await;
    let rewound = (fs::read_to_string(&a).unwrap(), fs::read_to_string(&b).unwrap());
    let state = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let undone = sessions.rewind(&meta.id, None).await;
    let after = files(&project);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(failed.is_err(), "the restore did not fail: {failed:?}");
    assert!(retried.is_ok(), "{retried:?}");
    assert_eq!(rewound, ("one\n".to_owned(), "one\n".to_owned()));
    assert_eq!((state.undoable, state.partly), (Some(1), false));
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!(after, before, "undo returns to the files before the first try");
}

/// T134 T81② round 2: an undo point removed from outside while the session still offers it ends the offer at the next undo, leaves the files and what the agent is told as the rewind left them, and the turn can be rewound again.
#[tokio::test]
async fn an_undo_point_gone_ends_the_offer() {
    let root = workdir("rewind-gone");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    git(&project, &["update-ref", "-d", &format!("refs/ely/{}/undo", meta.id)]);
    let undo = sessions.rewind(&meta.id, None).await;
    let kept = fs::read_to_string(project.join("a.txt")).unwrap();
    let state = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let offered = state.undoable;
    let again = sessions.rewind(&meta.id, Some(1)).await;
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(undo, Err(SessionError::Files(FilesError::NoCheckpoint(_)))), "{undo:?}");
    assert_eq!(offered, None);
    assert_eq!((kept.as_str(), state.run.rewound), ("v1\n", Some(Rewound::Turn(1))), "the files and what the agent is told stay the rewind's");
    assert!(again.is_ok(), "{again:?}");
}

/// T134 T81② round 2: an undo saved but unable to remove its undo point is not done again by a client still offering it.
#[tokio::test]
async fn an_undo_whose_point_stays_is_not_done_twice() {
    let root = workdir("rewind-stuck-undo");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let undo_ref = git(&project, &["rev-parse", "--git-path", &format!("refs/ely/{}/undo", meta.id)]);
    let lock = project.join(format!("{}.lock", undo_ref.trim()));
    fs::write(&lock, "").unwrap();
    let first = sessions.rewind(&meta.id, None).await;
    fs::remove_file(&lock).unwrap();
    let restored = fs::read_to_string(project.join("a.txt")).unwrap();
    fs::write(project.join("a.txt"), "v3\n").unwrap();
    let second = sessions.rewind(&meta.id, None).await;
    let kept = fs::read_to_string(project.join("a.txt")).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(first, Err(SessionError::Files(_))), "{first:?}");
    assert_eq!(restored, "v2\n");
    assert!(matches!(second, Err(SessionError::Invalid(_))), "{second:?}");
    assert_eq!(kept, "v3\n");
}

/// T134 T81② round 3: a retry keeps a file the first try left alone because it was ignored then, though the restored .gitignore no longer ignores it; undo brings back every file from before the first try.
#[tokio::test]
async fn a_retry_deletes_only_files_the_first_try_held() {
    let root = workdir("rewind-retry-ignored");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::create_dir_all(project.join("sub")).unwrap();
    let (a, b) = (project.join("a.txt"), project.join("sub").join("b.txt"));
    fs::write(&a, "one\n").unwrap();
    fs::write(&b, "one\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(&a, "two\n").unwrap();
    fs::write(&b, "two\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\nbuild/\n").unwrap();
    fs::create_dir_all(project.join("build")).unwrap();
    fs::write(project.join("build").join("out.bin"), "bin\n").unwrap();
    let before = files(&project);
    let Some(held) = hold(&b) else {
        sessions.delete(&meta.id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        return;
    };
    let failed = sessions.rewind(&meta.id, Some(1)).await;
    let ignore = fs::read_to_string(project.join(".gitignore")).unwrap();
    drop(held);
    let retried = sessions.rewind(&meta.id, Some(1)).await;
    let out = project.join("build").join("out.bin").exists();
    let undone = sessions.rewind(&meta.id, None).await;
    let after = files(&project);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(failed.is_err(), "the restore did not fail: {failed:?}");
    assert_eq!(ignore, "data/\n", "the first try restored .gitignore");
    assert!(retried.is_ok(), "{retried:?}");
    assert!(out, "the retry deleted a file the first try left alone");
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!(after, before);
}

/// T134 T81② round 3, T149: Core stopping between an undo's restore and its save leaves the rewind offered part way with its undo point, so the undo is done again and changes no file.
#[tokio::test]
async fn an_undo_cut_before_its_save_is_done_again() {
    let root = workdir("rewind-undo-crash");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let data = root.join("data").join("sessions");
    let sessions = open(&data);
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let saved = fs::read(data.join(&meta.id).join("session.json")).unwrap();
    let undo = format!("refs/ely/{}/undo", meta.id);
    let point = git(&project, &["rev-parse", &undo]);
    sessions.rewind(&meta.id, None).await.unwrap();
    drop(sessions);
    let mut saved: serde_json::Value = serde_json::from_slice(&saved).unwrap();
    saved["restoring"] = serde_json::json!({ "turn": null, "undo": point.trim() });
    fs::write(data.join(&meta.id).join("session.json"), serde_json::to_vec(&saved).unwrap()).unwrap();
    git(&project, &["update-ref", &undo, point.trim()]);
    let sessions = open(&data);
    let again = sessions.rewind(&meta.id, None).await;
    let a = fs::read_to_string(project.join("a.txt")).unwrap();
    let state = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let left = git(&project, &["for-each-ref", &undo]);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(again.is_ok(), "{again:?}");
    assert_eq!(a, "v2\n");
    assert_eq!((state.undoable, state.run.rewound), (None, Some(Rewound::Undone)));
    assert_eq!(left.trim(), "");
}

/// T139a T134 ③: an undo whose save fails keeps its undo point, so the point goes only after session.json no longer offers the undo.
#[tokio::test]
async fn an_undo_whose_save_fails_keeps_its_undo_point() {
    let root = workdir("rewind-undo-save");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let data = root.join("data").join("sessions");
    let sessions = open(&data);
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let json = data.join(&meta.id).join("session.json");
    let saved = fs::read(&json).unwrap();
    fs::remove_file(&json).unwrap();
    fs::create_dir(&json).unwrap();
    let undo = format!("refs/ely/{}/undo", meta.id);
    let failed = sessions.rewind(&meta.id, None).await;
    let left = git(&project, &["for-each-ref", &undo]);
    fs::remove_dir(&json).unwrap();
    fs::write(&json, &saved).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(failed.is_err(), "the save into a directory succeeded");
    assert!(!left.trim().is_empty(), "the undo point went before the save that ends the offer");
}

/// T139a T134 ①: unmark removes the undo point only in the repository the undo restored from, only while the folder resolves to itself and the ref still names the commit restored.
#[test]
fn unmark_is_bound_to_the_repository_and_commit_the_undo_used() {
    let root = PathBuf::from(workdir("rewind-unmark").to_str().unwrap().trim_start_matches(r"\\?\"));
    let (sub, home) = (root.join("sub"), root.join("home"));
    fs::create_dir_all(&sub).unwrap();
    fs::create_dir_all(&home).unwrap();
    git(&root, &["init", "-q"]);
    fs::write(sub.join("a.txt"), "v1\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let spot = ely::checkpoint::Spot { dir: &sub, home: &home, session: "s", exclude: None };
    spot.take("1").unwrap();
    fs::write(sub.join("a.txt"), "v2\n").unwrap();
    spot.rewind("1", false).unwrap();
    let point = git(&root, &["rev-parse", "refs/ely/s/undo"]);
    let (_, undone) = spot.undo(false).unwrap();
    let head = git(&root, &["rev-parse", "HEAD"]);
    git(&root, &["update-ref", "refs/ely/s/undo", head.trim()]);
    let moved = spot.unmark(&undone);
    let kept = git(&root, &["rev-parse", "refs/ely/s/undo"]);
    git(&root, &["update-ref", "refs/ely/s/undo", point.trim()]);
    #[cfg(unix)]
    let linked = {
        let real = root.join("sub.real");
        fs::rename(&sub, &real).unwrap();
        std::os::unix::fs::symlink(&real, &sub).unwrap();
        let linked = spot.unmark(&undone);
        fs::remove_file(&sub).unwrap();
        fs::rename(&real, &sub).unwrap();
        linked
    };
    git(&sub, &["init", "-q"]);
    git(&sub, &["commit", "-q", "--allow-empty", "-m", "inner"]);
    let inner = git(&sub, &["rev-parse", "HEAD"]);
    git(&sub, &["update-ref", "refs/ely/s/undo", inner.trim()]);
    let removed = spot.unmark(&undone);
    let outer_left = git(&root, &["for-each-ref", "refs/ely/s/undo"]);
    let inner_left = git(&sub, &["rev-parse", "refs/ely/s/undo"]);
    fs::remove_dir_all(&root).unwrap();
    assert!(moved.is_err(), "a ref moved since the undo was removed");
    assert_eq!(kept, head, "the moved ref changed");
    #[cfg(unix)]
    assert!(linked.is_err(), "unmark ran through a folder that became a link");
    assert!(removed.is_ok(), "{removed:?}");
    assert_eq!(outer_left.trim(), "", "the undo point stayed in the repository restored from");
    assert_eq!(inner_left, inner, "the same name in a repository made inside the folder was touched");
}

/// T149: an undo over files changed since the rewind is refused and names them (a new file the undo leaves alone is not one), the rewind stays offered and no file moves.
#[tokio::test]
async fn an_undo_over_files_changed_since_the_rewind_is_refused() {
    let root = workdir("rewind-undo-changed");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let sessions = open(&root.join("data").join("sessions"));
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    fs::write(project.join("a.txt"), "edited\n").unwrap();
    fs::write(project.join("b.txt"), "new\n").unwrap();
    let before = files(&project);
    let refused = sessions.rewind(&meta.id, None).await;
    let after = files(&project);
    let state = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    let undone = sessions.rewind(&meta.id, None).await;
    let (a, b) = (fs::read_to_string(project.join("a.txt")).unwrap(), fs::read_to_string(project.join("b.txt")).unwrap());
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(&refused, Err(SessionError::Files(FilesError::Changed(p))) if *p == ["a.txt"]), "{refused:?}");
    assert_eq!(after, before, "a refused undo moves no file");
    assert_eq!((state.undoable, state.partly, state.run.restoring), (Some(1), false, None));
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!((a.as_str(), b.as_str()), ("v2\n", "new\n"));
}

/// T149: Core stopping during a rewind is settled on the next start: a rewind that replaced the undo point is offered part way, one that had not touched it leaves the session as it was.
#[tokio::test]
async fn a_rewind_cut_by_a_crash_is_settled_on_the_next_start() {
    let root = workdir("rewind-crash");
    let project = root.clone();
    git(&project, &["init", "-q"]);
    fs::write(project.join("a.txt"), "v1\n").unwrap();
    fs::write(project.join(".gitignore"), "data/\n").unwrap();
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-q", "-m", "init"]);
    let data = root.join("data").join("sessions");
    let sessions = open(&data);
    let meta = sessions.create(new(&project, "hi")).unwrap();
    settled(&sessions, &meta.id).await;
    let file = data.join(&meta.id).join("session.json");
    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    fs::write(project.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&meta.id, Some(1)).await.unwrap();
    let point = git(&project, &["rev-parse", &format!("refs/ely/{}/undo", meta.id)]);
    drop(sessions);
    saved["restoring"] = serde_json::json!({ "turn": 1, "undo": null });
    fs::write(&file, serde_json::to_vec(&saved).unwrap()).unwrap();
    let sessions = open(&data);
    let moved = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let undone = sessions.rewind(&meta.id, None).await;
    let a = fs::read_to_string(project.join("a.txt")).unwrap();
    drop(sessions);
    saved["restoring"] = serde_json::json!({ "turn": 1, "undo": point.trim() });
    git(&project, &["update-ref", &format!("refs/ely/{}/undo", meta.id), point.trim()]);
    fs::write(&file, serde_json::to_vec(&saved).unwrap()).unwrap();
    let sessions = open(&data);
    let still = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap();
    let stored: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((moved.undoable, moved.partly, moved.run.restoring), (Some(1), true, None), "a rewind that replaced the undo point is offered part way");
    assert!(undone.is_ok(), "{undone:?}");
    assert_eq!(a, "v2\n");
    assert_eq!((still.undoable, still.partly), (None, false), "a rewind that never replaced the undo point changed nothing");
    assert!(stored.get("restoring").is_none(), "settled once: {stored}");
}

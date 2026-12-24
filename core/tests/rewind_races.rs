mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::checkpoint::Spot;
use ely::files::FilesError;
use ely::session::{New, Permission, SessionError, Sessions};
use ely::store::Status;
use common::{STUB, workdir};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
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

/// T149: while a session rewinds, a session in a folder inside its folder starts no turn; the global smudge filter `hold-out` of `slow.gitconfig` holds the rewind while it writes `a.txt`.
#[tokio::test]
async fn a_rewind_holds_off_turns_in_a_folder_inside_it() {
    let root = workdir("rewind-busy");
    let project = root.join("project");
    fs::create_dir_all(project.join("sub")).unwrap();
    unsafe { std::env::set_var("GIT_CONFIG_GLOBAL", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/slow.gitconfig")) };
    git(&project, &["init", "-q"]);
    fs::write(project.join(".gitattributes"), "a.txt filter=hold-out\n").unwrap();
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
    let held = common::Held(project.clone());
    let rewinding = {
        let sessions = sessions.clone();
        let id = outer.id.clone();
        tokio::spawn(async move { sessions.rewind(&id, Some(1)).await })
    };
    let start = Instant::now();
    while !project.join(".git/held").exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "the rewind never wrote a.txt");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let during = sessions.send(&inner.id, "during".into(), Vec::new(), false);
    let open = !rewinding.is_finished();
    drop(held);
    let rewound = rewinding.await.unwrap();
    let after = sessions.send(&inner.id, "after".into(), Vec::new(), false);
    settled(&sessions, &inner.id).await;
    let a = fs::read_to_string(project.join("a.txt")).unwrap();
    for id in [&outer.id, &inner.id] {
        sessions.delete(id).await.unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(open, "the rewind was over before the message");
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

/// T149 review: the undo check sees a file its owner may run since the rewind, and not one its group may, which git does not record.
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
    fs::set_permissions(root.join("a.txt"), fs::Permissions::from_mode(0o654)).unwrap();
    let group = sessions.rewind(&id, None).await;
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(&refused, Err(SessionError::Files(FilesError::Changed(p))) if *p == ["a.txt"]), "{refused:?}");
    assert!(group.is_ok(), "{group:?}");
}

/// T149 review: the undo check reads paths holding a newline, a trailing CR or a leading quote whole, so untouched ones do not refuse the undo and an edited one does.
#[cfg(unix)]
#[tokio::test]
async fn an_undo_reads_paths_with_newlines_cr_and_quotes_whole() {
    let root = workdir("rewind-odd-paths");
    let (sessions, id) = repo(&root).await;
    let odd = ["n\nl.txt", "cr\r", "\"q.txt"];
    for name in odd {
        fs::write(root.join(name), "odd\n").unwrap();
    }
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "odd"]);
    let next = sessions.send(&id, "two".into(), Vec::new(), false);
    settled(&sessions, &id).await;
    fs::write(root.join("a.txt"), "v2\n").unwrap();
    sessions.rewind(&id, Some(2)).await.unwrap();
    let untouched = sessions.rewind(&id, None).await;
    sessions.rewind(&id, Some(2)).await.unwrap();
    fs::write(root.join(odd[0]), "edited\n").unwrap();
    let edited = sessions.rewind(&id, None).await;
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(next.is_ok(), "{next:?}");
    assert!(untouched.is_ok(), "{untouched:?}");
    assert!(refused(&edited, &["\"n\\012l.txt\""]), "{edited:?}");
}

/// T149 review: the undo check keys files by their raw name bytes, so `x\xff` and `x\u{fffd}` stay apart: an edit to one refuses the undo naming it alone, both edited are named apart, and one alone untouched does not refuse.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_undo_keeps_names_that_are_not_utf8_apart() {
    use std::os::unix::ffi::OsStrExt;
    let raw = std::ffi::OsStr::from_bytes(b"x\xff");
    for both in [true, false] {
        let root = workdir(if both { "rewind-raw-both" } else { "rewind-raw-alone" });
        let (sessions, id) = repo(&root).await;
        let names: Vec<&std::ffi::OsStr> = if both { vec![raw, std::ffi::OsStr::new("x\u{fffd}")] } else { vec![raw] };
        for name in &names {
            fs::write(root.join(name), "v1\n").unwrap();
        }
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "raw"]);
        let next = sessions.send(&id, "two".into(), Vec::new(), false);
        settled(&sessions, &id).await;
        for name in &names {
            fs::write(root.join(name), "v2\n").unwrap();
        }
        sessions.rewind(&id, Some(2)).await.unwrap();
        let untouched = sessions.rewind(&id, None).await;
        sessions.rewind(&id, Some(2)).await.unwrap();
        fs::write(root.join(raw), "hand\n").unwrap();
        let edited = sessions.rewind(&id, None).await;
        let kept = fs::read_to_string(root.join(raw)).unwrap();
        fs::write(root.join(names[names.len() - 1]), "hand\n").unwrap();
        let last = sessions.rewind(&id, None).await;
        sessions.delete(&id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(next.is_ok(), "{next:?}");
        assert!(untouched.is_ok(), "both {both}: {untouched:?}");
        assert!(refused(&edited, &["\"x\\377\""]), "both {both}: {edited:?}");
        assert!(refused(&last, if both { &["\"x\\377\"", "x\u{fffd}"] } else { &["\"x\\377\""] }), "both {both}: {last:?}");
        assert_eq!(kept, "hand\n", "both {both}");
    }
}

/// Commits what `commit` writes, lets turn 2 change files with `turn`, rewinds it, applies `hand`, and returns the undo's answer.
async fn undo_after(name: &str, commit: &dyn Fn(&Path), turn: &dyn Fn(&Path), hand: &dyn Fn(&Path)) -> Result<(), SessionError> {
    let root = workdir(name);
    let (sessions, id) = repo(&root).await;
    commit(&root);
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "--allow-empty", "-m", "case"]);
    sessions.send(&id, "two".into(), Vec::new(), false).unwrap();
    settled(&sessions, &id).await;
    turn(&root);
    sessions.rewind(&id, Some(2)).await.unwrap();
    hand(&root);
    let undo = sessions.rewind(&id, None).await;
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    undo
}

fn refused(undo: &Result<(), SessionError>, paths: &[&str]) -> bool {
    matches!(undo, Err(SessionError::Files(FilesError::Changed(p))) if *p == paths)
}

/// T149 review: each kind of entry the undo would write against each kind the folder holds: a file the turn replaced by a folder, a folder where a file or nothing is expected, and an untouched submodule.
#[tokio::test]
async fn an_undo_checks_every_kind_of_entry() {
    let file = |r: &Path| fs::write(r.join("f"), "v1\n").unwrap();
    let none = |_: &Path| {};
    let to_dir = undo_after("undo-file-to-dir", &file, &|r| {
        fs::remove_file(r.join("f")).unwrap();
        fs::create_dir(r.join("f")).unwrap();
        fs::write(r.join("f").join("b"), "b\n").unwrap();
    }, &none).await;
    assert!(to_dir.is_ok(), "a file the turn made a folder: {to_dir:?}");
    let dir_for_file = undo_after("undo-dir-for-file", &file, &|r| fs::write(r.join("f"), "v2\n").unwrap(), &|r| {
        fs::remove_file(r.join("f")).unwrap();
        fs::create_dir(r.join("f")).unwrap();
        fs::write(r.join("f").join("x"), "x\n").unwrap();
    }).await;
    assert!(refused(&dir_for_file, &["f"]), "a folder where the undo writes a file: {dir_for_file:?}");
    let dir_for_none = undo_after("undo-dir-for-none", &none, &|r| fs::write(r.join("n"), "new\n").unwrap(), &|r| {
        fs::create_dir(r.join("n")).unwrap();
        fs::write(r.join("n").join("x"), "x\n").unwrap();
    }).await;
    assert!(refused(&dir_for_none, &["n"]), "a folder where the undo brings a file back: {dir_for_none:?}");
    let submodule = undo_after("undo-submodule", &|r| {
        let sub = r.join("sub");
        fs::create_dir(&sub).unwrap();
        git(&sub, &["init", "-q"]);
        fs::write(sub.join("s"), "s\n").unwrap();
        git(&sub, &["add", "-A"]);
        git(&sub, &["commit", "-q", "-m", "sub"]);
    }, &|r| fs::write(r.join("a.txt"), "v2\n").unwrap(), &none).await;
    assert!(submodule.is_ok(), "an untouched submodule: {submodule:?}");
}

/// T149 review: a FIFO where the undo writes a file refuses the undo.
#[cfg(unix)]
#[tokio::test]
async fn an_undo_over_a_fifo_is_refused() {
    let undo = undo_after("undo-fifo", &|r| fs::write(r.join("f"), "v1\n").unwrap(), &|r| fs::write(r.join("f"), "v2\n").unwrap(), &|r| {
        fs::remove_file(r.join("f")).unwrap();
        assert!(Command::new("mkfifo").arg(r.join("f")).status().unwrap().success());
    }).await;
    assert!(refused(&undo, &["f"]), "{undo:?}");
}

/// A path in the form sessions store: resolved, without the Windows `\\?\` prefix.
fn plain(path: &Path) -> PathBuf {
    PathBuf::from(fs::canonicalize(path).unwrap().to_str().unwrap().trim_start_matches(r"\\?\"))
}

/// What lies in `dir` beside its `.gitignore`: each file by its path with its text, and each repository's `.git` by its path alone.
fn lying(dir: &Path) -> std::collections::BTreeMap<String, String> {
    let (mut out, mut stack) = (std::collections::BTreeMap::new(), vec![dir.to_owned()]);
    while let Some(at) = stack.pop() {
        for path in fs::read_dir(at).unwrap().map(|e| e.unwrap().path()) {
            let name = path.strip_prefix(dir).unwrap().to_str().unwrap().replace('\\', "/");
            match () {
                _ if path.is_symlink() => drop(out.insert(name, format!("link to {}", fs::read_link(&path).unwrap().display()))),
                _ if name == ".git" => {}
                _ if name.ends_with(".git") => drop(out.insert(name, String::new())),
                _ if path.is_dir() => stack.push(path),
                _ => drop(out.insert(name, String::from_utf8_lossy(&fs::read(&path).unwrap()).into_owned())),
            }
        }
    }
    out
}

/// The undo is refused for `paths`, which no checkpoint holds, in the words the user reads.
fn blocked(done: &Result<(), SessionError>, paths: &[&str]) -> bool {
    let said = format!("continuing would delete unsaved {}; nothing changed, move them away and try again", paths.join(", "));
    matches!(done, Err(SessionError::Files(e @ FilesError::WouldDelete(p))) if *p == paths && e.to_string() == said)
}

/// What a refused rewind or undo must leave as it was: the offer, whether it is part way, the rewind under way, and the session's refs.
fn offered(sessions: &Sessions, id: &str, top: &Path) -> (Option<u64>, bool, String, String) {
    let meta = sessions.meta(id).unwrap();
    (meta.undoable, meta.partly, format!("{:?}", meta.run.restoring), git(top, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/ely"]))
}

/// I21 (B740): when a rewind or its undo would put a file where a folder lies, or a folder where a file lies, and something there is in no checkpoint, it is refused, names that, moves no file and keeps the offer it had; once that is moved away, or when checkpoints hold all of it, the rewind and its undo go through.
#[tokio::test]
async fn i21_a_rewind_deletes_nothing_no_checkpoint_holds() {
    type Do = fn(&Path);
    fn write(dir: &Path, name: &str, text: &str) {
        fs::create_dir_all(dir.join(name).parent().unwrap()).unwrap();
        fs::write(dir.join(name), text).unwrap();
    }
    fn folder(dir: &Path) {
        fs::remove_file(dir.join("d")).unwrap();
        write(dir, "d/f", "f\n");
        write(dir, "d/in/g", "g\n");
    }
    let nothing: Do = |_| {};
    let file: Do = |d| write(d, "d", "v1\n");
    // What the turn begins with, what it does, what is done after its rewind, and what the rewind names, else what the undo does.
    type Case<'a> = (&'a str, Do, Do, Do, &'a [&'a str], &'a [&'a str]);
    let cases: Vec<Case> = vec![
        ("an ignored file", file, |d| { folder(d); write(d, "d/x.log", "own\n") }, nothing, &["d/x.log"], &[]),
        ("an ignored folder", file, |d| { folder(d); write(d, "d/in/deps/y", "own\n") }, nothing, &["d/in/deps"], &[]),
        ("nothing but an ignored file", file, |d| { fs::remove_file(d.join("d")).unwrap(); write(d, "d/x.log", "own\n") }, nothing, &["d"], &[]),
        ("a repository", file, |d| {
            folder(d);
            write(d, "d/sub/s", "s\n");
            git(&d.join("d/sub"), &["init", "-q"]);
            git(&d.join("d/sub"), &["add", "-A"]);
            git(&d.join("d/sub"), &["commit", "-q", "-m", "sub"]);
        }, nothing, &["d/sub"], &[]),
        ("a repository in the file's very place", file, |d| {
            fs::remove_file(d.join("d")).unwrap();
            write(d, "d/s", "s\n");
            git(&d.join("d"), &["init", "-q"]);
            git(&d.join("d"), &["add", "-A"]);
            git(&d.join("d"), &["commit", "-q", "-m", "inner"]);
            write(d, "d/own", "own\n");
        }, nothing, &["d"], &[]),
        #[cfg(unix)]
        ("an ignored link to an empty folder", file, |d| {
            folder(d);
            let away = d.ancestors().find(|a| a.join("data").is_dir()).unwrap().join("data/away");
            fs::create_dir_all(&away).unwrap();
            std::os::unix::fs::symlink(&away, d.join("d/x.log")).unwrap();
        }, nothing, &["d/x.log"], &[]),
        ("a file whose name the first rules ignore", |d| { write(d, ".gitignore", "/d\n"); write(d, "d/f", "f\n") }, |d| {
            fs::remove_dir_all(d.join("d")).unwrap();
            write(d, ".gitignore", "");
            write(d, "d", "v2\n");
        }, nothing, &[], &[]),
        ("files checkpoints hold", file, folder, nothing, &[], &[]),
        ("an empty ignored folder", file, |d| { folder(d); fs::create_dir(d.join("d/deps")).unwrap() }, nothing, &[], &[]),
        ("a file the turn stopped ignoring", file, |d| { folder(d); write(d, "d/x.log", "own\n"); fs::write(d.join(".gitignore"), "deps/\n").unwrap() }, nothing, &[], &[]),
        ("an ignored file in a folder's place", |d| write(d, "own/f", "f\n"), |d| { fs::remove_dir_all(d.join("own")).unwrap(); write(d, "own", "own\n") }, nothing, &["own"], &[]),
        ("a file made where the undo puts a folder", nothing, |d| write(d, "n/f", "f\n"), |d| write(d, "n", "own\n"), &[], &["n"]),
    ];
    let mut wrong = Vec::new();
    let some = ["an ignored file", "a repository", "files checkpoints hold", "a file made where the undo puts a folder"];
    for (sub, later) in [(false, false), (true, false), (false, true)] {
        for (what, begin, turn, hand, rewind_names, undo_names) in cases.iter().filter(|c| !(sub || later) || some.contains(&c.0)) {
            let case = format!("{what}, in a subfolder {sub}, a turn later {later}");
            let root = workdir("rewind-unheld");
            let top = root.join("top");
            let dir = if sub { top.join("sub") } else { top.clone() };
            fs::create_dir_all(&dir).unwrap();
            git(&top, &["init", "-q"]);
            fs::write(dir.join(".gitignore"), "*.log\ndeps/\nown\n!own/\n").unwrap();
            begin(&dir);
            git(&top, &["add", "-A", "-f"]);
            git(&top, &["commit", "-q", "-m", "init"]);
            let sessions = open(&root.join("data").join("sessions"));
            let id = sessions.create(new(&dir, "hi")).unwrap().id;
            settled(&sessions, &id).await;
            let first = lying(&dir);
            turn(&dir);
            if later {
                sessions.send(&id, "two".into(), Vec::new(), false).unwrap();
                settled(&sessions, &id).await;
                // A rewind to the files as they are, so that there is an undo point to lose.
                sessions.rewind(&id, Some(2)).await.unwrap();
            }
            let mut turned = lying(&dir);
            for (turn, names) in [(Some(1), rewind_names), (None, undo_names)] {
                if turn.is_none() {
                    hand(&dir);
                }
                let (before, offer) = (lying(&dir), offered(&sessions, &id, &top));
                let mut done = sessions.rewind(&id, turn).await;
                if !names.is_empty() {
                    if !(blocked(&done, names) && lying(&dir) == before && offered(&sessions, &id, &top) == offer) {
                        wrong.push(format!("{case}: {turn:?} {done:?} left {:?}, {:?} for {offer:?}", lying(&dir), offered(&sessions, &id, &top)));
                    }
                    for name in *names {
                        fs::rename(dir.join(name), root.join("aside")).unwrap();
                        turned.retain(|p, _| turn.is_none() || p != name && !p.starts_with(&format!("{name}/")));
                    }
                    done = sessions.rewind(&id, turn).await;
                }
                let want = if turn.is_some() { &first } else { &turned };
                if done.is_err() || lying(&dir) != *want {
                    wrong.push(format!("{case}: {turn:?} {done:?} left {:?}, not {want:?}", lying(&dir)));
                    break;
                }
            }
            sessions.delete(&id).await.unwrap();
            fs::remove_dir_all(&root).unwrap();
        }
    }
    assert!(wrong.is_empty(), "{} wrong: {wrong:#?}", wrong.len());
}

/// I21 (B740): when, after a rewind that failed part way, the user leaves new content where trying it again or undoing it would write or delete, that is refused, names it, moves no file and stays on offer, also where a checkpoint knows the name; once that is moved away it ends, and an undo brings back the files from before the first try.
#[cfg(unix)]
#[tokio::test]
async fn i21_a_part_way_rewind_spares_what_the_user_made_since() {
    use std::os::unix::fs::PermissionsExt;
    type Do = fn(&Path);
    fn put(dir: &Path, name: &str, text: &str) {
        if let Ok(meta) = fs::symlink_metadata(dir.join(name.split('/').next().unwrap())) {
            let top = dir.join(name.split('/').next().unwrap());
            if meta.is_dir() { fs::remove_dir_all(top).unwrap() } else { fs::remove_file(top).unwrap() }
        }
        fs::create_dir_all(dir.join(name).parent().unwrap()).unwrap();
        fs::write(dir.join(name), text).unwrap();
    }
    // What the turn begins with, what it does, what the user does half way, and what is named by another try and by an undo.
    type Case<'a> = (&'a str, Do, Do, Do, &'a [&'a str], &'a [&'a str]);
    let cases: [Case; 7] = [
        ("nothing", |d| put(d, "d", "v1\n"), |d| put(d, "d/f", "f\n"), |_| {}, &[], &[]),
        ("a new ignored folder", |d| put(d, "d", "v1\n"), |d| put(d, "d/f", "f\n"), |d| put(d, "d/deps/own", "own\n"), &["d"], &[]),
        ("an ignored file of a name the undo point has", |d| put(d, "d", "v1\n"), |d| { put(d, "d/x.log", "old\n"); fs::write(d.join(".gitignore"), "data/\n").unwrap() }, |d| put(d, "d/x.log", "NEW\n"), &["d"], &["d/x.log"]),
        ("a file of a name the checkpoint has", |d| put(d, "d/f", "base\n"), |d| put(d, "d", "turned\n"), |d| put(d, "d/f", "NEW\n"), &["d/f"], &["d"]),
        ("a file both have", |d| put(d, "d", "v1\n"), |d| put(d, "d", "v2\n"), |d| put(d, "d", "NEW\n"), &["d"], &["d"]),
        ("a file the turn deleted", |d| put(d, "gone", "v1\n"), |d| fs::remove_file(d.join("gone")).unwrap(), |d| put(d, "gone", "NEW\n"), &["gone"], &["gone"]),
        ("a file the turn made", |_| {}, |d| put(d, "made", "v2\n"), |d| put(d, "made", "NEW\n"), &["made"], &["made"]),
    ];
    let mut wrong = Vec::new();
    for (what, begin, turn, hand, again, back) in cases {
        for (again, names) in [(Some(2), again), (None, back)] {
            let case = format!("{what}, {}", if again.is_some() { "tried again" } else { "undone" });
            let root = workdir("rewind-part-way");
            let (sessions, id) = repo(&root).await;
            fs::write(root.join(".gitignore"), "deps/\ndata/\n*.log\n").unwrap();
            begin(&root);
            fs::create_dir(root.join("sub")).unwrap();
            fs::write(root.join("sub/b"), "v1\n").unwrap();
            git(&root, &["add", "-A"]);
            git(&root, &["commit", "-q", "-m", "more"]);
            sessions.send(&id, "two".into(), Vec::new(), false).unwrap();
            settled(&sessions, &id).await;
            let shown = || {
                let mut files = lying(&root);
                files.retain(|p, _| !p.starts_with("data/"));
                files
            };
            let first = shown();
            turn(&root);
            fs::write(root.join("sub/b"), "v2\n").unwrap();
            let turned = shown();
            let mode = |mode| fs::set_permissions(root.join("sub"), fs::Permissions::from_mode(mode)).unwrap();
            mode(0o555);
            let held = fs::write(root.join("sub/probe"), "").is_err();
            let failed = if held { sessions.rewind(&id, Some(2)).await } else { Ok(()) };
            mode(0o755);
            if !held {
                println!("the folder takes writes whatever its mode, as for root; nothing tried");
                sessions.delete(&id).await.unwrap();
                fs::remove_dir_all(&root).unwrap();
                return;
            }
            let offer = offered(&sessions, &id, &root);
            assert!(failed.is_err() && (offer.0, offer.1) == (Some(2), true), "{case}: not part way: {failed:?}, {offer:?}");
            hand(&root);
            let left = shown();
            let mut done = sessions.rewind(&id, again).await;
            if !names.is_empty() {
                if !blocked(&done, names) || shown() != left || offered(&sessions, &id, &root) != offer {
                    wrong.push(format!("{case}: {done:?} left {:?}", shown()));
                    sessions.delete(&id).await.unwrap();
                    fs::remove_dir_all(&root).unwrap();
                    continue;
                }
                for name in names {
                    fs::rename(root.join(name), root.join("data/aside")).unwrap();
                }
                done = sessions.rewind(&id, again).await;
            }
            if again.is_some() && done.is_ok() {
                if shown() != first {
                    wrong.push(format!("{case}: the rewind left {:?}, not {first:?}", shown()));
                }
                done = sessions.rewind(&id, None).await;
            }
            // An undo that puts the turn's folder back leaves the user's beside it.
            let mut end = shown();
            let own: Vec<_> = left.iter().filter(|(p, _)| names.is_empty() && p.starts_with("d/deps/")).collect();
            if own.iter().any(|(p, t)| end.remove(*p).as_ref() != Some(*t)) {
                wrong.push(format!("{case}: the user's {own:?} are not left in {end:?}"));
            }
            if done.is_err() || end != turned {
                wrong.push(format!("{case}: {done:?} left {:?}, not {turned:?}", shown()));
            }
            sessions.delete(&id).await.unwrap();
            fs::remove_dir_all(&root).unwrap();
        }
    }
    assert!(wrong.is_empty(), "{} wrong: {wrong:#?}", wrong.len());
}

/// I21 (B742, B743): an undo right after its rewind is not refused for a .gitignore the root rules ignore, which the rewind took away, nor, with core.filemode off, for a file made one to run before the turn; what the user put or changed there since still refuses it, is named and stays.
#[test]
fn i21_an_untouched_undo_is_not_taken_for_a_change() {
    type Hand = fn(&Path);
    #[cfg(unix)]
    fn run(at: &Path, mode: u32) {
        fs::set_permissions(at, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
    }
    fn rules(dir: &Path) {
        fs::write(dir.join(".gitignore"), "").unwrap();
        fs::write(dir.join("sub/.gitignore"), "*.tmp\n").unwrap();
    }
    type Case = (&'static str, &'static [&'static str], bool, Hand, Hand, &'static [&'static str]);
    // How the repository is set, whether the checkpoint has sub/.gitignore, the turn, what the user does after its rewind and what the undo names.
    let mut cases: Vec<Case> = vec![
        ("rules", &[], false, rules, |_| {}, &[]),
        ("rules, others put there", &[], false, rules, |d| fs::write(d.join("sub/.gitignore"), "own").unwrap(), &["sub/.gitignore"]),
        ("rules, the same put there", &[], false, rules, |d| fs::write(d.join("sub/.gitignore"), "*.tmp\n").unwrap(), &[]),
        ("rules held", &[], true, rules, |_| {}, &[]),
        ("rules held, then deleted", &[], true, rules, |d| fs::remove_file(d.join("sub/.gitignore")).unwrap(), &["sub/.gitignore"]),
    ];
    #[cfg(unix)]
    {
        let off: &[&str] = &["config", "core.filemode", "false"];
        let edit: Hand = |d| fs::write(d.join("a.txt"), "2").unwrap();
        cases.extend([
            ("modes off", off, false, edit, (|_| {}) as Hand, &[] as &[&str]),
            ("modes off, a mode changed", off, false, edit, |d| run(&d.join("a.txt"), 0o755), &[]),
            ("modes off, edited", off, false, edit, |d| fs::write(d.join("f"), "own").unwrap(), &["f"]),
            ("modes off, a file with the link's text", off, false, edit, |d| {
                fs::remove_file(d.join("ln")).unwrap();
                fs::write(d.join("ln"), "a.txt").unwrap();
            }, &["ln"]),
            ("modes on", &["config", "core.filemode", "true"], false, edit, |d| run(&d.join("f"), 0o644), &["f"]),
            ("modes unset", &["config", "--unset", "core.filemode"], false, edit, |d| run(&d.join("f"), 0o644), &["f"]),
        ]);
    }
    for folder in ["", "in"] {
        for (what, set, has, turn, hand, names) in &cases {
            let case = format!("{what}, folder {folder:?}");
            let root = plain(&workdir("rewind-calm"));
            let (top, home) = (root.join("top"), root.join("home"));
            let dir = if folder.is_empty() { top.clone() } else { top.join(folder) };
            fs::create_dir_all(dir.join("sub")).unwrap();
            fs::create_dir(&home).unwrap();
            git(&top, &["init", "-q"]);
            for (name, text) in [(".gitignore", "/sub/.gitignore\n"), ("sub/keep", "keep"), ("a.txt", "1"), ("f", "f")] {
                fs::write(dir.join(name), text).unwrap();
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink("a.txt", dir.join("ln")).unwrap();
            if *has {
                fs::write(dir.join("sub/.gitignore"), "*.old\n").unwrap();
                git(&top, &["add", "-f", &dir.join("sub/.gitignore").display().to_string()]);
            }
            git(&top, &["add", "-A"]);
            git(&top, &["commit", "-q", "-m", "init"]);
            if !set.is_empty() {
                git(&top, set);
            }
            #[cfg(unix)]
            if !set.is_empty() {
                run(&dir.join("f"), 0o755);
            }
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            spot.take("1").unwrap();
            turn(&dir);
            let turned = lying(&dir);
            assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
            hand(&dir);
            let left = lying(&dir);
            let undo = spot.undo(true).map(|(partly, _)| partly);
            if names.is_empty() {
                assert!(matches!(undo, Ok(None)), "{case}: {:?}", undo.err());
                assert_eq!(lying(&dir), turned, "{case}");
            } else {
                assert!(matches!(&undo, Err(FilesError::Changed(p)) if p == names), "{case}: {:?}", undo.err());
                assert_eq!(lying(&dir), left, "{case}");
            }
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

/// I21 (B737): when a turn made a folder a file of its name, or a file a folder, and was rewound, an undo brings its files back; when something there changed since the rewind, the undo is refused, names it and moves no file.
#[test]
fn i21_an_undo_tells_a_swapped_folder_from_a_changed_one() {
    type Hand = fn(&Path);
    let write = |path: PathBuf, text: &str| {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    };
    let as_file = |dir: &Path| write(dir.join("d"), "file");
    let as_folder = |dir: &Path| {
        write(dir.join("d/f"), "f");
        write(dir.join("d/in/g"), "g");
    };
    let clear = |dir: &Path| match dir.join("d").is_dir() {
        true => fs::remove_dir_all(dir.join("d")).unwrap(),
        false => fs::remove_file(dir.join("d")).unwrap(),
    };
    // Whether the turn began with the folder, what is done after its rewind, and what the undo names.
    let cases: [(bool, &str, Hand, &[&str]); 15] = [
        (true, "nothing", |_| {}, &[]),
        (true, "a file edited", |d| fs::write(d.join("d/in/g"), "hand").unwrap(), &["d/in/g"]),
        (true, "a file deleted", |d| fs::remove_file(d.join("d/f")).unwrap(), &["d/f"]),
        (true, "a file added", |d| fs::write(d.join("d/new"), "hand").unwrap(), &["d"]),
        (true, "a file added deeper", |d| fs::write(d.join("d/in/new"), "hand").unwrap(), &["d"]),
        (true, "an ignored file added", |d| fs::write(d.join("d/x.log"), "hand").unwrap(), &["d"]),
        (true, "a folder added", |d| fs::create_dir(d.join("d/empty")).unwrap(), &[]),
        (true, "the folder deleted", |d| fs::remove_dir_all(d.join("d")).unwrap(), &["d/f", "d/in/g"]),
        (true, "the folder emptied", |d| {
            fs::remove_dir_all(d.join("d")).unwrap();
            fs::create_dir(d.join("d")).unwrap();
        }, &["d/f", "d/in/g"]),
        (true, "another file in its place", |d| {
            fs::remove_dir_all(d.join("d")).unwrap();
            fs::write(d.join("d"), "hand").unwrap();
        }, &["d", "d/f", "d/in/g"]),
        (false, "nothing", |_| {}, &[]),
        (false, "the file edited", |d| fs::write(d.join("d"), "hand").unwrap(), &["d"]),
        (false, "the file deleted", |d| fs::remove_file(d.join("d")).unwrap(), &["d"]),
        (false, "a new folder in its place", |d| {
            fs::remove_file(d.join("d")).unwrap();
            fs::create_dir(d.join("d")).unwrap();
            fs::write(d.join("d/new"), "hand").unwrap();
        }, &["d"]),
        (false, "a folder with one of the turn's names", |d| {
            fs::remove_file(d.join("d")).unwrap();
            fs::create_dir(d.join("d")).unwrap();
            fs::write(d.join("d/f"), "hand").unwrap();
        }, &["d"]),
    ];
    for folder in ["", "sub"] {
        for (began, what, hand, names) in &cases {
            let case = format!("folder {folder:?}, began as a folder {began}, {what}");
            let root = plain(&workdir("props-swap"));
            let (top, home) = (root.join("top"), root.join("home"));
            let dir = if folder.is_empty() { top.clone() } else { top.join(folder) };
            fs::create_dir_all(&dir).unwrap();
            fs::create_dir(&home).unwrap();
            git(&top, &["init", "-q"]);
            fs::write(top.join(".gitignore"), "*.log\n").unwrap();
            if *began { as_folder(&dir) } else { as_file(&dir) }
            git(&top, &["add", "-A"]);
            git(&top, &["commit", "-q", "-m", "init"]);
            let spot = Spot { dir: &dir, home: &home, session: "s", exclude: None };
            spot.take("1").unwrap();
            let first = lying(&dir);
            clear(&dir);
            if *began { as_file(&dir) } else { as_folder(&dir) }
            let turned = lying(&dir);
            assert!(spot.rewind("1", false).unwrap().is_none(), "{case}");
            assert_eq!(lying(&dir), first, "{case}: the rewind");
            hand(&dir);
            let left = lying(&dir);
            let undo = spot.undo(true);
            if names.is_empty() {
                assert!(matches!(undo, Ok((None, _))), "{case}: {:?}", undo.err());
                assert_eq!(lying(&dir), turned, "{case}");
            } else {
                assert!(matches!(&undo, Err(FilesError::Changed(p)) if p == names), "{case}: {:?}", undo.err());
                assert_eq!(lying(&dir), left, "{case}");
                // An undo that does not look for changes, as after a rewind that failed part way, still deletes no file of the user's own.
                let forced = spot.undo(false);
                let after = lying(&dir);
                assert!(matches!(forced, Ok((None, _)) | Err(FilesError::WouldDelete(_))), "{case}, unchecked: {:?}", forced.err());
                let mut own = left.iter().filter(|(p, t)| first.get(*p) != Some(t) && turned.get(*p) != Some(t));
                assert!(own.all(|(p, t)| after.get(p) == Some(t)), "{case}, unchecked: {:?} left {after:?}", forced.err());
            }
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

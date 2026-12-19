mod common;

use std::fs;

use common::workdir;
use ely::protocol::GitAction;

/// With git, a folder under a .git that is no repository lists under every .gitignore above it; with no git on PATH, a session folder gets no diff base and still lists its files (files.tree and files.find), and one created with a base lists them too; inside a repository only its own .gitignore files apply and its exclude file is checked; its diffs, checkpoints and session.git answer no_git.
#[test]
fn without_git_installed_the_folder_still_lists() {
    let dir = workdir("no-git");
    let dir = std::path::PathBuf::from(dir.to_str().unwrap().trim_start_matches(r"\\?\"));
    let names = |entries: Vec<ely::protocol::FileEntry>| entries.into_iter().map(|e| e.path).collect::<Vec<_>>();
    unsafe { std::env::set_var("GIT_CEILING_DIRECTORIES", &dir) };
    fs::create_dir_all(dir.join("p/.git")).unwrap();
    fs::create_dir_all(dir.join("p/app")).unwrap();
    fs::write(dir.join("p/app/a.txt"), "a\n").unwrap();
    fs::write(dir.join("p/app/x.log"), "x\n").unwrap();
    fs::write(dir.join(".gitignore"), "*.log\n").unwrap();
    assert_eq!(names(ely::files::tree(&dir.join("p/app"), None, None).unwrap()), ["a.txt"], "a .git that is no repository does not make git rules apply");
    fs::remove_dir_all(dir.join("p")).unwrap();
    fs::remove_file(dir.join(".gitignore")).unwrap();
    unsafe { std::env::set_var("PATH", "") };
    fs::create_dir(dir.join("src")).unwrap();
    fs::write(dir.join("src/a.txt"), "a\n").unwrap();
    fs::write(dir.join("b.txt"), "b\n").unwrap();
    assert_eq!(ely::files::base(&dir).unwrap(), None);
    assert_eq!(names(ely::files::tree(&dir, None, None).unwrap()), ["b.txt", "src"]);
    assert_eq!(names(ely::files::tree(&dir, None, Some("src")).unwrap()), ["src/a.txt"]);
    assert_eq!(names(ely::files::find(&dir, None, "s").unwrap().entries), ["src", "src/a.txt"], "a folder's name before a path holding it");
    let base = Some("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    assert_eq!(names(ely::files::tree(&dir, base, None).unwrap()), ["b.txt", "src"], "a session created with git lists its files once git is gone");
    assert_eq!(names(ely::files::find(&dir, base, "txt").unwrap().entries), ["b.txt", "src/a.txt"]);
    assert!(matches!(ely::files::diff(&dir, base), Err(ely::files::FilesError::NoGit)));
    let spot = ely::checkpoint::Spot { dir: &dir, home: &dir, session: "s", exclude: None };
    assert!(matches!(spot.diff(1, 2), Err(ely::files::FilesError::NoGit)), "a turn diff");
    assert!(matches!(spot.take("1"), Err(ely::files::FilesError::NoGit)), "a checkpoint");
    for action in [GitAction::Status, GitAction::Push { branch: "main".into() }, GitAction::Commit { message: "m".into(), branch: "main".into() }] {
        assert!(matches!(ely::git::run(&dir, None, action.clone()), Err(ely::files::FilesError::NoGit)), "{action:?}");
    }
    fs::create_dir_all(dir.join("child/.git/info")).unwrap();
    fs::write(dir.join("child/.git/info/exclude"), "").unwrap();
    fs::write(dir.join("child/c.txt"), "c\n").unwrap();
    assert_eq!(names(ely::files::tree(&dir, None, Some("child")).unwrap()), ["child/c.txt"], "a cloned folder inside lists without git");
    assert!(names(ely::files::find(&dir, None, "c.txt").unwrap().entries).contains(&"child/c.txt".to_owned()));
    fs::create_dir_all(dir.join("up/repo/.git")).unwrap();
    fs::create_dir_all(dir.join("up/repo/app")).unwrap();
    fs::write(dir.join("up/.gitignore"), "*.log\n").unwrap();
    fs::write(dir.join("up/repo/app/x.log"), "x\n").unwrap();
    let app = dir.join("up/repo/app");
    assert_eq!(names(ely::files::tree(&app, None, None).unwrap()), ["x.log"], "a .gitignore above the repository does not apply inside it without git");
    assert_eq!(names(ely::files::find(&app, None, "x").unwrap().entries), ["x.log"]);
    let exclude = dir.join("up/repo/.git/info/exclude");
    fs::create_dir_all(&exclude).unwrap();
    let r = ely::files::tree(&app, None, None);
    assert!(matches!(&r, Err(ely::files::FilesError::Io(e)) if e.contains("not a regular file")), "the repository's exclude file is checked from inside it: {r:?}");
    #[cfg(unix)]
    {
        fs::remove_dir(&exclude).unwrap();
        let made = std::process::Command::new("/usr/bin/mkfifo").arg(&exclude).output().unwrap();
        assert!(made.status.success(), "mkfifo: {}", String::from_utf8_lossy(&made.stderr));
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || tx.send(ely::files::tree(&app, None, None).map(|_| ())).unwrap());
        let r = rx.recv_timeout(std::time::Duration::from_secs(20)).expect("the walker blocked on a FIFO exclude file");
        assert!(matches!(&r, Err(ely::files::FilesError::Io(e)) if e.contains("not a regular file")), "{r:?}");
    }
    fs::remove_dir_all(&dir).unwrap();
}

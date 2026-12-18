mod common;

use std::fs;

use common::workdir;
use ely::protocol::GitAction;

/// With no git on PATH, a session folder gets no diff base and still lists its files (files.tree and files.find), and one created with a base lists them too; its diffs, checkpoints and session.git answer no_git.
#[test]
fn without_git_installed_the_folder_still_lists() {
    unsafe { std::env::set_var("PATH", "") };
    let dir = workdir("no-git");
    fs::create_dir(dir.join("src")).unwrap();
    fs::write(dir.join("src/a.txt"), "a\n").unwrap();
    fs::write(dir.join("b.txt"), "b\n").unwrap();
    let dir = std::path::PathBuf::from(dir.to_str().unwrap().trim_start_matches(r"\\?\"));
    assert_eq!(ely::files::base(&dir).unwrap(), None);
    let names = |entries: Vec<ely::protocol::FileEntry>| entries.into_iter().map(|e| e.path).collect::<Vec<_>>();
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
    fs::remove_dir_all(&dir).unwrap();
}

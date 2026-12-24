//! `dirs.list`: the folders of this machine a new session can be bound to.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use tracing::warn;

use crate::home;
use crate::protocol::{Dir, Dirs, ErrorKind, Failure, fail};
use crate::server::{ENVELOPE, PAGE_BYTES};
use crate::session::canonical;

/// The subfolders of `path` (none: the home folder; "" on Windows: the drives), links followed; a folder whose subfolders cannot be read or sent lists none.
pub fn list(path: Option<&str>) -> Result<Dirs, Failure> {
    let asked = match path {
        None => home::home().map_err(|e| fail(ErrorKind::Io, format!("{e:#}")))?,
        #[cfg(windows)]
        Some("") => return drives().map(|dirs| Dirs { path: String::new(), parent: None, dirs, unlisted: None }),
        Some(p) if Path::new(p).is_absolute() => PathBuf::from(p),
        Some(p) => return Err(fail(ErrorKind::BadRequest, format!("{p:?} is not an absolute path"))),
    };
    let dir = canonical(&asked).map_err(|e| reach_fail(&asked, &e))?;
    if !fs::metadata(&dir).map_err(|e| reach_fail(&dir, &e))?.is_dir() {
        return Err(fail(ErrorKind::NotDir, format!("{} is not a directory", dir.display())));
    }
    let parent = match dir.parent() {
        Some(p) => Some(text(p)?),
        None if cfg!(windows) => Some(String::new()),
        None => None,
    };
    let (dirs, unlisted) = rows(subfolders(&dir));
    capped(Dirs { path: text(&dir)?, parent, dirs, unlisted })
}

/// The rows of a listing and why they are missing, when its subfolders could not be read.
fn rows(found: Result<Vec<Dir>, Failure>) -> (Vec<Dir>, Option<ErrorKind>) {
    match found {
        Ok(dirs) => (dirs, None),
        Err(e) => {
            warn!(kind = ?e.kind, message = %e.message, "folder listed without its subfolders");
            (Vec::new(), Some(e.kind))
        }
    }
}

/// The subfolders of `dir`, sorted by name without case.
fn subfolders(dir: &Path) -> Result<Vec<Dir>, Failure> {
    let mut dirs = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| io_fail(dir, &e))? {
        let entry = entry.map_err(|e| io_fail(dir, &e))?;
        if !is_dir(&entry) {
            continue;
        }
        match entry.file_name().into_string() {
            Ok(name) => dirs.push(Dir { path: text(&dir.join(&name))?, name }),
            Err(name) => warn!(dir = %dir.display(), ?name, "folder name is not UTF-8; not listed"),
        }
    }
    dirs.sort_by_cached_key(|d| (d.name.to_lowercase(), d.name.clone()));
    Ok(dirs)
}

/// Drops the subfolders of a listing whose reply would pass the frame cap, as the whole reply would fail otherwise.
fn capped(mut listed: Dirs) -> Result<Dirs, Failure> {
    let bytes = serde_json::to_vec(&listed).map_err(|e| fail(ErrorKind::Io, format!("dirs.list reply for {}: {e}", listed.path)))?.len();
    if bytes + ENVELOPE > PAGE_BYTES {
        warn!(path = %listed.path, count = listed.dirs.len(), bytes, limit = PAGE_BYTES, "too many subfolders for one reply; listed without them");
        listed.dirs = Vec::new();
        listed.unlisted = Some(ErrorKind::TooLarge);
    }
    Ok(listed)
}

/// Whether `entry` is a folder, through a link; an entry that cannot be checked is logged and left out.
fn is_dir(entry: &fs::DirEntry) -> bool {
    let checked = entry.file_type().and_then(|t| if t.is_symlink() { fs::metadata(entry.path()).map(|m| m.is_dir()) } else { Ok(t.is_dir()) });
    checked.unwrap_or_else(|e| {
        if e.kind() != io::ErrorKind::NotFound {
            warn!(path = %entry.path().display(), error = %e, "cannot tell whether this is a folder; not listed");
        }
        false
    })
}

#[cfg(windows)]
fn drives() -> Result<Vec<Dir>, Failure> {
    // SAFETY: GetLogicalDrives takes no arguments and only returns a bit mask.
    let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
    if mask == 0 {
        return Err(fail(ErrorKind::Io, format!("GetLogicalDrives: {}", io::Error::last_os_error())));
    }
    Ok((0..26u8).filter(|i| mask & (1 << i) != 0).map(|i| char::from(b'A' + i)).map(|l| Dir { name: format!("{l}:"), path: format!("{l}:\\") }).collect())
}

fn text(path: &Path) -> Result<String, Failure> {
    path.to_str().map(str::to_owned).ok_or_else(|| fail(ErrorKind::Io, format!("{} is not UTF-8", path.display())))
}

/// A path that is missing or runs through a file is `not_dir`; any other failure to reach it is `io`.
fn reach_fail(path: &Path, e: &io::Error) -> Failure {
    match e.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => fail(ErrorKind::NotDir, format!("{}: {e}", path.display())),
        _ => io_fail(path, e),
    }
}

fn io_fail(path: &Path, e: &io::Error) -> Failure {
    fail(ErrorKind::Io, format!("{}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(d: &Dirs) -> Vec<&str> {
        d.dirs.iter().map(|d| d.name.as_str()).collect()
    }

    /// T156: a UNC or device path is refused before Core opens anything on the network.
    #[cfg(windows)]
    #[test]
    fn network_paths_are_refused() {
        for p in [r"\\server\share", "//server/share", r"\\?\UNC\server\share", r"\\.\pipe\ely"] {
            let e = list(Some(p)).unwrap_err();
            assert!(e.message.contains("network or device path"), "{p}: {e:?}");
        }
    }

    #[test]
    fn no_path_lists_the_home_folder() {
        let home = canonical(&home::home().unwrap()).unwrap();
        let listed = list(None).unwrap();
        assert_eq!(listed.path, home.to_str().unwrap());
        assert!(listed.dirs.iter().all(|d| Path::new(&d.path).parent() == Some(home.as_path()) && Path::new(&d.path).is_dir()), "{listed:?}");
    }

    #[test]
    fn lists_only_folders_dot_folders_included_sorted_without_case() {
        let root = canonical(&crate::repo_tmp("dirs-sorted")).unwrap();
        for d in ["b", "C", "A", ".hidden", "a2"] {
            fs::create_dir(root.join(d)).unwrap();
        }
        fs::write(root.join("c.txt"), "file").unwrap();
        let listed = list(Some(root.to_str().unwrap())).unwrap();
        assert_eq!(names(&listed), [".hidden", "A", "a2", "b", "C"]);
        assert_eq!(listed.dirs[1].path, root.join("A").to_str().unwrap());
        assert_eq!(listed.parent.as_deref(), root.parent().and_then(Path::to_str));
        assert_eq!(listed.unlisted, None);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_listing_over_the_frame_cap_keeps_its_folder_without_subfolders() {
        let listed = |count: usize| Dirs {
            path: "/big".into(),
            parent: Some("/".into()),
            dirs: (0..count).map(|i| Dir { name: format!("{i:0>200}"), path: format!("/big/{i:0>200}") }).collect(),
            unlisted: None,
        };
        assert_eq!(capped(listed(100)).unwrap(), listed(100));
        // The longest listing whose reply still fits: one folder more does not.
        let full = capped(listed(9822)).unwrap();
        assert_eq!(full, listed(9822));
        let reply = crate::protocol::Frame::Reply { id: u64::MAX, reply: crate::protocol::Reply::DirsList(full) };
        assert!(serde_json::to_vec(&reply).unwrap().len() <= PAGE_BYTES);
        assert_eq!(capped(listed(9823)).unwrap().unlisted, Some(ErrorKind::TooLarge));
        let big = capped(listed(20_000)).unwrap();
        assert_eq!((big.path.as_str(), big.parent.as_deref(), big.dirs.len(), big.unlisted), ("/big", Some("/"), 0, Some(ErrorKind::TooLarge)));
    }

    #[test]
    fn subfolders_that_cannot_be_read_leave_no_rows_and_say_why() {
        let dir = Dir { name: "a".into(), path: "/x/a".into() };
        assert_eq!(rows(Ok(vec![dir.clone()])), (vec![dir], None));
        assert_eq!(rows(Err(fail(ErrorKind::Io, "/x: Permission denied".into()))), (Vec::new(), Some(ErrorKind::Io)));
    }

    #[cfg(unix)]
    #[test]
    fn links_to_folders_are_listed_and_broken_links_are_not() {
        let root = crate::repo_tmp("dirs-links");
        fs::create_dir(root.join("real")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
        std::os::unix::fs::symlink(root.join("gone"), root.join("broken")).unwrap();
        assert_eq!(names(&list(Some(root.to_str().unwrap())).unwrap()), ["link", "real"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn folders_with_names_that_are_not_utf8_are_left_out() {
        use std::os::unix::ffi::OsStrExt;
        let root = crate::repo_tmp("dirs-bytes");
        fs::create_dir(root.join(std::ffi::OsStr::from_bytes(b"bad\xff"))).unwrap();
        fs::create_dir(root.join("good")).unwrap();
        assert_eq!(names(&list(Some(root.to_str().unwrap())).unwrap()), ["good"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_root_folder_has_no_parent() {
        assert_eq!(list(Some("/")).unwrap().parent, None);
    }

    #[cfg(windows)]
    #[test]
    fn an_empty_path_lists_the_drives_above_each_drive_root() {
        let drives = list(Some("")).unwrap();
        assert_eq!((drives.path.as_str(), drives.parent.as_deref()), ("", None));
        let system = std::env::var("SystemDrive").unwrap();
        assert!(drives.dirs.iter().any(|d| d.name == system && d.path == format!("{system}\\")), "{drives:?}");
        assert_eq!(list(Some(&format!("{system}\\"))).unwrap().parent.as_deref(), Some(""));
    }

    #[test]
    fn each_bad_path_fails_with_its_kind() {
        let root = crate::repo_tmp("dirs-errors");
        let file = root.join("f.txt");
        fs::write(&file, "file").unwrap();
        let kind = |p: &Path| list(Some(p.to_str().unwrap())).unwrap_err().kind;
        assert_eq!(kind(Path::new("relative/path")), ErrorKind::BadRequest);
        for p in [root.join("missing"), file.clone(), file.join(""), file.join("child")] {
            assert_eq!(kind(&p), ErrorKind::NotDir, "{p:?}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("loop-b"), root.join("loop-a")).unwrap();
            std::os::unix::fs::symlink(root.join("loop-a"), root.join("loop-b")).unwrap();
            assert_eq!(kind(&root.join("loop-a")), ErrorKind::Io);
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Entry {
        Folder,
        File,
        FolderLink,
        FileLink,
        Broken,
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 48, failure_persistence: None, ..Default::default() })]

        /// I35: the rows are exactly the folders, links to folders included, each at canonical(path)/name, sorted by name without case, with the parent folder, and the reply fits the frame.
        #[test]
        fn i35_rows_are_the_folders_sorted_without_case(entries in proptest::collection::btree_map(
            proptest::sample::select(vec!["a", "B", "c", ".h", "d e", "ü", "x1", "Zz", "_"]),
            proptest::sample::select(vec![Entry::Folder, Entry::File, Entry::FolderLink, Entry::FileLink, Entry::Broken]),
            0..9,
        )) {
            let root = canonical(&crate::repo_tmp("prop-dirs")).unwrap();
            let (dir, target) = (root.join("dir"), root.join("target"));
            fs::create_dir_all(&dir).unwrap();
            fs::create_dir_all(&target).unwrap();
            fs::write(root.join("file"), "x").unwrap();
            let mut want = Vec::new();
            for (name, kind) in &entries {
                let at = dir.join(name);
                match kind {
                    Entry::Folder => fs::create_dir(&at).unwrap(),
                    #[cfg(unix)]
                    Entry::FolderLink => std::os::unix::fs::symlink(&target, &at).unwrap(),
                    #[cfg(unix)]
                    Entry::FileLink => std::os::unix::fs::symlink(root.join("file"), &at).unwrap(),
                    #[cfg(unix)]
                    Entry::Broken => std::os::unix::fs::symlink(root.join("gone"), &at).unwrap(),
                    #[cfg(windows)]
                    Entry::FolderLink => {
                        let made = crate::start::output(std::process::Command::new("cmd").arg("/c").arg("mklink").arg("/J").arg(&at).arg(&target)).unwrap();
                        assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stderr));
                    }
                    #[cfg(windows)]
                    Entry::FileLink | Entry::Broken => fs::write(&at, "x").unwrap(),
                    Entry::File => fs::write(&at, "x").unwrap(),
                }
                let folder = matches!(kind, Entry::Folder | Entry::FolderLink);
                if folder {
                    want.push(name.to_string());
                }
            }
            want.sort_by_key(|n| (n.to_lowercase(), n.clone()));
            let listed = list(Some(dir.to_str().unwrap()));
            fs::remove_dir_all(&root).unwrap();
            let listed = listed.unwrap();
            proptest::prop_assert_eq!(names(&listed), want.iter().map(String::as_str).collect::<Vec<_>>());
            proptest::prop_assert_eq!(&listed.path, dir.to_str().unwrap());
            proptest::prop_assert_eq!(listed.parent.as_deref(), root.to_str());
            for d in &listed.dirs {
                let path = dir.join(&d.name);
                proptest::prop_assert_eq!(Some(d.path.as_str()), path.to_str());
            }
            proptest::prop_assert_eq!(listed.unlisted, None);
            proptest::prop_assert!(serde_json::to_vec(&listed).unwrap().len() + ENVELOPE <= PAGE_BYTES);
        }
    }
}

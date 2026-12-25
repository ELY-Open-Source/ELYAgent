//! I23: which folders the bounded walk opens, watched through inotify; Linux only.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};

use super::tree::listing;

/// Tells which of the folders given to it are opened while it lives.
struct Watch {
    fd: libc::c_int,
    dirs: HashMap<libc::c_int, PathBuf>,
}

impl Watch {
    fn new(dirs: &[PathBuf]) -> Self {
        // SAFETY: plain system calls on a descriptor this value owns and on NUL-terminated paths.
        unsafe {
            let fd = libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC);
            assert!(fd >= 0, "{}", std::io::Error::last_os_error());
            let watched = dirs.iter().map(|dir| {
                let path = CString::new(dir.as_os_str().as_bytes()).unwrap();
                let wd = libc::inotify_add_watch(fd, path.as_ptr(), libc::IN_OPEN | libc::IN_ONLYDIR);
                assert!(wd >= 0, "{}: {}", dir.display(), std::io::Error::last_os_error());
                (wd, dir.clone())
            });
            Self { fd, dirs: watched.collect() }
        }
    }

    /// How often each watched folder was opened so far, which is exact below another watched one, whose own event keeps two opens apart; an event with a name is about something in the folder, not the folder.
    fn opened(&self) -> BTreeMap<PathBuf, usize> {
        let (mut seen, mut buf) = (BTreeMap::new(), vec![0u8; 64 << 10]);
        loop {
            // SAFETY: the buffer is as long as said.
            let n = unsafe { libc::read(self.fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                let e = std::io::Error::last_os_error();
                assert!(n < 0 && e.kind() == std::io::ErrorKind::WouldBlock, "read of the watch: {n}, {e}");
                return seen;
            }
            let mut at = 0;
            while at < n as usize {
                let field = |k: usize| u32::from_ne_bytes(buf[at + 4 * k..at + 4 * k + 4].try_into().unwrap());
                let (wd, mask, len) = (field(0) as i32, field(1), field(3) as usize);
                assert_eq!(mask & libc::IN_Q_OVERFLOW, 0, "events were lost");
                if len == 0 && mask & libc::IN_OPEN != 0 {
                    *seen.entry(self.dirs[&wd].clone()).or_default() += 1;
                }
                at += 16 + len;
            }
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        // SAFETY: closes the descriptor this value owns, once.
        unsafe { libc::close(self.fd) };
    }
}

/// What a folder of the tree holds.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Holds {
    Nothing,
    File,
    Folder,
    IgnoreFile,
    /// A folder named .gitignore, which no walk can read as one, yet which blocks none.
    IgnoreFolder,
    /// A FIFO named .gitignore, which would block a walk that opened it.
    IgnoreFifo,
}

/// Fills one folder of `root` for each of `folders`, in the order the system lists them, which is the walk's and on ext4 not that of their names.
fn make(root: &Path, folders: &[Holds]) -> Vec<PathBuf> {
    let mut dirs = vec![root.to_owned()];
    (0..folders.len()).for_each(|n| std::fs::create_dir(root.join(format!("d{n:02}"))).unwrap());
    let listed: Vec<PathBuf> = std::fs::read_dir(root).unwrap().map(|e| e.unwrap().path()).collect();
    for (dir, holds) in listed.into_iter().zip(folders) {
        dirs.push(dir.clone());
        let ignore = dir.join(".gitignore");
        match holds {
            Holds::Nothing => {}
            Holds::File => std::fs::write(dir.join("f"), "").unwrap(),
            Holds::Folder => {
                std::fs::create_dir(dir.join("e")).unwrap();
                dirs.push(dir.join("e"));
            }
            Holds::IgnoreFile => std::fs::write(&ignore, "x\n").unwrap(),
            Holds::IgnoreFolder => std::fs::create_dir(&ignore).unwrap(),
            Holds::IgnoreFifo => {
                let path = CString::new(ignore.as_os_str().as_bytes()).unwrap();
                // SAFETY: a system call on a NUL-terminated path.
                assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0, "{}", std::io::Error::last_os_error());
            }
        }
    }
    dirs
}

/// I23 (B604, B612): a walk stopped at its limit opens at most one folder it does not list, also when that folder's .gitignore is a folder; only a FIFO as ignore file lets it open another.
#[test]
fn i23_a_walk_past_its_limit_opens_no_more_folders() {
    let root = crate::repo_tmp("files-walk-opens");
    let mut n = 0;
    // Tells whether the walk stopped, with more than five folders left, and whether the tree had a FIFO.
    let mut check = |folders: Vec<Holds>, cap: usize| {
        let mut met = [false; 3];
        n += 1;
        let dir = root.join(n.to_string());
        std::fs::create_dir(&dir).unwrap();
        let dirs = make(&dir, &folders);
        let watch = Watch::new(&dirs);
        let got = listing(&dir, None, cap);
        let opened = watch.opened();
        drop(watch);
        let fifos = folders.iter().filter(|h| **h == Holds::IgnoreFifo).count();
        // A walk that reaches a broken ignore file within its limit fails; only one that stopped tells of its stop.
        if let Ok((entries, true)) = &got {
            let listed: BTreeSet<PathBuf> = entries.iter().filter(|e| e.dir).map(|e| dir.join(&e.path)).chain([dir.clone()]).collect();
            let more: Vec<_> = opened.keys().filter(|d| !listed.contains(*d)).collect();
            assert!(more.len() <= 1 + fifos, "{folders:?}, limit {cap}: also opened {more:?}");
            met = [true, dirs.len() > listed.len() + fifos + 5, fifos > 0];
        }
        assert!(opened.contains_key(&dir), "{folders:?}, limit {cap}: not even the root was seen opened");
        std::fs::remove_dir_all(&dir).unwrap();
        met
    };
    for holds in [Holds::Nothing, Holds::File, Holds::Folder, Holds::IgnoreFile, Holds::IgnoreFolder] {
        for cap in [0, 1, 3] {
            // The folders within the limit are plain, so the walk gets to it.
            let met = check((0..30).map(|k| if k < cap { Holds::Nothing } else { holds }).collect(), cap);
            assert_eq!(met, [true, true, false], "{holds:?}, limit {cap}: the walk did not stop with folders left");
        }
    }
    let holds = prop::sample::select(vec![Holds::Nothing, Holds::File, Holds::Folder, Holds::IgnoreFile, Holds::IgnoreFolder, Holds::IgnoreFifo]);
    let mut runner = TestRunner::new(Config { cases: 200, failure_persistence: None, ..Config::default() });
    let (check, met) = (std::cell::RefCell::new(check), std::cell::RefCell::new([0; 3]));
    runner.run(&(prop::collection::vec(holds, 0..24), 0usize..12), |(folders, cap)| {
        let case = (check.borrow_mut())(folders, cap);
        met.borrow_mut().iter_mut().zip(case).for_each(|(n, m)| *n += usize::from(m));
        Ok(())
    }).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    let met = met.into_inner();
    println!("random walks that stopped {}, with more than five folders left {}, past a FIFO in the tree {}", met[0], met[1], met[2]);
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
}

/// I23: a walk within its limit opens each folder below the root once, whether it holds nothing, a file, a folder or an ignore file; with a diff base git opens them too, which is not counted here.
#[test]
fn i23_a_walk_within_its_limit_opens_each_folder_once() {
    let root = crate::repo_tmp("files-walk-once");
    let dirs = make(&root, &[Holds::Nothing, Holds::File, Holds::Folder, Holds::IgnoreFile].repeat(5));
    let watch = Watch::new(&dirs);
    let got = listing(&root, None, 1000);
    let opened = watch.opened();
    std::fs::remove_dir_all(&root).unwrap();
    assert!(matches!(got, Ok((_, false))), "{got:?}");
    let wrong: Vec<_> = dirs[1..].iter().map(|d| (d, opened.get(d))).filter(|(_, n)| *n != Some(&1)).collect();
    assert!(dirs.len() == 26 && wrong.is_empty(), "{} folders, opened other than once: {wrong:?}", dirs.len());
}

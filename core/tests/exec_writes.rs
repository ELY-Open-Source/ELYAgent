//! I72: how tests put executables in place while other threads start processes; Linux, where running a file that some process still holds open for writing fails with ETXTBSY.
#![cfg(target_os = "linux")]

mod common;

use std::fs;
use std::io::{ErrorKind, PipeWriter, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// A start of `true` stopped between its fork and its exec, where it holds every file this process had open; dropped, also by a panic, it goes on and ends.
struct Start {
    go: PipeWriter,
    thread: Option<JoinHandle<()>>,
}

impl Start {
    fn new() -> Self {
        let ((mut forked, tell), (wait, go)) = (std::io::pipe().unwrap(), std::io::pipe().unwrap());
        let thread = std::thread::spawn(move || {
            let (told, on) = (tell.as_raw_fd(), wait.as_raw_fd());
            let mut cmd = Command::new("true");
            // SAFETY: write and read are async-signal-safe, on descriptors that stay open until the start is over.
            unsafe {
                cmd.pre_exec(move || {
                    let mut byte = [0u8];
                    libc::write(told, byte.as_ptr().cast(), 1);
                    libc::read(on, byte.as_mut_ptr().cast(), 1);
                    Ok(())
                });
            }
            assert!(cmd.status().unwrap().success());
            drop((tell, wait));
        });
        forked.read_exact(&mut [0]).unwrap();
        Self { go, thread: Some(thread) }
    }
}

impl Drop for Start {
    fn drop(&mut self) {
        let ended = self.go.write_all(&[0]).is_ok() && self.thread.take().unwrap().join().is_ok();
        assert!(ended || std::thread::panicking(), "the stopped start failed");
    }
}

/// The descriptors of this process that can write to the file at `path`.
fn write_handles(path: &Path) -> Vec<i32> {
    let file = fs::metadata(path).unwrap();
    let open = fs::read_dir("/proc/self/fd").unwrap().map(|e| e.unwrap());
    // One closed since it was listed, as the listing's own is, has no target to read.
    let same = open.filter(|e| fs::metadata(e.path()).is_ok_and(|m| (m.dev(), m.ino()) == (file.dev(), file.ino())));
    let fds = same.map(|e| e.file_name().to_str().unwrap().parse().unwrap());
    // SAFETY: a plain query of a descriptor's flags.
    fds.filter(|fd| unsafe { libc::fcntl(*fd, libc::F_GETFL) } & libc::O_ACCMODE != libc::O_RDONLY).collect()
}

/// This process's write handles of a file while `put` is part way through writing `body` to it: a FIFO, which holds less than `body` until it is read.
fn held_while(root: &Path, name: &str, body: &[u8], put: impl FnOnce(&Path) + Send) -> Vec<i32> {
    let at = root.join(name);
    assert!(Command::new("mkfifo").arg(&at).status().unwrap().success());
    std::thread::scope(|threads| {
        // Dropped by a panic too, which ends the writer.
        let mut reader = fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(&at).unwrap();
        let writing = threads.spawn(|| put(&at));
        let (start, mut got, mut chunk) = (Instant::now(), Vec::new(), [0u8; 4096]);
        let mut held = None;
        while got.len() < body.len() {
            assert!(start.elapsed() < Duration::from_secs(60), "{name}: {} of {} bytes came", got.len(), body.len());
            match reader.read(&mut chunk) {
                Ok(n) if n > 0 => {
                    got.extend_from_slice(&chunk[..n]);
                    held.get_or_insert_with(|| write_handles(&at));
                }
                Err(e) if e.kind() != ErrorKind::WouldBlock => panic!("{name}: {e}"),
                _ => std::thread::sleep(Duration::from_millis(1)),
            }
        }
        writing.join().unwrap();
        assert!(got == body, "{name}: other bytes came");
        held.unwrap()
    })
}

/// I72 (B368): while `write_exec` or `copy_exec` writes a file, the test process has no write handle of it; one it has, a process it starts meanwhile inherits, and the file is refused as busy.
#[test]
fn i72_the_test_process_holds_no_executable_it_has_written() {
    let root = common::workdir("exec-writes");
    // More than a FIFO holds, so that no writer is through before it is looked at.
    let body = format!("#!/bin/sh\nexit 0\n#{}\n", "x".repeat(4 << 20));
    let source = root.join("source");
    common::write_exec(&source, &body);
    assert!(Command::new(&source).status().unwrap().success());
    let write = held_while(&root, "write_exec", body.as_bytes(), |at| common::write_exec(at, &body));
    let copy = held_while(&root, "copy_exec", body.as_bytes(), |at| common::copy_exec(&source, at));
    let own = held_while(&root, "own", body.as_bytes(), |at| fs::write(at, &body).unwrap());
    assert_eq!((write, copy, own.len()), (Vec::new(), Vec::new(), 1));

    let at = root.join("busy");
    let mut file = fs::File::create(&at).unwrap();
    file.write_all(b"#!/bin/sh\nexit 0\n").unwrap();
    file.set_permissions(fs::Permissions::from_mode(0o755)).unwrap();
    let start = Start::new();
    drop(file);
    let refused = Command::new(&at).status().map_err(|e| e.kind());
    drop(start);
    assert_eq!(refused.unwrap_err(), ErrorKind::ExecutableFileBusy);
    assert!(Command::new(&at).status().unwrap().success(), "it runs once the start is over");
    fs::remove_dir_all(&root).unwrap();
}

//! How Core starts processes, and what a process it starts could hold open for as long as it lives, as macOS closes what is opened to children only just after:
//! - a child's pipes, whose other end waits for their end: made under `alone`;
//! - a connection Core accepts: taken under `alone`;
//! - the socket Core listens on: made before any process starts, see `up::serve`;
//! - connections Core makes: left as they are, since every wait on them has a limit.
//!
//! Clippy refuses any other start in this crate; that of an agent is inside the ACP library, where only `tests/start_races.rs` watches it.

use std::io;
use std::process::{Child, Command, Output, Stdio};

/// Runs `start`, which makes a process with its pipes or accepts a connection, with no other such call meanwhile on macOS. All of them wait for it, so it must not wait for anything itself.
pub fn alone<T>(start: impl FnOnce() -> T) -> T {
    #[cfg(target_os = "macos")]
    static STARTS: std::sync::Mutex<()> = std::sync::Mutex::new(());
    #[cfg(target_os = "macos")]
    let _alone = crate::lock(&STARTS);
    start()
}

#[allow(clippy::disallowed_methods)]
pub fn spawn(cmd: &mut Command) -> io::Result<Child> {
    alone(|| cmd.spawn())
}

#[allow(clippy::disallowed_methods)]
pub fn spawn_async(cmd: &mut tokio::process::Command) -> io::Result<tokio::process::Child> {
    alone(|| cmd.spawn())
}

/// Runs `cmd` to its end and gives what it wrote; its stdin is the caller's to set.
pub fn output(cmd: &mut Command) -> io::Result<Output> {
    spawn(cmd.stdout(Stdio::piped()).stderr(Stdio::piped()))?.wait_with_output()
}

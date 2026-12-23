//! Auto-starts the bundled `ely` Core service on desktop without a terminal or `.cmd` wrapper.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use desktop::{ensure_started, realign};

/// What `ensure_started` found: no bundled Core, `core.lock` or `realign.lock` taken by another process (a Core, `ely link` signing in offline, another app instance), or a Core it started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    None,
    Held,
    Spawned,
}

/// Whether `realign` found the Core current, found it stale but busy, or restarted it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Realign {
    Current,
    Busy,
    Restarted,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn ensure_started() -> Result<Start, String> {
    Ok(Start::None)
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn realign() -> Result<Realign, String> {
    Ok(Realign::Current)
}

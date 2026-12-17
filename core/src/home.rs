use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Context;

use crate::text;

pub fn home() -> anyhow::Result<PathBuf> {
    std::env::home_dir().context(text::ERR_NO_HOME)
}

pub fn data_dir(home: &Path) -> PathBuf {
    home.join(".config").join("ely")
}

/// Writes `core.json`: the port and token, and this Core's version and executable, which the desktop app compares with its own bundled Core.
pub fn write_core_file(dir: &Path, port: u16, token: &str) -> anyhow::Result<PathBuf> {
    let path = dir.join("core.json");
    let exe = std::env::current_exe().inspect_err(|e| tracing::warn!(error = %e, "core.json written without the executable path"));
    let body = serde_json::json!({ "port": port, "token": token, "version": env!("CARGO_PKG_VERSION"), "exe": exe.ok() }).to_string();
    write_file(&path, body.as_bytes()).with_context(|| text::ERR_TOKEN.replace("{path}", &path.display().to_string()))?;
    Ok(path)
}

/// Writes an owner-only temporary file unique to this call, then renames it over `path`.
pub fn write_file(path: &Path, body: &[u8]) -> std::io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let tmp = PathBuf::from(tmp);
    let clean = |_: &std::io::Error| match fs::remove_file(&tmp) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => tracing::warn!(path = %tmp.display(), error = %e, "temporary file left after a failed write"),
        _ => {}
    };
    write_private(&tmp, body).inspect_err(clean)?;
    fs::rename(&tmp, path).inspect_err(clean)
}

fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::{ErrorKind, Write};
    match fs::remove_file(path) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(body)
}

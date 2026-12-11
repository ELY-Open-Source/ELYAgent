use std::fs;
use std::path::{Path, PathBuf};

use anyhow::Context;

use crate::text;

pub fn home() -> anyhow::Result<PathBuf> {
    std::env::home_dir().context(text::ERR_NO_HOME)
}

pub fn data_dir(home: &Path) -> PathBuf {
    home.join(".config").join("ely")
}

pub fn write_core_file(dir: &Path, port: u16, token: &str) -> anyhow::Result<PathBuf> {
    let path = dir.join("core.json");
    let tmp = dir.join("core.json.tmp");
    let body = serde_json::json!({ "port": port, "token": token }).to_string();
    let err = || text::ERR_TOKEN.replace("{path}", &path.display().to_string());
    write_private(&tmp, body.as_bytes()).with_context(err)?;
    fs::rename(&tmp, &path).with_context(err)?;
    Ok(path)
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

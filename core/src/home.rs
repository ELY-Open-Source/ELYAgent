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
    let body = serde_json::json!({ "port": port, "token": token, "version": env!("CARGO_PKG_VERSION"), "exe": exe_text(std::env::current_exe()) }).to_string();
    write_file(&path, body.as_bytes()).with_context(|| text::ERR_TOKEN.replace("{path}", &path.display().to_string()))?;
    Ok(path)
}

/// The executable path as core.json records it; null, with a warning, when it is unknown or not UTF-8.
fn exe_text(exe: std::io::Result<PathBuf>) -> Option<String> {
    let exe = exe.inspect_err(|e| tracing::warn!(error = %e, "core.json written without the executable path")).ok()?;
    exe.into_os_string().into_string().inspect_err(|p| tracing::warn!(path = ?p, "core.json written without the executable path: it is not UTF-8")).ok()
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    /// I36 (V48): an executable path that is not UTF-8 is recorded as null instead of panicking.
    #[test]
    fn an_executable_path_outside_utf8_is_recorded_as_null() {
        #[cfg(unix)]
        let odd = PathBuf::from(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(b"/opt/\xff/ely"));
        #[cfg(windows)]
        let odd = PathBuf::from(<std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0x43, 0x3a, 0x5c, 0xd800, 0x5c, 0x65]));
        assert_eq!(super::exe_text(Ok(odd)), None);
        assert_eq!(super::exe_text(Ok(PathBuf::from("/opt/ely/ely"))).as_deref(), Some("/opt/ely/ely"));
        assert_eq!(super::exe_text(Err(std::io::Error::other("gone"))), None);
    }

    proptest::proptest! {
        /// I36 (V48): any executable path is recorded as exactly its text when that is UTF-8, else as null, and core.json stays JSON.
        #[test]
        fn i36_the_executable_path_is_its_text_or_null(units in proptest::collection::vec(proptest::prop_oneof![0u16..0x80, 0xd800u16..0xe000, 0u16..=0xffff], 0..12)) {
            #[cfg(windows)]
            let (exe, text) = (<std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&units), String::from_utf16(&units).ok());
            #[cfg(unix)]
            let (exe, text) = {
                let bytes: Vec<u8> = units.iter().map(|u| (*u % 256) as u8).collect();
                (<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(&bytes).to_owned(), String::from_utf8(bytes).ok())
            };
            let got = super::exe_text(Ok(PathBuf::from(exe)));
            proptest::prop_assert_eq!(&got, &text);
            let body = serde_json::to_string(&serde_json::json!({"exe": got})).unwrap();
            let back: serde_json::Value = serde_json::from_str(&body).unwrap();
            proptest::prop_assert_eq!(back["exe"].as_str(), text.as_deref());
        }
    }
}

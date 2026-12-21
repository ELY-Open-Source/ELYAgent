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

/// Writes an owner-only temporary file unique to this call, syncs it, then renames it over `path` durably.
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
    replace(&tmp, path).inspect_err(clean)
}

/// Renames `from` over `to`; on Windows retries for up to a second while another program (a scanner, the indexer) briefly holds `to` open without delete sharing.
fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let start = std::time::Instant::now();
        let mut waited = 0u32;
        loop {
            match fs::rename(from, to) {
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && start.elapsed() < std::time::Duration::from_secs(1) => {
                    waited += 1;
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                done => {
                    if waited > 0 {
                        tracing::info!(path = %to.display(), retries = waited, ok = done.is_ok(), "a rename over a file held open was retried");
                    }
                    return done;
                }
            }
        }
    }
    #[cfg(not(windows))]
    fs::rename(from, to)
}

/// Renames `from` over `to`, then flushes the folder so the new name survives a crash.
fn replace(from: &Path, to: &Path) -> std::io::Result<()> {
    let step = |what: &str, e: std::io::Error| std::io::Error::new(e.kind(), format!("{what} {}: {e}", to.display()));
    rename(from, to).map_err(|e| step("rename over", e))?;
    let dir = to.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(options.write(true), windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS);
    options.open(dir).and_then(|d| d.sync_all()).map_err(|e| step("flush the folder of", e))
}

#[cfg(windows)]
fn wide(path: &Path) -> Vec<u16> {
    std::os::windows::ffi::OsStrExt::encode_wide(path.as_os_str()).chain([0]).collect()
}

/// Replaces the file's inherited DACL with one granting only the current user, as 0600 does on Unix.
#[cfg(windows)]
fn owner_only(path: &Path) -> std::io::Result<()> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        AddAccessAllowedAce, GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor, SetFileSecurityW, SetSecurityDescriptorDacl, TokenUser, ACL_REVISION, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, SECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    let mut user = [0u64; 64];
    let mut acl = [0u64; 64];
    let mut sd = SECURITY_DESCRIPTOR::default();
    let psd = (&raw mut sd).cast();
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut len = 0;
        let read = GetTokenInformation(token, TokenUser, user.as_mut_ptr().cast(), size_of_val(&user) as u32, &mut len);
        let error = std::io::Error::last_os_error();
        CloseHandle(token);
        if read == 0 {
            return Err(error);
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if InitializeAcl(acl.as_mut_ptr().cast(), size_of_val(&acl) as u32, ACL_REVISION) == 0
            || AddAccessAllowedAce(acl.as_mut_ptr().cast(), ACL_REVISION, FILE_ALL_ACCESS, sid) == 0
            || InitializeSecurityDescriptor(psd, 1) == 0
            || SetSecurityDescriptorDacl(psd, 1, acl.as_ptr().cast(), 0) == 0
            || SetFileSecurityW(wide(path).as_ptr(), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, psd) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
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
    let mut file = options.open(path)?;
    #[cfg(windows)]
    owner_only(path)?;
    file.write_all(body)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    /// T156: on Windows a written file grants access to the current user alone, nothing inherited.
    #[cfg(windows)]
    #[test]
    fn a_written_file_grants_only_the_current_user() {
        let dir = crate::repo_tmp("home-acl");
        let path = dir.join("token.json");
        super::write_file(&path, b"{}").unwrap();
        super::write_file(&path, b"{\"x\":1}").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"x\":1}");
        let run = |cmd: &str, args: &[&str]| String::from_utf8(std::process::Command::new(cmd).args(args).output().unwrap().stdout).unwrap();
        let user = run("whoami", &[]).trim().to_lowercase();
        let acl = run("icacls", &[path.to_str().unwrap()]).to_lowercase();
        let aces: Vec<&str> = acl.lines().filter(|l| l.contains(":(")).collect();
        assert_eq!(aces.len(), 1, "{acl}");
        assert!(aces[0].contains(&format!("{user}:(f)")), "{acl}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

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

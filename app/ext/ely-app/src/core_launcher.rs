//! Auto-starts the bundled `ely` Core service on desktop without a terminal or `.cmd` wrapper.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::path::{Path, PathBuf};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::process::{Command, Stdio};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const CORE_NAME: &str = if cfg!(windows) { "ely.exe" } else { "ely" };

/// Ensures the bundled `ely` Core daemon is running; returns `true` if already live or launched, `false` if no bundled binary exists.
pub fn ensure_started() -> Result<bool, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(false)
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        ensure_started_desktop()
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn ensure_started_desktop() -> Result<bool, String> {
    let Some(bin) = find_core_binary() else {
        return Ok(false);
    };
    if is_core_listening() {
        return Ok(true);
    }
    spawn_detached(&bin)?;
    Ok(true)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn find_core_binary() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let stem = exe.file_stem()?.to_string_lossy();
    // Skip auto-launching inside the `nsh` CLI/test runner so headless tests control Core explicitly.
    if stem.eq_ignore_ascii_case("nsh") {
        return None;
    }
    let self_canon = std::fs::canonicalize(&exe).ok();
    let mut candidates = Vec::new();
    if let Some(raw) = std::env::var_os("ELY_CORE_BIN")
        && !raw.is_empty()
    {
        candidates.push(PathBuf::from(raw));
    } else if let Some(dir) = exe.parent() {
        candidates.extend(candidate_paths(dir));
    }
    for candidate in candidates {
        if !candidate.is_file() {
            continue;
        }
        // Guard against case-insensitive filesystems resolving `ely` to the GUI `Ely` executable itself.
        if self_canon.is_some() && std::fs::canonicalize(&candidate).ok() == self_canon {
            continue;
        }
        return Some(candidate);
    }
    None
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn candidate_paths(exe_dir: &Path) -> Vec<PathBuf> {
    #[allow(unused_mut)]
    let mut out = vec![exe_dir.join("core").join(CORE_NAME)];
    #[cfg(target_os = "macos")]
    {
        out.push(exe_dir.join("../Helpers").join(CORE_NAME));
        out.push(exe_dir.join("../Resources").join(CORE_NAME));
    }
    #[cfg(target_os = "linux")]
    {
        out.push(exe_dir.join("../lib/ely").join(CORE_NAME));
    }
    out
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn is_core_listening() -> bool {
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    use std::time::{Duration, Instant};

    let Some(home) = home_dir() else { return false };
    let path = home.join(".config").join("ely").join("core.json");
    let Ok(body) = std::fs::read_to_string(path) else { return false };
    let Some((port, token)) = extract_core_info(&body) else { return false };
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    if stream.set_read_timeout(Some(Duration::from_millis(250))).is_err()
        || stream.set_write_timeout(Some(Duration::from_millis(250))).is_err()
    {
        return false;
    }
    // Verify the listener authenticates and responds with Ely Core's local machine directory JSON within a bounded deadline.
    let req = format!(
        "GET /api/machines HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let deadline = Instant::now() + Duration::from_millis(400);
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 512];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || stream.set_read_timeout(Some(remaining)).is_err() {
            return false;
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if is_ely_machines_response(&buf) {
                    return true;
                }
                if buf.len() >= 4096 {
                    break;
                }
            }
            Err(_) => return false,
        }
    }
    is_ely_machines_response(&buf)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn is_ely_machines_response(bytes: &[u8]) -> bool {
    if !(bytes.starts_with(b"HTTP/1.1 200") || bytes.starts_with(b"HTTP/1.0 200")) {
        return false;
    }
    let Ok(text) = std::str::from_utf8(bytes) else { return false };
    let Some((_, body)) = text.split_once("\r\n\r\n") else { return false };
    let trimmed = body.trim();
    trimmed.starts_with('[') && (trimmed.contains("\"id\":\"local\"") || trimmed.contains("\"id\": \"local\""))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn extract_core_info(json: &str) -> Option<(u16, String)> {
    let port = extract_port(json)?;
    let token = extract_token(json)?;
    Some((port, token))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn extract_port(json: &str) -> Option<u16> {
    let idx = json.find("\"port\"")?;
    let rest = &json[idx + 6..];
    let colon = rest.find(':')?;
    let digits: String = rest[colon + 1..].chars().skip_while(|c| c.is_ascii_whitespace()).take_while(|c| c.is_ascii_digit()).collect();
    let port: u16 = digits.parse().ok()?;
    (port > 0).then_some(port)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn extract_token(json: &str) -> Option<String> {
    let idx = json.find("\"token\"")?;
    let rest = &json[idx + 7..];
    let colon = rest.find(':')?;
    let after = rest[colon + 1..].trim_start();
    let after = after.strip_prefix('"')?;
    let end = after.find('"')?;
    let tok = &after[..end];
    (!tok.is_empty() && tok.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then(|| tok.to_owned())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn spawn_detached(bin: &Path) -> Result<(), String> {
    let mut cmd = Command::new(bin);
    cmd.arg("up").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }
    cmd.spawn().map_err(|e| format!("failed to start {}: {e}", bin.display()))?;
    Ok(())
}

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests {
    use super::*;

    #[test]
    fn extract_core_info_parses_port_and_token() {
        assert_eq!(extract_core_info(r#"{"port":45123,"token":"abc123"}"#), Some((45123, "abc123".into())));
        assert_eq!(extract_core_info("{\n  \"token\": \"deadbeef\",\n  \"port\" : 8080\n}"), Some((8080, "deadbeef".into())));
        assert_eq!(extract_core_info(r#"{"port":0,"token":"abc"}"#), None);
        assert_eq!(extract_core_info(r#"{"port":8080}"#), None);
        assert_eq!(extract_core_info(r#"{"port":8080,"token":"bad\r\n"}"#), None);
    }

    #[test]
    fn is_ely_machines_response_rejects_generic_http_200_services() {
        assert!(is_ely_machines_response(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n[{\"id\":\"local\",\"name\":\"PC\",\"online\":true}]"));
        assert!(!is_ely_machines_response(b"HTTP/1.1 200 OK\r\n\r\n<html>hello</html>"));
        assert!(!is_ely_machines_response(b"HTTP/1.1 200 OK\r\n\r\n[]"));
        assert!(!is_ely_machines_response(b"HTTP/1.1 401 Unauthorized\r\n\r\n[{\"id\":\"local\"}]"));
        assert!(!is_ely_machines_response(b"SSH-2.0-OpenSSH"));
    }

    #[test]
    fn candidate_paths_isolates_core_subdir_away_from_gui_binary() {
        let paths = candidate_paths(Path::new("/app/bin"));
        assert_eq!(paths[0], Path::new("/app/bin").join("core").join(CORE_NAME));
        assert!(!paths.contains(&Path::new("/app/bin").join(CORE_NAME)));
    }
}

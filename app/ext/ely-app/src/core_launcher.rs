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
    let Some(_turn) = realign_lock(false)? else {
        return Ok(true);
    };
    if is_core_listening() {
        return Ok(true);
    }
    spawn_detached(&bin)?;
    Ok(true)
}

/// The lock app instances take to start or replace Core one at a time; `None` when another instance holds it and `wait` is false.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn realign_lock(wait: bool) -> Result<Option<std::fs::File>, String> {
    let dir = home_dir().ok_or("no home directory")?.join(".config").join("ely");
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let path = dir.join("realign.lock");
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path).map_err(|e| format!("open {}: {e}", path.display()))?;
    if wait {
        file.lock().map_err(|e| format!("lock {}: {e}", path.display()))?;
        return Ok(Some(file));
    }
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(format!("lock {}: {e}", path.display())),
    }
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

    let Some(CoreFile { port, token, .. }) = read_core_file() else { return false };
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

/// What a running Core wrote in `core.json`.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, PartialEq)]
struct CoreFile {
    port: u16,
    token: String,
    version: Option<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn parse_core_file(json: &str) -> Option<CoreFile> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let port = u16::try_from(v["port"].as_u64()?).ok().filter(|p| *p > 0)?;
    let token = v["token"].as_str().filter(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))?;
    Some(CoreFile { port, token: token.to_owned(), version: v["version"].as_str().map(str::to_owned) })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn read_core_file() -> Option<CoreFile> {
    let body = std::fs::read_to_string(home_dir()?.join(".config").join("ely").join("core.json")).ok()?;
    parse_core_file(&body)
}

/// Whether `realign` found the Core current, found it stale but busy, or restarted it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Realign {
    Current,
    Busy,
    Restarted,
}

/// Replaces a running Core of another version, wherever it was installed, with the bundled Core; one app instance at a time, so the `core.json` read, the quit and the restart act on the same Core (a hand-started `ely up` in between is not guarded).
pub fn realign() -> Result<Realign, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(Realign::Current)
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::time::{Duration, Instant};
        let Some(bin) = find_core_binary() else { return Ok(Realign::Current) };
        let _turn = realign_lock(true)?;
        let Some(file) = read_core_file() else { return Ok(Realign::Current) };
        let bundled = bundled_version(&bin)?;
        if file.version.as_deref() == Some(bundled.as_str()) {
            return Ok(Realign::Current);
        }
        let lock = home_dir().ok_or("no home directory")?.join(".config").join("ely").join("core.lock");
        match request_quit(&file)? {
            Quit::Busy => return Ok(Realign::Busy),
            Quit::Asked => {}
            Quit::Unsupported => stop_holder(&lock)?,
        }
        let start = Instant::now();
        while !lock_free(&lock)? {
            if start.elapsed() > Duration::from_secs(15) {
                return Err(format!("Core still holds {} 15 s after /api/quit", lock.display()));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        spawn_detached(&bin)?;
        let start = Instant::now();
        let answers = |f: CoreFile| f.version.as_deref() == Some(bundled.as_str()) && std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, f.port)).is_ok();
        while !read_core_file().is_some_and(answers) {
            if start.elapsed() > Duration::from_secs(15) {
                return Err(format!("the bundled Core {} did not listen within 15 s of starting", bin.display()));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(Realign::Restarted)
    }
}

/// The bundled Core's version, as `ely --version` prints it (`ely 0.1.2`).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn bundled_version(bin: &Path) -> Result<String, String> {
    let mut cmd = Command::new(bin);
    cmd.arg("--version").stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().map_err(|e| format!("run {} --version: {e}", bin.display()))?;
    let text = String::from_utf8_lossy(&out.stdout);
    match parse_version(&text) {
        Some(v) if out.status.success() => Ok(v),
        _ => Err(format!("{} --version printed {:?} ({})", bin.display(), text.trim(), out.status)),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn parse_version(stdout: &str) -> Option<String> {
    stdout.trim().strip_prefix("ely ").filter(|v| !v.is_empty() && !v.contains(char::is_whitespace)).map(str::to_owned)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, PartialEq)]
enum Quit {
    Asked,
    Busy,
    Unsupported,
}

/// Sends `POST /api/quit`; `Busy` when Core refuses because a session or Worker runs, `Unsupported` when Core predates the route (0.1.1 and older).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn request_quit(file: &CoreFile) -> Result<Quit, String> {
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, TcpStream};
    use std::time::Duration;
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, file.port)).map_err(|e| format!("connect to Core: {e}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    let req = format!("POST /api/quit HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", file.port, file.token);
    stream.write_all(req.as_bytes()).map_err(|e| format!("send /api/quit: {e}"))?;
    let (mut head, mut n) = ([0u8; 12], 0);
    // Core may stop before its reply is flushed; the lock wait decides whether it stopped.
    while n < head.len() {
        match stream.read(&mut head[n..]) {
            Ok(0) | Err(_) => break,
            Ok(k) => n += k,
        }
    }
    quit_reply(&head[..n])
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn quit_reply(head: &[u8]) -> Result<Quit, String> {
    match head {
        b"HTTP/1.1 401" => Err("Core refused /api/quit: wrong token".into()),
        b"HTTP/1.1 409" => Ok(Quit::Busy),
        b"HTTP/1.1 404" | b"HTTP/1.1 405" => Ok(Quit::Unsupported),
        _ => Ok(Quit::Asked),
    }
}

/// Interrupts each process with `core.lock` open whose executable is `ely` and whose command ends in `up` (Ctrl-C stops it cleanly); `ely link` and other programs are left alone.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stop_holder(lock: &Path) -> Result<(), String> {
    for pid in holders(lock)? {
        let out = Command::new("ps").args(["-o", "args=", "-p", &pid.to_string()]).output().map_err(|e| format!("run ps: {e}"))?;
        let args = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        let exe = executable(pid)?;
        if exe.as_deref().and_then(Path::file_name).and_then(|n| n.to_str()) != Some(CORE_NAME) || !args.ends_with(" up") {
            eprintln!("ely-app: {} is open in process {pid} ({exe:?}: {args}), not an Ely Core; left running", lock.display());
            continue;
        }
        eprintln!("ely-app: interrupting Core {pid} ({args}), which has no /api/quit");
        let status = Command::new("kill").args(["-INT", &pid.to_string()]).status().map_err(|e| format!("run kill: {e}"))?;
        if !status.success() {
            return Err(format!("kill -INT {pid} failed ({status})"));
        }
    }
    Ok(())
}

/// The file a process runs; `None` when it has already exited.
#[cfg(target_os = "macos")]
fn executable(pid: u32) -> Result<Option<PathBuf>, String> {
    let out = Command::new("/usr/sbin/lsof").args(["-a", "-p", &pid.to_string(), "-d", "txt", "-Fn"]).output().map_err(|e| format!("run lsof: {e}"))?;
    Ok(String::from_utf8_lossy(&out.stdout).lines().find_map(|l| l.strip_prefix('n')).map(PathBuf::from))
}

/// The file a process runs, also after an update replaced it on disk; `None` when it has already exited.
#[cfg(target_os = "linux")]
fn executable(pid: u32) -> Result<Option<PathBuf>, String> {
    match std::fs::read_link(format!("/proc/{pid}/exe")) {
        Ok(p) => Ok(Some(p.to_str().and_then(|t| t.strip_suffix(" (deleted)")).map(PathBuf::from).unwrap_or(p))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read /proc/{pid}/exe: {e}")),
    }
}

#[cfg(windows)]
fn stop_holder(lock: &Path) -> Result<(), String> {
    Err(format!("the Core holding {} has no /api/quit; the installer stops Cores in its folder, others must be ended by hand", lock.display()))
}

/// Processes with `lock` open.
#[cfg(target_os = "macos")]
fn holders(lock: &Path) -> Result<Vec<u32>, String> {
    let out = Command::new("/usr/sbin/lsof").arg("-t").arg("--").arg(lock).output().map_err(|e| format!("run lsof: {e}"))?;
    if !out.status.success() && !out.stdout.is_empty() {
        return Err(format!("lsof {} failed ({})", lock.display(), out.status));
    }
    Ok(String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect())
}

/// Processes with `lock` open.
#[cfg(target_os = "linux")]
fn holders(lock: &Path) -> Result<Vec<u32>, String> {
    let lock = std::fs::canonicalize(lock).map_err(|e| format!("resolve {}: {e}", lock.display()))?;
    let procs = std::fs::read_dir("/proc").map_err(|e| format!("read /proc: {e}"))?;
    let mut out = Vec::new();
    for entry in procs.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else { continue };
        if fds.flatten().any(|fd| std::fs::read_link(fd.path()).ok().as_deref() == Some(lock.as_path())) {
            out.push(pid);
        }
    }
    Ok(out)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn lock_free(path: &Path) -> Result<bool, String> {
    let file = match std::fs::OpenOptions::new().read(true).write(true).open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(format!("open {}: {e}", path.display())),
    };
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(e)) => Err(format!("lock {}: {e}", path.display())),
    }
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
    fn parse_core_file_reads_port_token_and_version() {
        let file = parse_core_file(r#"{"port":45123,"token":"abc123","version":"0.1.2","exe":"C:\\Ely\\core\\ely.exe"}"#).unwrap();
        assert_eq!((file.port, file.token.as_str(), file.version.as_deref()), (45123, "abc123", Some("0.1.2")));
        let old = parse_core_file("{\n  \"token\": \"deadbeef\",\n  \"port\" : 8080\n}").unwrap();
        assert_eq!((old.port, old.version), (8080, None));
        assert_eq!(parse_core_file(r#"{"port":0,"token":"abc"}"#), None);
        assert_eq!(parse_core_file(r#"{"port":8080}"#), None);
        assert_eq!(parse_core_file(r#"{"port":8080,"token":"bad\r\n"}"#), None);
    }

    #[test]
    fn bundled_version_reads_ely_version_output() {
        assert_eq!(parse_version("ely 0.1.2\n"), Some("0.1.2".into()));
        assert_eq!(parse_version("ely \n"), None);
        assert_eq!(parse_version("error: unexpected argument"), None);
        assert!(bundled_version(Path::new("Cargo.toml")).is_err(), "not an executable");
    }

    #[test]
    fn request_quit_reads_busy_missing_route_and_wrong_token() {
        use std::io::{Read, Write};
        let reply = |status: &'static [&'static str]| {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (mut conn, _) = listener.accept().unwrap();
                let mut req = [0u8; 512];
                let n = conn.read(&mut req).unwrap();
                assert!(req[..n].starts_with(b"POST /api/quit "), "{}", String::from_utf8_lossy(&req[..n]));
                for part in status {
                    conn.write_all(part.as_bytes()).unwrap();
                    conn.flush().unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            });
            let got = request_quit(&CoreFile { port, token: "t".into(), version: None });
            server.join().unwrap();
            got
        };
        assert_eq!(reply(&["HTTP/1.1 204 No Content\r\n\r\n"]), Ok(Quit::Asked));
        assert_eq!(reply(&[]), Ok(Quit::Asked), "Core stopped before replying");
        assert_eq!(reply(&["HTTP/1.1 409 Conflict\r\n\r\n"]), Ok(Quit::Busy));
        assert_eq!(reply(&["HTTP/1.1 4", "09 Conflict\r\n\r\n"]), Ok(Quit::Busy), "a status line split across reads");
        assert_eq!(reply(&["HTTP/1.1 404 Not Found\r\n\r\n"]), Ok(Quit::Unsupported), "a Core from 0.1.1 or older");
        assert!(reply(&["HTTP/1.1 401 Unauthorized\r\n\r\n"]).is_err());
    }

    /// Run by `stop_holder_interrupts_only_ely_up` as a stand-in Core: holds `ELY_HOLD` open, writes `ELY_HOLD_READY`, waits to be interrupted.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    #[ignore]
    fn holder() {
        let Some(path) = std::env::var_os("ELY_HOLD") else { return };
        let _open = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::fs::write(std::env::var_os("ELY_HOLD_READY").unwrap(), b"").unwrap();
        std::thread::sleep(std::time::Duration::from_secs(30));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn stop_holder_interrupts_only_ely_up() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.tmp/ely-app-holder");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let lock = dir.join("core.lock");
        std::fs::write(&lock, b"").unwrap();
        let me = std::env::current_exe().unwrap();
        let hold = |name: &str, last: &[&str]| {
            let exe = dir.join(name);
            if !exe.exists() {
                std::fs::copy(&me, &exe).unwrap();
            }
            let ready = dir.join(format!("{name}-{}.ready", last.join("-").replace('/', "_")));
            let child = Command::new(&exe)
                .args(["core_launcher::tests::holder", "--exact", "--ignored", "--quiet"])
                .args(last)
                .env("ELY_HOLD", &lock)
                .env("ELY_HOLD_READY", &ready)
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            let start = std::time::Instant::now();
            while !ready.exists() {
                assert!(start.elapsed().as_secs() < 20, "{name} never held the lock");
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            child
        };
        let mut core = hold(CORE_NAME, &["up"]);
        let mut link = hold(CORE_NAME, &["link"]);
        let mut tail = hold("tail", &["/tmp/ely", "up"]);
        #[cfg(target_os = "linux")]
        {
            std::fs::copy(&me, dir.join("next")).unwrap();
            std::fs::rename(dir.join("next"), dir.join(CORE_NAME)).unwrap();
        }
        let mut others = [&mut link, &mut tail];
        stop_holder(&lock).unwrap();
        let status = core.wait().unwrap();
        assert!(!status.success(), "the interrupted Core exits: {status}");
        for other in others.iter_mut() {
            assert_eq!(other.try_wait().unwrap(), None, "a process that is not `ely … up` keeps running");
            other.kill().unwrap();
            other.wait().unwrap();
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn lock_free_until_another_handle_holds_it() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.tmp/ely-app-lock");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("core.lock");
        assert!(lock_free(&path).unwrap(), "missing lock file");
        let held = std::fs::File::create(&path).unwrap();
        held.lock().unwrap();
        assert!(!lock_free(&path).unwrap());
        drop(held);
        // A child forked by a parallel test keeps a copy of the descriptor until its exec fails and it exits.
        let start = std::time::Instant::now();
        while !lock_free(&path).unwrap() {
            assert!(start.elapsed() < std::time::Duration::from_secs(5), "lock still held 5 s after its handle closed");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        std::fs::remove_dir_all(&dir).unwrap();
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

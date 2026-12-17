use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use ely::text;

const ELY: &str = env!("CARGO_BIN_EXE_ely");

fn ely(home: &Path) -> Command {
    let mut cmd = Command::new(ELY);
    cmd.env("HOME", home).env("USERPROFILE", home).env("PATH", home).env("ELY_KEEP_PATH", "1");
    cmd
}

fn checked_home(name: &str) -> PathBuf {
    let repo = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap();
    let tmp = repo.join(".tmp");
    fs::create_dir_all(&tmp).unwrap();
    let tmp = fs::canonicalize(&tmp).unwrap();
    assert!(tmp.starts_with(&repo) && tmp != repo, ".tmp resolves outside the repo: {}", tmp.display());
    tmp.join(format!("test-home-{name}"))
}

fn fresh_home(name: &str) -> PathBuf {
    let home = checked_home(name);
    if fs::symlink_metadata(&home).is_ok() {
        fs::remove_dir_all(&home).unwrap();
    }
    fs::create_dir_all(&home).unwrap();
    home
}

fn remove_home(name: &str) {
    fs::remove_dir_all(checked_home(name)).unwrap();
}

struct Core(Child);

impl Drop for Core {
    fn drop(&mut self) {
        if let Err(e) = self.0.kill() {
            eprintln!("kill ely up: {e}");
        }
        if let Err(e) = self.0.wait() {
            eprintln!("wait ely up: {e}");
        }
    }
}

fn wait_core_file(path: &Path, core: &mut Core) -> serde_json::Value {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(20) {
        if let Some(status) = core.0.try_wait().unwrap() {
            panic!("ely up exited early: {status}");
        }
        if let Ok(body) = fs::read_to_string(path) {
            return serde_json::from_str(&body).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("core.json not written within 20 s");
}

fn lan_ip() -> Ipv4Addr {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).unwrap();
    match socket.local_addr().unwrap() {
        SocketAddr::V4(addr) if !addr.ip().is_loopback() => *addr.ip(),
        other => panic!("no non-loopback IPv4 address: {other}"),
    }
}

fn stderr(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}

#[test]
fn up_listens_on_loopback_with_token_logs_autostart_and_stops_on_quit() {
    let home = fresh_home("up");
    // Windows has no per-home Run key; a killed test process leaves the test path until the next real `ely up`.
    let _run_key = RunKeyGuard::save();
    let dir = home.join(".config/ely");
    plant_stale_files(&home);
    let mut core = Core(ely(&home).arg("up").stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
    let info = wait_core_file(&dir.join("core.json"), &mut core);
    let port = info["port"].as_u64().unwrap() as u16;
    let token = info["token"].as_str().unwrap();
    assert_eq!(token.len(), 64);
    assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(info["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(fs::canonicalize(info["exe"].as_str().unwrap()).unwrap(), fs::canonicalize(ELY).unwrap());

    let mut http = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).expect("loopback connect");
    write!(http, "GET /api/machines HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").unwrap();
    let mut response = String::new();
    http.read_to_string(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 200") && response.contains(r#""id":"local""#), "{response}");
    let lan = SocketAddr::from((lan_ip(), port));
    assert!(TcpStream::connect_timeout(&lan, Duration::from_secs(2)).is_err(), "reachable on {lan}");

    let second = ely(&home).arg("up").output().unwrap();
    assert!(!second.status.success());
    assert!(stderr(&second).contains(text::ERR_RUNNING), "{}", stderr(&second));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(dir.join("core.json")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    check_autostart(&home);

    let refused = post(port, "/api/quit", "wrong");
    assert!(refused.starts_with("HTTP/1.1 401"), "{refused}");
    std::thread::sleep(Duration::from_millis(300));
    assert!(core.0.try_wait().unwrap().is_none(), "a refused quit stopped Core");
    post(port, "/api/quit", token);
    let start = Instant::now();
    let status = loop {
        if let Some(status) = core.0.try_wait().unwrap() {
            break status;
        }
        assert!(start.elapsed() < Duration::from_secs(10), "Core still running 10 s after /api/quit");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success(), "{status}");
    drop(core);
    let mut log = String::new();
    for entry in fs::read_dir(dir.join("logs")).unwrap() {
        fs::File::open(entry.unwrap().path()).unwrap().read_to_string(&mut log).unwrap();
    }
    assert!(log.contains("listening"), "{log}");
    assert!(log.contains("stopping on /api/quit"), "{log}");
    assert!(log.contains("login autostart registered"), "{log}");
    assert!(log.contains("agent not installed agent=claude"), "{log}");
    assert!(!log.contains('\x1b'), "ANSI escape in log");
    remove_home("up");
}

fn post(port: u16, path: &str, token: &str) -> String {
    let mut http = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).expect("loopback connect");
    write!(http, "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
    let mut response = String::new();
    if let Err(e) = http.read_to_string(&mut response) {
        eprintln!("read {path} response: {e}");
    }
    response
}

#[cfg(target_os = "linux")]
fn plant_stale_files(home: &Path) {
    let wants = home.join(".config/systemd/user/default.target.wants");
    fs::create_dir_all(&wants).unwrap();
    std::os::unix::fs::symlink("../other.service", wants.join("ely.service")).unwrap();
}

#[cfg(not(target_os = "linux"))]
fn plant_stale_files(_home: &Path) {}

#[cfg(target_os = "linux")]
fn autostart_file(home: &Path) -> PathBuf {
    home.join(".config/systemd/user/ely.service")
}

#[cfg(target_os = "macos")]
fn autostart_file(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents/dev.ely.core.plist")
}

#[cfg(target_os = "linux")]
fn check_autostart(home: &Path) {
    let unit = fs::read_to_string(autostart_file(home)).unwrap();
    assert!(unit.contains(&format!("ExecStart=\"{ELY}\" up")), "{unit}");
    let link = fs::read_link(home.join(".config/systemd/user/default.target.wants/ely.service")).unwrap();
    assert_eq!(link, Path::new("../ely.service"));
}

#[cfg(target_os = "macos")]
fn check_autostart(home: &Path) {
    let plist = fs::read_to_string(autostart_file(home)).unwrap();
    assert!(plist.contains(&format!("<string>{ELY}</string><string>up</string>")), "{plist}");
    assert!(plist.contains("<key>RunAtLoad</key><true/>"), "{plist}");
}

#[cfg(unix)]
#[test]
fn up_refuses_autostart_file_that_is_a_link() {
    let home = fresh_home("masked");
    let file = autostart_file(&home);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink("/dev/null", &file).unwrap();
    let out = ely(&home).arg("up").output().unwrap();
    assert!(!out.status.success());
    let want = text::ERR_AUTOSTART.replace("{path}", &file.display().to_string());
    assert!(stderr(&out).contains(&want), "{}", stderr(&out));
    assert_eq!(fs::read_link(&file).unwrap(), Path::new("/dev/null"));
    remove_home("masked");
}

#[cfg(windows)]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(windows)]
fn run_key() -> winreg::RegKey {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
    winreg::RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN_KEY, KEY_ALL_ACCESS).unwrap()
}

#[cfg(windows)]
struct RunKeyGuard(Option<winreg::RegValue>);

#[cfg(windows)]
impl RunKeyGuard {
    fn save() -> Self {
        match run_key().get_raw_value("Ely") {
            Ok(value) => Self(Some(value)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self(None),
            Err(e) => panic!("read Run\\Ely: {e}"),
        }
    }
}

#[cfg(windows)]
impl Drop for RunKeyGuard {
    fn drop(&mut self) {
        let key = run_key();
        let restored = match &self.0 {
            Some(value) => key.set_raw_value("Ely", value),
            None => match key.delete_value("Ely") {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                other => other,
            },
        };
        if let Err(e) = restored {
            eprintln!("restore Run\\Ely failed: {e}");
        }
    }
}

#[cfg(unix)]
struct RunKeyGuard;

#[cfg(unix)]
impl RunKeyGuard {
    fn save() -> Self {
        Self
    }
}

#[cfg(windows)]
fn check_autostart(_home: &Path) {
    let value: String = run_key().get_value("Ely").unwrap();
    let exe = fs::canonicalize(ELY).unwrap();
    let exe = exe.to_str().unwrap().trim_start_matches(r"\\?\");
    assert_eq!(value, format!("conhost.exe --headless \"{exe}\" up"));
}

#[test]
fn unimplemented_commands_report_not_ready() {
    let home = fresh_home("not_ready");
    let out = ely(&home)
        .env("ELY_TAILNET_BIN", home.join("missing-tailnet"))
        .args(["link", "tailscale"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(stderr(&out).contains(text::ERR_TAILNET_MISSING), "{}", stderr(&out));
    let out = ely(&home).args(["link", "cloudflare", "https://hub.example", "ABCD1234"]).output().unwrap();
    assert!(!out.status.success());
    assert!(stderr(&out).contains(text::ERR_LINK_CODE), "{}", stderr(&out));
    for args in [["wait", "t1"], ["tasks", "TASKS.md"]] {
        let out = ely(&home).args(args).output().unwrap();
        assert!(!out.status.success());
        assert!(stderr(&out).contains(text::ERR_CORE_DOWN), "{}", stderr(&out));
    }
    let out = ely(&home).args(["check", "nosuch"]).output().unwrap();
    assert!(!out.status.success());
    assert!(stderr(&out).contains(&text::ERR_UNKNOWN_AGENT.replace("{agent}", "nosuch")), "{}", stderr(&out));
    remove_home("not_ready");
}

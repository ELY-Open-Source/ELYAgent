//! Experiment 9: libtailscale inside the phone app; joins the tailnet and dials the `ely-` machines.
use nsh_core::prelude::*;

#[native_module("exp9-tailnet")]
fn native(registry: &mut Registry) {
    registry.module::<Tailnet>();
}

/// The app's embedded tailnet node.
#[module]
pub struct Tailnet;

#[module]
impl Tailnet {
    /// Starts the node as `hostname` on `control` with `authkey`; resolves with its IPs and login name.
    pub async fn up(hostname: String, control: String, authkey: String) -> Result<String, String> {
        let dir = nsh_core::data_dir().ok_or("no app data directory")?.join("tailscale");
        blocking(move || node::up(&dir, &hostname, &control, &authkey)).await.map_err(|e| e.to_string())?
    }

    /// Online peers whose host name starts with `ely-`, each as `host ip`.
    pub async fn machines() -> Result<Vec<String>, String> {
        blocking(node::machines).await.map_err(|e| e.to_string())?
    }

    /// Dials `ip:7710` through the node; resolves with the machine's reply line.
    pub async fn probe(ip: String) -> Result<String, String> {
        blocking(move || node::probe(&ip)).await.map_err(|e| e.to_string())?
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
mod node {
    use std::ffi::{CStr, CString, c_char, c_int, c_void};
    use std::io::{BufRead, BufReader};
    use std::os::fd::FromRawFd;
    use std::os::unix::net::UnixStream;
    use std::path::Path;
    use std::sync::Mutex;
    use std::time::Duration;

    unsafe extern "C" {
        fn tailscale_new() -> c_int;
        fn tailscale_set_dir(sd: c_int, dir: *const c_char) -> c_int;
        fn tailscale_set_hostname(sd: c_int, hostname: *const c_char) -> c_int;
        fn tailscale_set_authkey(sd: c_int, authkey: *const c_char) -> c_int;
        fn tailscale_set_control_url(sd: c_int, url: *const c_char) -> c_int;
        fn tailscale_up(sd: c_int) -> c_int;
        fn tailscale_getips(sd: c_int, buf: *mut c_char, len: usize) -> c_int;
        fn tailscale_dial(sd: c_int, network: *const c_char, addr: *const c_char, conn: *mut c_int) -> c_int;
        fn tailscale_status_json(sd: c_int, out: *mut *mut c_char) -> c_int;
        fn tailscale_errmsg(sd: c_int, buf: *mut c_char, len: usize) -> c_int;
        fn free(p: *mut c_void);
    }

    #[cfg(target_os = "android")]
    unsafe extern "C" {
        fn tailscale_exp9_setenv(key: *const c_char, value: *const c_char) -> c_int;
    }

    static NODE: Mutex<Option<c_int>> = Mutex::new(None);

    fn cstr(s: &str) -> Result<CString, String> {
        CString::new(s).map_err(|e| format!("{s:?}: {e}"))
    }

    fn check(sd: c_int, what: &str, rc: c_int) -> Result<(), String> {
        if rc == 0 {
            return Ok(());
        }
        let mut buf = [0 as c_char; 1024];
        unsafe { tailscale_errmsg(sd, buf.as_mut_ptr(), buf.len()) };
        let msg = format!("{what}: {}", unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy());
        log::error!(target: "exp9", "{msg}");
        Err(msg)
    }

    fn current() -> Result<c_int, String> {
        NODE.lock().unwrap().ok_or_else(|| "node is not up".to_owned())
    }

    fn status() -> Result<serde_json::Value, String> {
        let sd = current()?;
        let mut out: *mut c_char = std::ptr::null_mut();
        check(sd, "status", unsafe { tailscale_status_json(sd, &mut out) })?;
        let json = unsafe { CStr::from_ptr(out) }.to_string_lossy().into_owned();
        unsafe { free(out.cast()) };
        serde_json::from_str(&json).map_err(|e| format!("status json: {e}"))
    }

    pub fn up(dir: &Path, hostname: &str, control: &str, authkey: &str) -> Result<String, String> {
        let mut node = NODE.lock().unwrap();
        let sd = match *node {
            Some(sd) => sd,
            None => {
                std::fs::create_dir_all(dir.join("logs")).map_err(|e| format!("create {}: {e}", dir.display()))?;
                #[cfg(target_os = "android")]
                if unsafe { tailscale_exp9_setenv(cstr("TS_LOGS_DIR")?.as_ptr(), cstr(&dir.join("logs").to_string_lossy())?.as_ptr()) } != 0 {
                    return Err("setenv TS_LOGS_DIR failed".to_owned());
                }
                let sd = unsafe { tailscale_new() };
                let d = cstr(&dir.to_string_lossy())?;
                check(sd, "set_dir", unsafe { tailscale_set_dir(sd, d.as_ptr()) })?;
                check(sd, "set_hostname", unsafe { tailscale_set_hostname(sd, cstr(hostname)?.as_ptr()) })?;
                check(sd, "set_control_url", unsafe { tailscale_set_control_url(sd, cstr(control)?.as_ptr()) })?;
                check(sd, "set_authkey", unsafe { tailscale_set_authkey(sd, cstr(authkey)?.as_ptr()) })?;
                log::info!(target: "exp9", "up {hostname} control={control} dir={}", dir.display());
                check(sd, "up", unsafe { tailscale_up(sd) })?;
                *node = Some(sd);
                sd
            }
        };
        drop(node);
        let mut buf = [0 as c_char; 256];
        check(sd, "getips", unsafe { tailscale_getips(sd, buf.as_mut_ptr(), buf.len()) })?;
        let ips = unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned();
        let st = status()?;
        let uid = st["Self"]["UserID"].to_string();
        let login = st["User"][&uid]["LoginName"].as_str().unwrap_or_default().to_owned();
        log::info!(target: "exp9", "running ips={ips} login={login}");
        Ok(format!("{ips} {login}"))
    }

    pub fn machines() -> Result<Vec<String>, String> {
        let st = status()?;
        let peers = st["Peer"].as_object().map(|m| m.values().collect::<Vec<_>>()).unwrap_or_default();
        let mut out: Vec<String> = peers
            .into_iter()
            .filter(|p| p["Online"].as_bool() == Some(true))
            .filter_map(|p| {
                let host = p["HostName"].as_str()?;
                let ip = p["TailscaleIPs"][0].as_str()?;
                host.starts_with("ely-").then(|| format!("{host} {ip}"))
            })
            .collect();
        out.sort();
        Ok(out)
    }

    pub fn probe(ip: &str) -> Result<String, String> {
        let sd = current()?;
        let mut fd: c_int = -1;
        check(sd, &format!("dial {ip}"), unsafe { tailscale_dial(sd, cstr("tcp")?.as_ptr(), cstr(&format!("{ip}:7710"))?.as_ptr(), &mut fd) })?;
        let conn = unsafe { UnixStream::from_raw_fd(fd) };
        conn.set_read_timeout(Some(Duration::from_secs(15))).map_err(|e| format!("timeout {ip}: {e}"))?;
        let mut line = String::new();
        BufReader::new(conn).read_line(&mut line).map_err(|e| format!("read {ip}: {e}"))?;
        log::info!(target: "exp9", "probe {ip} -> {}", line.trim());
        Ok(line.trim().to_owned())
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod node {
    use std::path::Path;

    const NONE: &str = "libtailscale is linked only on iOS and Android";

    pub fn up(_: &Path, _: &str, _: &str, _: &str) -> Result<String, String> {
        Err(NONE.to_owned())
    }

    pub fn machines() -> Result<Vec<String>, String> {
        Err(NONE.to_owned())
    }

    pub fn probe(_: &str) -> Result<String, String> {
        Err(NONE.to_owned())
    }
}

use serde::Serialize;

use crate::discovery::DiscoveredMachine;

#[derive(Debug, Clone, Serialize)]
pub struct TailnetSnapshot {
    pub state: String,
    pub online: bool,
    pub expired: bool,
    pub login: String,
    #[serde(rename = "authUrl")]
    pub auth_url: String,
    pub machines: Vec<DiscoveredMachine>,
    pub instance: u64,
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LoginSnapshot {
    pub online: bool,
    #[serde(rename = "authUrl")]
    pub auth_url: String,
    pub login: String,
    pub instance: u64,
    pub port: u16,
    pub token: String,
}

#[cfg(any(target_os = "ios", target_os = "android"))]
mod imp {
    use std::ffi::{CStr, CString, c_char, c_int, c_void};
    use std::fs;
    use std::os::fd::FromRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixStream;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use serde::Deserialize;

    use crate::discovery::{
        LoginRecord, PeerLookupError, TAILNET_PORT, join_host_port, lookup_peer_ip, mobile_hostname, now_unix_secs,
        parse_status,
    };
    use crate::forwarder::{ForwardError, LoopbackForwarder, PeerTarget};

    use super::{LoginSnapshot, TailnetSnapshot};

    const LOGGED_IN_FILE: &str = "logged_in";
    const DIAL_TIMEOUT_MS: c_int = 10_000;
    const LOGIN_TIMEOUT_MS: c_int = 15_000;

    unsafe extern "C" {
        fn tailscale_new() -> c_int;
        fn tailscale_set_dir(sd: c_int, dir: *const c_char) -> c_int;
        fn tailscale_set_hostname(sd: c_int, hostname: *const c_char) -> c_int;
        fn tailscale_set_authkey(sd: c_int, authkey: *const c_char) -> c_int;
        fn tailscale_set_control_url(sd: c_int, url: *const c_char) -> c_int;
        fn tailscale_start(sd: c_int) -> c_int;
        fn tailscale_close(sd: c_int) -> c_int;
        fn tailscale_errmsg(sd: c_int, buf: *mut c_char, len: usize) -> c_int;
        fn ely_tailscale_configure_logging(sd: c_int) -> c_int;
        fn ely_tailscale_status_json(sd: c_int, json_out: *mut *mut c_char, err_out: *mut *mut c_char) -> c_int;
        fn ely_tailscale_dial_timeout(
            sd: c_int,
            network: *const c_char,
            addr: *const c_char,
            timeout_ms: c_int,
            conn_out: *mut c_int,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn ely_tailscale_login(
            sd: c_int,
            timeout_ms: c_int,
            json_out: *mut *mut c_char,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn free(p: *mut c_void);
    }

    #[cfg(target_os = "android")]
    unsafe extern "C" {
        fn ely_tailscale_setenv(key: *const c_char, value: *const c_char) -> c_int;
    }

    #[derive(Deserialize)]
    struct GoLoginReply {
        online: bool,
        auth_url: String,
        login: String,
    }

    struct NodeState {
        sd: c_int,
        dir: PathBuf,
        hostname: String,
        control_url: String,
        auth_key: String,
        login_rec: LoginRecord,
        forwarder: Arc<LoopbackForwarder>,
    }

    static LIFECYCLE: Mutex<()> = Mutex::new(());
    static STATE: Mutex<Option<NodeState>> = Mutex::new(None);

    pub fn is_available() -> bool {
        true
    }

    fn cstr(s: &str) -> Result<CString, String> {
        CString::new(s).map_err(|e| format!("invalid C string: {e}"))
    }

    /// Reads upstream libtailscale `lastErr`; caller must hold `LIFECYCLE` so no concurrent FFI touches `lastErr`.
    fn check_lifecycle(sd: c_int, what: &str, rc: c_int) -> Result<(), String> {
        if rc == 0 {
            return Ok(());
        }
        let mut buf = [0 as c_char; 1024];
        unsafe { tailscale_errmsg(sd, buf.as_mut_ptr(), buf.len()) };
        let detail = unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned();
        let msg = if detail.is_empty() { format!("{what}: error {rc}") } else { format!("{what}: {detail}") };
        log::error!(target: "ely_tailscale", "{msg}");
        Err(msg)
    }

    /// Consumes a heap-allocated `err_out` string from race-free Go bridge exports.
    fn check_bridge(what: &str, rc: c_int, err_out: *mut c_char) -> Result<(), String> {
        let detail = if !err_out.is_null() {
            let s = unsafe { CStr::from_ptr(err_out) }.to_string_lossy().into_owned();
            unsafe { free(err_out.cast()) };
            s
        } else {
            String::new()
        };
        if rc == 0 {
            return Ok(());
        }
        let msg = if detail.is_empty() { format!("{what}: error {rc}") } else { format!("{what}: {detail}") };
        log::error!(target: "ely_tailscale", "{msg}");
        Err(msg)
    }

    fn ensure_private_dir(path: &Path) -> Result<(), String> {
        fs::create_dir_all(path).map_err(|e| format!("create {}: {e}", path.display()))?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod {}: {e}", path.display()))
    }

    fn read_logged_in(dir: &Path) -> Result<String, String> {
        match fs::read_to_string(dir.join(LOGGED_IN_FILE)) {
            Ok(raw) => Ok(raw.trim().to_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(format!("read login marker: {e}")),
        }
    }

    fn write_logged_in(dir: &Path, login: &str) -> Result<(), String> {
        let tmp = dir.join(format!("{LOGGED_IN_FILE}.tmp"));
        let dst = dir.join(LOGGED_IN_FILE);
        fs::write(&tmp, login.as_bytes()).map_err(|e| format!("write login marker: {e}"))?;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod login marker: {e}"))?;
        fs::rename(&tmp, &dst).map_err(|e| format!("rename login marker: {e}"))
    }

    fn record_observed_login(sd: c_int, online: bool, login: &str) {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = guard.as_mut() else { return };
        if s.sd != sd {
            return;
        }
        if let Some(to_write) = s.login_rec.observe(online, login) {
            if let Err(e) = write_logged_in(&s.dir, &to_write) {
                log::error!(target: "ely_tailscale", "{e}");
            } else {
                s.login_rec.mark_persisted(&to_write);
            }
        }
    }

    fn read_status_json(sd: c_int) -> Result<String, String> {
        let mut out: *mut c_char = std::ptr::null_mut();
        let mut err_out: *mut c_char = std::ptr::null_mut();
        let rc = unsafe { ely_tailscale_status_json(sd, &mut out, &mut err_out) };
        check_bridge("status", rc, err_out)?;
        if out.is_null() {
            return Err("status returned null".to_owned());
        }
        let json = unsafe { CStr::from_ptr(out) }.to_string_lossy().into_owned();
        unsafe { free(out.cast()) };
        Ok(json)
    }

    fn make_forwarder(sd: c_int) -> Result<Arc<LoopbackForwarder>, String> {
        let dial = Arc::new(move |machine_id: &str| -> Result<PeerTarget, ForwardError> {
            let had_login = {
                let guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
                match guard.as_ref() {
                    Some(st) if st.sd == sd => st.login_rec.had_login,
                    _ => return Err(ForwardError::Unavailable("tailscale node stopped".into())),
                }
            };
            let raw = read_status_json(sd).map_err(ForwardError::Unavailable)?;
            let ip = lookup_peer_ip(&raw, machine_id, had_login, now_unix_secs()).map_err(|err| match err {
                PeerLookupError::Expired => ForwardError::Unauthorized,
                PeerLookupError::NotFound | PeerLookupError::BadId => ForwardError::NotFound,
                PeerLookupError::Offline => ForwardError::Unavailable("tailscale offline".into()),
                PeerLookupError::PeerOffline => ForwardError::Unavailable("machine offline".into()),
            })?;
            let target_addr = join_host_port(&ip, TAILNET_PORT);
            let net_c = cstr("tcp").map_err(ForwardError::Unavailable)?;
            let addr_c = cstr(&target_addr).map_err(ForwardError::Unavailable)?;
            let mut fd: c_int = -1;
            let mut err_out: *mut c_char = std::ptr::null_mut();
            let rc = unsafe {
                ely_tailscale_dial_timeout(sd, net_c.as_ptr(), addr_c.as_ptr(), DIAL_TIMEOUT_MS, &mut fd, &mut err_out)
            };
            check_bridge(&format!("dial {machine_id}"), rc, err_out).map_err(ForwardError::Unavailable)?;
            let stream = unsafe { UnixStream::from_raw_fd(fd) };
            Ok(PeerTarget { peer_addr: target_addr, stream: Box::new(stream) })
        });
        LoopbackForwarder::start(dial).map(Arc::new).map_err(|e| format!("start loopback forwarder: {e}"))
    }

    fn collect_snapshot(sd: c_int, forwarder: &Arc<LoopbackForwarder>, had_login: bool) -> Result<TailnetSnapshot, String> {
        let raw = read_status_json(sd)?;
        let (st, machines) = parse_status(&raw, had_login, now_unix_secs())?;
        record_observed_login(sd, st.online, &st.login);
        if st.expired {
            forwarder.drop_active_connections();
        }
        Ok(TailnetSnapshot {
            state: st.state,
            online: st.online,
            expired: st.expired,
            login: st.login,
            auth_url: st.auth_url,
            machines,
            instance: forwarder.instance(),
            port: forwarder.port(),
            token: forwarder.token().to_owned(),
        })
    }

    pub fn start(dir: &Path, raw_hostname: &str, control_url: &str, auth_key: &str) -> Result<TailnetSnapshot, String> {
        let _lifecycle = LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
        let hostname = mobile_hostname(raw_hostname);
        let control = control_url.trim().to_owned();
        let key = auth_key.trim().to_owned();

        let existing = {
            let guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().and_then(|s| {
                (s.dir == dir && s.hostname == hostname && s.control_url == control && s.auth_key == key)
                    .then(|| (s.sd, Arc::clone(&s.forwarder), s.login_rec.had_login))
            })
        };

        let (sd, forwarder, had_login, fresh_node) = if let Some(found) = existing {
            (found.0, found.1, found.2, false)
        } else {
            let old = STATE.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(prev) = old {
                prev.forwarder.shutdown();
                unsafe { tailscale_close(prev.sd) };
            }
            ensure_private_dir(dir)?;
            let logs = dir.join("logs");
            ensure_private_dir(&logs)?;
            #[cfg(target_os = "android")]
            {
                let k = cstr("TS_LOGS_DIR")?;
                let v = cstr(&logs.to_string_lossy())?;
                if unsafe { ely_tailscale_setenv(k.as_ptr(), v.as_ptr()) } != 0 {
                    return Err("setenv TS_LOGS_DIR failed".to_owned());
                }
            }
            let login_rec = LoginRecord::from_persisted(read_logged_in(dir)?);
            let had = login_rec.had_login;
            let sd = unsafe { tailscale_new() };
            if let Err(e) = (|| {
                check_lifecycle(sd, "configure_logging", unsafe { ely_tailscale_configure_logging(sd) })?;
                check_lifecycle(sd, "set_dir", unsafe { tailscale_set_dir(sd, cstr(&dir.to_string_lossy())?.as_ptr()) })?;
                check_lifecycle(sd, "set_hostname", unsafe { tailscale_set_hostname(sd, cstr(&hostname)?.as_ptr()) })?;
                if !control.is_empty() {
                    check_lifecycle(sd, "set_control_url", unsafe { tailscale_set_control_url(sd, cstr(&control)?.as_ptr()) })?;
                }
                if !key.is_empty() {
                    check_lifecycle(sd, "set_authkey", unsafe { tailscale_set_authkey(sd, cstr(&key)?.as_ptr()) })?;
                }
                log::info!(target: "ely_tailscale", "starting node host={hostname}");
                check_lifecycle(sd, "start", unsafe { tailscale_start(sd) })
            })() {
                unsafe { tailscale_close(sd) };
                return Err(e);
            }
            let forwarder = match make_forwarder(sd) {
                Ok(f) => f,
                Err(e) => {
                    unsafe { tailscale_close(sd) };
                    return Err(e);
                }
            };
            *STATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(NodeState {
                sd,
                dir: dir.to_path_buf(),
                hostname,
                control_url: control,
                auth_key: key,
                login_rec,
                forwarder: Arc::clone(&forwarder),
            });
            (sd, forwarder, had, true)
        };

        match collect_snapshot(sd, &forwarder, had_login) {
            Ok(snap) => Ok(snap),
            Err(e) => {
                if fresh_node {
                    let removed = STATE.lock().unwrap_or_else(|e| e.into_inner()).take();
                    if let Some(s) = removed {
                        s.forwarder.shutdown();
                        unsafe { tailscale_close(s.sd) };
                    }
                }
                Err(e)
            }
        }
    }

    pub fn login() -> Result<LoginSnapshot, String> {
        let (sd, forwarder) = {
            let guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            let s = guard.as_ref().ok_or_else(|| "tailscale node is not started".to_owned())?;
            (s.sd, Arc::clone(&s.forwarder))
        };
        let mut out: *mut c_char = std::ptr::null_mut();
        let mut err_out: *mut c_char = std::ptr::null_mut();
        let rc = unsafe { ely_tailscale_login(sd, LOGIN_TIMEOUT_MS, &mut out, &mut err_out) };
        check_bridge("login", rc, err_out)?;
        if out.is_null() {
            return Err("login returned null".to_owned());
        }
        let raw = unsafe { CStr::from_ptr(out) }.to_string_lossy().into_owned();
        unsafe { free(out.cast()) };
        let reply: GoLoginReply = serde_json::from_str(&raw).map_err(|e| format!("parse login reply: {e}"))?;
        record_observed_login(sd, reply.online, &reply.login);
        Ok(LoginSnapshot {
            online: reply.online,
            auth_url: reply.auth_url,
            login: reply.login,
            instance: forwarder.instance(),
            port: forwarder.port(),
            token: forwarder.token().to_owned(),
        })
    }

    pub fn status() -> Result<TailnetSnapshot, String> {
        let (sd, forwarder, had_login) = {
            let guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            let s = guard.as_ref().ok_or_else(|| "tailscale node is not started".to_owned())?;
            (s.sd, Arc::clone(&s.forwarder), s.login_rec.had_login)
        };
        collect_snapshot(sd, &forwarder, had_login)
    }

    pub fn resume() -> Result<TailnetSnapshot, String> {
        let _lifecycle = LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
        let (sd, old_forwarder, new_forwarder, had_login) = {
            let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            let s = guard.as_mut().ok_or_else(|| "tailscale node is not started".to_owned())?;
            let fresh = make_forwarder(s.sd)?;
            let old = std::mem::replace(&mut s.forwarder, Arc::clone(&fresh));
            (s.sd, old, fresh, s.login_rec.had_login)
        };
        old_forwarder.shutdown();
        log::info!(target: "ely_tailscale", "rebuilt loopback forwarder on port {}", new_forwarder.port());
        collect_snapshot(sd, &new_forwarder, had_login)
    }

    pub fn stop() -> Result<(), String> {
        let _lifecycle = LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
        let old = STATE.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(s) = old {
            s.forwarder.shutdown();
            let rc = unsafe { tailscale_close(s.sd) };
            if rc != 0 {
                log::warn!(target: "ely_tailscale", "tailscale_close returned {rc}");
            }
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod imp {
    use std::path::Path;

    use super::{LoginSnapshot, TailnetSnapshot};

    const UNAVAILABLE: &str = "libtailscale is available only on iOS and Android";

    pub fn is_available() -> bool {
        false
    }

    pub fn start(_: &Path, _: &str, _: &str, _: &str) -> Result<TailnetSnapshot, String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub fn login() -> Result<LoginSnapshot, String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub fn status() -> Result<TailnetSnapshot, String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub fn resume() -> Result<TailnetSnapshot, String> {
        Err(UNAVAILABLE.to_owned())
    }

    pub fn stop() -> Result<(), String> {
        Ok(())
    }
}

pub use imp::{is_available, login, resume, start, status, stop};

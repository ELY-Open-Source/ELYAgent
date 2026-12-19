use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crate::discovery::valid_machine_id;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ACTIVE_CONNS: usize = 64;

pub trait PeerStream: Read + Write + Send + 'static {
    fn try_clone_peer(&self) -> io::Result<Box<dyn PeerStream>>;
    fn shutdown_write(&self);
    fn shutdown_both(&self);
}

impl PeerStream for TcpStream {
    fn try_clone_peer(&self) -> io::Result<Box<dyn PeerStream>> {
        Ok(Box::new(self.try_clone()?))
    }

    fn shutdown_write(&self) {
        let _ = self.shutdown(Shutdown::Write);
    }

    fn shutdown_both(&self) {
        let _ = self.shutdown(Shutdown::Both);
    }
}

#[cfg(unix)]
impl PeerStream for std::os::unix::net::UnixStream {
    fn try_clone_peer(&self) -> io::Result<Box<dyn PeerStream>> {
        Ok(Box::new(self.try_clone()?))
    }

    fn shutdown_write(&self) {
        let _ = self.shutdown(Shutdown::Write);
    }

    fn shutdown_both(&self) {
        let _ = self.shutdown(Shutdown::Both);
    }
}

pub struct PeerTarget {
    pub peer_addr: String,
    pub stream: Box<dyn PeerStream>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForwardError {
    Unauthorized,
    NotFound,
    Unavailable(String),
}

pub type DialPeerFn = Arc<dyn Fn(&str) -> Result<PeerTarget, ForwardError> + Send + Sync>;

enum ConnSlot {
    Pending { client: TcpStream },
    Active { client: TcpStream, peer: Box<dyn PeerStream> },
}

impl ConnSlot {
    fn shutdown(&self) {
        match self {
            ConnSlot::Pending { client } => {
                let _ = client.shutdown(Shutdown::Both);
            }
            ConnSlot::Active { client, peer } => {
                let _ = client.shutdown(Shutdown::Both);
                peer.shutdown_both();
            }
        }
    }
}

struct ConnTable {
    stopped: bool,
    epoch: u64,
    conns: HashMap<u64, ConnSlot>,
}

struct Inner {
    instance: u64,
    port: u16,
    token: String,
    stopped: Arc<AtomicBool>,
    next_id: AtomicU64,
    table: Mutex<ConnTable>,
    dial: DialPeerFn,
}

struct SlotGuard {
    inner: Arc<Inner>,
    conn_id: u64,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        let slot = self.inner.table.lock().unwrap_or_else(|e| e.into_inner()).conns.remove(&self.conn_id);
        if let Some(s) = slot {
            s.shutdown();
        }
    }
}

/// Authenticated 127.0.0.1 HTTP/WebSocket upgrade forwarder that splices `/api/m/<id>` to tailnet peers.
pub struct LoopbackForwarder {
    inner: Arc<Inner>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl LoopbackForwarder {
    pub fn start(dial: DialPeerFn) -> io::Result<Self> {
        let token = generate_token()?;
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        static INSTANCES: AtomicU64 = AtomicU64::new(1);
        let inner = Arc::new(Inner {
            instance: INSTANCES.fetch_add(1, Ordering::Relaxed),
            port,
            token,
            stopped: Arc::new(AtomicBool::new(false)),
            next_id: AtomicU64::new(1),
            table: Mutex::new(ConnTable { stopped: false, epoch: 1, conns: HashMap::new() }),
            dial,
        });
        let loop_inner = Arc::clone(&inner);
        let handle = thread::Builder::new()
            .name("ely-ts-forwarder".to_owned())
            .spawn(move || accept_loop(listener, loop_inner))?;
        Ok(Self { inner, accept_thread: Mutex::new(Some(handle)) })
    }

    /// This forwarder's number in the process, larger for every one started later.
    pub fn instance(&self) -> u64 {
        self.inner.instance
    }

    pub fn port(&self) -> u16 {
        self.inner.port
    }

    pub fn token(&self) -> &str {
        &self.inner.token
    }

    pub fn drop_active_connections(&self) {
        let slots: Vec<ConnSlot> = {
            let mut table = self.inner.table.lock().unwrap_or_else(|e| e.into_inner());
            table.epoch = table.epoch.wrapping_add(1);
            table.conns.drain().map(|(_, s)| s).collect()
        };
        for slot in slots {
            slot.shutdown();
        }
    }

    pub fn shutdown(&self) {
        let (was_stopped, slots): (bool, Vec<ConnSlot>) = {
            let mut table = self.inner.table.lock().unwrap_or_else(|e| e.into_inner());
            let prev = table.stopped;
            table.stopped = true;
            table.epoch = table.epoch.wrapping_add(1);
            self.inner.stopped.store(true, Ordering::Release);
            (prev, table.conns.drain().map(|(_, s)| s).collect())
        };
        if !was_stopped {
            let _ = TcpStream::connect_timeout(&([127, 0, 0, 1], self.inner.port).into(), Duration::from_millis(200));
        }
        for slot in slots {
            slot.shutdown();
        }
        if let Some(handle) = self.accept_thread.lock().unwrap_or_else(|e| e.into_inner()).take()
            && let Err(e) = handle.join()
        {
            log::error!(target: "ely_tailscale", "forwarder accept thread panicked: {e:?}");
        }
    }
}

impl Drop for LoopbackForwarder {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn generate_token() -> io::Result<String> {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|e| io::Error::other(format!("random token failed: {e}")))?;
    let mut out = String::with_capacity(64);
    for b in raw {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(out)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn accept_loop(listener: TcpListener, inner: Arc<Inner>) {
    for incoming in listener.incoming() {
        if inner.stopped.load(Ordering::Acquire) {
            break;
        }
        let stream = match incoming {
            Ok(s) => s,
            Err(e) => {
                if inner.stopped.load(Ordering::Acquire) {
                    break;
                }
                log::warn!(target: "ely_tailscale", "loopback accept failed: {e}");
                continue;
            }
        };
        let client_reg = match stream.try_clone() {
            Ok(c) => c,
            Err(e) => {
                log::error!(target: "ely_tailscale", "clone accepted client stream failed: {e}");
                write_http_error(&stream, 503, "Service Unavailable");
                continue;
            }
        };
        let reserved = {
            let mut table = inner.table.lock().unwrap_or_else(|e| e.into_inner());
            if table.stopped {
                None
            } else if table.conns.len() >= MAX_ACTIVE_CONNS {
                Some(Err(()))
            } else {
                let conn_id = inner.next_id.fetch_add(1, Ordering::Relaxed);
                let epoch = table.epoch;
                table.conns.insert(conn_id, ConnSlot::Pending { client: client_reg });
                Some(Ok((conn_id, epoch)))
            }
        };
        let (conn_id, conn_epoch) = match reserved {
            None => {
                let _ = stream.shutdown(Shutdown::Both);
                break;
            }
            Some(Err(())) => {
                log::warn!(target: "ely_tailscale", "loopback forwarder connection limit ({MAX_ACTIVE_CONNS}) reached");
                write_http_error(&stream, 503, "Service Unavailable");
                continue;
            }
            Some(Ok(v)) => v,
        };
        let err_stream = stream.try_clone().ok();
        let conn_inner = Arc::clone(&inner);
        if let Err(e) = thread::Builder::new()
            .name("ely-ts-conn".to_owned())
            .spawn(move || handle_client(stream, conn_inner, conn_id, conn_epoch))
        {
            log::error!(target: "ely_tailscale", "spawn forwarder worker failed: {e}");
            if let Some(s) = err_stream {
                write_http_error(&s, 503, "Service Unavailable");
            }
            if let Some(slot) = inner.table.lock().unwrap_or_else(|e| e.into_inner()).conns.remove(&conn_id) {
                slot.shutdown();
            }
        }
    }
}

fn write_http_error(mut stream: &TcpStream, code: u16, reason: &str) {
    let resp = format!("HTTP/1.1 {code} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    if let Err(e) = stream.write_all(resp.as_bytes()).and_then(|_| stream.flush()) {
        log::debug!(target: "ely_tailscale", "write http error {code} failed: {e}");
    }
    let _ = stream.shutdown(Shutdown::Both);
}

struct RawHead {
    head: Vec<u8>,
    trailing: Vec<u8>,
}

type HttpStatus = (u16, &'static str);

fn read_http_head(stream: &mut TcpStream) -> Result<RawHead, HttpStatus> {
    if let Err(e) = stream.set_read_timeout(Some(HEADER_TIMEOUT)) {
        log::warn!(target: "ely_tailscale", "set header read timeout failed: {e}");
    }
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Bad Request"));
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_end(&buf) {
            let trailing = buf.split_off(pos + 4);
            buf.truncate(pos);
            return Ok(RawHead { head: buf, trailing });
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err((431, "Request Header Fields Too Large"));
        }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

struct ParsedUpgrade<'a> {
    machine_id: String,
    headers: Vec<(&'a str, &'a str)>,
}

fn parse_upgrade_request<'a>(head: &'a str, expected_token: &str) -> Result<ParsedUpgrade<'a>, (u16, &'static str)> {
    let mut lines = head.split("\r\n");
    let req_line = lines.next().ok_or((400, "Bad Request"))?;
    let mut parts = req_line.split(' ');
    let method = parts.next().ok_or((400, "Bad Request"))?;
    let target = parts.next().ok_or((400, "Bad Request"))?;
    let version = parts.next().ok_or((400, "Bad Request"))?;
    if parts.next().is_some() || method != "GET" || !version.starts_with("HTTP/1.") {
        return Err((400, "Bad Request"));
    }
    let path = target.split('?').next().unwrap_or("");
    let encoded_id = path.strip_prefix("/api/m/").ok_or((404, "Not Found"))?;
    let machine_id = percent_decode(encoded_id).ok_or((400, "Bad Request"))?;
    if !machine_id.starts_with("ely-") || !valid_machine_id(&machine_id) {
        return Err((400, "Bad Request"));
    }

    let mut authed = false;
    let mut is_ws = false;
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':').ok_or((400, "Bad Request"))?;
        let name = name.trim();
        let value = value.trim();
        if name.eq_ignore_ascii_case("authorization") {
            if let Some(got) = value.strip_prefix("Bearer ")
                && constant_time_eq(got.as_bytes(), expected_token.as_bytes())
            {
                authed = true;
            }
            continue;
        }
        if name.eq_ignore_ascii_case("host") {
            continue;
        }
        if name.eq_ignore_ascii_case("upgrade") && value.eq_ignore_ascii_case("websocket") {
            is_ws = true;
        }
        headers.push((name, value));
    }
    if !authed {
        return Err((401, "Unauthorized"));
    }
    if !is_ws {
        return Err((400, "Bad Request"));
    }
    Ok(ParsedUpgrade { machine_id, headers })
}

fn slot_valid(inner: &Inner, conn_id: u64, conn_epoch: u64) -> bool {
    let table = inner.table.lock().unwrap_or_else(|e| e.into_inner());
    !table.stopped && table.epoch == conn_epoch && table.conns.contains_key(&conn_id)
}

fn splice_bidirectional<F>(
    machine_id: &str,
    stopped: &Arc<AtomicBool>,
    mut client_write: TcpStream,
    mut client_read: TcpStream,
    mut peer_write: Box<dyn PeerStream>,
    mut peer_read: Box<dyn PeerStream>,
    spawn_reverse: F,
) where
    F: FnOnce(Box<dyn FnOnce() + Send>) -> io::Result<JoinHandle<()>>,
{
    let rev_id = machine_id.to_owned();
    let rev_stopped = Arc::clone(stopped);
    let rev_client_err = client_write.try_clone().ok();
    let p2c = match spawn_reverse(Box::new(move || {
        if let Err(e) = io::copy(&mut peer_read, &mut client_write) {
            if rev_stopped.load(Ordering::Acquire) {
                log::debug!(target: "ely_tailscale", "peer-to-client copy ended on shutdown for {rev_id}: {e}");
            } else {
                log::warn!(target: "ely_tailscale", "peer-to-client copy failed for {rev_id}: {e}");
            }
        }
        let _ = client_write.shutdown(Shutdown::Write);
    })) {
        Ok(h) => h,
        Err(e) => {
            log::error!(target: "ely_tailscale", "spawn reverse forwarder thread failed for {machine_id}: {e}");
            peer_write.shutdown_both();
            if let Some(c) = rev_client_err {
                let _ = c.shutdown(Shutdown::Both);
            }
            let _ = client_read.shutdown(Shutdown::Both);
            return;
        }
    };

    if let Err(e) = io::copy(&mut client_read, &mut peer_write) {
        if stopped.load(Ordering::Acquire) {
            log::debug!(target: "ely_tailscale", "client-to-peer copy ended on shutdown for {machine_id}: {e}");
        } else {
            log::warn!(target: "ely_tailscale", "client-to-peer copy failed for {machine_id}: {e}");
        }
    }
    peer_write.shutdown_write();

    if let Err(panic_err) = p2c.join() {
        log::error!(target: "ely_tailscale", "reverse forwarder thread panicked for {machine_id}: {panic_err:?}");
    }
}

fn handle_client(mut client: TcpStream, inner: Arc<Inner>, conn_id: u64, conn_epoch: u64) {
    let _guard = SlotGuard { inner: Arc::clone(&inner), conn_id };
    if let Err(e) = client.set_nodelay(true) {
        log::warn!(target: "ely_tailscale", "set_nodelay failed: {e}");
    }
    let RawHead { head: raw_head, trailing } = match read_http_head(&mut client) {
        Ok(v) => v,
        Err((code, reason)) => {
            write_http_error(&client, code, reason);
            return;
        }
    };
    let Ok(head_str) = std::str::from_utf8(&raw_head) else {
        write_http_error(&client, 400, "Bad Request");
        return;
    };
    let parsed = match parse_upgrade_request(head_str, &inner.token) {
        Ok(p) => p,
        Err((code, reason)) => {
            write_http_error(&client, code, reason);
            return;
        }
    };
    if !slot_valid(&inner, conn_id, conn_epoch) {
        log::info!(target: "ely_tailscale", "aborting dial for {} after epoch/shutdown change", parsed.machine_id);
        write_http_error(&client, 503, "Service Unavailable");
        return;
    }

    let target = match (inner.dial)(&parsed.machine_id) {
        Ok(t) => t,
        Err(ForwardError::Unauthorized) => {
            write_http_error(&client, 401, "Unauthorized");
            return;
        }
        Err(ForwardError::NotFound) => {
            write_http_error(&client, 404, "Not Found");
            return;
        }
        Err(ForwardError::Unavailable(msg)) => {
            log::warn!(target: "ely_tailscale", "dial {} failed: {msg}", parsed.machine_id);
            write_http_error(&client, 503, "Service Unavailable");
            return;
        }
    };

    let mut peer = target.stream;
    let client_read = match client.try_clone() {
        Ok(c) => c,
        Err(e) => {
            log::error!(target: "ely_tailscale", "clone client read stream failed for {}: {e}", parsed.machine_id);
            peer.shutdown_both();
            write_http_error(&client, 502, "Bad Gateway");
            return;
        }
    };
    let client_reg = match client.try_clone() {
        Ok(c) => c,
        Err(e) => {
            log::error!(target: "ely_tailscale", "clone client registry stream failed for {}: {e}", parsed.machine_id);
            peer.shutdown_both();
            write_http_error(&client, 502, "Bad Gateway");
            return;
        }
    };
    let peer_read = match peer.try_clone_peer() {
        Ok(p) => p,
        Err(e) => {
            log::error!(target: "ely_tailscale", "clone peer read stream failed for {}: {e}", parsed.machine_id);
            peer.shutdown_both();
            write_http_error(&client, 502, "Bad Gateway");
            return;
        }
    };
    let peer_reg = match peer.try_clone_peer() {
        Ok(p) => p,
        Err(e) => {
            log::error!(target: "ely_tailscale", "clone peer registry stream failed for {}: {e}", parsed.machine_id);
            peer.shutdown_both();
            write_http_error(&client, 502, "Bad Gateway");
            return;
        }
    };

    {
        let mut table = inner.table.lock().unwrap_or_else(|e| e.into_inner());
        if table.stopped || table.epoch != conn_epoch || !table.conns.contains_key(&conn_id) {
            log::info!(target: "ely_tailscale", "aborting forward for {} after epoch/shutdown change", parsed.machine_id);
            peer.shutdown_both();
            let _ = client.shutdown(Shutdown::Both);
            return;
        }
        table.conns.insert(conn_id, ConnSlot::Active { client: client_reg, peer: peer_reg });
    }

    let mut req = format!("GET /api/m/local HTTP/1.1\r\nHost: {}\r\n", target.peer_addr);
    for (name, value) in parsed.headers {
        req.push_str(name);
        req.push_str(": ");
        req.push_str(value);
        req.push_str("\r\n");
    }
    req.push_str("\r\n");

    if let Err(e) = peer.write_all(req.as_bytes()).and_then(|_| {
        if trailing.is_empty() { Ok(()) } else { peer.write_all(&trailing) }
    }) {
        log::warn!(target: "ely_tailscale", "forward upgrade write failed for {}: {e}", parsed.machine_id);
        peer.shutdown_both();
        write_http_error(&client, 502, "Bad Gateway");
        return;
    }

    if let Err(e) = client.set_read_timeout(None) {
        log::warn!(target: "ely_tailscale", "clear client read timeout failed: {e}");
    }
    splice_bidirectional(&parsed.machine_id, &inner.stopped, client, client_read, peer, peer_read, |job| {
        thread::Builder::new().name("ely-ts-p2c".to_owned()).spawn(job)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::sync::atomic::AtomicUsize;
    use std::sync::{Condvar, mpsc};

    fn spawn_echo_peer() -> (u16, JoinHandle<String>) {
        let ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = ln.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut conn, _) = ln.accept().unwrap();
            let mut head = Vec::new();
            let mut b = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                if conn.read(&mut b).unwrap() == 0 {
                    break;
                }
                head.push(b[0]);
            }
            let req = String::from_utf8_lossy(&head).into_owned();
            conn.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                .unwrap();
            let mut reader = BufReader::new(conn.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) > 0 {
                let _ = conn.write_all(format!("echo:{line}").as_bytes());
            }
            req
        });
        (port, handle)
    }

    /// V75: every forwarder started later has a larger instance number, which the app orders snapshots by.
    #[test]
    fn each_later_forwarder_has_a_larger_instance() {
        let start = || LoopbackForwarder::start(Arc::new(|_| Err(ForwardError::NotFound))).unwrap();
        let (a, b) = (start(), start());
        assert!(a.instance() >= 1 && b.instance() > a.instance(), "{} then {}", a.instance(), b.instance());
        a.shutdown();
        b.shutdown();
    }

    #[test]
    fn rejects_missing_or_wrong_bearer_token_without_dialing() {
        let dialed = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&dialed);
        let fwd = LoopbackForwarder::start(Arc::new(move |_| {
            flag.store(true, Ordering::SeqCst);
            Err(ForwardError::NotFound)
        }))
        .unwrap();

        for auth in ["", "Authorization: Bearer wrong\r\n"] {
            let mut c = TcpStream::connect(("127.0.0.1", fwd.port())).unwrap();
            let req = format!(
                "GET /api/m/ely-mac HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n{auth}\r\n"
            );
            c.write_all(req.as_bytes()).unwrap();
            let mut resp = String::new();
            c.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 401 Unauthorized"), "got {resp}");
        }
        assert!(!dialed.load(Ordering::SeqCst));
    }

    #[test]
    fn forwards_authenticated_upgrade_strips_auth_and_splices_both_directions() {
        let (peer_port, peer_handle) = spawn_echo_peer();
        let fwd = LoopbackForwarder::start(Arc::new(move |id| {
            assert_eq!(id, "ely-mac");
            let stream = TcpStream::connect(("127.0.0.1", peer_port)).map_err(|e| ForwardError::Unavailable(e.to_string()))?;
            Ok(PeerTarget { peer_addr: "100.64.0.1:7710".to_owned(), stream: Box::new(stream) })
        }))
        .unwrap();

        let mut c = TcpStream::connect(("127.0.0.1", fwd.port())).unwrap();
        let req = format!(
            "GET /api/m/ely-mac HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            fwd.port(),
            fwd.token()
        );
        c.write_all(req.as_bytes()).unwrap();

        let mut resp_head = Vec::new();
        let mut b = [0u8; 1];
        while !resp_head.ends_with(b"\r\n\r\n") {
            c.read_exact(&mut b).unwrap();
            resp_head.push(b[0]);
        }
        assert!(String::from_utf8_lossy(&resp_head).starts_with("HTTP/1.1 101 Switching Protocols"));

        c.write_all(b"hello-tailnet\n").unwrap();
        let mut reply = String::new();
        BufReader::new(&c).read_line(&mut reply).unwrap();
        assert_eq!(reply, "echo:hello-tailnet\n");
        let _ = c.shutdown(Shutdown::Both);

        let received_req = peer_handle.join().unwrap();
        assert!(received_req.starts_with("GET /api/m/local HTTP/1.1\r\n"));
        assert!(received_req.contains("Host: 100.64.0.1:7710\r\n"));
        assert!(!received_req.to_ascii_lowercase().contains("authorization:"));
    }

    #[test]
    fn shutdown_closes_active_forwarded_sockets_immediately() {
        let ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let peer_port = ln.local_addr().unwrap().port();
        let peer_thread = thread::spawn(move || {
            let (mut conn, _) = ln.accept().unwrap();
            let mut head = Vec::new();
            let mut b = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") && conn.read(&mut b).unwrap_or(0) > 0 {
                head.push(b[0]);
            }
            let _ = conn.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\r\n");
            let mut drain = [0u8; 64];
            while conn.read(&mut drain).unwrap_or(0) > 0 {}
        });

        let fwd = LoopbackForwarder::start(Arc::new(move |_| {
            let stream = TcpStream::connect(("127.0.0.1", peer_port)).map_err(|e| ForwardError::Unavailable(e.to_string()))?;
            Ok(PeerTarget { peer_addr: "100.64.0.1:7710".into(), stream: Box::new(stream) })
        }))
        .unwrap();

        let mut c = TcpStream::connect(("127.0.0.1", fwd.port())).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let req = format!(
            "GET /api/m/ely-mac HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nUpgrade: websocket\r\n\r\n",
            fwd.token()
        );
        c.write_all(req.as_bytes()).unwrap();
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            c.read_exact(&mut b).unwrap();
            head.push(b[0]);
        }

        fwd.shutdown();
        let mut buf = [0u8; 16];
        assert_eq!(c.read(&mut buf).unwrap_or(0), 0);
        peer_thread.join().unwrap();
    }

    #[test]
    fn drop_active_connections_aborts_in_flight_dial_before_writing_to_peer() {
        let ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let peer_port = ln.local_addr().unwrap().port();
        let peer_received = Arc::new(AtomicUsize::new(0));
        let peer_received_c = Arc::clone(&peer_received);
        let peer_thread = thread::spawn(move || {
            let (mut conn, _) = ln.accept().unwrap();
            conn.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut buf = [0u8; 256];
            while let Ok(n) = conn.read(&mut buf) {
                if n == 0 {
                    break;
                }
                peer_received_c.fetch_add(n, Ordering::SeqCst);
            }
        });

        let (entered_tx, entered_rx) = mpsc::channel();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let gate_c = Arc::clone(&gate);
        let fwd = LoopbackForwarder::start(Arc::new(move |_| {
            let _ = entered_tx.send(());
            let (mu, cv) = &*gate_c;
            let mut open = mu.lock().unwrap();
            while !*open {
                open = cv.wait(open).unwrap();
            }
            let stream = TcpStream::connect(("127.0.0.1", peer_port)).map_err(|e| ForwardError::Unavailable(e.to_string()))?;
            Ok(PeerTarget { peer_addr: "100.64.0.1:7710".into(), stream: Box::new(stream) })
        }))
        .unwrap();

        let mut c = TcpStream::connect(("127.0.0.1", fwd.port())).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let req = format!(
            "GET /api/m/ely-mac HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nUpgrade: websocket\r\n\r\ntrailing-bytes",
            fwd.token()
        );
        c.write_all(req.as_bytes()).unwrap();
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        fwd.drop_active_connections();
        let mut resp = Vec::new();
        let _ = c.read_to_end(&mut resp);
        assert!(resp.is_empty(), "expected dropped client, got {resp:?}");

        {
            let (mu, cv) = &*gate;
            *mu.lock().unwrap() = true;
            cv.notify_all();
        }
        peer_thread.join().unwrap();
        assert_eq!(peer_received.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn enforces_max_connections_during_in_flight_dials() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let entered = Arc::new(AtomicUsize::new(0));
        let gate_c = Arc::clone(&gate);
        let entered_c = Arc::clone(&entered);
        let fwd = LoopbackForwarder::start(Arc::new(move |_| {
            entered_c.fetch_add(1, Ordering::SeqCst);
            let (mu, cv) = &*gate_c;
            let mut open = mu.lock().unwrap();
            while !*open {
                open = cv.wait(open).unwrap();
            }
            Err(ForwardError::Unavailable("closed".into()))
        }))
        .unwrap();

        let mut clients = Vec::with_capacity(MAX_ACTIVE_CONNS);
        for _ in 0..MAX_ACTIVE_CONNS {
            let mut c = TcpStream::connect(("127.0.0.1", fwd.port())).unwrap();
            let req = format!(
                "GET /api/m/ely-mac HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nUpgrade: websocket\r\n\r\n",
                fwd.token()
            );
            c.write_all(req.as_bytes()).unwrap();
            clients.push(c);
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while entered.load(Ordering::SeqCst) < MAX_ACTIVE_CONNS && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(entered.load(Ordering::SeqCst), MAX_ACTIVE_CONNS);

        let mut extra = TcpStream::connect(("127.0.0.1", fwd.port())).unwrap();
        extra.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut resp = String::new();
        extra.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 503 Service Unavailable"), "got {resp}");
        assert_eq!(entered.load(Ordering::SeqCst), MAX_ACTIVE_CONNS);

        {
            let (mu, cv) = &*gate;
            *mu.lock().unwrap() = true;
            cv.notify_all();
        }
        drop(clients);
        fwd.shutdown();
    }

    #[test]
    fn reverse_thread_spawn_failure_aborts_without_blocking_forward_copy() {
        let client_ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let peer_ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client_end = TcpStream::connect(client_ln.local_addr().unwrap()).unwrap();
        let (client_srv, _) = client_ln.accept().unwrap();
        let mut peer_end = TcpStream::connect(peer_ln.local_addr().unwrap()).unwrap();
        let (peer_srv, _) = peer_ln.accept().unwrap();
        client_end.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        peer_end.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

        let stopped = Arc::new(AtomicBool::new(false));
        let client_read = client_srv.try_clone().unwrap();
        let peer_read = peer_srv.try_clone_peer().unwrap();
        splice_bidirectional("ely-mac", &stopped, client_srv, client_read, Box::new(peer_srv), peer_read, |_| {
            Err(io::Error::other("simulated thread spawn failure"))
        });

        let mut buf = [0u8; 16];
        assert_eq!(client_end.read(&mut buf).unwrap_or(0), 0);
        assert_eq!(peer_end.read(&mut buf).unwrap_or(0), 0);
    }
}

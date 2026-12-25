use std::io::ErrorKind;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::Request;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, FromRequest, Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::serve::{Listener, ListenerExt};
use axum::{Json, Router};
use tokio::net::{TcpListener, TcpStream};
use serde::de::DeserializeOwned;
use tracing::{error, info, warn};

use super::conn::{Peer, connection, run_connection};
use super::{Core, lock};
use crate::link::EventCoalescer;
use crate::ask::{AskReply, AskRequest, AutomationReply, AutomationRequest, SkillReply, SkillRequest, TasksReply, TasksRequest, WaitRequest};
use crate::protocol::LOCAL;
use crate::remote::{LOGIN_HEADER, MAX_WS_BYTES, RemoteError, relay, sanitize_peers, valid_machine_id};

/// Serves until the listener fails.
pub async fn serve(listener: TcpListener, core: Arc<Core>) -> std::io::Result<()> {
    let app = Router::new()
        .route("/api/machines", get(machines))
        .route("/api/m/{id}", get(tunnel))
        .route("/api/tailnet", get(tailnet_ingress))
        .route("/api/ask", post(ask))
        .route("/api/wait", post(wait))
        .route("/api/tasks", post(tasks))
        .route("/api/automations", post(automations))
        .route("/api/skills", post(skills))
        .route("/api/quit", post(quit))
        .with_state(core)
        .into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(Direct(listener).tap_io(send_at_once), app).await
}

/// Accepts each connection with `start::alone`, so that no agent holds it; a failed accept is tried again as axum's own listener does.
struct Direct(TcpListener);

impl Listener for Direct {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            match std::future::poll_fn(|cx| crate::start::alone(|| self.0.poll_accept(cx))).await {
                Ok(accepted) => return accepted,
                Err(e) if matches!(e.kind(), ErrorKind::ConnectionRefused | ErrorKind::ConnectionAborted | ErrorKind::ConnectionReset) => {}
                Err(e) => {
                    error!(error = %e, "cannot accept a connection; trying again in 1 s");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.0.local_addr()
    }
}

/// Turns off Nagle's delay, which holds a small frame back until the one before it is acknowledged; a socket that refuses is served all the same.
fn send_at_once(socket: &mut TcpStream) {
    if let Err(e) = socket.set_nodelay(true) {
        warn!(error = %e, "cannot turn off the send delay of a connection");
    }
}

async fn machines(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "machine directory refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut list = vec![core.machine()];
    let (epoch, seq, backend) = {
        let mut slot = lock(&core.remote);
        slot.dir_seq += 1;
        (slot.epoch, slot.dir_seq, slot.backend.clone())
    };
    if let Some(remote) = backend {
        let read = remote.machines().await;
        let mut slot = lock(&core.remote);
        let lands = slot.epoch == epoch && seq >= slot.known_seq;
        if lands {
            slot.known_seq = seq;
        }
        match read {
            Ok(peers) if lands => slot.known = sanitize_peers(peers, None),
            Ok(_) => {}
            Err(e) => {
                warn!(%peer, error = %e, "remote machine directory failed");
                if lands {
                    for m in &mut slot.known {
                        m.online = false;
                    }
                }
            }
        }
    }
    list.extend(lock(&core.remote).known.iter().cloned());
    Json(list).into_response()
}

async fn tunnel(
    State(core): State<Arc<Core>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    UrlPath(id): UrlPath<String>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "tunnel refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if id == LOCAL {
        return upgrade.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| connection(core, socket, peer));
    }
    if !valid_machine_id(&id) {
        warn!(%peer, machine = %id, "tunnel refused: invalid machine id");
        return StatusCode::BAD_REQUEST.into_response();
    }
    let (epoch, backend) = {
        let slot = lock(&core.remote);
        (slot.epoch, slot.backend.clone())
    };
    let Some(remote) = backend else {
        warn!(%peer, machine = %id, "tunnel refused: unknown machine");
        return StatusCode::NOT_FOUND.into_response();
    };
    let upstream = match remote.tunnel(&id, headers.get(LOGIN_HEADER)).await {
        Ok(stream) => stream,
        Err(RemoteError::NotFound(m)) => {
            warn!(%peer, machine = %id, detail = %m, "remote tunnel not found");
            return StatusCode::NOT_FOUND.into_response();
        }
        Err(RemoteError::Offline(m)) => {
            warn!(%peer, machine = %id, detail = %m, "remote machine offline");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        Err(RemoteError::InvalidId(m)) => {
            warn!(%peer, machine = %id, detail = %m, "remote tunnel invalid id");
            return StatusCode::BAD_REQUEST.into_response();
        }
        Err(e @ (RemoteError::Unauthorized(_) | RemoteError::Upstream(_))) => {
            warn!(%peer, machine = %id, error = %e, "remote tunnel dial failed");
            return StatusCode::BAD_GATEWAY.into_response();
        }
    };
    let mut epoch_rx = core.remote_epoch.subscribe();
    if *epoch_rx.borrow_and_update() != epoch {
        warn!(%peer, machine = %id, "remote backend changed while dialing tunnel");
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    upgrade.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| relay(socket, upstream, id, peer, epoch_rx))
}

async fn tailnet_ingress(
    State(core): State<Arc<Core>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let Some(token) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) else {
        warn!(%peer, "tailnet ingress refused: missing helper token");
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let peer_login = headers.get("x-ely-tailnet-login").and_then(|v| v.to_str().ok()).map(str::trim).unwrap_or("");
    let self_login_hdr = headers.get("x-ely-tailnet-self-login").and_then(|v| v.to_str().ok()).map(str::trim).filter(|s| !s.is_empty());
    let peer_name = headers.get("x-ely-tailnet-peer").and_then(|v| v.to_str().ok()).map(str::trim).unwrap_or("peer").to_owned();
    let epoch_rx = match core.link.authorize_tailnet(&core, token, peer_login, self_login_hdr) {
        Ok(rx) => rx,
        Err(status) => {
            warn!(%peer, peer_name = %peer_name, peer_login = %peer_login, %status, "tailnet ingress refused");
            return status.into_response();
        }
    };
    let label = format!("tailnet:{peer_name}");
    upgrade.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| {
        let notes = core.sessions.subscribe();
        run_connection(core, notes, Peer::Ws(Box::new(socket)), label, false, EventCoalescer::direct(), Some(epoch_rx))
    })
}

/// Asks this Core to stop unless a session or Worker runs (409): the desktop app restarts its bundled Core after an update.
async fn quit(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !core.authorized(&headers) {
        warn!(%peer, "quit refused: missing or wrong token");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !core.sessions.close_if_idle() {
        info!(%peer, "quit refused: a session or Worker is running");
        return StatusCode::CONFLICT.into_response();
    }
    info!(%peer, "quit requested");
    core.quit.notify_one();
    StatusCode::NO_CONTENT.into_response()
}

/// The body of an authorized command request, read only after the token check so a bad token gets 401 without reading the body.
async fn body<T: DeserializeOwned>(core: &Core, peer: SocketAddr, what: &str, req: Request) -> Result<T, Response> {
    if !core.authorized(req.headers()) {
        warn!(%peer, "{what} refused: missing or wrong token");
        return Err(StatusCode::UNAUTHORIZED.into_response());
    }
    Json::<T>::from_request(req, &()).await.map(|Json(r)| r).map_err(|e| {
        warn!(%peer, error = %e, "{what} refused: bad body");
        e.into_response()
    })
}

async fn ask(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request) -> Response {
    let r: AskRequest = match body(&core, peer, "ask", req).await {
        Ok(r) => r,
        Err(e) => return e,
    };
    info!(%peer, session = ?r.session, role = %r.role, ticket = %r.ticket, cwd = %r.cwd.display(), "ely ask");
    Json(AskReply::from(core.sessions.ask(r.session.as_deref(), &r.cwd, &r.role, &r.ticket, r.message))).into_response()
}

async fn wait(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request) -> Response {
    let r: WaitRequest = match body(&core, peer, "wait", req).await {
        Ok(r) => r,
        Err(e) => return e,
    };
    info!(%peer, ticket = %r.ticket, ms = r.ms, "ely wait");
    Json(AskReply::from(core.sessions.wait(&r.ticket, Duration::from_millis(r.ms)).await)).into_response()
}

async fn tasks(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request) -> Response {
    let r: TasksRequest = match body(&core, peer, "tasks", req).await {
        Ok(r) => r,
        Err(e) => return e,
    };
    info!(%peer, session = ?r.session, path = %r.path.display(), cwd = %r.cwd.display(), "ely tasks");
    let sessions = core.sessions.clone();
    let reply = tokio::task::spawn_blocking(move || sessions.register(r.session.as_deref(), &r.cwd, &r.path)).await;
    let reply = match reply {
        Ok(Ok((path, p))) => TasksReply::Registered { path, open: p.open, done: p.done, failed: p.failed },
        Ok(Err(e)) => TasksReply::Error(e.to_string()),
        Err(e) => TasksReply::Error(format!("ely tasks task failed: {e}")),
    };
    Json(reply).into_response()
}

async fn automations(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request) -> Response {
    let r: AutomationRequest = match body(&core, peer, "automations", req).await {
        Ok(r) => r,
        Err(e) => return e,
    };
    let (op, session) = match &r {
        AutomationRequest::Create { session, .. } => ("create", session),
        AutomationRequest::List { session } => ("list", session),
        AutomationRequest::Delete { session, .. } => ("delete", session),
    };
    info!(%peer, op, %session, "automations from a session");
    match core.automation_for(r).await {
        Ok(reply) => Json(reply).into_response(),
        Err(f) => {
            warn!(%peer, error = %f.message, kind = ?f.kind, "automation from a session refused");
            Json(AutomationReply::Error(f.message)).into_response()
        }
    }
}

/// `POST /api/skills`: the enabled skills a main session can use, its folder's before the user's, or with `name` that skill's folder and instructions.
async fn skills(State(core): State<Arc<Core>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request) -> Response {
    let r: SkillRequest = match body(&core, peer, "skills", req).await {
        Ok(r) => r,
        Err(e) => return e,
    };
    info!(%peer, session = %r.session, name = ?r.name, "skills from a session");
    let (folder, which) = match core.sessions.meta(&r.session) {
        Ok(meta) => (meta.dir, crate::skills::Dir::of(&meta.agent)),
        Err(e) => return Json(SkillReply::Error(e.to_string())).into_response(),
    };
    let (data, home) = (core.dir.clone(), core.home.clone());
    let reply = tokio::task::spawn_blocking(move || match r.name {
        None => crate::skills::list(&data, Some(&home), &[folder.display().to_string()], which, true).map(|all| SkillReply::Listed(all.into_iter().filter(|s| s.enabled && s.problem.is_none()).collect())),
        Some(name) => crate::skills::find(&data, Some(&home), &folder, which, &name).map(|f| SkillReply::Skill { name: f.entry.name.clone(), dir: f.entry.path.clone(), body: f.body().to_owned() }),
    })
    .await;
    let reply = match reply {
        Ok(Ok(reply)) => reply,
        Ok(Err(e)) => SkillReply::Error(e.to_string()),
        Err(e) => SkillReply::Error(format!("skills task failed: {e}")),
    };
    if let SkillReply::Error(e) = &reply {
        warn!(%peer, error = %e, "skills from a session refused");
    }
    Json(reply).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// T215: a connection as `serve` accepts it sends at once, and still tells who called.
    #[tokio::test]
    async fn an_accepted_connection_sends_at_once() {
        let bound = || TcpListener::bind("127.0.0.1:0");
        let mut plain = bound().await.unwrap();
        let _client = TcpStream::connect(plain.local_addr().unwrap()).await.unwrap();
        assert!(!Listener::accept(&mut plain).await.0.nodelay().unwrap(), "the system already sends at once");
        let mut tapped = Direct(bound().await.unwrap()).tap_io(send_at_once);
        let client = TcpStream::connect(Listener::local_addr(&tapped).unwrap()).await.unwrap();
        let (socket, peer) = tapped.accept().await;
        assert!(socket.nodelay().unwrap());
        assert_eq!(peer, client.local_addr().unwrap());
    }

    /// T215: the connection `serve` itself accepted sends at once, looked up among this process's sockets by who called.
    #[cfg(unix)]
    #[tokio::test]
    async fn serve_accepts_connections_that_send_at_once() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = crate::repo_tmp("routes-nodelay");
        let core = Core::open(&dir, &dir, "tok".into(), std::ffi::OsString::new()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let served = tokio::spawn(serve(listener, core));
        client.write_all(b"GET /api/machines HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await.unwrap();
        assert!(client.read(&mut [0; 1024]).await.unwrap() > 0);
        let (caller, server) = (client.local_addr().unwrap(), client.peer_addr().unwrap());
        type Name = unsafe extern "C" fn(libc::c_int, *mut libc::sockaddr, *mut libc::socklen_t) -> libc::c_int;
        // Asks the system by number, which any number allows; a number that is no socket is passed over.
        let port = |fd: i32, name: Name| unsafe {
            let mut at: libc::sockaddr_in = std::mem::zeroed();
            let mut len = size_of_val(&at) as libc::socklen_t;
            (name(fd, (&raw mut at).cast(), &mut len) == 0 && i32::from(at.sin_family) == libc::AF_INET).then(|| u16::from_be(at.sin_port))
        };
        // Both ends: the system may give a caller of another server the same port.
        let called = |fd: &i32| port(*fd, libc::getpeername) == Some(caller.port()) && port(*fd, libc::getsockname) == Some(server.port());
        let sends_at_once = |fd: i32| unsafe {
            let mut on: libc::c_int = 0;
            let mut len = size_of_val(&on) as libc::socklen_t;
            assert_eq!(libc::getsockopt(fd, libc::IPPROTO_TCP, libc::TCP_NODELAY, (&raw mut on).cast(), &mut len), 0);
            on != 0
        };
        let most = unsafe { libc::getdtablesize() };
        let accepted: Vec<bool> = (0..most).filter(called).map(sends_at_once).collect();
        served.abort();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(accepted, [true], "each socket between the caller and this server on its side, and whether it sends at once");
    }
}

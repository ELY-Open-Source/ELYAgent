//! The loopback HTTP surface, every route behind the local token: the machine directory, the tunnel to this machine's protocol, and `ely ask` and `ely wait`.

use std::collections::HashMap;
use std::ffi::OsString;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::{HeaderMap, header};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use anyhow::Context;
use tracing::{error, info};

use crate::agents::Settings;
use crate::agents_cache::{CatalogCache, ScanCache};
use crate::link::{HelperStatus, LinkManager, TailscaleRuntime};
use crate::lock;
use crate::protocol::{DeployState, ErrorKind, Failure, LOCAL, Machine, fail as failure};
use crate::remote::Remote;
use crate::session::Sessions;
use crate::{home, text};
use crate::store::Event;

mod agent;
mod call;
mod conn;
mod routes;
mod schedule;

pub(crate) use conn::serve_tunnel;
pub use routes::serve;

const PAGE: usize = 200;
/// Serialized byte cap for one reply frame (and one thread.read page), half the 8 MiB message limit of NSH's WebSocket.
pub(crate) const PAGE_BYTES: usize = 4 << 20;
/// Room a reply frame keeps for its envelope around the result.
pub(crate) const ENVELOPE: usize = 256;

/// The session and thread whose new events a connection receives.
type Watch = Option<(String, String)>;

/// A thread.read running on the blocking pool, and the watch to put back if it fails.
struct Reading {
    id: u64,
    previous: Watch,
    task: JoinHandle<Result<Vec<Event>, Failure>>,
}

struct RemoteSlot {
    epoch: u64,
    dir_seq: u64,
    known_seq: u64,
    backend: Option<Arc<dyn Remote>>,
    known: Vec<Machine>,
}

pub struct Core {
    home: PathBuf,
    dir: PathBuf,
    token: String,
    name: String,
    /// The PATH agents are looked up on.
    path: OsString,
    sessions: Arc<Sessions>,
    settings: tokio::sync::Mutex<Settings>,
    /// In-memory PATH scan cache with single-flight deduplication.
    scan_cache: Arc<ScanCache>,
    /// In-memory and disk-persisted (`catalog-cache.json`) ACP model/level cache.
    catalog_cache: Arc<CatalogCache>,
    /// Added agents whose self-check is running, with the number of that run; only that run may store results.
    checking: Mutex<HashMap<String, u64>>,
    runs: AtomicU64,
    /// Active remote backend (Cloudflare or Tailscale) and its last known peer list.
    remote: Mutex<RemoteSlot>,
    /// Epoch signal notified whenever `set_remote` swaps or clears the remote backend so active tunnels close.
    remote_epoch: watch::Sender<u64>,
    /// Loopback HTTP port assigned by `Core::listen` (0 before listen).
    listen_port: AtomicU16,
    /// Persisted remote link credentials and active uplink supervisor.
    link: LinkManager,
    /// Notified by `POST /api/quit`: `ely up` stops as on ctrl-c.
    quit: tokio::sync::Notify,
    /// Wakes the automation scheduler after an automation is saved or deleted.
    schedule: tokio::sync::Notify,
    /// Why the automation scheduler is paused: a run it opened is not yet recorded.
    halted: Mutex<Option<String>>,
    deploy: Mutex<Option<DeployState>>,
}

impl Core {
    /// Loads agent settings and sessions from the data directory; catalogs are read with `home` as working directory, agents found on `path`.
    pub fn open(home: &Path, dir: &Path, token: String, path: OsString) -> anyhow::Result<Arc<Self>> {
        let settings = Settings::load(dir)?;
        let sessions = Sessions::open(&dir.join("sessions"), settings.clone())?;
        sessions.set_home(home);
        let scan_cache = Arc::new(ScanCache::new());
        let catalog_cache = CatalogCache::load(dir);
        sessions.set_caches(path.clone(), scan_cache.clone(), catalog_cache.clone());
        let link = LinkManager::open(dir);
        let name = gethostname::gethostname().to_string_lossy().into_owned();
        let (remote_epoch, _) = watch::channel(0u64);
        Ok(Arc::new(Self {
            home: home.to_owned(),
            dir: dir.to_owned(),
            token,
            name,
            path,
            sessions,
            settings: tokio::sync::Mutex::new(settings),
            scan_cache,
            catalog_cache,
            checking: Mutex::default(),
            runs: AtomicU64::new(0),
            remote: Mutex::new(RemoteSlot { epoch: 0, dir_seq: 0, known_seq: 0, backend: None, known: Vec::new() }),
            remote_epoch,
            listen_port: AtomicU16::new(0),
            link,
            quit: tokio::sync::Notify::new(),
            schedule: tokio::sync::Notify::new(),
            halted: Mutex::new(None),
            deploy: Mutex::new(None),
        }))
    }

    /// Resolves once `POST /api/quit` asked this Core to stop.
    pub async fn quitting(&self) {
        self.quit.notified().await
    }

    pub fn machine_name(&self) -> &str {
        &self.name
    }

    pub(crate) fn listen_port(&self) -> u16 {
        self.listen_port.load(Ordering::Acquire)
    }

    /// Starts the persisted remote link (if configured) by installing its remote backend and launching its supervisor.
    pub fn start_link(self: &Arc<Self>) {
        self.link.start(self, &self.dir, &self.name);
    }

    /// Stops any active remote uplink or tailnet helper cleanly.
    pub fn stop_link(&self) {
        self.link.stop(self);
    }

    pub(crate) fn mark_link_revoked(&self, flag: &Arc<AtomicBool>) {
        self.link.mark_revoked(self, flag);
    }

    pub(crate) fn update_tailscale_status(&self, rt: &TailscaleRuntime, st: HelperStatus, port: u16, token: &str) {
        self.link.update_tailscale_status(self, rt, st, port, token);
    }

    pub(crate) fn mark_tailscale_offline(&self, rt: &TailscaleRuntime) {
        self.link.mark_tailscale_offline(self, rt);
    }

    pub(crate) fn clear_tailscale_runtime(&self, rt: &TailscaleRuntime) {
        self.link.clear_tailscale_runtime(self, rt);
    }

    /// The link manager, with the dir and machine name `link.*` calls work with.
    pub(crate) fn link_home(&self) -> (&LinkManager, PathBuf, String) {
        (&self.link, self.dir.clone(), self.name.clone())
    }

    /// Sets where `link.deploy` stands and pushes it to this computer's connections.
    pub(crate) fn announce_deploy(&self, state: Option<DeployState>) {
        let mut current = self.deploy.lock().unwrap_or_else(|e| e.into_inner());
        *current = state.clone();
        self.sessions.announce(crate::session::Note::Deploy(state));
    }

    /// Clears a finished or failed deploy that `keep` no longer wants shown; a running one stays.
    pub(crate) fn clear_deploy(&self, keep: impl Fn(&DeployState) -> bool) {
        #[cfg(test)]
        if let Some(first) = tests::BEFORE_CLEAR.take() {
            first();
        }
        let mut current = self.deploy.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_ref().is_some_and(|s| !matches!(s, DeployState::Running { .. }) && !keep(s)) {
            *current = None;
            self.sessions.announce(crate::session::Note::Deploy(None));
        }
    }

    /// Where `link.deploy` stands for a new connection's hello; a phone code past its expiry is not shown.
    pub(crate) fn deploy_state(&self) -> Option<DeployState> {
        let current = self.deploy.lock().unwrap_or_else(|e| e.into_inner()).clone();
        current.filter(|s| !matches!(s, DeployState::Done { expires, .. } if *expires <= unix_ms()))
    }

    pub(crate) fn subscribe_remote_epoch(&self) -> watch::Receiver<u64> {
        self.remote_epoch.subscribe()
    }

    #[cfg(test)]
    pub(crate) fn deploy_lock(&self) -> std::sync::MutexGuard<'_, Option<DeployState>> {
        lock(&self.deploy)
    }

    #[cfg(test)]
    pub(crate) fn backend(&self) -> Option<Arc<dyn Remote>> {
        lock(&self.remote).backend.clone()
    }

    #[cfg(test)]
    pub(crate) fn know(&self, machines: Vec<Machine>) {
        lock(&self.remote).known = machines;
    }

    #[cfg(test)]
    pub(crate) fn known(&self) -> Vec<Machine> {
        lock(&self.remote).known.clone()
    }

    #[cfg(test)]
    pub(crate) fn has_remote(&self) -> bool {
        lock(&self.remote).backend.is_some()
    }

    /// Installs or clears the remote backend used to list and tunnel to other machines, and forgets the machines known; active remote tunnels close immediately.
    pub fn set_remote(&self, backend: Option<Arc<dyn Remote>>) {
        self.swap_remote(backend, false);
    }

    /// As `set_remote`; with `keep` the machines known stay listed, offline until the directory is read again.
    pub(crate) fn swap_remote(&self, backend: Option<Arc<dyn Remote>>, keep: bool) {
        let mut slot = lock(&self.remote);
        slot.epoch += 1;
        slot.dir_seq = 0;
        slot.known_seq = 0;
        slot.backend = backend;
        if !keep {
            slot.known.clear();
        }
        for m in &mut slot.known {
            m.online = false;
        }
        self.remote_epoch.send_replace(slot.epoch);
    }

    fn machine(&self) -> Machine {
        Machine { id: LOCAL.to_owned(), name: self.name.clone(), online: true, login: None }
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        let given = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
        given.is_some_and(|g| same(g.as_bytes(), self.token.as_bytes()))
    }

    /// Listens on a loopback port, names it with the token in `<dir>/core.json`, then continues the Goal sessions the last Core left running, so their `ely tasks` reaches this Core.
    pub async fn listen(&self, dir: &Path) -> anyhow::Result<TcpListener> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.context(text::ERR_LISTEN)?;
        let addr = listener.local_addr().context(text::ERR_LISTEN)?;
        self.listen_port.store(addr.port(), Ordering::Release);
        let file = home::write_core_file(dir, addr.port(), &self.token)?;
        info!(%addr, file = %file.display(), "listening");
        self.sessions.resume();
        tokio::spawn(Sessions::rest(Arc::downgrade(&self.sessions)));
        Ok(listener)
    }

}

/// Runs a request's file or process work on the blocking pool; a panic there fails the request.
async fn blocking<T: Send + 'static>(method: &'static str, work: impl FnOnce() -> Result<T, Failure> + Send + 'static) -> Result<T, Failure> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|e| {
        error!(method, error = %e, "blocking task failed");
        Err(failure(ErrorKind::Io, format!("{method} task failed: {e}")))
    })
}

/// Compares in time independent of where the first difference is.
pub(crate) fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Now as Unix milliseconds.
pub(crate) fn unix_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// What `Core::clear_deploy` runs first, once, on this thread.
        pub(super) static BEFORE_CLEAR: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
    }

    #[test]
    fn concurrent_set_remote_never_desyncs_watch_epoch() {
        let dir = crate::repo_tmp("server-epoch");
        let core = Core::open(&dir, &dir, "tok".to_owned(), OsString::new()).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let (c1, c2, b1, b2) = (core.clone(), core.clone(), barrier.clone(), barrier.clone());
        let t1 = std::thread::spawn(move || {
            for _ in 0..6000 {
                b1.wait();
                c1.set_remote(None);
                b1.wait();
            }
        });
        let t2 = std::thread::spawn(move || {
            for _ in 0..6000 {
                b2.wait();
                c2.set_remote(None);
                b2.wait();
            }
        });
        for round in 0..6000 {
            barrier.wait();
            barrier.wait();
            let slot_epoch = lock(&core.remote).epoch;
            let watch_epoch = *core.remote_epoch.borrow();
            assert_eq!(watch_epoch, slot_epoch, "watch epoch desynced at round {round}");
        }
        t1.join().unwrap();
        t2.join().unwrap();
        drop(core);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_failed_manual_connect_keeps_the_deploy_and_its_phone_code() {
        let dir = crate::repo_tmp("server-deploy-kept");
        let core = Core::open(&dir, &dir, "tok".to_owned(), OsString::new()).unwrap();
        let done = DeployState::Done { started: 1, url: "https://ely-hub.example.workers.dev".into(), code: "ABCD2345".into(), expires: unix_ms() + 600_000 };
        core.announce_deploy(Some(done.clone()));
        let choice = crate::protocol::LinkChoice::Cloudflare { url: "https://other.example.workers.dev".into(), code: "x".into() };
        let r = core.call(crate::protocol::Call::LinkSet(choice), true).await;
        let kept = core.deploy_state();
        drop(core);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(r.is_err(), "{r:?}");
        assert_eq!(kept, Some(done));
    }

    /// I51 (B739): connecting by hand clears the outcome of the deploy before it; the reason of a deploy that starts and fails just as that is cleared stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn i51_connecting_clears_only_the_deploy_before_it() {
        let dir = crate::repo_tmp("server-deploy-connect");
        // A file in the hub folder's place fails every deploy as it starts.
        std::fs::write(dir.join("hub"), "").unwrap();
        let hub = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", hub.local_addr().unwrap());
        let pair = axum::routing::post(|| async { axum::Json(serde_json::json!({"id": "m_1", "token": "t", "kind": "machine"})) });
        let hub = tokio::spawn(async move { axum::serve(hub, axum::Router::new().route("/api/pair", pair)).await });
        let core = Core::open(&dir, &dir, "tok".to_owned(), OsString::new()).unwrap();
        core.announce_deploy(Some(DeployState::Failed { started: 1, message: "before".into() }));
        let (tell, told) = std::sync::mpsc::channel();
        let other = core.clone();
        BEFORE_CLEAR.set(Some(Box::new(move || {
            let ran = other.link.start_deploy(&other).is_ok();
            let start = std::time::Instant::now();
            while ran && matches!(other.deploy_state(), Some(DeployState::Running { .. })) {
                assert!(start.elapsed() < std::time::Duration::from_secs(30), "the deploy never failed");
                std::thread::yield_now();
            }
            tell.send(ran.then(|| other.deploy_state()).flatten()).unwrap();
        })));
        let r = core.call(crate::protocol::Call::LinkSet(crate::protocol::LinkChoice::Cloudflare { url, code: "ABCD2345".into() }), true).await;
        let (left, after) = (told.try_recv(), core.deploy_state());
        core.stop_link();
        hub.abort();
        drop(core);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(r.is_ok(), "{r:?}");
        let left = left.expect("connecting clears the deploy before it");
        assert!(left.as_ref().is_none_or(|s| matches!(s, DeployState::Failed { started, message } if *started > 1 && message.contains("create hub folder"))), "{left:?}");
        assert_eq!(after, left, "what the other deploy left, or nothing when it was refused");
    }

    /// I43 (V56): agents.login on an agent that never answers initialize fails after OPEN instead of holding the request forever.
    #[tokio::test(start_paused = true)]
    async fn a_login_on_an_agent_that_never_initializes_fails_after_open() {
        let dir = crate::repo_tmp("server-mute-login");
        #[cfg(windows)]
        let (agent, body) = (dir.join("mute.cmd"), "@ping -n 8 127.0.0.1 >nul\r\n");
        #[cfg(unix)]
        let (agent, body) = (dir.join("mute"), "#!/bin/sh\nsleep 7\n");
        crate::write_script(&agent, body);
        let command = agent.to_str().unwrap().to_owned();
        let decl = crate::agents::Decl { id: "mute".into(), name: "Mute".into(), command: vec![command.clone()], detect: command, main: Default::default(), worker: Default::default() };
        let mut settings = Settings::load(&dir).unwrap();
        settings.add_custom(decl).unwrap();
        settings.save(&dir).unwrap();
        let core = Core::open(&dir, &dir, "tok".to_owned(), OsString::new()).unwrap();
        let (paused, real) = (tokio::time::Instant::now(), std::time::Instant::now());
        let r = core.login("mute", "ely-login").await;
        let (waited, took) = (paused.elapsed(), real.elapsed());
        drop(core);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(r.as_ref().is_err_and(|e| e.message.contains("no answer to initialize within 300 s")), "{r:?}");
        assert!(waited >= crate::acp::OPEN && took < std::time::Duration::from_secs(5), "{waited:?} {took:?}");
    }
}

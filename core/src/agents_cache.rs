//! In-memory PATH scan cache and persisted per-model ACP catalog cache, both with single-flight deduplication.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::UNIX_EPOCH;

use agent_client_protocol::v1::schema::SessionConfigOption;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::task::JoinSet;
use tracing::{debug, info, warn};

use crate::acp::{AcpError, Caps, Choice};
use crate::agents::{self, AgentError, Catalog, Decl, Found};
use crate::home;

const CATALOG_CACHE_FILE: &str = "catalog-cache.json";

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_ns: Option<u128>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    let modified_ns = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos());
    Some(FileStamp { len: meta.len(), modified_ns })
}

#[derive(Debug, Clone)]
struct ScanEntry {
    stamp: FileStamp,
    version: Result<String, String>,
    seq: u64,
}

struct InflightScan {
    seq: u64,
    stamp: Option<FileStamp>,
    rx: watch::Receiver<Option<Result<String, String>>>,
}

struct ScanState {
    entries: HashMap<PathBuf, ScanEntry>,
    inflight: HashMap<PathBuf, InflightScan>,
}

/// Removes an in-flight scan entry on drop unless a newer probe replaced it.
struct ScanGuard {
    cache: Arc<ScanCache>,
    path: PathBuf,
    seq: u64,
}

impl Drop for ScanGuard {
    fn drop(&mut self) {
        let mut s = lock(&self.cache.state);
        if s.inflight.get(&self.path).is_some_and(|e| e.seq == self.seq) {
            s.inflight.remove(&self.path);
        }
    }
}

/// In-memory cache of `<cli> --version` probes keyed by resolved path, file size, and mtime, with single-flight dedup.
pub struct ScanCache {
    state: Mutex<ScanState>,
    next_seq: AtomicU64,
}

impl Default for ScanCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ScanCache {
    pub fn new() -> Self {
        Self { state: Mutex::new(ScanState { entries: HashMap::new(), inflight: HashMap::new() }), next_seq: AtomicU64::new(1) }
    }

    /// Resolves every declaration on `path_env` and probes `--version` only on cache miss, file change, or `refresh`.
    pub async fn scan(self: &Arc<Self>, decls: &[Decl], path_env: &OsStr, refresh: bool) -> Result<Vec<Found>, AcpError> {
        let path_owned = path_env.to_os_string();
        let pairs: Vec<(usize, String, String)> = decls.iter().enumerate().map(|(i, d)| (i, d.id.clone(), d.detect.clone())).collect();
        let resolved = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for (i, id, detect) in pairs {
                match which::which_in(&detect, Some(&path_owned), ".") {
                    Ok(path) => {
                        let stamp = file_stamp(&path);
                        out.push((i, id, path, stamp));
                    }
                    Err(e) => {
                        if refresh {
                            info!(agent = %id, %detect, error = %e, "agent not installed");
                        } else {
                            debug!(agent = %id, %detect, error = %e, "agent not installed");
                        }
                    }
                }
            }
            out
        })
        .await
        .map_err(|e| AcpError::Agent(format!("agent path lookup failed: {e}")))?;

        let mut ready: Vec<(usize, Found)> = Vec::with_capacity(resolved.len());
        let mut to_probe: Vec<(usize, String, PathBuf, Option<FileStamp>)> = Vec::new();
        for (i, id, path, stamp) in resolved {
            if !refresh
                && let Some(ref st) = stamp
                && let Some(version) = lock(&self.state).entries.get(&path).filter(|e| e.stamp == *st).map(|e| e.version.clone())
            {
                ready.push((i, Found { id, path, version }));
                continue;
            }
            to_probe.push((i, id, path, stamp));
        }

        if !to_probe.is_empty() {
            #[cfg(windows)]
            crate::job::contain().map_err(AcpError::ProcessGroup)?;
            let mut jobs = JoinSet::new();
            for (i, id, path, stamp) in to_probe {
                let cache = self.clone();
                jobs.spawn(async move {
                    let version = cache.probe_one(&id, &path, stamp, refresh).await;
                    (i, Found { id, path, version })
                });
            }
            ready.extend(jobs.join_all().await);
        }

        ready.sort_by_key(|(i, _)| *i);
        Ok(ready.into_iter().map(|(_, f)| f).collect())
    }

    /// Probes one declaration, returning `AgentError::NotInstalled` when it is absent from `path_env`.
    pub async fn installed(self: &Arc<Self>, decl: &Decl, path_env: &OsStr, refresh: bool) -> Result<Found, crate::protocol::Failure> {
        let found = self.scan(std::slice::from_ref(decl), path_env, refresh).await?;
        found.into_iter().next().ok_or_else(|| AgentError::NotInstalled(decl.id.clone()).into())
    }

    async fn probe_one(self: &Arc<Self>, id: &str, path: &Path, stamp: Option<FileStamp>, refresh: bool) -> Result<String, String> {
        let mut force = refresh;
        let mut wanted = stamp;
        loop {
            let role = {
                let mut s = lock(&self.state);
                if !force
                    && let Some(ref st) = wanted
                    && let Some(e) = s.entries.get(path)
                    && e.stamp == *st
                {
                    return e.version.clone();
                }
                // Single-flight joins any in-flight probe with the same live file stamp (even on refresh), never an older file version.
                if wanted.is_some()
                    && let Some(existing) = s.inflight.get(path)
                    && existing.stamp == wanted
                {
                    Err(existing.rx.clone())
                } else {
                    let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
                    let (tx, rx) = watch::channel(None);
                    s.inflight.insert(path.to_path_buf(), InflightScan { seq, stamp: wanted.clone(), rx });
                    Ok((seq, tx))
                }
            };
            match role {
                Err(mut rx) => {
                    if rx.wait_for(Option::is_some).await.is_ok()
                        && let Some(version) = rx.borrow().clone()
                    {
                        return version;
                    }
                    force = false;
                    wanted = file_stamp(path);
                }
                Ok((seq, tx)) => {
                    let _guard = ScanGuard { cache: self.clone(), path: path.to_path_buf(), seq };
                    let before = wanted.clone().or_else(|| file_stamp(path));
                    let version = agents::probe_version(path).await;
                    let after = file_stamp(path);
                    match &version {
                        Ok(v) => info!(agent = %id, path = %path.display(), version = %v, "agent found"),
                        Err(e) => warn!(agent = %id, path = %path.display(), error = %e, "agent found; version unknown"),
                    }
                    if let (Some(b), Some(a)) = (before, after)
                        && b == a
                    {
                        let mut s = lock(&self.state);
                        if s.entries.get(path).is_none_or(|e| e.seq <= seq) {
                            s.entries.insert(path.to_path_buf(), ScanEntry { stamp: a, version: version.clone(), seq });
                        }
                    }
                    tx.send_replace(Some(version.clone()));
                    return version;
                }
            }
        }
    }
}

/// Persisted ACP catalog entry for one agent, with thought levels stored per model id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedCatalog {
    pub decl: Decl,
    pub found: Found,
    #[serde(default)]
    pub models: Vec<Choice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub levels_by_model: BTreeMap<String, Vec<Choice>>,
}

/// An agent's capabilities from its latest `initialize`, independent of its model catalog; `seq` orders writes within one Core run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CachedCaps {
    decl: Decl,
    found: Found,
    caps: Caps,
    /// The latest handshake or prompt asked for a login.
    #[serde(default)]
    login: bool,
    #[serde(skip)]
    seq: u64,
}

/// The `catalog-cache.json` layout as read.
#[derive(Deserialize)]
struct Saved {
    entries: BTreeMap<String, CachedCatalog>,
    caps: BTreeMap<String, CachedCaps>,
}

/// The `catalog-cache.json` layout as written.
#[derive(Serialize)]
struct Saving<'a> {
    entries: &'a BTreeMap<String, CachedCatalog>,
    caps: &'a BTreeMap<String, CachedCaps>,
}

impl Opening {
    pub fn of<T>(res: &Result<T, AcpError>) -> Self {
        match res {
            Ok(_) => Self::Opened,
            Err(AcpError::NeedsLogin(_)) => Self::NeedsLogin,
            Err(_) => Self::Failed,
        }
    }
}

impl CachedCatalog {
    fn to_catalog(&self) -> Catalog {
        let key = level_key(self.current.as_deref());
        let levels = self.levels_by_model.get(key).cloned().unwrap_or_default();
        Catalog { models: self.models.clone(), current: self.current.clone(), levels }
    }
}

pub(crate) fn level_key(model: Option<&str>) -> &str {
    model.unwrap_or("")
}

struct InflightCatalog {
    seq: u64,
    decl: Decl,
    found: Found,
    rx: watch::Receiver<Option<Result<Catalog, AcpError>>>,
}

struct CatalogState {
    entries: BTreeMap<String, CachedCatalog>,
    inflight: HashMap<String, InflightCatalog>,
    /// Generation of the latest `remove(id)`; blocks older probes/merges from resurrecting a deleted agent.
    removed_seqs: HashMap<String, u64>,
    /// Generation of the latest `models`/`current` write per agent.
    models_seqs: HashMap<String, u64>,
    /// Generation of the latest `levels` write per `(agent_id, model_key)`.
    level_seqs: HashMap<(String, String), u64>,
    caps: BTreeMap<String, CachedCaps>,
}

/// How the session step after the `initialize` that produced capabilities ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opening {
    Opened,
    NeedsLogin,
    Failed,
}

/// Removes an in-flight catalog probe on drop unless a newer probe replaced it.
struct CatalogGuard {
    cache: Arc<CatalogCache>,
    id: String,
    seq: u64,
}

impl Drop for CatalogGuard {
    fn drop(&mut self) {
        let mut s = lock(&self.cache.state);
        if s.inflight.get(&self.id).is_some_and(|e| e.seq == self.seq) {
            s.inflight.remove(&self.id);
        }
    }
}

/// In-memory and disk-persisted (`catalog-cache.json`, 0600) ACP catalog cache with a single write path.
pub struct CatalogCache {
    path: PathBuf,
    state: Mutex<CatalogState>,
    next_seq: AtomicU64,
}

impl CatalogCache {
    /// Loads `<dir>/catalog-cache.json`; a missing, unreadable, or corrupt file falls back to an empty cache with a warning.
    pub fn load(dir: &Path) -> Arc<Self> {
        let path = dir.join(CATALOG_CACHE_FILE);
        let empty = || Saved { entries: BTreeMap::new(), caps: BTreeMap::new() };
        let saved = match fs::read(&path) {
            Ok(body) => match serde_json::from_slice::<Saved>(&body) {
                Ok(saved) => saved,
                Err(e) => {
                    warn!(path = %path.display(), error = %e, "ignoring corrupt or old-format catalog cache");
                    empty()
                }
            },
            Err(e) if e.kind() == ErrorKind::NotFound => empty(),
            Err(e) => {
                warn!(path = %path.display(), error = %e, "ignoring unreadable catalog cache");
                empty()
            }
        };
        Arc::new(Self {
            path,
            state: Mutex::new(CatalogState {
                entries: saved.entries,
                inflight: HashMap::new(),
                removed_seqs: HashMap::new(),
                models_seqs: HashMap::new(),
                level_seqs: HashMap::new(),
                caps: saved.caps,
            }),
            next_seq: AtomicU64::new(1),
        })
    }

    /// Allocates a monotonic generation before an ACP call or scan so late results cannot resurrect a removed agent.
    pub fn next_generation(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Returns the cached catalog when its declaration and installed CLI still match.
    pub fn get(&self, decl: &Decl, found: &Found) -> Option<Catalog> {
        lock(&self.state)
            .entries
            .get(&decl.id)
            .filter(|e| e.decl == *decl && e.found == *found)
            .map(CachedCatalog::to_catalog)
    }

    /// Returns a cached catalog for display, permitting a same-path stale hit (`fresh = false`) across CLI patch updates.
    pub fn get_with_stale(&self, decl: &Decl, found: &Found) -> Option<(Catalog, bool)> {
        let state = lock(&self.state);
        let entry = state.entries.get(&decl.id)?;
        if entry.decl != *decl {
            return None;
        }
        if entry.found == *found {
            Some((entry.to_catalog(), true))
        } else if entry.found.path == found.path {
            Some((entry.to_catalog(), false))
        } else {
            None
        }
    }

    /// Capabilities for gating controls, only when recorded for this declaration and installed CLI.
    /// Whether the latest handshake or prompt of this declaration and CLI asked for a login.
    pub fn login(&self, decl: &Decl, found: &Found) -> bool {
        lock(&self.state).caps.get(&decl.id).is_some_and(|c| c.decl == *decl && c.found == *found && c.login)
    }

    /// Marks a recorded agent as needing a login after a prompt asked for one; a newer handshake wins.
    pub fn mark_login(&self, decl: &Decl, found: &Found, seq: u64) {
        let mut s = lock(&self.state);
        let Some(c) = s.caps.get_mut(&decl.id).filter(|c| c.decl == *decl && c.found == *found && c.seq < seq) else {
            return debug!(agent = %decl.id, seq, "login mark dropped: no current capabilities");
        };
        c.seq = seq;
        if !c.login {
            c.login = true;
            info!(agent = %decl.id, "agent needs a login");
            self.save_locked(&s);
        }
    }

    pub fn caps(&self, decl: &Decl, found: &Found) -> Option<Caps> {
        lock(&self.state).caps.get(&decl.id).filter(|c| c.decl == *decl && c.found == *found).map(|c| c.caps.clone())
    }

    /// Returns cached model choices for validation when enabling a model.
    pub fn models(&self, decl: &Decl, found: &Found) -> Option<Vec<Choice>> {
        lock(&self.state)
            .entries
            .get(&decl.id)
            .filter(|e| e.decl == *decl && e.found == *found)
            .map(|e| e.models.clone())
    }

    /// Returns cached model choices including a same-path stale entry so toggling a displayed model works while background refresh runs.
    pub fn models_with_stale(&self, decl: &Decl, found: &Found) -> Option<Vec<Choice>> {
        let state = lock(&self.state);
        let entry = state.entries.get(&decl.id)?;
        if entry.decl == *decl && (entry.found == *found || entry.found.path == found.path) {
            Some(entry.models.clone())
        } else {
            None
        }
    }

    /// Returns cached thought levels recorded for a specific model id.
    pub fn levels_for(&self, decl: &Decl, found: &Found, model: &str) -> Option<Vec<Choice>> {
        lock(&self.state)
            .entries
            .get(&decl.id)
            .filter(|e| e.decl == *decl && e.found == *found)
            .and_then(|e| e.levels_by_model.get(model).cloned())
    }

    /// Returns the cached catalog or probes the agent once (single-flight deduping even concurrent `refresh: true`), then saves through the single writer.
    pub async fn load_or_probe(self: &Arc<Self>, decl: &Decl, found: &Found, cwd: &Path, refresh: bool, seq: u64) -> Result<Catalog, AcpError> {
        let mut force = refresh;
        loop {
            let role = {
                let mut s = lock(&self.state);
                if s.removed_seqs.get(&decl.id).is_some_and(|&removed| seq <= removed) {
                    return Err(AcpError::Agent(format!("agent {} was removed before catalog probe", decl.id)));
                }
                if !force
                    && let Some(hit) = s.entries.get(&decl.id).filter(|e| e.decl == *decl && e.found == *found)
                    && s.caps.get(&decl.id).is_some_and(|c| c.decl == *decl && c.found == *found)
                {
                    return Ok(hit.to_catalog());
                }
                if let Some(existing) = s.inflight.get(&decl.id)
                    && existing.decl == *decl
                    && existing.found == *found
                    && !(refresh && existing.seq < seq)
                {
                    Err(existing.rx.clone())
                } else {
                    let (tx, rx) = watch::channel(None);
                    s.inflight.insert(decl.id.clone(), InflightCatalog { seq, decl: decl.clone(), found: found.clone(), rx });
                    Ok(tx)
                }
            };
            match role {
                Err(mut rx) => {
                    if rx.wait_for(Option::is_some).await.is_ok()
                        && let Some(res) = rx.borrow().clone()
                    {
                        return res;
                    }
                    force = false;
                }
                Ok(tx) => {
                    let _guard = CatalogGuard { cache: self.clone(), id: decl.id.clone(), seq };
                    let (caps, res) = agents::catalog(decl, cwd).await;
                    if let Ok(catalog) = &res {
                        self.store_catalog(decl.clone(), found.clone(), catalog, seq);
                    }
                    if let Some(caps) = caps {
                        self.store_caps(decl, found, caps, Opening::of(&res), seq);
                    }
                    tx.send_replace(Some(res.clone()));
                    return res;
                }
            }
        }
    }

    /// Opportunistically merges live `open_session` / `set_config` options; `spawn_seq` guards against deletion or CLI upgrades while `write_seq` orders updates for the same CLI.
    pub fn merge_options(&self, decl: Decl, found: Found, options: &[SessionConfigOption], spawn_seq: u64, write_seq: u64) {
        let catalog = agents::read(options);
        if catalog.models.is_empty() && catalog.current.is_none() && catalog.levels.is_empty() {
            return;
        }
        self.apply_catalog(decl, found, &catalog, spawn_seq, write_seq, true);
    }

    /// Drops a removed custom agent from the cache and records a deletion generation blocking in-flight writes.
    pub fn remove(&self, id: &str) {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let mut s = lock(&self.state);
        s.inflight.remove(id);
        s.removed_seqs.insert(id.to_owned(), seq);
        s.models_seqs.remove(id);
        s.level_seqs.retain(|(agent, _), _| agent != id);
        let had_caps = s.caps.remove(id).is_some();
        if s.entries.remove(id).is_some() || had_caps {
            self.save_locked(&s);
        }
    }

    fn store_catalog(&self, decl: Decl, found: Found, catalog: &Catalog, seq: u64) {
        self.apply_catalog(decl, found, catalog, seq, seq, false);
    }

    /// Single write path for capabilities and login state: the newest `seq` wins per declaration and CLI; when no session opened, known session modes are kept, and so is the login state unless the agent asked for one.
    pub fn store_caps(&self, decl: &Decl, found: &Found, mut caps: Caps, opening: Opening, seq: u64) {
        let mut s = lock(&self.state);
        if s.removed_seqs.get(&decl.id).is_some_and(|&r| r > seq) {
            return;
        }
        let latest = s.caps.get(&decl.id);
        if latest.is_some_and(|p| p.seq > seq) {
            return debug!(agent = %decl.id, seq, "late capabilities dropped");
        }
        let prev = latest.filter(|c| c.decl == *decl && c.found == *found);
        if opening != Opening::Opened && let Some(p) = prev {
            caps.modes = p.caps.modes.clone();
        }
        let login = match opening {
            Opening::Opened => false,
            Opening::NeedsLogin => true,
            Opening::Failed => prev.is_some_and(|p| p.login),
        };
        let changed = prev.is_none_or(|p| p.caps != caps || p.login != login);
        if prev.is_none_or(|p| p.login != login) {
            info!(agent = %decl.id, login, "agent login state recorded");
        }
        s.caps.insert(decl.id.clone(), CachedCaps { decl: decl.clone(), found: found.clone(), caps, login, seq });
        if changed {
            self.save_locked(&s);
        }
    }

    fn apply_catalog(&self, decl: Decl, found: Found, catalog: &Catalog, spawn_seq: u64, write_seq: u64, preserve_empty_models: bool) {
        let mut s = lock(&self.state);
        if s.removed_seqs.get(&decl.id).is_some_and(|&r| r > spawn_seq) {
            return;
        }
        let id = decl.id.clone();
        match s.entries.get(&id).cloned() {
            Some(prev) if prev.decl == decl && prev.found == found => {
                let mut merged = prev.clone();
                if s.models_seqs.get(&id).is_none_or(|&m| m <= write_seq) {
                    if !preserve_empty_models || !catalog.models.is_empty() {
                        merged.models = catalog.models.clone();
                    }
                    if !preserve_empty_models || catalog.current.is_some() {
                        merged.current = catalog.current.clone();
                    }
                    s.models_seqs.insert(id.clone(), write_seq);
                }
                let model_key = level_key(catalog.current.as_deref().or(merged.current.as_deref())).to_owned();
                let lkey = (id.clone(), model_key.clone());
                if s.level_seqs.get(&lkey).is_none_or(|&l| l <= write_seq) {
                    merged.levels_by_model.insert(model_key, catalog.levels.clone());
                    s.level_seqs.insert(lkey, write_seq);
                }
                if merged != prev {
                    s.entries.insert(id, merged);
                    self.save_locked(&s);
                }
            }
            _ => {
                if s.models_seqs.get(&id).is_some_and(|&m| m > spawn_seq) {
                    return;
                }
                let model_key = level_key(catalog.current.as_deref()).to_owned();
                let mut levels_by_model = BTreeMap::new();
                levels_by_model.insert(model_key.clone(), catalog.levels.clone());
                let entry = CachedCatalog {
                    decl,
                    found,
                    models: catalog.models.clone(),
                    current: catalog.current.clone(),
                    levels_by_model,
                };
                s.models_seqs.insert(id.clone(), spawn_seq);
                s.level_seqs.retain(|(agent, _), _| agent != &id);
                s.level_seqs.insert((id.clone(), model_key), spawn_seq);
                s.entries.insert(id, entry);
                self.save_locked(&s);
            }
        }
    }

    /// Single write path for `catalog-cache.json` (0600 atomic write); failures warn and never break callers.
    fn save_locked(&self, s: &CatalogState) {
        match serde_json::to_vec_pretty(&Saving { entries: &s.entries, caps: &s.caps }) {
            Ok(body) => {
                if let Err(e) = home::write_file(&self.path, &body) {
                    warn!(path = %self.path.display(), error = %format!("{e:#}"), "cannot save catalog cache");
                }
            }
            Err(e) => warn!(path = %self.path.display(), error = %e, "cannot serialize catalog cache"),
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::Params;
    use agent_client_protocol::v1::schema::{
        SessionConfigKind, SessionConfigOptionCategory, SessionConfigSelect, SessionConfigSelectOption, SessionConfigSelectOptions,
    };

    fn test_decl(id: &str, detect: &str) -> Decl {
        Decl {
            id: id.to_owned(),
            name: id.to_owned(),
            detect: detect.to_owned(),
            command: vec![detect.to_owned(), "acp".to_owned()],
            main: Params::default(),
            worker: Params::default(),
        }
    }

    fn write_counter_cli(dir: &Path, name: &str, counter: &Path, version: &str) -> PathBuf {
        #[cfg(windows)]
        let path = {
            let p = dir.join(format!("{name}.cmd"));
            let body = format!("@echo off\r\necho x>>\"{}\"\r\necho {version}\r\n", counter.display());
            fs::write(&p, body).unwrap();
            p
        };
        #[cfg(unix)]
        let path = {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(name);
            let body = format!("#!/bin/sh\necho x >> \"{}\"\necho {version}\n", counter.display());
            fs::write(&p, body).unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        path
    }

    fn write_gated_cli(dir: &Path, name: &str, counter: &Path, started: &Path, gate: &Path, version: &str) -> PathBuf {
        #[cfg(windows)]
        let path = {
            let p = dir.join(format!("{name}.cmd"));
            let body = format!(
                "@echo off\r\necho x>>\"{}\"\r\necho go>\"{}\"\r\n:wait\r\nif not exist \"{}\" (\r\n  powershell -NoProfile -Command \"Start-Sleep -Milliseconds 30\"\r\n  goto wait\r\n)\r\necho {version}\r\n",
                counter.display(),
                started.display(),
                gate.display(),
            );
            fs::write(&p, body).unwrap();
            p
        };
        #[cfg(unix)]
        let path = {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(name);
            let body = format!(
                "#!/bin/sh\necho x >> \"{}\"\necho go > \"{}\"\nwhile [ ! -f \"{}\" ]; do sleep 0.03; done\necho {version}\n",
                counter.display(),
                started.display(),
                gate.display(),
            );
            fs::write(&p, body).unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        path
    }

    fn count_lines(path: &Path) -> usize {
        fs::read_to_string(path).map(|s| s.lines().count()).unwrap_or(0)
    }

    fn make_options(models: &[(&str, &str)], current: &str, levels: &[(&str, &str)], current_level: &str) -> Vec<SessionConfigOption> {
        let model_opts: Vec<_> = models.iter().map(|(id, name)| SessionConfigSelectOption::new((*id).to_owned(), (*name).to_owned())).collect();
        let mut model = SessionConfigOption::new(
            "model",
            "Model",
            SessionConfigKind::Select(SessionConfigSelect::new(current.to_owned(), SessionConfigSelectOptions::Ungrouped(model_opts))),
        );
        model.category = Some(SessionConfigOptionCategory::Model);

        let level_opts: Vec<_> = levels.iter().map(|(id, name)| SessionConfigSelectOption::new((*id).to_owned(), (*name).to_owned())).collect();
        let mut level = SessionConfigOption::new(
            "thought_level",
            "Level",
            SessionConfigKind::Select(SessionConfigSelect::new(current_level.to_owned(), SessionConfigSelectOptions::Ungrouped(level_opts))),
        );
        level.category = Some(SessionConfigOptionCategory::ThoughtLevel);
        vec![model, level]
    }

    #[tokio::test]
    async fn scan_cache_hits_dedups_concurrent_refresh_and_separates_in_place_upgrade() {
        let dir = crate::repo_tmp("scan-cache");
        let counter = dir.join("hits.txt");
        let started = dir.join("started.txt");
        let gate = dir.join("gate.txt");
        let cli = write_gated_cli(&dir, "fakecli", &counter, &started, &gate, "1.0.0");
        let decl = test_decl("fakecli", "fakecli");
        let cache = Arc::new(ScanCache::new());

        // Concurrent refresh=true calls on the same unchanged file share one single-flight probe.
        let c1 = cache.clone();
        let d1 = decl.clone();
        let dir1 = dir.clone();
        let t1 = tokio::spawn(async move { c1.scan(std::slice::from_ref(&d1), dir1.as_os_str(), true).await.unwrap() });
        for _ in 0..200 {
            if started.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(started.exists(), "first refresh probe must be running");
        let c2 = cache.clone();
        let d2 = decl.clone();
        let dir2 = dir.clone();
        let t2 = tokio::spawn(async move { c2.scan(std::slice::from_ref(&d2), dir2.as_os_str(), true).await.unwrap() });
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        fs::write(&gate, b"open").unwrap();
        let (r1, r2) = (t1.await.unwrap(), t2.await.unwrap());
        assert_eq!(r1[0].version, Ok("1.0.0".to_owned()));
        assert_eq!(r2[0].version, Ok("1.0.0".to_owned()));
        assert_eq!(count_lines(&counter), 1, "concurrent refresh=true probes must single-flight into one process");

        // Cached read hits without spawning.
        let hit = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
        assert_eq!(hit[0].version, Ok("1.0.0".to_owned()));
        assert_eq!(count_lines(&counter), 1);

        // In-place upgrade v1 -> v2 while v1 probe is in-flight: new caller must NOT join v1 and must observe v2.
        fs::remove_file(&started).unwrap();
        fs::remove_file(&gate).unwrap();
        let c3 = cache.clone();
        let d3 = decl.clone();
        let dir3 = dir.clone();
        let t_v1 = tokio::spawn(async move { c3.scan(std::slice::from_ref(&d3), dir3.as_os_str(), true).await.unwrap() });
        for _ in 0..200 {
            if started.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(started.exists(), "v1 probe must be running");
        write_counter_cli(&dir, "fakecli", &counter, "2.0.0-upgraded");
        let v2_res = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
        assert_eq!(v2_res[0].version, Ok("2.0.0-upgraded".to_owned()), "caller after in-place upgrade must not reuse v1 probe");
        fs::write(&gate, b"open").unwrap();
        let _ = t_v1.await.unwrap();
        let after = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
        assert_eq!(after[0].version, Ok("2.0.0-upgraded".to_owned()), "late v1 completion must not clobber v2 cache");

        fs::remove_file(&cli).unwrap();
        let gone = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
        assert!(gone.is_empty(), "removed CLI must disappear immediately via which_in");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn catalog_cache_merges_concurrent_models_blocks_stale_resurrection_and_recovers_corrupt_file() {
        let dir = crate::repo_tmp("catalog-cache");
        let decl = test_decl("claude", "claude");
        let found = Found { id: "claude".to_owned(), path: PathBuf::from("/bin/claude"), version: Ok("1.0".to_owned()) };

        let cache = CatalogCache::load(&dir);
        let opts_a = make_options(&[("alpha", "Alpha"), ("beta", "Beta")], "alpha", &[("low", "Low"), ("high", "High")], "high");
        let opts_b = make_options(&[("alpha", "Alpha"), ("beta", "Beta")], "beta", &[("med", "Med")], "med");
        let opts_a_old = make_options(&[("alpha", "Alpha"), ("beta", "Beta")], "alpha", &[("stale", "Stale")], "stale");

        // Allocate generations: alpha_old(1) < alpha_new(2) < beta(3); beta finishes first, then alpha_new, then alpha_old.
        let g_old = cache.next_generation();
        let g_alpha = cache.next_generation();
        let g_beta = cache.next_generation();
        cache.merge_options(decl.clone(), found.clone(), &opts_b, g_beta, g_beta);
        cache.merge_options(decl.clone(), found.clone(), &opts_a, g_alpha, g_alpha);
        assert_eq!(cache.get(&decl, &found).unwrap().current.as_deref(), Some("beta"));
        assert_eq!(cache.levels_for(&decl, &found, "alpha").unwrap().len(), 2, "concurrent alpha levels must not be dropped when beta finished first");

        // Same-value refresh on alpha advances alpha's level seq; late g_old must NOT overwrite g_alpha.
        let g_alpha_same = cache.next_generation();
        cache.merge_options(decl.clone(), found.clone(), &opts_a, g_alpha_same, g_alpha_same);
        cache.merge_options(decl.clone(), found.clone(), &opts_a_old, g_old, g_old);

        let reloaded = CatalogCache::load(&dir);
        assert_eq!(reloaded.levels_for(&decl, &found, "alpha").unwrap().len(), 2);
        assert_eq!(reloaded.levels_for(&decl, &found, "beta").unwrap().len(), 1);
        let active = reloaded.get(&decl, &found).unwrap();
        assert_eq!(active.current.as_deref(), Some("alpha"));
        assert_eq!(active.levels.len(), 2);

        let upgraded = Found { version: Ok("2.0".to_owned()), ..found.clone() };
        assert!(reloaded.get(&decl, &upgraded).is_none(), "upgraded version must invalidate cached catalog");
        let (stale_cat, fresh) = reloaded.get_with_stale(&decl, &upgraded).expect("same-path patch bump must serve stale-while-revalidate");
        assert!(!fresh);
        assert_eq!(stale_cat.models.len(), 2);
        assert_eq!(reloaded.models_with_stale(&decl, &upgraded).unwrap().len(), 2);
        let moved = Found { path: PathBuf::from("/opt/bin/claude"), ..upgraded.clone() };
        assert!(reloaded.get_with_stale(&decl, &moved).is_none(), "moved executable path must not reuse stale catalog");

        let stale_gen = reloaded.next_generation();
        reloaded.remove("claude");
        reloaded.merge_options(decl.clone(), found.clone(), &opts_a, stale_gen, stale_gen);
        assert!(CatalogCache::load(&dir).get(&decl, &found).is_none(), "remove must persist deletion and block stale merges");

        fs::write(dir.join(CATALOG_CACHE_FILE), b"{not-json").unwrap();
        let recovered = CatalogCache::load(&dir);
        assert!(recovered.get(&decl, &found).is_none(), "corrupt file must degrade to empty cache");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn merge_options_separates_spawn_identity_guard_from_same_cli_write_order() {
        let dir = crate::repo_tmp("catalog-seq-split");
        let decl = test_decl("claude", "claude");
        let found_v1 = Found { id: "claude".to_owned(), path: PathBuf::from("/bin/claude"), version: Ok("1.0".to_owned()) };
        let found_v2 = Found { version: Ok("2.0".to_owned()), ..found_v1.clone() };
        let opts_m1 = make_options(&[("m1", "M1"), ("m2", "M2")], "m1", &[("low", "Low"), ("high", "High")], "high");
        let opts_m2 = make_options(&[("m1", "M1"), ("m2", "M2")], "m2", &[("med", "Med")], "med");
        let opts_v2 = make_options(&[("m1", "M1"), ("m2", "M2"), ("m3", "M3")], "m1", &[("low", "Low")], "low");

        // 1. Same CLI/version: hot process spawns at seq=1, refresh runs at seq=2, hot switch to m2 uses write_seq=3 and updates current/levels.
        let cache = CatalogCache::load(&dir);
        let spawn_v1 = cache.next_generation();
        cache.merge_options(decl.clone(), found_v1.clone(), &opts_m1, spawn_v1, spawn_v1);
        let refresh_v1 = cache.next_generation();
        cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), refresh_v1);
        let write_m2 = cache.next_generation();
        cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_v1, write_m2);
        let got = cache.get(&decl, &found_v1).unwrap();
        assert_eq!(got.current.as_deref(), Some("m2"));
        assert_eq!(got.levels.len(), 1);

        // 2. Upgraded CLI v2 written at newer seq blocks old v1 process even when v1 allocates a newer write_seq.
        let refresh_v2 = cache.next_generation();
        cache.store_catalog(decl.clone(), found_v2.clone(), &agents::read(&opts_v2), refresh_v2);
        let late_v1_write = cache.next_generation();
        cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_v1, late_v1_write);
        let got_v2 = cache.get(&decl, &found_v2).unwrap();
        assert_eq!(got_v2.models.len(), 3);
        assert_eq!(got_v2.current.as_deref(), Some("m1"));
        assert!(cache.levels_for(&decl, &found_v2, "m2").is_none());

        // 3. Deleted and re-added with identical (decl, found) blocks old process launched before deletion even with a fresh write_seq.
        let spawn_before_del = cache.next_generation();
        cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), spawn_before_del);
        cache.remove("claude");
        let readd_seq = cache.next_generation();
        cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), readd_seq);
        let blocked_write = cache.next_generation();
        cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_before_del, blocked_write);
        assert_eq!(cache.get(&decl, &found_v1).unwrap().current.as_deref(), Some("m1"));

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn caps_keep_the_newest_handshake_apart_from_the_model_catalog() {
        let dir = crate::repo_tmp("catalog-caps");
        let decl = test_decl("claude", "claude");
        let found = Found { id: "claude".to_owned(), path: PathBuf::from("/bin/claude"), version: Ok("1.0".to_owned()) };
        let upgraded = Found { version: Ok("2.0".to_owned()), ..found.clone() };
        let plan = vec![Choice { id: "plan".to_owned(), name: "Plan".to_owned() }];
        let login = vec![crate::acp::Auth { id: "login".to_owned(), name: "Log in".to_owned(), terminal: None }];
        let opened = Caps { fork: true, modes: plan.clone(), ..Caps::default() };
        let cache = CatalogCache::load(&dir);
        let (old, probe, relogin) = (cache.next_generation(), cache.next_generation(), cache.next_generation());
        cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, probe);
        assert!(cache.get(&decl, &found).is_none() && cache.caps(&decl, &found) == Some(opened.clone()), "caps need no model options");
        cache.store_caps(&decl, &found, Caps { auth: login.clone(), ..Caps::default() }, Opening::NeedsLogin, relogin);
        let needs_login = Caps { auth: login, modes: plan, ..Caps::default() };
        assert_eq!(cache.caps(&decl, &found), Some(needs_login.clone()), "a newer failed session's handshake wins and keeps known modes");
        assert!(cache.login(&decl, &found), "a needs-login handshake marks the agent");
        cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, old);
        assert_eq!(cache.caps(&decl, &found), Some(needs_login.clone()), "a late older probe is dropped");
        assert!(cache.login(&decl, &found), "a late older probe keeps the login mark");
        assert_eq!(CatalogCache::load(&dir).caps(&decl, &found), Some(needs_login.clone()), "caps persist");
        assert!(CatalogCache::load(&dir).login(&decl, &found), "the login mark persists");
        let failed = cache.next_generation();
        cache.store_caps(&decl, &found, needs_login.clone(), Opening::Failed, failed);
        assert!(cache.login(&decl, &found), "another failure keeps the login mark");
        let signed = cache.next_generation();
        cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, signed);
        assert!(!cache.login(&decl, &found), "an opened session clears the login mark");
        cache.mark_login(&decl, &found, old);
        assert!(!cache.login(&decl, &found), "an older prompt failure is dropped");
        cache.mark_login(&decl, &found, cache.next_generation());
        assert!(cache.login(&decl, &found), "a newer prompt failure marks the agent");
        assert!(cache.caps(&decl, &upgraded).is_none(), "an upgraded CLI has no caps until probed");
        cache.mark_login(&decl, &upgraded, cache.next_generation());
        assert!(!cache.login(&decl, &upgraded), "a prompt failure without recorded caps writes nothing");
        let v2 = cache.next_generation();
        cache.store_caps(&decl, &upgraded, Caps::default(), Opening::Opened, v2);
        cache.store_caps(&decl, &found, Caps::default(), Opening::Opened, old);
        assert_eq!(cache.caps(&decl, &upgraded), Some(Caps::default()), "a late probe of an older CLI does not replace a newer one");
        cache.store_caps(&decl, &upgraded, Caps::default(), Opening::NeedsLogin, cache.next_generation());
        cache.remove("claude");
        assert!(CatalogCache::load(&dir).caps(&decl, &found).is_none(), "remove drops caps");
        cache.store_caps(&decl, &upgraded, Caps::default(), Opening::Failed, cache.next_generation());
        assert!(!cache.login(&decl, &upgraded), "an agent added again does not inherit the login mark");
        fs::write(dir.join(CATALOG_CACHE_FILE), br#"{"claude": {}}"#).unwrap();
        assert!(CatalogCache::load(&dir).get(&decl, &found).is_none(), "an old flat file reads as empty");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "benchmarks real host PATH latency"]
    async fn bench_real_path_scan_cold_vs_cached() {
        let path = std::env::var_os("PATH").expect("PATH");
        let decls = crate::agents::builtin();
        let cache = Arc::new(ScanCache::new());
        let t0 = std::time::Instant::now();
        let cold = cache.scan(&decls, &path, false).await.unwrap();
        let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let mut warm_ms = Vec::new();
        for _ in 0..5 {
            let t = std::time::Instant::now();
            let warm = cache.scan(&decls, &path, false).await.unwrap();
            assert_eq!(warm.len(), cold.len());
            warm_ms.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        eprintln!("REAL PATH BENCH: found={} cold={cold_ms:.1}ms warm_ms={warm_ms:.2?}", cold.len());
    }
}

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use agent_client_protocol::v1::schema::SessionConfigOption;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tracing::{debug, info, warn};

use super::lock;
use crate::acp::{AcpError, Caps, Choice};
use crate::agents::{self, Catalog, Decl, Found};
use crate::home;

pub(super) const CATALOG_CACHE_FILE: &str = "catalog-cache.json";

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
    write: u64,
    decl: Decl,
    found: Found,
    rx: watch::Receiver<Option<Result<Catalog, AcpError>>>,
}

struct CatalogState {
    entries: BTreeMap<String, CachedCatalog>,
    /// Running probes, at most one per declaration and CLI.
    inflight: Vec<InflightCatalog>,
    /// Generation of the latest `remove(id)`; blocks older probes/merges from resurrecting a deleted agent.
    removed_seqs: HashMap<String, u64>,
    /// Generation of the latest `models`/`current` write per agent.
    models_seqs: HashMap<String, u64>,
    /// Per agent, the newest spawn generation among the processes and probes that wrote the entry; only a newer one replaces it with another CLI.
    entry_seqs: HashMap<String, u64>,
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

/// Removes its probe, by the probe's own `write` seq, from the running ones on drop.
struct CatalogGuard {
    cache: Arc<CatalogCache>,
    write: u64,
}

impl Drop for CatalogGuard {
    fn drop(&mut self) {
        lock(&self.cache.state).inflight.retain(|e| e.write != self.write);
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
                inflight: Vec::new(),
                removed_seqs: HashMap::new(),
                models_seqs: HashMap::new(),
                entry_seqs: HashMap::new(),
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
            .filter(|e| e.decl == *decl && current(&e.found, found))
            .map(CachedCatalog::to_catalog)
    }

    /// Returns a cached catalog for display, permitting a same-path stale hit (`fresh = false`) across CLI patch updates.
    pub fn get_with_stale(&self, decl: &Decl, found: &Found) -> Option<(Catalog, bool)> {
        let state = lock(&self.state);
        let entry = state.entries.get(&decl.id)?;
        if entry.decl != *decl {
            return None;
        }
        if current(&entry.found, found) {
            Some((entry.to_catalog(), true))
        } else if entry.found.path == found.path {
            Some((entry.to_catalog(), false))
        } else {
            None
        }
    }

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

    /// Capabilities for gating controls, only when recorded for this declaration and installed CLI.
    pub fn caps(&self, decl: &Decl, found: &Found) -> Option<Caps> {
        lock(&self.state).caps.get(&decl.id).filter(|c| c.decl == *decl && c.found == *found).map(|c| c.caps.clone())
    }

    /// Returns cached model choices for validation when enabling a model.
    pub fn models(&self, decl: &Decl, found: &Found) -> Option<Vec<Choice>> {
        lock(&self.state)
            .entries
            .get(&decl.id)
            .filter(|e| e.decl == *decl && current(&e.found, found))
            .map(|e| e.models.clone())
    }

    /// Returns cached thought levels recorded for a specific model id.
    pub fn levels_for(&self, decl: &Decl, found: &Found, model: &str) -> Option<Vec<Choice>> {
        lock(&self.state)
            .entries
            .get(&decl.id)
            .filter(|e| e.decl == *decl && current(&e.found, found))
            .and_then(|e| e.levels_by_model.get(model).cloned())
    }

    /// Returns the cached catalog or probes the agent once (single-flight deduping even concurrent `refresh: true`), then saves through the single writer; `seq` guards against removal, and a probe takes its own write seq when it starts.
    pub async fn load_or_probe(self: &Arc<Self>, decl: &Decl, found: &Found, cwd: &Path, refresh: bool, seq: u64) -> Result<Catalog, AcpError> {
        loop {
            let role = {
                let mut s = lock(&self.state);
                if s.removed_seqs.get(&decl.id).is_some_and(|&removed| seq <= removed) {
                    return Err(AcpError::Agent(format!("agent {} was removed before catalog probe", decl.id)));
                }
                if !refresh
                    && let Some(hit) = s.entries.get(&decl.id).filter(|e| e.decl == *decl && current(&e.found, found))
                    && s.caps.get(&decl.id).is_some_and(|c| c.decl == *decl && c.found == *found)
                {
                    return Ok(hit.to_catalog());
                }
                if let Some(existing) = s.inflight.iter().find(|e| e.decl == *decl && e.found == *found) {
                    Err(existing.rx.clone())
                } else {
                    let (tx, rx) = watch::channel(None);
                    let write = self.next_generation();
                    s.inflight.push(InflightCatalog { write, decl: decl.clone(), found: found.clone(), rx });
                    Ok((tx, write))
                }
            };
            match role {
                Err(mut rx) => {
                    if rx.wait_for(Option::is_some).await.is_ok()
                        && let Some(res) = rx.borrow().clone()
                    {
                        return res;
                    }
                    debug!(agent = %decl.id, seq, "catalog probe ended without a result; probing again");
                }
                Ok((tx, write)) => {
                    let _guard = CatalogGuard { cache: self.clone(), write };
                    let (caps, res) = agents::catalog(decl, cwd).await;
                    if let Ok(catalog) = &res {
                        self.store_catalog(decl.clone(), found.clone(), catalog, seq, write);
                    }
                    if let Some(caps) = caps {
                        self.store_caps(decl, found, caps, Opening::of(&res), seq, write);
                    }
                    tx.send_replace(Some(res.clone()));
                    return res;
                }
            }
        }
    }

    /// Lets no later call join a probe of `id` already running, as after a login, whose result may predate it.
    pub fn forget_probe(&self, id: &str) {
        let mut s = lock(&self.state);
        let running = s.inflight.len();
        s.inflight.retain(|e| e.decl.id != id);
        if s.inflight.len() < running {
            info!(agent = %id, probes = running - s.inflight.len(), "running catalog probes left to finish alone");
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
        s.inflight.retain(|e| e.decl.id != id);
        s.removed_seqs.insert(id.to_owned(), seq);
        s.models_seqs.remove(id);
        s.entry_seqs.remove(id);
        s.level_seqs.retain(|(agent, _), _| agent != id);
        let had_caps = s.caps.remove(id).is_some();
        if s.entries.remove(id).is_some() || had_caps {
            self.save_locked(&s);
        }
    }

    pub(super) fn store_catalog(&self, decl: Decl, found: Found, catalog: &Catalog, spawn_seq: u64, write_seq: u64) {
        self.apply_catalog(decl, found, catalog, spawn_seq, write_seq, false);
    }

    /// Single write path for capabilities and login state: `spawn_seq` guards against removal and the newest `write_seq` wins; when no session opened, known session modes are kept, and so is the login state unless the agent asked for one.
    pub fn store_caps(&self, decl: &Decl, found: &Found, mut caps: Caps, opening: Opening, spawn_seq: u64, write_seq: u64) {
        let mut s = lock(&self.state);
        if s.removed_seqs.get(&decl.id).is_some_and(|&r| r > spawn_seq) {
            return debug!(agent = %decl.id, spawn_seq, "capabilities of a removed agent dropped");
        }
        let latest = s.caps.get(&decl.id);
        if latest.is_some_and(|p| p.seq > write_seq) {
            return debug!(agent = %decl.id, write_seq, "late capabilities dropped");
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
        s.caps.insert(decl.id.clone(), CachedCaps { decl: decl.clone(), found: found.clone(), caps, login, seq: write_seq });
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
                let spawned = s.entry_seqs.entry(id.clone()).or_default();
                *spawned = (*spawned).max(spawn_seq);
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
                if s.entry_seqs.get(&id).is_some_and(|&e| e > spawn_seq) {
                    return debug!(agent = %id, spawn_seq, "catalog of an older CLI process dropped");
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
                s.entry_seqs.insert(id.clone(), spawn_seq);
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

/// Whether a catalog recorded for `cached` still describes `found`; a CLI whose `--version` failed cannot show it did not change.
fn current(cached: &Found, found: &Found) -> bool {
    cached == found && found.version.is_ok()
}

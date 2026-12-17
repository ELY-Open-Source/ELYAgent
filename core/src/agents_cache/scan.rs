use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use tokio::sync::watch;
use tokio::task::JoinSet;
use tracing::{debug, info, warn};

use super::lock;
use crate::acp::AcpError;
use crate::agents::{self, AgentError, Decl, Found};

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

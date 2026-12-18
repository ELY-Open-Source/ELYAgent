use std::sync::atomic::Ordering;
use std::sync::Arc;

use tracing::{error, info, warn};

use super::{Core, failure, lock};
use crate::acp::{self, Connection, OPEN};
use crate::agents::{self, AgentError, Decl};
use crate::check::{self, Outcome};
use crate::protocol::{AgentChange, AgentInfo, Agents, ErrorKind, Failure};

/// A login the user started in the browser ends after this.
const LOGIN: std::time::Duration = std::time::Duration::from_secs(600);

impl Core {
    /// Pre-warms the in-memory scan cache, logs installed agents, and warms model catalogs for enabled agents in the background.
    pub async fn scan(self: Arc<Self>) {
        let (decls, enabled, cat_seq) = {
            let settings = self.settings.lock().await;
            let enabled: Vec<String> = settings.agents.iter().filter(|(_, e)| e.on).map(|(id, _)| id.clone()).collect();
            (settings.decls(), enabled, self.catalog_cache.next_generation())
        };
        let found = match self.scan_cache.scan(&decls, &self.path, true).await {
            Ok(f) => f,
            Err(e) => {
                error!("agent scan: {e}");
                return;
            }
        };
        let sem = Arc::new(tokio::sync::Semaphore::new(2));
        for decl in decls {
            if !enabled.contains(&decl.id) {
                continue;
            }
            let Some(f) = found.iter().find(|f| f.id == decl.id).cloned() else {
                continue;
            };
            if self.catalog_cache.get(&decl, &f).is_some() && self.catalog_cache.caps(&decl, &f).is_some() && !self.catalog_cache.login(&decl, &f) {
                continue;
            }
            let core = self.clone();
            let sem = sem.clone();
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire_owned().await else { return };
                core.warm_catalog(decl, f, cat_seq).await;
            });
        }
    }

    async fn warm_catalog(self: &Arc<Self>, decl: Decl, found: crate::agents::Found, seq: u64) {
        if !self.settings.lock().await.decls().contains(&decl) {
            return;
        }
        let refresh = self.catalog_cache.login(&decl, &found);
        if let Err(e) = self.catalog_cache.load_or_probe(&decl, &found, &self.home, refresh, seq).await {
            warn!(agent = %decl.id, error = %e, "background catalog warm failed");
        }
    }

    /// Runs `authenticate` on a fresh agent process; only methods the agent declares and Core can complete are accepted. Initialize fails after `OPEN`, a login the user leaves unfinished after `LOGIN`.
    pub(super) async fn login(&self, agent: &str, method: &str) -> Result<Decl, Failure> {
        let decl = self.settings.lock().await.decls().into_iter().find(|d| d.id == agent).ok_or_else(|| AgentError::Unknown(agent.to_owned()))?;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let conn = acp::within(OPEN, "initialize", Connection::start(&decl.command, &decl.main.args, tx)).await?;
        let known = conn.caps(Vec::new()).auth.into_iter().find(|a| a.id == method);
        let result = match known {
            Some(a) if a.terminal.is_none() => {
                info!(%agent, %method, "agent login started");
                acp::within(LOGIN, "authenticate", conn.authenticate(method)).await.map_err(Failure::from)
            }
            Some(_) => Err(failure(ErrorKind::BadRequest, format!("login method {method} of {agent} runs in a terminal"))),
            None => Err(failure(ErrorKind::BadRequest, format!("{agent} declares no login method {method}"))),
        };
        if let Err(e) = conn.close().await {
            warn!(%agent, error = %e, "agent exited uncleanly after login");
        }
        match &result {
            Ok(()) => info!(%agent, %method, "agent login finished"),
            Err(e) => warn!(%agent, %method, error = %e.message, "agent login failed"),
        }
        result.map(|()| decl)
    }

    /// Lists declarations with cached PATH probes (or fresh `--version` probes when `refresh` is set) and optional cached/live model catalog; a refresh of the whole list also runs failed self-checks of added agents again.
    pub(super) async fn agents(self: &Arc<Self>, catalog: Option<String>, refresh: bool) -> Result<Agents, Failure> {
        let (settings, checking, cat_seq) = {
            let settings = self.settings.lock().await;
            if refresh && catalog.is_none() {
                let failed = settings.custom.iter().filter(|d| settings.checks(&d.id).is_some_and(|c| c.values().any(|o| *o != Outcome::Pass)));
                for decl in failed.filter(|d| !lock(&self.checking).contains_key(&d.id)).cloned().collect::<Vec<_>>() {
                    info!(agent = %decl.id, "self-check runs again on refresh");
                    self.start_check(decl);
                }
            }
            (settings.clone(), lock(&self.checking).clone(), self.catalog_cache.next_generation())
        };
        let decls = settings.decls();
        let (found, catalog) = match catalog {
            Some(id) => {
                let decl = decls.iter().find(|d| d.id == id).cloned().ok_or_else(|| AgentError::Unknown(id.clone()))?;
                // Probe the requested agent once and reuse that exact `Found` for both the returned list and catalog lookup.
                let target_found = self.scan_cache.installed(&decl, &self.path, refresh).await?;
                let others: Vec<Decl> = decls.iter().filter(|d| d.id != id).cloned().collect();
                let mut found = self.scan_cache.scan(&others, &self.path, false).await?;
                found.push(target_found.clone());
                if !self.settings.lock().await.decls().contains(&decl) {
                    return Err(AgentError::Unknown(id).into());
                }
                let cat = self.catalog_cache.load_or_probe(&decl, &target_found, &self.home, refresh, cat_seq).await?;
                (found, Some(cat))
            }
            None => (self.scan_cache.scan(&decls, &self.path, refresh).await?, None),
        };
        let builtin: Vec<String> = agents::builtin().into_iter().map(|d| d.id).collect();
        let mut stale_to_warm = Vec::new();
        let agents = decls
            .into_iter()
            .map(|decl| {
                let f = found.iter().find(|f| f.id == decl.id).cloned();
                let enabled = settings.agents.get(&decl.id).cloned().unwrap_or_default();
                let cached = f.as_ref().and_then(|hit| {
                    let (cat, fresh) = self.catalog_cache.get_with_stale(&decl, hit)?;
                    if !fresh && enabled.on {
                        stale_to_warm.push((decl.clone(), hit.clone()));
                    }
                    Some(cat)
                });
                let checks = settings.checks(&decl.id);
                let caps = f.as_ref().and_then(|hit| check::caps(self.catalog_cache.caps(&decl, hit), checks.as_ref()));
                let login = f.as_ref().is_some_and(|hit| self.catalog_cache.login(&decl, hit));
                AgentInfo {
                    builtin: builtin.contains(&decl.id),
                    found: f,
                    enabled,
                    checks,
                    caps,
                    fit: settings.fit(&decl.id),
                    checking: checking.contains_key(&decl.id),
                    login,
                    catalog: cached,
                    decl,
                }
            })
            .collect();
        for (decl, hit) in stale_to_warm {
            let core = self.clone();
            tokio::spawn(async move {
                core.warm_catalog(decl, hit, cat_seq).await;
            });
        }
        Ok(Agents { agents, catalog })
    }

    /// Applies one change to a copy, running slow PATH/ACP probes off the settings lock, then saves and hands declarations to sessions; a change to an agent whose declaration is replaced meanwhile fails.
    pub(super) async fn update(self: &Arc<Self>, change: AgentChange) -> Result<(), Failure> {
        let target = match &change {
            AgentChange::Enable { id, .. } | AgentChange::Model { agent: id, .. } => self.settings.lock().await.decls().into_iter().find(|d| d.id == *id),
            _ => None,
        };
        loop {
            let preflight = match (&change, &target) {
                (AgentChange::Enable { on: true, .. }, Some(decl)) => {
                    let found = self.scan_cache.scan(std::slice::from_ref(decl), &self.path, false).await?;
                    Some((decl.clone(), found, Vec::new()))
                }
                (AgentChange::Model { agent, model, on: true }, Some(decl)) => {
                    let wanted = |settings: &agents::Settings| {
                        let entry = settings.agents.get(agent);
                        entry.is_some_and(|e| e.on && !e.manual.iter().any(|m| m == model)) && settings.decls().contains(decl)
                    };
                    let cat_seq = {
                        let settings = self.settings.lock().await;
                        wanted(&settings).then(|| self.catalog_cache.next_generation())
                    };
                    match cat_seq {
                        Some(cat_seq) => {
                            let found = self.scan_cache.installed(decl, &self.path, false).await?;
                            if !wanted(&*self.settings.lock().await) {
                                info!(agent = %agent, %model, "agent changed during its version probe; catalog not probed");
                                None
                            } else {
                                let models = match self.catalog_cache.models(decl, &found) {
                                    Some(models) if models.iter().any(|c| c.id == *model) => models,
                                    _ => self.catalog_cache.load_or_probe(decl, &found, &self.home, false, cat_seq).await?.models,
                                };
                                if self.scan_cache.installed(decl, &self.path, false).await? != found {
                                    info!(agent = %agent, %model, "agent changed on disk during its catalog probe; probing again");
                                    continue;
                                }
                                Some((decl.clone(), vec![found], models))
                            }
                        }
                        None => None,
                    }
                }
                _ => None,
            };

            let mut settings = self.settings.lock().await;
            if let Some(decl) = &target
                && settings.decls().iter().any(|d| d.id == decl.id && d != decl)
            {
                warn!(agent = %decl.id, "agent declaration replaced while the change ran; change refused");
                return Err(AgentError::Unknown(decl.id.clone()).into());
            }
            let mut next = settings.clone();
            let (mut added, mut removed) = (None, None);
            match &change {
                AgentChange::Add { decl } => {
                    next.add_custom(decl.clone())?;
                    added = Some(decl.clone());
                }
                AgentChange::Remove { id } => {
                    next.remove_custom(id)?;
                    removed = Some(id.clone());
                }
                AgentChange::Enable { id, on } => {
                    let found = if *on {
                        match &preflight {
                            Some((decl, found, _)) if next.decls().contains(decl) => found.clone(),
                            _ => Vec::new(),
                        }
                    } else {
                        Vec::new()
                    };
                    next.set_agent(id, *on, &found)?;
                }
                AgentChange::Model { agent, model, on } => {
                    let enabled = next.agents.get(agent).is_some_and(|e| e.on);
                    let is_manual = next.agents.get(agent).is_some_and(|e| e.manual.iter().any(|m| m == model));
                    let models = if *on && enabled && !is_manual {
                        match &preflight {
                            Some((decl, _, models)) if next.decls().contains(decl) => models.clone(),
                            None if target.as_ref().is_some_and(|t| next.decls().contains(t)) => continue,
                            _ => Vec::new(),
                        }
                    } else {
                        Vec::new()
                    };
                    next.set_model(agent, model, *on, &models)?;
                }
                AgentChange::AddModel { agent, model } => next.add_model(agent, model)?,
            }
            next.save(&self.dir)?;
            self.sessions.set_settings(next.clone());
            *settings = next;
            if let Some(id) = removed {
                self.catalog_cache.remove(&id);
                lock(&self.checking).remove(&id);
            }
            if let Some(decl) = added {
                self.start_check(decl);
            }
            return Ok(());
        }
    }

    /// Checks every added agent that has no results, as after a Core restart during its check.
    pub async fn resume_checks(self: &Arc<Self>) {
        let settings = self.settings.lock().await;
        for decl in settings.custom.iter().filter(|d| !settings.checks.contains_key(&d.id)) {
            info!(agent = %decl.id, "added agent has no self-check results; checking");
            self.start_check(decl.clone());
        }
    }

    /// Call with the settings lock held, so a listing sees the run as soon as the agent.
    pub(super) fn start_check(self: &Arc<Self>, decl: Decl) {
        let run = self.runs.fetch_add(1, Ordering::Relaxed);
        lock(&self.checking).insert(decl.id.clone(), run);
        tokio::spawn(self.clone().check(decl, run, self.catalog_cache.next_generation()));
    }

    /// Runs the self-check of an added agent in a fresh directory; only the current run of that agent stores results and the capabilities of its first handshake (at `seq`), and it clears the running flag under the settings lock, so a listing sees the flag or the results.
    async fn check(self: Arc<Self>, decl: Decl, run: u64, seq: u64) {
        let found = self.scan_cache.installed(&decl, &self.path, false).await;
        let (checks, seen) = match check::workdir(&self.dir, &decl.id) {
            Ok(dir) => {
                let ran = check::run(&decl, &dir).await;
                check::remove(&dir);
                ran
            }
            Err(e) => {
                error!(agent = %decl.id, error = %format!("{e:#}"), "cannot create the check directory");
                (check::ITEMS.into_iter().map(|i| (i, Outcome::Fail { detail: format!("{e:#}") })).collect(), None)
            }
        };
        let mut settings = self.settings.lock().await;
        if lock(&self.checking).get(&decl.id) != Some(&run) {
            info!(agent = %decl.id, run, "agent removed or added again during its self-check; results dropped");
            return;
        }
        lock(&self.checking).remove(&decl.id);
        match (found, seen) {
            (Ok(found), Some((caps, opening))) => self.catalog_cache.store_caps(&decl, &found, caps, opening, seq, seq),
            (Err(e), _) => warn!(agent = %decl.id, error = %e.message, "agent not found for its self-check; capabilities not recorded"),
            (Ok(_), None) => info!(agent = %decl.id, "self-check had no handshake; capabilities not recorded"),
        }
        let mut next = settings.clone();
        if next.set_checks(&decl, checks) {
            match next.save(&self.dir) {
                Ok(()) => info!(agent = %decl.id, fit = ?next.fit(&decl.id), "self-check stored"),
                Err(e) => error!(agent = %decl.id, error = %format!("{e:#}"), "self-check kept in memory only; the next Core start checks again"),
            }
            self.sessions.set_settings(next.clone());
            *settings = next;
        } else {
            error!(agent = %decl.id, run, "self-check run is current but its declaration is gone");
        }
    }
}

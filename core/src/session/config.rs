//! Session ACP configuration helpers: model resolution, open/resume application, mid-session `session.config`, and hot-agent reconfiguration.

use std::collections::BTreeMap;
use std::collections::btree_map::Entry;
use std::path::Path;
use std::sync::Arc;

use agent_client_protocol::v1::schema::{McpServer, SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue};
use anyhow::{Context, anyhow, bail};
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::watch;
use tracing::{error, info, warn};

use super::{Agent, Meta, Permission, SessionError, Sessions, close, unrouted};
use crate::acp::{self, AcpError, Connection, Modes, Policy};
use crate::agents::{AgentError, Decl, Found, full_modes};
use crate::agents_cache::{Opening, level_key};
use crate::store::{Kind, Resolution};

/// In-memory ACP configuration applied to a live agent process; dropped when the process ends.
#[derive(Debug, Clone)]
pub(super) struct AppliedConfig {
    pub model: Option<String>,
    pub level: Option<String>,
    /// Agent-advertised initial model id before overrides, used when clearing `model` back to None.
    pub default_model: Option<String>,
    /// Agent-advertised default `thought_level` per model key ("" when model-less), mirrored into `Run.default_levels`.
    pub default_levels: BTreeMap<String, Option<String>>,
    pub options: Vec<SessionConfigOption>,
    /// True after observed live config drift so the next turn re-applies desired values.
    pub dirty: bool,
}

/// Result of opening or resuming an ACP session, pairing its session id with its applied configuration snapshot.
pub(super) struct Opened {
    pub id: String,
    pub applied: AppliedConfig,
    pub modes: Vec<acp::Choice>,
    pub home: acp::Home,
}

/// Result of syncing a live hot agent's ACP config before a prompt.
pub(super) enum SyncOutcome {
    /// Hot agent matches `session.json` and is ready to receive the prompt.
    Ready,
    /// Turn was stopped before any `set_config` RPC was dispatched; hot agent stays clean.
    Cancelled,
    /// Turn was stopped while a `set_config` RPC was already in flight; caller must close this agent to prevent late writes.
    CloseAgent,
}

impl Agent {
    /// True when the session's desired `(model, level)` differs from what this process last applied cleanly.
    pub(super) fn needs_config(&self, model: &Option<String>, level: &Option<String>) -> bool {
        let applied = self.applied.lock().unwrap_or_else(|e| e.into_inner());
        applied.dirty || applied.model != *model || applied.level != *level
    }

    pub(super) fn options(&self) -> Vec<SessionConfigOption> {
        self.applied.lock().unwrap_or_else(|e| e.into_inner()).options.clone()
    }

    /// Switches the live session to `to`; unless `force`, an option already showing it is left alone.
    pub(super) async fn switch(&self, to: &acp::Switch, force: bool) -> Result<(), AcpError> {
        let shown = if force { Vec::new() } else { self.options() };
        if let Some(options) = self.conn.switch(&self.session, to, &shown).await? {
            self.update_options(options);
        }
        Ok(())
    }

    /// Updates cached option choices on a live config update event and marks `dirty` if the agent drifted from applied values.
    pub(super) fn update_options(&self, options: Vec<SessionConfigOption>) {
        let mut applied = self.applied.lock().unwrap_or_else(|e| e.into_inner());
        let cur_model = current_of(&options, SessionConfigOptionCategory::Model);
        let cur_level = current_of(&options, SessionConfigOptionCategory::ThoughtLevel);
        let model_ok = match applied.model.as_deref() {
            Some(want) => acp::event::option(&options, SessionConfigOptionCategory::Model)
                .and_then(|opt| resolve_model(opt, want))
                .is_some_and(|resolved| cur_model.as_deref() == Some(resolved.as_str())),
            None => cur_model.is_none() || applied.default_model.is_none() || cur_model == applied.default_model,
        };
        let level_ok = match applied.level.as_deref() {
            Some(want) => cur_level.as_deref() == Some(want),
            None => match cur_level.as_deref() {
                None => true,
                Some(cur) => match applied.default_levels.get(level_key(cur_model.as_deref())) {
                    Some(def) => def.as_deref() == Some(cur),
                    None => true,
                },
            },
        };
        if !model_ok || !level_ok {
            applied.dirty = true;
        }
        applied.options = options;
    }
}

/// Resolves a requested model against advertised choices: empty list lets ACP validate a manual id; else exact id match, then unique case-insensitive substring match on id or name.
pub(super) fn resolve_model(option: &SessionConfigOption, requested: &str) -> Option<String> {
    let choices = acp::event::choices(option);
    if choices.is_empty() || choices.iter().any(|c| c.id == requested) {
        return Some(requested.to_owned());
    }
    let needle = requested.to_ascii_lowercase();
    let mut matches = choices.iter().filter(|c| c.id.to_ascii_lowercase().contains(&needle) || c.name.to_ascii_lowercase().contains(&needle));
    let first = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    Some(first.id.clone())
}

fn current_of(config: &[SessionConfigOption], category: SessionConfigOptionCategory) -> Option<String> {
    acp::event::option(config, category).and_then(acp::event::current)
}

fn option_id_or(config: &[SessionConfigOption], category: SessionConfigOptionCategory, fallback: &str) -> String {
    acp::event::option(config, category).map(|o| o.id.to_string()).unwrap_or_else(|| fallback.to_owned())
}

fn has_choice(config: &[SessionConfigOption], category: SessionConfigOptionCategory, id: &str) -> bool {
    acp::event::option(config, category).is_some_and(|opt| {
        let choices = acp::event::choices(opt);
        choices.is_empty() || choices.iter().any(|c| c.id == id)
    })
}

/// Refuses a config whose model moved off `expect`, the model set before the level, while the level was set.
fn kept(config: &[SessionConfigOption], expect: Option<&str>) -> Result<(), AcpError> {
    let Some(expect) = expect else { return Ok(()) };
    let current = current_of(config, SessionConfigOptionCategory::Model);
    if current.as_deref() == Some(expect) {
        return Ok(());
    }
    warn!(expected = %expect, ?current, "the agent left the model while its level was set");
    Err(AcpError::ConfigRejected { id: option_id_or(config, SessionConfigOptionCategory::Model, "model"), value: expect.to_owned(), current })
}

async fn apply_one(
    conn: &Connection,
    session_id: &str,
    config: Vec<SessionConfigOption>,
    category: SessionConfigOptionCategory,
    value: &str,
) -> (Result<(), AcpError>, Vec<SessionConfigOption>) {
    let Some(option) = acp::event::option(&config, category.clone()) else {
        return (Err(AcpError::ConfigRejected { id: format!("{category:?}"), value: value.to_owned(), current: None }), config);
    };
    let resolved = if category == SessionConfigOptionCategory::Model {
        let Some(matched) = resolve_model(option, value) else {
            return (Err(AcpError::ModelNotOffered(value.to_owned())), config);
        };
        if matched != value {
            info!(session = %session_id, requested = %value, resolved = %matched, "model resolved by unique match");
        }
        matched
    } else {
        value.to_owned()
    };
    let option_id = option.id.to_string();
    match conn.set_config(session_id, &option_id, SessionConfigOptionValue::from(resolved.as_str())).await {
        Ok(next) => (Ok(()), next),
        Err(e) => (Err(e), config),
    }
}

/// The model a follow-up without a pick runs on: the session's own, else the agent's default as recorded or, unrecorded, as the main agent last showed it.
fn session_model(applied: &AppliedConfig, model: &Option<String>) -> Option<String> {
    model.clone().or_else(|| applied.default_model.clone()).or_else(|| current_of(&applied.options, SessionConfigOptionCategory::Model))
}

/// Refuses a fork that shows another model than `want`, named as `resolve_model` takes it; one that shows none passes.
fn shown(config: &[SessionConfigOption], want: Option<&str>) -> Result<(), AcpError> {
    let Some((option, want)) = acp::event::option(config, SessionConfigOptionCategory::Model).zip(want) else { return Ok(()) };
    kept(config, Some(&resolve_model(option, want).unwrap_or_else(|| want.to_owned())))
}

/// Sets a follow-up fork, which reports `options`, to what the main agent, last set to `applied`, runs on, then to the session's `model` and `level` when the main agent waits for its next turn to take them, then to the `picked` model and level. Fails when a setting is refused or the fork, after any step, shows another model than the one it should be on.
pub(super) async fn follow(conn: &Connection, fork: &str, applied: AppliedConfig, options: Vec<SessionConfigOption>, [model, level]: [Option<String>; 2], picked: [Option<&str>; 2]) -> Result<(), AcpError> {
    let want = session_model(&applied, &model);
    let mut config = options;
    if !applied.dirty {
        for category in [SessionConfigOptionCategory::Model, SessionConfigOptionCategory::ThoughtLevel] {
            let (now, main) = (current_of(&config, category.clone()), current_of(&applied.options, category.clone()));
            if let (Some(now), Some(main)) = (now, main)
                && now != main
            {
                info!(%fork, ?category, %now, %main, "follow-up fork opened off the main session's option; setting it");
                config = set_shown(conn, fork, config, category, &main).await?;
            }
        }
    }
    if applied.dirty || applied.model != model || applied.level != level {
        let (set, next) = reconfigure(conn, fork, &AppliedConfig { options: config, ..applied }, [&model, &level], &|_, _| {}).await;
        set?;
        config = next;
        info!(%fork, ?model, ?level, "follow-up fork set to the session's model and level");
    }
    shown(&config, want.as_deref())?;
    let [model, level] = picked;
    if let Some(model) = model {
        config = set_shown(conn, fork, config, SessionConfigOptionCategory::Model, model).await?;
    }
    if let Some(level) = level {
        config = set_shown(conn, fork, config, SessionConfigOptionCategory::ThoughtLevel, level).await?;
        shown(&config, model.or(want.as_deref()))?;
    }
    if model.is_some() || level.is_some() {
        info!(%fork, ?model, ?level, "follow-up fork set to the picked model and level");
    }
    Ok(())
}

/// Sets one option of a fork; its model, once shown, must not vanish from the answer.
async fn set_shown(conn: &Connection, fork: &str, config: Vec<SessionConfigOption>, category: SessionConfigOptionCategory, value: &str) -> Result<Vec<SessionConfigOption>, AcpError> {
    let on = current_of(&config, SessionConfigOptionCategory::Model).filter(|_| category != SessionConfigOptionCategory::Model);
    let (set, next) = apply_one(conn, fork, config, category, value).await;
    set?;
    kept(&next, on.as_deref())?;
    Ok(next)
}

/// Told of a model's own level, by the model's key.
pub(super) type Learn<'a> = &'a (dyn Fn(&str, &Option<String>) + Sync);

/// Keeps the level a model just moved to shows as its own unless one is known, telling `learn` before the next request: once another level is set the agent shows the default no more.
fn note(defaults: &mut BTreeMap<String, Option<String>>, learn: Learn<'_>, model: Option<&str>, level: Option<String>) {
    if let Entry::Vacant(new) = defaults.entry(level_key(model).to_owned()) {
        learn(new.key(), &level);
        new.insert(level);
    }
}

/// Resumes `acp` or opens a new session in `dir`, applying model and level (restoring the saved default model and levels on cold clears) and returning the latest config options seen; `learn` is told of a new default as `note` says.
pub(super) async fn open_session(
    conn: &Connection,
    (dir, acp): (&Path, Option<&str>),
    policy: Policy,
    modes: Modes<'_>,
    [wanted, level]: [&Option<String>; 2],
    (persisted_model, persisted_defaults, learn): (Option<&str>, &BTreeMap<String, Option<String>>, Learn<'_>),
    servers: Vec<McpServer>,
) -> (Result<Opened, AcpError>, Option<Vec<SessionConfigOption>>) {
    let session = match acp {
        Some(id) => acp::within(acp::OPEN, "session/load", conn.load_session(id, dir, policy, modes, servers)).await,
        None => conn.new_session(dir, policy, modes, servers).await,
    };
    let session = match session {
        Ok(s) => s,
        Err(e) => return (Err(e), None),
    };
    let default_model = match acp {
        Some(_) => persisted_model.map(str::to_owned),
        None => current_of(&session.config, SessionConfigOptionCategory::Model),
    };
    let init_level = current_of(&session.config, SessionConfigOptionCategory::ThoughtLevel);
    let mut default_levels = persisted_defaults.clone();
    // Only a brand-new ACP session exposes un-overridden initial defaults; `session/load` may restore a prior turn's override.
    if acp.is_none() {
        default_levels.insert(level_key(default_model.as_deref()).to_owned(), init_level);
    }

    let mut config = session.config;
    let model = match wanted.as_deref() {
        None if acp.is_some() => default_model.clone(),
        m => m.map(str::to_owned),
    };
    if let Some(m) = model.as_deref() {
        let prev_model = current_of(&config, SessionConfigOptionCategory::Model);
        // Before resuming cold onto a different model, restore the loaded model's saved default, so the switch shows the new model's own default rather than a carried override.
        if acp.is_some()
            && prev_model.as_deref() != Some(m)
            && let Some(prev_def) = default_levels.get(level_key(prev_model.as_deref())).and_then(|d| d.as_deref())
            && has_choice(&config, SessionConfigOptionCategory::ThoughtLevel, prev_def)
            && current_of(&config, SessionConfigOptionCategory::ThoughtLevel).as_deref() != Some(prev_def)
        {
            let (res, next) = apply_one(conn, &session.id, config, SessionConfigOptionCategory::ThoughtLevel, prev_def).await;
            config = next;
            if let Err(e) = res {
                return (Err(e), Some(config));
            }
        }
        // The offered check sits on the same option list as the apply, so a recorded id never resolves to another model.
        if wanted.is_none() && !has_choice(&config, SessionConfigOptionCategory::Model, m) {
            warn!(session = %session.id, model = %m, "the recorded default model is no longer offered");
            let current = current_of(&config, SessionConfigOptionCategory::Model);
            return (Err(AcpError::ConfigRejected { id: option_id_or(&config, SessionConfigOptionCategory::Model, "model"), value: m.to_owned(), current }), Some(config));
        }
    }
    if let Some(m) = model.as_deref().filter(|m| wanted.is_some() || current_of(&config, SessionConfigOptionCategory::Model).as_deref() != Some(*m)) {
        let prev_model = current_of(&config, SessionConfigOptionCategory::Model);
        let level_before = current_of(&config, SessionConfigOptionCategory::ThoughtLevel);
        let at_default = default_levels.get(level_key(prev_model.as_deref())).is_some_and(|d| *d == level_before);
        let (res, next) = apply_one(conn, &session.id, config, SessionConfigOptionCategory::Model, m).await;
        config = next;
        if let Err(e) = res {
            return (Err(e), Some(config));
        }
        let resolved_m = current_of(&config, SessionConfigOptionCategory::Model);
        let obs_level = current_of(&config, SessionConfigOptionCategory::ThoughtLevel);
        if acp.is_none() || obs_level != level_before || at_default {
            note(&mut default_levels, learn, resolved_m.as_deref(), obs_level);
        }
    }
    let expect_model = current_of(&config, SessionConfigOptionCategory::Model);
    match level.as_deref() {
        Some(l) => {
            let (res, next) = apply_one(conn, &session.id, config, SessionConfigOptionCategory::ThoughtLevel, l).await;
            config = next;
            if let Err(e) = res {
                return (Err(e), Some(config));
            }
        }
        None => {
            if acp.is_some()
                && let Some(cur_level) = current_of(&config, SessionConfigOptionCategory::ThoughtLevel)
            {
                let cur_model = current_of(&config, SessionConfigOptionCategory::Model);
                if let Some(def) = default_levels.get(level_key(cur_model.as_deref())).and_then(|d| d.as_deref())
                    && cur_level != def
                {
                    if !has_choice(&config, SessionConfigOptionCategory::ThoughtLevel, def) {
                        return (
                            Err(AcpError::ConfigRejected {
                                id: option_id_or(&config, SessionConfigOptionCategory::ThoughtLevel, "thought_level"),
                                value: def.to_owned(),
                                current: Some(cur_level),
                            }),
                            Some(config),
                        );
                    }
                    let (res, next) = apply_one(conn, &session.id, config, SessionConfigOptionCategory::ThoughtLevel, def).await;
                    config = next;
                    if let Err(e) = res {
                        return (Err(e), Some(config));
                    }
                }
            }
        }
    }

    if let Err(e) = kept(&config, expect_model.as_deref()) {
        return (Err(e), Some(config));
    }
    let applied = AppliedConfig {
        model: wanted.clone(),
        level: level.clone(),
        default_model,
        default_levels,
        options: config.clone(),
        dirty: false,
    };
    (Ok(Opened { id: session.id, applied, modes: session.modes, home: session.home }), Some(config))
}

/// Applies only the changed `(model, level)` options on an already-open ACP session, preserving per-model defaults and rejecting un-restorable defaults; `learn` is told of a new default as `note` says.
async fn reconfigure(
    conn: &Connection,
    session_id: &str,
    applied: &AppliedConfig,
    [model, level]: [&Option<String>; 2],
    learn: Learn<'_>,
) -> (Result<AppliedConfig, AcpError>, Vec<SessionConfigOption>) {
    let mut config = applied.options.clone();
    let mut default_levels = applied.default_levels.clone();
    let model_changed = applied.dirty || applied.model != *model;
    let level_changed = applied.dirty || applied.level != *level;

    if model_changed {
        let prev_model = current_of(&config, SessionConfigOptionCategory::Model);
        // Leaving an explicit level for another model restores the prior model's default first, so the switch shows the new model's own default rather than a carried override.
        if applied.level.is_some()
            && model.as_deref().is_none_or(|m| prev_model.as_deref() != Some(m))
            && let Some(prev_def) = default_levels.get(level_key(prev_model.as_deref())).and_then(|d| d.as_deref())
            && has_choice(&config, SessionConfigOptionCategory::ThoughtLevel, prev_def)
            && current_of(&config, SessionConfigOptionCategory::ThoughtLevel).as_deref() != Some(prev_def)
        {
            let (res, next) = apply_one(conn, session_id, config, SessionConfigOptionCategory::ThoughtLevel, prev_def).await;
            config = next;
            if let Err(e) = res {
                return (Err(e), config);
            }
        }
        let target_model = match model.as_deref() {
            Some(m) => Some(m.to_owned()),
            None => match current_of(&config, SessionConfigOptionCategory::Model) {
                None if applied.model.is_some() => {
                    warn!(session = %session_id, "model reset refused: the agent's option list has no model now");
                    return (Err(AcpError::ConfigRejected { id: "model".to_owned(), value: "default".to_owned(), current: None }), config);
                }
                None => None,
                Some(cur) => match applied.default_model.as_deref() {
                    Some(def) if has_choice(&config, SessionConfigOptionCategory::Model, def) => {
                        (applied.dirty || cur != def).then(|| def.to_owned())
                    }
                    None if applied.model.is_none() => None,
                    _ => {
                        return (
                            Err(AcpError::ConfigRejected {
                                id: option_id_or(&config, SessionConfigOptionCategory::Model, "model"),
                                value: "default".to_owned(),
                                current: Some(cur),
                            }),
                            config,
                        );
                    }
                },
            },
        };
        if let Some(m) = target_model.as_deref() {
            let level_before_switch = current_of(&config, SessionConfigOptionCategory::ThoughtLevel);
            let prev_default = default_levels.get(level_key(prev_model.as_deref())).cloned();
            let (res, next) = apply_one(conn, session_id, config, SessionConfigOptionCategory::Model, m).await;
            config = next;
            if let Err(e) = res {
                return (Err(e), config);
            }
            let resolved_m = current_of(&config, SessionConfigOptionCategory::Model);
            let obs_level = current_of(&config, SessionConfigOptionCategory::ThoughtLevel);
            let carried_override = applied.level.is_some() && obs_level == level_before_switch && obs_level == applied.level && prev_default != Some(level_before_switch);
            if !carried_override {
                note(&mut default_levels, learn, resolved_m.as_deref(), obs_level);
            }
        }
    }

    let expect_model = current_of(&config, SessionConfigOptionCategory::Model);
    if model_changed || level_changed {
        match level.as_deref() {
            Some(l) => {
                let (res, next) = apply_one(conn, session_id, config, SessionConfigOptionCategory::ThoughtLevel, l).await;
                config = next;
                if let Err(e) = res {
                    return (Err(e), config);
                }
            }
            None => {
                if applied.level.is_some() && current_of(&config, SessionConfigOptionCategory::ThoughtLevel).is_none() {
                    warn!(session = %session_id, "level reset refused: the agent's option list has no thought level now");
                    return (Err(AcpError::ConfigRejected { id: "thought_level".to_owned(), value: "default".to_owned(), current: None }), config);
                }
                if let Some(cur_level) = current_of(&config, SessionConfigOptionCategory::ThoughtLevel) {
                    let cur_model = current_of(&config, SessionConfigOptionCategory::Model);
                    match default_levels.get(level_key(cur_model.as_deref())).and_then(|d| d.as_deref()) {
                        Some(def) if has_choice(&config, SessionConfigOptionCategory::ThoughtLevel, def) => {
                            if cur_level != def {
                                let (res, next) = apply_one(conn, session_id, config, SessionConfigOptionCategory::ThoughtLevel, def).await;
                                config = next;
                                if let Err(e) = res {
                                    return (Err(e), config);
                                }
                            }
                        }
                        None if applied.level.is_none() && !applied.dirty => {}
                        _ => {
                            return (
                                Err(AcpError::ConfigRejected {
                                    id: option_id_or(&config, SessionConfigOptionCategory::ThoughtLevel, "thought_level"),
                                    value: "default".to_owned(),
                                    current: Some(cur_level),
                                }),
                                config,
                            );
                        }
                    }
                }
            }
        }
    }

    if let Err(e) = kept(&config, expect_model.as_deref()) {
        return (Err(e), config);
    }
    let next_applied = AppliedConfig {
        model: model.clone(),
        level: level.clone(),
        default_model: applied.default_model.clone(),
        default_levels,
        options: config.clone(),
        dirty: false,
    };
    (Ok(next_applied), config)
}

impl Sessions {
    /// Captures the CLI's current `Found` and catalog generation before spawning an agent so late results stay tied to that CLI version.
    pub(super) async fn prepare_catalog(&self, decl: &Decl) -> Option<(Found, u64)> {
        let (path, scan, catalog) = self.caches.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
        let seq = catalog.next_generation();
        match scan.installed(decl, &path, false).await {
            Ok(found) => Some((found, seq)),
            Err(e) => {
                warn!(agent = %decl.id, kind = ?e.kind, error = %e.message, "skipping opportunistic catalog update: CLI probe failed");
                None
            }
        }
    }

    /// Merges a live session's options into the catalog cache, and a main session's capabilities with whether its session `opened`; the returned task does the write.
    pub(super) fn record_catalog(&self, decl: Decl, ctx: Option<(Found, u64)>, options: Option<Vec<SessionConfigOption>>, fresh_write: bool, caps: Option<(acp::Caps, Opening)>) -> Option<tokio::task::JoinHandle<()>> {
        let (found, spawn_seq) = ctx?;
        let (_, _, catalog) = self.caches.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
        let write_seq = if fresh_write { catalog.next_generation() } else { spawn_seq };
        Some(tokio::task::spawn_blocking(move || {
            if let Some(options) = options {
                catalog.merge_options(decl.clone(), found.clone(), &options, spawn_seq, write_seq);
            }
            if let Some((caps, opening)) = caps {
                catalog.store_caps(&decl, &found, caps, opening, spawn_seq, write_seq);
            }
        }))
    }

    /// Updates an existing session's model and thinking level within its current agent, and its permission mode when given (applied to a live agent at once); returns the authoritative updated `Meta` (with bumped `rev`).
    pub fn set_config(&self, id: &str, model: Option<String>, level: Option<String>, permission: Option<Permission>) -> Result<Meta, SessionError> {
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let (model, level) = match (&model, &level, permission) {
            (None, None, Some(_)) => (s.meta.model.clone(), s.meta.level.clone()),
            _ => (model, level),
        };
        self.settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .usable(&s.meta.agent, model.as_deref())
            .map_err(|e| SessionError::Agent(e.into()))?;
        let permission = permission.unwrap_or(s.meta.permission);
        if s.meta.model == model && s.meta.level == level && s.meta.permission == permission {
            return Ok(s.meta.clone());
        }
        let effective = |m: &Option<String>| m.clone().or_else(|| s.meta.run.default_model.clone());
        let target = effective(&model);
        let switches = target != effective(&s.meta.model);
        let known = match target.as_deref() {
            Some(m) => s.meta.run.default_levels.contains_key(level_key(Some(m))),
            None => s.meta.run.default_levels.len() == 1,
        };
        if s.meta.acp.is_some() && s.meta.model.is_some() && model.is_none() && s.meta.run.default_model.is_none() {
            warn!(session = %id, model = ?s.meta.model, "model reset refused: the agent's default model is not recorded for this session");
            let current = s.meta.model.clone();
            return Err(SessionError::Agent(AcpError::ConfigRejected { id: "model".to_owned(), value: "default".to_owned(), current }.into()));
        }
        if s.agent.is_none() && s.meta.acp.is_some() && s.meta.level.is_some() && level.is_none() && !switches && !known {
            warn!(session = %id, ?model, level = ?s.meta.level, "cold level reset refused: no default level is recorded for the session's model");
            let current = s.meta.level.clone();
            return Err(SessionError::Agent(AcpError::ConfigRejected { id: "thought_level".to_owned(), value: "default".to_owned(), current }.into()));
        }
        let mut meta = Meta { model, level, permission, ..s.meta.clone() };
        if permission != s.meta.permission {
            meta.run.allowed.clear();
        }
        s.save_meta(&self.root, &meta, false).map_err(SessionError::Store)?;
        s.meta = meta;
        if let Some(agent) = &s.agent {
            agent.conn.set_policy(&agent.session, permission.policy(), &s.meta.run.allowed);
        }
        s.publish_meta();
        info!(session = %id, model = ?s.meta.model, level = ?s.meta.level, ?permission, rev = ?s.meta.rev, "session config updated");
        Ok(s.meta.clone())
    }

    /// Answers the agent with the user's choice for a waiting permission request, then records it in the thread; when that record fails, session.json keeps the choice for a restart to record. A listed request the agent no longer waits on, left when its end could not be recorded, is ended now and the answer refused.
    pub fn permit(&self, id: &str, ask: &str, option: &str, answers: &[acp::QuestionAnswer]) -> Result<Meta, SessionError> {
        let mut live = self.lock();
        let s = live.get_mut(id).filter(|s| !s.deleting).ok_or_else(|| SessionError::NotFound(id.to_owned()))?;
        let listed = s.meta.permits.iter().any(|p| p == ask);
        let Some(agent) = s.agent.clone().filter(|a| listed && a.conn.waits(&a.session, ask)) else {
            let mut why = format!("{ask} with option {option}");
            if listed {
                why.push_str("; its agent no longer waits");
                warn!(session = %id, permission = %ask, "no agent waits on a listed permission request; ending it");
                s.end_asks(&[ask.to_owned()], Resolution::Cancelled).map_err(SessionError::Store)?;
                if let Err(e) = s.save_meta(&self.root, &s.meta, false) {
                    error!(session = %id, permission = %ask, error = %format!("{e:#}"), "cannot save the ended permission request");
                }
                s.publish_meta();
            }
            return Err(SessionError::Agent(AcpError::NoPermit(why).into()));
        };
        let chosen = |answers| Kind::Permission { id: ask.to_owned(), tool: None, options: Vec::new(), questions: Vec::new(), answers, outcome: Some(Resolution::Chosen(option.to_owned())) };
        let recorded = agent.conn.permit(&agent.session, ask, option, answers, |kept| s.record(chosen(kept))).map_err(|e| SessionError::Agent(e.into()))?;
        let mut meta = s.meta.clone();
        meta.permits.retain(|p| p != ask);
        if option == acp::SESSION {
            meta.run.allowed = agent.conn.allowed(&agent.session);
        }
        if recorded.is_err() {
            meta.run.chosen.insert(ask.to_owned(), option.to_owned());
        }
        if let Err(e) = s.save_meta(&self.root, &meta, false) {
            error!(session = %id, permission = %ask, error = %format!("{e:#}"), "cannot save the answered permission request");
        }
        s.meta = meta;
        s.publish_meta();
        if let Err(e) = recorded {
            error!(session = %id, permission = %ask, %option, error = %format!("{e:#}"), "the agent has the answer but the thread did not record it");
            return Err(SessionError::Store(e));
        }
        Ok(s.meta.clone())
    }

    /// Saves the level `model` has of its own, seen on the ACP session `acp`; not once a stop, a delete or another session has ended the work of `epoch`.
    fn learned(&self, id: &str, acp: &str, epoch: u64, model: &str, level: &Option<String>) {
        let mut live = self.lock();
        let Some(s) = live.get_mut(id).filter(|s| *s.cancel_connect.borrow() == epoch && s.meta.acp.as_deref() == Some(acp)) else { return };
        let mut meta = s.meta.clone();
        meta.run.default_levels.insert(model.to_owned(), level.clone());
        if let Err(e) = s.save_meta(&self.root, &meta, false) {
            warn!(session = %id, %model, error = %format!("{e:#}"), "cannot save the model's own level; the session's next save takes it along");
        }
        s.meta = meta;
    }

    /// Ensures the running hot agent matches `session.json`'s `(model, level)` before prompting; closes the agent if stop interrupts an in-flight RPC.
    pub(super) async fn sync_config(&self, id: &str, n: u64, agent: &Agent) -> anyhow::Result<SyncOutcome> {
        let (meta, mut cancel, epoch) = {
            let live = self.lock();
            let Some(s) = live.get(id).filter(|s| !s.stopping && !s.deleting && s.turn.as_ref().map(|(m, _)| *m) == Some(n)) else {
                return Ok(SyncOutcome::Cancelled);
            };
            (s.meta.clone(), s.cancel_connect.subscribe(), *s.cancel_connect.borrow())
        };
        let applied = agent.applied.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if !applied.dirty && applied.model == meta.model && applied.level == meta.level {
            return Ok(SyncOutcome::Ready);
        }
        let decl = match self.usable(&meta) {
            Ok(decl) => decl,
            Err(_) if self.turn_cancelled(id, n) => return Ok(SyncOutcome::Cancelled),
            Err(e) => return Err(anyhow::Error::from(e)),
        };
        if self.turn_cancelled(id, n) {
            return Ok(SyncOutcome::Cancelled);
        }
        // Reuse only the exact `(decl, Found, spawn_seq)` captured when this hot process launched so upgraded CLIs are never polluted, while fresh `write_seq` updates same-CLI current/levels.
        let cat_ctx = agent
            .catalog_identity
            .as_ref()
            .filter(|(spawn_decl, _, _)| *spawn_decl == decl)
            .map(|(_, found, seq)| (found.clone(), *seq));
        let learn = |model: &str, level: &Option<String>| self.learned(id, &agent.session, epoch, model, level);
        let (res, options) = tokio::select! {
            biased;
            _ = cancel.wait_for(|v| *v != epoch) => {
                info!(session = %id, turn = n, "config update cancelled in flight; closing hot agent to prevent late writes");
                return Ok(SyncOutcome::CloseAgent);
            }
            out = reconfigure(&agent.conn, &agent.session, &applied, [&meta.model, &meta.level], &learn) => out,
        };
        self.record_catalog(decl, cat_ctx, Some(options), true, None);
        match res {
            Ok(next_applied) => {
                *agent.applied.lock().unwrap_or_else(|e| e.into_inner()) = next_applied;
                info!(session = %id, turn = n, model = ?meta.model, level = ?meta.level, "hot agent reconfigured");
                Ok(SyncOutcome::Ready)
            }
            Err(e) if self.turn_cancelled(id, n) => {
                info!(session = %id, turn = n, error = %e, "config update interrupted by stop or delete; closing hot agent");
                Ok(SyncOutcome::CloseAgent)
            }
            Err(e) => Err(anyhow::Error::from(e)),
        }
    }

    /// Probes CLI version first, then verifies the agent and model are enabled right before starting, opens/resumes ACP, and keeps the agent.
    pub(super) async fn connect(self: &Arc<Self>, id: &str, mut cancel: watch::Receiver<u64>, epoch: u64) -> anyhow::Result<Arc<Agent>> {
        let meta = self.lock().get(id).map(|s| s.meta.clone()).ok_or_else(|| AcpError::UnknownSession(id.to_owned()))?;
        // A session that was never opened starts over, so nothing is learned of it before `keep`.
        let learn = |model: &str, level: &Option<String>| if let Some(acp) = &meta.acp { self.learned(id, acp, epoch, model, level) };
        let started = async {
            let decl_hint = self.usable(&meta).ok();
            let cat_ctx = match decl_hint.as_ref() {
                Some(d) => self.prepare_catalog(d).await,
                None => None,
            };
            let decl = self.usable(&meta)?;
            let cat_ctx = cat_ctx.filter(|_| decl_hint.as_ref() == Some(&decl));
            let (tx, raw) = unbounded_channel();
            let conn = Connection::start_for(Some(id), false, &decl.command, &decl.main.args, tx).await?;
            let modes = Modes { main: decl.main.mode.as_deref(), plan: decl.worker.mode.as_deref(), full: full_modes(&decl.id), away: if meta.acp.is_some() { &meta.run.away } else { &[] } };
            let (http, sse) = conn.mcp();
            let servers = crate::mcp::for_session(&self.data, id, http, sse).map_err(|e| anyhow!("{e}"))?;
            let (res, options) = open_session(&conn, (&meta.dir, meta.acp.as_deref()), Policy::Plan, modes, [&meta.model, &meta.level], (meta.run.default_model.as_deref(), &meta.run.default_levels, &learn), servers).await;
            let identity = cat_ctx.as_ref().map(|(found, seq)| (decl.clone(), found.clone(), *seq));
            let caps = (conn.caps(res.as_ref().map(|o| o.modes.clone()).unwrap_or_default()), Opening::of(&res));
            if let Some(write) = self.record_catalog(decl.clone(), cat_ctx, options, false, Some(caps))
                && let Err(e) = write.await
            {
                error!(session = %id, error = %e, "the session's capabilities were not recorded");
            }
            match res {
                Ok(opened) => Ok((conn, raw, opened, decl.worker.mode, identity)),
                Err(e) => {
                    if let Err(c) = conn.close().await {
                        warn!(session = %id, error = %c, "agent close after failed open");
                    }
                    Err(anyhow::Error::from(e))
                }
            }
        };
        let (conn, mut raw, opened, worker_mode, identity) = tokio::select! {
            started = started => started?,
            _ = cancel.wait_for(|v| *v != epoch) => {
                info!(session = %id, "agent startup cancelled by stop or delete");
                bail!("session {id} stopped or deleted while its agent started");
            }
        };
        let ((to_main, rx), (to_meta, from_meta)) = (unbounded_channel(), unbounded_channel());
        conn.adopt(&opened.id, to_main, Some(to_meta), &mut raw);
        tokio::spawn(unrouted(raw));
        let agent = Arc::new(Agent::new(conn, opened.id, rx, worker_mode, opened.applied, identity, opened.home));
        match self.keep(id, epoch, &agent) {
            Ok(true) => {
                info!(session = %id, acp = %agent.session, "agent connected");
                *agent.metadata.lock().unwrap_or_else(|e| e.into_inner()) = Some(tokio::spawn(Sessions::metadata(Arc::downgrade(self), Arc::downgrade(&agent), id.to_owned(), from_meta)));
                Ok(agent)
            }
            Ok(false) => {
                close(&agent).await;
                Err(AcpError::UnknownSession(id.to_owned()).into())
            }
            Err(e) => {
                error!(session = %id, error = %format!("{e:#}"), "agent not kept; it closes");
                close(&agent).await;
                Err(e)
            }
        }
    }

    pub(super) fn usable(&self, meta: &Meta) -> Result<Decl, AgentError> {
        self.settings.lock().unwrap_or_else(|e| e.into_inner()).usable(&meta.agent, meta.model.as_deref())
    }

    /// Stores the agent and its ACP session id; the commands and context of the last process stay until this one reports its own, unless it holds another ACP session; false when the session is gone or startup was cancelled. The agent is installed only after the save succeeds.
    fn keep(&self, id: &str, epoch: u64, agent: &Arc<Agent>) -> anyhow::Result<bool> {
        let mut live = self.lock();
        let Some(s) = live.get_mut(id).filter(|s| !s.deleting && !s.stopping && *s.cancel_connect.borrow() == epoch) else { return Ok(false) };
        let moved = s.meta.acp.as_deref() != Some(agent.session.as_str());
        let stale = !s.meta.permits.is_empty() || moved && (!s.meta.commands.is_empty() || s.meta.context.is_some());
        s.close_asks(Resolution::Cancelled).context("close the previous agent's permission requests")?;
        agent.conn.set_policy(&agent.session, s.meta.permission.policy(), &s.meta.run.allowed);
        let (default_model, defaults) = {
            let applied = agent.applied.lock().unwrap_or_else(|e| e.into_inner());
            (applied.default_model.clone(), applied.default_levels.clone())
        };
        if stale || moved || s.meta.run.default_levels != defaults || s.meta.run.default_model != default_model || s.meta.run.away != agent.home.away {
            let mut meta = Meta { acp: Some(agent.session.clone()), ..s.meta.clone() };
            if moved {
                (meta.commands, meta.context) = (Vec::new(), None);
            }
            meta.run.default_levels = defaults;
            meta.run.default_model = default_model;
            meta.run.away = agent.home.away.clone();
            s.save_meta(&self.root, &meta, false)?;
            s.meta = meta;
            if stale {
                s.publish_meta();
            }
        }
        s.agent = Some(agent.clone());
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::SessionConfigSelectOption;

    #[test]
    fn resolve_model_exact_unique_and_ambiguous() {
        let opt = SessionConfigOption::select(
            "model",
            "Model",
            "default",
            vec![
                SessionConfigSelectOption::new("default", "Default"),
                SessionConfigSelectOption::new("opus", "Opus 5.5"),
                SessionConfigSelectOption::new("remote-magpie/claude/claude-opus-5-5[1m]", "Claude Opus 5.5 1M"),
                SessionConfigSelectOption::new("claude-fable-5-1", "Fable 5.1"),
                SessionConfigSelectOption::new("claude-fable-5", "Fable 5"),
            ],
        )
        .category(SessionConfigOptionCategory::Model);
        assert_eq!(resolve_model(&opt, "opus").as_deref(), Some("opus"));
        assert_eq!(resolve_model(&opt, "claude-opus-5-5").as_deref(), Some("remote-magpie/claude/claude-opus-5-5[1m]"));
        assert_eq!(resolve_model(&opt, "claude-fable-5").as_deref(), Some("claude-fable-5"));
        assert_eq!(resolve_model(&opt, "fable"), None);
        assert_eq!(resolve_model(&opt, "missing"), None);
        let empty = SessionConfigOption::select("model", "Model", "default", Vec::<SessionConfigSelectOption>::new()).category(SessionConfigOptionCategory::Model);
        assert_eq!(resolve_model(&empty, "custom-v1").as_deref(), Some("custom-v1"));
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 512, failure_persistence: None, ..Default::default() })]

        /// I17: resolve gives the exact id, else the id of the one choice whose id or name holds the request without ASCII case, else nothing; an empty catalog passes the request through.
        #[test]
        fn i17_a_request_resolves_to_the_exact_or_only_matching_model(
            catalog in proptest::collection::vec(("[a-cA-C-]{1,5}", "[a-cA-C ]{0,5}"), 0..6),
            request in "[a-cA-C-]{1,3}",
        ) {
            let choices: Vec<SessionConfigSelectOption> = catalog.iter().map(|(id, name)| SessionConfigSelectOption::new(id.clone(), name.clone())).collect();
            let opt = SessionConfigOption::select("model", "Model", "x", choices).category(SessionConfigOptionCategory::Model);
            let low = request.to_ascii_lowercase();
            let hits: Vec<&String> = catalog.iter().filter(|(id, name)| id.to_ascii_lowercase().contains(&low) || name.to_ascii_lowercase().contains(&low)).map(|(id, _)| id).collect();
            let want = match () {
                _ if catalog.is_empty() || catalog.iter().any(|(id, _)| *id == request) => Some(request.clone()),
                _ if hits.len() == 1 => Some(hits[0].clone()),
                _ => None,
            };
            proptest::prop_assert_eq!(resolve_model(&opt, &request), want, "{:?}", catalog);
        }
    }
}

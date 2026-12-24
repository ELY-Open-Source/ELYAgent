use std::path::Path;

use agent_client_protocol::v1::schema::{
    ForkSessionRequest, LoadSessionRequest, McpServer, NewSessionRequest, SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue, SessionModeState, SetSessionConfigOptionRequest, SetSessionModeRequest,
};
use tracing::{debug, info, warn};

use super::routing::{advance, hold, listed, lose, unlocked, usable};
use super::{Away, Claim, Connection, Home, Modes, PLAN, Policy, Session, Stage, Switch, Via, Worker};
use crate::acp::event::{self, AcpError, Choice};

impl Connection {
    /// Opens a session.
    pub async fn new_session(&self, cwd: &Path, policy: Policy, modes: Modes<'_>, servers: Vec<McpServer>) -> Result<Session, AcpError> {
        let routes = self.routes.clone();
        let request = NewSessionRequest::new(cwd.to_path_buf()).mcp_servers(servers);
        let (r, claim) = self.ordered(request, move |r| Claim::take(&routes, &r.session_id.to_string(), policy, Stage::Preparing)).await?;
        let claim = claim.ok_or_else(|| AcpError::SessionExists(r.session_id.to_string()))?;
        self.ready(claim.at(cwd), "new", policy, r.modes, r.config_options, modes).await
    }

    /// Resumes a session; history the agent replays during load is not forwarded.
    pub async fn load_session(&self, id: &str, cwd: &Path, policy: Policy, modes: Modes<'_>, servers: Vec<McpServer>) -> Result<Session, AcpError> {
        if !self.can_load() {
            return Err(AcpError::NoLoad);
        }
        let claim = Claim::take(&self.routes, id, policy, Stage::Loading).ok_or_else(|| AcpError::SessionExists(id.to_owned()))?;
        let (routes, sid, epoch) = (self.routes.clone(), id.to_owned(), claim.epoch);
        let request = LoadSessionRequest::new(id.to_owned(), cwd.to_path_buf()).mcp_servers(servers);
        let (r, ()) = self.ordered(request, move |_| advance(&routes, &sid, epoch)).await?;
        self.ready(claim.at(cwd), "load", policy, r.modes, r.config_options, modes).await
    }

    /// Forks a Ready session for a follow-up; the copy always runs under read-only rules.
    pub async fn fork(&self, id: &str, cwd: &Path, mode: Option<&str>) -> Result<Session, AcpError> {
        if !self.can_fork() {
            return Err(AcpError::NoFork);
        }
        usable(&self.routes, id, false)?;
        let routes = self.routes.clone();
        let request = ForkSessionRequest::new(id.to_owned(), cwd.to_path_buf());
        let (r, claim) = self.ordered(request, move |r| Claim::take(&routes, &r.session_id.to_string(), Policy::ReadOnly, Stage::Preparing)).await?;
        let fork = r.session_id.to_string();
        let claim = claim.ok_or_else(|| AcpError::SessionExists(fork.clone()))?;
        info!(main = %id, fork = %fork, "forked");
        self.ready(claim.at(cwd), "fork", Policy::ReadOnly, r.modes, r.config_options, Modes { main: mode, ..Modes::default() }).await
    }

    /// Read-only sessions on an agent with switchable modes must name their Worker mode.
    async fn ready(
        &self,
        claim: Claim,
        how: &str,
        policy: Policy,
        modes: Option<SessionModeState>,
        config: Option<Vec<SessionConfigOption>>,
        wanted: Modes<'_>,
    ) -> Result<Session, AcpError> {
        let mode = wanted.main;
        let id = claim.id.clone();
        let mut config = config.unwrap_or_default();
        let held = policy == Policy::ReadOnly;
        let applied = match mode {
            Some(mode) => self.apply_mode(&id, held, modes.as_ref(), &config, mode).await.map(Some),
            None if policy == Policy::ReadOnly && switchable(modes.as_ref(), &config) => Err(AcpError::WorkerModeRequired),
            None => Ok(None),
        };
        let worker = match (policy, mode, &applied) {
            (Policy::ReadOnly, Some(mode), Ok(Some(_))) => Some(worker(mode, &config)),
            _ => None,
        };
        let via = match applied {
            Ok(Some((via, updated))) => {
                config = updated.unwrap_or(config);
                Some(via)
            }
            Ok(None) => None,
            Err(e) => {
                warn!(session = %id, how, error = %e, "session not ready");
                return Err(e);
            }
        };
        let home = home(modes.as_ref(), &config, via.as_ref(), wanted);
        if let Err(e) = claim.ready(worker) {
            warn!(session = %id, how, error = %e, "session not ready");
            return Err(e);
        }
        let available: Vec<String> = modes.iter().flat_map(|m| &m.available_modes).map(|m| m.id.to_string()).collect();
        info!(session = %id, mode = how, ?policy, current = ?modes.as_ref().map(|m| m.current_mode_id.to_string()), ?available, "session ready");
        let modes = offered(modes.as_ref(), &config);
        Ok(Session { id, config, modes, home })
    }

    /// Applies a Worker mode as an ACP session mode, or else as the `mode` category config option; with `held`, the route keeps it, as the opening `config` names it, from the agent's answer on.
    async fn apply_mode(
        &self,
        id: &str,
        held: bool,
        modes: Option<&SessionModeState>,
        config: &[SessionConfigOption],
        mode: &str,
    ) -> Result<(Via, Option<Vec<SessionConfigOption>>), AcpError> {
        if modes.is_some_and(|m| m.available_modes.iter().any(|a| a.id.to_string() == mode)) {
            // session/set_mode answers with an empty result; success is the only confirmation ACP gives.
            let request = SetSessionModeRequest::new(id.to_owned(), mode.to_owned());
            let kept = held.then(|| worker(mode, config)).zip(self.epoch(id));
            let (routes, sid) = (self.routes.clone(), id.to_owned());
            self.ordered(request, move |_| kept.map(|(w, epoch)| hold(&routes, &sid, epoch, w))).await?;
            info!(session = %id, %mode, via = "session mode", "mode set");
            return Ok((Via::SessionMode, None));
        }
        match event::option(config, SessionConfigOptionCategory::Mode) {
            Some(o) if event::values(o).iter().any(|v| v == mode) => {
                let option = o.id.to_string();
                let updated = self.send_config(id, &option, SessionConfigOptionValue::from(mode), held.then(|| worker(mode, config))).await?;
                info!(session = %id, %mode, via = "config option", "mode set");
                Ok((Via::Config(option), Some(updated)))
            }
            _ => Err(AcpError::ModeMissing(mode.to_owned())),
        }
    }

    /// Sets one config option and returns the agent's new option list.
    pub async fn set_config(&self, session: &str, id: &str, value: SessionConfigOptionValue) -> Result<Vec<SessionConfigOption>, AcpError> {
        usable(&self.routes, session, false)?;
        unlocked(&self.routes, session, id)?;
        self.send_config(session, id, value, None).await
    }

    /// Sets one config option; the returned full list must still hold a Worker session's mode, which `held` records first while Preparing; a reply to an earlier generation of the route changes nothing.
    async fn send_config(&self, session: &str, id: &str, value: SessionConfigOptionValue, held: Option<Worker>) -> Result<Vec<SessionConfigOption>, AcpError> {
        let request = SetSessionConfigOptionRequest::new(session.to_owned(), id.to_owned(), value.clone());
        let (routes, sid, epoch) = (self.routes.clone(), session.to_owned(), self.epoch(session));
        let (r, lost) = self
            .ordered(request, move |r| {
                let epoch = epoch?;
                if let Some(w) = held {
                    hold(&routes, &sid, epoch, w);
                }
                lose(&routes, &sid, Some(epoch), |w| listed(w, &r.config_options))
            })
            .await?;
        let option = r.config_options.iter().find(|o| o.id.to_string() == id);
        let applied = option.is_some_and(|o| event::applied(o, &value));
        let value = event::value_text(&value);
        if !applied {
            return Err(AcpError::ConfigRejected { id: id.to_owned(), value, current: option.and_then(event::current) });
        }
        if let Some(mode) = lost {
            warn!(%session, %id, %value, mode = %mode, "config answer left the worker mode");
            return Err(AcpError::ModeLost(session.to_owned()));
        }
        info!(%session, %id, %value, "config option set");
        Ok(r.config_options)
    }

    /// Switches the session to `to` the way the agent offers it; returns the new config options when set through one, and sets no option whose value in `options` is already the mode.
    pub async fn switch(&self, session: &str, to: &Switch, options: &[SessionConfigOption]) -> Result<Option<Vec<SessionConfigOption>>, AcpError> {
        usable(&self.routes, session, false)?;
        let mode = to.mode.as_str();
        if let Via::Config(id) = &to.via
            && options.iter().find(|o| o.id.to_string() == *id).and_then(event::current).as_deref() == Some(mode)
        {
            debug!(%session, %mode, "mode option already set");
            return Ok(None);
        }
        let updated = match &to.via {
            Via::SessionMode => {
                self.cx.send_request(SetSessionModeRequest::new(session.to_owned(), mode.to_owned())).block_task().await.map_err(AcpError::from_acp)?;
                None
            }
            Via::Config(option) => Some(self.send_config(session, option, SessionConfigOptionValue::from(mode), None).await?),
        };
        info!(%session, %mode, via = ?to.via, "permission mode switched");
        Ok(updated)
    }
}

/// The Worker mode `mode` as the session's opening option list names it: its Mode-category option, if any, is locked, and tracked when it offers the mode.
fn worker(mode: &str, config: &[SessionConfigOption]) -> Worker {
    let option = event::option(config, SessionConfigOptionCategory::Mode);
    let track = option.is_some_and(|o| event::values(o).iter().any(|v| v == mode));
    Worker { mode: mode.to_owned(), option: option.map(|o| o.id.to_string()), track }
}

/// Session modes followed by `mode` category config values that no session mode already names.
pub(super) fn offered(modes: Option<&SessionModeState>, config: &[SessionConfigOption]) -> Vec<Choice> {
    let mut all: Vec<Choice> = modes.iter().flat_map(|m| &m.available_modes).map(|a| Choice { id: a.id.to_string(), name: a.name.clone() }).collect();
    for choice in event::option(config, SessionConfigOptionCategory::Mode).map(event::choices).unwrap_or_default() {
        if !all.iter().any(|m| m.id == choice.id) {
            all.push(choice);
        }
    }
    all
}

/// Finds plan mode (`plan`, else the stand-in) and full access, each as a session mode before a config value, and what the session returns to; `away` is dropped where the main mode was just `applied` or once the agent no longer offers it.
pub(super) fn home(modes: Option<&SessionModeState>, config: &[SessionConfigOption], applied: Option<&Via>, wanted: Modes<'_>) -> Home {
    let ids: Vec<String> = modes.iter().flat_map(|m| &m.available_modes).map(|m| m.id.to_string()).collect();
    let option = event::option(config, SessionConfigOptionCategory::Mode).map(|o| (Via::Config(o.id.to_string()), event::values(o)));
    let as_option = |mode: &str| option.as_ref().filter(|(_, values)| values.iter().any(|v| v == mode)).map(|(via, _)| via.clone());
    let find = |mode: &str| {
        let via = if ids.iter().any(|m| m == mode) { Via::SessionMode } else { as_option(mode)? };
        Some(Switch { mode: mode.to_owned(), via })
    };
    let holds = |away: &Away| match &away.back.via {
        Via::SessionMode => ids.contains(&away.back.mode),
        via => as_option(&away.back.mode).as_ref() == Some(via),
    };
    let (away, gone): (Vec<Away>, Vec<Away>) = wanted.away.iter().filter(|a| applied != Some(&a.back.via)).cloned().partition(holds);
    for gone in gone {
        warn!(mode = %gone.back.mode, via = ?gone.back.via, "the mode to return to is no longer offered; the session stays in its current one");
    }
    let main = wanted.main.zip(applied).map(|(mode, via)| Switch { mode: mode.to_owned(), via: via.clone() });
    let mode = main.iter().chain(away.iter().map(|a| &a.back)).find(|s| s.via == Via::SessionMode).map(|s| s.mode.clone()).or_else(|| modes.map(|m| m.current_mode_id.to_string()));
    let plan = std::iter::once(PLAN).chain(wanted.plan).find_map(find);
    let full = wanted.full.iter().find_map(|m| find(m));
    Home { plan, full, mode, main, away }
}

pub(super) fn switchable(modes: Option<&SessionModeState>, config: &[SessionConfigOption]) -> bool {
    modes.is_some_and(|m| m.available_modes.len() > 1)
        || event::option(config, SessionConfigOptionCategory::Mode).is_some_and(|o| event::values(o).len() > 1)
}

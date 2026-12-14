//! Session ACP configuration helpers: model resolution and applying model/level on session open or resume.

use std::path::Path;

use agent_client_protocol::v1::schema::{SessionConfigOption, SessionConfigOptionCategory, SessionConfigOptionValue};
use tracing::info;

use crate::acp::{self, AcpError, Connection, Policy};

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

/// Applies `model` and `level` against `config`, returning the final options even when a later option fails.
pub(super) async fn apply_options(
    conn: &Connection,
    session_id: &str,
    mut config: Vec<SessionConfigOption>,
    [model, level]: [&Option<String>; 2],
) -> (Result<(), AcpError>, Vec<SessionConfigOption>) {
    for (category, value) in [(SessionConfigOptionCategory::Model, model), (SessionConfigOptionCategory::ThoughtLevel, level)] {
        let Some(value) = value else { continue };
        let Some(option) = acp::event::option(&config, category.clone()) else {
            return (Err(AcpError::ConfigRejected { id: format!("{category:?}"), value: value.clone(), current: None }), config);
        };
        let resolved = if category == SessionConfigOptionCategory::Model {
            let Some(matched) = resolve_model(option, value) else {
                return (
                    Err(AcpError::ConfigRejected { id: option.id.to_string(), value: value.clone(), current: acp::event::current(option) }),
                    config,
                );
            };
            if matched != *value {
                info!(session = %session_id, requested = %value, resolved = %matched, "model resolved by unique match");
            }
            matched
        } else {
            value.clone()
        };
        let option = option.id.to_string();
        match conn.set_config(session_id, &option, SessionConfigOptionValue::from(resolved.as_str())).await {
            Ok(next) => config = next,
            Err(e) => return (Err(e), config),
        }
    }
    (Ok(()), config)
}

/// Resumes `acp` or opens a new session in `dir`, applying model and level and always returning the latest config options seen.
pub(super) async fn open_session(
    conn: &Connection,
    dir: &Path,
    acp: Option<&str>,
    policy: Policy,
    mode: Option<&str>,
    options: [&Option<String>; 2],
) -> (Result<String, AcpError>, Option<Vec<SessionConfigOption>>) {
    let session = match acp {
        Some(acp) => conn.load_session(acp, dir, policy, mode).await,
        None => conn.new_session(dir, policy, mode).await,
    };
    let session = match session {
        Ok(s) => s,
        Err(e) => return (Err(e), None),
    };
    let (res, config) = apply_options(conn, &session.id, session.config, options).await;
    (res.map(|()| session.id), Some(config))
}

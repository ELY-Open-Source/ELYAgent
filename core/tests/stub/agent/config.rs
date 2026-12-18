use std::path::{Path, PathBuf};

use agent_client_protocol::v1::schema::{
    SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOption, SessionMode, SessionModeState,
};
use agent_client_protocol::Error;

use crate::read_optional_file;

pub(super) fn stub_modes() -> SessionModeState {
    SessionModeState::new(
        "default",
        vec![
            SessionMode::new("default", "Default"),
            SessionMode::new("read-only", "Read-Only"),
            SessionMode::new("plan", "Plan"),
            SessionMode::new("agent", "Agent"),
        ],
    )
}

/// The `mode` option of `--mode-option`: the stub's session modes and `build`, set to `current`; Mode-category unless `current` starts with `~`.
pub(super) fn mode_option(current: &str) -> SessionConfigOption {
    let values = ["default", "read-only", "plan", "agent", "build"].map(|m| SessionConfigSelectOption::new(m, m)).to_vec();
    match current.strip_prefix('~') {
        Some(plain) => SessionConfigOption::select("mode", "Mode", plain.to_owned(), values),
        None => SessionConfigOption::select("mode", "Mode", current.to_owned(), values).category(SessionConfigOptionCategory::Mode),
    }
}

fn parse_model_spec(spec: &str) -> (&str, String, Vec<String>) {
    match spec.split_once(':') {
        Some((id, rest)) => {
            let levels: Vec<String> = rest.split('|').filter(|s| !s.is_empty()).map(str::to_owned).collect();
            let default = levels.first().cloned().unwrap_or_else(|| "medium".to_owned());
            (id, default, levels)
        }
        None => (spec, "medium".to_owned(), vec!["low".into(), "medium".into(), "high".into()]),
    }
}

pub(super) fn model_levels(models: &[String], current_model: &str) -> (String, Vec<String>) {
    for spec in models {
        let (id, def, levels) = parse_model_spec(spec);
        if id == current_model {
            return (def, levels);
        }
    }
    ("medium".to_owned(), vec!["low".into(), "medium".into(), "high".into()])
}

pub(super) fn first_model_id(models: &[String]) -> String {
    models.first().map(|s| parse_model_spec(s).0.to_owned()).unwrap_or_default()
}

pub(super) fn levels_only_spec(spec: &str) -> (String, Vec<String>) {
    let levels: Vec<String> = spec.split('|').filter(|s| !s.is_empty()).map(str::to_owned).collect();
    let default = levels.first().cloned().unwrap_or_else(|| "medium".to_owned());
    (default, levels)
}

pub(super) fn stub_config(models: &[String], levels_only: Option<&str>, current_model: &str, current_level: &str) -> Vec<SessionConfigOption> {
    if let Some(spec) = levels_only {
        let (_, levels) = levels_only_spec(spec);
        let level_opts: Vec<SessionConfigSelectOption> = levels.into_iter().map(|l| SessionConfigSelectOption::new(l.clone(), l)).collect();
        return vec![
            SessionConfigOption::select("thought_level", "Thought Level", current_level.to_owned(), level_opts)
                .category(SessionConfigOptionCategory::ThoughtLevel),
        ];
    }
    let model_opts: Vec<SessionConfigSelectOption> = models
        .iter()
        .map(|s| {
            let id = parse_model_spec(s).0.to_owned();
            SessionConfigSelectOption::new(id.clone(), id)
        })
        .collect();
    let (_, levels) = model_levels(models, current_model);
    let mut opts = vec![SessionConfigOption::select("model", "Model", current_model.to_owned(), model_opts).category(SessionConfigOptionCategory::Model)];
    if !levels.is_empty() {
        let level_opts: Vec<SessionConfigSelectOption> = levels.into_iter().map(|l| SessionConfigSelectOption::new(l.clone(), l)).collect();
        opts.push(
            SessionConfigOption::select("thought_level", "Thought Level", current_level.to_owned(), level_opts)
                .category(SessionConfigOptionCategory::ThoughtLevel),
        );
    }
    opts
}

pub(super) fn save_cfg(load: Option<&PathBuf>, session: &str, model: &str, level: &str) -> Result<(), Error> {
    if let Some(dir) = load {
        std::fs::write(dir.join(format!("{session}.cfg")), format!("{model}\n{level}\n"))
            .map_err(|e| Error::internal_error().data(format!("write cfg: {e}")))?;
    }
    Ok(())
}

pub(super) fn load_cfg(dir: &Path, session: &str) -> Result<Option<(String, String)>, Error> {
    let raw = read_optional_file(&dir.join(format!("{session}.cfg")))?;
    let mut lines = raw.lines();
    let (Some(m), Some(l)) = (lines.next(), lines.next()) else { return Ok(None) };
    Ok(Some((m.to_owned(), l.to_owned())))
}

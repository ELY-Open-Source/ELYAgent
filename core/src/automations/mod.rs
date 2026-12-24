//! `automations.json`: prompts Core sends in a new session of a folder when their rule comes due.

use std::fmt;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use tracing::info;

use crate::home;
use crate::protocol::{Automation, AutomationEntry, Creator, Rule};

mod rule;
#[cfg(test)]
mod props;
#[cfg(test)]
mod tests;

pub use rule::{LATER, LATEST, LONGEST, MINUTES, later, next};

pub const FILE: &str = "automations.json";
/// `automations.json` stays small enough that its list always fits a reply frame.
pub const LIMIT: usize = 1024 * 1024;
const NAME: usize = 100;
const PROMPT: usize = 64 * 1024;
/// Characters of a run's error kept on its automation; the log has all of it.
pub const ERROR: usize = 1024;

#[derive(Debug)]
pub enum AutomationError {
    Invalid(String),
    NotFound(String),
    Io(String),
}

impl fmt::Display for AutomationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(m) | Self::Io(m) => write!(f, "{FILE}: {m}"),
            Self::NotFound(id) => write!(f, "no automation with id {id}"),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    #[serde(default)]
    automations: Vec<Saved>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    automation: Automation,
    /// Unix ms by the clock when the rule last changed or the automation was last turned on; its next run counts from it.
    since: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

static WRITE: Mutex<()> = Mutex::new(());

/// This machine's time zone, read again on each call; jiff caches it for up to 5 minutes, so a change of zone shows within that.
pub fn zone() -> Result<TimeZone, AutomationError> {
    TimeZone::try_system().map_err(|e| AutomationError::Io(format!("cannot read this machine's time zone: {e}")))
}

pub fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

fn load(dir: &Path) -> Result<Stored, AutomationError> {
    let file = path(dir);
    let opened = match crate::files::open(&file) {
        Ok(opened) => opened,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Stored::default()),
        Err(e) => return Err(AutomationError::Io(format!("read {}: {e}", file.display()))),
    };
    let io = |e: std::io::Error| AutomationError::Io(format!("read {}: {e}", file.display()));
    if !opened.metadata().map_err(io)?.is_file() {
        return Err(AutomationError::Io(format!("{} is not a regular file", file.display())));
    }
    let mut body = Vec::new();
    opened.take(LIMIT as u64 + 1).read_to_end(&mut body).map_err(io)?;
    if body.len() > LIMIT {
        return Err(AutomationError::Invalid(format!("{} is over {LIMIT} bytes", file.display())));
    }
    let bad = |why: String| AutomationError::Invalid(format!("{}: {why}", file.display()));
    let stored: Stored = serde_json::from_slice(&body).map_err(|e| bad(e.to_string()))?;
    let value: serde_json::Value = serde_json::from_slice(&body).map_err(|e| bad(e.to_string()))?;
    if serde_json::to_value(&stored).map_err(|e| bad(e.to_string()))? != value {
        return Err(bad("it is not in the form Core writes".to_owned()));
    }
    valid(&stored).map_err(bad)?;
    Ok(stored)
}

/// Writes the automations when they fit LIMIT even with the longest last run and error on every one, so recording a run never fails for size.
fn write(dir: &Path, stored: &Stored) -> Result<(), AutomationError> {
    valid(stored).map_err(AutomationError::Invalid)?;
    let file = path(dir);
    let encode = |s: &Stored| serde_json::to_vec_pretty(s).map_err(|e| AutomationError::Io(format!("encode: {e}")));
    let mut full = Stored { automations: stored.automations.clone() };
    for s in &mut full.automations {
        (s.last, s.error) = (Some(LATEST), Some("\u{0}".repeat(ERROR)));
        s.automation.enabled &= !matches!(s.automation.rule, Rule::Once { .. });
    }
    let room = encode(&full)?.len();
    if room > LIMIT {
        return Err(AutomationError::Invalid(format!("the automations take up to {room} bytes with their last runs and errors, over {LIMIT}")));
    }
    let body = encode(stored)?;
    home::write_file(&file, &body).map_err(|e| AutomationError::Io(format!("write {}: {e}", file.display())))
}

/// What every stored record must hold, checked on each read and before each write.
fn valid(stored: &Stored) -> Result<(), String> {
    let mut ids = std::collections::BTreeSet::new();
    for s in &stored.automations {
        let id = &s.automation.id;
        if !crate::session::valid_id(id) || !ids.insert(id.as_str()) {
            return Err(format!("the id {id:?} is not 32 hex digits or is used twice"));
        }
        check(&s.automation).map_err(|why| format!("{id}: {why}"))?;
        if let Creator::Session { id: by } = &s.automation.creator
            && !crate::session::valid_id(by)
        {
            return Err(format!("{id}: the creating session {by:?} is not 32 hex digits"));
        }
        if s.since > LATEST || s.last.is_some_and(|l| l > LATEST) {
            return Err(format!("{id}: since {} or last {:?} is after 9998-01-01", s.since, s.last));
        }
        if s.error.as_ref().is_some_and(|e| e.chars().count() > ERROR) {
            return Err(format!("{id}: the last error is over {ERROR} characters"));
        }
    }
    Ok(())
}

/// Each automation with its next run in `tz`, and a daily one's runs within a week after it, in saving order.
fn entries(stored: &Stored, tz: &TimeZone) -> Result<Vec<AutomationEntry>, AutomationError> {
    let entry = |s: &Saved| {
        let next = match s.automation.enabled {
            true => next(&s.automation.rule, s.since, s.last, tz).map_err(|why| AutomationError::Invalid(format!("{}: {why}", s.automation.id)))?,
            false => None,
        };
        let later = match next {
            Some(first) => Some(later(&s.automation.rule, s.since, first, tz).map_err(|why| AutomationError::Invalid(format!("{}: {why}", s.automation.id)))?).filter(|runs| !runs.is_empty()),
            None => None,
        };
        Ok(AutomationEntry { automation: s.automation.clone(), next, later, error: s.error.clone() })
    };
    stored.automations.iter().map(entry).collect()
}

/// Every automation in saving order, with its next run in `tz`.
pub fn list(dir: &Path, tz: &TimeZone) -> Result<Vec<AutomationEntry>, AutomationError> {
    entries(&load(dir)?, tz)
}

/// Why `a` cannot be saved, apart from a one-time rule already past.
fn check(a: &Automation) -> Result<(), String> {
    let name = a.name.as_str();
    if name.trim().is_empty() || name.trim() != name || name.chars().any(char::is_control) || name.chars().count() > NAME {
        return Err(format!("a name is 1 to {NAME} characters without surrounding spaces or control characters"));
    }
    if a.prompt.trim().is_empty() || a.prompt.len() > PROMPT {
        return Err(format!("a prompt is not blank and at most {PROMPT} bytes"));
    }
    if !a.dir.is_absolute() {
        return Err(format!("{} is not an absolute folder path", a.dir.display()));
    }
    for (field, value) in [("agent", Some(&a.agent)), ("model", a.model.as_ref()), ("level", a.level.as_ref())] {
        if value.is_some_and(|v| v.trim().is_empty() || v.chars().any(char::is_control)) {
            return Err(format!("{field} is blank or has a control character"));
        }
    }
    match &a.rule {
        Rule::Once { at } => rule::datetime(at).map(drop),
        Rule::Every { minutes } if !(MINUTES..=LONGEST).contains(minutes) => Err(format!("every {minutes} minutes is not {MINUTES} to {LONGEST}")),
        Rule::Every { .. } => Ok(()),
        Rule::Daily { at, days } => {
            rule::time(at)?;
            if days.iter().any(|d| !(1..=7).contains(d)) || days.windows(2).any(|w| w[0] >= w[1]) {
                return Err(format!("days {days:?} are not ascending numbers from 1 (Monday) to 7 (Sunday)"));
            }
            Ok(())
        }
    }
}

/// Creates `a` by `creator` when its id is empty, else replaces the saved one and keeps its creator; clears the last error. A new rule, or turning back on, starts counting at `now` and forgets the last run. Returns the saved entry and the whole list.
pub fn save(dir: &Path, tz: &TimeZone, now: u64, mut a: Automation, creator: Creator) -> Result<(AutomationEntry, Vec<AutomationEntry>), AutomationError> {
    check(&a).map_err(AutomationError::Invalid)?;
    let _write = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut stored = load(dir)?;
    let (at, reset) = match a.id.is_empty() {
        true => {
            a.id = crate::session::new_id().map_err(|e| AutomationError::Io(e.to_string()))?;
            a.creator = creator;
            stored.automations.push(Saved { automation: a.clone(), since: now, last: None, error: None });
            (stored.automations.len() - 1, true)
        }
        false => {
            let at = stored.automations.iter().position(|s| s.automation.id == a.id).ok_or_else(|| AutomationError::NotFound(a.id.clone()))?;
            let old = &mut stored.automations[at];
            a.creator = old.automation.creator.clone();
            let reset = old.automation.rule != a.rule || (a.enabled && !old.automation.enabled);
            if reset {
                old.since = now;
                old.last = None;
            }
            old.automation = a.clone();
            old.error = None;
            (at, reset)
        }
    };
    if let Rule::Once { at } = &a.rule
        && reset
        && next(&a.rule, now, None, tz).map_err(AutomationError::Invalid)?.is_some_and(|due| due <= now)
    {
        return Err(AutomationError::Invalid(format!("the one-time run at {at} has passed")));
    }
    let all = entries(&stored, tz)?;
    write(dir, &stored)?;
    info!(id = %a.id, name = %a.name, enabled = a.enabled, next = ?all[at].next, "automation saved");
    Ok((all[at].clone(), all))
}

/// Deletes the automation `id`, leaving the sessions it ran; returns the list left.
pub fn delete(dir: &Path, tz: &TimeZone, id: &str) -> Result<Vec<AutomationEntry>, AutomationError> {
    let _write = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut stored = load(dir)?;
    let before = stored.automations.len();
    stored.automations.retain(|s| s.automation.id != id);
    if stored.automations.len() == before {
        return Err(AutomationError::NotFound(id.to_owned()));
    }
    let all = entries(&stored, tz)?;
    write(dir, &stored)?;
    info!(id, "automation deleted");
    Ok(all)
}

/// Whether the automation `id` is saved.
pub fn saved(dir: &Path, id: &str) -> Result<bool, AutomationError> {
    Ok(load(dir)?.automations.iter().any(|s| s.automation.id == id))
}

/// What a run of automation `id` opens under: its rule and the moment that counts from, which two changes share only when they are due at the same times.
pub fn version(dir: &Path, id: &str) -> Result<(Rule, u64), AutomationError> {
    load(dir)?.automations.into_iter().find(|s| s.automation.id == id).map(|s| (s.automation.rule, s.since)).ok_or_else(|| AutomationError::NotFound(id.to_owned()))
}

/// Records a scheduled run of `id` at `at`, opened under `version`, so runs due before it merge into this one, with why opening its session failed; a one-time automation turns off once its session is open. A save that changed the rule or turned it back on since forgot the last run, so the run is not recorded then. Needs no time zone, so only reading and writing the file can fail.
pub fn ran(dir: &Path, id: &str, at: u64, version: (Rule, u64), error: Option<String>) -> Result<(), AutomationError> {
    let _write = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut stored = load(dir)?;
    let s = stored.automations.iter_mut().find(|s| s.automation.id == id).ok_or_else(|| AutomationError::NotFound(id.to_owned()))?;
    if (&s.automation.rule, s.since) != (&version.0, version.1) {
        info!(id, at, ?version, since = s.since, "automation rule changed or turned back on after this run opened; the run is not recorded");
        return Ok(());
    }
    s.last = Some(at);
    if error.is_none() && matches!(s.automation.rule, Rule::Once { .. }) {
        s.automation.enabled = false;
    }
    s.error = error.map(|e| e.chars().take(ERROR).collect());
    let failed = s.error.is_some();
    write(dir, &stored)?;
    info!(id, at, failed, "automation run recorded");
    Ok(())
}

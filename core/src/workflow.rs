use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use tracing::{error, info, warn};

use crate::agents::Settings;
use crate::check::Fit;
use crate::home;
use crate::protocol::{Role, Workflow};

/// Name of the built-in workflow; default template lives in code and user edits persist to `ely.md`.
pub const BUILTIN: &str = "ely";
/// The role that edits files, chosen in the composer; only older workflow files name it.
pub const MAIN: &str = "main";
pub const MAX_WORKERS: usize = 8;
/// Holds the name of the default workflow; absent means the built-in one.
const DEFAULT: &str = ".default";
const EXT: &str = "md";
const FENCE: &str = "---";

#[derive(Debug)]
pub enum WorkflowError {
    NotFound(String),
    Builtin(String),
    Exists(String),
    Invalid { name: String, reason: String },
    /// A Worker role names an agent whose self-check does not allow Worker use.
    NotWorker { role: String, agent: String },
    Io(anyhow::Error),
}

impl fmt::Display for WorkflowError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(name) => write!(f, "no workflow named {name}"),
            Self::Builtin(name) => write!(f, "{name} is the built-in workflow"),
            Self::Exists(name) => write!(f, "a workflow named {name} already exists"),
            Self::Invalid { name, reason } => write!(f, "workflow {name}: {reason}"),
            Self::NotWorker { role, agent } => write!(f, "role {role}: agent {agent} has not passed the self-check for Worker use"),
            Self::Io(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for WorkflowError {}

fn role(name: &str, agent: &str, model: Option<&str>, level: Option<&str>) -> Role {
    Role { name: name.to_owned(), agent: agent.to_owned(), model: model.map(str::to_owned), level: level.map(str::to_owned) }
}

/// The read-only built-in workflow, as in the PRD example.
pub fn builtin() -> Workflow {
    Workflow {
        name: BUILTIN.to_owned(),
        roles: vec![
            role("advisor", "claude", Some("fable"), Some("medium")),
            role("reviewer", "codex", Some("gpt-6.2-sol"), Some("high")),
            role("writer", "agy", Some("gemini-4-neon"), Some("medium")),
        ],
        prompt: include_str!("workflow.md").to_owned(),
        default: false,
        builtin: true,
    }
}

/// 1 to 249 lowercase letters, digits and `-`: the rule for role names, so `<role>.jsonl` fits a 255-byte file name; workflow names also stay within 64.
pub(crate) fn word(text: &str) -> bool {
    (1..=249).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn invalid(name: &str, reason: impl Into<String>) -> WorkflowError {
    WorkflowError::Invalid { name: name.to_owned(), reason: reason.into() }
}

/// Names and roles: names of lowercase letters, digits and `-`; at most 8 Workers; unique role names.
fn check(w: &Workflow) -> Result<(), WorkflowError> {
    if !word(&w.name) || w.name.len() > 64 {
        return Err(invalid(&w.name, "names use lowercase letters, digits and -"));
    }
    for (i, r) in w.roles.iter().enumerate() {
        if !word(&r.name) {
            return Err(invalid(&w.name, format!("role name {:?}", r.name)));
        }
        if w.roles[..i].iter().any(|o| o.name == r.name) {
            return Err(invalid(&w.name, format!("role {} appears twice", r.name)));
        }
        let fields = [Some(&r.agent), r.model.as_ref(), r.level.as_ref()];
        if fields.into_iter().flatten().any(|f| f.is_empty() || f == "-" || f.chars().any(char::is_whitespace)) {
            return Err(invalid(&w.name, format!("role {}: agent, model and level are single words", r.name)));
        }
    }
    if w.roles.iter().filter(|r| r.name != MAIN).count() > MAX_WORKERS {
        return Err(invalid(&w.name, format!("more than {MAX_WORKERS} Worker roles")));
    }
    Ok(())
}

/// Every role's agent is declared; main may not be unusable and Workers must have passed the self-check for Worker use.
pub fn check_agents(w: &Workflow, settings: &Settings) -> Result<(), WorkflowError> {
    if let Some(main) = w.roles.iter().find(|r| r.name == MAIN) {
        declared(w, main, settings)?;
        if settings.fit(&main.agent) == Fit::Unusable {
            return Err(invalid(&w.name, format!("role {}: agent {} failed its self-check", main.name, main.agent)));
        }
    }
    check_worker_agents(w, settings)
}

fn declared(w: &Workflow, r: &Role, settings: &Settings) -> Result<(), WorkflowError> {
    if settings.decls().iter().any(|d| d.id == r.agent) { Ok(()) } else { Err(invalid(&w.name, format!("role {}: no agent {}", r.name, r.agent))) }
}

/// Checks only Worker roles (ignoring `main`, which mid-session `session.swarm` leaves unchanged).
pub fn check_worker_agents(w: &Workflow, settings: &Settings) -> Result<(), WorkflowError> {
    for r in w.roles.iter().filter(|r| r.name != MAIN) {
        declared(w, r, settings)?;
        if settings.fit(&r.agent) != Fit::Worker {
            return Err(WorkflowError::NotWorker { role: r.name.clone(), agent: r.agent.clone() });
        }
    }
    Ok(())
}

/// Reads `---`, one `role: agent [model|-] [level]` line per role, `---`, then the prompt.
pub fn parse(name: &str, text: &str) -> Result<Workflow, WorkflowError> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split_inclusive('\n');
    if lines.next().map(|l| l.trim_end()) != Some(FENCE) {
        return Err(invalid(name, "the file does not start with ---"));
    }
    let mut roles = Vec::new();
    let mut closed = false;
    for line in lines.by_ref() {
        let line = line.trim_end();
        if line == FENCE {
            closed = true;
            break;
        }
        let (role_name, rest) = line.split_once(':').ok_or_else(|| invalid(name, format!("role line {line:?} has no :")))?;
        let words: Vec<&str> = rest.split_whitespace().collect();
        let given = |i: usize| words.get(i).copied().filter(|w| *w != "-");
        match words.len() {
            1..=3 => roles.push(role(role_name.trim(), words[0], given(1), given(2))),
            _ => return Err(invalid(name, format!("role line {line:?} needs an agent and at most a model and a level"))),
        }
    }
    if !closed {
        return Err(invalid(name, "the role list is not closed with ---"));
    }
    let workflow = Workflow { name: name.to_owned(), roles, prompt: lines.collect(), default: false, builtin: false };
    check(&workflow)?;
    Ok(workflow)
}

pub fn render(w: &Workflow) -> String {
    let mut text = format!("{FENCE}\n");
    for r in &w.roles {
        let mut line = format!("{}: {}", r.name, r.agent);
        match (&r.model, &r.level) {
            (Some(m), Some(l)) => line.push_str(&format!(" {m} {l}")),
            (Some(m), None) => line.push_str(&format!(" {m}")),
            (None, Some(l)) => line.push_str(&format!(" - {l}")),
            (None, None) => {}
        }
        text.push_str(&line);
        text.push('\n');
    }
    text.push_str(FENCE);
    text.push('\n');
    text.push_str(&w.prompt);
    text
}

fn path(dir: &Path, name: &str) -> std::path::PathBuf {
    dir.join(format!("{name}.{EXT}"))
}

/// A name taken from a request or the marker names a file directly in `dir`, never a path.
fn named(name: &str) -> Result<(), WorkflowError> {
    match word(name) && name.len() <= 64 {
        true => Ok(()),
        false => Err(invalid(name, "names use lowercase letters, digits and -")),
    }
}

fn io(e: std::io::Error, path: &Path) -> WorkflowError {
    WorkflowError::Io(anyhow::Error::new(e).context(path.display().to_string()))
}

/// The marker's content; None when there is no marker.
fn marker(dir: &Path) -> Result<Option<String>, WorkflowError> {
    let file = dir.join(DEFAULT);
    match fs::read_to_string(&file) {
        Ok(name) => Ok(Some(name.trim().to_owned())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io(e, &file)),
    }
}

/// The default workflow's name; a marker naming no saved workflow is reported and the built-in one is used, one breaking the name rule is an error.
fn default_name(dir: &Path) -> Result<String, WorkflowError> {
    let Some(name) = marker(dir)? else { return Ok(BUILTIN.to_owned()) };
    named(&name)?;
    if name == BUILTIN || path(dir, &name).is_file() {
        return Ok(name);
    }
    warn!(%name, dir = %dir.display(), "default workflow file is missing; the built-in workflow is the default");
    Ok(BUILTIN.to_owned())
}

/// The built-in workflow (`ely.md` when customized, else built-in template), then every other `<name>.md` in `dir` by name.
pub fn list(dir: &Path) -> Result<Vec<Workflow>, WorkflowError> {
    let default = default_name(dir)?;
    let ely_path = path(dir, BUILTIN);
    let ely = match fs::read_to_string(&ely_path) {
        Ok(text) => Workflow { builtin: true, ..parse(BUILTIN, &text)? },
        Err(e) if e.kind() == ErrorKind::NotFound => builtin(),
        Err(e) => return Err(io(e, &ely_path)),
    };
    let mut all = vec![ely];
    let entries = match fs::read_dir(dir) {
        Ok(entries) => Some(entries),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(io(e, dir)),
    };
    let mut names = Vec::new();
    for entry in entries.into_iter().flatten() {
        let entry = entry.map_err(|e| io(e, dir))?;
        let file = entry.path();
        if file.extension().is_some_and(|e| e == EXT) {
            let stem = file.file_stem().unwrap_or_default();
            names.push(stem.to_str().ok_or_else(|| invalid(&stem.to_string_lossy(), "names use lowercase letters, digits and -"))?.to_owned());
        }
    }
    names.sort();
    for name in names {
        named(&name)?;
        if name == BUILTIN {
            continue;
        }
        let text = fs::read_to_string(path(dir, &name)).map_err(|e| io(e, &path(dir, &name)))?;
        all.push(parse(&name, &text)?);
    }
    for w in &mut all {
        w.default = w.name == default;
    }
    Ok(all)
}

pub fn get(dir: &Path, name: &str) -> Result<Workflow, WorkflowError> {
    named(name)?;
    list(dir)?.into_iter().find(|w| w.name == name).ok_or_else(|| WorkflowError::NotFound(name.to_owned()))
}

/// The saved text of `name`.
fn read(dir: &Path, name: &str) -> Result<String, WorkflowError> {
    match fs::read_to_string(path(dir, name)) {
        Err(e) if e.kind() == ErrorKind::NotFound => Err(WorkflowError::NotFound(name.to_owned())),
        r => r.map_err(|e| io(e, &path(dir, name))),
    }
}

/// Runs an undo step after a failed change; a failed undo is logged and joins the error.
fn undo(error: WorkflowError, step: &str, done: std::io::Result<()>) -> WorkflowError {
    match done {
        Ok(()) => error,
        Err(e) => {
            error!(step, error = %e, "workflow change left half done");
            WorkflowError::Io(anyhow::anyhow!("{error}; undo {step} failed: {e}"))
        }
    }
}

/// Writes `w`, renamed from `previous` when given, then moves the default mark to `w` only when the default is renamed (`set_default` sets it; `w.default` is ignored), and first clears a mark left by a deleted workflow of the same name, for good; a failed later step undoes the earlier ones. Built-in `ely` may be edited in place but never renamed or overwritten from another name. Agents are checked by the caller.
pub fn save(dir: &Path, previous: Option<&str>, mut w: Workflow) -> Result<(), WorkflowError> {
    named(&w.name)?;
    if let Some(p) = previous {
        named(p)?;
    }
    let before = marker(dir)?;
    let was_default = default_name(dir)?;
    let old_name = previous.unwrap_or(&w.name);
    let mark_to = (was_default == old_name && old_name != w.name).then(|| w.name.clone());
    if w.name == BUILTIN || previous == Some(BUILTIN) {
        if previous != Some(BUILTIN) || w.name != BUILTIN {
            return Err(WorkflowError::Builtin(BUILTIN.to_owned()));
        }
        let ely_path = path(dir, BUILTIN);
        let old_text = match fs::read_to_string(&ely_path) {
            Ok(text) => Some(text),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(io(e, &ely_path)),
        };
        let fixed = builtin();
        if old_text.is_none() && w.roles == fixed.roles && w.prompt == fixed.prompt {
            info!(workflow = BUILTIN, "built-in workflow saved unchanged; no file written");
            return Ok(());
        }
        w.builtin = true;
        check(&w)?;
        fs::create_dir_all(dir).map_err(|e| io(e, dir))?;
        home::write_file(&ely_path, render(&w).as_bytes()).map_err(|e| io(e, &ely_path))?;
        info!(workflow = BUILTIN, marker = ?before, "built-in workflow saved");
        return Ok(());
    }
    w.builtin = false;
    check(&w)?;
    let old_text = previous.map(|p| read(dir, p)).transpose()?;
    let renamed = previous.filter(|p| *p != w.name).zip(old_text);
    if previous.is_none_or(|p| p != w.name) && path(dir, &w.name).exists() {
        return Err(WorkflowError::Exists(w.name.clone()));
    }
    fs::create_dir_all(dir).map_err(|e| io(e, dir))?;
    // Cleared before the write and never put back: it names nothing, so the default stays what it was, while a write can fail after its file landed, which the mark would then make the default.
    if previous != Some(&w.name) && before.as_ref() == Some(&w.name) {
        info!(workflow = %w.name, "removing the default mark of a deleted workflow before its name is used again");
        mark(dir, BUILTIN)?;
    }
    let new = path(dir, &w.name);
    home::write_file(&new, render(&w).as_bytes()).map_err(|e| io(e, &new))?;
    if let Some((old, text)) = &renamed {
        let old_path = path(dir, old);
        if let Err(e) = fs::remove_file(&old_path) {
            return Err(undo(io(e, &old_path), "remove the new workflow file", fs::remove_file(&new)));
        }
        if let Some(name) = &mark_to
            && let Err(e) = mark(dir, name)
        {
            let e = undo(e, "restore the renamed workflow file", home::write_file(&old_path, text.as_bytes()));
            return Err(undo(e, "remove the new workflow file", fs::remove_file(&new)));
        }
    }
    info!(workflow = %w.name, ?previous, moved = ?mark_to, marker = ?before, "workflow saved");
    Ok(())
}

/// Moves only the `.default` marker to an existing workflow (or built-in `ely`) without touching its file.
pub fn set_default(dir: &Path, name: &str) -> Result<(), WorkflowError> {
    named(name)?;
    if name != BUILTIN && !path(dir, name).is_file() {
        return Err(WorkflowError::NotFound(name.to_owned()));
    }
    mark(dir, name)?;
    info!(workflow = %name, "workflow default mark saved");
    Ok(())
}

fn mark(dir: &Path, name: &str) -> Result<(), WorkflowError> {
    let marker = dir.join(DEFAULT);
    let written = match name {
        BUILTIN => match fs::remove_file(&marker) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        },
        _ => fs::create_dir_all(dir).and_then(|()| home::write_file(&marker, name.as_bytes())),
    };
    written.map_err(|e| io(e, &marker))
}

/// Removes a saved workflow; when it was the default, the built-in one becomes the default, and a failed mark puts the file back.
pub fn delete(dir: &Path, name: &str) -> Result<(), WorkflowError> {
    if name == BUILTIN {
        return Err(WorkflowError::Builtin(name.to_owned()));
    }
    named(name)?;
    let was_default = default_name(dir)? == name;
    let text = read(dir, name)?;
    fs::remove_file(path(dir, name)).map_err(|e| io(e, &path(dir, name)))?;
    if was_default && let Err(e) = mark(dir, BUILTIN) {
        return Err(undo(e, "restore the deleted workflow file", home::write_file(&path(dir, name), text.as_bytes())));
    }
    info!(workflow = %name, "workflow deleted");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flow(name: &str, roles: &[(&str, &str)], default: bool) -> Workflow {
        let roles = roles.iter().map(|(n, a)| role(n, a, None, None)).collect();
        Workflow { name: name.to_owned(), roles, prompt: "Rules.\n".to_owned(), default, builtin: false }
    }

    #[test]
    fn files_parse_and_render_back() {
        let text = "---\nmain: claude claude-opus-5-5 medium\nreviewer: codex - high\nwriter: agy\n---\nRules.\n";
        let w = parse("mine", text).unwrap();
        assert_eq!(w.roles[1], role("reviewer", "codex", None, Some("high")));
        assert_eq!(w.roles[2], role("writer", "agy", None, None));
        assert_eq!(w.prompt, "Rules.\n");
        assert_eq!(render(&w), text);
        assert_eq!(parse("ely", &render(&builtin())).unwrap().roles, builtin().roles);
        assert_eq!(parse("crlf", "\u{feff}---\r\nmain: claude\r\n---\r\nx").unwrap().prompt, "x");
    }

    /// T21 (B452): a `.md` file whose name is not UTF-8 fails the whole list instead of being skipped.
    #[test]
    #[cfg(not(target_os = "macos"))] // APFS refuses names that are not UTF-8.
    fn a_workflow_name_that_is_not_utf8_fails_the_list() {
        let dir = crate::repo_tmp("workflows-utf8").join("workflows");
        fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        let stem: std::ffi::OsString = std::os::unix::ffi::OsStringExt::from_vec(vec![b'w', 0xff]);
        #[cfg(windows)]
        let stem: std::ffi::OsString = std::os::windows::ffi::OsStringExt::from_wide(&[u16::from(b'w'), 0xd800]);
        let mut name = stem;
        name.push(".md");
        fs::write(dir.join(name), "---\nmain: claude\n---\n").unwrap();
        let listed = list(&dir);
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
        assert!(matches!(listed, Err(WorkflowError::Invalid { .. })), "{listed:?}");
    }

    #[test]
    fn bad_files_are_refused() {
        let nine: String = (0..9).map(|i| format!("w{i}: codex\n")).collect();
        let bad = [
            "main: claude\n---\n",
            "---\nmain: claude\n",
            "---\nmain: claude\nmain: codex\n---\n",
            "---\nmain claude\n---\n",
            "---\nmain: claude a b c\n---\n",
            "---\nMain: claude\n---\n",
            &format!("---\nmain: claude\n{nine}---\n"),
            &format!("---\n{nine}---\n"),
        ];
        for text in bad {
            assert!(matches!(parse("w", text), Err(WorkflowError::Invalid { .. })), "{text:?}");
        }
        let eight: String = (0..8).map(|i| format!("w{i}: codex\n")).collect();
        assert_eq!(parse("w", &format!("---\nmain: claude\n{eight}---\n")).unwrap().roles.len(), 9);
        assert_eq!(parse("w", "---\nreviewer: codex\n---\n").unwrap().roles.len(), 1, "the composer picks main, so a workflow may list Workers only");
        assert!(matches!(parse("Bad Name", "---\nmain: claude\n---\n"), Err(WorkflowError::Invalid { .. })));
    }

    #[test]
    fn save_copy_rename_default_and_delete() {
        let dir = crate::repo_tmp("workflows").join("workflows");
        let names = |dir: &Path| list(dir).unwrap().into_iter().map(|w| (w.name, w.default)).collect::<Vec<_>>();
        assert_eq!(names(&dir), [("ely".to_owned(), true)]);
        let mut copy = builtin();
        copy.prompt.push_str("More.\n");
        assert!(matches!(save(&dir, None, copy.clone()), Err(WorkflowError::Builtin(_))));
        copy.name = "mine".into();
        copy.builtin = false;
        save(&dir, None, copy.clone()).unwrap();
        assert_eq!(get(&dir, "mine").unwrap().prompt, copy.prompt);
        assert!(matches!(save(&dir, None, copy.clone()), Err(WorkflowError::Exists(_))));
        save(&dir, None, flow("pair", &[("main", "claude"), ("tester", "codex")], true)).unwrap();
        assert_eq!(names(&dir), [("ely".into(), true), ("mine".into(), false), ("pair".into(), false)], "a save never sets the default");
        set_default(&dir, "pair").unwrap();
        assert_eq!(list(&dir).unwrap().into_iter().find(|w| w.default).unwrap().name, "pair");
        save(&dir, Some("pair"), flow("duo", &[("main", "claude"), ("tester", "codex")], false)).unwrap();
        assert_eq!(names(&dir), [("ely".into(), false), ("duo".into(), true), ("mine".into(), false)], "the default follows its rename");
        assert!(matches!(save(&dir, Some("duo"), flow("mine", &[("main", "claude")], true)), Err(WorkflowError::Exists(_))));
        assert!(matches!(save(&dir, Some("gone"), flow("new", &[("main", "claude")], false)), Err(WorkflowError::NotFound(_))));
        let mut ely = builtin();
        ely.default = true;
        save(&dir, Some(BUILTIN), ely.clone()).unwrap();
        assert_eq!(list(&dir).unwrap().into_iter().find(|w| w.default).unwrap().name, "duo", "a stale default true keeps the default");
        set_default(&dir, BUILTIN).unwrap();
        // Editing built-in ely in place persists to ely.md while keeping builtin=true; renaming it is still refused.
        let mut edited_ely = ely.clone();
        edited_ely.roles[0].model = Some("sonnet".into());
        edited_ely.prompt = "Custom default rules.\n".into();
        save(&dir, Some(BUILTIN), edited_ely.clone()).unwrap();
        let reloaded_ely = get(&dir, BUILTIN).unwrap();
        assert!(reloaded_ely.builtin);
        assert!(reloaded_ely.default);
        assert_eq!(reloaded_ely.roles[0].model.as_deref(), Some("sonnet"));
        assert_eq!(reloaded_ely.prompt, "Custom default rules.\n");
        assert!(matches!(save(&dir, Some(BUILTIN), flow("renamed", &[("main", "claude")], false)), Err(WorkflowError::Builtin(_))));
        assert!(matches!(save(&dir, Some("mine"), edited_ely), Err(WorkflowError::Builtin(_))));
        set_default(&dir, "mine").unwrap();
        save(&dir, Some("mine"), Workflow { default: false, ..get(&dir, "mine").unwrap() }).unwrap();
        assert_eq!(list(&dir).unwrap().into_iter().find(|w| w.default).unwrap().name, "mine", "a stale default false keeps the default");
        save(&dir, Some("mine"), Workflow { name: "ours".into(), default: false, ..get(&dir, "mine").unwrap() }).unwrap();
        assert_eq!(list(&dir).unwrap().into_iter().find(|w| w.default).unwrap().name, "ours", "the default follows its rename");
        save(&dir, Some("ours"), Workflow { name: "mine".into(), ..get(&dir, "ours").unwrap() }).unwrap();
        set_default(&dir, "duo").unwrap();
        delete(&dir, "duo").unwrap();
        assert_eq!(names(&dir), [("ely".into(), true), ("mine".into(), false)]);
        assert!(matches!(delete(&dir, "duo"), Err(WorkflowError::NotFound(_))));
        assert!(matches!(delete(&dir, BUILTIN), Err(WorkflowError::Builtin(_))));
        for bad in ["../outside", "a/b", ""] {
            assert!(matches!(delete(&dir, bad), Err(WorkflowError::Invalid { .. })), "{bad}");
            assert!(matches!(save(&dir, Some(bad), flow("ok", &[("main", "claude")], false)), Err(WorkflowError::Invalid { .. })), "{bad}");
        }
        fs::write(dir.join(".default"), "../x").unwrap();
        assert!(matches!(list(&dir), Err(WorkflowError::Invalid { .. })));
        fs::write(dir.join(".default"), "gone").unwrap();
        assert_eq!(list(&dir).unwrap().into_iter().find(|w| w.default).unwrap().name, BUILTIN);
        fs::remove_file(dir.join(".default")).unwrap();
        fs::write(dir.join("Bad Name.md"), "---\nmain: claude\n---\n").unwrap();
        assert!(matches!(list(&dir), Err(WorkflowError::Invalid { .. })));
        fs::remove_file(dir.join("Bad Name.md")).unwrap();
        fs::write(dir.join("broken.md"), "no header").unwrap();
        assert!(matches!(list(&dir), Err(WorkflowError::Invalid { .. })));
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    #[test]
    fn workers_need_the_worker_fit() {
        let settings = Settings::default();
        assert!(check_agents(&builtin(), &settings).is_ok());
        let pi = flow("w", &[("main", "claude"), ("helper", "pi")], false);
        assert!(matches!(check_agents(&pi, &settings), Err(WorkflowError::NotWorker { .. })));
        assert!(check_agents(&flow("w", &[("main", "pi")], false), &settings).is_ok());
        assert!(matches!(check_agents(&flow("w", &[("main", "ghost")], false), &settings), Err(WorkflowError::Invalid { .. })));
    }

    #[test]
    fn set_default_only_updates_marker_without_overwriting_file() {
        let dir = crate::repo_tmp("workflows-default-only").join("workflows");
        save(&dir, None, flow("mine", &[("main", "claude")], false)).unwrap();
        let updated = Workflow { prompt: "Updated by B.\n".to_owned(), ..get(&dir, "mine").unwrap() };
        save(&dir, Some("mine"), updated).unwrap();
        set_default(&dir, "mine").unwrap();
        let after = get(&dir, "mine").unwrap();
        assert!(after.default);
        assert_eq!(after.prompt, "Updated by B.\n");
        set_default(&dir, BUILTIN).unwrap();
        assert!(get(&dir, BUILTIN).unwrap().default);
        assert!(matches!(set_default(&dir, "missing"), Err(WorkflowError::NotFound(_))));
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    /// B700: a save that fails, new or renaming, leaves the workflows and the default as they were, and a file of that name found afterwards is not the default either, as when the write failed after its file landed; nor is a new workflow of that name.
    #[test]
    fn a_failed_save_never_makes_a_deleted_defaults_name_the_default() {
        for previous in [None, Some("bar")] {
            let home = crate::repo_tmp("workflows-stale-mark");
            let dir = home.join("workflows");
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(DEFAULT), "foo\n").unwrap();
            save(&dir, None, flow("bar", &[("w", "codex")], false)).unwrap();
            let listed = || list(&dir).unwrap();
            let before = listed();
            #[cfg(unix)]
            let linked = std::os::unix::fs::symlink("nowhere", path(&dir, "foo"));
            #[cfg(windows)]
            let linked = std::os::windows::fs::symlink_file("nowhere", path(&dir, "foo"));
            let failed = linked.inspect_err(|e| eprintln!("no links here: {e}")).is_ok().then(|| save(&dir, previous, flow("foo", &[("w", "codex")], false)));
            if failed.is_some() {
                fs::remove_file(path(&dir, "foo")).unwrap();
            }
            let after = listed();
            if failed.is_some() {
                fs::write(path(&dir, "foo"), render(&flow("foo", &[("w", "codex")], false))).unwrap();
            } else {
                save(&dir, previous, flow("foo", &[("w", "codex")], false)).unwrap();
            }
            let default = listed().into_iter().find(|w| w.default).unwrap().name;
            fs::remove_dir_all(&home).unwrap();
            assert!(failed.is_none_or(|r| matches!(r, Err(WorkflowError::Io(_)))), "from {previous:?}");
            assert_eq!(after, before, "from {previous:?}");
            assert_eq!(default, BUILTIN, "from {previous:?}");
        }
    }

    fn field() -> impl proptest::strategy::Strategy<Value = String> {
        use proptest::prelude::*;
        prop_oneof!["[a-z0-9.\\[\\]/:_-]{1,12}", "\\PC{1,4}", Just("-".to_owned()), Just("a b".to_owned()), Just("a\u{3000}b".to_owned())]
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 512, failure_persistence: None, ..Default::default() })]

        /// I26: a workflow passes check iff its name and role names follow the word rule, roles are unique, fields are single words and Workers are at most 8; every one that passes parses back from render(w), and parse∘render is the identity on parsed text.
        #[test]
        fn i26_valid_workflows_round_trip_through_their_file(
            name in proptest::prop_oneof!["[a-z0-9-]{1,10}", "[a-zA-Z0-9_ -]{0,10}", "a{64,65}"],
            roles in proptest::prop_oneof![
                proptest::collection::vec(("[a-z0-9-]{1,4}|main|[A-Z]{1,2}|a{249,250}|", field(), proptest::option::of(field()), proptest::option::of(field())), 0..11),
                proptest::strategy::Strategy::prop_map((7usize..=10, proptest::prelude::any::<bool>()), |(n, main)| (0..n).map(|i| (if main && i == 0 { "main".to_owned() } else { format!("w{i}") }, "codex".to_owned(), None, None)).collect()),
            ],
            prompt in "\\PC{0,40}(\n\\PC{0,20}){0,3}",
        ) {
            let roles: Vec<Role> = roles.iter().map(|(n, a, m, l)| role(n, a, m.as_deref(), l.as_deref())).collect();
            let w = Workflow { name: name.clone(), roles: roles.clone(), prompt, default: false, builtin: false };
            let rule = |t: &str| !t.is_empty() && t.chars().count() <= 249 && t.chars().all(|c| matches!(c, 'a'..='z' | '0'..='9' | '-'));
            let single = |f: &str| !f.is_empty() && f != "-" && !f.chars().any(char::is_whitespace);
            let fits = rule(&name) && name.len() <= 64
                && roles.iter().enumerate().all(|(i, r)| rule(&r.name) && !roles[..i].iter().any(|o| o.name == r.name))
                && roles.iter().all(|r| [Some(&r.agent), r.model.as_ref(), r.level.as_ref()].into_iter().flatten().all(|f| single(f)))
                && roles.iter().filter(|r| r.name != "main").count() <= 8;
            proptest::prop_assert_eq!(check(&w).is_ok(), fits, "{:?}", w);
            proptest::prop_assert_eq!(named(&name).is_ok(), rule(&name) && name.len() <= 64);
            if fits {
                let text = render(&w);
                let back = parse(&name, &text);
                proptest::prop_assert_eq!(back.as_ref().ok(), Some(&w), "{:?}", text);
                proptest::prop_assert_eq!(render(&back.unwrap()), text);
            }
        }
    }
}

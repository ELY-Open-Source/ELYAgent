use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use agent_client_protocol::v1::schema::{
    ConfigOptionUpdate, CurrentModeUpdate, PermissionOption, PermissionOptionKind, RequestPermissionOutcome,
    SessionConfigOptionCategory, SessionConfigSelectOption, SessionMode, SessionModeState, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
};
use serde_json::json;

use super::launch::prepend_path;
use super::routing::{advance, answer, drift, hold, listed, lose, route, unlocked, usable};
use super::session::{home, offered, switchable};
use super::*;

fn edit(session: &str) -> RequestPermissionRequest {
    let fields = ToolCallUpdateFields::new().kind(ToolKind::Edit).raw_input(json!({"file_path": "a"}));
    let options = vec![
        PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
        PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
    ];
    RequestPermissionRequest::new(session.to_owned(), ToolCallUpdate::new("t", fields), options)
}

fn chosen(routes: &Routes, session: &str) -> String {
    match answer(routes, &edit(session)).outcome {
        RequestPermissionOutcome::Selected(s) => s.option_id.to_string(),
        other => format!("{other:?}"),
    }
}

fn put(routes: &Routes, id: &str, policy: Policy, stage: Stage, worker: Option<Worker>) {
    let epoch = ROUTE_EPOCH.fetch_add(1, Ordering::Relaxed);
    lock(routes).insert(id.into(), Route { epoch, policy, allowed: Vec::new(), stage, dir: None, worker, left_plan: false });
}

fn note(sid: &str, update: SessionUpdate) -> SessionNotification {
    SessionNotification::new(sid.to_owned(), update)
}

fn usage(sid: &str) -> SessionNotification {
    note(sid, SessionUpdate::UsageUpdate(agent_client_protocol::v1::schema::UsageUpdate::new(1, 2)))
}

#[test]
fn permission_follows_session_policy_and_stage() {
    let routes: Routes = Arc::default();
    put(&routes, "main", Policy::Approve, Stage::Ready, None);
    put(&routes, "fork", Policy::ReadOnly, Stage::Ready, None);
    put(&routes, "preparing", Policy::Approve, Stage::Preparing, None);
    assert_eq!(chosen(&routes, "main"), "allow");
    assert_eq!(chosen(&routes, "fork"), "reject");
    assert_eq!(chosen(&routes, "preparing"), "reject");
    assert_eq!(chosen(&routes, "unknown"), "reject");
}

#[test]
fn replayed_and_unknown_updates_are_dropped() {
    let routes: Routes = Arc::default();
    put(&routes, "loading", Policy::Approve, Stage::Loading, None);
    put(&routes, "preparing", Policy::ReadOnly, Stage::Preparing, None);
    put(&routes, "ready", Policy::Approve, Stage::Ready, None);
    assert!(!route(&routes, &usage("loading")));
    assert!(!route(&routes, &usage("other")));
    assert!(route(&routes, &usage("preparing")));
    assert!(route(&routes, &usage("ready")));
}

#[test]
fn prompts_wait_for_ready() {
    let routes: Routes = Arc::default();
    put(&routes, "loading", Policy::ReadOnly, Stage::Loading, None);
    put(&routes, "preparing", Policy::ReadOnly, Stage::Preparing, None);
    put(&routes, "ready", Policy::ReadOnly, Stage::Ready, None);
    put(&routes, "lost", Policy::ReadOnly, Stage::ModeLost, None);
    assert!(matches!(usable(&routes, "loading", false), Err(AcpError::UnknownSession(_))));
    assert!(matches!(usable(&routes, "preparing", false), Err(AcpError::UnknownSession(_))));
    assert!(matches!(usable(&routes, "preparing", true), Err(AcpError::UnknownSession(_))));
    assert!(usable(&routes, "ready", false).is_ok());
    assert!(matches!(usable(&routes, "lost", false), Err(AcpError::ModeLost(_))));
    assert!(usable(&routes, "lost", true).is_ok());
}

#[test]
fn claim_never_replaces_an_existing_route() {
    let routes: Routes = Arc::default();
    put(&routes, "main", Policy::Approve, Stage::Ready, None);
    assert!(Claim::take(&routes, "main", Policy::ReadOnly, Stage::Preparing).is_none());
    let map = lock(&routes);
    let main = map.get("main").expect("main route kept");
    assert_eq!((main.policy, main.stage), (Policy::Approve, Stage::Ready));
}

#[test]
fn dropped_claims_leave_no_route() {
    let routes: Routes = Arc::default();
    drop(Claim::take(&routes, "new", Policy::ReadOnly, Stage::Preparing));
    assert!(lock(&routes).get("new").is_none());
    let dropped = Claim::take(&routes, "load", Policy::ReadOnly, Stage::Loading).expect("load claim");
    let old_epoch = dropped.epoch;
    drop(dropped);
    advance(&routes, "load", old_epoch);
    assert!(lock(&routes).get("load").is_none());
    let retried = Claim::take(&routes, "load", Policy::ReadOnly, Stage::Loading).expect("retry claim");
    let new_epoch = retried.epoch;
    assert_ne!(old_epoch, new_epoch);
    advance(&routes, "load", old_epoch);
    assert!(!route(&routes, &usage("load")), "stale load response must not advance a retried load");
    advance(&routes, "load", new_epoch);
    assert!(route(&routes, &usage("load")));
    drop(retried);
    let claim = Claim::take(&routes, "kept", Policy::ReadOnly, Stage::Preparing).expect("claim");
    claim.ready(None).expect("ready");
    assert_eq!(lock(&routes).get("kept").map(|r| r.stage), Some(Stage::Ready));
}

#[test]
fn worker_mode_option_is_locked_and_drift_stops_prompts() {
    let routes: Routes = Arc::default();
    let config = Worker { mode: "plan".into(), option: Some("mode".into()), track: true };
    let session = Worker { mode: "default".into(), option: None, track: false };
    put(&routes, "opencode", Policy::ReadOnly, Stage::Ready, Some(config.clone()));
    put(&routes, "claude", Policy::ReadOnly, Stage::Ready, Some(session));
    assert!(matches!(unlocked(&routes, "opencode", "mode"), Err(AcpError::ModeLocked(_))));
    assert!(unlocked(&routes, "opencode", "model").is_ok());
    let values = vec![SessionConfigSelectOption::new("build", "Build"), SessionConfigSelectOption::new("plan", "Plan")];
    let option = |current: &'static str| SessionConfigOption::select("mode", "Mode", current, values.clone()).category(SessionConfigOptionCategory::Mode);
    let config_update = |current| note("opencode", SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(vec![option(current)])));
    assert_eq!(drift(&routes, &config_update("plan")), None);
    assert_eq!(drift(&routes, &config_update("build")), Some("build".into()));
    assert!(matches!(usable(&routes, "opencode", false), Err(AcpError::ModeLost(_))));
    put(&routes, "codex", Policy::ReadOnly, Stage::Ready, Some(config.clone()));
    assert_eq!(drift(&routes, &note("codex", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("plan")))), None);
    assert_eq!(drift(&routes, &note("codex", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("build")))), Some("build".into()), "a mode set through the option is lost through session mode too");
    assert_eq!(drift(&routes, &note("claude", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("default")))), None);
    assert_eq!(drift(&routes, &note("claude", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("auto")))), Some("auto".into()));
    assert_eq!(lock(&routes).get("claude").map(|r| r.stage), Some(Stage::ModeLost));
}

#[test]
fn worker_mode_lost_while_preparing_refuses_ready_and_option_lists_count_by_generation() {
    let routes: Routes = Arc::default();
    let claim = Claim::take(&routes, "claude", Policy::ReadOnly, Stage::Preparing).expect("claim");
    let session = Worker { mode: "default".into(), option: None, track: false };
    assert_eq!(drift(&routes, &note("claude", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("auto")))), None, "no Worker mode held yet");
    hold(&routes, "claude", claim.epoch, session.clone());
    assert_eq!(drift(&routes, &note("claude", SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new("auto")))), Some("auto".into()));
    assert!(matches!(claim.ready(Some(session)), Err(AcpError::ModeLost(s)) if s == "claude"));
    assert!(lock(&routes).get("claude").is_none(), "a refused ready leaves no route");

    let values = vec![SessionConfigSelectOption::new("default", "Default"), SessionConfigSelectOption::new("plan", "Plan")];
    let mode = |current: &str| SessionConfigOption::select("mode", "Mode", current.to_owned(), values.clone()).category(SessionConfigOptionCategory::Mode);
    let model = SessionConfigOption::select("model", "Model", "m2", vec![SessionConfigSelectOption::new("m2", "M2")]);
    let disguised = SessionConfigOption::select("mode", "Mode", "plan", values.clone());
    let mirrored = Worker { mode: "plan".into(), option: Some("mode".into()), track: true };
    let separate = Worker { mode: "read".into(), option: Some("mode".into()), track: false };
    let config = Worker { mode: "plan".into(), option: Some("mode".into()), track: true };
    assert_eq!(listed(&mirrored, &[mode("plan"), model.clone()]), Some("plan".into()));
    assert_eq!(listed(&mirrored, &[mode("default")]), Some("default".into()));
    assert_eq!(listed(&mirrored, std::slice::from_ref(&model)), Some(String::new()));
    assert_eq!(listed(&separate, &[mode("default")]), None, "an option that never offered the Worker mode does not track it");
    assert_eq!(listed(&config, &[disguised]), Some(String::new()), "the same id outside the Mode category is not the Worker option");
    let other = SessionConfigOption::select("persona", "Persona", "terse", vec![SessionConfigSelectOption::new("terse", "Terse")]).category(SessionConfigOptionCategory::Mode);
    assert_eq!(listed(&mirrored, &[other, mode("plan")]), Some("plan".into()), "T139a: the Worker option is found by its id, not as the first Mode option");

    let first = Claim::take(&routes, "opencode", Policy::ReadOnly, Stage::Preparing).expect("claim");
    let old = first.epoch;
    drop(first);
    let claim = Claim::take(&routes, "opencode", Policy::ReadOnly, Stage::Preparing).expect("claim");
    hold(&routes, "opencode", old, config.clone());
    assert!(lock(&routes).get("opencode").is_some_and(|r| r.worker.is_none()), "another generation's answer holds nothing");
    hold(&routes, "opencode", claim.epoch, config.clone());
    claim.ready(Some(config)).expect("ready");
    assert_eq!(lose(&routes, "opencode", Some(old), |w| listed(w, std::slice::from_ref(&model))), None, "a reply to an earlier generation changes nothing");
    assert!(usable(&routes, "opencode", false).is_ok());
    assert_eq!(lose(&routes, "opencode", None, |w| listed(w, &[mode("plan")])), None);
    assert_eq!(lose(&routes, "opencode", None, |w| listed(w, &[model])), Some(String::new()));
    assert!(matches!(usable(&routes, "opencode", false), Err(AcpError::ModeLost(_))));
    assert_eq!(drift(&routes, &note("opencode", SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(Vec::new())))), None, "a lost route stays ModeLost");
}

#[test]
fn worker_mode_is_required_only_when_modes_switch() {
    let two = SessionModeState::new("default", vec![SessionMode::new("default", "Default"), SessionMode::new("plan", "Plan")]);
    let one = SessionModeState::new("default", vec![SessionMode::new("default", "Default")]);
    assert!(switchable(Some(&two), &[]));
    assert!(!switchable(Some(&one), &[]));
    assert!(!switchable(None, &[]));
    let values = vec![SessionConfigSelectOption::new("build", "Build"), SessionConfigSelectOption::new("plan", "Plan")];
    let config = vec![SessionConfigOption::select("mode", "Mode", "build", values).category(SessionConfigOptionCategory::Mode)];
    assert!(switchable(None, &config));
    let ids = |modes: Option<&SessionModeState>| offered(modes, &config).into_iter().map(|c| c.id).collect::<Vec<_>>();
    assert_eq!(ids(None), ["build", "plan"], "config-only modes are offered");
    assert_eq!(ids(Some(&two)), ["default", "plan", "build"], "a config value a session mode names is not repeated");
    let sm = |m: &str| Some(Switch { mode: m.into(), via: Via::SessionMode });
    let by_option = |m: &str| Some(Switch { mode: m.into(), via: Via::Config("mode".into()) });
    let plan = |modes, config: &[SessionConfigOption], fallback| home(modes, config, None, Modes { plan: fallback, ..Modes::default() });
    let found = plan(Some(&two), &[], Some("default"));
    assert_eq!((found.plan, found.mode.as_deref()), (sm("plan"), Some("default")), "plan wins over the fallback");
    let main = home(Some(&two), &[], Some(&Via::SessionMode), Modes { main: Some("agent"), ..Modes::default() });
    assert_eq!((main.plan, main.mode.as_deref(), main.main), (sm("plan"), Some("agent"), sm("agent")), "an applied main mode is returned to");
    let found = plan(None, &config, None);
    assert_eq!((found.backs(&config), found.plan), (vec![by_option("build").unwrap()], by_option("plan")), "plan offered only as a config value");
    assert_eq!(plan(Some(&one), &[], None).plan, None);
    let ro = SessionModeState::new("default", vec![SessionMode::new("default", "Default"), SessionMode::new("read-only", "Read only")]);
    assert_eq!(plan(Some(&ro), &[], Some("read-only")).plan, sm("read-only"), "T109: no plan mode falls back to the Worker mode");
    assert_eq!(plan(Some(&ro), &[], Some("absent")).plan, None);
    let build = vec![SessionConfigSelectOption::new("build", "Build"), SessionConfigSelectOption::new("ask", "Ask")];
    let asks = vec![SessionConfigOption::select("mode", "Mode", "build", build).category(SessionConfigOptionCategory::Mode)];
    assert_eq!(plan(None, &asks, Some("ask")).plan, by_option("ask"));
}

/// T202: each agent's full access mode, as measured or read from its package, is found, with or without a plan mode, and a resumed session returns only from what Ely recorded, where it recorded it.
#[test]
fn t202_full_access_uses_the_agents_own_mode_and_a_resumed_session_returns_from_what_was_recorded() {
    let state = |current: &str, ids: &[&str]| SessionModeState::new(current.to_owned(), ids.iter().map(|m| SessionMode::new((*m).to_owned(), (*m).to_owned())).collect());
    let sm = |m: &str| Switch { mode: m.into(), via: Via::SessionMode };
    let by_option = |m: &str| Switch { mode: m.into(), via: Via::Config("mode".into()) };
    let away = |back: Switch| Away { back, switched: true };
    let find = |agent: &str, plan: Option<&str>, modes: &SessionModeState, away: &[Away]| {
        home(Some(modes), &[], None, Modes { plan, full: crate::agents::full_modes(agent), away, ..Modes::default() })
    };
    for (agent, plan, ids, full) in [
        ("claude", Some("default"), &["default", "acceptEdits", "plan", "auto", "bypassPermissions"][..], Some("bypassPermissions")),
        ("codex", Some("read-only"), &["read-only", "workspace-write", "agent", "agent-full-access"], Some("agent-full-access")),
        ("devin", None, &["accept-edits", "smart", "ask", "plan", "bypass"], Some("bypass")),
        ("droid", None, &["normal", "spec", "auto-low", "auto-medium", "auto-high"], Some("auto-high")),
        ("kimi", None, &["default", "plan", "auto", "yolo"], Some("auto")),
        ("agy", Some("default"), &["default", "accept-edits", "auto", "plan"], None),
        ("omp", None, &["default", "plan"], None),
        ("pi", None, &["medium", "off", "high"], None),
    ] {
        let found = find(agent, plan, &state(ids[0], ids), &[]);
        assert_eq!((found.full.map(|s| s.mode).as_deref(), found.mode.as_deref(), found.away), (full, Some(ids[0]), vec![]), "{agent}");
    }
    let resumed = state("agent-full-access", &["read-only", "agent", "agent-full-access"]);
    let back = find("codex", Some("read-only"), &resumed, &[away(sm("agent"))]);
    assert_eq!((back.away.clone(), back.backs(&[])), (vec![away(sm("agent"))], vec![sm("agent")]), "a later switch returns there too, not to the mode the agent still reports");
    let gone = find("codex", Some("read-only"), &resumed, &[away(sm("retired"))]);
    assert_eq!((gone.away, gone.mode.as_deref()), (vec![], Some("agent-full-access")), "a mode no longer offered is not returned to");
    let main = home(Some(&resumed), &[], Some(&Via::SessionMode), Modes { main: Some("read-only"), away: &[away(sm("agent"))], ..Modes::default() });
    assert_eq!((main.away, main.mode.as_deref()), (vec![], Some("read-only")), "a main mode just applied wins over the recorded one");
    let values = vec![SessionConfigSelectOption::new("default", "Default"), SessionConfigSelectOption::new("bypass", "Bypass")];
    let config = vec![SessionConfigOption::select("mode", "Mode", "bypass", values).category(SessionConfigOptionCategory::Mode)];
    let split = home(Some(&state("build", &["chat", "build", "plan"])), &config, None, Modes { full: crate::agents::full_modes("x"), away: &[away(by_option("default"))], ..Modes::default() });
    assert_eq!((split.away, split.mode.as_deref(), split.full), (vec![away(by_option("default"))], Some("build"), Some(by_option("bypass"))), "the agent's own change in the other place stays");
}

#[test]
fn prepend_path_adds_ely_dir_once() {
    let dir = Path::new(if cfg!(windows) { r"C:\ely\bin" } else { "/opt/ely/bin" });
    let other = Path::new(if cfg!(windows) { r"C:\Windows\System32" } else { "/usr/bin" });
    let joined = prepend_path(dir, Some(other.as_os_str())).expect("prepended");
    let parts: Vec<PathBuf> = std::env::split_paths(&joined).collect();
    assert_eq!(parts, vec![dir.to_path_buf(), other.to_path_buf()]);
    assert_eq!(prepend_path(dir, Some(OsStr::new(&joined))), None);
    if cfg!(windows) {
        assert_eq!(prepend_path(Path::new(r"c:\ELY\BIN"), Some(OsStr::new(&joined))), None);
    }
}

/// What is allowed for the session covers that kind of that session only.
#[test]
fn what_is_allowed_for_a_session_covers_only_its_own_kind() {
    use agent_client_protocol::v1::schema::{PermissionOption, PermissionOptionKind, RequestPermissionOutcome, ToolCallLocation, ToolCallUpdate, ToolCallUpdateFields};
    let routes = Routes::default();
    for id in ["mine", "other"] {
        put(&routes, id, Policy::Ask, Stage::Ready, None);
    }
    for route in lock(&routes).values_mut() {
        route.dir = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    }
    lock(&routes).get_mut("mine").unwrap().allowed = vec![Cover { kind: ToolKind::Read, items: Vec::new() }];
    let (events, _seen) = tokio::sync::mpsc::unbounded_channel();
    for (id, kind, asked) in [("mine", ToolKind::Read, false), ("mine", ToolKind::Edit, true), ("other", ToolKind::Read, true)] {
        let once = PermissionOption::new("once", "Allow", PermissionOptionKind::AllowOnce);
        let request = RequestPermissionRequest::new(id, ToolCallUpdate::new("t", ToolCallUpdateFields::new().kind(kind).locations(vec![ToolCallLocation::new("a")])), vec![once]);
        let told = Arc::new(Mutex::new(None));
        let to = told.clone();
        let open = super::routing::ask(&routes, &Sinks::default(), &events, &Asks::default(), &request, Box::new(move |r| {
            *lock(&to) = Some(r.outcome);
            Ok(())
        }))
        .unwrap();
        assert_eq!(open.is_some(), asked, "{id} {kind:?}");
        let once = matches!(&*lock(&told), Some(RequestPermissionOutcome::Selected(s)) if s.option_id.to_string() == "once");
        assert_eq!(once, !asked, "{id} {kind:?}");
    }
}

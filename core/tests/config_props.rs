//! I18 and V28: session.config lands on the requested or the default model and level, hot, cold and after restarts.
mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{New, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Status};
use proptest::prelude::*;
use serde_json::Value;

const MODELS: &str = "m1:medium|low|high,m4:high|low|medium,m10:low|medium|high";

fn default_level(model: &str) -> &'static str {
    match model {
        "m4" => "high",
        "m10" => "low",
        _ => "medium",
    }
}

fn case(name: &str) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    workdir(&format!("{name}-{}", N.fetch_add(1, Ordering::Relaxed)))
}

fn open(root: &Path, models: &str, sticky: bool) -> Arc<Sessions> {
    open_with(root, models, sticky, &[])
}

fn open_with(root: &Path, models: &str, sticky: bool, extra: &[&str]) -> Arc<Sessions> {
    let load = root.join("load");
    fs::create_dir_all(&load).unwrap();
    let mut args = vec!["--load".to_owned(), load.to_string_lossy().into_owned(), "--config-models".to_owned(), models.to_owned(), "--report-config".to_owned()];
    if sticky {
        args.push("--sticky-level".to_owned());
    }
    args.extend(extra.iter().map(|a| (*a).to_owned()));
    let command = std::iter::once(STUB.to_owned()).chain(args).collect();
    let decl = Decl { id: "pair".to_owned(), name: "pair".to_owned(), detect: STUB.to_owned(), command, main: Params::default(), worker: Params::default() };
    let found = Found { id: "pair".to_owned(), path: STUB.into(), version: Ok("stub".to_owned()) };
    let mut settings = Settings::default();
    settings.add_custom(decl).unwrap();
    settings.set_agent("pair", true, std::slice::from_ref(&found)).unwrap();
    for m in ["m1", "m4", "m10"] {
        settings.add_model("pair", m).unwrap();
        settings.set_model("pair", m, true, &[]).unwrap();
    }
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn create(sessions: &Arc<Sessions>, dir: &Path, model: Option<&str>, level: Option<&str>) -> String {
    let new = New { attach: Vec::new(), dir: dir.to_owned(), agent: "pair".to_owned(), model: model.map(str::to_owned), level: level.map(str::to_owned), text: "t0".to_owned(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false };
    sessions.create(new).unwrap().id
}

/// Runs the turn already started with `text` and gives the model/level the agent reported, or the error that ended it.
async fn reported(sessions: &Sessions, id: &str, text: &str) -> Result<String, String> {
    let start = Instant::now();
    loop {
        assert!(start.elapsed() < Duration::from_secs(30), "turn {text} never ended");
        let events: Vec<Kind> = store::read(&sessions.thread_path(id, "main").unwrap(), 0, 10_000).unwrap().into_iter().map(|e| e.kind).collect();
        let at = events.iter().rposition(|k| matches!(k, Kind::User { text: t, .. } if t == text));
        let after = at.map_or(&[][..], |i| &events[i..]);
        if let Some(Kind::Status { status, turn: None }) = after.last().filter(|_| after.len() > 1) {
            let said = after.iter().find_map(|k| if let Kind::Text { text } = k { text.rsplit_once("[cfg: ").map(|(_, c)| c.trim_end_matches(']').to_owned()) } else { None });
            let error = after.iter().find_map(|k| if let Kind::Error { message, .. } = k { Some(message.clone()) } else { None });
            return match (status, said, error) {
                (Status::Waiting, Some(cfg), None) => Ok(cfg),
                other => Err(format!("{other:?}")),
            };
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn turn(sessions: &Arc<Sessions>, id: &str, n: usize) -> String {
    let text = format!("t{n}");
    sessions.send(id, text.clone(), Vec::new(), false).unwrap();
    text
}

/// One step: a config change (model, level), a Core restart, or a turn.
#[derive(Debug, Clone)]
enum Op {
    Config(Option<&'static str>, Option<&'static str>),
    Restart,
    Send,
}

fn op() -> impl Strategy<Value = Op> {
    let model = prop::option::of(prop::sample::select(vec!["m1", "m4", "m10"]));
    let level = prop::option::of(prop::sample::select(vec!["low", "medium", "high"]));
    prop_oneof![3 => (model, level).prop_map(|(m, l)| Op::Config(m, l)), 1 => Just(Op::Restart), 2 => Just(Op::Send)]
}

fn run<F: Future>(f: F) -> F::Output {
    tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap().block_on(f)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 24, failure_persistence: None, max_shrink_iters: 16, ..ProptestConfig::default() })]

    /// I18: on a sticky or a resetting agent, every turn after any mix of hot and cold model and level changes and restarts runs on Meta's model, else the agent's first default m1, at Meta's level, else the level the agent shows for that model when it comes from a default (its own on a resetting agent, the first session's medium on a sticky one); only a cold level clear may be refused.
    #[test]
    fn i18_turns_run_on_the_requested_or_default_model_and_level(sticky in any::<bool>(), first in (prop::option::of(prop::sample::select(vec!["m1", "m4", "m10"])), prop::option::of(prop::sample::select(vec!["low", "medium", "high"]))), ops in prop::collection::vec(op(), 1..10)) {
        run(async move {
            let root = case("props-config");
            let work = root.join("work");
            fs::create_dir_all(&work).unwrap();
            let mut sessions = open(&root, MODELS, sticky);
            let id = create(&sessions, &work, first.0, first.1);
            let (mut model, mut level) = first;
            let mut wrong = Vec::new();
            let mut cold = false;
            let mut sent = 0;
            let want = |model: Option<&str>, level: Option<&str>| {
                let m = model.unwrap_or("m1");
                format!("{m}/{}", level.unwrap_or(if sticky { "medium" } else { default_level(m) }))
            };
            let got = reported(&sessions, &id, "t0").await;
            if got.as_deref() != Ok(want(model, level).as_str()) {
                wrong.push(format!("t0: {got:?}, want {}", want(model, level)));
            }
            for (n, op) in ops.iter().chain([&Op::Send]).enumerate() {
                if !wrong.is_empty() {
                    break;
                }
                match op {
                    Op::Config(m, l) => match sessions.set_config(&id, m.map(str::to_owned), l.map(str::to_owned), None) {
                        Ok(_) => (model, level) = (*m, *l),
                        Err(e) if cold && l.is_none() && level.is_some() && unknown_default(&sessions, &id, *m, &e) => drop(e),
                        Err(e) => wrong.push(format!("step {n} {op:?} refused: {e:?}")),
                    },
                    Op::Restart => {
                        idle(&sessions).await;
                        drop(sessions);
                        sessions = open(&root, MODELS, sticky);
                        cold = true;
                    }
                    Op::Send => {
                        sent += 1;
                        let text = turn(&sessions, &id, sent);
                        cold = false;
                        let got = reported(&sessions, &id, &text).await;
                        if got.as_deref() != Ok(want(model, level).as_str()) {
                            wrong.push(format!("after step {n} ({op:?}): {got:?}, want {}", want(model, level)));
                        }
                    }
                }
            }
            sessions.delete(&id).await.unwrap();
            idle(&sessions).await;
            drop(sessions);
            fs::remove_dir_all(&root).unwrap();
            assert!(wrong.is_empty(), "sticky {sticky}, first {first:?}, ops {ops:?}: {wrong:#?}");
        });
    }
}

/// True when `e` is the cold level clear's refusal and the session holds no default level for the model it would run on.
fn unknown_default(sessions: &Sessions, id: &str, model: Option<&str>, e: &SessionError) -> bool {
    let meta = sessions.list().into_iter().find(|m| m.id == id).unwrap();
    let target = model.map(str::to_owned).or(meta.run.default_model.clone());
    let known = match &target {
        Some(m) => meta.run.default_levels.contains_key(m),
        None => meta.run.default_levels.len() == 1,
    };
    let refused = matches!(e, SessionError::Agent(e) if matches!(e.downcast_ref::<ely::acp::AcpError>(), Some(ely::acp::AcpError::ConfigRejected { id, value, .. }) if id == "thought_level" && value == "default"));
    refused && !known
}

/// Rewrites the stored session.json through `edit`.
fn rewrite(root: &Path, id: &str, edit: impl FnOnce(&mut Value)) {
    let path = root.join("sessions").join(id).join("session.json");
    let mut stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    edit(&mut stored);
    fs::write(&path, serde_json::to_vec_pretty(&stored).unwrap()).unwrap();
}

/// V28 (B443): the recorded default model that the agent no longer offers fails the turn instead of matching a longer id, and a session saved before the record refuses a model clear and keeps a cleared model as loaded.
#[tokio::test(flavor = "multi_thread")]
async fn a_default_model_the_agent_dropped_or_never_recorded_is_not_guessed() {
    let root = case("config-default-gone");
    let work = root.join("work");
    fs::create_dir_all(&work).unwrap();
    let sessions = open(&root, MODELS, false);
    let id = create(&sessions, &work, Some("m4"), None);
    assert_eq!(reported(&sessions, &id, "t0").await.as_deref(), Ok("m4/high"));
    sessions.set_config(&id, None, None, None).unwrap();
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, "m4:high|low,m10:low|high", false);
    let text = turn(&sessions, &id, 1);
    let got = reported(&sessions, &id, &text).await;
    assert!(got.as_ref().is_err_and(|e| e.contains("Stuck") && e.contains("m1")), "{got:?}");
    sessions.set_config(&id, Some("m4".to_owned()), None, None).unwrap();
    idle(&sessions).await;
    drop(sessions);
    rewrite(&root, &id, |s| drop(s.as_object_mut().unwrap().remove("default_model")));
    let sessions = open(&root, MODELS, false);
    let refused = sessions.set_config(&id, None, None, None);
    assert!(matches!(refused, Err(SessionError::Agent(_))), "{refused:?}");
    let text = turn(&sessions, &id, 2);
    assert_eq!(reported(&sessions, &id, &text).await.as_deref(), Ok("m4/high"));
    idle(&sessions).await;
    drop(sessions);
    rewrite(&root, &id, |s| s["model"] = Value::Null);
    let sessions = open(&root, MODELS, false);
    let text = turn(&sessions, &id, 3);
    assert_eq!(reported(&sessions, &id, &text).await.as_deref(), Ok("m4/high"), "an unknown default runs on the loaded model");
    sessions.set_config(&id, Some("m10".to_owned()), None, None).unwrap();
    assert!(matches!(sessions.set_config(&id, None, None, None), Err(SessionError::Agent(_))));
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

/// V28: after a restart, clearing the level with no model set uses the recorded default model's default level.
#[tokio::test(flavor = "multi_thread")]
async fn a_cold_level_clear_without_a_model_uses_the_default_models_level() {
    let root = case("config-level-default-model");
    let work = root.join("work");
    fs::create_dir_all(&work).unwrap();
    let sessions = open(&root, MODELS, false);
    let id = create(&sessions, &work, Some("m4"), None);
    assert_eq!(reported(&sessions, &id, "t0").await.as_deref(), Ok("m4/high"));
    sessions.set_config(&id, None, Some("high".to_owned()), None).unwrap();
    let text = turn(&sessions, &id, 1);
    assert_eq!(reported(&sessions, &id, &text).await.as_deref(), Ok("m1/high"));
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, MODELS, false);
    sessions.set_config(&id, None, None, None).unwrap();
    let text = turn(&sessions, &id, 2);
    assert_eq!(reported(&sessions, &id, &text).await.as_deref(), Ok("m1/medium"));
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

/// V28 (B446): a cold clear of model and level aims at the default model, which is checked on the option list it is applied to, whether the load restored it or a level restore changed the catalog.
#[tokio::test(flavor = "multi_thread")]
async fn cold_clears_check_the_default_model_where_it_is_applied() {
    let root = case("config-cold-clear");
    let work = root.join("work");
    fs::create_dir_all(&work).unwrap();
    let sessions = open(&root, MODELS, false);
    let id = create(&sessions, &work, None, None);
    assert_eq!(reported(&sessions, &id, "t0").await.as_deref(), Ok("m1/medium"));
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, MODELS, false);
    sessions.set_config(&id, Some("m4".to_owned()), Some("high".to_owned()), None).unwrap();
    sessions.set_config(&id, None, None, None).unwrap();
    let text = turn(&sessions, &id, 1);
    assert_eq!(reported(&sessions, &id, &text).await.as_deref(), Ok("m1/medium"));
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, "m4:high|low|medium,m10:low|medium|high", false);
    let text = turn(&sessions, &id, 2);
    let got = reported(&sessions, &id, &text).await;
    assert!(got.as_ref().is_err_and(|e| e.contains("m1")), "a load that restores a dropped default fails: {got:?}");
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    let sessions = open(&root, MODELS, false);
    let id = create(&sessions, &work, Some("m4"), Some("low"));
    assert_eq!(reported(&sessions, &id, "t0").await.as_deref(), Ok("m4/low"));
    sessions.set_config(&id, None, None, None).unwrap();
    idle(&sessions).await;
    drop(sessions);
    let sessions = open_with(&root, MODELS, false, &["--models-after-set", "m4:high|low|medium,m10:low|medium|high"]);
    let text = turn(&sessions, &id, 1);
    let got = reported(&sessions, &id, &text).await;
    assert!(got.as_ref().is_err_and(|e| e.contains("m1")), "a default dropped by the level restore's reply is not matched to m10: {got:?}");
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

/// T139a review (T119): a level set that moves the agent off the model, cold or hot, and a hot level clear after the agent's option list went empty end the turn with an error instead of running on what Meta does not show.
#[test]
fn a_model_moved_by_its_level_or_an_empty_option_list_fails_the_turn() {
    run(async {
        let root = case("config-kept");
        let work = root.join("work");
        fs::create_dir_all(work.join("m")).unwrap();
        let moved = open_with(&root, MODELS, false, &["--level-resets-model"]);
        let cold = create(&moved, &work, Some("m4"), Some("low"));
        let cold_got = reported(&moved, &cold, "t0").await;
        moved.set_config(&cold, None, None, None).unwrap();
        let plain = reported(&moved, &cold, &turn(&moved, &cold, 1)).await;
        moved.set_config(&cold, Some("m4".to_owned()), Some("low".to_owned()), None).unwrap();
        let hot_got = reported(&moved, &cold, &turn(&moved, &cold, 2)).await;
        moved.delete(&cold).await.unwrap();
        idle(&moved).await;
        drop(moved);
        let emptied = open_with(&root, MODELS, false, &["--empty-on", "1"]);
        let id = create(&emptied, &work, None, Some("high"));
        let first = reported(&emptied, &id, "t0").await;
        emptied.set_config(&id, None, None, None).unwrap();
        let cleared = reported(&emptied, &id, &turn(&emptied, &id, 1)).await;
        let picked = create(&emptied, &work.join("m"), Some("m4"), None);
        reported(&emptied, &picked, "t0").await.unwrap();
        emptied.set_config(&picked, None, None, None).unwrap();
        let unpicked = reported(&emptied, &picked, &turn(&emptied, &picked, 1)).await;
        emptied.delete(&picked).await.unwrap();
        emptied.delete(&id).await.unwrap();
        idle(&emptied).await;
        drop(emptied);
        fs::remove_dir_all(&root).unwrap();

        assert!(cold_got.as_ref().is_err_and(|e| e.contains("m4")), "{cold_got:?}");
        assert_eq!(plain.as_deref(), Ok("m1/medium"), "with nothing to set the turn runs");
        assert!(hot_got.as_ref().is_err_and(|e| e.contains("m4")), "{hot_got:?}");
        assert_eq!(first.as_deref(), Ok("m1/high"));
        assert!(cleared.as_ref().is_err_and(|e| e.contains("thought_level")), "{cleared:?}");
        assert!(unpicked.as_ref().is_err_and(|e| e.contains("model")), "{unpicked:?}");
    });
}

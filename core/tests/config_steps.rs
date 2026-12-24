//! I18: every way to pick, override and clear a session's model and level, hot and after restarts, without letting any refusal pass.

mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use common::{STUB, idle, workdir};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{New, Permission, Sessions};
use ely::store::{self, Kind, Status};

/// m1 is the agent's own; m5 has its default level, and m4's is the level sessions may start on.
const MODELS: &str = "m1:medium|high|low,m4:high|low|medium,m5:medium|low|high";

/// The level `model` runs on when none is set; a sticky agent keeps the one it had, m1's.
fn default_level(model: &str, sticky: bool) -> &'static str {
    if model == "m4" && !sticky { "high" } else { "medium" }
}

fn open(root: &Path, sticky: bool) -> Arc<Sessions> {
    let log = root.join("prompts.log");
    let args = ["--log", log.to_str().unwrap(), "--sticky-level"];
    open_with(root, if sticky { &args } else { &args[..2] })
}

fn open_with(root: &Path, more: &[&str]) -> Arc<Sessions> {
    let load = root.join("load");
    fs::create_dir_all(&load).unwrap();
    let mut command: Vec<String> = [STUB, "--load", load.to_str().unwrap(), "--config-models", MODELS, "--report-config"].map(str::to_owned).to_vec();
    command.extend(more.iter().map(|a| (*a).to_owned()));
    let decl = Decl { id: "cfg".into(), name: "cfg".into(), detect: STUB.into(), command, main: Params::default(), worker: Params::default() };
    let found = Found { id: "cfg".into(), path: STUB.into(), version: Ok("stub".into()) };
    let mut settings = Settings::default();
    settings.add_custom(decl).unwrap();
    settings.set_agent("cfg", true, std::slice::from_ref(&found)).unwrap();
    for m in ["m1", "m4", "m5", "gone"] {
        settings.add_model("cfg", m).unwrap();
        settings.set_model("cfg", m, true, &[]).unwrap();
    }
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

/// What the agent said it ran the turn of `text` on, or the error the turn ended with; an error beside an answer is neither.
async fn ran(sessions: &Sessions, id: &str, text: &str) -> Result<String, String> {
    let start = Instant::now();
    loop {
        assert!(start.elapsed() < Duration::from_secs(60), "the turn of {text} never ended");
        let events: Vec<Kind> = store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).collect();
        let at = events.iter().rposition(|k| matches!(k, Kind::User { text: t, .. } if t == text)).unwrap_or(events.len());
        if let Some(Kind::Status { status, .. }) = events[at..].last()
            && *status != Status::Running
        {
            let said = events[at..].iter().find_map(|k| if let Kind::Text { text } = k { text.rsplit_once("[cfg: ").map(|(_, c)| c.trim_end_matches(']').to_owned()) } else { None });
            let error = events[at..].iter().find_map(|k| if let Kind::Error { message, .. } = k { Some(message.clone()) } else { None });
            return match (status, said, error) {
                (Status::Waiting, Some(on), None) => Ok(on),
                (Status::Stuck, None, Some(e)) => Err(e),
                other => panic!("{text}: {other:?}"),
            };
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

type Pick = (Option<&'static str>, Option<&'static str>);

/// One session's way: what it starts on, what it is then set to, and whether a turn runs on that before the next change.
#[derive(Debug, Clone, Copy)]
struct Way {
    first: Pick,
    then: Pick,
    turn: bool,
}

/// What the ways met, each step by itself, counted from what Core and the agent answered, and how often all ways meet it.
const STEPS: [(&str, usize); 9] = [
    ("first turns that ran", 448),
    ("turns that ran on the change", 192),
    ("turns refused for the model", 32),
    ("turns refused for the level", 32),
    ("levels cleared at once, hot", 48),
    ("levels cleared at once, after a restart", 24),
    ("clears refused after a restart", 24),
    ("turns that ran on another level", 448),
    ("turns that ran on the level cleared", 448),
];
type Met = [AtomicUsize; 9];

fn ways() -> Vec<Way> {
    let mut all = Vec::new();
    for model in [None, Some("m4")] {
        for level in [None, Some("high")] {
            for to in [None, Some("m4"), Some("m5")] {
                for at in [None, Some("low")] {
                    all.extend([true, false].map(|turn| Way { first: (model, level), then: (to, at), turn }));
                }
            }
            // A model and a level the agent does not offer.
            all.extend([(Some("gone"), None), (Some("m5"), Some("ultra"))].map(|then| Way { first: (model, level), then, turn: true }));
        }
    }
    all
}

async fn group(root: &Path, sticky: bool, cold: [bool; 2], met: &Met) -> Vec<String> {
    let on = |(model, level): Pick| {
        let model = model.unwrap_or("m1");
        format!("{model}/{}", level.unwrap_or(default_level(model, sticky)))
    };
    let ways = ways();
    let mut wrong = Vec::new();
    let mut sessions = open(root, sticky);
    let restart = async |sessions: Arc<Sessions>| {
        idle(&sessions).await;
        drop(sessions);
        open(root, sticky)
    };
    let set = |sessions: &Arc<Sessions>, id: &str, (model, level): Pick| sessions.set_config(id, model.map(str::to_owned), level.map(str::to_owned), None).map(drop).map_err(|e| format!("{e:?}"));
    let ids: Vec<String> = ways.iter().enumerate().map(|(n, way)| {
        let dir = root.join("work").join(n.to_string());
        fs::create_dir_all(&dir).unwrap();
        let (model, level) = way.first;
        sessions.create(New { attach: Vec::new(), dir, agent: "cfg".into(), model: model.map(str::to_owned), level: level.map(str::to_owned), text: "first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id
    }).collect();
    let saw = |step: usize, seen: bool| {
        met[step].fetch_add(usize::from(seen), Ordering::Relaxed);
    };
    let mut say = |way: &Way, step: &str, got: String, want: String| {
        if got != want {
            wrong.push(format!("sticky {sticky}, cold {cold:?}, {way:?}, {step}: {got}, want {want}"));
        }
    };
    for (way, id) in ways.iter().zip(&ids) {
        let got = ran(&sessions, id, "first").await;
        say(way, "the first turn", format!("{got:?}"), format!("{:?}", Ok::<_, String>(on(way.first))));
        saw(0, got.is_ok());
    }
    if cold[0] {
        sessions = restart(sessions).await;
    }
    for (n, (way, id)) in ways.iter().zip(&ids).enumerate() {
        say(way, "the change", format!("{:?}", set(&sessions, id, way.then)), "Ok(())".into());
        if way.turn {
            sessions.send(id, format!("then {n}"), Vec::new(), false).unwrap();
        } else if way.then.1.is_some() {
            // The level goes again before any turn: after a restart that needs the model's own level known, from the agent's own model or the turn before.
            let known = !cold[0] || [None, way.first.0].contains(&way.then.0);
            let cleared = set(&sessions, id, (way.then.0, None));
            let refused = cleared.as_ref().is_err_and(|e| e.contains("thought_level: agent reports Some(\"low\") after set default"));
            say(way, "its level cleared at once", format!("{} {refused}", cleared.is_ok()), format!("{known} {}", !known));
            saw(if cold[0] { 5 } else { 4 }, cleared.is_ok());
            saw(6, cleared.is_err());
        }
    }
    let offered = |way: &Way| way.then.0 != Some("gone") && way.then.1 != Some("ultra");
    for (n, (way, id)) in ways.iter().zip(&ids).enumerate().filter(|(_, (way, _))| way.turn) {
        let got = ran(&sessions, id, &format!("then {n}")).await;
        // The agent's own log, as an answer it gave could be lost on its way to the thread.
        let prompts = fs::read_to_string(root.join("prompts.log")).unwrap().lines().filter(|l| l.strip_prefix("start stub: ").is_some_and(|l| l.split(" [").next() == Some(&format!("then {n}")))).count();
        say(way, "the prompts the agent got", prompts.to_string(), usize::from(offered(way)).to_string());
        match offered(way) {
            true => {
                say(way, "the turn on it", format!("{got:?}"), format!("{:?}", Ok::<_, String>(on(way.then))));
                saw(1, got.is_ok());
            }
            false => {
                let named = got.as_ref().is_err_and(|e| e.contains(if way.then.0 == Some("gone") { "gone" } else { "ultra" }));
                say(way, "the turn on what the agent does not offer", format!("{named} {got:?}"), format!("true {got:?}"));
                saw(2, got.as_ref().is_err_and(|e| e.contains("gone")));
                saw(3, got.as_ref().is_err_and(|e| e.contains("ultra")));
            }
        }
    }
    // A level of the same model's that is neither its default nor the one before, then none again.
    let model = |way: &Way| if offered(way) { way.then.0 } else { Some("m5") };
    let other = |way: &Way| if model(way) == Some("m4") && !sticky { "medium" } else { "high" };
    for (step, clear) in [("over", false), ("clear", true)] {
        if clear && cold[1] {
            sessions = restart(sessions).await;
        }
        for (way, id) in ways.iter().zip(&ids) {
            let done = set(&sessions, id, (model(way), (!clear).then(|| other(way))));
            say(way, step, format!("{done:?}"), "Ok(())".into());
            sessions.send(id, step.into(), Vec::new(), false).unwrap();
        }
        for (way, id) in ways.iter().zip(&ids) {
            let got = ran(&sessions, id, step).await;
            say(way, &format!("the turn after {step}"), format!("{got:?}"), format!("{:?}", Ok::<_, String>(on((model(way), (!clear).then(|| other(way)))))));
            saw(if clear { 8 } else { 7 }, got.is_ok());
        }
    }
    idle(&sessions).await;
    drop(sessions);
    wrong
}

/// I18 (B155, B397, B412, B414): when a model or level is picked, overridden or cleared, also after a restart, the next turn runs on it; one the agent does not offer fails the turn without a prompt, and a clear to a level Core does not know is refused.
#[test]
fn i18_a_pick_an_override_or_a_clear_lands_or_says_why() {
    let root = workdir("config-steps");
    let met = Met::default();
    let groups: Vec<(bool, [bool; 2])> = (0..8).map(|n| (n & 1 != 0, [n & 2 != 0, n & 4 != 0])).collect();
    assert_eq!(ways().len(), 4 * (3 * 2 * 2 + 2));
    let next = AtomicUsize::new(0);
    let wrong: Vec<String> = std::thread::scope(|s| {
        let work: Vec<_> = (0..groups.len()).map(|_| s.spawn(|| {
            let mut wrong = Vec::new();
            while let Some((sticky, cold)) = groups.get(next.fetch_add(1, Ordering::Relaxed)) {
                let root = root.join(format!("{sticky}-{}-{}", cold[0], cold[1]));
                fs::create_dir(&root).unwrap();
                let run = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
                wrong.extend(run.block_on(group(&root, *sticky, *cold, &met)));
            }
            wrong
        })).collect();
        work.into_iter().flat_map(|w| w.join().unwrap()).collect()
    });
    assert!(wrong.is_empty(), "{} wrong: {:#?}", wrong.len(), &wrong[..wrong.len().min(5)]);
    let seen: Vec<_> = STEPS.iter().zip(&met).map(|((step, _), n)| (*step, n.load(Ordering::Relaxed))).collect();
    println!("{seen:?}");
    assert_eq!(seen, STEPS);
    fs::remove_dir_all(&root).unwrap();
}

/// I18 (B414): when a session saved without its agent's default model has the levels of two models on record, a clear after a restart is refused; with one on record it is taken.
#[tokio::test(flavor = "multi_thread")]
async fn i18_a_clear_without_a_known_model_needs_the_only_level() {
    let root = workdir("config-unnamed");
    fs::create_dir(root.join("work")).unwrap();
    let mut sessions = open(&root, false);
    let id = sessions.create(New { attach: Vec::new(), dir: root.join("work"), agent: "cfg".into(), model: None, level: Some("high".into()), text: "first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    assert_eq!(ran(&sessions, &id, "first").await, Ok("m1/high".to_owned()));
    let saved = root.join("sessions").join(&id).join("session.json");
    for (levels, taken) in [(serde_json::json!({"m1": "medium", "m4": "high"}), false), (serde_json::json!({"m1": "medium"}), true)] {
        idle(&sessions).await;
        drop(sessions);
        let mut meta: serde_json::Value = serde_json::from_str(&fs::read_to_string(&saved).unwrap()).unwrap();
        meta["default_model"] = serde_json::Value::Null;
        meta["default_levels"] = levels;
        fs::write(&saved, meta.to_string()).unwrap();
        sessions = open(&root, false);
        let cleared = sessions.set_config(&id, None, None, None).map(drop).map_err(|e| format!("{e:?}"));
        assert!(if taken { cleared.is_ok() } else { cleared.as_ref().is_err_and(|e| e.contains("thought_level: agent reports Some(\"high\") after set default")) }, "{taken}: {cleared:?}");
    }
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

fn git(dir: &Path, args: &[&str]) {
    let out = ely::start::output(std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "commit.gpgSign=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// I18 (B733): when the level set on a model the session just moved to is stopped on its way or refused, or the session's delete stops it and then fails, that model's own level outlives a restart and a clear goes back to it.
#[tokio::test(flavor = "multi_thread")]
async fn i18_a_level_that_does_not_land_keeps_the_models_own() {
    let root = workdir("config-stopped");
    for (cold, end) in [false, true].into_iter().flat_map(|cold| ["stopped", "deleted", "refused"].map(|end| (cold, end))) {
        let root = root.join(format!("{cold}-{end}"));
        let (work, gate) = (root.join("work"), root.join("gate"));
        fs::create_dir_all(&work).unwrap();
        fs::create_dir(&gate).unwrap();
        git(&work, &["init", "-q"]);
        git(&work, &["commit", "-q", "--allow-empty", "-m", "init"]);
        // Beside the work folder, as Core takes no checkpoint of a folder inside its data.
        let open = || open_with(&root.join("data"), &["--config-gate", gate.to_str().unwrap()]);
        let mut sessions = open();
        let id = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "cfg".into(), model: None, level: None, text: "first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
        assert_eq!(ran(&sessions, &id, "first").await, Ok("m1/medium".to_owned()));
        if cold {
            idle(&sessions).await;
            drop(sessions);
            sessions = open();
        }
        let level = if end == "refused" { "ultra" } else { "low" };
        fs::write(gate.join("hold-low"), "").unwrap();
        // m4's own level is not the one the first model has.
        sessions.set_config(&id, Some("m4".into()), Some(level.into()), None).unwrap();
        sessions.send(&id, "held".into(), Vec::new(), false).unwrap();
        if end == "refused" {
            assert!(ran(&sessions, &id, "held").await.is_err_and(|e| e.contains("ultra")), "cold {cold}");
        } else {
            let start = Instant::now();
            while !gate.join("entered-low").exists() {
                assert!(start.elapsed() < Duration::from_secs(30), "cold {cold}, {end}: the level never reached the agent");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            if end == "stopped" {
                sessions.stop(&id).await.unwrap();
            } else {
                let lock = work.join(".git").join("refs").join("ely").join(&id).join("1.lock");
                fs::write(&lock, "").unwrap();
                assert!(sessions.delete(&id).await.is_err(), "cold {cold}: the delete did not fail");
                fs::remove_file(&lock).unwrap();
            }
        }
        fs::remove_file(gate.join("hold-low")).unwrap();
        let answers = store::read(&sessions.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap().iter().filter(|e| matches!(e.kind, Kind::Text { .. })).count();
        assert_eq!(answers, 1, "cold {cold}, {end}: the turn whose level did not land was answered");
        idle(&sessions).await;
        drop(sessions);
        sessions = open();
        let kept = sessions.meta(&id).unwrap().run.default_levels;
        assert_eq!(kept.get("m4"), Some(&Some("high".to_owned())), "cold {cold}, {end}: {kept:?}");
        sessions.set_config(&id, Some("m4".into()), None, None).unwrap();
        sessions.send(&id, "after".into(), Vec::new(), false).unwrap();
        assert_eq!(ran(&sessions, &id, "after").await, Ok("m4/high".to_owned()), "cold {cold}, {end}");
        idle(&sessions).await;
        drop(sessions);
    }
    fs::remove_dir_all(&root).unwrap();
}

/// I18 (B733): when session.json cannot be written as the model just moved to shows its own level, and can be again before the turn ends, that level outlives a restart and a clear goes back to it.
#[tokio::test(flavor = "multi_thread")]
async fn i18_a_level_seen_while_the_session_cannot_be_saved_is_kept() {
    let root = workdir("config-unsaved");
    let (work, gate) = (root.join("work"), root.join("gate"));
    fs::create_dir(&work).unwrap();
    fs::create_dir(&gate).unwrap();
    let open = || open_with(&root, &["--config-gate", gate.to_str().unwrap()]);
    let entered = async |value: &str| {
        let start = Instant::now();
        while !gate.join(format!("entered-{value}")).exists() {
            assert!(start.elapsed() < Duration::from_secs(30), "{value} never reached the agent");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let mut sessions = open();
    let id = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: "cfg".into(), model: None, level: None, text: "first".into(), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false }).unwrap().id;
    assert_eq!(ran(&sessions, &id, "first").await, Ok("m1/medium".to_owned()));
    for value in ["m4", "low"] {
        fs::write(gate.join(format!("hold-{value}")), "").unwrap();
    }
    sessions.set_config(&id, Some("m4".into()), Some("low".into()), None).unwrap();
    sessions.send(&id, "held".into(), Vec::new(), false).unwrap();
    entered("m4").await;
    // A folder of its name takes no write; the agent's answer on m4 comes while it is there.
    let (saved, aside) = (root.join("sessions").join(&id).join("session.json"), root.join("aside.json"));
    fs::rename(&saved, &aside).unwrap();
    fs::create_dir(&saved).unwrap();
    fs::write(gate.join("release-m4"), "").unwrap();
    entered("low").await;
    fs::remove_dir(&saved).unwrap();
    fs::rename(&aside, &saved).unwrap();
    fs::write(gate.join("release-low"), "").unwrap();
    assert_eq!(ran(&sessions, &id, "held").await, Ok("m4/low".to_owned()));
    idle(&sessions).await;
    drop(sessions);
    for value in ["m4", "low"] {
        fs::remove_file(gate.join(format!("hold-{value}"))).unwrap();
    }
    sessions = open();
    sessions.set_config(&id, Some("m4".into()), None, None).unwrap();
    sessions.send(&id, "after".into(), Vec::new(), false).unwrap();
    assert_eq!(ran(&sessions, &id, "after").await, Ok("m4/high".to_owned()));
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

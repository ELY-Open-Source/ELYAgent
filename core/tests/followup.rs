mod common;

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use ely::agents::{Decl, Found, Params, Settings};
use ely::check::{ITEMS, Outcome};
use ely::protocol::{ErrorKind, Followup, Role};
use ely::session::{New, SessionError, Sessions, Swarm};
use ely::store::{self, Kind, Status};
use common::{STUB, idle, workdir};

fn stub(id: &str, args: &[&str]) -> Decl {
    Decl {
        id: id.to_owned(),
        name: id.to_owned(),
        detect: STUB.to_owned(),
        command: std::iter::once(STUB).chain(args.iter().copied()).map(str::to_owned).collect(),
        main: Params::default(),
        worker: Params::default(),
    }
}

/// Settings with these custom agents declared and enabled.
fn enabled(decls: Vec<Decl>) -> Settings {
    let mut settings = Settings::default();
    for decl in decls {
        let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".to_owned()) };
        settings.add_custom(decl).unwrap();
        settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    }
    settings
}

fn new(dir: &Path, agent: &str, text: &str) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: agent.to_owned(), model: None, level: None, text: text.to_owned(), swarm: None, goal: false, permission: Default::default(), automation: None, remote: false }
}

#[tokio::test]
async fn delete_ends_a_waiting_followup() {
    let root = workdir("session-followup-delete");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("slow", &["--delay", "60", "--fork", "--slow-fork"])])).unwrap();
    let main = sessions.create(new(&project, "slow", "long")).unwrap();
    let asking = tokio::spawn({
        let (sessions, id) = (sessions.clone(), main.id.clone());
        async move { sessions.followup(&id, "q".into(), Vec::new()).await }
    });
    tokio::time::sleep(Duration::from_secs(1)).await;
    let start = Instant::now();
    sessions.delete(&main.id).await.unwrap();
    let answer = asking.await.unwrap();
    assert!(start.elapsed() < Duration::from_secs(20), "delete waited for the follow-up");
    assert!(matches!(answer, Err(SessionError::NotFound(_))), "{answer:?}");
    assert!(!root.join("sessions").join(&main.id).exists());
    fs::remove_dir_all(&root).unwrap();
}

/// I43: a follow-up waiting for an agent that never opens its session fails after OPEN instead of waiting forever.
#[tokio::test(start_paused = true)]
async fn a_followup_whose_agent_never_starts_fails_after_open() {
    let root = workdir("session-followup-mute");
    let (project, gate) = (root.join("project"), root.join("gate"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&gate).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("gated", &["--fork", "--new-gate", gate.to_str().unwrap()])])).unwrap();
    let main = sessions.create(new(&project, "gated", "first")).unwrap();
    let began = tokio::time::Instant::now();
    let answer = sessions.followup(&main.id, "q".into(), Vec::new()).await;
    let waited = began.elapsed();
    fs::write(gate.join("release"), "").unwrap();
    sessions.delete(&main.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(&answer, Err(SessionError::Agent(e)) if e.to_string().contains("within 300 s")), "{answer:?}");
    assert!(waited >= ely::acp::OPEN, "{waited:?}");
}

/// I43: a follow-up whose agent never answers session/fork fails after OPEN instead of waiting forever; the clock pauses once the agent is up.
#[tokio::test]
async fn a_followup_whose_fork_never_answers_fails_after_open() {
    let root = workdir("session-followup-fork-mute");
    let (project, gate) = (root.join("project"), root.join("gate"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&gate).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("gated", &["--fork", "--fork-gate", gate.to_str().unwrap()])])).unwrap();
    let main = sessions.create(new(&project, "gated", "first")).unwrap();
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == main.id).map(|m| m.status) != Some(Status::Waiting) {
        assert!(start.elapsed() < Duration::from_secs(30), "the first turn did not end");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::pause();
    let began = tokio::time::Instant::now();
    let answer = sessions.followup(&main.id, "q".into(), Vec::new()).await;
    let waited = began.elapsed();
    tokio::time::resume();
    while !gate.join("fork").exists() && start.elapsed() < Duration::from_secs(40) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let asked = gate.join("fork").exists();
    fs::write(gate.join("release"), "").unwrap();
    sessions.delete(&main.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(asked, "the fork reached the agent");
    assert!(matches!(&answer, Err(SessionError::Agent(e)) if e.to_string().contains("session/fork within 300 s")), "{answer:?}");
    assert!(waited >= ely::acp::OPEN, "{waited:?}");
}

/// T155: a follow-up answers on the enabled model and level it picks without moving the main session's; a model the agent has not enabled is refused before any fork.
#[tokio::test]
async fn a_followup_answers_on_the_model_it_picks() {
    let root = workdir("session-followup-model");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let mut settings = enabled(vec![stub("cfg", &["--fork", "--config-models", "m1,m2", "--report-config"])]);
    for m in ["m1", "m2"] {
        settings.add_model("cfg", m).unwrap();
        settings.set_model("cfg", m, true, &[]).unwrap();
    }
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    let main = sessions.create(New { model: Some("m1".into()), ..new(&project, "cfg", "first") }).unwrap();
    let start = Instant::now();
    while sessions.list().into_iter().find(|m| m.id == main.id).map(|m| m.status) != Some(Status::Waiting) {
        assert!(start.elapsed() < Duration::from_secs(30), "the first turn did not end");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let ask = |model: Option<&str>, level: Option<&str>| ely::protocol::Followup { session: main.id.clone(), question: "q".into(), earlier: Vec::new(), model: model.map(str::to_owned), level: level.map(str::to_owned) };
    let picked = sessions.queue_followup(ask(Some("m2"), Some("high"))).unwrap().await.map(|a| a.text);
    let own = sessions.queue_followup(ask(None, None)).unwrap().await.map(|a| a.text);
    let refused = sessions.queue_followup(ask(Some("nope"), None)).err().map(|e| e.to_string());
    sessions.delete(&main.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(picked.unwrap(), "stub: q [cfg: m2/high]");
    assert_eq!(own.unwrap(), "stub: q [cfg: m1/medium]", "the main session keeps its model");
    assert!(refused.as_deref().is_some_and(|e| e.contains("nope")), "{refused:?}");
}

/// Moves a session of `agent` between every two of `picks` and lists each follow-up without a pick that did not answer on what the session's next prompt runs on, asked before that prompt has moved the agent and again after it.
async fn strays(name: &str, agent: Decl, picks: &[(Option<&str>, Option<&str>)]) -> Vec<String> {
    let root = workdir(name);
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let mut settings = enabled(vec![agent]);
    for m in ["m1", "m2"] {
        settings.add_model("cfg", m).unwrap();
        settings.set_model("cfg", m, true, &[]).unwrap();
    }
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    let id = sessions.create(new(&project, "cfg", "first")).unwrap().id;
    let start = Instant::now();
    let ended = async |turns: usize| loop {
        let replies: Vec<String> = ely::store::read(&sessions.thread_path(&id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().filter_map(|e| if let ely::store::Kind::Text { text } = e.kind { Some(text) } else { None }).collect();
        if replies.len() == turns && sessions.meta(&id).unwrap().status == Status::Waiting {
            return replies.last().unwrap().clone();
        }
        assert!(start.elapsed() < Duration::from_secs(90), "turn {turns} did not end: {replies:?}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    ended(1).await;
    let (mut turns, mut wrong) = (1, Vec::new());
    for from in picks {
        for to in picks {
            for (model, level) in [from, to] {
                sessions.set_config(&id, model.map(str::to_owned), level.map(str::to_owned), None).unwrap();
                let before = sessions.followup(&id, "q".into(), Vec::new()).await.map(|a| a.text);
                sessions.send(&id, "q".into(), Vec::new(), false).unwrap();
                turns += 1;
                let next = ended(turns).await;
                let after = sessions.followup(&id, "q".into(), Vec::new()).await.map(|a| a.text);
                for (when, answer) in [("before", before), ("after", after)] {
                    if answer.as_ref().ok() != Some(&next) {
                        wrong.push(format!("{from:?} -> {to:?}: follow-up {when} it {answer:?}, next prompt {next}"));
                    }
                }
            }
        }
    }
    sessions.delete(&id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    wrong
}

/// T206, exhaustive over the models and levels a session can be moved between.
#[tokio::test]
async fn a_followup_runs_on_the_model_and_level_the_next_prompt_does() {
    let picks: Vec<(Option<&str>, Option<&str>)> = [None, Some("m1"), Some("m2")].into_iter().flat_map(|m| [None, Some("low"), Some("high")].map(|l| (m, l))).collect();
    let wrong = strays("session-followup-moved", stub("cfg", &["--fork", "--config-models", "m1,m2", "--report-config"]), &picks).await;
    assert!(wrong.is_empty(), "{}: {}", wrong.len(), wrong[0]);
}

/// T206 (R1): the same when the fork itself reports another model or level: one that opens on the agent's defaults, one that keeps its level across models, and one that setting the read-only mode moves back.
#[tokio::test]
async fn a_followup_whose_fork_opens_elsewhere_still_runs_where_the_session_does() {
    let picks = [(None, None), (Some("m2"), None), (Some("m2"), Some("low")), (Some("m1"), Some("high"))];
    let base = ["--fork", "--config-models", "m1:medium|low|high,m2:high|low|medium", "--report-config"];
    for (i, extra) in [&["--fork-defaults"][..], &["--fork-defaults", "--sticky-level"], &["--mode-option", "default", "--mode-resets-model", "--fork-mode"]].into_iter().enumerate() {
        let mut agent = stub("cfg", &[&base[..], extra].concat());
        agent.worker.mode = extra.contains(&"--fork-mode").then(|| "read-only".to_owned());
        let wrong = strays(&format!("session-followup-fork-{i}"), agent, &picks).await;
        assert!(wrong.is_empty(), "{extra:?}: {}: {}", wrong.len(), wrong[0]);
    }
}

/// T206 (R1, R2): whichever way setting a level shows the fork off the session's model, a follow-up fails instead of answering there: a level that moves the fork off, a fork whose model shows only in the answer, whether the level was picked, aligned with the session's or waits for the session's next prompt; one that shows the session's model answers.
#[tokio::test]
async fn a_level_that_shows_the_fork_off_the_sessions_model_fails_the_followup() {
    let hidden = ["--fork-hides-model", "--fork-defaults"];
    type Case<'a> = (&'a str, &'a [&'a str], &'a str, Option<&'a str>, Option<&'a str>, Option<&'a str>);
    let cases: [Case<'_>; 6] = [
        ("moves off", &["--level-resets-model"], "m1,m2", None, Some("high"), None),
        ("hidden, picked", &hidden, "m1,m2", None, Some("high"), None),
        ("hidden, aligned", &hidden, "m1:medium|high,m2:high|medium", None, None, None),
        ("hidden, waiting", &hidden, "m1,m2", Some("high"), None, None),
        ("hidden, right", &["--fork-hides-model"], "m1,m2", None, Some("high"), Some("stub: q [cfg: m2/high]")),
        ("shown, right", &[], "m1,m2", None, Some("high"), Some("stub: q [cfg: m2/high]")),
    ];
    for (i, (what, extra, models, waiting, pick, want)) in cases.into_iter().enumerate() {
        let root = workdir(&format!("session-followup-level-{i}"));
        let project = root.join("project");
        fs::create_dir(&project).unwrap();
        let mut settings = enabled(vec![stub("cfg", &[&["--fork", "--config-models", models, "--report-config"], extra].concat())]);
        settings.add_model("cfg", "m2").unwrap();
        settings.set_model("cfg", "m2", true, &[]).unwrap();
        let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
        let id = sessions.create(New { model: Some("m2".into()), ..new(&project, "cfg", "first") }).unwrap().id;
        while sessions.meta(&id).unwrap().status == Status::Running {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        if waiting.is_some() {
            sessions.set_config(&id, Some("m2".into()), waiting.map(str::to_owned), None).unwrap();
        }
        let ask = ely::protocol::Followup { session: id.clone(), question: "q".into(), earlier: Vec::new(), model: None, level: pick.map(str::to_owned) };
        let got = sessions.queue_followup(ask).unwrap().await.map(|a| a.text).map_err(|e| e.to_string());
        sessions.delete(&id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
        match want {
            Some(want) => assert_eq!(got.as_deref(), Ok(want), "{what}"),
            None => assert!(got.as_ref().is_err_and(|e| e.contains("m2")), "{what}: {got:?}"),
        }
    }
}

/// The errors of the turn `text` started, the session's last, once it ended stuck.
async fn turn_errors(sessions: &Sessions, id: &str, text: &str) -> Vec<(String, Option<ErrorKind>)> {
    while sessions.meta(id).unwrap().status == Status::Running {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(sessions.meta(id).unwrap().status, Status::Stuck);
    let events: Vec<Kind> = store::read(&sessions.thread_path(id, "main").unwrap(), 0, usize::MAX).unwrap().into_iter().map(|e| e.kind).collect();
    let at = events.iter().rposition(|k| matches!(k, Kind::User { text: t, .. } if t == text)).unwrap();
    events[at..].iter().filter_map(|k| if let Kind::Error { message, kind } = k { Some((message.clone(), *kind)) } else { None }).collect()
}

/// T218: when an enabled model is not in the agent's list, or two there match it, a turn, a follow-up and a consult that ask for it fail saying the agent does not offer it, and the agent keeps the model it was on and never gets the prompt.
#[tokio::test(flavor = "multi_thread")]
async fn a_model_the_agent_does_not_offer_is_named_and_none_is_set() {
    for model in ["fable", "opus"] {
        let root = workdir(&format!("session-not-offered-{model}"));
        let (project, kept, log) = (root.join("project"), root.join("kept"), root.join("prompts.log"));
        fs::create_dir(&project).unwrap();
        fs::create_dir(&kept).unwrap();
        let args = ["--fork", "--config-models", "m1,opus-a,opus-b", "--load", kept.to_str().unwrap(), "--log", log.to_str().unwrap()];
        // The stub gives its forks no modes, so a follow-up's agent names none and a Worker's needs one.
        let worker = Decl { worker: Params { args: Vec::new(), mode: Some("read-only".into()) }, ..stub("worker", &args) };
        // A consult is taken only while the main turn runs.
        let mut settings = enabled(vec![stub("cfg", &[&args[..], &["--delay", "2"]].concat()), worker.clone()]);
        settings.set_checks(&worker, ITEMS.into_iter().map(|i| (i, Outcome::Pass)).collect());
        for agent in ["cfg", "worker"] {
            settings.add_model(agent, model).unwrap();
            settings.set_model(agent, model, true, &[]).unwrap();
        }
        let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
        let advisor = Role { name: "advisor".into(), agent: "worker".into(), model: Some(model.into()), level: None };
        let swarm = Swarm { workflow: "wf".into(), workers: vec![advisor], prompt: "A\n".into() };
        let id = sessions.create(New { swarm: Some(swarm), ..new(&project, "cfg", "first") }).unwrap().id;
        let want = format!("model {model} is not offered by this agent");
        let ticket = "0".repeat(32);
        sessions.ask(None, &project, "advisor", &ticket, "asked".into()).unwrap();
        assert_eq!(sessions.wait(&ticket, Duration::from_secs(30)).await.map(drop).map_err(|e| e.to_string()), Err(format!("Worker advisor failed: {want}")));
        while sessions.meta(&id).unwrap().status == Status::Running {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let ask = Followup { session: id.clone(), question: "asked".into(), earlier: Vec::new(), model: Some(model.into()), level: None };
        assert_eq!(sessions.queue_followup(ask).unwrap().await.map(|a| a.text).map_err(|e| e.to_string()), Err(want.clone()));
        sessions.set_config(&id, Some(model.into()), None, None).unwrap();
        sessions.send(&id, "asked".into(), Vec::new(), false).unwrap();
        assert_eq!(turn_errors(&sessions, &id, "asked").await, [(want, Some(ErrorKind::ConfigRejected))]);
        // The stub keeps what each session was last set to, whatever the value, also a fork's once it is set.
        let set: Vec<String> = fs::read_dir(&kept).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "cfg")).map(|p| fs::read_to_string(p).unwrap()).collect();
        assert_eq!(set, ["m1\nmedium\n"; 2], "the main session and the Worker's, as they opened");
        let prompts = fs::read_to_string(&log).unwrap();
        assert!(prompts.contains("start stub: ") && !prompts.contains("asked"), "{prompts}");
        sessions.delete(&id).await.unwrap();
        idle(&sessions).await;
        drop(sessions);
        fs::remove_dir_all(&root).unwrap();
    }
}

/// T218: when the agent took a model and then leaves it, the turn still fails with the model it reports after the set.
#[tokio::test]
async fn a_model_the_agent_leaves_keeps_the_error_with_what_it_reports() {
    let root = workdir("session-model-left");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let mut settings = enabled(vec![stub("cfg", &["--config-models", "m1,m2", "--level-resets-model"])]);
    settings.add_model("cfg", "m2").unwrap();
    settings.set_model("cfg", "m2", true, &[]).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
    let id = sessions.create(New { model: Some("m2".into()), level: Some("high".into()), ..new(&project, "cfg", "first") }).unwrap().id;
    assert_eq!(turn_errors(&sessions, &id, "first").await, [("model: agent reports Some(\"m1\") after set m2".to_owned(), Some(ErrorKind::ConfigRejected))]);
    sessions.delete(&id).await.unwrap();
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
}

/// T206 (R3), exhaustive over the session's model (picked or the agent's default) × whether the agent drifted off the level during the turn × the model a fork opens on × when the fork shows its model (from the start, only in replies, never) × whether setting a level moves it to another × what the follow-up picks: an answer never comes from a fork that showed another model than the wanted one, and a fork that shows its model and stays where it is set always answers there.
#[tokio::test]
async fn a_followup_never_answers_on_a_model_the_fork_showed_to_be_wrong() {
    let mut wrong = Vec::new();
    let (mut answered, mut failed) = (0, 0);
    for case in 0..48u32 {
        let (picked, drifted, elsewhere, moves, shows) = (case & 1 != 0, case & 2 != 0, case & 4 != 0, case & 8 != 0, case / 16);
        let (own, other) = if picked { ("m2", "m1") } else { ("m1", "m2") };
        let mut args = vec!["--fork", "--config-models", "m1:medium|low|high,m2:medium|low|high", "--report-config", "--fork-on", if elsewhere { other } else { own }];
        args.extend([(drifted, "--drift-on=1"), (moves, "--fork-level-moves"), (shows >= 1, "--fork-hides-model"), (shows == 2, "--fork-never-shows-model")].into_iter().filter(|(on, _)| *on).map(|(_, arg)| arg));
        let root = workdir(&format!("session-followup-shown-{case}"));
        let project = root.join("project");
        fs::create_dir(&project).unwrap();
        let mut settings = enabled(vec![stub("cfg", &args)]);
        for m in ["m1", "m2"] {
            settings.add_model("cfg", m).unwrap();
            settings.set_model("cfg", m, true, &[]).unwrap();
        }
        let sessions = Sessions::open(&root.join("sessions"), settings).unwrap();
        let id = sessions.create(New { model: picked.then(|| "m2".to_owned()), level: Some("high".into()), ..new(&project, "cfg", "first") }).unwrap().id;
        while sessions.meta(&id).unwrap().status == Status::Running {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        for (model, level) in [(None, None), (None, Some("low")), (Some(other), None), (Some(other), Some("low")), (Some(own), Some("low"))] {
            let ask = ely::protocol::Followup { session: id.clone(), question: "q".into(), earlier: Vec::new(), model: model.map(str::to_owned), level: level.map(str::to_owned) };
            let got = sessions.queue_followup(ask).unwrap().await.map(|a| a.text).map_err(|e| e.to_string());
            let want = model.unwrap_or(own);
            let what = format!("picked {picked}, drifted {drifted}, opens elsewhere {elsewhere}, level moves {moves}, shows {shows}, asks {model:?} {level:?}: {got:?}");
            match &got {
                Ok(text) => {
                    answered += 1;
                    if !text.contains(&format!("[cfg: {want}/")) && shows != 2 {
                        wrong.push(what);
                    }
                }
                Err(e) => {
                    failed += 1;
                    if shows == 0 && !moves || !e.contains("m1") && !e.contains("m2") && !e.contains("Model") {
                        wrong.push(what);
                    }
                }
            }
        }
        sessions.delete(&id).await.unwrap();
        fs::remove_dir_all(&root).unwrap();
    }
    assert!(wrong.is_empty(), "{} of {}: {:#?}", wrong.len(), answered + failed, &wrong[..wrong.len().min(6)]);
    assert!(answered > 60 && failed > 60, "answered {answered}, failed {failed}");
}

/// T206 (R1): from the moment the first turn is over until its title is saved, Core does not agree to stop.
#[tokio::test]
async fn close_waits_for_the_title_from_the_moment_the_first_turn_ends() {
    let root = workdir("session-title-close");
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("stub", &["--fork"])])).unwrap();
    // This runtime has one thread and runs its tasks in the order they wake, so the push that ends the turn wakes this one before the task that asks for the title starts.
    let at_end = tokio::spawn({
        let (sessions, mut notes) = (sessions.clone(), sessions.subscribe());
        async move {
            loop {
                match notes.recv().await.unwrap() {
                    ely::session::Note::Session { meta: Some(m), .. } if m.status == Status::Waiting => return (sessions.close_if_idle(), sessions.meta(&m.id).unwrap().title),
                    _ => {}
                }
            }
        }
    });
    let id = sessions.create(new(&project, "stub", "first")).unwrap().id;
    let at_end = at_end.await.unwrap();
    let start = Instant::now();
    while !sessions.close_if_idle() {
        assert!(start.elapsed() < Duration::from_secs(30), "Core never agreed to stop");
        tokio::task::yield_now().await;
    }
    let title = sessions.meta(&id).unwrap().title;
    idle(&sessions).await;
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(at_end, (false, "first".to_owned()));
    assert!(title.starts_with("stub: Write a title"), "Core stopped with the title still {title:?}");
}

/// T206: Core does not agree to stop while a follow-up runs or waits; once it agreed, it takes no more.
#[tokio::test]
async fn close_waits_for_followups_and_then_refuses_them() {
    let root = workdir("session-followup-close");
    let (project, gate) = (root.join("project"), root.join("gate"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&gate).unwrap();
    let sessions = Sessions::open(&root.join("sessions"), enabled(vec![stub("gated", &["--fork", "--fork-gate", gate.to_str().unwrap()])])).unwrap();
    let main = sessions.create(new(&project, "gated", "first")).unwrap();
    let ask = || sessions.queue_followup(ely::protocol::Followup { session: main.id.clone(), question: "q".into(), earlier: Vec::new(), model: None, level: None });
    let start = Instant::now();
    while !gate.join("fork").exists() {
        assert!(start.elapsed() < Duration::from_secs(30), "the title's follow-up never forked");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let during_title = sessions.close_if_idle();
    let asked = [ask().unwrap(), ask().unwrap()];
    let queued = sessions.close_if_idle();
    fs::write(gate.join("release"), "").unwrap();
    let mut answers = Vec::new();
    for answer in asked {
        answers.push(answer.await.map(|a| a.text));
    }
    idle(&sessions).await;
    let after = sessions.close_if_idle();
    let refused = ask().err();
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((during_title, queued, after), (false, false, true));
    assert!(answers.iter().all(|a| matches!(a, Ok(text) if text == "stub: q")), "{answers:?}");
    assert!(matches!(refused, Some(SessionError::Closing)), "{refused:?}");
}

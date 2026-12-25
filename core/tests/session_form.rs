//! An agent's forms (`elicitation/create`) through real sessions: who is asked, what the agent gets back, and what the thread keeps.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{STUB, workdir};
use ely::acp::{Connection, Event, Modes, Policy, QuestionAnswer, QuestionKind};
use ely::agents::{Decl, Found, Params, Settings};
use ely::session::{Meta, New, Permission, SessionError, Sessions};
use ely::store::{self, Kind, Resolution, Status};

/// Two questions as claude sends them, and a secret one as codex does.
const FORM: &str = r#"{"mode":"form","message":"Pick","requestedSchema":{"type":"object","properties":{"question_0":{"type":"string","title":"Color","description":"Which color?","oneOf":[{"const":"Red","title":"Red"},{"const":"Blue","title":"Blue"}]},"question_0_custom":{"type":"string"},"question_1":{"type":"array","description":"Which sizes?","items":{"anyOf":[{"const":"S","title":"S"},{"const":"L","title":"L"}]}},"question_2":{"type":"string","title":"Key?","_meta":{"codex":{"isSecret":true}}}}}}"#;

fn open(root: &Path) -> Arc<Sessions> {
    let mut settings = Settings::default();
    let decl = Decl {
        id: "stub".into(),
        name: "stub".into(),
        detect: STUB.into(),
        command: vec![STUB.into(), "--fork".into()],
        main: Params::default(),
        worker: Params::default(),
    };
    let found = Found { id: decl.id.clone(), path: STUB.into(), version: Ok("stub".into()) };
    settings.add_custom(decl).unwrap();
    settings.set_agent(&found.id, true, std::slice::from_ref(&found)).unwrap();
    Sessions::open(&root.join("sessions"), settings).unwrap()
}

fn setup(name: &str) -> (PathBuf, PathBuf, Arc<Sessions>) {
    let root = workdir(name);
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    let sessions = open(&root);
    (root, project, sessions)
}

fn new(dir: &Path, text: &str, permission: Permission) -> New {
    New { attach: Vec::new(), dir: dir.to_owned(), agent: "stub".into(), model: None, level: None, text: text.into(), swarm: None, goal: false, permission, automation: None, remote: false }
}

fn form() -> String {
    format!("`form {FORM}`")
}

fn answer(id: &str, picked: &[&str], text: Option<&str>) -> QuestionAnswer {
    QuestionAnswer { id: id.into(), picked: picked.iter().map(|p| (*p).to_owned()).collect(), text: text.map(str::to_owned) }
}

fn kinds(sessions: &Sessions, id: &str) -> Vec<Kind> {
    store::read(&sessions.thread_path(id, "main").unwrap(), 0, 1000).unwrap().into_iter().map(|e| e.kind).collect()
}

/// What the agent said last: the client's answer to its form.
fn said(sessions: &Sessions, id: &str) -> String {
    kinds(sessions, id).into_iter().rev().find_map(|k| if let Kind::Text { text } = k { Some(text) } else { None }).expect("the agent spoke")
}

fn outcomes(sessions: &Sessions, id: &str) -> Vec<Option<Resolution>> {
    kinds(sessions, id).into_iter().filter_map(|k| if let Kind::Permission { outcome, .. } = k { Some(outcome) } else { None }).collect()
}

async fn meta_once(sessions: &Sessions, id: &str, done: impl Fn(&Meta) -> bool) -> Meta {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).expect("session listed");
        if done(&meta) {
            return meta;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "session {id} never reached the state: {meta:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn asked(sessions: &Sessions, id: &str) -> String {
    meta_once(sessions, id, |m| !m.permits.is_empty()).await.permits[0].clone()
}

async fn ended(sessions: &Sessions, id: &str) -> Meta {
    meta_once(sessions, id, |m| m.status == Status::Waiting).await
}

#[tokio::test]
async fn a_form_reaches_the_user_in_every_mode_and_the_agent_gets_the_answers() {
    let (root, project, sessions) = setup("form-modes");
    let answers = [answer("question_0", &["Red"], Some("dark")), answer("question_1", &["S", "L"], None), answer("question_2", &[], Some("hunter2"))];
    for permission in [Permission::Auto, Permission::Ask, Permission::Plan, Permission::Full] {
        let meta = sessions.create(new(&project, &form(), permission)).unwrap();
        let ask = asked(&sessions, &meta.id).await;
        let shown = kinds(&sessions, &meta.id).into_iter().find_map(|k| if let Kind::Permission { tool, options, questions, .. } = k { Some((tool, options, questions)) } else { None }).unwrap();
        let bad = sessions.permit(&meta.id, &ask, "accept", &[answer("question_0", &["Green"], None)]);
        let still = sessions.list().into_iter().find(|m| m.id == meta.id).unwrap().permits;
        sessions.permit(&meta.id, &ask, "accept", &answers).unwrap();
        let done = ended(&sessions, &meta.id).await;
        let (said, raw) = (said(&sessions, &meta.id), kinds(&sessions, &meta.id));
        sessions.delete(&meta.id).await.unwrap();
        assert_eq!(shown.0.unwrap().title.as_deref(), Some("Pick"), "{permission:?}");
        assert_eq!(shown.1.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(), ["decline"]);
        assert_eq!(shown.2.iter().map(|q| (q.kind, q.text.as_str())).collect::<Vec<_>>(), [(QuestionKind::Single, "Which color?"), (QuestionKind::Multi, "Which sizes?"), (QuestionKind::Text, "Key?")]);
        assert!(matches!(bad, Err(SessionError::Agent(_))) && still == [ask], "an answer not offered is refused and the form waits on: {bad:?}");
        assert!(done.permits.is_empty());
        assert_eq!(said, r#"stub: form {"action":"accept","content":{"question_0":"Red","question_0_custom":"dark","question_1":["S","L"],"question_2":"hunter2"}}"#, "{permission:?}");
        let kept = raw.into_iter().find_map(|k| if let Kind::Permission { answers, outcome: Some(o), .. } = k { Some((answers, o)) } else { None }).unwrap();
        assert_eq!(kept, (answers[..2].to_vec(), Resolution::Chosen("accept".into())), "the secret answer is not recorded");
    }
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn declining_and_stopping_each_end_a_form() {
    let (root, project, sessions) = setup("form-ends");
    let meta = sessions.create(new(&project, &form(), Permission::Auto)).unwrap();
    let ask = asked(&sessions, &meta.id).await;
    sessions.permit(&meta.id, &ask, "decline", &[]).unwrap();
    ended(&sessions, &meta.id).await;
    let declined = said(&sessions, &meta.id);
    sessions.send(&meta.id, form(), Vec::new(), false).unwrap();
    asked(&sessions, &meta.id).await;
    sessions.stop(&meta.id).await.unwrap();
    let stopped = ended(&sessions, &meta.id).await;
    let all = outcomes(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(declined, r#"stub: form {"action":"decline"}"#);
    assert!(stopped.permits.is_empty());
    assert_eq!(all, [None, Some(Resolution::Chosen("decline".into())), None, Some(Resolution::Cancelled)]);
}

/// The agent works on for 2 s after the form it took back, so its next words come after the form's end only when that end was recorded at once.
#[tokio::test]
async fn a_form_taken_back_ends_while_the_turn_runs_on() {
    let (root, project, sessions) = setup("form-withdrawn");
    let meta = sessions.create(new(&project, &format!("{} `withdraw` `linger`", form()), Permission::Auto)).unwrap();
    let done = ended(&sessions, &meta.id).await;
    let all = kinds(&sessions, &meta.id);
    let ask = all.iter().find_map(|k| if let Kind::Permission { id, .. } = k { Some(id.clone()) } else { None }).unwrap();
    let late = sessions.permit(&meta.id, &ask, "decline", &[]);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    let order: Vec<&str> = all
        .iter()
        .filter_map(|k| match k {
            Kind::Permission { outcome: None, .. } => Some("asked"),
            Kind::Permission { outcome: Some(Resolution::Cancelled), .. } => Some("ended"),
            Kind::Text { .. } => Some("spoke"),
            _ => None,
        })
        .collect();
    assert_eq!(order, ["asked", "ended", "spoke"]);
    assert!(done.permits.is_empty() && late.is_err(), "{late:?}");
}

#[tokio::test]
async fn an_unanswered_form_is_declined_after_ten_minutes_and_the_turn_goes_on() {
    let (root, project, sessions) = setup("form-late");
    let meta = sessions.create(new(&project, &form(), Permission::Auto)).unwrap();
    asked(&sessions, &meta.id).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(590)).await;
    // Lets a timer that is due act before the thread is read.
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    let before = outcomes(&sessions, &meta.id);
    tokio::time::advance(Duration::from_secs(11)).await;
    tokio::time::resume();
    ended(&sessions, &meta.id).await;
    let (said, after) = (said(&sessions, &meta.id), outcomes(&sessions, &meta.id));
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(before, [None]);
    assert_eq!(after, [None, Some(Resolution::Chosen("decline".into()))]);
    assert_eq!(said, r#"stub: form {"action":"decline"}"#);
}

#[tokio::test]
async fn a_restart_ends_a_waiting_form() {
    let (root, project, sessions) = setup("form-restart");
    let meta = sessions.create(new(&project, &form(), Permission::Auto)).unwrap();
    asked(&sessions, &meta.id).await;
    let copy = root.join("copy");
    let (from, to) = (root.join("sessions").join(&meta.id), copy.join("sessions").join(&meta.id));
    fs::create_dir_all(&to).unwrap();
    for name in ["session.json", "main.jsonl"] {
        fs::copy(from.join(name), to.join(name)).unwrap();
    }
    sessions.delete(&meta.id).await.unwrap();
    let restarted = open(&copy);
    let (permits, after) = (restarted.list()[0].permits.clone(), outcomes(&restarted, &meta.id));
    drop(restarted);
    fs::remove_dir_all(&root).unwrap();
    assert!(permits.is_empty());
    assert_eq!(after, [None, Some(Resolution::Rejected)]);
}

#[tokio::test]
async fn an_automation_run_declines_forms_until_the_user_joins_it() {
    let (root, project, sessions) = setup("form-automation");
    let meta = sessions.create(New { automation: Some(("a".into(), None)), ..new(&project, &form(), Permission::Auto) }).unwrap();
    ended(&sessions, &meta.id).await;
    let (alone, quiet) = (said(&sessions, &meta.id), outcomes(&sessions, &meta.id));
    sessions.send(&meta.id, form(), Vec::new(), false).unwrap();
    let ask = asked(&sessions, &meta.id).await;
    sessions.permit(&meta.id, &ask, "accept", &[]).unwrap();
    ended(&sessions, &meta.id).await;
    let joined = said(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(alone, r#"stub: form {"action":"decline"}"#);
    assert_eq!(quiet, [], "nothing is shown");
    assert_eq!(joined, r#"stub: form {"action":"accept","content":{}}"#);
}

#[tokio::test]
async fn a_follow_up_declines_forms_and_one_ely_cannot_show_is_refused() {
    let (root, project, sessions) = setup("form-followup");
    let odd = r#"`form {"mode":"form","message":"n","requestedSchema":{"type":"object","properties":{"n":{"type":"number"}}}}`"#;
    let meta = sessions.create(new(&project, odd, Permission::Auto)).unwrap();
    ended(&sessions, &meta.id).await;
    let refused = said(&sessions, &meta.id);
    let answered = sessions.followup(&meta.id, form(), Vec::new()).await;
    let shown = outcomes(&sessions, &meta.id);
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(refused, "stub: form error -32602");
    assert!(answered.as_ref().is_ok_and(|a| format!("{a:?}").contains("decline")), "{answered:?}");
    assert_eq!(shown, []);
}

/// A message the full queue refuses never joined the run, so its forms are still declined.
#[tokio::test]
async fn a_message_an_automation_run_refuses_does_not_join_it() {
    let (root, project, sessions) = setup("form-unjoined");
    let meta = sessions.create(New { automation: Some(("a".into(), None)), ..new(&project, &form(), Permission::Auto) }).unwrap();
    let refused = sessions.send(&meta.id, "x".repeat(70 << 10), Vec::new(), false);
    ended(&sessions, &meta.id).await;
    let (replied, said) = (sessions.list()[0].run.replied, said(&sessions, &meta.id));
    sessions.delete(&meta.id).await.unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(refused.is_err());
    assert_eq!((replied, said.as_str()), (false, r#"stub: form {"action":"decline"}"#));
}

/// A Worker's agent is not told of forms, so it never offers its question tool.
#[tokio::test]
async fn a_workers_agent_is_not_told_of_forms() {
    let root = workdir("form-worker");
    let mut heard = Vec::new();
    for worker in [true, false] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::start_for(None, worker, &[STUB.to_owned()], &[], tx).await.unwrap();
        let session = conn.new_session(&root, Policy::Approve, Modes::default(), Vec::new()).await.unwrap();
        conn.prompt(&session.id, &form()).await.unwrap();
        conn.close().await.unwrap();
        while let Ok((_, event)) = rx.try_recv() {
            if let Event::Text(text) = event {
                heard.push(text);
            }
        }
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(heard, ["stub: form no forms", r#"stub: form {"action":"decline"}"#]);
}

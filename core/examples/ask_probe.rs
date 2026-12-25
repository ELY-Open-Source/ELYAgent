//! Checks with a real, signed-in agent that its question reaches the user as a form and that a message joins its running turn.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, bail, ensure};
use ely::acp::QuestionAnswer;
use ely::agents::{Found, Settings, builtin};
use ely::protocol::QueueAction;
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::{self, Kind, Status};

const USAGE: &str = "usage: ask_probe <empty folder> <claude|codex> <model> <level|-> <ask|steer>";

fn kinds(sessions: &Sessions, id: &str) -> anyhow::Result<Vec<Kind>> {
    let path = sessions.thread_path(id, "main").context("session listed")?;
    Ok(store::read(&path, 0, 1000)?.into_iter().map(|e| e.kind).collect())
}

/// The session once `done` holds, within 5 minutes.
async fn until(sessions: &Sessions, id: &str, what: &str, done: impl Fn(&Meta, &[Kind]) -> bool) -> anyhow::Result<Meta> {
    let start = Instant::now();
    loop {
        let meta = sessions.list().into_iter().find(|m| m.id == id).context("session listed")?;
        let kinds = kinds(sessions, id)?;
        if done(&meta, &kinds) {
            return Ok(meta);
        }
        if start.elapsed() > Duration::from_secs(300) {
            bail!("never saw {what}: {:?} {kinds:#?}", meta.status);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn ask(sessions: &Arc<Sessions>, id: &str) -> anyhow::Result<()> {
    let ended = until(sessions, id, "a form", |m, _| !m.permits.is_empty() || m.status != Status::Running).await?;
    let ask = ended.permits.first().context("the turn ended without a question")?;
    let questions = kinds(sessions, id)?.into_iter().find_map(|k| if let Kind::Permission { questions, .. } = k { Some(questions) } else { None }).context("form recorded")?;
    println!("ASKED {}", serde_json::to_string_pretty(&questions)?);
    let first = questions.first().context("a question")?;
    let blue = first.options.iter().find(|o| o.label.contains("Blue")).context("the option Blue")?;
    sessions.permit(id, ask, "accept", &[QuestionAnswer { id: first.id.clone(), picked: vec![blue.value.clone()], text: None }])?;
    Ok(())
}

async fn steer(sessions: &Arc<Sessions>, id: &str) -> anyhow::Result<()> {
    until(sessions, id, "the running command", |_, k| k.iter().any(|k| matches!(k, Kind::Tool(_)))).await?;
    sessions.send(id, "Also end your final reply with the word HERON.".into(), Vec::new(), false)?;
    let item = sessions.list().into_iter().find(|m| m.id == id).and_then(|m| m.queue.first().map(|q| q.id.clone())).context("message queued")?;
    let began = Instant::now();
    let after = sessions.queue(id, &item, QueueAction::Steer, false).await?;
    println!("STEERED in {} ms, left in the queue: {}", began.elapsed().as_millis(), after.queue.len());
    ensure!(after.queue.is_empty(), "the agent did not take the message");
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [dir, agent, model, level, what] = args.as_slice() else { bail!(USAGE) };
    let root = std::path::absolute(PathBuf::from(dir))?;
    let project = root.join("project");
    std::fs::create_dir_all(&project)?;
    let decl = builtin().into_iter().find(|d| d.id == *agent).context(USAGE)?;
    let mut settings = Settings::default();
    let found = Found { id: decl.id.clone(), path: decl.command[0].clone().into(), version: Ok("probe".into()) };
    settings.set_agent(agent, true, std::slice::from_ref(&found))?;
    settings.add_model(agent, model)?;
    settings.set_model(agent, model, true, &[])?;
    let sessions = Sessions::open(&root.join("sessions"), settings)?;
    let (text, permission) = match what.as_str() {
        "ask" => ("Before anything else, use your tool for asking the user a question (AskUserQuestion or request_user_input) once: \"Which color?\" with the options Red and Blue. Then reply with only the color I picked.", Permission::Plan),
        "steer" if cfg!(windows) => ("Run the shell command `ping -n 25 127.0.0.1` in the foreground and wait for it. Then reply with only DONE.", Permission::Auto),
        // Claude Code refuses a plain `sleep` in the foreground.
        "steer" => ("Run the shell command `ping -c 25 127.0.0.1` in the foreground and wait for it. Then reply with only DONE.", Permission::Auto),
        _ => bail!(USAGE),
    };
    let level = (level != "-").then(|| level.clone());
    let new = New { attach: Vec::new(), dir: project, agent: agent.clone(), model: Some(model.clone()), level, text: text.into(), swarm: None, goal: false, permission, automation: None, remote: false };
    let id = sessions.create(new)?.id;
    let done = match what.as_str() {
        "ask" => ask(&sessions, &id).await,
        _ => steer(&sessions, &id).await,
    };
    let ended = match done {
        Ok(()) => until(&sessions, &id, "the end", |m, _| m.status != Status::Running).await.map(|m| m.run.turns),
        Err(e) => Err(e),
    };
    for kind in kinds(&sessions, &id)? {
        match kind {
            Kind::User { text, turn, .. } => println!("USER {turn:?} {text}"),
            Kind::Text { text } => print!("{text}"),
            Kind::Permission { outcome: Some(o), answers, .. } => println!("ANSWERED {o:?} {answers:?}"),
            Kind::Error { message, .. } => println!("ERROR {message}"),
            _ => {}
        }
    }
    sessions.delete(&id).await?;
    println!("\nTURNS {}", ended?);
    Ok(())
}

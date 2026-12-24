use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, bail, ensure};
use ely::agents::Settings;
use ely::protocol::FollowupTurn;
use ely::session::{Meta, New, Permission, Sessions};
use ely::store::{self, Kind, Status};
use tracing::info;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: soak_probe <data dir> <work dir> <minutes> <agent> [model]";
const TURN: Duration = Duration::from_secs(600);

fn meta(sessions: &Sessions, id: &str) -> anyhow::Result<Meta> {
    sessions.list().into_iter().find(|m| m.id == id).context("session gone")
}

async fn settle(sessions: &Sessions, id: &str) -> anyhow::Result<Meta> {
    let start = Instant::now();
    loop {
        let m = meta(sessions, id)?;
        if m.status != Status::Running && m.queue.is_empty() {
            return Ok(m);
        }
        ensure!(start.elapsed() < TURN, "turn still running after {TURN:?}: {:?}", m.status);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The main thread read in pages: tool events per user turn, in order, and every error.
fn thread(sessions: &Sessions, id: &str) -> anyhow::Result<(Vec<usize>, Vec<String>)> {
    let path = sessions.thread_path(id, "main")?;
    let (mut turns, mut errors, mut after) = (Vec::new(), Vec::new(), 0);
    loop {
        let page = store::read(&path, after, 10_000)?;
        let Some(last) = page.last() else { return Ok((turns, errors)) };
        after = last.seq;
        for e in page {
            match e.kind {
                Kind::User { .. } => turns.push(0),
                Kind::Tool(_) => *turns.last_mut().context("a tool event before the first prompt")? += 1,
                Kind::Error { message, .. } => errors.push(message),
                _ => {}
            }
        }
    }
}

/// Fails unless every prompt sent ran as a turn with a tool call, wrote its note file, and no error was recorded.
fn check(sessions: &Sessions, id: &str, work: &Path, sent: usize) -> anyhow::Result<usize> {
    let (turns, errors) = thread(sessions, id)?;
    ensure!(errors.is_empty(), "errors in the thread: {errors:?}");
    ensure!(turns.len() == sent, "{} user turns for {sent} prompts", turns.len());
    if let Some(n) = turns.iter().position(|&t| t == 0) {
        bail!("turn {n} made no tool call");
    }
    if let Some(n) = (0..sent).find(|n| !work.join(format!("note-{n}.txt")).is_file()) {
        bail!("note-{n}.txt missing");
    }
    Ok(turns.iter().sum())
}

fn prompt(n: usize) -> String {
    format!("Step {n}. Use your shell tool to run `git status --short`, then write the file note-{n}.txt containing the line `step {n}` and the number of lines that command printed. Reply with one short sentence.")
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy()).with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [data, work, minutes, agent, rest @ ..] = args.as_slice() else { bail!(USAGE) };
    let (data, work) = (std::path::absolute(data).context("data dir")?, std::fs::canonicalize(work).context("work dir")?);
    let minutes: u64 = minutes.parse().context(USAGE)?;
    let model = rest.first().cloned();
    let mut settings = Settings::load(&ely::home::data_dir(&ely::home::home()?))?;
    let path = std::env::var_os("PATH").context("PATH unset")?;
    let found = Arc::new(ely::agents_cache::ScanCache::new()).scan(&settings.decls(), &path, true).await?;
    settings.set_agent(agent, true, &found)?;
    let sessions: Arc<Sessions> = Sessions::open(&data.join("sessions"), settings)?;
    let s = sessions.create(New { attach: Vec::new(), dir: work.clone(), agent: agent.clone(), model, level: None, text: prompt(0), swarm: None, goal: false, permission: Permission::Auto, automation: None, remote: false })?;
    let deadline = Instant::now() + Duration::from_secs(minutes * 60);
    let (mut turns, mut followups, mut queued, mut tries) = (1, 0, 0, 0);
    let mut earlier: Vec<FollowupTurn> = Vec::new();
    settle(&sessions, &s.id).await?;
    while Instant::now() < deadline {
        sessions.send(&s.id, prompt(turns), Vec::new(), false)?;
        turns += 1;
        if turns % 3 == 0 {
            sessions.send(&s.id, prompt(turns), Vec::new(), false)?;
            turns += 1;
            tries += 1;
            if !meta(&sessions, &s.id)?.queue.is_empty() {
                queued += 1;
            }
        }
        settle(&sessions, &s.id).await?;
        if turns % 4 == 0 {
            let question = format!("How many note files exist so far? Answer with a number (question {followups}).");
            let answer = sessions.followup(&s.id, question.clone(), earlier.clone()).await.map_err(|e| anyhow::anyhow!("followup: {e}"))?;
            info!(answer = %answer.text, "followup");
            earlier.push(FollowupTurn { question, answer: answer.text });
            followups += 1;
        }
        let tools = check(&sessions, &s.id, &work, turns)?;
        info!(turns, queued, tries, followups, tools, left = ?deadline.saturating_duration_since(Instant::now()), "soak");
    }
    ensure!(tries > 0 && queued == tries, "{queued} of {tries} second prompts were queued");
    ensure!(followups > 0, "no followup asked");
    let tools = check(&sessions, &s.id, &work, turns)?;
    println!("soak ok: {minutes} min, {turns} turns each with a tool call and its note file, {queued} of {tries} queued, {followups} followups, {tools} tool events, no errors, dir {}", work.display());
    Ok(())
}

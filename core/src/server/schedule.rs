use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast::error::RecvError;
use tracing::{error, info, warn};

use super::{Core, blocking, failure, lock};
use crate::agents::Settings;
use crate::ask::{AutomationReply, AutomationRequest};
use crate::automations::{self, AutomationError};
use crate::protocol::{Automation, AutomationEntry, Creator, ErrorKind, Failure, Rule};
use crate::session::{Meta, New, Note, now};
use crate::store::Status;

/// Longest sleep between two looks at the automations.
const LOOK: Duration = Duration::from_secs(60);
/// How often a paused scheduler tries again to record the run it opened.
const RETRY: Duration = Duration::from_secs(5);

/// Why a look ended early: the automations could not be read, or a run could not be recorded, which would run it again.
enum Halt {
    Read(Failure),
    Record(Box<Unrecorded>, Failure),
}

/// A run of `id` opened under rule `version`, or failed with `error`, to record at `at`: a lower bound until `fixed` by a time read after it opened, then kept, so a clock set back never makes a slot due twice and a long pause still merges the slots it missed.
#[derive(Clone)]
struct Unrecorded {
    id: String,
    at: u64,
    fixed: bool,
    version: (Rule, u64),
    error: Option<String>,
}

impl Unrecorded {
    /// Fixes the time once, to the later of the lower bound and the clock now.
    fn fix(&mut self) -> Result<(), Failure> {
        if !self.fixed {
            self.at = self.at.max(now().map_err(|e| failure(ErrorKind::Io, e.to_string()))?);
            self.fixed = true;
        }
        Ok(())
    }
}

impl Core {
    /// Runs automations as they come due; wakes at the soonest due run, after LOOK, on a save or delete, and when a session stops running.
    pub async fn schedule(self: Arc<Self>) {
        let mut notes = self.sessions.subscribe();
        info!("automation scheduler started");
        loop {
            let wait = match self.look().await {
                Ok(wait) => wait,
                Err(Halt::Read(e)) => {
                    error!(error = %e.message, kind = ?e.kind, "automation scheduler cannot read the automations; looks again later");
                    LOOK
                }
                Err(Halt::Record(run, failure)) => {
                    self.record_until_written(*run, failure).await;
                    continue;
                }
            };
            let idle = async {
                loop {
                    match notes.recv().await {
                        Ok(Note::Session { meta: Some(m), .. }) if m.status != Status::Running => return,
                        Ok(_) => {}
                        Err(RecvError::Lagged(n)) => return warn!(skipped = n, "automation scheduler fell behind session changes"),
                        Err(RecvError::Closed) => std::future::pending().await,
                    }
                }
            };
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.schedule.notified() => {}
                () = idle => {}
            }
        }
    }

    /// Opens a session for every due automation, the longest due first, and looks again after any opened or failed; returns how long until the next one is due.
    async fn look(&self) -> Result<Duration, Halt> {
        loop {
            let mut entries = self.entries().await.map_err(Halt::Read)?;
            let at = now().map_err(|e| Halt::Read(failure(ErrorKind::Io, e.to_string())))?;
            entries.retain(|e| e.automation.enabled && e.next.is_some());
            entries.sort_by_key(|e| e.next);
            let mut ran = false;
            for e in entries.iter().filter(|e| e.next.is_some_and(|n| n <= at)) {
                ran |= self.fire(&e.automation.id).await?;
            }
            if !ran {
                let end = now().map_err(|e| Halt::Read(failure(ErrorKind::Io, e.to_string())))?;
                return Ok(entries.iter().filter_map(|e| e.next).filter(|n| *n > at).map(|n| Duration::from_millis(n.saturating_sub(end))).fold(LOOK, Duration::min));
            }
        }
    }

    async fn entries(&self) -> Result<Vec<AutomationEntry>, Failure> {
        let dir = self.dir.clone();
        blocking("automations.list", move || Ok(automations::list(&dir, &automations::zone()?)?)).await
    }

    /// Opens automation `id` if it is still on and due, all under the settings lock so no save or delete falls between, and records the run no earlier than its session was created, so a slow open does not leave it due again; true when its run was recorded, opened or failed. A busy folder or a stopping Core leaves it due.
    async fn fire(&self, id: &str) -> Result<bool, Halt> {
        let settings = self.settings.lock().await;
        let entry = self.entries().await.map_err(Halt::Read)?.into_iter().find(|e| e.automation.id == id);
        let at = now().map_err(|e| Halt::Read(failure(ErrorKind::Io, e.to_string())))?;
        let Some((a, due)) = entry.filter(|e| e.automation.enabled).and_then(|e| Some((e.automation, e.next.filter(|n| *n <= at)?))) else {
            info!(automation = %id, "automation changed before its run opened; not run");
            return Ok(false);
        };
        let (dir, owned) = (self.dir.clone(), id.to_owned());
        let version = blocking("automations.version", move || Ok(automations::version(&dir, &owned)?)).await.map_err(Halt::Read)?;
        // One opened for this moment by a Core that ended before it recorded it goes on by itself.
        let opened = self.sessions.list().into_iter().find(|m| m.automation.as_deref() == Some(id) && m.run.due == Some(due));
        let run = match opened {
            Some(meta) => Ok(meta),
            None => self.open_run(&settings, a, Some(due)).await,
        };
        let (error, created) = match run {
            Ok(meta) => {
                info!(automation = %id, session = %meta.id, "automation run opened");
                (None, meta.created)
            }
            Err(f) if matches!(f.kind, ErrorKind::DirBusy | ErrorKind::Unavailable) => {
                info!(automation = %id, reason = %f.message, "automation run waits");
                return Ok(false);
            }
            Err(f) => {
                error!(automation = %id, error = %f.message, kind = ?f.kind, "automation run failed; not retried before its next time");
                (Some(f.message), at)
            }
        };
        let mut run = Unrecorded { id: id.to_owned(), at: at.max(created), fixed: false, version, error };
        if let Err(f) = run.fix() {
            return Err(Halt::Record(run.into(), f));
        }
        match self.record(&run).await {
            Ok(()) => self.push_recorded(id).await,
            Err(f) => return Err(Halt::Record(run.into(), f)),
        }
        Ok(true)
    }

    /// Writes `run` into the automation file.
    async fn record(&self, run: &Unrecorded) -> Result<(), Failure> {
        let (dir, run) = (self.dir.clone(), run.clone());
        blocking("automations.ran", move || Ok(automations::ran(&dir, &run.id, run.at, run.version, run.error)?)).await
    }

    /// Pauses the scheduler until `run` is recorded, so it never runs twice; every frontend sees why meanwhile. A deleted automation has nothing left to record.
    async fn record_until_written(&self, mut run: Unrecorded, mut why: Failure) {
        let id = run.id.clone();
        loop {
            if self.halted().as_deref() != Some(why.message.as_str()) {
                error!(automation = %id, error = %why.message, kind = ?why.kind, failed = run.error.is_some(), "automation scheduler paused: a run is not recorded and would run again; retrying");
                self.set_halted(Some(why.message.clone()));
            }
            tokio::time::sleep(RETRY).await;
            if let Err(f) = run.fix() {
                why = f;
                continue;
            }
            match self.record(&run).await {
                Ok(()) => {
                    info!(automation = %id, "automation run recorded; scheduler resumed");
                    self.push_recorded(&id).await;
                }
                Err(f) if f.kind == ErrorKind::AutomationNotFound => info!(automation = %id, "automation deleted while its run was unrecorded; scheduler resumed"),
                Err(f) => {
                    why = f;
                    continue;
                }
            }
            return self.set_halted(None);
        }
    }

    /// Pushes the list with the run of `id` just recorded in it.
    async fn push_recorded(&self, id: &str) {
        match self.entries().await {
            Ok(all) => self.sessions.announce(Note::Automations(all)),
            Err(f) => error!(automation = %id, error = %f.message, "automation run recorded but the list cannot be read to push"),
        }
    }

    /// Sets why the scheduler is paused and pushes it on its own, without reading the automation list that may be what fails.
    fn set_halted(&self, why: Option<String>) {
        *lock(&self.halted) = why.clone();
        self.sessions.announce(Note::Halted(why));
    }

    /// Why the scheduler is paused, if it is.
    pub(super) fn halted(&self) -> Option<String> {
        lock(&self.halted).clone()
    }

    /// Opens a session in the automation's folder with its prompt as the first message, if its agent and model are usable now.
    async fn open_run(&self, settings: &Settings, a: Automation, due: Option<u64>) -> Result<Meta, Failure> {
        settings.usable(&a.agent, a.model.as_deref())?;
        let new = New { dir: a.dir, agent: a.agent, model: a.model, level: a.level, text: a.prompt, attach: Vec::new(), swarm: None, goal: a.goal, permission: a.permission, automation: Some((a.id, due)), remote: false };
        let sessions = self.sessions.clone();
        blocking("automation run", move || sessions.create(new).map_err(Failure::from)).await
    }

    /// `automations.run`: one run now in a new session; the schedule, the last run and the last error stay.
    pub(super) async fn run_now(&self, id: &str) -> Result<Meta, Failure> {
        let settings = self.settings.lock().await;
        let a = self.entries().await?.into_iter().map(|e| e.automation).find(|a| a.id == id).ok_or_else(|| Failure::from(AutomationError::NotFound(id.to_owned())))?;
        let meta = self.open_run(&settings, a, None).await?;
        info!(automation = %id, session = %meta.id, "automation run now opened");
        Ok(meta)
    }

    /// `POST /api/automations`: creates, lists or deletes the automations in the asking main session's folder; one it creates takes the session's folder, agent, model, level and permission mode, and a run's session cannot create one.
    pub(super) async fn automation_for(&self, r: AutomationRequest) -> Result<AutomationReply, Failure> {
        match r {
            AutomationRequest::Create { session, name, prompt, rule, goal } => {
                let meta = self.sessions.meta(&session)?;
                remote_prompted(&meta)?;
                if let Some(by) = &meta.automation {
                    return Err(failure(ErrorKind::Invalid, format!("session {} is a run of automation {by}; a run cannot create automations", meta.id)));
                }
                let creator = Creator::Session { id: meta.id.clone() };
                let a = Automation { id: String::new(), name, prompt, dir: meta.dir, agent: meta.agent, model: meta.model, level: meta.level, permission: meta.permission, goal, rule, enabled: true, creator: creator.clone() };
                let _settings = self.settings.lock().await;
                let at = now().map_err(|e| failure(ErrorKind::Io, e.to_string()))?;
                let dir = self.dir.clone();
                let (saved, all) = blocking("automations.save", move || Ok(automations::save(&dir, &automations::zone()?, at, a, creator)?)).await?;
                info!(automation = %saved.automation.id, session = %meta.id, "automation created by a session");
                self.sessions.announce(Note::Automations(all));
                self.schedule.notify_one();
                Ok(AutomationReply::Saved(Box::new(saved)))
            }
            AutomationRequest::List { session } => {
                let meta = self.sessions.meta(&session)?;
                let mine = self.entries().await?.into_iter().filter(|e| same(&e.automation.dir, &meta.dir)).collect();
                Ok(AutomationReply::Listed(mine))
            }
            AutomationRequest::Delete { session, id } => {
                let meta = self.sessions.meta(&session)?;
                remote_prompted(&meta)?;
                self.delete_automation(&id, Some(&meta.dir)).await?;
                info!(automation = %id, session = %meta.id, "automation deleted by a session");
                Ok(AutomationReply::Deleted(id))
            }
        }
    }

    /// Deletes automation `id`, only when it is in `dir` if given, and pushes the list left.
    pub(super) async fn delete_automation(&self, id: &str, dir: Option<&Path>) -> Result<(), Failure> {
        let _settings = self.settings.lock().await;
        let missing = || Failure::from(AutomationError::NotFound(id.to_owned()));
        if let Some(dir) = dir {
            self.entries().await?.iter().find(|e| e.automation.id == id && same(&e.automation.dir, dir)).ok_or_else(missing)?;
        }
        let (data, owned) = (self.dir.clone(), id.to_owned());
        let all = blocking("automations.delete", move || Ok(automations::delete(&data, &automations::zone()?, &owned)?)).await?;
        self.sessions.announce(Note::Automations(all));
        self.schedule.notify_one();
        Ok(())
    }
}

/// Whether an automation's folder, resolved as a session's is on create, is the session folder `session`; a folder that cannot be resolved is no session's.
fn same(folder: &Path, session: &Path) -> bool {
    crate::session::canonical(folder).is_ok_and(|f| f == session)
}

/// Refuses an automation change from a session whose last prompt came over a remote connection.
fn remote_prompted(meta: &Meta) -> Result<(), Failure> {
    match meta.run.remote {
        true => {
            warn!(session = %meta.id, "automation change refused: the session's prompt came from a remote device");
            Err(failure(ErrorKind::Forbidden, format!("session {} was prompted from a remote device; only this machine can change automations", meta.id)))
        }
        false => Ok(()),
    }
}

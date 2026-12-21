use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast::error::RecvError;
use tracing::{error, info, warn};

use super::{Core, blocking, failure};
use crate::agents::Settings;
use crate::ask::{AutomationReply, AutomationRequest};
use crate::automations::{self, AutomationError};
use crate::protocol::{Automation, AutomationEntry, Creator, ErrorKind, Failure};
use crate::session::{Meta, New, Note, now};
use crate::store::Status;

/// Longest sleep between two looks at the automations.
const LOOK: Duration = Duration::from_secs(60);

/// Why a look ended early: the automations could not be read, or a run opened and could not be recorded, which would open it again.
enum Halt {
    Read(Failure),
    Record(Failure),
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
                Err(Halt::Record(e)) => return error!(error = %e.message, kind = ?e.kind, "automation scheduler stopped: a run opened but was not recorded and would open again; restart Core once automations.json can be written"),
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

    /// Opens automation `id` if it is still on and due, all under the settings lock so no save or delete falls between; true when its run was recorded, opened or failed. A busy folder or a stopping Core leaves it due.
    async fn fire(&self, id: &str) -> Result<bool, Halt> {
        let settings = self.settings.lock().await;
        let entry = self.entries().await.map_err(Halt::Read)?.into_iter().find(|e| e.automation.id == id);
        let at = now().map_err(|e| Halt::Read(failure(ErrorKind::Io, e.to_string())))?;
        let Some(a) = entry.filter(|e| e.automation.enabled && e.next.is_some_and(|n| n <= at)).map(|e| e.automation) else {
            info!(automation = %id, "automation changed before its run opened; not run");
            return Ok(false);
        };
        let error = match self.open_run(&settings, a).await {
            Ok(meta) => {
                info!(automation = %id, session = %meta.id, "automation run opened");
                None
            }
            Err(f) if matches!(f.kind, ErrorKind::DirBusy | ErrorKind::Unavailable) => {
                info!(automation = %id, reason = %f.message, "automation run waits");
                return Ok(false);
            }
            Err(f) => {
                error!(automation = %id, error = %f.message, kind = ?f.kind, "automation run failed; not retried before its next time");
                Some(f.message)
            }
        };
        let opened = error.is_none();
        let (dir, owned) = (self.dir.clone(), id.to_owned());
        let recorded = match now() {
            Ok(at) => blocking("automations.ran", move || Ok(automations::ran(&dir, &owned, at, error)?)).await,
            Err(e) => Err(failure(ErrorKind::Io, e.to_string())),
        };
        match recorded {
            Ok(()) => match self.entries().await {
                Ok(all) => self.sessions.announce(Note::Automations(all)),
                Err(f) => error!(automation = %id, error = %f.message, "automation run recorded but the list cannot be read to push"),
            },
            Err(f) if opened => return Err(Halt::Record(f)),
            Err(f) => {
                error!(automation = %id, error = %f.message, kind = ?f.kind, "cannot record a failed automation run; tried again later");
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Opens a session in the automation's folder with its prompt as the first message, if its agent and model are usable now.
    async fn open_run(&self, settings: &Settings, a: Automation) -> Result<Meta, Failure> {
        settings.usable(&a.agent, a.model.as_deref())?;
        let new = New { dir: a.dir, agent: a.agent, model: a.model, level: a.level, text: a.prompt, attach: Vec::new(), swarm: None, goal: a.goal, permission: a.permission, automation: Some(a.id), remote: false };
        let sessions = self.sessions.clone();
        blocking("automation run", move || sessions.create(new).map_err(Failure::from)).await
    }

    /// `automations.run`: one run now in a new session; the schedule, the last run and the last error stay.
    pub(super) async fn run_now(&self, id: &str) -> Result<Meta, Failure> {
        let settings = self.settings.lock().await;
        let a = self.entries().await?.into_iter().map(|e| e.automation).find(|a| a.id == id).ok_or_else(|| Failure::from(AutomationError::NotFound(id.to_owned())))?;
        let meta = self.open_run(&settings, a).await?;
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

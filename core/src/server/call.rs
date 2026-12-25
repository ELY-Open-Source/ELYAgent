use std::path::PathBuf;
use std::sync::Arc;

use tracing::{error, info, warn};

use super::{Core, ENVELOPE, PAGE, PAGE_BYTES, Reading, Watch, blocking, failure};
use crate::agents::AgentError;
use crate::automations;
use crate::check::Outcome;
use crate::dirs;
use crate::files;
use crate::git;
use crate::mcp;
use crate::skills;
use crate::update;
use crate::protocol::{Call, Create, Creator, ErrorKind, Failure, FileText, Followup, GitAction, McpList, McpTools, Offered, Reply, Sessions, SkillPage, ThreadRead, fit_page};
use crate::session::{New, Note, Swarm, offers};
use crate::workflow;
use crate::store;

impl Core {
    /// Queues a follow-up at once, so the follow-ups of one connection keep their order; the future answers it.
    pub(super) fn followup(&self, f: Followup) -> impl Future<Output = Result<Reply, Failure>> + use<> {
        let queued = self.sessions.queue_followup(f);
        async move { Ok(Reply::FollowupAsk(queued?.await?)) }
    }

    /// Applies a session.update at once, so the updates of one connection apply in their order.
    pub(super) fn update_session(&self, u: crate::protocol::Update) -> Result<Reply, Failure> {
        Ok(Reply::SessionUpdate(Box::new(self.sessions.update(u)?)))
    }

    pub(super) async fn call(self: &Arc<Self>, call: Call, loopback: bool) -> Result<Reply, Failure> {
        let local_only = matches!(
            call,
            Call::AgentsUpdate(_) | Call::AgentsLogin(_) | Call::WorkflowsSave(_) | Call::WorkflowsDelete(_) | Call::McpSave(_) | Call::McpCheck(_) | Call::AutomationsSave(_) | Call::AutomationsDelete(_) | Call::LinkGet | Call::LinkSet(_) | Call::LinkDeploy | Call::LinkDeployCancel
        );
        if local_only && !loopback {
            let method = call.method();
            warn!(method, "remote call refused: it changes this machine's Ely settings");
            return Err(failure(ErrorKind::Forbidden, format!("{method} is only allowed on this machine")));
        }
        match call {
            Call::SessionsList(p) => match self.sessions.page(p.after.as_deref(), p.lean) {
                Ok((sessions, more)) => Ok(Reply::SessionsList(Sessions { sessions, more })),
                Err(e) => {
                    error!(error = %e, "cannot measure a sessions.list page");
                    Err(failure(ErrorKind::Io, format!("cannot list sessions: {e}")))
                }
            },
            Call::SessionCreate(c) => {
                let (sessions, new) = (self.sessions.clone(), New { remote: !loopback, ..self.new_session(c).await? });
                Ok(Reply::SessionCreate(Box::new(blocking("session.create", move || sessions.create(new).map_err(Failure::from)).await?)))
            }
            Call::SessionSend(s) => {
                let sessions = self.sessions.clone();
                blocking("session.send", move || sessions.send(&s.session, s.text, s.attach, !loopback).map_err(Failure::from)).await?;
                Ok(Reply::SessionSend)
            }
            Call::SessionStop(t) => {
                self.sessions.stop(&t.session).await?;
                Ok(Reply::SessionStop)
            }
            Call::SessionGoal(g) => {
                let replace = g.replace.unwrap_or(false);
                let meta = self.sessions.set_goal(&g.session, g.on, replace, g.limit)?;
                Ok(Reply::SessionGoal(Box::new(meta)))
            }
            Call::SessionConfig(c) => {
                if c.model.as_deref().is_some_and(|m| m.trim().is_empty()) || c.level.as_deref().is_some_and(|l| l.trim().is_empty()) {
                    return Err(failure(ErrorKind::BadRequest, "session.config model and level must be non-empty when set".to_owned()));
                }
                let meta = self.sessions.set_config(&c.session, c.model, c.level, c.permission)?;
                Ok(Reply::SessionConfig(Box::new(meta)))
            }
            Call::SessionPermit(g) => Ok(Reply::SessionPermit(Box::new(self.sessions.permit(&g.session, &g.id, &g.option, &g.answers)?))),
            Call::SessionUpdate(u) => self.update_session(u),
            Call::SessionQueue(q) => Ok(Reply::SessionQueue(Box::new(self.sessions.queue(&q.session, &q.id, q.action, !loopback).await?))),
            Call::SessionGit(g) => {
                let (dir, exclude, lock) = self.sessions.git_spot(&g.session)?;
                let _held = lock.lock_owned().await;
                let _working = self.sessions.git_check(&g.session, !matches!(g.action, GitAction::Status))?;
                let state = blocking("session.git", move || git::run(&dir, exclude.as_deref(), g.action).map_err(Failure::from)).await?;
                if let Some(st) = state.as_ref().filter(|st| st.pr_error.is_none())
                    && let Err(e) = self.sessions.set_pr(&g.session, st.pr.clone())
                {
                    error!(session = %g.session, error = %e, "pull request not recorded; the next read records it");
                }
                Ok(Reply::SessionGit(state))
            }
            Call::SessionRewind(r) => {
                self.sessions.rewind(&r.session, r.turn).await?;
                Ok(Reply::SessionRewind)
            }
            Call::SessionSwarm(s) => {
                let swarm = match s.workflow {
                    Some(name) => {
                        let settings = self.settings.lock().await;
                        Some(self.swarm(&settings, &name)?)
                    }
                    None => None,
                };
                let meta = self.sessions.set_swarm(&s.session, swarm).await?;
                Ok(Reply::SessionSwarm(Box::new(meta)))
            }
            Call::UpdateCheck => update::check().await.map(Reply::UpdateCheck),
            Call::SessionCommands(t) => {
                let commands = self.sessions.commands(&t.session)?;
                Ok(Reply::SessionCommands(Offered { offers: offers(&commands), commands }))
            }
            Call::DirsList(d) => blocking("dirs.list", move || dirs::list(d.path.as_deref())).await.map(Reply::DirsList),
            Call::SessionDelete(t) => {
                self.sessions.delete(&t.session).await?;
                Ok(Reply::SessionDelete)
            }
            Call::ThreadRead(_) => unreachable!("thread.read is answered in order on its connection"),
            Call::ThreadTurns(t) => {
                let path = self.sessions.thread_path(&t.session, &t.thread)?;
                blocking("thread.turns", move || store::turns(&path, t.after.unwrap_or(0)).map_err(Failure::from)).await.map(Reply::ThreadTurns)
            }
            Call::AgentsList(a) => self.agents(a.catalog, a.refresh.unwrap_or(false)).await.map(Reply::AgentsList),
            Call::AgentsUpdate(change) => self.update(change).await.map(|()| Reply::AgentsUpdate),
            Call::AgentsLogin(l) => {
                let decl = self.login(&l.agent, &l.method).await?;
                let settings = self.settings.lock().await;
                if !settings.decls().contains(&decl) {
                    warn!(agent = %l.agent, "agent removed or replaced during its login");
                    return Err(AgentError::Unknown(l.agent).into());
                }
                if settings.custom.contains(&decl) && settings.checks(&l.agent).is_some_and(|c| c.values().any(|o| *o != Outcome::Pass)) {
                    info!(agent = %l.agent, "self-check runs again after login");
                    self.start_check(decl);
                }
                drop(settings);
                self.catalog_cache.forget_probe(&l.agent);
                self.agents(Some(l.agent), true).await.map(Reply::AgentsLogin)
            }
            Call::FilesTree(t) => {
                let (dir, base) = self.sessions.files(&t.session)?;
                blocking("files.tree", move || files::tree(&dir, base.as_deref(), t.path.as_deref()).map_err(Failure::from)).await.map(Reply::FilesTree)
            }
            Call::FilesFind(q) => {
                let (dir, base) = self.sessions.files(&q.session)?;
                blocking("files.find", move || files::find(&dir, base.as_deref(), &q.query).map_err(Failure::from)).await.map(Reply::FilesFind)
            }
            Call::FilesRead(f) => {
                let (dir, _) = self.sessions.files(&f.session)?;
                blocking("files.read", move || files::read(&dir, &f.path).map_err(Failure::from)).await.map(|text| Reply::FilesRead(FileText { text }))
            }
            Call::FilesDiff(t) => {
                if let Some(turn) = t.turn {
                    return Ok(Reply::FilesDiff(FileText { text: self.sessions.turn_diff(&t.session, turn).await? }));
                }
                let (dir, base) = self.sessions.files(&t.session)?;
                blocking("files.diff", move || files::diff(&dir, base.as_deref()).map_err(Failure::from)).await.map(|text| Reply::FilesDiff(FileText { text }))
            }
            Call::FollowupAsk(f) => self.followup(f).await,
            Call::McpList => {
                let _settings = self.settings.lock().await;
                let dir = self.dir.clone();
                blocking("mcp.list", move || mcp::listed(&dir).map_err(Failure::from)).await.map(Reply::McpList)
            }
            Call::McpSave(req) => {
                let _settings = self.settings.lock().await;
                let dir = self.dir.clone();
                blocking("mcp.save", move || mcp::save(&dir, &req.revision, req.servers).map(|(s, revision)| McpList { servers: mcp::entries(&s), revision }).map_err(Failure::from))
                    .await
                    .map(Reply::McpSave)
            }
            Call::McpCheck(n) => Ok(Reply::McpCheck(McpTools { tools: mcp::check(&self.dir, &n.name, &n.revision).await? })),
            Call::SkillsList(q) => {
                let (dir, home) = (self.dir.clone(), self.home.clone());
                let (folders, one) = match q.folder {
                    Some(folder) => (vec![folder], true),
                    None => (self.sessions.list().into_iter().map(|m| m.dir.display().to_string()).collect::<std::collections::BTreeSet<_>>().into_iter().collect(), false),
                };
                let (after, which) = (q.after, skills::Dir::of(&q.agent));
                let (skills, more) = blocking("skills.list", move || skills::list(&dir, Some(&home), &folders, which, one).and_then(|all| skills::page(all, after.as_deref())).map_err(Failure::from)).await?;
                Ok(Reply::SkillsList(SkillPage { skills, more }))
            }
            Call::SkillsUpdate(s) => {
                let dir = self.dir.clone();
                blocking("skills.update", move || skills::set(&dir, skills::Dir::of(&s.agent), &s.name, s.enabled).map_err(Failure::from)).await.map(|()| Reply::SkillsUpdate)
            }
            Call::AutomationsList => {
                let dir = self.dir.clone();
                blocking("automations.list", move || Ok(automations::list(&dir, &automations::zone()?)?)).await.map(Reply::AutomationsList)
            }
            Call::AutomationsSave(a) => {
                let _settings = self.settings.lock().await;
                let now = crate::session::now().map_err(|e| failure(ErrorKind::Io, e.to_string()))?;
                let dir = self.dir.clone();
                let (saved, all) = blocking("automations.save", move || Ok(automations::save(&dir, &automations::zone()?, now, a, Creator::Person {})?)).await?;
                self.sessions.announce(Note::Automations(all));
                self.schedule.notify_one();
                Ok(Reply::AutomationsSave(saved))
            }
            Call::AutomationsDelete(t) => self.delete_automation(&t.id, None).await.map(|()| Reply::AutomationsDelete),
            Call::AutomationsRun(t) => Ok(Reply::AutomationsRun(Box::new(self.run_now(&t.id).await?))),
            Call::WorkflowsList => {
                let _settings = self.settings.lock().await;
                let dir = self.workflows();
                blocking("workflows.list", move || workflow::list(&dir).map_err(Failure::from)).await.map(Reply::WorkflowsList)
            }
            Call::WorkflowsSave(w) => {
                let settings = self.settings.lock().await;
                let dir = self.workflows();
                if w.default_only == Some(true) {
                    if !w.workflow.default {
                        return Err(failure(ErrorKind::BadRequest, "default_only requires workflow.default = true".to_owned()));
                    }
                    let name = w.workflow.name;
                    blocking("workflows.save", move || workflow::set_default(&dir, &name).map_err(Failure::from)).await?;
                    return Ok(Reply::WorkflowsSave);
                }
                let editing_builtin = w.previous.as_deref() == Some(workflow::BUILTIN) && w.workflow.name == workflow::BUILTIN;
                let skip_agent_check = if w.workflow.name == workflow::BUILTIN {
                    !editing_builtin
                        || workflow::get(&dir, workflow::BUILTIN)
                            .is_ok_and(|cur| cur.roles == w.workflow.roles && cur.prompt == w.workflow.prompt)
                } else {
                    false
                };
                if !skip_agent_check {
                    workflow::check_agents(&w.workflow, &settings)?;
                    for r in &w.workflow.roles {
                        settings.usable(&r.agent, r.model.as_deref())?;
                    }
                }
                blocking("workflows.save", move || workflow::save(&dir, w.previous.as_deref(), w.workflow).map_err(Failure::from)).await?;
                Ok(Reply::WorkflowsSave)
            }
            Call::WorkflowsDelete(n) => {
                let _settings = self.settings.lock().await;
                let dir = self.workflows();
                blocking("workflows.delete", move || workflow::delete(&dir, &n.name).map_err(Failure::from)).await?;
                Ok(Reply::WorkflowsDelete)
            }
            Call::LinkGet => self.link.get().map(Reply::LinkGet),
            Call::LinkDeploy => self.link.start_deploy(self).map(|()| Reply::LinkDeploy),
            Call::LinkDeployCancel => {
                self.link.cancel_deploy();
                Ok(Reply::LinkDeployCancel)
            }
            Call::LinkSet(choice) => {
                let (login, id) = self.link.set(self, &self.dir, &self.name, choice).await?;
                Ok(Reply::LinkSet { login, id })
            }
        }
    }

    fn workflows(&self) -> PathBuf {
        self.dir.join("workflows")
    }

    /// The Workers of workflow `name`, each usable now; a `main` line from an older file is left out.
    fn swarm(&self, settings: &crate::agents::Settings, name: &str) -> Result<Swarm, Failure> {
        let w = workflow::get(&self.workflows(), name)?;
        workflow::check_worker_agents(&w, settings)?;
        let workers: Vec<crate::protocol::Role> = w.roles.into_iter().filter(|r| r.name != workflow::MAIN).collect();
        for r in &workers {
            settings.usable(&r.agent, r.model.as_deref()).map_err(|e| {
                let mut f = Failure::from(e);
                f.message = format!("role {}: {}", r.name, f.message);
                f
            })?;
        }
        Ok(Swarm { workflow: w.name, workers, prompt: w.prompt })
    }

    /// The chosen agent's session, with the Workers of a workflow when one is given; a workflow alone (older clients) takes its `main` line. Holds the settings lock, so workflow saves wait.
    async fn new_session(&self, c: Create) -> Result<New, Failure> {
        if c.text.split_whitespace().next().is_none() {
            return Err(failure(ErrorKind::BadRequest, "session.create needs a first message with text".to_owned()));
        }
        let settings = self.settings.lock().await;
        match (c.agent, c.workflow) {
            (Some(agent), workflow) => {
                settings.usable(&agent, c.model.as_deref())?;
                let swarm = workflow.map(|name| self.swarm(&settings, &name)).transpose()?;
                Ok(New { dir: c.dir, agent, model: c.model, level: c.level, text: c.text, attach: c.attach, swarm, goal: c.goal, permission: c.permission, automation: None, remote: false })
            }
            (None, Some(name)) if c.model.is_none() && c.level.is_none() => {
                let w = workflow::get(&self.workflows(), &name)?;
                workflow::check_agents(&w, &settings)?;
                for r in &w.roles {
                    settings.usable(&r.agent, r.model.as_deref()).map_err(|e| { let mut f = Failure::from(e); f.message = format!("role {}: {}", r.name, f.message); f })?;
                }
                let (main, workers): (Vec<_>, Vec<_>) = w.roles.into_iter().partition(|r| r.name == workflow::MAIN);
                let main = main.into_iter().next().ok_or_else(|| failure(ErrorKind::Invalid, format!("workflow {name} has no main role")))?;
                let swarm = Swarm { workflow: w.name, workers, prompt: w.prompt };
                Ok(New { dir: c.dir, agent: main.agent, model: main.model, level: main.level, text: c.text, attach: c.attach, swarm: Some(swarm), goal: c.goal, permission: c.permission, automation: None, remote: false })
            }
            _ => Err(failure(ErrorKind::BadRequest, "session.create takes an agent with an optional model, level and workflow, or a workflow alone".to_owned())),
        }
    }

    /// Checks the request, moves the watch to its thread first so no new event falls between, and reads the page on the blocking pool.
    pub(super) fn begin(&self, id: u64, r: ThreadRead, watch: &mut Watch) -> Result<Reading, Failure> {
        let (after, before) = (r.after, r.before);
        if after.is_some() && before.is_some() {
            return Err(failure(ErrorKind::BadRequest, "thread.read takes after or before, not both".to_owned()));
        }
        let path = self.sessions.thread_path(&r.session, &r.thread)?;
        let previous = watch.replace((r.session, r.thread));
        let task = tokio::task::spawn_blocking(move || {
            let page = match after {
                Some(after) => store::read(&path, after, PAGE).and_then(|events| fit_page(events, true, PAGE_BYTES, ENVELOPE)),
                None => store::read_before(&path, before, PAGE).and_then(|events| fit_page(events, false, PAGE_BYTES, ENVELOPE)),
            };
            page.map_err(Failure::from)
        });
        Ok(Reading { id, previous, task })
    }
}

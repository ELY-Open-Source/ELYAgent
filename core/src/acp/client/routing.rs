use agent_client_protocol::RequestCancellation;
use agent_client_protocol::v1::schema::{
    CreateElicitationRequest, CreateElicitationResponse, ElicitationAcceptAction, ElicitationAction, ElicitationMode, ElicitationScope, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome, SessionConfigOption, SessionConfigOptionCategory, SessionNotification,
    SessionUpdate, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tracing::{debug, error, info, warn};

use super::{Answer, Asks, Form, FormAnswer, Pending, Policy, Reply, Routes, Sink, Sinks, Stage, Worker, lock};
use crate::acp::event::{self, AcpError, Ask, Event, Permit, QuestionAnswer, Scope};
use crate::acp::{cover, permission};

pub(super) fn route(routes: &Routes, n: &SessionNotification) -> bool {
    let sid = n.session_id.to_string();
    match lock(routes).get(&sid).map(|r| r.stage) {
        Some(Stage::Loading) => {
            debug!(session = %sid, update = ?n.update, "replayed update dropped");
            false
        }
        Some(_) => true,
        None => {
            debug!(session = %sid, update = ?n.update, "update for unregistered session dropped");
            false
        }
    }
}

/// Sends a live update's events to its session's receiver, or to the shared channel until `adopt` sets one.
pub(super) fn notify(routes: &Routes, sinks: &Sinks, shared: &UnboundedSender<(String, Event)>, n: SessionNotification) {
    if !route(routes, &n) {
        return;
    }
    let sid = n.session_id.to_string();
    let lost = drift(routes, &n).map(Event::ModeLost);
    let sinks = lock(sinks);
    let sink = sinks.get(&sid);
    for e in event::map(n.update).into_iter().chain(lost) {
        match sink {
            Some(sink) => sink.send(&sid, e),
            None if shared.send((sid.clone(), e)).is_err() => warn!(session = %sid, "event receiver dropped"),
            None => {}
        }
    }
}

/// Moves the session's events already on the shared channel to `sink`, then routes its later events there; the sinks lock keeps the agent's order.
pub(super) fn adopt(sinks: &Sinks, session: &str, sink: Sink, shared: &mut UnboundedReceiver<(String, Event)>) {
    let mut sinks = lock(sinks);
    while let Ok((sid, event)) = shared.try_recv() {
        if sid == session {
            sink.send(&sid, event);
        } else {
            debug!(acp = %sid, ?event, "event of no open session dropped");
        }
    }
    sinks.insert(session.to_owned(), sink);
}

/// Marks a Worker session ModeLost when an update reports a mode other than its Worker mode, through either channel.
pub(super) fn drift(routes: &Routes, n: &SessionNotification) -> Option<String> {
    lose(routes, &n.session_id.to_string(), None, |w| match &n.update {
        SessionUpdate::CurrentModeUpdate(u) => Some(u.current_mode_id.to_string()),
        SessionUpdate::ConfigOptionUpdate(u) => listed(w, &u.config_options),
        _ => None,
    })
}

/// The mode a full option list reports for a Worker: its Mode-category option's value, "" once that option is gone or no longer Mode-category; None when the opening list's option did not offer the Worker mode.
pub(super) fn listed(w: &Worker, options: &[SessionConfigOption]) -> Option<String> {
    if !w.track {
        return None;
    }
    let id = w.option.as_deref()?;
    let option = options.iter().find(|o| o.id.to_string() == id).filter(|o| o.category == Some(SessionConfigOptionCategory::Mode));
    Some(option.and_then(event::current).unwrap_or_default())
}

/// Marks a Preparing or Ready session holding a Worker mode ModeLost when `report` gives another mode; with `epoch`, only that generation of the route.
pub(super) fn lose(routes: &Routes, sid: &str, epoch: Option<u64>, report: impl FnOnce(&Worker) -> Option<String>) -> Option<String> {
    let mut map = lock(routes);
    let r = map.get_mut(sid).filter(|r| matches!(r.stage, Stage::Preparing | Stage::Ready) && epoch.is_none_or(|e| e == r.epoch))?;
    let w = r.worker.as_ref()?;
    let now = report(w)?;
    if now == w.mode {
        return None;
    }
    warn!(session = %sid, stage = ?r.stage, expected = %w.mode, current = %now, "worker mode lost; prompts refused");
    r.stage = Stage::ModeLost;
    Some(now)
}

/// Records the Worker mode a Preparing session must keep once the agent confirmed it, so drift before Ready counts.
pub(super) fn hold(routes: &Routes, id: &str, epoch: u64, worker: Worker) {
    match lock(routes).get_mut(id) {
        Some(r) if r.epoch == epoch && r.stage == Stage::Preparing => r.worker = Some(worker),
        _ => debug!(session = %id, epoch, "worker mode confirmed after its caller left"),
    }
}

/// The option Ely adds to a permission request: what it covers is allowed for the rest of the session, and the agent hears "once".
pub const SESSION: &str = "ely:session";
/// The options a form takes in `session.permit`.
const ACCEPT: &str = "accept";
const DECLINE: &str = "decline";

/// A request now waiting on the user: its session and id, and what ends once it is answered.
pub(super) struct Open {
    session: String,
    id: String,
    ended: oneshot::Receiver<()>,
}

/// Lists a request as waiting; gives the reply back when there is no random id for it.
fn open(asks: &Asks, session: &str, options: Vec<String>, reply: Reply) -> Result<Open, Reply> {
    let id = match crate::random_hex::<16>() {
        Ok(id) => id,
        Err(e) => {
            error!(%session, error = %e, "no random id for a request to the user; cancelled");
            return Err(reply);
        }
    };
    let (_open, ended) = oneshot::channel();
    lock(asks).insert(id.clone(), Pending { session: session.to_owned(), options, reply, _open });
    Ok(Open { session: session.to_owned(), id, ended })
}

/// Ends a waiting request the agent takes back, and tells its session.
pub(super) async fn watch(sinks: Sinks, asks: Asks, gone: RequestCancellation, open: Open) -> Result<(), agent_client_protocol::Error> {
    let Open { session, id, ended } = open;
    tokio::select! {
        () = gone.cancelled() => {}
        _ = ended => return Ok(()),
    }
    let Some(pending) = lock(&asks).remove(&id) else { return Ok(()) };
    info!(%session, %id, "the agent took its request back");
    if let Err(e) = pending.reply.cancel() {
        debug!(%session, %id, error = %e, "withdrawn request already ended");
    }
    if let Some(sink) = lock(&sinks).get(&session) {
        sink.send(&session, Event::Withdrawn(id));
    }
    Ok(())
}

/// Forwards a form of a session whose requests reach the user, in any permission mode; a Worker's or follow-up's is declined, and one Ely cannot show is refused as such.
pub(super) fn form(sinks: &Sinks, asks: &Asks, request: &CreateElicitationRequest, reply: FormAnswer) -> Result<Option<Open>, agent_client_protocol::Error> {
    let refuse = |reply: FormAnswer, why: &str| {
        warn!(%why, "form refused");
        reply(Err(agent_client_protocol::Error::invalid_params().data(why.to_owned()))).map(|()| None)
    };
    let ElicitationMode::Form(mode) = &request.mode else { return refuse(reply, "not a form") };
    let ElicitationScope::Session(scope) = &mode.scope else { return refuse(reply, "a form of no session") };
    let sid = scope.session_id.to_string();
    let sinks = lock(sinks);
    let Some(sink) = sinks.get(&sid).filter(|s| s.meta.is_some()) else {
        info!(session = %sid, "form of a session no user answers; declined");
        return reply(Ok(CreateElicitationResponse::new(ElicitationAction::Decline))).map(|()| None);
    };
    let Some(form) = Form::read(&mode.requested_schema, &request.message) else { return refuse(reply, "a field of a type this client has no input for") };
    let questions = form.questions.clone();
    let open = match open(asks, &sid, vec![ACCEPT.to_owned(), DECLINE.to_owned()], Reply::Form(form, reply)) {
        Ok(open) => open,
        Err(reply) => return reply.cancel().map(|()| None),
    };
    info!(session = %sid, id = %open.id, questions = questions.len(), "form forwarded");
    // An app that knows no questions shows the message with a way to decline.
    let call = scope.tool_call_id.as_ref().map(ToString::to_string).unwrap_or_default();
    let tool = event::tool_update(ToolCallUpdate::new(call, ToolCallUpdateFields::new().title(request.message.clone())));
    let options = vec![Permit { id: DECLINE.to_owned(), name: "Skip".to_owned(), kind: PermissionOptionKind::RejectOnce, scope: None, covers: Vec::new() }];
    sink.send(&sid, Event::Permission(Ask { id: open.id.clone(), tool, options, questions }));
    Ok(Some(open))
}

/// Forwards the request of a Ready `Ask` session to its receiver, or to the shared channel until `adopt` sets one; other requests are answered by rules.
pub(super) fn ask(routes: &Routes, sinks: &Sinks, shared: &UnboundedSender<(String, Event)>, asks: &Asks, request: &RequestPermissionRequest, reply: Answer) -> Result<Option<Open>, agent_client_protocol::Error> {
    let sid = request.session_id.to_string();
    let Some((allowed, dir)) = lock(routes).get(&sid).filter(|r| (r.policy, r.stage) == (Policy::Ask, Stage::Ready)).map(|r| (r.allowed.clone(), r.dir.clone())) else {
        return reply(answer(routes, request)).map(|()| None);
    };
    let session = cover::repeatable(request, dir.as_deref(), &allowed);
    if let Some((once, cover)) = session.as_ref().filter(|(_, cover)| cover.within(&allowed)) {
        info!(session = %sid, tool = %request.tool_call.tool_call_id, ?cover, "allowed for the session; not asked");
        return reply(selected(once.clone())).map(|()| None);
    }
    let mut options: Vec<Permit> = request.options.iter().map(|o| Permit { id: o.option_id.to_string(), name: o.name.clone(), kind: o.kind, scope: None, covers: Vec::new() }).collect();
    if let Some((_, cover)) = &session {
        let name = if cover.items.is_empty() { "Allow for session".to_owned() } else { format!("Allow {} for session", cover.items.join(", ")) };
        // Last, as a long list of programs would push the agent's own way to refuse out of a small screen.
        options.push(Permit { id: SESSION.to_owned(), name, kind: PermissionOptionKind::AllowAlways, scope: Some(Scope::Session), covers: cover.items.clone() });
    }
    let open = match open(asks, &sid, options.iter().map(|o| o.id.clone()).collect(), Reply::Permit(reply, session)) {
        Ok(open) => open,
        Err(reply) => return reply.cancel().map(|()| None),
    };
    info!(session = %sid, id = %open.id, tool = %request.tool_call.tool_call_id, options = options.len(), "permission forwarded");
    let event = Event::Permission(Ask { id: open.id.clone(), tool: event::tool_update(request.tool_call.clone()), options, questions: Vec::new() });
    let sinks = lock(sinks);
    match sinks.get(&sid) {
        Some(sink) => sink.send(&sid, event),
        None if shared.send((sid.clone(), event)).is_err() => warn!(session = %sid, "event receiver dropped"),
        None => {}
    }
    Ok(Some(open))
}

/// Sends one of the options of a forwarded request of `session`, a form's with `answers`, then runs `record` with the answers to keep, both under the asks lock; an answer the connection cannot take is not recorded, and one the form does not take leaves it waiting.
pub(super) fn permit<E>(routes: &Routes, asks: &Asks, session: &str, id: &str, option: &str, answers: &[QuestionAnswer], record: impl FnOnce(Vec<QuestionAnswer>) -> Result<(), E>) -> Result<Result<(), E>, AcpError> {
    let mut asks = lock(asks);
    let Some(waiting) = asks.get(id).filter(|p| p.session == session && p.options.iter().any(|o| o == option)) else {
        return Err(AcpError::NoPermit(format!("{id} with option {option}")));
    };
    let (action, kept) = match &waiting.reply {
        Reply::Form(form, _) if option == ACCEPT => {
            let content = form.content(answers).map_err(|why| AcpError::NoPermit(format!("{id} with these answers: {why}")))?;
            (ElicitationAction::Accept(ElicitationAcceptAction::new().content(content)), form.kept(answers))
        }
        _ => (ElicitationAction::Decline, Vec::new()),
    };
    let pending = asks.remove(id).ok_or_else(|| AcpError::NoPermit(id.to_owned()))?;
    let sent = match pending.reply {
        Reply::Permit(send, Some((once, cover))) if option == SESSION => {
            let sent = send(selected(once));
            if let Some(r) = lock(routes).get_mut(session).filter(|_| sent.is_ok()) {
                cover.join(&mut r.allowed);
            }
            sent
        }
        Reply::Permit(send, _) => send(selected(option.to_owned())),
        Reply::Form(_, send) => send(Ok(CreateElicitationResponse::new(action))),
    };
    if let Err(e) = sent {
        error!(%session, %id, %option, error = %e, "permission answer not sent: the connection is closing");
        return Err(AcpError::Agent(format!("permission answer not sent: {e}")));
    }
    info!(%session, %id, %option, "permission answered by the user");
    Ok(record(kept))
}

fn selected(option: String) -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option)))
}

impl Reply {
    pub(super) fn cancel(self) -> Result<(), agent_client_protocol::Error> {
        match self {
            Self::Permit(send, _) => send(RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)),
            Self::Form(_, send) => send(Ok(CreateElicitationResponse::new(ElicitationAction::Cancel))),
        }
    }
}

pub(super) fn answer(routes: &Routes, request: &RequestPermissionRequest) -> RequestPermissionResponse {
    let route = lock(routes).get_mut(&request.session_id.to_string()).map(|r| {
        if r.policy == Policy::Plan && r.stage == Stage::Ready && request.tool_call.fields.kind == Some(ToolKind::SwitchMode) {
            info!(session = %request.session_id, "the agent asked to leave plan mode; refused, the plan is ready");
            r.left_plan = true;
        }
        (r.policy, r.stage, r.dir.clone())
    });
    match route {
        Some((Policy::Approve, Stage::Ready, _)) => permission::approve(request),
        Some((policy, stage, dir)) => {
            if policy == Policy::Approve {
                info!(session = %request.session_id, ?stage, "permission before session ready; read-only rules apply");
            }
            if cfg!(windows) && dir.is_some_and(|dir| permission::shadowed(&dir, &request.tool_call.fields)) {
                return permission::reject(request);
            }
            permission::worker_permission(request)
        }
        None => {
            warn!(session = %request.session_id, "permission request for unregistered session; read-only rules apply");
            permission::worker_permission(request)
        }
    }
}

/// Prompts and config changes need a Ready session; cancel also reaches a ModeLost one.
pub(super) fn usable(routes: &Routes, session: &str, cancel: bool) -> Result<(), AcpError> {
    match lock(routes).get(session).map(|r| r.stage) {
        Some(Stage::Ready) => Ok(()),
        Some(Stage::ModeLost) if cancel => Ok(()),
        Some(Stage::ModeLost) => Err(AcpError::ModeLost(session.to_owned())),
        _ => Err(AcpError::UnknownSession(session.to_owned())),
    }
}

pub(super) fn unlocked(routes: &Routes, session: &str, id: &str) -> Result<(), AcpError> {
    match lock(routes).get(session).and_then(|r| r.worker.as_ref()) {
        Some(w) if w.option.as_deref() == Some(id) => Err(AcpError::ModeLocked(id.to_owned())),
        _ => Ok(()),
    }
}

/// Moves a load route out of Loading only if the same generation still owns it.
pub(super) fn advance(routes: &Routes, id: &str, epoch: u64) {
    match lock(routes).get_mut(id) {
        Some(r) if r.epoch == epoch && r.stage == Stage::Loading => r.stage = Stage::Preparing,
        _ => debug!(session = %id, epoch, "load answered after its caller left"),
    }
}

use agent_client_protocol::v1::schema::{
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome, SessionConfigOption, SessionConfigOptionCategory, SessionNotification,
    SessionUpdate, ToolKind,
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tracing::{debug, error, info, warn};

use super::{Answer, Asks, Pending, Policy, Routes, Sink, Sinks, Stage, Worker, lock};
use crate::acp::event::{self, AcpError, Ask, Event, Permit};
use crate::acp::permission;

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

/// Forwards the request of a Ready `Ask` session to its receiver, or to the shared channel until `adopt` sets one; other requests are answered by rules.
pub(super) fn ask(routes: &Routes, sinks: &Sinks, shared: &UnboundedSender<(String, Event)>, asks: &Asks, request: &RequestPermissionRequest, reply: Answer) -> Result<(), agent_client_protocol::Error> {
    let sid = request.session_id.to_string();
    if lock(routes).get(&sid).map(|r| (r.policy, r.stage)) != Some((Policy::Ask, Stage::Ready)) {
        return reply(answer(routes, request));
    }
    let id = match crate::random_hex::<16>() {
        Ok(id) => id,
        Err(e) => {
            error!(session = %sid, error = %e, "no random id for a permission request; cancelled");
            return reply(cancelled());
        }
    };
    let options: Vec<Permit> = request.options.iter().map(|o| Permit { id: o.option_id.to_string(), name: o.name.clone(), kind: o.kind }).collect();
    lock(asks).insert(id.clone(), Pending { session: sid.clone(), options: options.iter().map(|o| o.id.clone()).collect(), reply });
    info!(session = %sid, %id, tool = %request.tool_call.tool_call_id, options = options.len(), "permission forwarded");
    let event = Event::Permission(Ask { id, tool: event::tool_update(request.tool_call.clone()), options });
    let sinks = lock(sinks);
    match sinks.get(&sid) {
        Some(sink) => sink.send(&sid, event),
        None if shared.send((sid.clone(), event)).is_err() => warn!(session = %sid, "event receiver dropped"),
        None => {}
    }
    Ok(())
}

/// Sends one of the agent's options for a forwarded request of `session`, then runs `record`, both under the asks lock; an answer the connection cannot take is not recorded.
pub(super) fn permit<E>(asks: &Asks, session: &str, id: &str, option: &str, record: impl FnOnce() -> Result<(), E>) -> Result<Result<(), E>, AcpError> {
    let mut asks = lock(asks);
    if !asks.get(id).is_some_and(|p| p.session == session && p.options.iter().any(|o| o == option)) {
        return Err(AcpError::NoPermit(format!("{id} with option {option}")));
    }
    let pending = asks.remove(id).ok_or_else(|| AcpError::NoPermit(id.to_owned()))?;
    let response = RequestPermissionResponse::new(RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option.to_owned())));
    if let Err(e) = (pending.reply)(response) {
        error!(%session, %id, %option, error = %e, "permission answer not sent: the connection is closing");
        return Err(AcpError::Agent(format!("permission answer not sent: {e}")));
    }
    info!(%session, %id, %option, "permission answered by the user");
    Ok(record())
}

pub(super) fn cancelled() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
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

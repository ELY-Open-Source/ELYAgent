use agent_client_protocol::v1::schema::{RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SessionNotification, SessionUpdate};
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::oneshot;
use tracing::{debug, error, info, warn};

use super::{Asks, Pending, Policy, Routes, Sinks, Stage, Via, lock};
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

/// Marks a Ready Worker session ModeLost when the agent reports a mode other than its Worker mode.
pub(super) fn drift(routes: &Routes, n: &SessionNotification) -> Option<String> {
    let sid = n.session_id.to_string();
    let mut map = lock(routes);
    let r = map.get_mut(&sid).filter(|r| r.stage == Stage::Ready)?;
    let w = r.worker.as_ref()?;
    let now = match (&n.update, &w.via) {
        (SessionUpdate::CurrentModeUpdate(u), Via::SessionMode) => u.current_mode_id.to_string(),
        (SessionUpdate::ConfigOptionUpdate(u), Via::Config(id)) => u.config_options.iter().find(|o| o.id.to_string() == *id).and_then(event::current)?,
        _ => return None,
    };
    if now == w.mode {
        return None;
    }
    warn!(session = %sid, expected = %w.mode, current = %now, "worker mode lost; prompts refused");
    r.stage = Stage::ModeLost;
    Some(now)
}

/// How a permission request is answered: by rules now, or by the user later.
pub(super) enum Reply {
    Now(RequestPermissionResponse),
    Later(oneshot::Receiver<RequestPermissionResponse>),
}

/// Forwards the request of a Ready `Ask` session to its receiver, or to the shared channel until `adopt` sets one; other requests are answered by rules.
pub(super) fn ask(routes: &Routes, sinks: &Sinks, shared: &UnboundedSender<(String, Event)>, asks: &Asks, request: &RequestPermissionRequest) -> Reply {
    let sid = request.session_id.to_string();
    if lock(routes).get(&sid).map(|r| (r.policy, r.stage)) != Some((Policy::Ask, Stage::Ready)) {
        return Reply::Now(answer(routes, request));
    }
    let mut bytes = [0u8; 16];
    if let Err(e) = getrandom::fill(&mut bytes) {
        error!(session = %sid, error = %e, "no random id for a permission request; cancelled");
        return Reply::Now(cancelled());
    }
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let options: Vec<Permit> = request.options.iter().map(|o| Permit { id: o.option_id.to_string(), name: o.name.clone(), kind: o.kind }).collect();
    let (reply, rx) = oneshot::channel();
    lock(asks).insert(id.clone(), Pending { session: sid.clone(), options: options.iter().map(|o| o.id.clone()).collect(), reply });
    info!(session = %sid, %id, tool = %request.tool_call.tool_call_id, options = options.len(), "permission forwarded");
    let event = Event::Permission(Ask { id, tool: event::tool_update(request.tool_call.clone()), options });
    let sinks = lock(sinks);
    match sinks.get(&sid) {
        Some(sink) => sink.send(&sid, event),
        None if shared.send((sid.clone(), event)).is_err() => warn!(session = %sid, "event receiver dropped"),
        None => {}
    }
    Reply::Later(rx)
}

pub(super) fn cancelled() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

pub(super) fn answer(routes: &Routes, request: &RequestPermissionRequest) -> RequestPermissionResponse {
    let route = lock(routes).get(&request.session_id.to_string()).map(|r| (r.policy, r.stage));
    match route {
        Some((Policy::Approve, Stage::Ready)) => permission::approve(request),
        Some((policy, stage)) => {
            if policy == Policy::Approve {
                info!(session = %request.session_id, ?stage, "permission before session ready; read-only rules apply");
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

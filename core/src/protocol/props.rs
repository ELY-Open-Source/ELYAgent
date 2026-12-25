use std::collections::BTreeSet;

use proptest::prelude::*;
use proptest::strategy::ValueTree;
use proptest::test_runner::TestRunner;
use serde_json::{Value, json};
use ts_rs::TS;

use super::*;
use crate::store::{Asked, Kind, Turns};

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

/// Keys whose string values pick a variant, so a mutation keeps them.
const TAGS: [&str; 6] = ["method", "kind", "op", "via", "permission", "type"];

/// Valid params for every method and every tagged variant inside them, minimal and with every optional field.
fn corpus() -> Vec<Value> {
    let decl = json!({"id": "a", "name": "A", "detect": "a", "command": ["a", "--acp"], "main": {"mode": "m", "args": ["x"]}, "worker": {"args": ["y"]}});
    let role = json!({"name": "r", "agent": "a", "model": "m", "level": "l"});
    let calls = [
        ("sessions.list", json!({})),
        ("sessions.list", json!({"after": "s"})),
        ("session.create", json!({"dir": "d", "text": "t", "goal": false})),
        ("session.create", json!({"dir": "d", "agent": "a", "workflow": "w", "model": "m", "level": "l", "text": "t", "attach": [{"kind": "image", "mime": "image/png", "data": "AA==", "name": "n"}, {"kind": "image", "mime": "image/png", "data": "AA=="}, {"kind": "file", "path": "p"}], "goal": true, "permission": "ask"})),
        ("session.send", json!({"session": "s", "text": "t"})),
        ("session.send", json!({"session": "s", "text": "t", "attach": [{"kind": "file", "path": "p"}, {"kind": "skill", "name": "n"}]})),
        ("session.stop", json!({"session": "s"})),
        ("session.commands", json!({"session": "s"})),
        ("sessions.list", json!({"after": "s", "lean": true})),
        ("session.delete", json!({"session": "s"})),
        ("session.goal", json!({"session": "s", "on": true})),
        ("session.goal", json!({"session": "s", "on": false, "replace": true, "limit": {"turns": 3, "tokens": 9}})),
        ("session.goal", json!({"session": "s", "on": true, "limit": {}})),
        ("session.config", json!({"session": "s"})),
        ("session.config", json!({"session": "s", "model": "m", "level": "l", "permission": "plan"})),
        ("session.swarm", json!({"session": "s", "workflow": null})),
        ("session.swarm", json!({"session": "s", "workflow": "w"})),
        ("session.permit", json!({"session": "s", "id": "i", "option": "o"})),
        ("session.permit", json!({"session": "s", "id": "i", "option": "accept", "answers": [{"id": "a", "picked": ["x"], "text": "t"}, {"id": "b"}]})),
        ("session.rewind", json!({"session": "s"})),
        ("session.rewind", json!({"session": "s", "turn": 2})),
        ("session.update", json!({"session": "s"})),
        ("session.update", json!({"session": "s", "title": "t", "pinned": true, "archived": false, "seen": 4})),
        ("session.queue", json!({"session": "s", "id": "q", "action": {"kind": "edit", "text": "t"}})),
        ("session.queue", json!({"session": "s", "id": "q", "action": {"kind": "move", "to": 1}})),
        ("session.queue", json!({"session": "s", "id": "q", "action": {"kind": "cancel"}})),
        ("session.queue", json!({"session": "s", "id": "q", "action": {"kind": "send"}})),
        ("session.queue", json!({"session": "s", "id": "q", "action": {"kind": "steer"}})),
        ("session.git", json!({"session": "s", "action": {"kind": "status"}})),
        ("session.git", json!({"session": "s", "action": {"kind": "commit", "message": "m", "branch": "main"}})),
        ("session.git", json!({"session": "s", "action": {"kind": "push", "branch": "main"}})),
        ("session.git", json!({"session": "s", "action": {"kind": "pr", "title": "t", "body": "b", "branch": "main"}})),
        ("dirs.list", json!({})),
        ("dirs.list", json!({"path": "p"})),
        ("thread.read", json!({})),
        ("thread.read", json!({"session": "s", "thread": "main", "after": 1, "before": 9, "unwatch": false})),
        ("followup.ask", json!({"session": "s", "question": "q"})),
        ("followup.ask", json!({"session": "s", "question": "q", "earlier": [{"question": "q", "answer": "a"}]})),
        ("followup.ask", json!({"session": "s", "question": "q", "model": "m", "level": "high"})),
        ("files.tree", json!({"session": "s"})),
        ("files.tree", json!({"session": "s", "path": "p"})),
        ("thread.turns", json!({"session": "s", "thread": "main"})),
        ("thread.turns", json!({"session": "s", "thread": "main", "after": 1})),
        ("files.find", json!({"session": "s", "query": "f"})),
        ("files.read", json!({"session": "s", "path": "p"})),
        ("files.diff", json!({"session": "s"})),
        ("files.diff", json!({"session": "s", "turn": 3})),
        ("agents.list", json!({})),
        ("agents.list", json!({"catalog": "a", "refresh": true})),
        ("agents.update", json!({"op": "add", "decl": decl})),
        ("agents.update", json!({"op": "add", "decl": {"id": "a", "name": "A", "detect": "a", "command": []}})),
        ("agents.update", json!({"op": "remove", "id": "a"})),
        ("agents.update", json!({"op": "enable", "id": "a", "on": true})),
        ("agents.update", json!({"op": "model", "agent": "a", "model": "m", "on": false})),
        ("agents.update", json!({"op": "add_model", "agent": "a", "model": "m"})),
        ("agents.login", json!({"agent": "a", "method": "m"})),
        ("workflows.list", Value::Null),
        ("workflows.save", json!({"workflow": {"name": "w", "roles": [], "prompt": "p", "default": false, "builtin": false}})),
        ("workflows.save", json!({"previous": "v", "workflow": {"name": "w", "roles": [role, {"name": "r", "agent": "a"}], "prompt": "p", "default": true, "builtin": false}, "default_only": true})),
        ("workflows.delete", json!({"name": "w"})),
        ("update.check", Value::Null),
        ("link.get", Value::Null),
        ("link.set", json!({"via": "cloudflare", "url": "u", "code": "c"})),
        ("link.set", json!({"via": "tailscale"})),
        ("link.deploy", Value::Null),
        ("link.deploy.cancel", Value::Null),
        ("mcp.list", Value::Null),
        ("mcp.save", json!({"revision": "", "servers": {"mcpServers": {}}})),
        ("mcp.save", json!({"revision": "0123456789abcdef", "servers": {"mcpServers": {"s": {"command": "c", "args": ["a"], "env": {"K": "v"}, "disabled": true}, "i": {"type": "stdio", "command": "c"}, "h": {"type": "http", "url": "u", "headers": {"H": "v"}}, "e": {"type": "sse", "url": "u"}}}})),
        ("mcp.check", json!({"name": "s", "revision": "0"})),
        ("skills.list", json!({"agent": "claude"})),
        ("skills.list", json!({"agent": "codex", "folder": "f", "after": "p"})),
        ("skills.update", json!({"agent": "claude", "name": "n", "enabled": false})),
        ("automations.list", Value::Null),
        ("automations.save", json!({"name": "n", "prompt": "p", "dir": "/d", "agent": "a", "rule": {"kind": "once", "at": "2026-12-18T09:00"}, "enabled": true})),
        ("automations.save", json!({"id": "i", "name": "n", "prompt": "p", "dir": "/d", "agent": "a", "model": "m", "level": "l", "permission": "ask", "goal": true, "rule": {"kind": "daily", "at": "09:00", "days": [1, 5]}, "enabled": false, "creator": {"kind": "session", "id": "s"}})),
        ("automations.save", json!({"name": "n", "prompt": "p", "dir": "/d", "agent": "a", "rule": {"kind": "every", "minutes": 5}, "enabled": true, "creator": {"kind": "person"}})),
        ("automations.delete", json!({"id": "i"})),
        ("automations.run", json!({"id": "i"})),
    ];
    calls.into_iter().map(|(method, params)| if params.is_null() { json!({"method": method}) } else { json!({"method": method, "params": params}) }).collect()
}

/// The methods the generated TypeScript `Call` type names.
fn ts_methods() -> BTreeSet<String> {
    let decl = Call::decl(&ts_rs::Config::from_env());
    decl.split("\"method\": \"").skip(1).map(|rest| rest.split('"').next().unwrap().to_owned()).collect()
}

/// Replaces each string (outside variant tags), number and flag of `value` by the next generated one of its kind.
fn mutate(value: &mut Value, key: Option<&str>, texts: &[String], numbers: &[u32], flags: &[bool], at: &mut usize) {
    *at += 1;
    match value {
        Value::String(s) if !key.is_some_and(|k| TAGS.contains(&k)) => *s = texts[*at % texts.len()].clone(),
        Value::Number(_) => *value = json!(numbers[*at % numbers.len()]),
        Value::Bool(b) => *b = flags[*at % flags.len()],
        Value::Array(items) => items.iter_mut().for_each(|v| mutate(v, key, texts, numbers, flags, at)),
        Value::Object(map) => map.iter_mut().for_each(|(k, v)| mutate(v, Some(k), texts, numbers, flags, at)),
        _ => {}
    }
}

#[test]
fn i41_the_corpus_parses_and_names_every_method_of_the_ts_call_type() {
    let mut named = BTreeSet::new();
    for (id, request) in corpus().into_iter().enumerate() {
        let mut request = request;
        request["id"] = json!(id);
        let parsed: Request = serde_json::from_value(request.clone()).unwrap_or_else(|e| panic!("{request}: {e}"));
        named.insert(parsed.call.method().to_owned());
    }
    assert_eq!(named, ts_methods());
    assert_eq!(named.len(), 42);
}

proptest! {
    #![proptest_config(config(512))]

    /// I41: every mutated request parses, keeps its method, and its JSON round trip is the identity.
    #[test]
    fn i41_requests_round_trip_through_json(
        pick in any::<prop::sample::Index>(),
        id in any::<u64>(),
        texts in prop::collection::vec(prop_oneof![4 => "\\PC{0,8}", 1 => "[\n\r\t\"\\\\/\\u{0}\\u{7f} ]{0,4}", 1 => Just(String::new())], 1..8),
        numbers in prop::collection::vec(any::<u32>(), 1..8),
        flags in prop::collection::vec(any::<bool>(), 1..8),
    ) {
        let corpus = corpus();
        let mut request = pick.get(&corpus).clone();
        let method = request["method"].as_str().unwrap().to_owned();
        mutate(&mut request, None, &texts, &numbers, &flags, &mut 0);
        request["id"] = json!(id);
        let parsed: Request = serde_json::from_value(request.clone()).map_err(|e| TestCaseError::fail(format!("{request}: {e}")))?;
        prop_assert_eq!(parsed.id, id);
        prop_assert_eq!(parsed.call.method(), method.as_str());
        let text = serde_json::to_string(&parsed).unwrap();
        let again: Request = serde_json::from_str(&text).unwrap();
        prop_assert_eq!(&again, &parsed);
        prop_assert_eq!(serde_json::to_string(&again).unwrap(), text);
        let sent: Value = serde_json::from_str(&serde_json::to_string(&parsed).unwrap()).unwrap();
        prop_assert_eq!(&sent["method"], &json!(method));
    }

    /// I42: a reply over the limit becomes a too_large fail with the same id that fits; a fail over it keeps its id and kind and carries its first 1000 characters and how much was cut, which fits; any other frame, or one within the limit, is sent as is. Limits start where 1000 characters of 6 bytes each fit, as they do in Core's.
    #[test]
    fn i42_encode_keeps_frames_within_the_limit_or_fails_the_reply(id in any::<u64>(), unit in prop::sample::select(vec!["x", "é", "字", "\u{1}"]), len in 0usize..12_000, limit in 6200usize..12_000, reply in any::<bool>()) {
        let text = unit.repeat(len);
        let frame = if reply {
            Frame::Reply { id, reply: Reply::FilesRead(FileText { text: text.clone() }) }
        } else {
            Frame::Fail { id, error: Failure { kind: ErrorKind::Io, message: text.clone() } }
        };
        let whole = serde_json::to_string(&frame).unwrap();
        let sent = encode_frame(&frame, limit).unwrap();
        if whole.len() <= limit {
            prop_assert_eq!(sent, whole);
            return Ok(());
        }
        prop_assert!(sent.len() <= limit, "{} > {limit}", sent.len());
        let fail: Value = serde_json::from_str(&sent).unwrap();
        prop_assert_eq!((&fail["type"], &fail["id"]), (&json!("fail"), &json!(id)));
        if reply {
            prop_assert_eq!(&fail["error"]["kind"], &json!("too_large"));
        } else {
            let cut = format!("{}…[cut {} bytes]", unit.repeat(1000), unit.len() * (len - 1000));
            prop_assert_eq!(&fail["error"], &json!({"kind": "io", "message": cut}));
        }
    }

    /// I42: a page cut by fit_page is the longest run from its end whose events and envelope fit, at least one event, and a thread.read reply of it never exceeds that estimate.
    #[test]
    fn i42_fit_page_keeps_the_longest_fitting_run_and_its_reply_fits(sizes in prop::collection::vec(0usize..300, 0..30), oldest in any::<bool>(), limit in 64usize..3000, id in any::<u64>()) {
        let events: Vec<Event> = sizes.iter().enumerate().map(|(i, n)| Event { seq: i as u64 + 1, at: u64::MAX, kind: Kind::Text { text: "y".repeat(*n) } }).collect();
        let page = fit_page(events.clone(), oldest, limit, crate::server::ENVELOPE).unwrap();
        let cost = |run: &[Event]| crate::server::ENVELOPE + run.iter().map(|e| serde_json::to_vec(e).unwrap().len() + 1).sum::<usize>();
        let n = page.len();
        prop_assert_eq!(n == 0, events.is_empty());
        let run = if oldest { &events[..n] } else { &events[events.len() - n..] };
        prop_assert_eq!(&page[..], run);
        prop_assert!(n <= 1 || cost(run) <= limit);
        if n < events.len() {
            let longer = if oldest { &events[..n + 1] } else { &events[events.len() - n - 1..] };
            prop_assert!(cost(longer) > limit, "{} events fit but {} were kept", n + 1, n);
        }
        let reply = serde_json::to_string(&Frame::Reply { id, reply: Reply::ThreadRead(page.clone()) }).unwrap();
        prop_assert!(reply.len() <= cost(&page), "{} > {}", reply.len(), cost(&page));
    }
}

/// Core's JSON for every request shape and a frame of each type, written for `nsh check` to type-check against the generated types.
#[test]
fn i41_generated_types_accept_core_json() {
    let requests: Vec<Value> = corpus().into_iter().enumerate().map(|(id, mut r)| {
        r["id"] = json!(id);
        serde_json::to_value(serde_json::from_value::<Request>(r).unwrap()).unwrap()
    }).collect();
    let mut runner = TestRunner::deterministic();
    let kinds: Vec<Kind> = (0..64).map(|_| crate::store::props::kind().new_tree(&mut runner).unwrap().current()).collect();
    let tool = json!({"id": "t", "title": "T", "kind": "edit", "status": "failed", "input": {"a": 1}, "output": "o", "content": [{"type": "content", "content": {"type": "text", "text": "x"}}, {"type": "diff", "path": "/p", "oldText": "a", "newText": "b"}]});
    let full: Vec<Kind> = [
        json!({"type": "user", "text": "u", "files": [{"kind": "image", "name": "n", "mime": "image/png", "path": "p", "size": 1}], "turn": 1}),
        json!({"type": "media", "kind": "image", "mime": "image/png", "uri": "u", "name": "n"}),
        { let mut t = tool.clone(); t["type"] = json!("tool"); t },
        json!({"type": "plan", "steps": [{"content": "c", "priority": "high", "status": "pending"}]}),
        json!({"type": "permission", "id": "p", "tool": tool, "options": [{"id": "o", "name": "O", "kind": "allow_once"}], "outcome": {"chosen": "o"}}),
        json!({"type": "user", "text": "u", "turn": 1, "joined": true, "item": "q"}),
        json!({"type": "status", "status": "running", "turn": 1}),
        json!({"type": "error", "message": "m", "kind": "needs_login"}),
    ].into_iter().map(de).collect();
    let events: Vec<Event> = kinds.into_iter().chain(full).enumerate().map(|(i, kind)| Event { seq: i as u64 + 1, at: 1, kind }).collect();
    let types: BTreeSet<String> = events.iter().map(|e| serde_json::to_value(e).unwrap()["type"].as_str().unwrap().to_owned()).collect();
    assert_eq!(types.len(), Event::decl(&ts_rs::Config::from_env()).matches("\"type\": \"").count(), "{types:?}");
    let meta = |extra: Value| -> crate::session::Meta {
        let mut m = json!({"id": "s", "dir": "d", "agent": "a", "title": "t", "status": "waiting", "created": 1, "active": 2});
        m.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value(m).unwrap()
    };
    let full = meta(json!({"model": "m", "level": "l", "acp": "x", "base": "b", "workflow": "w", "workers": [{"role": {"name": "r", "agent": "a", "model": "m", "level": "l"}, "acp": "y"}, {"role": {"name": "s", "agent": "a"}}], "goal": true, "tasks": "TASKS.md", "progress": {"open": 1, "done": 2, "failed": 0}, "limit": {"turns": 2}, "rev": 3, "commands": [{"name": "c", "description": "d", "hint": "h"}], "context": {"used": 1, "size": 2}, "retry_at": 4, "permission": "ask", "permits": ["p"], "queue": [{"id": "q", "text": "t", "files": [{"kind": "image", "name": "n", "mime": "image/png", "path": "p", "size": 1}]}], "pinned": true, "archived": true, "seen": 1, "ended": 2, "attention": "plan", "undoable": 3, "partly": true, "pr": {"number": 1, "state": "draft", "url": "u"}, "automation": "i"}));
    let full_commands = full.commands.clone();
    let lean = meta(json!({"offers": "o"}));
    let one = Box::new(meta(json!({})));
    let catalog = crate::agents::Catalog { models: vec![de(json!({"id": "m", "name": "M"}))], current: Some("m".into()), levels: vec![de(json!({"id": "l", "name": "L"}))] };
    let info = AgentInfo {
        decl: de(json!({"id": "a", "name": "A", "detect": "a", "command": ["a"], "main": {"mode": "m", "args": ["x"]}, "worker": {"args": []}})),
        builtin: true,
        found: Some(de(json!({"id": "a", "path": "/a", "version": {"Ok": "1"}}))),
        enabled: de(json!({"on": true, "models": ["m"], "manual": ["n"]})),
        checks: Some(de(json!({"stream": {"result": "pass"}, "resume": {"result": "fail", "detail": "d"}}))),
        fit: de(json!("worker")),
        checking: true,
        caps: Some(de(json!({"resume": true, "fork": true, "image": true, "resource": true, "modes": [{"id": "m", "name": "M"}], "auth": [{"id": "x", "name": "X", "terminal": {"args": ["l"], "env": {"K": "V"}}}, {"id": "y", "name": "Y"}]}))),
        login: true,
        catalog: Some(catalog.clone()),
    };
    let bare = AgentInfo { decl: de(json!({"id": "b", "name": "B", "detect": "b", "command": ["b"]})), builtin: false, found: Some(de(json!({"id": "b", "path": "/b", "version": {"Err": "e"}}))), enabled: de(json!({"on": false})), checks: None, fit: de(json!("unusable")), checking: false, caps: None, login: false, catalog: None };
    let workflow: Workflow = de(json!({"name": "w", "roles": [{"name": "r", "agent": "a", "model": "m", "level": "l"}], "prompt": "p", "default": true, "builtin": false}));
    let automation = AutomationEntry { automation: de(json!({"id": "i", "name": "n", "prompt": "p", "dir": "/d", "agent": "a", "rule": {"kind": "every", "minutes": 5}, "enabled": true})), next: Some(1), later: None, error: None };
    let mut frames = vec![
        Frame::Hello { version: VERSION, halted: Some("h".into()), deploy: Some(DeployState::Running { started: 1, step: DeployStep::Login }), skipped: vec![crate::session::Skipped { id: "s".into(), reason: "r".into() }], skipped_more: 1 },
        Frame::Fail { id: 0, error: Failure { kind: ErrorKind::BadRequest, message: "m".into() } },
        Frame::Session { id: "s".into(), session: Some(Box::new(full.clone())) },
        Frame::Session { id: "s".into(), session: None },
        Frame::Events { session: "s".into(), thread: "main".into(), events: events.clone() },
        Frame::Automations { automations: vec![automation.clone()] },
        Frame::Halted { halted: Some("h".into()) },
        Frame::Halted { halted: None },
        Frame::Deploy { deploy: Some(DeployState::Running { started: 1, step: DeployStep::Pair }) },
        Frame::Deploy { deploy: Some(DeployState::Done { started: 1, url: "u".into(), code: "c".into(), expires: 1 }) },
        Frame::Deploy { deploy: Some(DeployState::Failed { started: 1, message: "m".into() }) },
        Frame::Deploy { deploy: None },
    ];
    frames.extend(events[..2].iter().map(|e| Frame::Event { session: "s".into(), thread: "main".into(), event: e.clone() }));
    let replies = [
        Reply::SessionsList(Sessions { sessions: vec![meta(json!({})), full.clone(), lean], more: true }),
        Reply::SessionCreate(Box::new(full)),
        Reply::SessionSend,
        Reply::SessionStop,
        Reply::SessionDelete,
        Reply::SessionGoal(one.clone()),
        Reply::SessionConfig(one.clone()),
        Reply::SessionSwarm(one.clone()),
        Reply::SessionPermit(one.clone()),
        Reply::SessionRewind,
        Reply::SessionQueue(one.clone()),
        Reply::SessionUpdate(one),
        Reply::SessionGit(None),
        Reply::SessionGit(Some(GitState { branch: Some("b".into()), upstream: None, ahead: 1, changed: 2, pr: Some(Pr { number: 1, state: PrState::Merged, url: "u".into() }), pr_error: None })),
        Reply::SessionCommands(crate::protocol::Offered { offers: "o".into(), commands: full_commands }),
        Reply::DirsList(Dirs { path: "p".into(), parent: None, dirs: vec![Dir { name: "n".into(), path: "p".into() }], unlisted: Some(ErrorKind::TooLarge) }),
        Reply::ThreadRead(events[..2].to_vec()),
        Reply::ThreadTurns(Turns { turns: vec![Asked { seq: 1, at: 2, turn: Some(1), text: "t".into() }, Asked { seq: 3, at: 4, turn: None, text: String::new() }], more: true }),
        Reply::FollowupAsk(Answer { text: "t".into(), tokens: None }),
        Reply::FollowupAsk(Answer { text: "t".into(), tokens: Some(3) }),
        Reply::FilesTree(vec![FileEntry { path: "p".into(), dir: true, changed: false }]),
        Reply::FilesFind(FileMatches { entries: vec![FileEntry { path: "p/f".into(), dir: false, changed: true }], truncated: false }),
        Reply::FilesRead(FileText { text: "t".into() }),
        Reply::FilesDiff(FileText { text: "d".into() }),
        Reply::AgentsList(Agents { agents: vec![info.clone(), bare], catalog: Some(catalog) }),
        Reply::AgentsUpdate,
        Reply::AgentsLogin(Agents { agents: vec![info], catalog: None }),
        Reply::WorkflowsList(vec![workflow]),
        Reply::WorkflowsSave,
        Reply::WorkflowsDelete,
        Reply::UpdateCheck(Release { current: "0.1.2".into(), latest: "0.1.3".into(), url: "u".into(), newer: true }),
        Reply::LinkGet(Link { via: Some(LinkVia::Tailscale { login: "l".into() }), online: true, revoked: false, expired: false }),
        Reply::LinkGet(Link { via: Some(LinkVia::Cloudflare { url: "u".into() }), online: false, revoked: true, expired: true }),
        Reply::LinkGet(Link { via: None, online: false, revoked: false, expired: false }),
        Reply::LinkSet { login: None, id: Some("i".into()) },
        Reply::LinkSet { login: Some("l".into()), id: None },
        Reply::LinkDeploy,
        Reply::LinkDeployCancel,
        Reply::McpList(McpList { servers: vec![McpEntry { name: "n".into(), server: McpServer { kind: Some(McpKind::Http), url: Some("u".into()), ..McpServer::default() }, missing: vec!["V".into()] }], revision: "r".into() }),
        Reply::McpSave(McpList { servers: Vec::new(), revision: "r".into() }),
        Reply::McpCheck(McpTools { tools: vec!["t".into()] }),
        Reply::SkillsList(SkillPage {
            skills: vec![
                SkillEntry { name: "n".into(), description: "d".into(), path: "p".into(), folder: Some("f".into()), enabled: false, problem: None },
                SkillEntry { name: "b".into(), description: String::new(), path: "q".into(), folder: None, enabled: true, problem: Some("why".into()) },
            ],
            more: true,
        }),
        Reply::SkillsUpdate,
        Reply::AutomationsList(vec![automation.clone()]),
        Reply::AutomationsSave(AutomationEntry { next: None, error: Some("e".into()), ..automation.clone() }),
        Reply::AutomationsDelete,
        Reply::AutomationsRun(Box::new(meta(json!({"automation": "i"})))),
    ];
    let methods: BTreeSet<String> = replies.iter().map(|r| serde_json::to_value(r).unwrap()["method"].as_str().unwrap().to_owned()).collect();
    assert_eq!(methods.len(), Reply::decl(&ts_rs::Config::from_env()).matches("\"method\": \"").count(), "{methods:?}");
    frames.extend(replies.into_iter().enumerate().map(|(id, reply)| Frame::Reply { id: id as u64, reply }));
    let frames: Vec<Value> = frames.iter().map(|f| serde_json::to_value(f).unwrap()).collect();
    let ts = format!(
        "// Written by `cargo test` (core/src/protocol/props.rs): Core's JSON for every request shape and each frame type; `nsh check` type-checks it against the generated types.\nimport type {{ Frame }} from \"./Frame\";\nimport type {{ Request }} from \"./Request\";\n\nexport const requests: Request[] = {};\n\nexport const frames: Frame[] = {};\n",
        serde_json::to_string_pretty(&requests).unwrap(),
        serde_json::to_string_pretty(&frames).unwrap()
    );
    let path = std::path::Path::new(env!("TS_RS_EXPORT_DIR")).join("samples.ts");
    match std::fs::read_to_string(&path) {
        Ok(old) if old == ts => {}
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => panic!("read {}: {e}", path.display()),
        _ => std::fs::write(&path, ts).unwrap(),
    }
}

fn de<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}


use agent_client_protocol::ErrorCode;
use proptest::collection::vec;
use proptest::option;
use proptest::prelude::*;
use proptest::sample::select;
use serde_json::{Value, json};

use super::*;

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

fn text() -> impl Strategy<Value = String> {
    prop_oneof!["[ -~]{0,10}", any::<String>().prop_map(|s| s.chars().take(6).collect())]
}

/// What a content block becomes in an agent's message or thought.
#[derive(Debug, Clone)]
enum Out {
    Text(String),
    Media(Media),
}

/// Content blocks as ACP sends them, each with the event part I37 says it becomes.
fn block() -> impl Strategy<Value = (Value, Out)> {
    let mime = || option::of(select(vec!["image/png", "text/plain", "application/pdf"]));
    let media = |kind: &str, mime: Option<&str>, uri: Option<String>, name: Option<String>| Out::Media(Media { kind: kind.into(), mime: mime.map(str::to_owned), uri, name });
    prop_oneof![
        3 => text().prop_map(|t| (json!({"type": "text", "text": t}), Out::Text(t))),
        1 => (select(vec!["image/png", "image/jpeg"]), option::of(text())).prop_map(move |(m, uri)| {
            let mut v = json!({"type": "image", "data": "aGk=", "mimeType": m});
            if let Some(u) = &uri {
                v["uri"] = json!(u);
            }
            (v, media("image", Some(m), uri, None))
        }),
        1 => select(vec!["audio/wav", "audio/mpeg"]).prop_map(move |m| (json!({"type": "audio", "data": "aGk=", "mimeType": m}), media("audio", Some(m), None, None))),
        1 => (text(), text(), mime()).prop_map(move |(name, uri, m)| {
            let mut v = json!({"type": "resource_link", "name": name, "uri": uri});
            if let Some(m) = m {
                v["mimeType"] = json!(m);
            }
            (v, media("resource_link", m, Some(uri), Some(name)))
        }),
        1 => (text(), any::<bool>(), mime()).prop_map(move |(uri, blob, m)| {
            let mut resource = if blob { json!({"uri": uri, "blob": "aGk="}) } else { json!({"uri": uri, "text": "body"}) };
            if let Some(m) = m {
                resource["mimeType"] = json!(m);
            }
            (json!({"type": "resource", "resource": resource}), media("resource", m, Some(uri), None))
        }),
    ]
}

fn kind() -> impl Strategy<Value = (&'static str, ToolKind)> {
    select(vec![
        ("read", ToolKind::Read),
        ("edit", ToolKind::Edit),
        ("delete", ToolKind::Delete),
        ("move", ToolKind::Move),
        ("search", ToolKind::Search),
        ("execute", ToolKind::Execute),
        ("think", ToolKind::Think),
        ("fetch", ToolKind::Fetch),
        ("switch_mode", ToolKind::SwitchMode),
        ("other", ToolKind::Other),
    ])
}

fn status() -> impl Strategy<Value = (&'static str, ToolCallStatus)> {
    select(vec![("pending", ToolCallStatus::Pending), ("in_progress", ToolCallStatus::InProgress), ("completed", ToolCallStatus::Completed), ("failed", ToolCallStatus::Failed)])
}

fn raw() -> impl Strategy<Value = Option<Value>> {
    option::of(prop_oneof![text().prop_map(|t| json!({"command": t})), any::<i64>().prop_map(|n| json!([n, null, "x"]))])
}

/// The expected tool event; `kind` and `status` of a new call are only required to be present when the agent left them out.
#[derive(Debug, Clone)]
struct ToolOut {
    tool: Tool,
    new: bool,
}

/// One session update as ACP sends it and what I37 says map gives: an event, or None for a listed drop.
#[derive(Debug, Clone)]
enum Want {
    Event(Event),
    Tool(ToolOut),
    Drop,
}

fn update() -> impl Strategy<Value = (Value, Want)> {
    let chunk = (select(vec!["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"]), block()).prop_map(|(tag, (content, out))| {
        let want = match (tag, out) {
            ("user_message_chunk", _) => Want::Drop,
            ("agent_message_chunk", Out::Text(t)) => Want::Event(Event::Text(t)),
            (_, Out::Text(t)) => Want::Event(Event::Thought(t)),
            (_, Out::Media(m)) => Want::Event(Event::Media(m)),
        };
        (json!({"sessionUpdate": tag, "content": content}), want)
    });
    let call = (text(), text(), option::of(kind()), option::of(status()), raw(), raw()).prop_map(|(id, title, kind, status, input, output)| {
        let mut v = json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": title});
        if let Some((k, _)) = kind {
            v["kind"] = json!(k);
        }
        if let Some((s, _)) = status {
            v["status"] = json!(s);
        }
        if let Some(i) = &input {
            v["rawInput"] = i.clone();
        }
        if let Some(o) = &output {
            v["rawOutput"] = o.clone();
        }
        let tool = Tool { id, title: Some(title), kind: kind.map(|k| k.1), status: status.map(|s| s.1), input, output, content: Some(Vec::new()), terminal: None, exit: None, parent: None };
        (v, Want::Tool(ToolOut { tool, new: true }))
    });
    let update = (text(), option::of(text()), option::of(kind()), option::of(status()), raw(), raw()).prop_map(|(id, title, kind, status, input, output)| {
        let mut v = json!({"sessionUpdate": "tool_call_update", "toolCallId": id});
        if let Some(t) = &title {
            v["title"] = json!(t);
        }
        if let Some((k, _)) = kind {
            v["kind"] = json!(k);
        }
        if let Some((s, _)) = status {
            v["status"] = json!(s);
        }
        if let Some(i) = &input {
            v["rawInput"] = i.clone();
        }
        if let Some(o) = &output {
            v["rawOutput"] = o.clone();
        }
        let tool = Tool { id, title, kind: kind.map(|k| k.1), status: status.map(|s| s.1), input, output, content: None, terminal: None, exit: None, parent: None };
        if (&tool.title, tool.kind, tool.status, &tool.input, &tool.output) == (&None, None, None, &None, &None) {
            return (v, Want::Drop);
        }
        (v, Want::Tool(ToolOut { tool, new: false }))
    });
    let priority = select(vec![("high", PlanEntryPriority::High), ("medium", PlanEntryPriority::Medium), ("low", PlanEntryPriority::Low)]);
    let entry_status = select(vec![("pending", PlanEntryStatus::Pending), ("in_progress", PlanEntryStatus::InProgress), ("completed", PlanEntryStatus::Completed)]);
    let plan = vec((text(), priority, entry_status), 0..4).prop_map(|entries| {
        let wire: Vec<Value> = entries.iter().map(|(c, p, s)| json!({"content": c, "priority": p.0, "status": s.0})).collect();
        let steps = entries.into_iter().map(|(content, p, s)| Step { content, priority: p.1, status: s.1 }).collect();
        (json!({"sessionUpdate": "plan", "entries": wire}), Want::Event(Event::Plan(steps)))
    });
    let price = option::of((prop_oneof![0.0..1e6f64, 1e15..1e300f64, -1e3..-1e-3f64], select(vec!["USD", "credits", "", "sixteen-letters!", "seventeen-letters", "a\nb", "円", "円円円円円円円円円円円円円円円円", "円円円円円円円円円円円円円円円円円"])));
    let usage = (any::<u64>(), any::<u64>(), price).prop_map(|(used, size, price)| {
        let mut wire = json!({"sessionUpdate": "usage_update", "used": used, "size": size});
        if let Some((amount, unit)) = price {
            wire["cost"] = json!({"amount": amount, "currency": unit});
        }
        let cost = price.filter(|(amount, unit)| *amount >= 0.0 && (1..=16).contains(&unit.chars().count()) && !unit.contains('\n')).map(|(a, u)| (a, u.to_owned()));
        (wire, Want::Event(Event::Usage { used, size, cost }))
    });
    let commands = vec((text(), text(), option::of(text())), 0..4).prop_map(|cs| {
        let wire: Vec<Value> = cs
            .iter()
            .map(|(name, description, hint)| match hint {
                Some(h) => json!({"name": name, "description": description, "input": {"hint": h}}),
                None => json!({"name": name, "description": description}),
            })
            .collect();
        let want = cs.into_iter().map(|(name, description, hint)| Command { name, description, hint }).collect();
        (json!({"sessionUpdate": "available_commands_update", "availableCommands": wire}), Want::Event(Event::Commands(want)))
    });
    let options = vec((select(vec!["model", "mode", "thought_level"]), text()), 0..3).prop_map(|os| {
        let wire: Vec<Value> = os
            .iter()
            .map(|(category, id)| json!({"id": id, "name": id, "category": category, "type": "select", "currentValue": "a", "options": [{"value": "a", "name": "A"}]}))
            .collect();
        let parsed: Vec<SessionConfigOption> = serde_json::from_value(Value::Array(wire.clone())).unwrap();
        (json!({"sessionUpdate": "config_option_update", "configOptions": wire}), Want::Event(Event::Config(parsed)))
    });
    let mode = text().prop_map(|m| (json!({"sessionUpdate": "current_mode_update", "currentModeId": m}), Want::Drop));
    let info = option::of(text()).prop_map(|t| (json!({"sessionUpdate": "session_info_update", "title": t}), Want::Drop));
    prop_oneof![4 => chunk, 2 => call, 2 => update, 1 => plan, 1 => usage, 1 => commands, 1 => options, 1 => mode, 1 => info]
}

/// ACP error codes Core meets, the login one first.
fn code() -> impl Strategy<Value = ErrorCode> {
    select(vec![ErrorCode::AUTH_REQUIRED, ErrorCode::INTERNAL_ERROR, ErrorCode::INVALID_PARAMS, ErrorCode::INVALID_REQUEST, ErrorCode::from(-32099)])
}

fn words() -> impl Strategy<Value = String> {
    prop_oneof![2 => text(), 1 => select(LOGIN_MESSAGES.to_vec()).prop_map(|m| format!("error: {m} first")), 1 => Just("Please log".to_owned()), 1 => select(LIMIT_MESSAGES.to_vec()).prop_map(|m| m.to_uppercase()), 1 => Just("rate limited".to_owned())]
}

proptest! {
    #![proptest_config(config(32))]

    /// T206: calls end as they would with every update kept, and an update is dropped exactly when it carries nothing but its id; every one of the 256 sets of fields appears in each case, so each single field, an empty content list among them, is shown to keep one.
    #[test]
    fn only_updates_that_say_nothing_are_dropped(sets in Just((0..=u8::MAX).collect::<Vec<u8>>()).prop_shuffle(), ids in vec(0u8..60, 256)) {
        let updates: Vec<(u8, u8)> = ids.into_iter().zip(sets).collect();
        let wire: Vec<Value> = updates.iter().map(|(id, set)| {
            let mut v = json!({"sessionUpdate": "tool_call_update", "toolCallId": format!("t{id}")});
            let mut extra = serde_json::Map::new();
            let fields = [("title", json!("T")), ("kind", json!("read")), ("status", json!("completed")), ("rawInput", json!({"a": 1})), ("rawOutput", json!("")), ("content", json!([])), ("terminal_output_delta", json!({"terminal_id": "x", "data": "out"})), ("terminal_exit", json!({"terminal_id": "x", "exit_code": 0}))];
            for (i, (key, value)) in fields.into_iter().enumerate() {
                if set & (1 << i) != 0 && i < 6 {
                    v[key] = value;
                } else if set & (1 << i) != 0 {
                    extra.insert(key.to_owned(), value);
                }
            }
            if !extra.is_empty() {
                v["_meta"] = Value::Object(extra);
            }
            v
        }).collect();
        let parsed: Vec<SessionUpdate> = serde_json::from_value(Value::Array(wire)).unwrap();
        let every: Vec<Tool> = parsed.iter().map(|u| if let SessionUpdate::ToolCallUpdate(u) = u { crate::acp::event::tool_update(u.clone()) } else { unreachable!() }).collect();
        let kept: Vec<Tool> = parsed.into_iter().filter_map(map).map(|e| if let Event::Tool(t) = e { t } else { unreachable!() }).collect();
        let fold = |tools: &[Tool]| {
            let mut calls = std::collections::BTreeMap::<String, (Value, Vec<String>)>::new();
            for t in tools {
                let v = serde_json::to_value(t).unwrap();
                let set = v.as_object().unwrap();
                let call = calls.entry(t.id.clone()).or_insert_with(|| (json!({}), Vec::new()));
                call.1.extend(t.terminal.clone());
                call.0.as_object_mut().unwrap().extend(set.clone());
            }
            calls.retain(|_, (fields, _)| fields.as_object().unwrap().len() > 1);
            calls
        };
        prop_assert_eq!(fold(&kept), fold(&every));
        prop_assert_eq!(kept.len(), updates.iter().filter(|(_, set)| *set != 0).count());
    }
}

proptest! {
    #![proptest_config(config(2048))]

    /// I37: every update ACP sends maps to the one event its kind names, with ids, text, media pointers, plan, usage (a cost only when its amount is finite and non-negative and its unit 1–16 characters without control characters), commands and options kept; replayed user text, mode updates and session info are the listed drops.
    #[test]
    fn i37_each_update_maps_to_its_event_or_a_listed_drop((wire, want) in update()) {
        let parsed: SessionUpdate = serde_json::from_value(wire.clone()).map_err(|e| TestCaseError::fail(format!("{wire}: {e}")))?;
        let got = map(parsed);
        match want {
            Want::Drop => prop_assert_eq!(got, None, "{} is a listed drop", wire),
            Want::Event(e) => prop_assert_eq!(got, Some(e), "{}", wire),
            Want::Tool(ToolOut { tool, new }) => {
                let Some(Event::Tool(t)) = got else { return Err(TestCaseError::fail(format!("{wire} gave {got:?}"))) };
                prop_assert_eq!((&t.id, &t.title, &t.input, &t.output, &t.content), (&tool.id, &tool.title, &tool.input, &tool.output, &tool.content), "{}", wire);
                if new {
                    prop_assert!(t.kind.is_some() && t.status.is_some(), "a new call always has a kind and status: {:?}", t);
                    prop_assert!(tool.kind.is_none_or(|k| t.kind == Some(k)) && tool.status.is_none_or(|s| t.status == Some(s)), "{} gave {:?}", wire, t);
                } else {
                    prop_assert_eq!((t.kind, t.status), (tool.kind, tool.status), "{}", wire);
                }
            }
        }
    }

    /// I37: an ACP error is a login error exactly when its code is AUTH_REQUIRED, or its message or data names a login message and no usage limit; a limit phrase in any case otherwise makes it a usage limit stamped on arrival; the text keeps both.
    #[test]
    fn i37_login_errors_are_recognized_from_the_code_the_message_or_the_data(code in code(), message in words(), data in option::of(prop_oneof![words().prop_map(Value::from), words().prop_map(|w| json!({"error": {"detail": w}}))])) {
        let text = match &data {
            Some(d) => format!("{message}: {d}"),
            None => message.clone(),
        };
        let auth = code == ErrorCode::AUTH_REQUIRED;
        let limit = !auth && LIMIT_MESSAGES.iter().any(|m| text.to_lowercase().contains(m));
        let login = auth || !limit && LOGIN_MESSAGES.iter().any(|m| message.contains(m) || data.as_ref().is_some_and(|d| d.to_string().contains(m)));
        let before = jiff::Timestamp::now();
        let got = AcpError::from_acp(agent_client_protocol::Error::new(code, message.clone()).data(data.clone()));
        match got {
            AcpError::Limited { message: m, at } => prop_assert!(limit && m == text && at >= before && at <= jiff::Timestamp::now(), "{}", m),
            got => prop_assert_eq!(got, if login { AcpError::NeedsLogin(text) } else { prop_assert!(!limit); AcpError::Agent(text) }),
        }
    }
}

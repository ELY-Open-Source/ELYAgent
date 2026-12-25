use super::*;
use crate::store::Kind;

#[test]
fn hello_type_carries_the_version() {
    let decl = Frame::decl(&ts_rs::Config::from_env());
    assert!(decl.contains(&format!("\"type\": \"hello\", version: {VERSION}, ")), "{decl}");
    assert_eq!(serde_json::to_value(Frame::Hello { version: VERSION, halted: None, deploy: None, skipped: Vec::new(), skipped_more: 0 }).unwrap(), serde_json::json!({"type": "hello", "version": VERSION}));
    assert_eq!(serde_json::to_value(Frame::Hello { version: VERSION, halted: Some("x".into()), deploy: None, skipped: Vec::new(), skipped_more: 0 }).unwrap(), serde_json::json!({"type": "hello", "version": VERSION, "halted": "x"}));
    let skipped = Frame::Hello { version: VERSION, halted: None, deploy: None, skipped: vec![crate::session::Skipped { id: "s".into(), reason: "r".into() }], skipped_more: 2 };
    assert_eq!(serde_json::to_value(skipped).unwrap(), serde_json::json!({"type": "hello", "version": VERSION, "skipped": [{"id": "s", "reason": "r"}], "skipped_more": 2}));
    assert!(decl.contains("skipped?: ") && decl.contains("skipped_more?: "), "{decl}");
}

#[test]
fn requests_without_params_parse_with_or_without_the_key() {
    for text in [r#"{"id":3,"method":"workflows.list"}"#, r#"{"id":3,"method":"workflows.list","params":null}"#] {
        assert_eq!(serde_json::from_str::<Request>(text).unwrap(), Request { id: 3, call: Call::WorkflowsList });
    }
    let first: Request = serde_json::from_str(r#"{"id":3,"method":"sessions.list","params":{}}"#).unwrap();
    assert_eq!(first.call, Call::SessionsList(SessionsPage { after: None, lean: false }));
    let next: Request = serde_json::from_str(r#"{"id":3,"method":"sessions.list","params":{"after":"s1"}}"#).unwrap();
    assert_eq!(next.call, Call::SessionsList(SessionsPage { after: Some("s1".into()), lean: false }));
    let call: Request = serde_json::from_str(r#"{"id":4,"method":"agents.update","params":{"op":"enable","id":"claude","on":true}}"#).unwrap();
    assert_eq!(call.call, Call::AgentsUpdate(AgentChange::Enable { id: "claude".into(), on: true }));
    assert_eq!(call.call.method(), "agents.update");
}

#[test]
fn fit_caps_a_page_by_bytes_and_cuts_each_event_to_a_line() {
    let big = |seq, kib: usize| Event { seq, at: 0, kind: Kind::Text { text: "x".repeat(kib * 1024) } };
    let seqs = |events: Vec<Event>| events.iter().map(|e| e.seq).collect::<Vec<_>>();
    let page = || (1..=6).map(|seq| big(seq, 1536)).collect::<Vec<_>>();
    let (cap, env) = (crate::server::PAGE_BYTES, crate::server::ENVELOPE);
    assert_eq!(seqs(fit_page(page(), true, cap, env).unwrap()), [1, 2, 3], "each is cut to a whole line, so three and the envelope fill the page");
    assert_eq!(seqs(fit_page(page(), false, cap, env).unwrap()), [4, 5, 6]);
    let one = fit_page(vec![big(7, 20 * 1024)], true, cap, env).unwrap();
    assert_eq!(seqs(one.clone()), [7]);
    assert!(serde_json::to_vec(&one[0]).unwrap().len() < crate::store::EVENT_BYTES);
    assert_eq!(seqs(fit_page((1..=200).map(|seq| big(seq, 0)).collect(), true, cap, env).unwrap()).len(), 200);
}

/// I87: an old line of 4,193,900 bytes, nearly all of them an id that cannot be cut, is still read, and its reply fits the frame.
#[test]
fn an_old_line_that_fills_a_page_is_still_read() {
    let line = |len: usize| Event { seq: 1, at: 1, kind: Kind::Permission { id: "p".repeat(len), tool: None, options: Vec::new(), questions: Vec::new(), answers: Vec::new(), outcome: None } };
    let bare = serde_json::to_vec(&line(0)).unwrap().len();
    let old = line(4_193_900 - bare);
    assert_eq!(serde_json::to_vec(&old).unwrap().len(), 4_193_900);
    let page = fit_page(vec![old.clone()], false, crate::server::PAGE_BYTES, crate::server::ENVELOPE).unwrap();
    assert!(page == [old], "the line was changed");
    let reply = Frame::Reply { id: u64::MAX, reply: Reply::ThreadRead(page) };
    assert!(serde_json::to_vec(&reply).unwrap().len() <= crate::server::PAGE_BYTES);
}

#[test]
fn encode_turns_an_oversized_reply_into_too_large() {
    let entries: Vec<FileEntry> = (0..60_000)
        .map(|i| FileEntry { path: format!("dir/sub/{i:06}/{}", "a".repeat(64)), dir: false, changed: false })
        .collect();
    let frame = Frame::Reply { id: 9, reply: Reply::FilesTree(entries) };
    let encoded = encode_frame(&frame, crate::server::PAGE_BYTES).unwrap();
    assert!(encoded.len() <= crate::server::PAGE_BYTES, "encoded fail must fit in the frame limit");
    let parsed: serde_json::Value = serde_json::from_str(&encoded).unwrap();
    assert_eq!((&parsed["type"], &parsed["id"], &parsed["error"]["kind"]), (&serde_json::json!("fail"), &serde_json::json!(9), &serde_json::json!("too_large")));
}

/// I98: a failure that quotes a huge id fits the frame: its message is cut, its id and kind stay.
#[test]
fn a_huge_failure_is_cut_to_the_frame() {
    for quoted in ["x", "\u{1}", "\u{1f600}"] {
        let message = format!("unknown agent {}", quoted.repeat(5 << 20));
        let frame = Frame::Fail { id: 9, error: Failure { kind: ErrorKind::UnknownAgent, message: message.clone() } };
        let encoded = encode_frame(&frame, crate::server::PAGE_BYTES).unwrap();
        assert!(encoded.len() <= crate::server::PAGE_BYTES, "{} bytes", encoded.len());
        let sent: serde_json::Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!((&sent["type"], &sent["id"], &sent["error"]["kind"]), (&serde_json::json!("fail"), &serde_json::json!(9), &serde_json::json!("unknown_agent")));
        let cut = sent["error"]["message"].as_str().unwrap();
        let (kept, note) = cut.split_once('…').unwrap();
        assert!(message.starts_with(kept) && kept.starts_with("unknown agent ") && note.starts_with("[cut "), "{cut}");
    }
}

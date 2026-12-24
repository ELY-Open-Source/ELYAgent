//! I77: `ely mcp` against every shape of a JSON-RPC message, and what its log keeps of a failed call.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Map, Value, json};

fn mcp(home: &Path) -> Child {
    let log = fs::File::create(home.join("mcp.log")).unwrap();
    Command::new(env!("CARGO_BIN_EXE_ely")).arg("mcp").env("HOME", home).env("USERPROFILE", home).env("ELY_SESSION", "0".repeat(32)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log).spawn().unwrap()
}

/// The lines `ely mcp` writes, as they come; ends with its stdout.
fn answers(child: &mut Child) -> Receiver<Value> {
    let (out, (tx, rx)) = (BufReader::new(child.stdout.take().unwrap()), channel());
    std::thread::spawn(move || {
        for line in out.lines() {
            let _ = tx.send(serde_json::from_str(&line.unwrap()).unwrap());
        }
    });
    rx
}

/// The next answer; fails with what the process logged when none comes within 30 s.
fn next(answers: &Receiver<Value>, child: &mut Child, home: &Path, to: &Value) -> Value {
    answers.recv_timeout(Duration::from_secs(30)).unwrap_or_else(|e| {
        child.kill().ok();
        panic!("no answer to {to}: {e}, {}: {}", child.wait().unwrap(), fs::read_to_string(home.join("mcp.log")).unwrap())
    })
}

/// The answer the rule gives `message`: its id, and the error code or None for a result; no answer to a notification.
fn want(message: &Value) -> Option<(Value, Option<i64>)> {
    let field = |name: &str| message.as_object().and_then(|m| m.get(name));
    let id = field("id");
    if id.is_some_and(|i| !(i.is_string() || i.is_i64() || i.is_u64())) {
        return Some((Value::Null, Some(-32600)));
    }
    let shown = id.cloned().unwrap_or(Value::Null);
    if field("jsonrpc") != Some(&json!("2.0")) || !field("method").is_some_and(Value::is_string) || field("params").is_some_and(|p| !p.is_object()) {
        return Some((shown, Some(-32600)));
    }
    id.map(|id| (id.clone(), (field("method") != Some(&json!("ping"))).then_some(-32601)))
}

fn same(got: &Value, want: &(Value, Option<i64>)) -> bool {
    let end = match want.1 {
        None => got["result"] == json!({}) && got.get("error").is_none(),
        Some(code) => got["error"]["code"] == code && got.get("result").is_none(),
    };
    got["jsonrpc"] == "2.0" && got.get("id") == Some(&want.0) && end
}

/// I77 (B618), exhaustive over the presence and JSON type of jsonrpc, id, method and params, then a message of each other JSON type, each alone and in a batch: a message that is not an object with jsonrpc the string "2.0", a string method, object params if any and an integer or string id if any gets -32600; every answer has an id, null where the message has none or a bad one; a notification gets nothing, and a batch gets the answers of its messages.
#[test]
fn i77_every_message_shape_gets_its_answer() {
    let field = |values: &[Value]| std::iter::once(None).chain(values.iter().cloned().map(Some)).collect::<Vec<_>>();
    let versions = field(&[json!("2.0"), json!("1.0"), json!(2.0), json!({"2.0": null}), json!(["2.0"]), json!(true), Value::Null]);
    let ids = field(&[json!(1), json!(-1), json!(u64::MAX), json!("a"), json!(""), json!(1.5), Value::Null, json!([]), json!({}), json!(true)]);
    let methods = field(&[json!("ping"), json!("nope"), json!(1), Value::Null, json!(["ping"]), json!({"ping": 1}), json!(true)]);
    let params = field(&[json!({}), json!({"a": 1}), json!([]), Value::Null, json!("x"), json!(1), json!(true), json!(false)]);
    let mut messages = vec![json!("ping"), json!("2.0"), json!(1), json!(true), Value::Null, json!([])];
    for v in &versions {
        for i in &ids {
            for m in &methods {
                for p in &params {
                    let fields = [("jsonrpc", v), ("id", i), ("method", m), ("params", p)];
                    messages.push(Value::Object(fields.into_iter().filter_map(|(k, v)| v.clone().map(|v| (k.to_owned(), v))).collect::<Map<_, _>>()));
                }
            }
        }
    }
    let mut lines: Vec<(Value, Value)> = Vec::new();
    for message in &messages {
        lines.extend(want(message).map(|_| (message.clone(), json!([message]))));
        if want(message).is_none() {
            lines.push((message.clone(), Value::Null));
        }
    }
    // Batches of 1 to 5, stepping through the messages out of order so kinds mix.
    let (mut at, mut batched) = (0, BTreeSet::new());
    for n in 0..messages.len() {
        let batch: Vec<Value> = (0..1 + n % 5).map(|_| { at = (at + 577) % messages.len(); batched.insert(at); messages[at].clone() }).collect();
        lines.push((Value::Array(batch.clone()), Value::Array(batch)));
    }
    assert_eq!(batched.len(), messages.len(), "messages in no batch");
    let root = common::workdir("rpc-shapes");
    let mut child = mcp(&root);
    let (mut stdin, got) = (child.stdin.take().unwrap(), answers(&mut child));
    let sent: String = lines.iter().map(|(line, _)| format!("{line}\n")).collect();
    let feed = std::thread::spawn(move || stdin.write_all(sent.as_bytes()).unwrap());
    let (mut answered, mut quiet, mut quiet_batches) = (BTreeMap::new(), 0, 0);
    for (line, of) in &lines {
        let wants: Vec<_> = of.as_array().into_iter().flatten().filter_map(want).collect();
        if wants.is_empty() {
            quiet += 1;
            quiet_batches += usize::from(line.is_array());
            continue;
        }
        let got = next(&got, &mut child, &root, line);
        if !of.is_null() && of[0] == *line {
            *answered.entry(wants[0].1).or_insert(0) += 1;
        }
        let batch = line.as_array().is_some_and(|b| !b.is_empty());
        let got = if batch { got.as_array().unwrap_or_else(|| panic!("{line} gets {got}")).clone() } else { vec![got] };
        assert!(got.len() == wants.len() && got.iter().zip(&wants).all(|(g, w)| same(g, w)), "{line} gets {got:?}, not {wants:?}");
    }
    feed.join().unwrap();
    assert_eq!(got.recv_timeout(Duration::from_secs(30)), Err(RecvTimeoutError::Disconnected), "an answer too many, or no end");
    assert!(child.wait().unwrap().success());
    fs::remove_dir_all(&root).unwrap();
    // Of 6 + 8 × 11 × 8 × 9 = 6342 messages, a method with no or object params is called by 5 ids and 3 params, and notified without an id.
    let valid = 5 * 3;
    assert_eq!((messages.len(), quiet - quiet_batches), (6342, 2 * 3), "messages and notifications");
    assert_eq!(answered, BTreeMap::from([(None, valid), (Some(-32601), valid), (Some(-32600), 6342 - 2 * valid - 6)]));
    assert!(quiet_batches > 0, "no batch of notifications only");
}

/// I77 (B619), each of the four tools and tools/list × 8 ways Core's answer fails, tools/list and use_skill given the other's answer, an unknown tool and an unknown method; then, exhaustive over the JSON types a tool refuses, its arguments, each argument, and an argument it does not know: the agent reads why the call failed, and the log keeps none of what Core or the agent wrote.
#[test]
fn i77_a_failed_call_logs_nothing_core_or_the_agent_wrote() {
    let root = common::workdir("rpc-log");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let data = root.join(".config/ely");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("core.json"), json!({"port": listener.local_addr().unwrap().port(), "token": "t"}).to_string()).unwrap();
    let core = Arc::new(Mutex::new(Vec::new()));
    let answer = core.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let (mut stream, mut raw, mut chunk) = (stream.unwrap(), Vec::new(), [0u8; 4096]);
            while String::from_utf8_lossy(&raw).split_once("\r\n\r\n").is_none_or(|(_, b)| serde_json::from_str::<Value>(b).is_err()) {
                let n = stream.read(&mut chunk).unwrap();
                raw.extend_from_slice(&chunk[..n]);
            }
            stream.write_all(&answer.lock().unwrap()).unwrap();
        }
    });
    let http = |status: &str, body: &str| format!("HTTP/1.1 {status}\r\n\r\n{body}").into_bytes();
    // What Core writes holds CORE-SECRET, what the agent writes ASKED-SECRET.
    let cores = [
        ("refused", http("422 Unprocessable Entity", "CORE-SECRET")),
        ("failed", http("500 Internal Server Error", "{\"error\": \"CORE-SECRET\"}")),
        ("not JSON", http("200 OK", "CORE-SECRET")),
        ("cut", http("200 OK", "{\"error\": \"CORE-SECRET")),
        ("a status line", http("500 CORE-SECRET", "")),
        ("no status code", http("CORE-SECRET", "")),
        ("no body", b"HTTP/1.1 200 OK\r\nX: CORE-SECRET".to_vec()),
        ("an error", http("200 OK", "{\"error\": \"CORE-SECRET\"}")),
    ];
    let asked = "ASKED-SECRET";
    let tools = [("automation_list", json!({})), ("automation_delete", json!({"id": asked})), ("automation_create", json!({"name": asked, "prompt": asked, "rule": {"kind": "every", "minutes": 60}, "goal": true})), ("use_skill", json!({"name": asked}))];
    let call = |name: &str, args: &Value| ("tools/call", json!({"name": name, "arguments": args}));
    // Each with what the agent must read of why it failed.
    let mut cases: Vec<(String, Vec<u8>, &str, Value, String)> = Vec::new();
    for (how, bytes) in &cores {
        for (method, params) in tools.iter().map(|(name, args)| call(name, args)).chain([("tools/list", json!({}))]) {
            cases.push((format!("{how}: {params}"), bytes.clone(), method, params, "CORE-SECRET".into()));
        }
    }
    let (skill, listed) = (json!({"skill": {"name": "CORE-SECRET", "dir": "CORE-SECRET", "body": "CORE-SECRET"}}), json!({"listed": [{"name": "CORE-SECRET", "description": "CORE-SECRET"}]}));
    let (method, params) = call("use_skill", &tools[3].1);
    cases.push(("a skill for the list".into(), http("200 OK", &skill.to_string()), "tools/list", json!({}), "CORE-SECRET".into()));
    cases.push(("a list for the skill".into(), http("200 OK", &listed.to_string()), method, params, "CORE-SECRET".into()));
    cases.push(("an unknown tool".into(), Vec::new(), "tools/call", json!({"name": asked}), format!("unknown tool: {asked:?}")));
    cases.push(("an unknown method".into(), Vec::new(), asked, json!({}), format!("method not found: {asked}")));
    // Core is not asked: its answer would show in the reason.
    let mut wrong = |name: &str, args: Value, why: String| {
        let (method, params) = call(name, &args);
        cases.push((format!("wrong: {params}"), http("500 asked", ""), method, params, why));
    };
    let types = [
        (Value::Null, "invalid type: null"),
        (json!(true), "invalid type: boolean `true`"),
        (json!(1), "invalid type: integer `1`"),
        (json!(asked), "invalid type: string \"ASKED-SECRET\""),
        (json!([asked]), "invalid type: sequence"),
        (json!({asked: 1}), "invalid type: map"),
    ];
    for (value, _) in types.iter().filter(|(v, _)| !v.is_object()) {
        wrong(asked, value.clone(), format!("unknown tool: {asked:?}"));
        tools.iter().for_each(|(name, _)| wrong(name, value.clone(), "arguments are not an object".into()));
    }
    for (name, args) in &tools {
        let with = |field: &str, value: &Value| {
            let mut args = args.clone();
            args[field] = value.clone();
            args
        };
        for (field, right) in args.as_object().unwrap() {
            for (value, is) in types.iter().filter(|(v, _)| field == "rule" || std::mem::discriminant(v) != std::mem::discriminant(right)) {
                let why = match (*name, field.as_str()) {
                    ("use_skill", _) => "use_skill needs a skill name".into(),
                    (_, "goal") => format!("arguments: {is}, expected a boolean"),
                    (_, "rule") if value.is_array() => format!("arguments: unknown variant `{asked}`, expected one of"),
                    (_, "rule") if value.is_object() => "arguments: missing field `kind`".into(),
                    (_, "rule") => format!("arguments: {is}, expected internally tagged enum Rule"),
                    _ => format!("arguments: {is}, expected a string"),
                };
                wrong(name, with(field, value), why);
            }
        }
        wrong(name, with(asked, &json!(1)), format!("arguments: unknown field `{asked}`"));
    }
    // 8 × 5 answers, 4 more calls, 5 types × (4 tools and an unknown one), 5 types × (id, a skill's name, name, prompt, goal), 6 of a rule, 4 unknown arguments.
    assert_eq!(cases.len(), 40 + 4 + 25 + 25 + 6 + 4);
    let mut child = mcp(&root);
    let (mut stdin, got) = (child.stdin.take().unwrap(), answers(&mut child));
    for (id, (case, bytes, method, params, told)) in cases.iter().enumerate() {
        *core.lock().unwrap() = bytes.clone();
        let line = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        writeln!(stdin, "{line}").unwrap();
        let got = next(&got, &mut child, &root, &line);
        let why = if *method != "tools/call" { got["error"]["message"].as_str() } else { got["result"]["content"][0]["text"].as_str().filter(|_| got["result"]["isError"] == true) };
        assert!(why.is_some_and(|w| w.contains(told.as_str())), "{case}: the agent does not read {told:?}: {got}");
    }
    drop(stdin);
    assert!(child.wait().unwrap().success());
    let log = fs::read_to_string(root.join("mcp.log")).unwrap();
    fs::remove_dir_all(&root).unwrap();
    let leaks: Vec<&str> = log.lines().filter(|l| l.contains("SECRET")).collect();
    assert!(leaks.is_empty(), "{leaks:#?}");
    assert!(log.lines().filter(|l| l.contains("ERROR")).count() >= cases.len(), "a failed call left no line: {log}");
}

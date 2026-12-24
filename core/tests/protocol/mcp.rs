use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};

use crate::automations::sessions_until;
use crate::common::{STUB, workdir};
use crate::{Client, ELY, checked, start};

/// One `ely mcp` process for a session, driven a line at a time.
struct Mcp {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next: u64,
}

impl Mcp {
    fn start(home: &Path, session: &str) -> Self {
        let log = fs::File::create(home.join(format!("mcp-{session}.log"))).unwrap();
        let mut child = ely::start::spawn(Command::new(ELY).arg("mcp").env("HOME", home).env("USERPROFILE", home).env("ELY_SESSION", session).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log)).unwrap();
        let (stdin, stdout) = (child.stdin.take().unwrap(), BufReader::new(child.stdout.take().unwrap()));
        Self { child, stdin, stdout, next: 0 }
    }

    fn line(&mut self, line: &str) -> Value {
        self.raw(line.as_bytes())
    }

    /// A line that gets no answer.
    fn quiet(&mut self, line: &str) {
        writeln!(self.stdin, "{line}").unwrap();
    }

    fn raw(&mut self, line: &[u8]) -> Value {
        self.stdin.write_all(line).unwrap();
        self.stdin.write_all(b"\n").unwrap();
        self.stdin.flush().unwrap();
        let mut answer = String::new();
        self.stdout.read_line(&mut answer).unwrap();
        serde_json::from_str(&answer).unwrap_or_else(|e| panic!("{e}: {answer:?}"))
    }

    fn ask(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let answer = self.line(&json!({"jsonrpc": "2.0", "id": self.next, "method": method, "params": params}).to_string());
        assert_eq!(answer["id"], self.next, "{answer}");
        answer
    }

    /// A tool's text and whether it is an error.
    fn tool(&mut self, name: &str, arguments: Value) -> (String, bool) {
        let result = self.ask("tools/call", json!({"name": name, "arguments": arguments}))["result"].clone();
        (result["content"][0]["text"].as_str().unwrap().to_owned(), result["isError"].as_bool().unwrap())
    }

    fn close(mut self) -> bool {
        drop(self.stdin);
        self.child.wait().unwrap().success()
    }
}

fn skill(base: &Path, name: &str, body: &str) {
    let dir = base.join(".agents").join("skills").join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), format!("---\nname: {name}\ndescription: about {name}\n---\n{body}")).unwrap();
}

/// T113 (A84): `ely mcp` speaks MCP over stdio for the session in ELY_SESSION; its automation tools reach only the session's folder, a run cannot create one, and use_skill lists and loads the enabled skills.
#[tokio::test(flavor = "multi_thread")]
async fn t113_ely_mcp_manages_the_folder_automations_and_loads_skills() {
    let root = workdir("protocol-mcp");
    let (project, other, state) = (root.join("project"), root.join("other"), root.join("state"));
    for d in [&project, &other, &state] {
        fs::create_dir(d).unwrap();
    }
    skill(&project, "review", "Check the tests.\n");
    skill(&root, "notes", "Write notes.\n");
    skill(&project, "off", "Never listed.\n");
    fs::create_dir_all(project.join(".agents").join("skills").join("broken")).unwrap();
    fs::write(project.join(".agents").join("skills").join("broken").join("SKILL.md"), "no header").unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let decl = json!({"id": "runner", "name": "Runner", "detect": STUB, "command": [STUB, "--load", state, "--touch"]});
    client.ok("agents.update", json!({"op": "add", "decl": decl})).await;
    checked(&mut client, "runner").await;
    client.ok("agents.update", json!({"op": "enable", "id": "runner", "on": true})).await;
    let person = client.ok("session.create", json!({"dir": project, "agent": "runner", "text": "hi"})).await;
    let elsewhere = json!({"name": "elsewhere", "prompt": "p", "dir": other, "agent": "runner", "rule": {"kind": "every", "minutes": 60}, "enabled": false});
    let elsewhere = client.ok("automations.save", elsewhere).await["automation"]["id"].as_str().unwrap().to_owned();
    client.ok("skills.update", json!({"agent": "runner", "name": "off", "enabled": false})).await;
    let alias = json!({"name": "alias", "prompt": "p", "dir": other.join("..").join("project"), "agent": "runner", "rule": {"kind": "every", "minutes": 60}, "enabled": false});
    client.ok("automations.save", alias).await;

    let mut mcp = Mcp::start(&root, person["id"].as_str().unwrap());
    let init = mcp.ask("initialize", json!({"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}));
    let newer = mcp.ask("initialize", json!({"protocolVersion": "2099-01-01"}));
    mcp.quiet(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string());
    let ping = mcp.ask("ping", json!({}));
    let tools = mcp.ask("tools/list", json!({}))["result"]["tools"].clone();
    let created = mcp.tool("automation_create", json!({"name": "nightly", "prompt": "check", "rule": {"kind": "every", "minutes": 60}}));
    let pushed = client.push(|f| f["type"] == "automations" && f["automations"].as_array().unwrap().iter().any(|e| e["automation"]["name"] == "nightly")).await;
    let bad_rule = mcp.tool("automation_create", json!({"name": "x", "prompt": "p", "rule": {"kind": "every", "minutes": 1}}));
    let listed = mcp.tool("automation_list", json!({}));
    let foreign = mcp.tool("automation_delete", json!({"id": elsewhere}));
    let nightly: Value = serde_json::from_str(&created.0).unwrap();
    let delete = json!({"jsonrpc": "2.0", "id": 0, "method": "tools/call", "params": {"name": "automation_delete", "arguments": {"id": nightly["automation"]["id"]}}});
    let call = |field: &str, value: Option<Value>| {
        let mut message = delete.clone();
        let fields = message.as_object_mut().unwrap();
        match value {
            Some(value) => fields.insert(field.to_owned(), value),
            None => fields.remove(field),
        };
        message.to_string()
    };
    let old_version = mcp.line(&call("jsonrpc", Some(json!("1.0"))));
    let keyed_version = mcp.line(&call("jsonrpc", Some(json!({"2.0": null}))));
    let listed_batch = mcp.line(r#"[["2.0", "ping"], 17]"#);
    let number = mcp.line("17");
    let odd_ids: Vec<Value> = [json!([]), json!(2.5), json!(2.0), Value::Null, json!({"n": 1})].into_iter().map(|id| mcp.line(&call("id", Some(id)))).collect();
    let odd_params: Vec<Value> = [json!(17), Value::Null, json!([])].into_iter().map(|params| mcp.line(&call("params", Some(params)))).collect();
    mcp.quiet(&call("id", None));
    let unversioned = mcp.line(&json!({"method": "tools/call", "params": delete["params"]}).to_string());
    let no_method = mcp.line(r#"{"jsonrpc": "2.0", "method": 1}"#);
    let big = mcp.line(&json!({"jsonrpc": "2.0", "id": u64::MAX, "method": "ping"}).to_string());
    let secret = json!({"jsonrpc": "2.0", "id": [], "method": "tools/call", "params": {"name": "automation_create", "arguments": {"name": "s", "prompt": "SECRET-PROMPT", "rule": {"kind": "every", "minutes": 60}}}});
    let hidden = mcp.line(&secret.to_string());
    let typed = mcp.tool("automation_create", json!({"name": "s", "prompt": "p", "rule": "SECRET-RULE"}));
    mcp.quiet(&json!([{"jsonrpc": "2.0", "method": "notifications/initialized"}]).to_string());
    let batch = mcp.line(&json!([{"jsonrpc": "2.0", "id": 91, "method": "ping"}, {"jsonrpc": "2.0", "method": "notifications/initialized"}, {"jsonrpc": "2.0", "id": "92", "method": "ping"}]).to_string());
    let empty_batch = mcp.line("[]");
    let blank = mcp.line("   ");
    let bytes = mcp.raw(&[0xff, 0xfe]);
    let still = mcp.ask("ping", json!({}));
    let kept = mcp.tool("automation_list", json!({}));
    let deleted = mcp.tool("automation_delete", json!({"id": nightly["automation"]["id"]}));
    let after = mcp.tool("automation_list", json!({}));
    let review = mcp.tool("use_skill", json!({"name": "review"}));
    let missing = mcp.tool("use_skill", json!({"name": "nope"}));
    let named = mcp.tool("use_skill", json!({"name": "SECRET-SKILL"}));
    let off = mcp.tool("use_skill", json!({"name": "off"}));
    let nameless = mcp.tool("use_skill", json!({}));
    let unknown = mcp.tool("automation_rename", json!({}));
    let method = mcp.ask("resources/list", json!({}));
    let garbage = mcp.line("{not json");
    let ended = mcp.close();
    let log = fs::read_to_string(root.join(format!("mcp-{}.log", person["id"].as_str().unwrap()))).unwrap();

    let run = client.ok("automations.run", json!({"id": elsewhere})).await;
    let mut from_run = Mcp::start(&root, run["id"].as_str().unwrap());
    let copy = from_run.tool("automation_create", json!({"name": "copy", "prompt": "p", "rule": {"kind": "every", "minutes": 60}}));
    from_run.close();
    let mut stray = Mcp::start(&root, "0123456789abcdef0123456789abcdef");
    let stray_list = stray.ask("tools/list", json!({}));
    stray.close();
    let unset = ely::start::output(Command::new(ELY).arg("mcp").env_remove("ELY_SESSION").env("HOME", &root).env("USERPROFILE", &root).stdin(Stdio::null())).unwrap();
    sessions_until(&mut client, |l| l.iter().all(|m| m["status"] != "running")).await;
    drop(client);
    fs::remove_dir_all(&root).unwrap();

    assert_eq!((&init["result"]["protocolVersion"], &init["result"]["serverInfo"]["name"], &init["result"]["capabilities"]), (&json!("2025-03-26"), &json!("ely"), &json!({"tools": {}})));
    assert_eq!(newer["result"]["protocolVersion"], "2025-06-18", "an unknown version gets the newest this server speaks");
    assert_eq!(ping["result"], json!({}), "a notification gets no answer, so the next line answers the ping");
    let names: Vec<&str> = tools.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["automation_create", "automation_list", "automation_delete", "use_skill"]);
    let use_skill = tools[3]["description"].as_str().unwrap();
    assert!(use_skill.contains("\n- notes: about notes") && use_skill.contains("\n- review: about review"), "{use_skill}");
    assert!(!use_skill.contains("off") && !use_skill.contains("broken"), "turned off and broken skills are not listed: {use_skill}");
    assert!(!created.1, "{created:?}");
    assert_eq!((&nightly["automation"]["dir"], &nightly["automation"]["creator"]), (&person["dir"], &json!({"kind": "session", "id": person["id"]})), "{nightly}");
    assert!(pushed["automations"].as_array().unwrap().iter().any(|e| e["automation"]["id"] == nightly["automation"]["id"]));
    assert!(bad_rule.1 && bad_rule.0.contains("every 1 minutes"), "{bad_rule:?}");
    let listed: Value = serde_json::from_str(&listed.0).unwrap();
    assert_eq!(listed.as_array().unwrap().iter().map(|e| e["automation"]["name"].clone()).collect::<Vec<_>>(), [json!("alias"), json!("nightly")], "only this folder's automations, a path that resolves to it included");
    let refused = [(&old_version, json!(0)), (&keyed_version, json!(0)), (&number, Value::Null), (&unversioned, Value::Null), (&no_method, Value::Null), (&empty_batch, Value::Null), (&hidden, Value::Null)];
    let refused = refused.into_iter().chain(listed_batch.as_array().unwrap().iter().map(|r| (r, Value::Null)));
    let refused = refused.into_iter().chain(odd_ids.iter().map(|r| (r, Value::Null))).chain(odd_params.iter().map(|r| (r, json!(0))));
    for (invalid, id) in refused {
        assert_eq!((&invalid["id"], invalid["error"]["code"].as_i64()), (&id, Some(-32600)), "{invalid}");
    }
    assert_eq!((&big["id"], &big["result"]), (&json!(u64::MAX), &json!({})), "an id past i64 is an integer");
    assert_eq!(listed_batch.as_array().map(Vec::len), Some(2), "each non-object batch element gets its own answer: {listed_batch}");
    assert!(named.1 && named.0.contains("SECRET-SKILL"), "{named:?}");
    assert!(typed.1 && !log.contains("SECRET"), "a refused message, a tool's argument error or Core's reason does not reach the log: {log}");
    assert_eq!(batch, json!([{"jsonrpc": "2.0", "id": 91, "result": {}}, {"jsonrpc": "2.0", "id": "92", "result": {}}]), "a batch is answered as one array without the notification");
    assert_eq!((blank["error"]["code"].as_i64(), bytes["error"]["code"].as_i64(), &still["result"]), (Some(-32700), Some(-32700), &json!({})), "a blank or non UTF-8 line is a parse error and the server goes on");
    assert!(kept.0.contains("nightly"), "an invalid request is not run: {kept:?}");
    assert!(foreign.1 && foreign.0.contains("no automation"), "another folder's automation is not found: {foreign:?}");
    assert_eq!((serde_json::from_str::<Value>(&deleted.0).unwrap(), deleted.1), (json!({"deleted": nightly["automation"]["id"]}), false));
    assert!(after.0.contains("alias") && !after.0.contains("nightly"), "{after:?}");
    let review: Value = serde_json::from_str(&review.0).unwrap();
    assert_eq!((&review["name"], &review["body"]), (&json!("review"), &json!("Check the tests.\n")));
    assert!(review["dir"].as_str().unwrap().replace('\\', "/").ends_with("project/.agents/skills/review"), "{review}");
    assert!(missing.1 && nameless.1 && unknown.1, "{missing:?} {nameless:?} {unknown:?}");
    assert!(off.1 && off.0.contains("turned off"), "{off:?}");
    assert_eq!((method["error"]["code"].as_i64(), garbage["error"]["code"].as_i64()), (Some(-32601), Some(-32700)));
    assert!(ended, "ely mcp exits cleanly when stdin closes");
    assert!(copy.1 && copy.0.contains("a run cannot create automations"), "{copy:?}");
    assert!(stray_list["error"]["message"].as_str().is_some_and(|m| m.contains("not found")), "{stray_list}");
    assert!(!unset.status.success() && String::from_utf8_lossy(&unset.stderr).contains("ELY_SESSION"), "{unset:?}");
}

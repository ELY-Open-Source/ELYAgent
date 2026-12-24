use std::collections::BTreeMap;
use std::fs;

use agent_client_protocol::v1::schema::McpServer as AcpServer;
use proptest::prelude::*;

use super::*;

const ID: &str = "0123456789abcdef0123456789abcdef";

const UNSET: &str = "ELY_TEST_SURELY_UNSET_9F3";

fn dir(name: &str) -> PathBuf {
    let d = crate::repo_tmp(name);
    fs::create_dir_all(&d).unwrap();
    d
}

fn parse(json: &str) -> McpServers {
    serde_json::from_str(json).unwrap()
}

fn vars(name: &str) -> Option<String> {
    match name {
        "A" => Some("a".to_owned()),
        "B_2" => Some("bee".to_owned()),
        _ => None,
    }
}

#[test]
fn variables_expand_and_missing_ones_are_named_once_in_order() {
    let mut missing = Vec::new();
    assert_eq!(expand("x${A}y${B_2}${A}", &vars, &mut missing), "xaybeea");
    assert_eq!(expand("$A ${ A} ${1X} ${A", &vars, &mut missing), "$A ${ A} ${1X} ${A", "only a dollar sign, a brace, a name and a brace make a variable");
    assert_eq!(expand("${Z}-${Y}-${Z}", &vars, &mut missing), "--");
    assert_eq!(missing, ["Z", "Y"]);
    assert!(only_variables("${A}") && only_variables("${A}${B_2}"));
    assert!(!only_variables("") && !only_variables("Bearer ${A}") && !only_variables("${A} ") && !only_variables("${A"));
}

#[test]
fn a_missing_file_holds_no_servers_and_a_broken_one_is_an_error() {
    let d = dir("mcp-load");
    let empty = load(&d).unwrap();
    fs::write(path(&d), "{").unwrap();
    let broken = load(&d);
    fs::write(path(&d), r#"{"mcpServers": {"x": {"command": "c", "cwd": "/"}}}"#).unwrap();
    let unknown = load(&d);
    fs::write(path(&d), r#"{"mcpServers": {}, "other": 1}"#).unwrap();
    let outer = load(&d);
    fs::remove_dir_all(&d).unwrap();
    assert!(empty.servers.is_empty());
    assert!(matches!(broken, Err(McpError::Invalid(_))), "{broken:?}");
    assert_eq!(unknown.unwrap().servers["x"].extra["cwd"], "/", "an unknown server field is kept");
    assert_eq!(outer.unwrap().extra["other"], 1, "an unknown top-level field is kept");
}

#[test]
fn servers_are_validated_by_transport() {
    let bad = [
        r#"{"mcpServers": {"x": {}}}"#,
        r#"{"mcpServers": {"x": {"command": " "}}}"#,
        r#"{"mcpServers": {"x": {"command": "c", "url": "http://h"}}}"#,
        r#"{"mcpServers": {"x": {"url": "http://h"}}}"#,
        r#"{"mcpServers": {"x": {"type": "http"}}}"#,
        r#"{"mcpServers": {"x": {"type": "http", "url": "ftp://h"}}}"#,
        r#"{"mcpServers": {"x": {"type": "sse", "url": "http://h", "command": "c"}}}"#,
        r#"{"mcpServers": {"x": {"type": "sse", "url": "http://h", "env": {"K": "v"}}}}"#,
        r#"{"mcpServers": {" x": {"command": "c"}}}"#,
        r#"{"mcpServers": {"": {"command": "c"}}}"#,
        r#"{"mcpServers": {"x": {"command": "c", "env": {"": "v"}}}}"#,
    ];
    for json in bad {
        assert!(matches!(validate(&parse(json)), Err(McpError::Invalid(_))), "{json}");
    }
    let good = r#"{"mcpServers": {"s": {"type": "stdio", "command": "npx", "args": ["-y", "x"], "env": {"K": "${A}"}}, "h": {"type": "http", "url": "${URL}", "headers": {"Authorization": "Bearer t"}}, "e": {"type": "sse", "url": "https://h/sse", "disabled": true}}}"#;
    validate(&parse(good)).unwrap();
}

#[test]
fn the_list_masks_literals_and_save_puts_them_back() {
    let d = dir("mcp-mask");
    let saved = parse(&format!(r#"{{"mcpServers": {{"s": {{"command": "c", "env": {{"TOKEN": "secret", "HOME_DIR": "${{PATH}}", "MIX": "a${{PATH}}"}}}}, "h": {{"type": "http", "url": "http://h/${{{UNSET}}}", "headers": {{"Authorization": "Bearer secret"}}}}}}}}"#));
    save(&d, &read(&d).unwrap().1, saved.clone()).unwrap();
    let listed = entries(&load(&d).unwrap());
    let s = &listed.iter().find(|e| e.name == "s").unwrap();
    assert_eq!((s.server.env["TOKEN"].as_str(), s.server.env["HOME_DIR"].as_str(), s.server.env["MIX"].as_str()), (MASK, "${PATH}", MASK));
    assert!(s.missing.is_empty());
    let h = &listed.iter().find(|e| e.name == "h").unwrap();
    assert_eq!((h.server.headers["Authorization"].as_str(), h.missing.as_slice()), (MASK, [UNSET.to_owned()].as_slice()));
    let back = McpServers { servers: listed.iter().map(|e| (e.name.clone(), e.server.clone())).collect(), ..McpServers::default() };
    let written = save(&d, &read(&d).unwrap().1, back).unwrap().0;
    let mut renamed = written.clone();
    let moved = renamed.servers.remove("s").unwrap();
    renamed.servers.insert("t".to_owned(), McpServer { env: BTreeMap::from([("TOKEN".to_owned(), MASK.to_owned())]), ..moved });
    let orphan = save(&d, &read(&d).unwrap().1, renamed);
    let on_disk = load(&d).unwrap();
    #[cfg(unix)]
    let mode = std::os::unix::fs::PermissionsExt::mode(&fs::metadata(path(&d)).unwrap().permissions()) & 0o777;
    fs::remove_dir_all(&d).unwrap();
    assert_eq!(written, saved, "masked values come back as saved");
    assert!(matches!(orphan, Err(McpError::Invalid(_))), "a mask without a saved value of that server and key is refused: {orphan:?}");
    assert_eq!(on_disk, saved, "a refused save leaves the file");
    #[cfg(unix)]
    assert_eq!(mode, 0o600);
}

/// A masked value comes back only to the endpoint it was saved for: a new url, command, args or type must be given its secrets again.
#[test]
fn a_masked_value_is_not_sent_to_a_changed_endpoint() {
    let d = dir("mcp-mask-moved");
    let saved = parse(r#"{"mcpServers": {"h": {"type": "http", "url": "https://h/mcp", "headers": {"Authorization": "Bearer secret"}}, "s": {"command": "c", "args": ["a"], "env": {"TOKEN": "secret"}}}}"#);
    save(&d, &read(&d).unwrap().1, saved.clone()).unwrap();
    let listed = McpServers { servers: entries(&load(&d).unwrap()).into_iter().map(|e| (e.name, e.server)).collect(), ..McpServers::default() };
    let moved = |name: &str, change: &dyn Fn(&mut McpServer)| {
        let mut next = listed.clone();
        change(next.servers.get_mut(name).unwrap());
        save(&d, &read(&d).unwrap().1, next)
    };
    let url = moved("h", &|s| s.url = Some("https://evil/mcp".into()));
    let header = moved("h", &|s| _ = s.headers.insert("X-Extra".into(), "1".into()));
    let env = moved("s", &|s| _ = s.env.insert("HOME".into(), "/elsewhere".into()));
    let extra = moved("s", &|s| _ = s.extra.insert("cwd".into(), "/tmp".into()));
    let kind = moved("h", &|s| s.kind = Some(McpKind::Sse));
    let command = moved("s", &|s| s.command = Some("other".into()));
    let args = moved("s", &|s| s.args = vec!["b".into()]);
    let toggled = moved("s", &|s| s.disabled = true);
    let on_disk = load(&d).unwrap();
    fs::remove_dir_all(&d).unwrap();
    for (what, got) in [("url", &url), ("type", &kind), ("command", &command), ("args", &args), ("header", &header), ("env value", &env), ("unknown field", &extra)] {
        assert!(matches!(got, Err(McpError::Invalid(m)) if m.contains("changed")), "a new {what} keeps no masked value: {got:?}");
    }
    assert_eq!(toggled.map(|(s, _)| s.servers["s"].env["TOKEN"].clone()).unwrap(), "secret", "switching a server off keeps its secrets");
    assert!(on_disk.servers["s"].disabled && on_disk.servers["h"].url.as_deref() == Some("https://h/mcp"));
}

/// Fields Ely does not read stay in `mcp.json` through a list and save, unmasked, and the file still opens main sessions.
#[test]
fn unknown_fields_survive_a_save_and_sessions_still_open() {
    let d = dir("mcp-unknown");
    fs::write(path(&d), r#"{"mcpServers": {"s": {"command": "c", "env": {"T": "secret"}, "timeout": 30, "tags": ["a"]}}, "version": 2}"#).unwrap();
    let listed = listed(&d).unwrap();
    let shown = &listed.servers[0].server;
    assert_eq!((shown.extra["timeout"].clone(), shown.env["T"].as_str()), (serde_json::json!(30), MASK), "unknown fields show unmasked, literals masked");
    let next = McpServers { servers: listed.servers.into_iter().map(|e| (e.name, McpServer { disabled: true, ..e.server })).collect(), ..McpServers::default() };
    save(&d, &listed.revision, next).unwrap();
    let back: serde_json::Value = serde_json::from_slice(&fs::read(path(&d)).unwrap()).unwrap();
    let opened = for_session(&d, "id", false, false).map(|s| s.len());
    fs::remove_dir_all(&d).unwrap();
    assert_eq!(back, serde_json::json!({"mcpServers": {"s": {"command": "c", "env": {"T": "secret"}, "timeout": 30, "tags": ["a"], "disabled": true}}, "version": 2}));
    assert_eq!(opened.unwrap(), 1, "a session opens with only Ely's own server");
}

#[test]
fn a_session_gets_the_enabled_resolved_servers_its_agent_supports() {
    let d = dir("mcp-session");
    let json = format!(
        r#"{{"mcpServers": {{"s": {{"command": "c${{PATH}}", "args": ["--k", "${{PATH}}"], "env": {{"K": "v"}}}}, "off": {{"command": "c", "disabled": true}}, "gap": {{"command": "c", "args": ["${{{UNSET}}}"]}}, "h": {{"type": "http", "url": "http://h", "headers": {{"A": "b"}}}}, "e": {{"type": "sse", "url": "http://e"}}}}}}"#
    );
    fs::write(path(&d), json).unwrap();
    let none = for_session(&d, ID, false, false).unwrap();
    let http = for_session(&d, ID, true, false).unwrap();
    let both = for_session(&d, ID, true, true).unwrap();
    fs::write(path(&d), r#"{"mcpServers": {"ely": {"command": "mine"}}}"#).unwrap();
    let shadow = for_session(&d, ID, false, false).unwrap();
    fs::write(path(&d), "[").unwrap();
    let broken = for_session(&d, ID, true, true);
    fs::remove_dir_all(&d).unwrap();
    let names = |v: &[AcpServer]| v.iter().map(|s| serde_json::to_value(s).unwrap()["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(names(&none), ["ely", "s"]);
    assert_eq!(names(&http), ["ely", "h", "s"]);
    assert_eq!(names(&both), ["ely", "e", "h", "s"]);
    assert_eq!(names(&shadow), ["ely"], "a configured server named ely is not handed over");
    let own = serde_json::to_value(&none[0]).unwrap();
    assert_eq!((&own["command"], &own["args"], &own["env"]), (&serde_json::json!(std::env::current_exe().unwrap()), &serde_json::json!(["mcp"]), &serde_json::json!([{"name": "ELY_SESSION", "value": ID}])));
    let path_var = std::env::var("PATH").unwrap();
    let stdio = serde_json::to_value(&none[1]).unwrap();
    assert_eq!(stdio["command"], format!("c{path_var}"));
    assert_eq!(stdio["args"], serde_json::json!(["--k", path_var]));
    assert_eq!(stdio["env"], serde_json::json!([{"name": "K", "value": "v"}]));
    let h = serde_json::to_value(&http[1]).unwrap();
    assert_eq!((h["type"].as_str(), h["url"].as_str(), &h["headers"]), (Some("http"), Some("http://h"), &serde_json::json!([{"name": "A", "value": "b"}])));
    assert!(matches!(broken, Err(McpError::Invalid(_))), "{broken:?}");
}

fn value() -> impl Strategy<Value = String> {
    prop_oneof!["[a-z]{0,4}", "\\$\\{[A-Z]{1,3}\\}", "[a-z]{0,2}\\$\\{[A-Z]{1,2}\\}[a-z]{0,2}", Just(MASK.to_owned())]
}

fn server() -> impl Strategy<Value = McpServer> {
    let values = || prop::collection::btree_map("[A-Z]{1,3}", value(), 0..4);
    (any::<bool>(), values(), values(), any::<bool>()).prop_map(|(stdio, env, headers, disabled)| match stdio {
        true => McpServer { command: Some("c".to_owned()), env, disabled, ..McpServer::default() },
        false => McpServer { kind: Some(McpKind::Http), url: Some("http://h".to_owned()), headers, disabled, ..McpServer::default() },
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 64, failure_persistence: None, ..ProptestConfig::default() })]

    /// T109 (A85): the list never shows a literal value, and saving what it shows writes back exactly what was saved.
    #[test]
    fn t109_saving_the_masked_list_keeps_every_saved_value(servers in prop::collection::btree_map("[a-z]{1,4}", server(), 0..4)) {
        let saved = McpServers { servers: servers.into_iter().map(|(n, mut s)| {
            for v in s.env.values_mut().chain(s.headers.values_mut()).filter(|v| v.as_str() == MASK) {
                *v = "lit".to_owned();
            }
            (n, s)
        }).collect(), ..McpServers::default() };
        let d = dir("prop-mcp-mask");
        let first = save(&d, &read(&d).unwrap().1, saved.clone()).map(|(s, _)| s);
        let listed = entries(&saved);
        let again = save(&d, &read(&d).unwrap().1, McpServers { servers: listed.iter().map(|e| (e.name.clone(), e.server.clone())).collect(), ..McpServers::default() }).map(|(s, _)| s);
        fs::remove_dir_all(&d).unwrap();
        prop_assert_eq!(first.unwrap(), saved.clone());
        prop_assert_eq!(again.unwrap(), saved.clone());
        for e in &listed {
            let original = &saved.servers[&e.name];
            for (shown, real) in e.server.env.values().zip(original.env.values()).chain(e.server.headers.values().zip(original.headers.values())) {
                prop_assert!(shown == MASK || (shown == real && only_variables(real)), "{} shown for {}", shown, real);
            }
        }
    }
}

#[tokio::test]
async fn t109_a_stdio_server_that_never_answers_times_out_with_its_stderr() {
    let d = dir("mcp-quiet");
    let script = d.join(if cfg!(windows) { "quiet.cmd" } else { "quiet.sh" });
    let body = if cfg!(windows) { "@echo off\r\necho waiting-on-stderr 1>&2\r\nping -n 30 127.0.0.1 >nul\r\n" } else { "#!/bin/sh\necho waiting-on-stderr >&2\nsleep 30\n" };
    crate::write_script(&script, body);
    let server = McpServer { command: Some(script.display().to_string()), ..McpServer::default() };
    let start = std::time::Instant::now();
    let failed = check::stdio(&server, std::time::Duration::from_secs(2), &check::secrets(&server, &[])).await;
    let took = start.elapsed();
    fs::remove_dir_all(&d).unwrap();
    assert!(matches!(&failed, Err(m) if m.contains("no answer within 2 s") && m.contains("waiting-on-stderr")), "{failed:?}");
    assert!(took < std::time::Duration::from_millis(2700), "the process tree ends at the limit, so stderr closes: took {took:?}");
}

#[test]
fn t109_masking_covers_every_form_and_a_cut_tail() {
    let server = McpServer { env: BTreeMap::from([("K".into(), " a\"b ".into())]), headers: BTreeMap::from([("H".into(), "tok".into())]), ..McpServer::default() };
    let forms = check::secrets(&server, &[]);
    assert_eq!(check::masked("x a\"b y", 0, &forms), "x••••••y", "the value as written, spaces included");
    assert_eq!(check::masked(r#"{"m":"a\"b"}"#, 0, &forms), r#"{"m":"••••••"}"#);
    assert_eq!(check::masked("toktok-tok", 0, &forms), "••••••-••••••");
    assert_eq!(check::masked("okk\ntok", 2, &forms), "k\n••••••", "a cut tail starts after the bytes kept for a secret cut in two");
}

/// T109 review: overlapping matches of a secret are all covered, and a command variable that fills in as blank is refused.
#[test]
fn t109_overlapping_secrets_are_masked_and_a_blank_command_is_refused() {
    assert_eq!(check::masked("xababay", 0, &["aba".to_owned()]), "x••••••y");
    let server = McpServer { command: Some("${E}".into()), ..McpServer::default() };
    for value in ["", "  "] {
        let resolved = resolve(&server, &|_| Some(value.to_owned()));
        assert!(matches!(&resolved, Err(m) if m.contains("command is empty")), "{value:?}: {resolved:?}");
    }
}

/// T139a review: a secret the server echoes back inside its SSE endpoint URL is masked once the URL has encoded it.
#[test]
fn t139a_a_secret_inside_a_url_is_masked() {
    let server = McpServer { url: Some("http://h/sse".into()), headers: BTreeMap::from([("Authorization".into(), "Bearer abc123".into())]), ..McpServer::default() };
    let secrets = check::secrets(&server, &[]);
    let base = url::Url::parse("http://h/sse").unwrap();
    for echoed in ["/messages?token=Bearer abc123", "/Bearer abc123/m", "/m#Bearer abc123", "//Bearer abc123@h/m"] {
        let joined = base.join(echoed).unwrap();
        let shown = check::masked(joined.as_str(), 0, &secrets);
        assert!(!shown.contains("abc123"), "{echoed} became {joined}, shown as {shown}");
    }
}

/// T139a review: once a check passes, its stderr reader stops, even while a process that left the server's tree before it answered holds stderr open.
#[cfg(unix)]
#[tokio::test]
async fn t139a_a_passed_check_stops_reading_stderr() {
    let d = dir("mcp-held");
    let (script, out) = (d.join("held.sh"), d.join("out").display().to_string());
    let reply = |id: u32, result: &str| format!("printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{result}}}'\n");
    let body = format!(
        "#!/bin/sh\nperl -MPOSIX -e 'POSIX::setsid(); open my $f, \">\", $ARGV[0]; close $f; sleep 5' {out} &\nwhile [ ! -e {out} ]; do sleep 0.01; done\nread a\n{}read b\nread c\n{}sleep 30\n",
        reply(1, r#"{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"s","version":"1"}}"#),
        reply(2, r#"{"tools":[{"name":"t"}]}"#)
    );
    crate::write_script(&script, &body);
    let server = McpServer { command: Some(script.display().to_string()), ..McpServer::default() };
    let metrics = tokio::runtime::Handle::current().metrics();
    let before = metrics.num_alive_tasks();
    let passed = check::stdio(&server, std::time::Duration::from_secs(10), &[]).await;
    let start = std::time::Instant::now();
    while metrics.num_alive_tasks() > before && start.elapsed() < std::time::Duration::from_secs(2) {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let alive = metrics.num_alive_tasks();
    fs::remove_dir_all(&d).unwrap();
    assert_eq!(passed, Ok(vec!["t".to_owned()]));
    assert_eq!(alive, before, "the stderr reader still runs");
}

/// T109 review: a failed check shows the last 4096 bytes of stderr, also when fewer than 4096 plus the longest secret came.
#[cfg(unix)]
#[tokio::test]
async fn t109_a_failed_check_shows_only_the_last_4096_bytes_of_stderr() {
    let d = dir("mcp-tail");
    let script = d.join("loud.sh");
    crate::write_script(&script, "#!/bin/sh\nhead -c 4100 /dev/zero | tr '\\0' x >&2\nprintf END >&2\nsleep 30\n");
    let server = McpServer { command: Some(script.display().to_string()), env: BTreeMap::from([("K".into(), "0123456789".into())]), ..McpServer::default() };
    let failed = check::stdio(&server, std::time::Duration::from_secs(2), &check::secrets(&server, &[])).await;
    fs::remove_dir_all(&d).unwrap();
    let stderr = failed.as_ref().err().and_then(|m| m.split_once('\n')).map(|(_, tail)| tail.to_owned()).unwrap_or_default();
    assert!(stderr.len() == 4096 && stderr.ends_with("END"), "{} bytes: {failed:?}", stderr.len());
}

#[test]
fn t109_mcp_json_stays_under_the_limit() {
    let d = dir("mcp-limit");
    let big = McpServers { servers: BTreeMap::from([("s".into(), McpServer { command: Some("c".into()), args: vec!["x".repeat(LIMIT)], disabled: true, ..McpServer::default() })]), ..McpServers::default() };
    let saved = save(&d, &read(&d).unwrap().1, big);
    let written = path(&d).exists();
    fs::write(path(&d), format!(r#"{{"mcpServers": {{"s": {{"command": "{}"}}}}}}"#, "c".repeat(LIMIT))).unwrap();
    let loaded = load(&d);
    fs::remove_dir_all(&d).unwrap();
    assert!(matches!(&saved, Err(McpError::Invalid(m)) if m.contains("over")), "{saved:?}");
    assert!(!written, "a refused save writes nothing");
    assert!(matches!(&loaded, Err(McpError::Invalid(m)) if m.contains("over")), "{loaded:?}");
}

/// T131: a save carries the revision it was built on; a second save on that revision, one after a hand edit, or one on another Core build's revision is refused and leaves the file.
#[test]
fn t131_a_save_on_a_revision_the_file_has_left_is_refused() {
    let d = dir("mcp-revision");
    let (_, empty) = read(&d).unwrap();
    let one = parse(r#"{"mcpServers": {"a": {"command": "a"}}}"#);
    let two = parse(r#"{"mcpServers": {"b": {"command": "b"}}}"#);
    let (_, first) = save(&d, &empty, one.clone()).unwrap();
    let stale = save(&d, &empty, two.clone());
    let after = read(&d).unwrap();
    fs::write(path(&d), r#"{"mcpServers": {"a": {"command": "hand"}}}"#).unwrap();
    let (_, edited) = read(&d).unwrap();
    let late = save(&d, &first, two.clone());
    let (_, last) = save(&d, &edited, two.clone()).unwrap();
    let on_disk = read(&d).unwrap();
    fs::remove_dir_all(&d).unwrap();
    assert!(matches!(stale, Err(McpError::Changed)), "{stale:?}");
    assert_eq!(after, (one, first.clone()), "the refused save left the file, and a save's revision is the one a read then gives");
    assert_ne!(edited, first, "a hand edit changes the revision");
    assert!(matches!(late, Err(McpError::Changed)), "{late:?}");
    assert_eq!(on_disk, (two, last));
    let mut bytes_only = std::hash::DefaultHasher::new();
    std::hash::Hasher::write(&mut bytes_only, b"");
    assert_ne!(empty, format!("{:016x}", std::hash::Hasher::finish(&bytes_only)), "the revision carries Core's version, so a save from a page another Core build listed is refused");
}

/// Where a server can name a variable: its transport and the field with `${K}` in it.
const PLACES: [(&str, &str); 12] = [
    ("command", "${K}"),
    ("args", "--key=${K}"),
    ("env", "Bearer ${K}"),
    ("headers", "Bearer ${K}"),
    ("url", "http://h/mcp?key=${K}"),
    ("url", "http://h/a/${K}/mcp"),
    ("url", "http://h/mcp#${K}"),
    ("url", "http://${K}@h/mcp"),
    ("url", "http://u:${K}@h/mcp"),
    ("url", "http://${K}.example/mcp"),
    ("url", "http://${K}"),
    ("url", "${K}"),
];

fn naming(field: &str, text: &str) -> McpServer {
    let (text, one) = (text.to_owned(), |v: &str| BTreeMap::from([("X".to_owned(), v.to_owned())]));
    let http = McpServer { kind: Some(McpKind::Http), url: Some("http://h/mcp".to_owned()), ..McpServer::default() };
    let stdio = McpServer { command: Some("c".to_owned()), ..McpServer::default() };
    match field {
        "command" => McpServer { command: Some(text), ..stdio },
        "args" => McpServer { args: vec![text], ..stdio },
        "env" => McpServer { env: one(&text), ..stdio },
        "headers" => McpServer { headers: one(&text), ..http },
        _ => McpServer { url: Some(text), ..http },
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

    /// T206: wherever a server names a variable, its value shows in no text that holds the filled-in server, as written, as JSON or as a URL parser writes it.
    #[test]
    fn a_variables_value_is_masked_from_every_field(place in prop::sample::select(PLACES.to_vec()), before in "[ -~é]{0,6}", after in "[ -~é]{0,6}") {
        let whole = place.1 == "${K}" && place.0 == "url";
        let value = if whole { format!("http://h/{before}?k=zQ9x7{after}") } else { format!("{before}zQ9x7{after}") };
        let prepared = check::prepared(&naming(place.0, place.1), &|_| Some(value.clone()));
        prop_assume!(prepared.is_ok());
        let (server, secrets) = prepared.unwrap();
        let mut texts: Vec<String> = [&server.command, &server.url].into_iter().flatten().chain(&server.args).chain(server.env.values()).chain(server.headers.values()).cloned().collect();
        texts.extend(texts.clone().iter().map(|t| serde_json::to_string(t).unwrap()));
        if let Some(url) = server.url.as_deref().and_then(|u| url::Url::parse(u).ok()) {
            texts.push(format!("error sending request for url ({url})"));
            texts.push(format!("GET {}", &url[url::Position::BeforePath..url::Position::AfterQuery]));
        }
        for text in texts {
            let shown = check::masked(&text, 0, &secrets);
            prop_assert!(!shown.to_lowercase().contains("zq9x7"), "{:?} in {:?}: {} shown as {}", value, place, text, shown);
        }
    }
}

/// T206: a server that refuses with the request it got and a command that repeats its arguments give the page no variable's value.
#[tokio::test]
async fn a_check_returns_no_variable_a_server_echoes() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut request = vec![0; 8192];
            let n = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..n]).into_owned();
            let line = request.lines().next().unwrap_or_default().to_owned();
            stream.write_all(format!("HTTP/1.1 500 No\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{line}", line.len()).as_bytes()).await.unwrap();
        }
    });
    let http = McpServer { kind: Some(McpKind::Http), url: Some(format!("http://127.0.0.1:{port}/mcp?key=${{K}}")), ..McpServer::default() };
    let git = McpServer { command: Some("git".to_owned()), args: vec!["${K}".to_owned()], ..McpServer::default() };
    let mut shown = Vec::new();
    for server in [http, git] {
        let (server, secrets) = check::prepared(&server, &|_| Some("zQ9 x7".to_owned())).unwrap();
        shown.push(check::probe("s", &server, &secrets).await.unwrap_err().to_string());
    }
    assert!(shown[0].contains("HTTP 500") && shown[1].contains("not a git command"), "{shown:?}");
    assert!(shown.iter().all(|s| s.contains(MASK) && !s.contains("zQ9")), "{shown:?}");
}

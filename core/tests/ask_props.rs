//! I15 at the command line: what `ely ask` prints, against a fake Core whose confirmation breaks off after any byte.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// The request on `stream`: its path and body.
fn request(stream: &mut std::net::TcpStream) -> (String, Value) {
    let (mut raw, mut chunk) = (Vec::new(), [0u8; 4096]);
    loop {
        let n = stream.read(&mut chunk).unwrap();
        assert!(n > 0, "the request broke off");
        raw.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&raw);
        let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
        if let Ok(body) = serde_json::from_str(body) {
            return (head.split_whitespace().nth(1).unwrap().to_owned(), body);
        }
    }
}

/// The command's next request; fails with its exit code and stderr when it ends, or sends none for 20 s, without one.
fn next(listener: &TcpListener, child: &mut Child, wants: &str) -> std::net::TcpStream {
    let start = Instant::now();
    loop {
        let ended = child.try_wait().unwrap().is_some();
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                return stream;
            }
            Err(e) => assert_eq!(e.kind(), std::io::ErrorKind::WouldBlock),
        }
        if ended || start.elapsed() > Duration::from_secs(20) {
            child.kill().ok();
            let (code, mut said) = (child.wait().unwrap(), String::new());
            child.stderr.take().unwrap().read_to_string(&mut said).unwrap();
            panic!("{wants}: no request, {code}: {said}");
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn answer(status: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
}

/// What Core answers `ely wait` with, and what the command then prints, or None when it must fail without printing.
fn waits(ticket: &str) -> Vec<(&'static str, Vec<u8>, Option<String>)> {
    let ok = |body: Value| answer("200 OK", &body.to_string());
    let cut = |body: Value, n: usize| {
        let mut whole = ok(body);
        whole.truncate(whole.len() - n);
        whole
    };
    vec![
        ("pending", ok(json!({ "pending": ticket })), Some(format!("PENDING {ticket}\n"))),
        ("reply", ok(json!({ "reply": "好 é" })), Some("好 é\n".to_owned())),
        ("another ticket", ok(json!({ "pending": "0".repeat(32) })), None),
        ("no ticket", ok(json!({ "no_ticket": "none" })), None),
        ("error", ok(json!({ "error": "broken" })), None),
        ("accepted", ok(json!("accepted")), None),
        ("pending cut", cut(json!({ "pending": ticket }), 2), None),
        ("reply cut in a character", cut(json!({ "reply": "好" }), 3), None),
        ("refused", answer("500 Internal Server Error", ticket), None),
        ("nothing", Vec::new(), None),
    ]
}

/// Runs `ely ask` once against `listener`: its confirmation is `confirm`, the answer to its ticket is `waits[kind]`; checks what it printed and gives whether that was PENDING, the reply or nothing.
fn check(home: &Path, listener: &TcpListener, confirm: &[u8], whole: bool, refused: bool, kind: usize) -> &'static str {
    let mut child = Command::new(env!("CARGO_BIN_EXE_ely"))
        .args(["ask", "critic"])
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env_remove("ELY_SESSION")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"hello").unwrap();
    let mut stream = next(listener, &mut child, "/api/ask");
    let (path, asked) = request(&mut stream);
    assert_eq!(path, "/api/ask");
    stream.write_all(confirm).unwrap();
    drop(stream);
    let ticket = asked["ticket"].as_str().unwrap();
    let (name, reply, prints) = waits(ticket).swap_remove(kind);
    let refused = whole && refused;
    if !refused {
        let mut stream = next(listener, &mut child, &format!("/api/wait after confirmation {:?}", String::from_utf8_lossy(confirm)));
        let (path, waited) = request(&mut stream);
        assert_eq!((path.as_str(), waited["ticket"].as_str()), ("/api/wait", Some(ticket)));
        stream.write_all(&reply).unwrap();
    }
    let out = child.wait_with_output().unwrap();
    let case = format!("confirmation {:?}, then {name}: {}", String::from_utf8_lossy(confirm), String::from_utf8_lossy(&out.stderr));
    let want = prints.filter(|_| !refused);
    assert_eq!(out.status.success(), want.is_some(), "{case}");
    assert_eq!(String::from_utf8(out.stdout).unwrap(), want.clone().unwrap_or_default(), "{case}");
    want.map_or("nothing", |w| if w.starts_with("PENDING") { "pending" } else { "reply" })
}

/// I15 (B040, B448, B454), exhaustive over the byte at which Core's confirmation breaks off × what Core says of the ticket: a broken confirmation is followed by asking for the ticket, and `ely ask` prints PENDING only when Core answers that it holds this very ticket, the reply only when Core gives it whole, and else fails without printing.
#[test]
fn i15_ely_ask_prints_only_what_core_says_of_its_ticket() {
    let confirms = [(answer("200 OK", "\"accepted\""), false), (answer("200 OK", "{\"error\":\"没有 é\"}"), true)];
    let cases: Vec<(usize, usize, usize)> = (0..2).flat_map(|c| (0..=confirms[c].0.len()).flat_map(move |cut| (0..10).map(move |kind| (c, cut, kind)))).collect();
    let root = common::workdir("ask-props");
    let (workers, seen) = (8, Mutex::new(BTreeMap::new()));
    std::thread::scope(|s| {
        for w in 0..workers {
            let (cases, confirms, seen, home): (_, _, _, PathBuf) = (&cases, &confirms, &seen, root.join(w.to_string()));
            s.spawn(move || {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                listener.set_nonblocking(true).unwrap();
                let data = home.join(".config/ely");
                fs::create_dir_all(&data).unwrap();
                fs::write(data.join("core.json"), json!({"port": listener.local_addr().unwrap().port(), "token": "t"}).to_string()).unwrap();
                for (c, cut, kind) in cases.iter().skip(w).step_by(workers) {
                    let (confirm, refused) = &confirms[*c];
                    let whole = *cut == confirm.len();
                    let printed = check(&home, &listener, &confirm[..*cut], whole, *refused, *kind);
                    let broken = if whole { "whole" } else if std::str::from_utf8(&confirm[..*cut]).is_err() { "in a character" } else { "cut" };
                    *seen.lock().unwrap().entry((broken, printed)).or_insert(0) += 1;
                }
            });
        }
    });
    fs::remove_dir_all(&root).unwrap();
    let seen = seen.into_inner().unwrap();
    // 49 cuts of a confirmation and 60 of a refusal, 5 of these in a character, and the whole confirmation: each with 10 answers, one PENDING and one the reply; the whole refusal ends it 10 times.
    let want = [("cut", 104), ("in a character", 5), ("whole", 1)].into_iter().flat_map(|(broken, n)| [((broken, "nothing"), 8 * n + if broken == "whole" { 10 } else { 0 }), ((broken, "pending"), n), ((broken, "reply"), n)]);
    assert_eq!(seen, want.collect());
}

//! I48: what Core makes of whatever `link.json` holds as it starts.

mod common;

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::Path;

use ely::server::{self, Core};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

/// What Core, opened over the files in `dir`, answers to `link.get`.
async fn link(dir: &Path) -> Value {
    let core = Core::open(dir, dir, "tok".into(), OsString::new()).unwrap();
    let listener = core.listen(dir).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = tokio::spawn(server::serve(listener, core.clone()));
    let mut req = format!("ws://127.0.0.1:{port}/api/m/local").into_client_request().unwrap();
    req.headers_mut().insert("Authorization", "Bearer tok".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws.send(WsMsg::text(json!({"id": 1, "method": "link.get"}).to_string())).await.unwrap();
    let frame = loop {
        let WsMsg::Text(text) = ws.next().await.expect("Core closed the connection").unwrap() else { continue };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["id"] == 1 {
            break frame;
        }
    };
    served.abort();
    frame
}

/// The ways a file can be wrong, as Core names them.
const WHYS: [&str; 6] = ["must use https://", "must use http:// or https://", "invalid remote URL", "invalid credentials", "parse ", "read "];

/// Addresses, and for a usable one how Core shows it, else what it says is wrong.
const URLS: [(&str, Result<&str, &str>); 14] = [
    ("https://h.example", Ok("https://h.example")),
    ("https://h.example/", Ok("https://h.example")),
    (" https://h.example/x/ ", Ok("https://h.example/x")),
    ("http://127.0.0.1:8787", Ok("http://127.0.0.1:8787")),
    ("http://localhost:1", Ok("http://localhost:1")),
    ("http://[::1]:5", Ok("http://[::1]:5")),
    ("http://192.168.1.5:8787", Err("must use https://")),
    ("http://h.example", Err("must use https://")),
    ("http://127.0.0.1.h.example", Err("must use https://")),
    ("ftp://h.example", Err("must use http:// or https://")),
    ("", Err("must use http:// or https://")),
    ("https://", Err("invalid remote URL")),
    ("https://u:p@h.example", Err("invalid remote URL")),
    ("https://h.example?q", Err("invalid remote URL")),
];

/// I48 (B665): with a link.json it cannot use Core still starts, says what is wrong with it and leaves the file as it is; a usable one is shown.
#[tokio::test]
async fn i48_core_starts_with_a_link_file_it_cannot_use() {
    let dir = common::workdir("link-file");
    let file = dir.join("link.json");
    let long = "a".repeat(129);
    let mut cases: Vec<(Vec<u8>, Result<String, &str>)> = Vec::new();
    for (url, shown) in URLS {
        for (id, good) in [("m_1", true), ("", false), ("..", false), ("a/b", false), (long.as_str(), false)] {
            for (token, fine) in [("t", true), ("", false), (" ", false)] {
                let body = json!({"via": "cloudflare", "url": url, "id": id, "token": token}).to_string();
                cases.push((body.into_bytes(), if good && fine { shown.map(str::to_owned) } else { Err(shown.err().unwrap_or("invalid credentials")) }));
            }
        }
    }
    let whole = json!({"via": "cloudflare", "url": "https://h.example", "id": "m_1", "token": "t"}).to_string();
    cases.extend((0..whole.len()).map(|n| (whole.as_bytes()[..n].to_vec(), Err("parse "))));
    cases.push((json!({"via": "tailscale"}).to_string().into_bytes(), Ok("tailscale".into())));
    cases.push((whole.replace("{", "{\"since\":\"a later version\",").into_bytes(), Ok("https://h.example".into())));
    for other in ["null", "[]", "{}", "7", "\"tailscale\"", r#"{"via":"pigeon"}"#, r#"{"via":"cloudflare"}"#, r#"{"via":"cloudflare","url":1,"id":"m","token":"t"}"#, "\u{feff}{\"via\":\"tailscale\"}", "{\"via\":\"tailscale\"} x"] {
        cases.push((other.as_bytes().to_vec(), Err("parse ")));
    }
    cases.push((b"\xff\xfe".to_vec(), Err("read ")));
    assert_eq!(cases.len(), 14 * 5 * 3 + whole.len() + 13);
    assert_eq!(cases.iter().map(|(body, _)| body).collect::<HashSet<_>>().len(), cases.len(), "two cases are one file");
    let (mut used, mut refused) = (0, [0; 6]);
    for (body, want) in &cases {
        fs::write(&file, body).unwrap();
        let frame = link(&dir).await;
        let what = format!("{:?} gave {frame}", String::from_utf8_lossy(body));
        match want {
            Ok(shown) => assert_eq!(frame["reply"]["result"]["via"], if shown == "tailscale" { json!({"via": "tailscale", "login": ""}) } else { json!({"via": "cloudflare", "url": shown}) }, "{what}"),
            Err(why) => {
                let said = frame["error"]["message"].as_str().unwrap_or_default();
                let named: Vec<usize> = (0..WHYS.len()).filter(|&i| said.contains(WHYS[i])).collect();
                assert!(frame["error"]["kind"] == "invalid" && named.iter().map(|&i| WHYS[i]).eq([*why]), "{what}, not {why}");
                refused[named[0]] += 1;
            }
        }
        assert_eq!(&fs::read(&file).unwrap(), body, "{what}: the file changed");
        used += usize::from(frame["error"].is_null());
    }
    fs::remove_file(&file).unwrap();
    let none = link(&dir).await;
    fs::create_dir(&file).unwrap();
    let folder = link(&dir).await;
    assert!(none["reply"]["result"]["via"].is_null() && none["error"].is_null(), "{none}");
    assert!(folder["error"]["message"].as_str().unwrap().contains("read ") && file.is_dir(), "{folder}");
    fs::remove_dir_all(&dir).unwrap();
    println!("used {used}, refused {refused:?}");
    assert!(used == 6 + 2 && refused.iter().all(|n| *n > 0) && used + refused.iter().sum::<usize>() == cases.len(), "{used} {refused:?}");
}

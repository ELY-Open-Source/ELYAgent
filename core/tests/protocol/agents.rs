use std::fs;
use std::path::Path;
use std::time::Duration;

use ely::agents::Settings;
use ely::server::{self, Core};
use serde_json::{Value, json};

use crate::common::{STUB, workdir};
use crate::{Client, TOKEN, WAIT, auth, checked, start, waiting};

#[tokio::test]
async fn an_added_agent_without_results_is_checked_when_core_starts() {
    let root = workdir("protocol-recheck");
    let data = root.join("data");
    fs::create_dir(&data).unwrap();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    let settings = json!({"custom": [{"id": "stub", "name": "Stub", "detect": STUB, "command": [STUB, "--load", state, "--touch"]}]});
    fs::write(data.join("agents.json"), settings.to_string()).unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;
    let stub = checked(&mut client, "stub").await;
    assert_eq!(stub["fit"], "worker", "{stub}");
    let saved: Value = serde_json::from_slice(&fs::read(data.join("agents.json")).unwrap()).unwrap();
    assert_eq!(saved["checks"]["stub"]["read_only"]["result"], "pass");
    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn re_enabling_a_manual_model_does_not_probe_the_acp_catalog() {
    let root = workdir("protocol-manual-model");
    let data = root.join("data");
    fs::create_dir(&data).unwrap();
    // Seed a login-gated agent with passing checks; its catalog fails with needs_login, manual models need no probe.
    let pass = json!({"result": "pass"});
    let settings = json!({
        "custom": [{"id": "gated", "name": "Gated", "detect": STUB, "command": [STUB, "--login", "--rich"]}],
        "agents": {"gated": {"on": true, "models": [], "manual": []}},
        "checks": {"gated": {"stream": pass, "resume": pass, "auto": pass, "read_only": pass, "long": pass, "model": pass}}
    });
    fs::write(data.join("agents.json"), settings.to_string()).unwrap();
    let port = start(&root).await;
    let mut client = Client::connect(port).await;

    assert_eq!(client.fails("agents.list", Some(json!({"catalog": "gated"}))).await, "needs_login");
    client.ok("agents.update", json!({"op": "add_model", "agent": "gated", "model": "manual-1"})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "gated", "model": "manual-1", "on": false})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "gated", "model": "manual-1", "on": true})).await;

    let listed = client.ok("agents.list", json!({})).await;
    let gated = listed["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "gated").unwrap();
    assert_eq!(gated["enabled"]["models"], json!(["manual-1"]));
    assert_eq!(gated["caps"]["auth"], auth(), "a session needing login keeps the handshake's auth methods");
    drop(client);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_list_uses_scan_and_catalog_caches_and_honors_refresh() {
    let root = workdir("protocol-agents-cache");
    let (dir, bin, config) = (root.join("data"), root.join("bin"), ely::home::data_dir(&root));
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&config).unwrap();

    let ver_hits = root.join("ver-hits.txt");
    let acp_hits = root.join("acp-hits.txt");
    let load = root.join("load");
    fs::create_dir_all(&load).unwrap();
    #[cfg(windows)]
    let wrapper = {
        let p = bin.join("fast.cmd");
        let body = format!(
            "@echo off\r\nif \"%~1\"==\"--version\" (\r\n  echo x>>\"{}\"\r\n  echo 1.2.3\r\n  exit /b 0\r\n)\r\necho x>>\"{}\"\r\n\"{}\" --config-models alpha,beta --rich --fork --load \"{}\" %*\r\n",
            ver_hits.display(),
            acp_hits.display(),
            STUB,
            load.display(),
        );
        fs::write(&p, body).unwrap();
        p
    };
    #[cfg(unix)]
    let wrapper = {
        use std::os::unix::fs::PermissionsExt;
        let p = bin.join("fast");
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo x >> \"{}\"\n  echo 1.2.3\n  exit 0\nfi\necho x >> \"{}\"\nexec \"{}\" --config-models alpha,beta --rich --fork --load \"{}\" \"$@\"\n",
            ver_hits.display(),
            acp_hits.display(),
            STUB,
            load.display(),
        );
        fs::write(&p, body).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    let hits = |p: &Path| fs::read_to_string(p).map(|s| s.lines().count()).unwrap_or(0);

    // Seed agents.json with passing checks so background self-check does not race with acp_hits.
    let mut settings = Settings::default();
    let decl = ely::agents::Decl {
        id: "fast".to_owned(),
        name: "Fast".to_owned(),
        detect: "fast".to_owned(),
        command: vec![wrapper.to_string_lossy().into_owned()],
        main: Default::default(),
        worker: Default::default(),
    };
    settings.add_custom(decl.clone()).unwrap();
    let passed = ely::check::ITEMS.into_iter().map(|i| (i, ely::check::Outcome::Pass)).collect();
    settings.set_checks(&decl, passed);
    settings.save(&dir).unwrap();

    let spawn_core = |dir: &Path, bin: &Path, config: &Path| {
        let (root, dir, bin, config) = (root.clone(), dir.to_path_buf(), bin.to_path_buf(), config.to_path_buf());
        async move {
            let core = Core::open(&root, &dir, TOKEN.to_owned(), bin.into_os_string()).unwrap();
            let listener = core.listen(&config).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let task = tokio::spawn(server::serve(listener, core));
            (port, task)
        }
    };

    let (port1, task1) = spawn_core(&dir, &bin, &config).await;
    let mut client = Client::connect(port1).await;

    let first = client.ok("agents.list", json!({})).await;
    let info = first["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "fast").unwrap();
    assert_eq!(info["found"]["version"], json!({"Ok": "1.2.3"}));
    assert_eq!(hits(&ver_hits), 1);

    client.ok("agents.list", json!({})).await;
    assert_eq!(hits(&ver_hits), 1, "cached agents.list must reuse scan cache");

    client.ok("agents.list", json!({"refresh": true})).await;
    assert_eq!(hits(&ver_hits), 2, "refresh=true must re-probe --version");

    let cat1 = client.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!(cat1["catalog"]["models"].as_array().unwrap().len(), 2);
    assert_eq!(cat1["catalog"]["levels"].as_array().unwrap().len(), 3);
    assert!(dir.join("catalog-cache.json").is_file(), "catalog-cache.json must be written");
    assert_eq!(hits(&acp_hits), 1);
    let caps = |list: &Value| list["agents"].as_array().unwrap().iter().find(|a| a["decl"]["id"] == "fast").unwrap()["caps"].clone();
    let modes = json!([{"id": "default", "name": "Default"}, {"id": "read-only", "name": "Read-Only"}, {"id": "plan", "name": "Plan"}, {"id": "agent", "name": "Agent"}]);
    let want = json!({"resume": true, "fork": true, "image": true, "resource": true, "modes": modes, "auth": auth()});
    assert_eq!(caps(&cat1), want);

    client.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!(hits(&acp_hits), 1, "second catalog read must hit cache");

    // Enabling agent and enabling a model from the cached catalog must not re-run --version or ACP.
    client.ok("agents.update", json!({"op": "enable", "id": "fast", "on": true})).await;
    client.ok("agents.update", json!({"op": "model", "agent": "fast", "model": "alpha", "on": true})).await;
    assert_eq!(hits(&ver_hits), 2);
    assert_eq!(hits(&acp_hits), 1);

    // Restart Core against the same data dir: persisted catalog-cache.json still avoids an ACP probe.
    drop(client);
    task1.abort();
    let (port2, task2) = spawn_core(&dir, &bin, &config).await;
    let mut client2 = Client::connect(port2).await;
    let cat2 = client2.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!((&cat2["catalog"], caps(&cat2)), (&cat1["catalog"], want), "caps survive a Core restart");
    assert_eq!(hits(&acp_hits), 1, "persisted catalog-cache.json must survive Core restart");

    client2.ok("agents.list", json!({"catalog": "fast", "refresh": true})).await;
    assert_eq!(hits(&acp_hits), 2, "catalog refresh=true must re-probe ACP");

    // Remove catalog-cache.json and restart Core WITHOUT pre-warming scan cache: cold session.create must still populate catalog-cache.json via the single writer.
    drop(client2);
    task2.abort();
    fs::remove_file(dir.join("catalog-cache.json")).unwrap();
    let project = root.join("proj");
    fs::create_dir_all(&project).unwrap();
    let (port3, task3) = spawn_core(&dir, &bin, &config).await;
    let mut client3 = Client::connect(port3).await;
    let acp_before_session = hits(&acp_hits);
    let sess = client3.ok("session.create", json!({"dir": project, "agent": "fast", "model": "alpha", "text": "hello"})).await;
    let sid = sess["id"].as_str().unwrap().to_owned();
    waiting(&mut client3, &sid, WAIT).await;
    for _ in 0..50 {
        if dir.join("catalog-cache.json").is_file() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(dir.join("catalog-cache.json").is_file(), "cold open_session must opportunistically write catalog-cache.json without prior scan");
    let acp_after_session = hits(&acp_hits);
    assert_eq!(acp_after_session, acp_before_session + 1);
    let cat3 = client3.ok("agents.list", json!({"catalog": "fast"})).await;
    assert_eq!(cat3["catalog"]["current"], json!("alpha"));
    assert_eq!(hits(&acp_hits), acp_after_session, "catalog read after live session must hit opportunistically populated cache");
    client3.ok("session.delete", json!({"session": sid})).await;

    // Even when set_config fails on an invalid thought_level after model succeeds, the newly observed model config is still recorded.
    client3.ok("agents.update", json!({"op": "model", "agent": "fast", "model": "beta", "on": true})).await;
    let sess_bad = client3.ok("session.create", json!({"dir": project, "agent": "fast", "model": "beta", "level": "invalid-level", "text": "hi"})).await;
    let sid_bad = sess_bad["id"].as_str().unwrap().to_owned();
    let deadline = std::time::Instant::now() + WAIT;
    loop {
        let meta = client3.ok("sessions.list", Value::Null).await;
        if meta.as_array().unwrap().iter().find(|s| s["id"] == sid_bad).is_some_and(|s| s["status"] == "stuck") {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "session {sid_bad} never became stuck: {meta}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let cat_deadline = std::time::Instant::now() + WAIT;
    let cat4 = loop {
        let cat = client3.ok("agents.list", json!({"catalog": "fast"})).await;
        if cat["catalog"]["current"] == json!("beta") {
            break cat;
        }
        assert!(std::time::Instant::now() < cat_deadline, "partial open_session failure never updated catalog to beta: {cat}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(cat4["catalog"]["levels"].as_array().unwrap().len(), 3);
    client3.ok("session.delete", json!({"session": sid_bad})).await;

    drop(client3);
    task3.abort();
    fs::remove_dir_all(&root).unwrap();
}

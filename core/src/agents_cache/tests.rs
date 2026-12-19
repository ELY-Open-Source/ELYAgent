use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use agent_client_protocol::v1::schema::{
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelect, SessionConfigSelectOption, SessionConfigSelectOptions,
};

use super::catalog::CATALOG_CACHE_FILE;
use super::*;
use crate::acp::{Caps, Choice};
use crate::agents::{self, Decl, Found, Params};

fn test_decl(id: &str, detect: &str) -> Decl {
    Decl {
        id: id.to_owned(),
        name: id.to_owned(),
        detect: detect.to_owned(),
        command: vec![detect.to_owned(), "acp".to_owned()],
        main: Params::default(),
        worker: Params::default(),
    }
}

fn write_counter_cli(dir: &Path, name: &str, counter: &Path, version: &str) -> PathBuf {
    #[cfg(windows)]
    let path = {
        let p = dir.join(format!("{name}.cmd"));
        let body = format!("@echo off\r\necho x>>\"{}\"\r\necho {version}\r\n", counter.display());
        crate::write_script(&p, &body);
        p
    };
    #[cfg(unix)]
    let path = {
        let p = dir.join(name);
        let body = format!("#!/bin/sh\necho x >> \"{}\"\necho {version}\n", counter.display());
        crate::write_script(&p, &body);
        p
    };
    path
}

fn write_gated_cli(dir: &Path, name: &str, counter: &Path, started: &Path, gate: &Path, version: &str) -> PathBuf {
    #[cfg(windows)]
    let path = {
        let p = dir.join(format!("{name}.cmd"));
        let body = format!(
            "@echo off\r\necho x>>\"{}\"\r\necho go>\"{}\"\r\n:wait\r\nif not exist \"{}\" (\r\n  powershell -NoProfile -Command \"Start-Sleep -Milliseconds 30\"\r\n  goto wait\r\n)\r\necho {version}\r\n",
            counter.display(),
            started.display(),
            gate.display(),
        );
        crate::write_script(&p, &body);
        p
    };
    #[cfg(unix)]
    let path = {
        let p = dir.join(name);
        let body = format!(
            "#!/bin/sh\necho x >> \"{}\"\necho go > \"{}\"\nwhile [ ! -f \"{}\" ]; do sleep 0.03; done\necho {version}\n",
            counter.display(),
            started.display(),
            gate.display(),
        );
        crate::write_script(&p, &body);
        p
    };
    path
}

fn count_lines(path: &Path) -> usize {
    match fs::read_to_string(path) {
        Ok(text) => text.lines().count(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => panic!("read {}: {e}", path.display()),
    }
}

fn make_options(models: &[(&str, &str)], current: &str, levels: &[(&str, &str)], current_level: &str) -> Vec<SessionConfigOption> {
    let model_opts: Vec<_> = models.iter().map(|(id, name)| SessionConfigSelectOption::new((*id).to_owned(), (*name).to_owned())).collect();
    let mut model = SessionConfigOption::new(
        "model",
        "Model",
        SessionConfigKind::Select(SessionConfigSelect::new(current.to_owned(), SessionConfigSelectOptions::Ungrouped(model_opts))),
    );
    model.category = Some(SessionConfigOptionCategory::Model);

    let level_opts: Vec<_> = levels.iter().map(|(id, name)| SessionConfigSelectOption::new((*id).to_owned(), (*name).to_owned())).collect();
    let mut level = SessionConfigOption::new(
        "thought_level",
        "Level",
        SessionConfigKind::Select(SessionConfigSelect::new(current_level.to_owned(), SessionConfigSelectOptions::Ungrouped(level_opts))),
    );
    level.category = Some(SessionConfigOptionCategory::ThoughtLevel);
    vec![model, level]
}

#[tokio::test]
async fn scan_cache_hits_dedups_concurrent_refresh_and_separates_in_place_upgrade() {
    let dir = crate::repo_tmp("scan-cache");
    let counter = dir.join("hits.txt");
    let started = dir.join("started.txt");
    let gate = dir.join("gate.txt");
    let cli = write_gated_cli(&dir, "fakecli", &counter, &started, &gate, "1.0.0");
    let decl = test_decl("fakecli", "fakecli");
    let cache = Arc::new(ScanCache::new());

    // Concurrent refresh=true calls on the same unchanged file share one single-flight probe.
    let c1 = cache.clone();
    let d1 = decl.clone();
    let dir1 = dir.clone();
    let t1 = tokio::spawn(async move { c1.scan(std::slice::from_ref(&d1), dir1.as_os_str(), true).await.unwrap() });
    for _ in 0..200 {
        if started.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(started.exists(), "first refresh probe must be running");
    let c2 = cache.clone();
    let d2 = decl.clone();
    let dir2 = dir.clone();
    let t2 = tokio::spawn(async move { c2.scan(std::slice::from_ref(&d2), dir2.as_os_str(), true).await.unwrap() });
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    fs::write(&gate, b"open").unwrap();
    let (r1, r2) = (t1.await.unwrap(), t2.await.unwrap());
    assert_eq!(r1[0].version, Ok("1.0.0".to_owned()));
    assert_eq!(r2[0].version, Ok("1.0.0".to_owned()));
    assert_eq!(count_lines(&counter), 1, "concurrent refresh=true probes must single-flight into one process");

    // Cached read hits without spawning.
    let hit = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
    assert_eq!(hit[0].version, Ok("1.0.0".to_owned()));
    assert_eq!(count_lines(&counter), 1);

    // In-place upgrade v1 -> v2 while v1 probe is in-flight: new caller must NOT join v1 and must observe v2.
    fs::remove_file(&started).unwrap();
    fs::remove_file(&gate).unwrap();
    let c3 = cache.clone();
    let d3 = decl.clone();
    let dir3 = dir.clone();
    let t_v1 = tokio::spawn(async move { c3.scan(std::slice::from_ref(&d3), dir3.as_os_str(), true).await.unwrap() });
    for _ in 0..200 {
        if started.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(started.exists(), "v1 probe must be running");
    write_counter_cli(&dir, "fakecli", &counter, "2.0.0-upgraded");
    let v2_res = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
    assert_eq!(v2_res[0].version, Ok("2.0.0-upgraded".to_owned()), "caller after in-place upgrade must not reuse v1 probe");
    fs::write(&gate, b"open").unwrap();
    t_v1.await.unwrap();
    let after = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
    assert_eq!(after[0].version, Ok("2.0.0-upgraded".to_owned()), "late v1 completion must not clobber v2 cache");

    fs::remove_file(&cli).unwrap();
    let gone = cache.scan(std::slice::from_ref(&decl), dir.as_os_str(), false).await.unwrap();
    assert!(gone.is_empty(), "removed CLI must disappear immediately via which_in");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn catalog_cache_merges_concurrent_models_blocks_stale_resurrection_and_recovers_corrupt_file() {
    let dir = crate::repo_tmp("catalog-cache");
    let decl = test_decl("claude", "claude");
    let found = Found { id: "claude".to_owned(), path: PathBuf::from("/bin/claude"), version: Ok("1.0".to_owned()) };

    let cache = CatalogCache::load(&dir);
    let opts_a = make_options(&[("alpha", "Alpha"), ("beta", "Beta")], "alpha", &[("low", "Low"), ("high", "High")], "high");
    let opts_b = make_options(&[("alpha", "Alpha"), ("beta", "Beta")], "beta", &[("med", "Med")], "med");
    let opts_a_old = make_options(&[("alpha", "Alpha"), ("beta", "Beta")], "alpha", &[("stale", "Stale")], "stale");

    // Allocate generations: alpha_old(1) < alpha_new(2) < beta(3); beta finishes first, then alpha_new, then alpha_old.
    let g_old = cache.next_generation();
    let g_alpha = cache.next_generation();
    let g_beta = cache.next_generation();
    cache.merge_options(decl.clone(), found.clone(), &opts_b, g_beta, g_beta);
    cache.merge_options(decl.clone(), found.clone(), &opts_a, g_alpha, g_alpha);
    assert_eq!(cache.get(&decl, &found).unwrap().current.as_deref(), Some("beta"));
    assert_eq!(cache.levels_for(&decl, &found, "alpha").unwrap().len(), 2, "concurrent alpha levels must not be dropped when beta finished first");

    // Same-value refresh on alpha advances alpha's level seq; late g_old must NOT overwrite g_alpha.
    let g_alpha_same = cache.next_generation();
    cache.merge_options(decl.clone(), found.clone(), &opts_a, g_alpha_same, g_alpha_same);
    cache.merge_options(decl.clone(), found.clone(), &opts_a_old, g_old, g_old);

    let reloaded = CatalogCache::load(&dir);
    assert_eq!(reloaded.levels_for(&decl, &found, "alpha").unwrap().len(), 2);
    assert_eq!(reloaded.levels_for(&decl, &found, "beta").unwrap().len(), 1);
    let active = reloaded.get(&decl, &found).unwrap();
    assert_eq!(active.current.as_deref(), Some("alpha"));
    assert_eq!(active.levels.len(), 2);

    let upgraded = Found { version: Ok("2.0".to_owned()), ..found.clone() };
    assert!(reloaded.get(&decl, &upgraded).is_none(), "upgraded version must invalidate cached catalog");
    let (stale_cat, fresh) = reloaded.get_with_stale(&decl, &upgraded).expect("same-path patch bump must serve stale-while-revalidate");
    assert!(!fresh);
    assert_eq!(stale_cat.models.len(), 2);
    let moved = Found { path: PathBuf::from("/opt/bin/claude"), ..upgraded.clone() };
    assert!(reloaded.get_with_stale(&decl, &moved).is_none(), "moved executable path must not reuse stale catalog");
    let silent = Found { version: Err("--version printed nothing".to_owned()), ..found.clone() };
    let silent_gen = reloaded.next_generation();
    reloaded.merge_options(decl.clone(), silent.clone(), &opts_a, silent_gen, silent_gen);
    assert!(reloaded.get(&decl, &silent).is_none(), "T17: a CLI without a version may have changed under the same failure");
    assert!(reloaded.models(&decl, &silent).is_none() && reloaded.levels_for(&decl, &silent, "alpha").is_none());
    assert!(reloaded.get_with_stale(&decl, &silent).is_some_and(|(_, fresh)| !fresh), "shown, but refreshed");

    let stale_gen = reloaded.next_generation();
    reloaded.remove("claude");
    reloaded.merge_options(decl.clone(), found.clone(), &opts_a, stale_gen, stale_gen);
    assert!(CatalogCache::load(&dir).get(&decl, &found).is_none(), "remove must persist deletion and block stale merges");

    fs::write(dir.join(CATALOG_CACHE_FILE), b"{not-json").unwrap();
    let recovered = CatalogCache::load(&dir);
    assert!(recovered.get(&decl, &found).is_none(), "corrupt file must degrade to empty cache");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn merge_options_separates_spawn_identity_guard_from_same_cli_write_order() {
    let dir = crate::repo_tmp("catalog-seq-split");
    let decl = test_decl("claude", "claude");
    let found_v1 = Found { id: "claude".to_owned(), path: PathBuf::from("/bin/claude"), version: Ok("1.0".to_owned()) };
    let found_v2 = Found { version: Ok("2.0".to_owned()), ..found_v1.clone() };
    let opts_m1 = make_options(&[("m1", "M1"), ("m2", "M2")], "m1", &[("low", "Low"), ("high", "High")], "high");
    let opts_m2 = make_options(&[("m1", "M1"), ("m2", "M2")], "m2", &[("med", "Med")], "med");
    let opts_v2 = make_options(&[("m1", "M1"), ("m2", "M2"), ("m3", "M3")], "m1", &[("low", "Low")], "low");

    // 1. Same CLI/version: hot process spawns at seq=1, refresh runs at seq=2, hot switch to m2 uses write_seq=3 and updates current/levels.
    let cache = CatalogCache::load(&dir);
    let spawn_v1 = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m1, spawn_v1, spawn_v1);
    let refresh_v1 = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), refresh_v1, refresh_v1);
    let write_m2 = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_v1, write_m2);
    let got = cache.get(&decl, &found_v1).unwrap();
    assert_eq!(got.current.as_deref(), Some("m2"));
    assert_eq!(got.levels.len(), 1);

    // 1b. T60a: a v2 probe that started before the v1 process's latest write still replaces the v1 entry.
    let probe_v2 = cache.next_generation();
    let hot_v1 = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m1, spawn_v1, hot_v1);
    cache.store_catalog(decl.clone(), found_v2.clone(), &agents::read(&opts_v2), probe_v2, probe_v2);
    assert_eq!(cache.get(&decl, &found_v2).map(|c| c.models.len()), Some(3), "an old process's fresh write seq does not outrank a newer CLI");

    // 2. Upgraded CLI v2 written at newer seq blocks old v1 process even when v1 allocates a newer write_seq.
    let refresh_v2 = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v2.clone(), &agents::read(&opts_v2), refresh_v2, refresh_v2);
    let late_v1_write = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_v1, late_v1_write);
    let got_v2 = cache.get(&decl, &found_v2).unwrap();
    assert_eq!(got_v2.models.len(), 3);
    assert_eq!(got_v2.current.as_deref(), Some("m1"));
    assert!(cache.levels_for(&decl, &found_v2, "m2").is_none());

    // 3. Deleted and re-added with identical (decl, found) blocks old process launched before deletion even with a fresh write_seq.
    let spawn_before_del = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), spawn_before_del, spawn_before_del);
    cache.remove("claude");
    let readd_seq = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), readd_seq, readd_seq);
    let blocked_write = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_before_del, blocked_write);
    assert_eq!(cache.get(&decl, &found_v1).unwrap().current.as_deref(), Some("m1"));

    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn caps_keep_the_newest_handshake_apart_from_the_model_catalog() {
    let dir = crate::repo_tmp("catalog-caps");
    let decl = test_decl("claude", "claude");
    let found = Found { id: "claude".to_owned(), path: PathBuf::from("/bin/claude"), version: Ok("1.0".to_owned()) };
    let upgraded = Found { version: Ok("2.0".to_owned()), ..found.clone() };
    let plan = vec![Choice { id: "plan".to_owned(), name: "Plan".to_owned() }];
    let login = vec![crate::acp::Auth { id: "login".to_owned(), name: "Log in".to_owned(), terminal: None }];
    let opened = Caps { fork: true, modes: plan.clone(), ..Caps::default() };
    let cache = CatalogCache::load(&dir);
    let (old, probe, relogin) = (cache.next_generation(), cache.next_generation(), cache.next_generation());
    cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, probe, probe);
    assert!(cache.get(&decl, &found).is_none() && cache.caps(&decl, &found) == Some(opened.clone()), "caps need no model options");
    cache.store_caps(&decl, &found, Caps { auth: login.clone(), ..Caps::default() }, Opening::NeedsLogin, relogin, relogin);
    let needs_login = Caps { auth: login, modes: plan, ..Caps::default() };
    assert_eq!(cache.caps(&decl, &found), Some(needs_login.clone()), "a newer failed session's handshake wins and keeps known modes");
    assert!(cache.login(&decl, &found), "a needs-login handshake marks the agent");
    cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, old, old);
    assert_eq!(cache.caps(&decl, &found), Some(needs_login.clone()), "a late older probe is dropped");
    assert!(cache.login(&decl, &found), "a late older probe keeps the login mark");
    assert_eq!(CatalogCache::load(&dir).caps(&decl, &found), Some(needs_login.clone()), "caps persist");
    assert!(CatalogCache::load(&dir).login(&decl, &found), "the login mark persists");
    let failed = cache.next_generation();
    cache.store_caps(&decl, &found, needs_login.clone(), Opening::Failed, failed, failed);
    assert!(cache.login(&decl, &found), "another failure keeps the login mark");
    let signed = cache.next_generation();
    cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, signed, signed);
    assert!(!cache.login(&decl, &found), "an opened session clears the login mark");
    cache.mark_login(&decl, &found, old);
    assert!(!cache.login(&decl, &found), "an older prompt failure is dropped");
    cache.mark_login(&decl, &found, cache.next_generation());
    assert!(cache.login(&decl, &found), "a newer prompt failure marks the agent");
    assert!(cache.caps(&decl, &upgraded).is_none(), "an upgraded CLI has no caps until probed");
    cache.mark_login(&decl, &upgraded, cache.next_generation());
    assert!(!cache.login(&decl, &upgraded), "a prompt failure without recorded caps writes nothing");
    let v2 = cache.next_generation();
    cache.store_caps(&decl, &upgraded, Caps::default(), Opening::Opened, v2, v2);
    cache.store_caps(&decl, &found, Caps::default(), Opening::Opened, old, old);
    assert_eq!(cache.caps(&decl, &upgraded), Some(Caps::default()), "a late probe of an older CLI does not replace a newer one");
    let late = cache.next_generation();
    cache.store_caps(&decl, &upgraded, Caps::default(), Opening::NeedsLogin, late, late);
    cache.remove("claude");
    assert!(CatalogCache::load(&dir).caps(&decl, &found).is_none(), "remove drops caps");
    let again = cache.next_generation();
    cache.store_caps(&decl, &upgraded, Caps::default(), Opening::Failed, again, again);
    assert!(!cache.login(&decl, &upgraded), "an agent added again does not inherit the login mark");
    fs::write(dir.join(CATALOG_CACHE_FILE), br#"{"claude": {}}"#).unwrap();
    assert!(CatalogCache::load(&dir).get(&decl, &found).is_none(), "an old flat file reads as empty");
    fs::remove_dir_all(&dir).unwrap();
}

/// Waits until `path` has `n` lines.
async fn lines(path: &Path, n: usize) {
    let start = std::time::Instant::now();
    while count_lines(path) < n {
        assert!(start.elapsed() < std::time::Duration::from_secs(60), "{} has {} lines, want {n}", path.display(), count_lines(path));
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// V43: refreshes join a running probe of the same declaration and CLI, a finished login makes later calls start their own, and a needs-login agent is probed instead of served from the cache.
#[tokio::test]
async fn refreshes_share_one_catalog_probe_and_a_login_starts_a_new_one() {
    let dir = crate::repo_tmp("catalog-flight");
    let (counter, started, gate) = (dir.join("count"), dir.join("started"), dir.join("gate"));
    let cli = write_gated_cli(&dir, "fake-agent", &counter, &started, &gate, "1");
    let decl = Decl { command: vec![cli.display().to_string()], ..test_decl("fake", "fake-agent") };
    let found = Found { id: "fake".to_owned(), path: cli.clone(), version: Ok("1".to_owned()) };
    let cache = CatalogCache::load(&dir);
    let probe = |refresh: bool| {
        let (cache, decl, found, dir) = (cache.clone(), decl.clone(), found.clone(), dir.clone());
        let seq = cache.next_generation();
        tokio::spawn(async move { cache.load_or_probe(&decl, &found, &dir, refresh, seq).await.map(|c| c.models.len()).map_err(|e| e.to_string()) })
    };
    let first = probe(true);
    lines(&counter, 1).await;
    let mut second = std::pin::pin!(probe(true));
    assert!(tokio::time::timeout(std::time::Duration::from_millis(300), &mut second).await.is_err(), "the second refresh waits for the running probe");
    fs::write(&gate, "go").unwrap();
    let (a, b) = (first.await.unwrap(), second.await.unwrap());
    assert!(a.is_err() && a == b, "both refreshes get the one probe's result: {a:?} {b:?}");
    assert_eq!(count_lines(&counter), 1, "two refreshes at once start one probe");

    fs::remove_file(&gate).unwrap();
    let before = probe(false);
    lines(&counter, 2).await;
    cache.forget_probe("fake");
    let after = probe(true);
    lines(&counter, 3).await;
    fs::write(&gate, "go").unwrap();
    assert!(before.await.unwrap().is_err() && after.await.unwrap().is_err());
    assert_eq!(count_lines(&counter), 3, "a refresh after a login starts its own probe");

    let catalog = agents::Catalog { models: vec![Choice { id: "m".to_owned(), name: "M".to_owned() }], current: Some("m".to_owned()), levels: Vec::new() };
    let seq = cache.next_generation();
    cache.store_catalog(decl.clone(), found.clone(), &catalog, seq, seq);
    cache.store_caps(&decl, &found, Caps::default(), Opening::NeedsLogin, seq, seq);
    assert_eq!(probe(false).await.unwrap(), Ok(1), "a cached catalog with caps is served without a probe");
    assert!(probe(cache.login(&decl, &found)).await.unwrap().is_err(), "a needs-login warm-up probes again");
    assert_eq!(count_lines(&counter), 4);
    fs::remove_dir_all(&dir).unwrap();
}

/// V43: a refresh joins the running probe of its own CLI version even after a probe of another version started.
#[tokio::test]
async fn a_refresh_joins_the_probe_of_its_version_after_another_version_started() {
    let dir = crate::repo_tmp("catalog-aba");
    let (counter, started, gate) = (dir.join("count"), dir.join("started"), dir.join("gate"));
    let cli = write_gated_cli(&dir, "fake-agent", &counter, &started, &gate, "1");
    let decl = Decl { command: vec![cli.display().to_string()], ..test_decl("fake", "fake-agent") };
    let cache = CatalogCache::load(&dir);
    let probe = |version: &str| {
        let found = Found { id: "fake".to_owned(), path: cli.clone(), version: Ok(version.to_owned()) };
        let (cache, decl, dir) = (cache.clone(), decl.clone(), dir.clone());
        let seq = cache.next_generation();
        tokio::spawn(async move { cache.load_or_probe(&decl, &found, &dir, true, seq).await.map(|c| c.models.len()).map_err(|e| e.to_string()) })
    };
    let a = probe("1");
    lines(&counter, 1).await;
    let b = probe("2");
    lines(&counter, 2).await;
    let mut again = std::pin::pin!(probe("1"));
    assert!(tokio::time::timeout(std::time::Duration::from_millis(300), &mut again).await.is_err(), "the refresh of version 1 waits for its running probe");
    assert_eq!(count_lines(&counter), 2, "a refresh of version 1 joins its probe while version 2's runs");
    fs::write(&gate, "go").unwrap();
    let (a, b, again) = (a.await.unwrap(), b.await.unwrap(), again.await.unwrap());
    assert!(a.is_err() && b.is_err() && a == again, "the joined refresh gets its probe's result: {a:?} {again:?}");
    assert_eq!(count_lines(&counter), 2);
    fs::remove_dir_all(&dir).unwrap();
}

/// V43: agents probed under one call generation, as in one warm-up batch, keep their own probes; one ending leaves the other joinable.
#[tokio::test]
async fn probes_sharing_a_call_generation_end_one_by_one() {
    let dir = crate::repo_tmp("catalog-batch");
    let agent = |id: &str| {
        let (counter, started, gate) = (dir.join(format!("{id}.count")), dir.join(format!("{id}.started")), dir.join(format!("{id}.gate")));
        let cli = write_gated_cli(&dir, id, &counter, &started, &gate, "1");
        let decl = Decl { command: vec![cli.display().to_string()], ..test_decl(id, id) };
        let found = Found { id: id.to_owned(), path: cli, version: Ok("1".to_owned()) };
        (decl, found, counter, gate)
    };
    let (a, b) = (agent("alpha"), agent("beta"));
    let cache = CatalogCache::load(&dir);
    let probe = |(decl, found): (&Decl, &Found), seq: u64| {
        let (cache, decl, found, dir) = (cache.clone(), decl.clone(), found.clone(), dir.clone());
        tokio::spawn(async move { cache.load_or_probe(&decl, &found, &dir, true, seq).await.map(|c| c.models.len()).map_err(|e| e.to_string()) })
    };
    let batch = cache.next_generation();
    let (first_a, first_b) = (probe((&a.0, &a.1), batch), probe((&b.0, &b.1), batch));
    lines(&a.2, 1).await;
    lines(&b.2, 1).await;
    fs::write(&a.3, "go").unwrap();
    assert!(first_a.await.unwrap().is_err());
    let mut again = std::pin::pin!(probe((&b.0, &b.1), cache.next_generation()));
    assert!(tokio::time::timeout(std::time::Duration::from_millis(300), &mut again).await.is_err(), "the refresh of beta waits for its running probe");
    fs::write(&b.3, "go").unwrap();
    let (first_b, again) = (first_b.await.unwrap(), again.await.unwrap());
    assert!(first_b.is_err() && first_b == again, "the refresh joins beta's probe: {first_b:?} {again:?}");
    assert_eq!(count_lines(&b.2), 1, "alpha ending leaves beta's probe joinable");
    fs::remove_dir_all(&dir).unwrap();
}

#[tokio::test]
#[ignore = "benchmarks real host PATH latency"]
async fn bench_real_path_scan_cold_vs_cached() {
    let path = std::env::var_os("PATH").expect("PATH");
    let decls = crate::agents::builtin();
    let cache = Arc::new(ScanCache::new());
    let t0 = std::time::Instant::now();
    let cold = cache.scan(&decls, &path, false).await.unwrap();
    let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let mut warm_ms = Vec::new();
    for _ in 0..5 {
        let t = std::time::Instant::now();
        let warm = cache.scan(&decls, &path, false).await.unwrap();
        assert_eq!(warm.len(), cold.len());
        warm_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    eprintln!("REAL PATH BENCH: found={} cold={cold_ms:.1}ms warm_ms={warm_ms:.2?}", cold.len());
}

/// I29 (B196): storing models and caps for an agent whose path is not UTF-8 never panics; the save is skipped with a warning and the last saved file stays whole.
#[test]
fn a_non_utf8_agent_path_never_panics_a_save() {
    let dir = crate::repo_tmp("catalog-utf8");
    let cache = CatalogCache::load(&dir);
    let catalog = agents::Catalog { models: vec![Choice { id: "m".to_owned(), name: "M".to_owned() }], current: Some("m".to_owned()), levels: Vec::new() };
    let good = Found { id: "good".to_owned(), path: dir.join("good"), version: Ok("1".to_owned()) };
    let first = cache.next_generation();
    cache.store_catalog(test_decl("good", "good"), good.clone(), &catalog, first, first);
    let saved = fs::read(dir.join(CATALOG_CACHE_FILE)).unwrap();
    #[cfg(unix)]
    let odd = std::path::PathBuf::from(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(b"/opt/\xff/agent"));
    #[cfg(windows)]
    let odd = std::path::PathBuf::from(<std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0x43, 0x3a, 0x5c, 0xd800]));
    assert!(odd.to_str().is_none());
    let bad = Found { id: "bad".to_owned(), path: odd, version: Ok("1".to_owned()) };
    let decl = test_decl("bad", "bad");
    let odd_seq = cache.next_generation();
    cache.store_catalog(decl.clone(), bad.clone(), &catalog, odd_seq, odd_seq);
    cache.store_caps(&decl, &bad, Caps::default(), Opening::NeedsLogin, odd_seq, odd_seq);
    assert!(cache.login(&decl, &bad), "the in-memory state still records it");
    assert_eq!(fs::read(dir.join(CATALOG_CACHE_FILE)).unwrap(), saved, "the saved file is left as it was");
    assert!(CatalogCache::load(&dir).get(&test_decl("good", "good"), &good).is_some());
    fs::remove_dir_all(&dir).unwrap();
}

/// I29: concurrent saves through the temporary-file-and-rename writer all succeed and leave a reader only whole files, each one a writer wrote; the file never goes missing (Windows denies opening it while a rename replaces it).
#[test]
fn concurrent_saves_leave_only_whole_files() {
    let dir = crate::repo_tmp("catalog-atomic");
    let path = dir.join(CATALOG_CACHE_FILE);
    let bodies: Vec<Vec<u8>> = (0..4u8).map(|k| vec![b'a' + k; 256 * 1024]).collect();
    crate::home::write_file(&path, &bodies[0]).unwrap();
    let stop = std::sync::atomic::AtomicBool::new(false);
    let (wrote, read) = std::thread::scope(|s| {
        let writers: Vec<_> = bodies.iter().map(|body| s.spawn(|| (0..40).try_fold(0, |n, _| crate::home::write_file(&path, body).map(|()| n + 1)))).collect();
        let reader = s.spawn(|| {
            let mut seen = 0;
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                let got = match fs::read(&path) {
                    Err(e) if cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied => continue,
                    got => got.unwrap(),
                };
                assert!(bodies.contains(&got), "a reader saw a partial or mixed file of {} bytes", got.len());
                seen += 1;
            }
            seen
        });
        let wrote: Vec<_> = writers.into_iter().map(|w| w.join()).collect();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        (wrote, reader.join())
    });
    let wrote: usize = wrote.into_iter().map(|w| w.expect("writer thread").expect("write")).sum();
    let read = read.expect("reader thread");
    let left: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
    fs::remove_dir_all(&dir).unwrap();
    assert!(wrote == 160 && read >= 10, "wrote {wrote}, read {read}");
    assert_eq!(left, [std::ffi::OsString::from(CATALOG_CACHE_FILE)], "no temporary file is left");
}

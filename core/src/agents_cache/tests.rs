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
        fs::write(&p, body).unwrap();
        p
    };
    #[cfg(unix)]
    let path = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join(name);
        let body = format!("#!/bin/sh\necho x >> \"{}\"\necho {version}\n", counter.display());
        fs::write(&p, body).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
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
        fs::write(&p, body).unwrap();
        p
    };
    #[cfg(unix)]
    let path = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join(name);
        let body = format!(
            "#!/bin/sh\necho x >> \"{}\"\necho go > \"{}\"\nwhile [ ! -f \"{}\" ]; do sleep 0.03; done\necho {version}\n",
            counter.display(),
            started.display(),
            gate.display(),
        );
        fs::write(&p, body).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    path
}

fn count_lines(path: &Path) -> usize {
    fs::read_to_string(path).map(|s| s.lines().count()).unwrap_or(0)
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
    let _ = t_v1.await.unwrap();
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
    assert_eq!(reloaded.models_with_stale(&decl, &upgraded).unwrap().len(), 2);
    let moved = Found { path: PathBuf::from("/opt/bin/claude"), ..upgraded.clone() };
    assert!(reloaded.get_with_stale(&decl, &moved).is_none(), "moved executable path must not reuse stale catalog");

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
    cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), refresh_v1);
    let write_m2 = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_v1, write_m2);
    let got = cache.get(&decl, &found_v1).unwrap();
    assert_eq!(got.current.as_deref(), Some("m2"));
    assert_eq!(got.levels.len(), 1);

    // 2. Upgraded CLI v2 written at newer seq blocks old v1 process even when v1 allocates a newer write_seq.
    let refresh_v2 = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v2.clone(), &agents::read(&opts_v2), refresh_v2);
    let late_v1_write = cache.next_generation();
    cache.merge_options(decl.clone(), found_v1.clone(), &opts_m2, spawn_v1, late_v1_write);
    let got_v2 = cache.get(&decl, &found_v2).unwrap();
    assert_eq!(got_v2.models.len(), 3);
    assert_eq!(got_v2.current.as_deref(), Some("m1"));
    assert!(cache.levels_for(&decl, &found_v2, "m2").is_none());

    // 3. Deleted and re-added with identical (decl, found) blocks old process launched before deletion even with a fresh write_seq.
    let spawn_before_del = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), spawn_before_del);
    cache.remove("claude");
    let readd_seq = cache.next_generation();
    cache.store_catalog(decl.clone(), found_v1.clone(), &agents::read(&opts_m1), readd_seq);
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
    cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, probe);
    assert!(cache.get(&decl, &found).is_none() && cache.caps(&decl, &found) == Some(opened.clone()), "caps need no model options");
    cache.store_caps(&decl, &found, Caps { auth: login.clone(), ..Caps::default() }, Opening::NeedsLogin, relogin);
    let needs_login = Caps { auth: login, modes: plan, ..Caps::default() };
    assert_eq!(cache.caps(&decl, &found), Some(needs_login.clone()), "a newer failed session's handshake wins and keeps known modes");
    assert!(cache.login(&decl, &found), "a needs-login handshake marks the agent");
    cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, old);
    assert_eq!(cache.caps(&decl, &found), Some(needs_login.clone()), "a late older probe is dropped");
    assert!(cache.login(&decl, &found), "a late older probe keeps the login mark");
    assert_eq!(CatalogCache::load(&dir).caps(&decl, &found), Some(needs_login.clone()), "caps persist");
    assert!(CatalogCache::load(&dir).login(&decl, &found), "the login mark persists");
    let failed = cache.next_generation();
    cache.store_caps(&decl, &found, needs_login.clone(), Opening::Failed, failed);
    assert!(cache.login(&decl, &found), "another failure keeps the login mark");
    let signed = cache.next_generation();
    cache.store_caps(&decl, &found, opened.clone(), Opening::Opened, signed);
    assert!(!cache.login(&decl, &found), "an opened session clears the login mark");
    cache.mark_login(&decl, &found, old);
    assert!(!cache.login(&decl, &found), "an older prompt failure is dropped");
    cache.mark_login(&decl, &found, cache.next_generation());
    assert!(cache.login(&decl, &found), "a newer prompt failure marks the agent");
    assert!(cache.caps(&decl, &upgraded).is_none(), "an upgraded CLI has no caps until probed");
    cache.mark_login(&decl, &upgraded, cache.next_generation());
    assert!(!cache.login(&decl, &upgraded), "a prompt failure without recorded caps writes nothing");
    let v2 = cache.next_generation();
    cache.store_caps(&decl, &upgraded, Caps::default(), Opening::Opened, v2);
    cache.store_caps(&decl, &found, Caps::default(), Opening::Opened, old);
    assert_eq!(cache.caps(&decl, &upgraded), Some(Caps::default()), "a late probe of an older CLI does not replace a newer one");
    cache.store_caps(&decl, &upgraded, Caps::default(), Opening::NeedsLogin, cache.next_generation());
    cache.remove("claude");
    assert!(CatalogCache::load(&dir).caps(&decl, &found).is_none(), "remove drops caps");
    cache.store_caps(&decl, &upgraded, Caps::default(), Opening::Failed, cache.next_generation());
    assert!(!cache.login(&decl, &upgraded), "an agent added again does not inherit the login mark");
    fs::write(dir.join(CATALOG_CACHE_FILE), br#"{"claude": {}}"#).unwrap();
    assert!(CatalogCache::load(&dir).get(&decl, &found).is_none(), "an old flat file reads as empty");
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

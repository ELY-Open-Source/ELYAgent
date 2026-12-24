use std::path::PathBuf;
use std::time::Duration;

use proptest::collection::{btree_map, vec};
use proptest::prelude::*;
use proptest::sample::select;

use super::*;
use crate::check::{ITEMS, Outcome};

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

/// A fresh directory per generated case under the repo's `.tmp`.
fn case_dir(name: &str) -> PathBuf {
    static CASE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = CASE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    crate::repo_tmp(&format!("{name}-{n}"))
}

fn builtin_ids() -> Vec<String> {
    builtin().into_iter().map(|d| d.id).collect()
}

fn id() -> impl Strategy<Value = String> {
    prop_oneof![
        3 => select(builtin_ids()),
        4 => select(vec!["mine", "other", "x-1", "my-agent"]).prop_map(str::to_owned),
        1 => "[a-z0-9-]{1,5}",
        1 => select(vec!["", "Mine", "a_b", "a b", "ü"]).prop_map(str::to_owned),
    ]
}

fn text() -> impl Strategy<Value = String> {
    prop_oneof![4 => "[a-z][a-z0-9-]{0,5}", 1 => select(vec!["", " ", "a b", "\t"]).prop_map(str::to_owned)]
}

fn params() -> impl Strategy<Value = Params> {
    let arg = prop_oneof![3 => "[a-z-]{1,4}", 1 => Just(String::new())];
    (prop::option::of(text()), vec(arg, 0..2)).prop_map(|(mode, args)| Params { mode, args })
}

fn decl() -> impl Strategy<Value = Decl> {
    let name = prop_oneof![4 => "[A-Z][a-z]{0,5}", 1 => Just(" ".to_owned())];
    (id(), name, text(), vec(text(), 1..3), params(), params()).prop_map(|(id, name, detect, command, main, worker)| Decl { id, name, detect, command, main, worker })
}

fn model() -> impl Strategy<Value = String> {
    prop_oneof![4 => "[a-z0-9.-]{1,6}", 1 => select(vec!["", "a b", "é"]).prop_map(str::to_owned)]
}

fn enabled() -> impl Strategy<Value = Enabled> {
    (any::<bool>(), vec(model(), 0..3), vec(model(), 0..2)).prop_map(|(on, models, manual)| Enabled { on, models, manual })
}

fn checks() -> impl Strategy<Value = Checks> {
    vec(any::<bool>(), ITEMS.len()).prop_map(|passes| ITEMS.into_iter().zip(passes).map(|(i, p)| (i, if p { Outcome::Pass } else { Outcome::Fail { detail: "x".into() } })).collect())
}

fn settings() -> impl Strategy<Value = Settings> {
    (vec(decl(), 0..4), btree_map(id(), enabled(), 0..4), btree_map(id(), checks(), 0..3)).prop_map(|(custom, agents, checks)| Settings { custom, agents, checks })
}

#[derive(Debug, Clone)]
enum Edit {
    Add(Decl),
    Remove(String),
    Agent(String, bool, Vec<String>),
    Model(String, String, bool, Vec<String>),
    AddModel(String, String),
    Checks(usize, Checks),
}

fn edit() -> impl Strategy<Value = Edit> {
    prop_oneof![
        3 => decl().prop_map(Edit::Add),
        1 => id().prop_map(Edit::Remove),
        3 => (id(), any::<bool>(), vec(id(), 0..3)).prop_map(|(id, on, found)| Edit::Agent(id, on, found)),
        2 => (id(), model(), any::<bool>(), vec(model(), 0..3)).prop_map(|(id, m, on, catalog)| Edit::Model(id, m, on, catalog)),
        1 => (id(), model()).prop_map(|(id, m)| Edit::AddModel(id, m)),
        1 => (0..4usize, checks()).prop_map(|(i, c)| Edit::Checks(i, c)),
    ]
}

/// What a later release leaves in a file: an added agent whose id a built-in now has, or an entry for an id nothing declares (skipped when an added agent has that id).
#[derive(Debug, Clone)]
enum Artifact {
    Taken(usize, String),
    Enabled(String, Enabled),
    Checked(String, Checks),
}

fn artifact() -> impl Strategy<Value = Artifact> {
    let gone = select(vec!["gone", "old-agent", "x-9"]).prop_map(str::to_owned);
    prop_oneof![
        2 => (0..4usize, select(builtin_ids())).prop_map(|(i, id)| Artifact::Taken(i, id)),
        1 => (gone.clone(), enabled()).prop_map(|(id, e)| Artifact::Enabled(id, e)),
        1 => (gone, checks()).prop_map(|(id, c)| Artifact::Checked(id, c)),
    ]
}

fn apply(s: &mut Settings, edit: Edit) -> Result<(), AgentError> {
    let found = |ids: &[String]| ids.iter().map(|id| Found { id: id.clone(), path: PathBuf::from(id), version: Ok("1".into()) }).collect::<Vec<_>>();
    match edit {
        Edit::Add(d) => s.add_custom(d),
        Edit::Remove(id) => s.remove_custom(&id),
        Edit::Agent(id, on, ids) => s.set_agent(&id, on, &found(&ids)),
        Edit::Model(id, m, on, catalog) => s.set_model(&id, &m, on, &catalog.iter().map(|c| Choice { id: c.clone(), name: c.clone() }).collect::<Vec<_>>()),
        Edit::AddModel(id, m) => s.add_model(&id, &m),
        Edit::Checks(i, c) => {
            if let Some(d) = s.custom.get(i).cloned() {
                assert!(s.set_checks(&d, c), "the checks of an added agent are kept");
            }
            Ok(())
        }
    }
}

/// The upgrade rule as the invariant states it, apart from the code.
fn upgraded(mut s: Settings) -> Settings {
    let builtin = builtin_ids();
    s.custom.retain(|d| !builtin.contains(&d.id));
    let declared: Vec<String> = builtin.into_iter().chain(s.custom.iter().map(|d| d.id.clone())).collect();
    s.agents.retain(|id, _| declared.contains(id));
    s.checks.retain(|id, _| s.custom.iter().any(|d| d.id == *id));
    s
}

fn write(dir: &Path, s: &Settings) {
    std::fs::write(dir.join(SETTINGS), serde_json::to_vec(s).unwrap()).unwrap();
}

proptest! {
    #![proptest_config(config(256))]

    /// I28: an edit that succeeds leaves settings that pass the load rules, one that fails changes nothing, adding an agent follows the same rules as loading it, and a saved file loads back as saved, also once a later release adds built-ins with its ids or drops declarations it names.
    #[test]
    fn i28_edits_keep_every_file_loadable_and_upgrades_never_stop_loading(edits in vec(edit(), 0..12), artifacts in vec(artifact(), 0..3)) {
        let mut s = Settings::default();
        for e in edits {
            let before = s.clone();
            if let Edit::Add(d) = &e {
                let mut appended = before.clone();
                appended.custom.push(d.clone());
                prop_assert_eq!(before.clone().add_custom(d.clone()).is_ok(), appended.checked().is_ok(), "add and load disagree on {:?}", d);
            }
            match apply(&mut s, e.clone()) {
                Ok(()) => prop_assert!(s.clone().checked().is_ok(), "{:?} left settings that do not load: {:?}", e, s),
                Err(_) => prop_assert_eq!(&s, &before, "a failed {:?} changed the settings", e),
            }
        }
        let dir = case_dir("prop-agents");
        s.save(&dir).unwrap();
        prop_assert_eq!(&Settings::load(&dir).unwrap(), &s);
        let mut old = s.clone();
        for a in artifacts {
            match a {
                Artifact::Taken(i, id) if i < old.custom.len() && !old.agents.contains_key(&id) => {
                    let was = std::mem::replace(&mut old.custom[i].id, id.clone());
                    if let Some(e) = old.agents.remove(&was) {
                        old.agents.insert(id.clone(), e);
                    }
                    if let Some(c) = old.checks.remove(&was) {
                        old.checks.insert(id, c);
                    }
                }
                Artifact::Taken(..) => {}
                Artifact::Enabled(id, _) | Artifact::Checked(id, _) if old.custom.iter().any(|d| d.id == id) => {}
                Artifact::Enabled(id, e) => drop(old.agents.insert(id, e)),
                Artifact::Checked(id, c) => drop(old.checks.insert(id, c)),
            }
        }
        write(&dir, &old);
        let loaded = Settings::load(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        let want = upgraded(old.clone()).checked();
        prop_assert!(want.is_ok(), "the upgrade rule rejects {:?}: {:?}", old, want);
        prop_assert_eq!(loaded.map_err(|e| format!("{e:#}")), Ok(want.unwrap()), "load of {:?}", old);
    }

    /// I28: loading any file applies the upgrade rule and then exactly the rules edits apply.
    #[test]
    fn i28_load_is_the_upgrade_rule_then_the_edit_rules(s in settings()) {
        let dir = case_dir("prop-agents-load");
        write(&dir, &s);
        let loaded = Settings::load(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        match (loaded, upgraded(s.clone()).checked()) {
            (Ok(a), Ok(b)) => prop_assert_eq!(a, b),
            (Err(_), Err(_)) => {}
            (a, b) => prop_assert!(false, "load {:?} but the rules give {:?} for {:?}", a.map_err(|e| format!("{e:#}")), b, s),
        }
    }
}

/// Writes a chain of `depth` scripts: each records that it started, starts the next in the background, waits 4 s and writes its marker.
fn tree(dir: &Path, depth: usize) -> PathBuf {
    for k in (1..=depth).rev() {
        #[cfg(windows)]
        let (path, body) = {
            let next = if k < depth { format!("@start \"\" /b cmd /c \"%~dp0level{}.cmd\"\r\n", k + 1) } else { String::new() };
            (dir.join(format!("level{k}.cmd")), format!("@echo x > \"%~dp0started{k}\"\r\n{next}@ping -n 5 127.0.0.1 >nul\r\n@echo late > \"%~dp0marker{k}\"\r\n"))
        };
        #[cfg(unix)]
        let (path, body) = {
            let next = if k < depth { format!("sh \"$(dirname \"$0\")/level{}\" &\n", k + 1) } else { String::new() };
            (dir.join(format!("level{k}")), format!("#!/bin/sh\ntouch \"$(dirname \"$0\")/started{k}\"\n{next}sleep 4\ntouch \"$(dirname \"$0\")/marker{k}\"\n"))
        };
        crate::write_script(&path, &body);
    }
    dir.join(if cfg!(windows) { "level1.cmd" } else { "level1" })
}

/// I33: a `--version` probe that times out or is cancelled after its whole tree started ends every process of it, at depths 1 to 3; descendants that leave the process group themselves (Unix) are out of scope, as AGENTS.md states.
#[tokio::test]
async fn i33_timeouts_and_cancels_end_the_whole_tree_at_any_depth() {
    let mut runs = tokio::task::JoinSet::new();
    for depth in 1..=3 {
        for cancel in [false, true] {
            runs.spawn(async move {
                let dir = case_dir(&format!("prop-tree-{depth}-{cancel}"));
                let top = tree(&dir, depth);
                let started = std::time::Instant::now();
                let r = if cancel {
                    tokio::time::timeout(Duration::from_secs(2), version(&top, Duration::from_secs(30))).await.unwrap_or(Err("cancelled".to_owned()))
                } else {
                    version(&top, Duration::from_secs(2)).await
                };
                let took = started.elapsed();
                let built = (1..=depth).all(|k| dir.join(format!("started{k}")).exists());
                tokio::time::sleep(Duration::from_secs(7)).await;
                let late: Vec<usize> = (1..=depth).filter(|k| dir.join(format!("marker{k}")).exists()).collect();
                std::fs::remove_dir_all(&dir).unwrap();
                (depth, cancel, r, took, built, late)
            });
        }
    }
    for (depth, cancel, r, took, built, late) in runs.join_all().await {
        assert!(r.is_err() && took < Duration::from_secs(4), "depth {depth} cancel {cancel}: {r:?} after {took:?}");
        assert!(built, "depth {depth} cancel {cancel}: the tree had not started when the probe ended");
        assert!(late.is_empty(), "depth {depth} cancel {cancel}: levels {late:?} outlived the probe");
    }
}

/// I28: the built-in declarations pass the declaration rules and have distinct ids.
#[test]
fn i28_builtin_declarations_pass_the_rules() {
    let mut s = Settings::default();
    for d in builtin() {
        check_decl(&d).unwrap();
        assert!(!s.custom.iter().any(|c| c.id == d.id), "built-in id {} repeats", d.id);
        s.custom.push(d);
    }
}

/// I33 (B391), exhaustive over how a `--version` probe ends × how deep the processes it left with closed pipes go: one that gave no version leaves none of them, and one that did leaves them alone.
#[cfg(unix)]
#[tokio::test]
async fn i33_a_probe_without_a_version_leaves_no_process() {
    let ends = [("echo 1.2.3", true), ("echo 1.2.3 >&2", true), ("echo 1.2.3; exit 3", false), ("exit 0", false), ("echo; echo '  '", false), ("echo 1.2.3; kill -TERM $$", false), ("exit 127", false)];
    let mut runs = tokio::task::JoinSet::new();
    for (n, (end, version_given)) in ends.into_iter().enumerate() {
        for depth in 1..=3usize {
            runs.spawn(async move {
                let dir = case_dir(&format!("prop-probe-{n}-{depth}"));
                let here = dir.display();
                let mut child = format!("touch '{here}/started'; sleep 2; touch '{here}/marker'");
                for _ in 1..depth {
                    child = format!("({child}) & wait");
                }
                let top = dir.join("agent");
                crate::write_script(&top, &format!("#!/bin/sh\n({child}) >/dev/null 2>&1 </dev/null &\nwhile [ ! -e '{here}/started' ]; do sleep 0.02; done\n{end}\n"));
                let got = version(&top, Duration::from_secs(30)).await;
                let started = dir.join("started").exists();
                tokio::time::sleep(Duration::from_secs(4)).await;
                let left = dir.join("marker").exists();
                std::fs::remove_dir_all(&dir).unwrap();
                (end, depth, version_given, got, started, left)
            });
        }
    }
    let ended = runs.join_all().await;
    assert_eq!((ended.len(), ended.iter().filter(|e| e.2).count()), (21, 6));
    for (end, depth, version_given, got, started, left) in ended {
        assert!(started, "`{end}` ended before its child started");
        assert_eq!(got.as_deref().ok(), version_given.then_some("1.2.3"), "`{end}`: {got:?}");
        assert_eq!(left, version_given, "`{end}`, {depth} deep: its child went on: {left}");
    }
}

//! Property test of the workflow store: random saves, renames, deletes and default marks, with stray files beside them, against a map of names and a default name.

mod common;

use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use common::workdir;
use ely::protocol::{Role, Workflow};
use ely::workflow::{self, BUILTIN, WorkflowError};
use proptest::prelude::*;
use proptest::test_runner::TestRunner;

#[derive(Debug, Clone)]
enum Op {
    /// Saves `to` with prompt number `n`, over or renamed from `from`, carrying a default flag another client may have moved since.
    Save { from: Option<usize>, to: usize, n: u8, stale: bool },
    /// Renames whichever workflow is the default to `to`.
    MoveDefault { to: usize, n: u8, stale: bool },
    Default(usize),
    Delete(usize),
    /// Another client's edit of a file, landing between two requests.
    Edit(usize, u8),
    /// Something else deletes a workflow file; a customized built-in one goes back to the template.
    Vanish(usize),
    /// Puts a file with a name no workflow has beside the others, or a marker with such a name, asks, and takes it back.
    Stray(usize),
}

const NAMES: [&str; 5] = [BUILTIN, "alpha", "beta", "b-2", "z"];
/// Workflow files the name rule refuses, and what the marker may not hold.
const STRAY: [&str; 5] = ["Bad Name.md", "UPPER.md", "é.md", "a_b.md", ".default"];

fn ops() -> impl Strategy<Value = Vec<Op>> {
    let name = 0..NAMES.len();
    prop::collection::vec(
        prop_oneof![
            5 => (prop::option::of(name.clone()), name.clone(), 0u8..9, any::<bool>()).prop_map(|(from, to, n, stale)| Op::Save { from, to, n, stale }),
            2 => (name.clone(), 0u8..9, any::<bool>()).prop_map(|(at, n, stale)| Op::Save { from: Some(at), to: at, n, stale }),
            2 => (name.clone(), 0u8..9, any::<bool>()).prop_map(|(to, n, stale)| Op::MoveDefault { to, n, stale }),
            3 => name.clone().prop_map(Op::Default),
            2 => name.clone().prop_map(Op::Delete),
            2 => name.clone().prop_map(Op::Vanish),
            2 => (name, 0u8..9).prop_map(|(at, n)| Op::Edit(at, n)),
            1 => (0..STRAY.len() + 1).prop_map(Op::Stray),
        ],
        1..24,
    )
}

/// Ends any run of `ops` with the way a stale mark comes to matter: a workflow made the default, its file deleted by hand, and its name used again, by a new workflow or by renaming another, with no default set in between.
fn reborn() -> impl Strategy<Value = Vec<Op>> {
    let made = |to: usize, n: u8| Op::Save { from: None, to, n, stale: true };
    (1..NAMES.len(), 1..NAMES.len() - 1, 0u8..9, any::<bool>()).prop_map(move |(at, step, n, renamed)| {
        let other = 1 + (at - 1 + step) % (NAMES.len() - 1);
        let last = if renamed { Op::Save { from: Some(other), to: at, n, stale: true } } else { made(at, n) };
        vec![made(at, 1), Op::Default(at), made(other, 2), Op::Vanish(at), Op::Edit(other, 3), last]
    })
}

/// A workflow whose Workers follow from `n`: one or two, with and without a model and a level.
fn flow(name: &str, n: u8, default: bool) -> Workflow {
    let given = |bit: u8, text: &str| (n & bit != 0).then(|| text.to_owned());
    let roles = (0..1 + n % 2).map(|i| Role { name: format!("w{n}-{i}"), agent: "codex".into(), model: given(2, "gpt"), level: given(4, "high") }).collect();
    Workflow { name: name.into(), roles, prompt: format!("prompt {n}\n"), default, builtin: name == BUILTIN }
}

/// Every file in the store with its bytes.
fn files(dir: &Path) -> BTreeMap<std::ffi::OsString, Vec<u8>> {
    match fs::read_dir(dir) {
        Ok(all) => all.map(|e| e.unwrap()).map(|e| (e.file_name(), fs::read(e.path()).unwrap())).collect(),
        Err(_) => BTreeMap::new(),
    }
}

/// A `.md` name that is not Unicode; None where the file system refuses one.
fn not_unicode() -> Option<std::ffi::OsString> {
    #[cfg(all(unix, not(target_os = "macos")))]
    return Some(<std::ffi::OsString as std::os::unix::ffi::OsStringExt>::from_vec(b"b\xffd.md".to_vec()));
    #[cfg(windows)]
    return Some(<std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0x62, 0xd800, 0x64, 0x2e, 0x6d, 0x64]));
    #[cfg(target_os = "macos")]
    None
}

const CASES: u32 = 120;

/// I26: after any saves, renames, deletes, default marks, edits by other clients and files deleted by hand, the list is the saved workflows, the built-in first and the others by name, each with the roles and prompt last written and exactly one default, the one last set (or the built-in one once it is deleted, also when a new one takes its name), whatever default flag a save carried; setting a default changes no workflow file; a refused save changes no file; a file or marker that breaks the name rule fails the list until it is gone.
#[test]
fn i26_the_store_is_a_map_with_one_default() {
    let reused = Cell::new(0);
    let mut runner = TestRunner::new(ProptestConfig { cases: CASES, failure_persistence: None, ..ProptestConfig::default() });
    let checked = runner.run(&(ops(), reborn()), |(ops, end)| follows(ops.into_iter().chain(end).collect(), &reused));
    checked.unwrap_or_else(|e| panic!("{e}"));
    assert!(reused.get() >= CASES as usize, "only {} saves took the name of a default deleted by hand", reused.get());
}

fn follows(ops: Vec<Op>, reused: &Cell<usize>) -> Result<(), TestCaseError> {
    static CASE: AtomicUsize = AtomicUsize::new(0);
    let home = workdir(&format!("prop-workflows-{}", CASE.fetch_add(1, Ordering::Relaxed)));
    let dir = home.join("workflows");
    let mut model: BTreeMap<&str, u8> = BTreeMap::new();
    let mut default = BUILTIN;
    // The default whose file was deleted by hand, while its mark still names it.
    let mut gone = None;
    for op in &ops {
        let before = files(&dir);
        let op = &match op {
            Op::MoveDefault { to, n, stale } => Op::Save { from: NAMES.iter().position(|n| *n == default), to: *to, n: *n, stale: *stale },
            other => other.clone(),
        };
        match op {
            Op::MoveDefault { .. } => unreachable!("made a Save above"),
            Op::Save { from, to, n, stale } => {
                let (from, to) = (from.map(|f| NAMES[f]), NAMES[*to]);
                let taken = from != Some(to) && model.contains_key(to);
                let refused = if to == BUILTIN || from == Some(BUILTIN) { from != Some(to) } else { from.is_some_and(|f| !model.contains_key(f)) || taken };
                let r = workflow::save(&dir, from, flow(to, *n, *stale));
                prop_assert_eq!(r.is_err(), refused, "{:?}: {:?}", op, r);
                if refused {
                    prop_assert_eq!(files(&dir), before, "{:?}", op);
                    continue;
                }
                if let Some(f) = from.filter(|f| *f != to) {
                    model.remove(f);
                    if default == f {
                        default = to;
                    }
                }
                model.insert(to, *n);
                if gone == Some(to) {
                    gone = None;
                    reused.set(reused.get() + 1);
                }
            }
            Op::Default(at) => {
                let name = NAMES[*at];
                let known = name == BUILTIN || model.contains_key(name);
                let r = workflow::set_default(&dir, name);
                prop_assert_eq!(r.is_ok(), known, "{:?}: {:?}", op, r);
                let flows = |all: BTreeMap<std::ffi::OsString, Vec<u8>>| all.into_iter().filter(|(n, _)| n != ".default").collect::<BTreeMap<_, _>>();
                prop_assert_eq!(flows(files(&dir)), flows(before), "only the mark changes");
                if known {
                    default = name;
                    gone = None;
                }
            }
            Op::Delete(at) => {
                let name = NAMES[*at];
                let known = name != BUILTIN && model.contains_key(name);
                let r = workflow::delete(&dir, name);
                prop_assert_eq!(r.is_ok(), known, "{:?}: {:?}", op, r);
                if known {
                    model.remove(name);
                    if default == name {
                        default = BUILTIN;
                    }
                }
            }
            Op::Edit(at, n) => {
                let name = NAMES[*at];
                if model.contains_key(name) {
                    fs::write(dir.join(format!("{name}.md")), workflow::render(&flow(name, *n, false))).unwrap();
                    model.insert(name, *n);
                }
            }
            Op::Vanish(at) => {
                let name = NAMES[*at];
                if model.remove(name).is_some() {
                    fs::remove_file(dir.join(format!("{name}.md"))).unwrap();
                    if default == name && name != BUILTIN {
                        default = BUILTIN;
                        gone = Some(name);
                    }
                }
            }
            Op::Stray(i) => {
                let Some(file) = STRAY.get(*i).map(|s| (*s).into()).or_else(not_unicode) else { continue };
                let at = dir.join(&file);
                fs::create_dir_all(&dir).unwrap();
                let held = fs::read(&at).ok();
                fs::write(&at, if file == ".default" { "../alpha".to_owned() } else { workflow::render(&flow("x", 1, false)) }).unwrap();
                let (all, one) = (workflow::list(&dir), workflow::get(&dir, BUILTIN));
                match held {
                    Some(bytes) => fs::write(&at, bytes).unwrap(),
                    None => fs::remove_file(&at).unwrap(),
                }
                prop_assert!(matches!(all, Err(WorkflowError::Invalid { .. })) && one.is_err(), "{:?} listed: {:?}", file, all);
            }
        }
        let listed = workflow::list(&dir).unwrap();
        let saved = |name: &str| model.get(name).map(|n| flow(name, *n, default == name));
        let mut want = vec![saved(BUILTIN).unwrap_or_else(|| Workflow { default: default == BUILTIN, ..workflow::builtin() })];
        want.extend(model.keys().filter(|n| **n != BUILTIN).filter_map(|n| saved(n)));
        prop_assert_eq!(listed, want, "after {:?}", op);
    }
    fs::remove_dir_all(&home).unwrap();
    Ok(())
}

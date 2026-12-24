//! I21: checkpoint work whose git fails at any one call; a script stands before git, so only on Unix.
#![cfg(unix)]

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use ely::checkpoint::Spot;

/// Fails the call the folder's `.fault` file counts down to, as a git that cannot do its work, and notes it in `.failed`; every other call is git's.
const GIT: &str = r#"#!/bin/sh
if [ "$1" = -C ] && [ -f "$2.fault" ]; then
  read -r n < "$2.fault"
  if [ "$n" = 1 ]; then
    rm "$2.fault"
    printf '%s\n' "$*" > "$2.failed"
    echo refused >&2
    exit 128
  fi
  echo $((n - 1)) > "$2.fault"
fi
exec REAL "$@"
"#;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").current_dir(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

fn files(dir: &Path) -> BTreeMap<PathBuf, String> {
    let (mut out, mut stack) = (BTreeMap::new(), vec![dir.to_owned()]);
    while let Some(d) = stack.pop() {
        for path in fs::read_dir(&d).unwrap().map(|e| e.unwrap().path()) {
            match path.is_dir() {
                true => stack.push(path),
                false => drop(out.insert(path.strip_prefix(dir).unwrap().to_owned(), fs::read_to_string(&path).unwrap())),
            }
        }
    }
    out
}

/// Fails unless the removal worked or there was nothing to remove.
fn gone(removed: std::io::Result<()>) {
    if let Err(e) = removed {
        assert_eq!(e.kind(), std::io::ErrorKind::NotFound, "{e}");
    }
}

struct Bench {
    top: PathBuf,
    dir: PathBuf,
    home: PathBuf,
}

impl Bench {
    fn new(root: &Path, n: usize) -> Self {
        let top = root.join(n.to_string()).join("top");
        let bench = Self { dir: top.join("sub"), home: root.join(n.to_string()).join("home"), top };
        fs::create_dir_all(bench.dir.join("data")).unwrap();
        fs::create_dir(&bench.home).unwrap();
        git(&bench.top, &["init", "-q"]);
        for (file, text) in [("a.txt", "1"), ("b.txt", "1"), (".gitignore", "data/\n"), ("data/core.json", "core")] {
            fs::write(bench.dir.join(file), text).unwrap();
        }
        git(&bench.top, &["add", "-A"]);
        git(&bench.top, &["commit", "-q", "-m", "init"]);
        bench
    }

    fn spot(&self) -> Spot<'_> {
        Spot { dir: &self.dir, home: &self.home, session: "s", exclude: Some("data".to_owned()) }
    }

    /// What a turn does: edits, a deletion, a new file, and a build folder with the rule that ignores it.
    fn turn(&self) {
        fs::write(self.dir.join("a.txt"), "2").unwrap();
        fs::remove_file(self.dir.join("b.txt")).unwrap();
        fs::write(self.dir.join("new.txt"), "2").unwrap();
        fs::write(self.dir.join(".gitignore"), "data/\nbuild/\n").unwrap();
        fs::create_dir_all(self.dir.join("build")).unwrap();
        fs::write(self.dir.join("build/out.bin"), "built").unwrap();
    }

    fn point(&self) -> String {
        git(&self.top, &["for-each-ref", "--format=%(objectname)", "refs/ely/s/undo"])
    }

    fn fault(&self, n: usize) {
        fs::write(self.dir.with_extension("fault"), format!("{n}\n")).unwrap();
    }

    /// The git call that failed since `fault`, none when there were fewer.
    fn failed(&self) -> Option<String> {
        gone(fs::remove_file(self.dir.with_extension("fault")));
        let note = self.dir.with_extension("failed");
        let line = fs::read_to_string(&note).ok();
        gone(fs::remove_file(note));
        line
    }
}

const WORK: [&str; 5] = ["a checkpoint", "a first rewind", "a rewind over one", "a retry", "an undo"];

/// How a failed call ended the work: not at all, with nothing changed, or part way.
#[derive(Clone, Copy, PartialEq)]
enum End {
    Done,
    Nothing,
    Partly,
}

/// Which git call of a first rewind is the restore itself, after the ignore rules went back: failing there leaves the work half done.
static HALF: OnceLock<usize> = OnceLock::new();

fn half(root: &Path) -> usize {
    (1..).find(|n| {
        let bench = Bench::new(root, 9000 + n);
        bench.spot().take("1").unwrap();
        bench.turn();
        bench.fault(*n);
        let left = bench.spot().rewind("1", false);
        let call = bench.failed().expect("some call leaves the rewind half done");
        matches!(left, Ok(Some(_))) && call.contains(" restore ")
    }).unwrap()
}

/// Runs `work` with its `n`th git call failing; None when it makes fewer calls.
fn case(root: &Path, id: usize, work: &str, n: usize) -> Result<Option<End>, String> {
    let bench = Bench::new(root, id);
    let spot = bench.spot();
    spot.take("1").unwrap();
    bench.turn();
    let mut first = files(&bench.dir);
    let at = |what: String| format!("{work}, git call {n}: {what}");
    if work == "a checkpoint" {
        bench.fault(n);
        let done = spot.take("2");
        let Some(call) = bench.failed() else { return Ok(None) };
        let ends = if done.is_ok() { End::Done } else { End::Nothing };
        let refs = git(&bench.top, &["for-each-ref", "--format=%(refname)", "refs/ely/s/2"]);
        if ends == End::Nothing && !format!("{done:?}").contains("refused") {
            return Err(at(format!("{call} failed, yet it gave {done:?}")));
        }
        if files(&bench.dir) != first || refs.is_empty() == done.is_ok() {
            return Err(at(format!("{call} gave {done:?} and {refs:?}")));
        }
        spot.take("2").map_err(|e| at(format!("{call}, then again: {e}")))?;
        return Ok(Some(ends));
    }
    match work {
        "a rewind over one" => {
            assert!(spot.rewind("1", false).unwrap().is_none());
            // The next turn edits a file and ignores the build again.
            fs::write(bench.dir.join("a.txt"), "3").unwrap();
            fs::write(bench.dir.join(".gitignore"), "data/\nbuild/\n").unwrap();
        }
        "a retry" => {
            bench.fault(*HALF.get_or_init(|| half(root)));
            let left = spot.rewind("1", false);
            assert!(bench.failed().is_some() && matches!(left, Ok(Some(_))), "the first try is left half done: {left:?}");
        }
        "an undo" => assert!(spot.rewind("1", false).unwrap().is_none()),
        _ => {}
    }
    let (now, had) = (files(&bench.dir), bench.point());
    bench.fault(n);
    let done = match work {
        "an undo" => spot.undo(false).map(|(partly, _)| partly),
        _ => spot.rewind("1", work == "a retry"),
    };
    let Some(call) = bench.failed() else { return Ok(None) };
    let (after, point) = (files(&bench.dir), bench.point());
    let ends = match &done {
        Ok(None) => End::Done,
        Ok(Some(_)) => End::Partly,
        Err(_) => End::Nothing,
    };
    if had.is_empty() != (work == "a first rewind") {
        return Err(at(format!("the undo point before it is {had:?}")));
    }
    if ends != End::Done && !format!("{done:?}").contains("refused") {
        return Err(at(format!("{call} failed, yet it gave {done:?}")));
    }
    let what = |then: &str| at(format!("{call} gave {done:?}; {then}"));
    if !after.contains_key(Path::new("build/out.bin")) || !after.contains_key(Path::new("data/core.json")) {
        return Err(what("a file the work does not own is gone"));
    }
    // Work that fails with nothing changed leaves the files and the undo point of the rewind before.
    if ends == End::Nothing && (after != now || point != had) {
        return Err(what(&format!("files changed {}, undo point changed {}", after != now, point != had)));
    }
    if work == "a rewind over one" && ends != End::Nothing {
        first = now.clone();
    }
    // A rewind that set no undo point changed nothing and has nothing to undo.
    if point.is_empty() {
        return if ends == End::Nothing && after == first { Ok(Some(ends)) } else { Err(what("no undo point is left")) };
    }
    if work == "a retry" {
        let again = spot.rewind("1", true);
        if !matches!(again, Ok(None)) || !bench.dir.join("build/out.bin").exists() {
            return Err(what(&format!("the retry after it gave {again:?}, the build is there {}", bench.dir.join("build/out.bin").exists())));
        }
    }
    if work == "a rewind over one" && ends == End::Nothing {
        // The next turn's edit is in no checkpoint, so the undo before it waits until that is gone.
        let refused = format!("{:?}", spot.undo(false).err());
        if refused != "Some(WouldDelete([\"a.txt\"]))" || files(&bench.dir) != now {
            return Err(what(&format!("the undo over an edit gave {refused}")));
        }
        fs::write(bench.dir.join("a.txt"), "1").unwrap();
    }
    if !(work == "an undo" && ends == End::Done) {
        let undone = spot.undo(false).map(|(partly, _)| partly);
        if !matches!(undone, Ok(None)) {
            return Err(what(&format!("the undo after it gave {undone:?}")));
        }
    }
    let back = files(&bench.dir);
    if back != first {
        return Err(what(&format!("the undo brought back {back:?}, not {first:?}")));
    }
    fs::remove_dir_all(root.join(id.to_string())).unwrap();
    Ok(Some(ends))
}

/// I21 (B431, B560, B651): when a git call of a checkpoint, a rewind, a retry or an undo fails, work that does not say it is part way has left the files and the undo point before it; else the undo brings the files back as they were before the first try; an ignored build folder and Core's data stay.
#[test]
fn i21_one_failing_git_call_never_costs_a_file_or_the_undo_before() {
    let root = PathBuf::from(common::workdir("spot-faults").to_str().unwrap());
    let real = Command::new("sh").args(["-c", "command -v git"]).output().unwrap();
    let bin = root.join("bin");
    fs::create_dir(&bin).unwrap();
    common::write_exec(&bin.join("git"), &GIT.replace("REAL", String::from_utf8(real.stdout).unwrap().trim()));
    let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
    // SAFETY: the only test of this binary, before it starts a thread.
    unsafe { std::env::set_var("PATH", path) };
    let found: Vec<(&str, usize, [usize; 3], Vec<String>)> = std::thread::scope(|s| {
        let each: Vec<_> = (0..WORK.len() * 2).map(|part| {
            let (root, w) = (&root, part / 2);
            s.spawn(move || {
                let (mut n, mut calls, mut ends, mut wrong) = (part % 2 + 1, 0, [0; 3], Vec::new());
                loop {
                    match case(root, w * 1000 + n, WORK[w], n) {
                        Ok(None) => break,
                        Ok(Some(end)) => ends[end as usize] += 1,
                        Err(e) => wrong.push(e),
                    }
                    (n, calls) = (n + 2, calls + 1);
                }
                (calls, ends, wrong)
            })
        }).collect();
        let parts: Vec<_> = each.into_iter().map(|t| t.join().unwrap()).collect();
        let both = |[a, b]: &[(usize, [usize; 3], Vec<String>); 2]| (a.0 + b.0, [0, 1, 2].map(|i| a.1[i] + b.1[i]), [&a.2[..], &b.2[..]].concat());
        parts.as_chunks::<2>().0.iter().map(both).zip(WORK).map(|((calls, ends, wrong), work)| (work, calls, ends, wrong)).collect()
    });
    for (work, calls, ends, _) in &found {
        println!("{work}: {calls} calls; done all the same {}, nothing changed {}, part way {}", ends[0], ends[1], ends[2]);
    }
    let wrong: Vec<&String> = found.iter().flat_map(|f| &f.3).collect();
    assert!(wrong.is_empty(), "{} wrong: {:#?}", wrong.len(), &wrong[..wrong.len().min(4)]);
    fs::remove_dir_all(&root).unwrap();
    assert!(found.iter().all(|f| f.1 >= 8 && f.2[1] > 0), "every kind of work has calls that fail it");
    assert!(found.iter().filter(|f| f.0.contains("rewind")).all(|f| f.2[2] > 0), "a rewind is left part way");
}

//! I30: the PATH scan cache against a model, with real `--version` probes of a stub held at a gate per modification time and printing that time.
mod common;

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use ely::agents::{Decl, Params};
use ely::agents_cache::ScanCache;
use proptest::collection::vec;
use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};
use tokio::task::JoinHandle;

use common::{STUB, workdir};

/// Time a call that joins a running probe gets to read the file stamp and join before the next step.
const SETTLE: Duration = Duration::from_millis(500);
/// Modification times a case moves the CLI between, so a stamp can come back.
const STAMPS: u8 = 3;

#[derive(Debug, Clone, Copy)]
enum Step {
    Call { refresh: bool },
    /// Sets the CLI's modification time to stamp k, as an in-place upgrade or a restore gives.
    Touch(u8),
    /// The running probe started at stamp k finishes.
    Release(u8),
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        5 => any::<bool>().prop_map(|refresh| Step::Call { refresh }),
        2 => (0..STAMPS).prop_map(Step::Touch),
        2 => (0..STAMPS).prop_map(Step::Release),
    ]
}

/// What the cache must do with a call.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Expect {
    Hit,
    Join,
    Spawn,
}

/// The cache of one CLI path as I30 states it.
#[derive(Debug, Default)]
struct Model {
    stamp: u8,
    seq: u64,
    stored: Option<(u64, u8)>,
    running: Vec<(u64, u8)>,
    spawned: usize,
}

impl Model {
    fn call(&mut self, refresh: bool) -> Expect {
        if !refresh && self.stored.is_some_and(|(_, s)| s == self.stamp) {
            return Expect::Hit;
        }
        if self.running.iter().any(|(_, s)| *s == self.stamp) {
            return Expect::Join;
        }
        self.seq += 1;
        self.running.push((self.seq, self.stamp));
        self.spawned += 1;
        Expect::Spawn
    }

    /// The probe of stamp k ends with the file at the current stamp; it is stored only if that is still k and no newer probe was stored.
    fn release(&mut self, k: u8) {
        let (done, running) = std::mem::take(&mut self.running).into_iter().partition(|(_, s)| *s == k);
        self.running = running;
        for (seq, stamp) in done {
            if stamp == self.stamp && self.stored.is_none_or(|(s, _)| s <= seq) {
                self.stored = Some((seq, stamp));
            }
        }
    }
}

struct Bench {
    exe: PathBuf,
    log: PathBuf,
    gate: PathBuf,
    path: OsString,
    decl: Decl,
}

fn bench() -> Bench {
    let dir = workdir("scan-props");
    let bin = dir.join("bin");
    fs::create_dir(&bin).unwrap();
    let exe = bin.join(format!("probe-cli{}", std::env::consts::EXE_SUFFIX));
    common::copy_exec(Path::new(STUB), &exe);
    let (log, gate) = (dir.join("version.log"), dir.join("gate"));
    fs::create_dir(&gate).unwrap();
    // SAFETY: set once before any runtime or probe starts; this test binary has a single test.
    unsafe {
        std::env::set_var("ELY_STUB_VERSION_LOG", &log);
        std::env::set_var("ELY_STUB_GATE", &gate);
    }
    let decl = Decl { id: "probe".into(), name: "Probe".into(), detect: "probe-cli".into(), command: vec!["probe-cli".into()], main: Params::default(), worker: Params::default() };
    Bench { exe, log, gate, path: bin.into_os_string(), decl }
}

/// Sets the CLI's modification time without opening it for writing, which a running executable refuses on Windows.
fn touch(exe: &Path, at: SystemTime) {
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
        fs::OpenOptions::new().access_mode(FILE_WRITE_ATTRIBUTES).open(exe).unwrap()
    };
    #[cfg(unix)]
    let file = fs::File::open(exe).unwrap();
    file.set_modified(at).unwrap();
}

/// Removes a file that may not exist.
fn clear(path: &Path) {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => panic!("remove {}: {e}", path.display()),
        _ => {}
    }
}

/// The probe log; none yet when no probe ran.
fn read_log(log: &Path) -> String {
    match fs::read_to_string(log) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => panic!("read {}: {e}", log.display()),
    }
}

fn starts(log: &Path) -> usize {
    read_log(log).lines().filter(|l| l.starts_with("start ")).count()
}

/// How often each expectation, a touch during a running probe and a join of a probe older than the newest running one occurred.
#[derive(Debug, Default)]
struct Seen {
    hit: usize,
    join: usize,
    spawn: usize,
    touched_running: usize,
    rejoin: usize,
}

/// The version the stub prints when probed at stamp k of a case starting at `base` whole seconds.
fn version(base: u64, k: u8) -> String {
    format!("ely-stub {}", u128::from(base + u64::from(k)) * 1_000_000_000)
}

/// A call waiting for its version.
type Probe = JoinHandle<Result<String, String>>;

async fn run(bench: &Bench, steps: &[Step], base: u64, seen: &mut Seen) -> Result<(), String> {
    let cache = Arc::new(ScanCache::new());
    let mut model = Model::default();
    let mut tasks: Vec<(Expect, u8, Probe)> = Vec::new();
    let releases = (0..STAMPS).map(Step::Release);
    let tail: Vec<Step> = releases.clone().chain([Step::Call { refresh: false }]).chain(releases).collect();
    for (i, step) in steps.iter().chain(&tail).enumerate() {
        match *step {
            Step::Call { refresh } => {
                let stamp = model.stamp;
                let rejoin = model.running.last().is_some_and(|(_, s)| *s != stamp);
                let expect = model.call(refresh);
                let (cache, decl, path) = (cache.clone(), bench.decl.clone(), bench.path.clone());
                let task = tokio::spawn(async move { cache.installed(&decl, &path, refresh).await.map_err(|e| e.message).and_then(|f| f.version) });
                match expect {
                    Expect::Hit => {
                        seen.hit += 1;
                        let got = tokio::time::timeout(Duration::from_secs(30), task).await.map_err(|_| format!("step {i}: a cached call did not return"))?.unwrap();
                        if got != Ok(version(base, stamp)) {
                            return Err(format!("step {i}: cached call at stamp {stamp} returned {got:?}"));
                        }
                    }
                    Expect::Spawn => {
                        seen.spawn += 1;
                        let start = Instant::now();
                        while starts(&bench.log) < model.spawned {
                            if start.elapsed() > Duration::from_secs(30) {
                                return Err(format!("step {i}: {} probes started, the model has {}", starts(&bench.log), model.spawned));
                            }
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                        tasks.push((expect, stamp, task));
                    }
                    Expect::Join => {
                        seen.join += 1;
                        seen.rejoin += usize::from(rejoin);
                        tokio::time::sleep(SETTLE).await;
                        tasks.push((expect, stamp, task));
                    }
                }
            }
            Step::Touch(k) => {
                seen.touched_running += usize::from(!model.running.is_empty());
                model.stamp = k;
                touch(&bench.exe, SystemTime::UNIX_EPOCH + Duration::from_secs(base + u64::from(k)));
            }
            Step::Release(k) => {
                let gate = bench.gate.join(version(base, k).trim_start_matches("ely-stub "));
                fs::write(&gate, "").unwrap();
                let (done, left): (Vec<_>, Vec<_>) = tasks.drain(..).partition(|(_, stamp, _)| *stamp == k);
                tasks = left;
                for (expect, stamp, task) in done {
                    let got = tokio::time::timeout(Duration::from_secs(60), task).await.map_err(|_| format!("step {i}: a {expect:?} call at stamp {stamp} did not return"))?.unwrap();
                    if got != Ok(version(base, stamp)) {
                        return Err(format!("step {i}: a {expect:?} call at stamp {stamp} returned {got:?}"));
                    }
                }
                fs::remove_file(&gate).unwrap();
                model.release(k);
            }
        }
    }
    let log = read_log(&bench.log);
    let ran = log.lines().filter(|l| l.starts_with("start ")).count();
    if ran != model.spawned {
        return Err(format!("{ran} probes ran, the model has {}:\n{log}", model.spawned));
    }
    let mut open: HashMap<&str, u32> = HashMap::new();
    for line in log.lines() {
        let (what, stamp) = line.split_once(' ').ok_or_else(|| format!("bad log line {line:?}"))?;
        let n = open.entry(stamp).or_default();
        match what {
            "start" if *n > 0 => return Err(format!("two probes of one stamp ran at once:\n{log}")),
            "start" => *n += 1,
            "end" if *n == 1 => *n -= 1,
            _ => return Err(format!("bad log line {line:?}:\n{log}")),
        }
    }
    if open.values().any(|n| *n > 0) {
        return Err(format!("a probe started and never ended:\n{log}"));
    }
    Ok(())
}

/// I30: for any order of calls with and without refresh, moves between three modification times and probe ends, the cache runs a probe exactly when the model does (at most one per path and stamp at a time, a call joining the probe of its own stamp even after a probe of another stamp started) and serves a stored version only for the stamp it was probed at.
#[test]
fn i30_scan_cache_runs_one_probe_per_stamp_and_stores_only_unchanged_ones() {
    let bench = bench();
    let seen = std::cell::RefCell::new(Seen::default());
    let case = std::cell::Cell::new(0u64);
    let base = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_secs() - 86_400;
    let check = |steps: &[Step]| {
        case.set(case.get() + 1);
        clear(&bench.log);
        fs::remove_dir_all(&bench.gate).unwrap();
        fs::create_dir(&bench.gate).unwrap();
        let start = base + case.get() * 1000;
        touch(&bench.exe, SystemTime::UNIX_EPOCH + Duration::from_secs(start));
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(run(&bench, steps, start, &mut seen.borrow_mut()))
    };
    let aba = [Step::Call { refresh: false }, Step::Touch(1), Step::Call { refresh: false }, Step::Touch(0), Step::Call { refresh: true }, Step::Release(1), Step::Release(0)];
    if let Err(e) = check(&aba) {
        panic!("{aba:?}: {e}");
    }
    let mut runner = TestRunner::new(Config { cases: 24, failure_persistence: None, max_shrink_iters: 16, ..Config::default() });
    let result = runner.run(&vec(step(), 1..10), |steps| {
        let outcome = check(&steps);
        prop_assert!(outcome.is_ok(), "{:?}: {}", steps, outcome.unwrap_err());
        Ok(())
    });
    result.unwrap();
    let seen = seen.into_inner();
    println!("{seen:?}");
    assert!(seen.hit >= 3 && seen.join >= 3 && seen.spawn >= 3 && seen.touched_running >= 3 && seen.rejoin >= 1, "too few interesting cases: {seen:?}");
    fs::remove_dir_all(bench.exe.parent().unwrap().parent().unwrap()).unwrap();
}

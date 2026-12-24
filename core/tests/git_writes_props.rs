//! I25: what `session.git` commits, pushes and opens, over every state of a branch and its upstream; `gh` is a script, so only on Unix.
#![cfg(unix)]

mod common;

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use ely::files::FilesError;
use ely::git::run;
use ely::protocol::{GitAction, GitState, PrState};

/// Answers from `.git/gh` of its folder as gh does: the newest pull requests of `--state` up to `--limit`, one per line in `open` and `all`, for the branch in `head` alone; it notes each call.
const GH: &str = r#"#!/bin/sh
at=.git/gh
[ -d $at ] || { printf '[]'; exit 0; }
printf '%s\n' "$*" >> $at/log
[ "$2" = create ] && exit 0
while [ $# -gt 0 ]; do
  case "$1" in --head) head=$2 ;; --state) state=$2 ;; --limit) limit=$2 ;; esac
  shift
done
[ "$head" = "$(cat $at/head)" ] || { printf '[]'; exit 0; }
printf '['; head -n "$limit" $at/"$state" | paste -s -d , - | tr -d '\n'; printf ']'
"#;

/// The folder of the `gh` first in PATH, made for the first test that holds a `Gh` and removed with the last.
static GH_AT: Mutex<(usize, Option<PathBuf>)> = Mutex::new((0, None));

struct Gh;

impl Gh {
    fn new() -> Self {
        let mut at = GH_AT.lock().unwrap_or_else(|e| e.into_inner());
        if at.0 == 0 {
            let bin = common::workdir("git-writes-bin");
            common::write_exec(&bin.join("gh"), GH);
            let path = std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
            // SAFETY: no test of this binary runs a process without holding a `Gh`.
            unsafe { std::env::set_var("PATH", path) };
            at.1 = Some(bin);
        }
        at.0 += 1;
        Self
    }
}

impl Drop for Gh {
    fn drop(&mut self) {
        let mut at = GH_AT.lock().unwrap_or_else(|e| e.into_inner());
        at.0 -= 1;
        if at.0 == 0 && let Err(e) = fs::remove_dir_all(at.1.take().unwrap()) {
            assert!(std::thread::panicking(), "the folder of gh stays: {e}");
        }
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = ely::start::output(Command::new("git").current_dir(dir).args(args)).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

fn init(repo: &Path) {
    fs::create_dir_all(repo).unwrap();
    git(repo, &["init", "-q", "-b", "main"]);
    for kv in [["user.name", "ely"], ["user.email", "ely@test"], ["commit.gpgSign", "false"], ["core.hooksPath", "no-hooks"], ["core.autocrlf", "false"]] {
        git(repo, &["config", kv[0], kv[1]]);
    }
}

fn refs(repo: &Path) -> BTreeMap<String, String> {
    git(repo, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]).lines().map(|l| l.split_once(' ').unwrap()).map(|(a, b)| (a.to_owned(), b.to_owned())).collect()
}

const TRACKS: [&str; 6] = ["nothing", "its name on origin", "its name on fork", "another name on origin", "local main", "its name, since deleted"];
const DEFAULTS: [&str; 5] = ["matching", "nothing", "simple", "upstream", "current"];
const NAMES: [&str; 3] = ["topic", "1234", "(detached)"];
/// Pull requests of the branch, newest first, and the one to show.
const PRS: [(&str, Option<(u64, PrState)>); 6] = [("", None), ("o", Some((1, PrState::Open))), ("cccccccccccccccccccccccccco", Some((1, PrState::Open))), ("mc", Some((2, PrState::Merged))), ("dm", Some((2, PrState::Draft))), ("cm", Some((2, PrState::Closed)))];

/// What a case met, each counted from what Core answered or git holds.
#[derive(Default)]
struct Met {
    published: usize,
    created: usize,
    unpushed: usize,
    detached: usize,
    old_open: usize,
}

/// Whether the write was refused for this reason.
fn says(done: &Result<Option<GitState>, FilesError>, why: &str) -> bool {
    done.as_ref().is_err_and(|e| e.to_string().contains(why))
}

fn state(repo: &Path) -> GitState {
    run(repo, None, GitAction::Status).unwrap().unwrap()
}

fn case(root: &Path, n: usize, tracks: &str, default: &str, ahead: u32, met: &mut Met) -> Result<(), String> {
    let name = NAMES[(n + n / 6) % NAMES.len()];
    let (prs, shown) = PRS[n % PRS.len()];
    let what = format!("{name} tracks {tracks}, push.default {default}, {ahead} ahead, pull requests {prs:?}");
    let base = root.join(n.to_string());
    let (repo, origin, fork) = (base.join("repo"), base.join("origin.git"), base.join("fork.git"));
    init(&repo);
    git(&repo, &["config", "push.default", default]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
    for (remote, at) in [("origin", &origin), ("fork", &fork)] {
        git(&base, &["init", "-q", "--bare", "-b", "trunk", at.to_str().unwrap()]);
        git(&repo, &["remote", "add", remote, at.to_str().unwrap()]);
        // A branch each remote has too, which matching would push along.
        git(&repo, &["push", "-q", remote, "main:refs/heads/beside", "main:refs/heads/else"]);
    }
    let local = format!("refs/heads/{name}");
    git(&repo, &["update-ref", &local, "HEAD"]);
    git(&repo, &["update-ref", &format!("refs/tags/{name}"), "HEAD"]);
    git(&repo, &["symbolic-ref", "HEAD", &local]);
    let key = |k: &str| format!("branch.{name}.{k}");
    let follow = |remote: &str, merge: &str| {
        git(&repo, &["config", &key("remote"), remote]);
        git(&repo, &["config", &key("merge"), merge]);
    };
    let published = matches!(tracks, "its name on origin" | "its name on fork");
    let own = if tracks.ends_with("fork") { "fork" } else { "origin" };
    if published || tracks == "its name, since deleted" {
        git(&repo, &["push", "-q", own, &format!("{local}:{local}")]);
        follow(own, &local);
        if !published {
            git(&origin, &["update-ref", "-d", &local]);
        }
    }
    match tracks {
        "another name on origin" => follow("origin", "refs/heads/else"),
        "local main" => follow(".", "refs/heads/main"),
        _ => {}
    }
    git(&repo, &["fetch", "-q", "--all", "--prune"]);
    // The branch beside holds commits of its own that nobody asked to push.
    git(&repo, &["update-ref", "refs/heads/beside", git(&repo, &["commit-tree", "-p", "HEAD", "-m", "beside", "HEAD^{tree}"]).trim()]);
    for _ in 0..ahead {
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "more"]);
    }
    fs::write(repo.join("loose.txt"), "loose\n").unwrap();
    let gh = repo.join(".git/gh");
    fs::create_dir(&gh).unwrap();
    fs::write(gh.join("head"), name).unwrap();
    let line = |(i, c): (usize, char)| format!("{{\"number\":{},\"state\":\"{}\",\"isDraft\":{},\"url\":\"u\"}}\n", prs.len() - i, match c { 'm' => "MERGED", 'c' => "CLOSED", _ => "OPEN" }, c == 'd');
    fs::write(gh.join("all"), prs.chars().enumerate().map(line).collect::<String>()).unwrap();
    fs::write(gh.join("open"), prs.chars().enumerate().filter(|(_, c)| matches!(c, 'o' | 'd')).map(line).collect::<String>()).unwrap();
    let log = || fs::read_to_string(gh.join("log")).unwrap_or_default();
    let creates = || log().lines().filter(|l| l.starts_with("pr create")).map(str::to_owned).collect::<Vec<_>>();
    let texts = || fs::read_dir(&repo).unwrap().map(|e| e.unwrap().path()).filter(|p| p.is_file()).map(|p| (fs::read(&p).unwrap(), p)).collect::<Vec<_>>();
    let world = || (texts(), refs(&repo), refs(&origin), refs(&fork), git(&repo, &["status", "--porcelain"]), git(&repo, &["config", "--list", "--local"]), creates());
    let eq = |part: &str, ok: bool, got: String| if ok { Ok(()) } else { Err(format!("{what}: {part}: {got}")) };
    let pr = |branch: &str| GitAction::Pr { title: "t".into(), body: "b".into(), branch: branch.into() };
    let push = |branch: &str| GitAction::Push { branch: branch.into() };
    let commit = |branch: &str| GitAction::Commit { message: "m".into(), branch: branch.into() };

    let before = world();
    let st = state(&repo);
    let up = published.then(|| format!("{own}/{name}"));
    eq("the state", (st.branch.as_deref(), &st.upstream, st.ahead, st.changed) == (Some(name), &up, if published { ahead } else { 0 }, 1), format!("{st:?}"))?;
    eq("the pull request", st.pr.as_ref().map(|p| (p.number, p.state)) == shown && st.pr_error.is_none(), format!("{:?} {:?}", st.pr, st.pr_error))?;
    met.published += usize::from(st.upstream.is_some());
    met.old_open += usize::from(st.pr.as_ref().is_some_and(|p| p.state == PrState::Open) && prs.len() > 20);
    // Nothing goes for a branch other than the one checked out, or with none checked out; `push.default` has no part in it.
    if default == DEFAULTS[0] {
        for action in [pr("beside"), push("beside"), commit("beside")] {
            let done = run(&repo, None, action.clone());
            eq("a write for another branch", says(&done, &format!("{name} is checked out now, not beside")) && world() == before, format!("{action:?} gave {done:?}"))?;
        }
        git(&repo, &["checkout", "-q", "--detach"]);
        let apart = state(&repo);
        eq("a detached HEAD's state", apart.branch.is_none() && apart.upstream.is_none(), format!("{apart:?}"))?;
        for action in [pr(name), push(name), commit(name)] {
            let done = run(&repo, None, action.clone());
            eq("a write with HEAD detached", says(&done, "HEAD is detached") && world() == before, format!("{action:?} gave {done:?}"))?;
        }
        met.detached += usize::from(apart.branch.is_none());
        git(&repo, &["symbolic-ref", "HEAD", &local]);
    }
    // A pull request takes a branch whose every commit is on the remote.
    let ready = published && ahead == 0;
    let early = run(&repo, None, pr(name));
    let asked = creates();
    let wanted = format!("pr create --head {name} --title t --body b");
    eq("a pull request before the push", (if ready { early.is_ok() } else { says(&early, &format!("push {name} before creating a pull request")) }) && asked == if ready { vec![wanted.clone()] } else { vec![] }, format!("{early:?}, gh got {asked:?}"))?;
    met.unpushed += usize::from(early.is_err());
    let pushed = run(&repo, None, push(name));
    let mut expected = (before.1.clone(), before.2.clone(), before.3.clone());
    let side = if own == "fork" { &mut expected.2 } else { &mut expected.1 };
    side.insert(local.clone(), before.1[&local].clone());
    let after = (refs(&repo), refs(&origin), refs(&fork));
    eq("the refs after the push", after == expected, format!("{pushed:?}, want {expected:?}, are {after:?}"))?;
    let st = pushed.map_err(|e| format!("{what}: the push: {e}"))?.ok_or("no state after the push")?;
    eq("the state after the push", st.upstream == Some(format!("{own}/{name}")) && st.ahead == 0, format!("{st:?}"))?;
    let late = run(&repo, None, pr(name));
    eq("a pull request after the push", late.is_ok() && creates().last() == Some(&wanted) && creates().len() == asked.len() + 1, format!("{late:?}, gh got {:?}", creates()))?;
    met.created += creates().len();
    fs::remove_dir_all(&base).map_err(|e| e.to_string())
}

/// I25 (B240, B241, B242, B248, B249, B250, B251, B428, B436, B600): a push moves the checked-out branch's own ref on its remote and no other; a pull request is opened, for the branch by name, once the branch is wholly pushed under its name; a write for another branch or with HEAD detached is refused and changes no branch, file, setting or pull request; the state gives the branch, its upstream of the same name, what waits to be pushed and an open pull request before a newer closed one.
#[test]
fn i25_a_push_moves_one_ref_and_a_pull_request_waits_for_it() {
    let _gh = Gh::new();
    let root = common::workdir("git-writes");
    let all = TRACKS.iter().enumerate().flat_map(|(i, t)| DEFAULTS.iter().enumerate().flat_map(move |(j, d)| [0, 2].map(|a| (j == 0 || a == (i + j) as u32 % 2 * 2, (*t, *d, a)))));
    let cases: Vec<(usize, &str, &str, u32)> = all.filter(|(kept, _)| *kept).enumerate().map(|(n, (_, (t, d, a)))| (n, t, d, a)).collect();
    assert_eq!(cases.iter().map(|(_, t, d, a)| (t, d, a)).collect::<HashSet<_>>().len(), 6 * 5 + 6);
    let done: Vec<(Met, Vec<String>)> = std::thread::scope(|s| {
        let work: Vec<_> = (0..8).map(|k| {
            let (root, cases) = (&root, &cases);
            s.spawn(move || {
                let mut met = Met::default();
                let wrong = cases.iter().skip(k).step_by(8).filter_map(|&(n, t, d, a)| case(root, n, t, d, a, &mut met).err()).collect();
                (met, wrong)
            })
        }).collect();
        work.into_iter().map(|w| w.join().unwrap()).collect()
    });
    let wrong: Vec<&String> = done.iter().flat_map(|d| &d.1).collect();
    assert!(wrong.is_empty(), "{} of {} cases: {:#?}", wrong.len(), cases.len(), &wrong[..wrong.len().min(3)]);
    let sum = |f: fn(&Met) -> usize| done.iter().map(|d| f(&d.0)).sum::<usize>();
    let met = [sum(|m| m.published), sum(|m| m.created), sum(|m| m.unpushed), sum(|m| m.detached), sum(|m| m.old_open)];
    println!("published {}, created {}, refused before the push {}, detached {}, open below 20 newer {}", met[0], met[1], met[2], met[3], met[4]);
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
    fs::remove_dir_all(&root).unwrap();
}

/// I25 (B238, B435, B440): a commit leaves Core's data in the session folder out, keeps what the index holds of it and what the user staged outside the folder, and is refused, with HEAD and the index as they were, when ignored data is tracked.
#[test]
fn i25_a_commit_takes_the_folder_without_cores_data() {
    let _gh = Gh::new();
    let root = common::workdir("git-commits");
    let (mut cases, mut taken, mut refused) = (0, 0, 0);
    for at in ["", "app/"] {
        for data in ["none", "untracked", "tracked", "ignored", "ignored and tracked"] {
            cases += 1;
            let what = format!("folder {at:?}, data {data}");
            let repo = root.join(cases.to_string());
            init(&repo);
            let dir: PathBuf = if at.is_empty() { repo.clone() } else { repo.join("app") };
            fs::create_dir_all(dir.join("data")).unwrap();
            for f in ["edited.txt", "removed.txt", "kept.txt"] {
                fs::write(dir.join(f), "1\n").unwrap();
            }
            fs::write(repo.join("top.txt"), "1\n").unwrap();
            if data.starts_with("ignored") {
                fs::write(dir.join(".gitignore"), "data/\n").unwrap();
            }
            let tracked = matches!(data, "tracked" | "ignored and tracked");
            git(&repo, &["add", "-A"]);
            if data != "none" {
                fs::write(dir.join("data/core.json"), "1\n").unwrap();
            }
            if tracked {
                git(&dir, &["add", "-f", "data/core.json"]);
            }
            git(&repo, &["commit", "-q", "-m", "base"]);
            fs::write(dir.join("edited.txt"), "2\n").unwrap();
            fs::remove_file(dir.join("removed.txt")).unwrap();
            fs::write(dir.join("new é.txt"), "2\n").unwrap();
            fs::write(dir.join("staged.txt"), "2\n").unwrap();
            git(&dir, &["add", "staged.txt"]);
            let mut want = vec![format!("{at}edited.txt"), format!("{at}new é.txt"), format!("{at}removed.txt"), format!("{at}staged.txt")];
            fs::write(repo.join("top.txt"), "2\n").unwrap();
            if at.is_empty() {
                want.push("top.txt".into());
            } else {
                git(&repo, &["add", "top.txt"]);
            }
            if data != "none" {
                fs::write(dir.join("data/core.json"), "2\n").unwrap();
                if tracked {
                    git(&dir, &["add", "-f", "data/core.json"]);
                    fs::write(dir.join("data/core.json"), "3\n").unwrap();
                }
            }
            let exclude = (data != "none").then_some("data");
            let index = |path: &str| git(&repo, &["ls-files", "-s", "--", path]);
            let held = |repo: &Path| (git(repo, &["rev-parse", "HEAD"]), git(repo, &["ls-files", "-s"]));
            let (before, top, core) = (held(&repo), index("top.txt"), index(&format!("{at}data")));
            let st = run(&dir, exclude, GitAction::Status).unwrap().unwrap();
            assert_eq!(st.changed as usize, want.len(), "{what}: {st:?}");
            let done = run(&dir, exclude, GitAction::Commit { message: "add".into(), branch: "main".into() });
            if data == "ignored and tracked" {
                assert!(says(&done, "holds Core's data and tracked files that .gitignore ignores") && held(&repo) == before, "{what}: {done:?}");
                refused += usize::from(done.is_err());
            } else {
                let st = done.unwrap_or_else(|e| panic!("{what}: {e}")).unwrap();
                let shown = git(&repo, &["-c", "core.quotePath=false", "show", "--name-only", "--format=", "HEAD"]);
                assert_eq!(shown.lines().collect::<Vec<_>>(), want, "{what}");
                assert_eq!(st.changed, 0, "{what}");
                assert_eq!(index(&format!("{at}data")), core, "{what}: what the index holds of Core's data");
                if !at.is_empty() {
                    assert_eq!(index("top.txt"), top, "{what}: what the user staged elsewhere");
                }
                taken += usize::from(shown.lines().count() == want.len());
            }
        }
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!((cases, taken, refused), (10, 8, 2));
}

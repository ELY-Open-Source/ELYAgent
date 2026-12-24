use std::fs;
use std::path::PathBuf;

use proptest::prelude::*;
use proptest::sample::select;

use super::*;
use super::tests::files_of;
use super::tree::listing;
use crate::protocol::FileEntry;

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

/// A session folder holding `a/in.txt`, `b/` and links (`lo` to a folder outside, `li` to `a`, and on Unix `lf` to a file outside), beside `out/` with `secret.txt` and `deep/s.txt`.
fn fixture(name: &str) -> (PathBuf, PathBuf) {
    let base = canonical(&crate::repo_tmp(name)).unwrap();
    let (dir, out) = (base.join("dir"), base.join("out"));
    fs::create_dir_all(dir.join("a")).unwrap();
    fs::create_dir_all(dir.join("b")).unwrap();
    fs::create_dir_all(out.join("deep")).unwrap();
    fs::write(dir.join("a").join("in.txt"), "inside").unwrap();
    fs::write(out.join("secret.txt"), "SECRET").unwrap();
    fs::write(out.join("deep").join("s.txt"), "SECRET").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&out, dir.join("lo")).unwrap();
        std::os::unix::fs::symlink(dir.join("a"), dir.join("li")).unwrap();
        std::os::unix::fs::symlink(out.join("secret.txt"), dir.join("lf")).unwrap();
    }
    #[cfg(windows)]
    for (link, target) in [(dir.join("lo"), &out), (dir.join("li"), &dir.join("a"))] {
        let made = crate::start::output(std::process::Command::new("cmd").arg("/c").arg("mklink").arg("/J").arg(&link).arg(target)).unwrap();
        assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stderr));
    }
    (base, dir)
}

/// A path built from segments that stay in, climb out, pass links or name outside files, with absolute and backslash forms.
fn path(out: String) -> impl Strategy<Value = String> {
    let segment = select(vec!["..", ".", "a", "b", "in.txt", "secret.txt", "deep", "s.txt", "lo", "li", "lf", "out", "", "x"]);
    let lead = select(vec![String::new(), "/".to_owned(), format!("{out}/"), "C:".to_owned(), "\\\\".to_owned(), "./".to_owned()]);
    (lead, prop::collection::vec(segment, 0..6), any::<bool>(), any::<bool>())
        .prop_map(|(lead, parts, back, trail)| format!("{lead}{}{}", parts.join(if back { "\\" } else { "/" }), if trail { "/" } else { "" }))
}

/// Whether `p`, after one trailing `/` is dropped, has an empty, `.` or `..` segment or a backslash.
fn odd(p: &str) -> bool {
    let p = p.strip_suffix('/').unwrap_or(p);
    p.contains('\\') || p.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

proptest! {
    #![proptest_config(config(1))]

    /// I22: whatever path is asked for, files.read, files.tree, files.find and locate (which file attachments use) return nothing from outside the session folder; files.tree refuses empty, `.` and `..` segments and backslashes.
    #[test]
    fn i22_no_path_reaches_outside_the_session_folder(paths in prop::collection::vec(path("OUT".into()), 400)) {
        let (base, dir) = fixture("prop-files-outside");
        let out = base.join("out").to_string_lossy().replace('\\', "/");
        let real = fs::canonicalize(&dir).unwrap();
        let found = ["", "s", "secret", "s.txt", "ou", "lo", "deep", "li", "in"].iter().map(|q| find(&dir, None, q).map(|m| m.entries)).chain([listing(&dir, None, FIND_SCAN).map(|l| l.0)]).collect::<Result<Vec<_>, _>>().map(|v| v.concat());
        let mut results = Vec::new();
        for p in paths.iter().map(|p| p.replace("OUT", &out)) {
            let read = read(&dir, &p);
            let listed = tree(&dir, None, Some(&p));
            let located = locate(&dir, &p);
            results.push((p, read, listed, located));
        }
        fs::remove_dir_all(&base).unwrap();
        let found = found.unwrap();
        prop_assert!(found.iter().all(|e| ["a", "a/in.txt", "b", "lo", "li", "lf"].contains(&e.path.as_str())), "{:?}", found);
        for (p, read, listed, located) in results {
            if let Ok(text) = &read {
                prop_assert_eq!(text.as_str(), "inside", "read {}", p);
            }
            if let Ok(entries) = &listed {
                prop_assert!(p.is_empty() || !odd(&p), "tree accepted {}", p);
                prop_assert!(entries.iter().all(|e| !e.path.contains("secret") && !e.path.contains("deep") && !e.path.contains("..")), "tree {}: {:?}", p, entries);
            }
            if let Ok(found) = &located {
                prop_assert!(found.starts_with(&real) && found.ends_with("in.txt"), "locate {} gave {}", p, found.display());
            }
        }
    }
}

#[test]
fn the_fixture_links_resolve_outside_and_inside() {
    let (base, dir) = fixture("files-fixture");
    let outside = fs::read_to_string(dir.join("lo").join("secret.txt"));
    let inside = fs::read_to_string(dir.join("li").join("in.txt"));
    fs::remove_dir_all(&base).unwrap();
    assert_eq!(outside.unwrap(), "SECRET", "lo leads out");
    assert_eq!(inside.unwrap(), "inside");
}

/// Files under `dir` git lists as untracked and not ignored, `/`-separated.
fn git_files(dir: &std::path::Path) -> std::collections::BTreeSet<String> {
    let out = git::git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]).unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    out.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8(p.to_vec()).unwrap()).collect()
}

proptest! {
    #![proptest_config(config(48))]

    /// I23: with any ignore rules in the root and a subfolder and either core.ignorecase, find lists exactly the files git lists, from the repo root or a subfolder, and tree of each folder lists exactly git's files directly in it; rules above the repo root never apply (a subfolder git ignores as a whole is not compared).
    #[test]
    fn i23_find_and_tree_list_what_git_lists(
        files in prop::collection::btree_set((select(vec!["", "d1/", "d2/", "d1/e/"]), select(vec!["f1.txt", "f2.log", "g.md", "x"])), 1..12),
        root in prop::collection::vec(select(vec!["*.log", "d1/", "!f2.log", "d2/*.txt", "/f1.txt", "F1.TXT", "**/x", "d1/e/", "E/", "*.MD", "d*/g.md", "!d1/e/x"]), 0..4),
        sub in prop::collection::vec(select(vec!["*.txt", "!f1.txt", "e/", "/x", "G.md"]), 0..3),
        ignorecase in any::<bool>(),
    ) {
        let base = canonical(&crate::repo_tmp("prop-files-git")).unwrap();
        fs::write(base.join(".gitignore"), "*.md\n*.log\n").unwrap();
        let dir = base.join("r");
        fs::create_dir(&dir).unwrap();
        let out = git::git(&dir, ["init", "-q"]).unwrap();
        prop_assert!(out.status.success());
        let set = git::git(&dir, ["config", "core.ignorecase", if ignorecase { "true" } else { "false" }]).unwrap();
        prop_assert!(set.status.success(), "git config: {}", String::from_utf8_lossy(&set.stderr));
        for (folder, name) in &files {
            fs::create_dir_all(dir.join(folder)).unwrap();
            fs::write(dir.join(folder).join(name), "x").unwrap();
        }
        fs::create_dir_all(dir.join("d1")).unwrap();
        fs::write(dir.join(".gitignore"), root.join("\n")).unwrap();
        fs::write(dir.join("d1").join(".gitignore"), sub.join("\n")).unwrap();
        let want = git_files(&dir);
        let found: std::collections::BTreeSet<String> = files_of(&dir, None).unwrap().into_iter().map(|e| e.path).collect();
        let d1 = dir.join("d1");
        let d1_ignored = match git::git(&dir, ["check-ignore", "-q", "d1"]).unwrap().status.code() {
            Some(0) => true,
            Some(1) => false,
            code => panic!("git check-ignore d1 exited with {code:?}"),
        };
        let (want_d1, found_d1): (std::collections::BTreeSet<String>, std::collections::BTreeSet<String>) = (git_files(&d1), files_of(&d1, None).unwrap().into_iter().map(|e| e.path).collect());
        let mut folders = vec![String::new()];
        let mut listed = Vec::new();
        while let Some(folder) = folders.pop() {
            let entries = tree(&dir, None, (!folder.is_empty()).then_some(folder.as_str())).unwrap();
            for e in entries {
                prop_assert_eq!(e.path.rsplit_once('/').map_or("", |(p, _)| p), folder.as_str(), "tree({:?}) listed {:?}", folder, e.path);
                if e.dir { folders.push(e.path) } else { listed.push(e.path) }
            }
        }
        fs::remove_dir_all(&base).unwrap();
        prop_assert_eq!(&found, &want);
        if !d1_ignored {
            prop_assert_eq!(found_d1, want_d1, "d1 as the session folder");
        }
        prop_assert_eq!(listed.into_iter().collect::<std::collections::BTreeSet<_>>(), want);
    }
}

/// Runs git in `dir` and fails the case when it fails.
fn git_in(dir: &std::path::Path, args: &[&str]) {
    let out = git::git(dir, [&["-c", "user.name=ely", "-c", "user.email=ely@test", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=no-hooks", "-c", "core.autocrlf=false"][..], args].concat()).unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

proptest! {
    #![proptest_config(config(24))]

    /// I24 (V36): with repositories of their own (with or without commits, empty or not) among untracked files, the diff succeeds, shows every untracked file outside them as new and nothing inside them.
    #[test]
    fn i24_nested_repositories_stay_out_of_the_diff(
        repos in prop::collection::vec((select(vec!["", "p/", "p/q/"]), 0u8..3), 0..4),
        files in prop::collection::vec((select(vec!["", "p/", "p/q/"]), prop::option::of(0usize..4)), 1..8),
    ) {
        let dir = canonical(&crate::repo_tmp("prop-files-nested")).unwrap();
        git_in(&dir, &["init", "-q"]);
        fs::write(dir.join("t.txt"), "t\n").unwrap();
        git_in(&dir, &["add", "-A"]);
        git_in(&dir, &["commit", "-qm", "base"]);
        let base = base(&dir).unwrap();
        let mut homes = Vec::new();
        for (i, (folder, kind)) in repos.iter().enumerate() {
            let home = format!("{folder}r{i}");
            fs::create_dir_all(dir.join(&home)).unwrap();
            git_in(&dir.join(&home), &["init", "-q"]);
            if *kind > 0 {
                fs::write(dir.join(&home).join("inner.txt"), "inner\n").unwrap();
            }
            if *kind > 1 {
                git_in(&dir.join(&home), &["add", "-A"]);
                git_in(&dir.join(&home), &["commit", "-qm", "inner"]);
            }
            homes.push(home);
        }
        let mut want = std::collections::BTreeSet::new();
        for (i, (folder, inside)) in files.iter().enumerate() {
            let path = match inside.and_then(|k| homes.get(k)) {
                Some(home) => format!("{home}/inner{i}.txt"),
                None => format!("{folder}f{i}.txt"),
            };
            fs::create_dir_all(dir.join(&path).parent().unwrap()).unwrap();
            fs::write(dir.join(&path), format!("file{i}\n")).unwrap();
            if !homes.iter().any(|h| path.starts_with(&format!("{h}/"))) {
                want.insert(path);
            }
        }
        let got = diff(&dir, base.as_deref());
        fs::remove_dir_all(&dir).unwrap();
        let got = got.unwrap();
        let shown: std::collections::BTreeSet<String> = got.lines().filter_map(|l| l.strip_prefix("+++ b/")).map(str::to_owned).collect();
        prop_assert_eq!(shown, want, "{}", got);
        prop_assert!(!got.contains("+inner\n") && !got.contains("inner.txt") && !got.contains("/inner"), "{}", got);
    }
}

/// Where `query` sits in lower-cased `path` by PRD order, from the definitions rather than the code under test.
fn model_tier(path: &str, query: &str) -> Option<u8> {
    let name = &path[path.rfind('/').map_or(0, |i| i + 1)..];
    let in_order = |hay: &str| {
        let mut at = 0;
        query.chars().all(|q| match hay[at..].find(q) {
            Some(i) => {
                at += i + q.len_utf8();
                true
            }
            None => false,
        })
    };
    [name.find(query) == Some(0), name.contains(query), path.contains(query), in_order(path)].iter().position(|hit| *hit).map(|t| t as u8)
}

proptest! {
    #![proptest_config(config(256))]

    /// T108: find returns the first 50 matches by tier (name prefix, name, path, characters in order; any case), then changed, then shorter path, then path order; an empty query keeps the changed files; nothing left out ranks above the last returned.
    #[test]
    fn t108_find_ranks_by_tier_changed_length_and_path(
        entries in prop::collection::btree_map("[aAbß/.]{1,8}", (any::<bool>(), any::<bool>()), 0..140),
        query in "[aAbß.]{0,3}",
    ) {
        let entries: Vec<FileEntry> = entries.into_iter().map(|(path, (dir, changed))| FileEntry { path, dir, changed }).collect();
        let got = super::tree::rank(entries.clone(), &query);
        let q = query.to_lowercase();
        let mut want: Vec<(u8, bool, usize, String)> = entries
            .iter()
            .filter_map(|e| if q.is_empty() { e.changed.then_some(0) } else { model_tier(&e.path.to_lowercase(), &q) }.map(|t| (t, !e.changed, e.path.chars().count(), e.path.clone())))
            .collect();
        want.sort();
        let want: Vec<String> = want.into_iter().take(50).map(|w| w.3).collect();
        prop_assert_eq!(got.iter().map(|e| e.path.clone()).collect::<Vec<_>>(), want);
    }
}

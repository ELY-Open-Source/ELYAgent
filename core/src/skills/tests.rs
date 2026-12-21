use std::collections::BTreeSet;
use std::fs;

use proptest::prelude::*;

use super::*;

fn dir(name: &str) -> PathBuf {
    let d = crate::repo_tmp(name);
    fs::create_dir_all(&d).unwrap();
    d
}

fn skill(base: &Path, folder: &str, text: &str) -> PathBuf {
    let d = root(base, Dir::Agents).join(folder);
    fs::create_dir_all(&d).unwrap();
    fs::write(d.join("SKILL.md"), text).unwrap();
    d
}

fn named(name: &str, body: &str) -> String {
    format!("---\nname: {name}\ndescription: about {name}\n---\n{body}")
}

fn rows(l: &[SkillEntry]) -> Vec<(String, bool, bool)> {
    l.iter().map(|e| (e.name.clone(), e.folder.is_some(), e.problem.is_none())).collect()
}

#[test]
fn t110_the_yaml_header_gives_name_and_description_and_the_body_follows_it() {
    let ok = |text: &str| head(text).unwrap();
    let s = |a: &str, b: &str, c: &str| (a.to_owned(), b.to_owned(), c.to_owned());
    assert_eq!(ok("---\nname: a\ndescription: b c\n---\nbody\n"), s("a", "b c", "body\n"));
    assert_eq!(ok("\u{feff}---\r\nname: \"a: b\"\r\ndescription: 'it''s'\r\nlicense: MIT\r\n---\r\nx"), s("a: b", "it's", "x"));
    assert_eq!(ok("---\nname: a\ndescription: |\n  one\n  two\nmetadata:\n  k: SECRET\n---\n"), s("a", "one\ntwo", ""));
    assert_eq!(ok("---\nname: a\ndescription: >-\n  one\n  two\n---\n"), s("a", "one two", ""));
    let bad = |text: &str| head(text).unwrap_err();
    assert!(bad("# no header").contains("does not open"));
    assert!(bad("---\nname: a\n").contains("no closing"));
    assert!(bad("---\ndescription: d\n---\n").contains("no name"));
    assert!(bad("---\nname: a\ndescription: \"  \"\n---\n").contains("no description"));
    assert!(bad("---\nname: [a\n---\n").contains("YAML header"));
    assert!(bad("---\nname: |-\n  a\n  b\ndescription: d\n---\n").contains("line break"));
    assert!(bad(&format!("---\nname: {}\ndescription: d\n---\n", "n".repeat(65))).contains("over 64"));
    assert!(bad(&format!("---\nname: a\ndescription: {}\n---\n", "d".repeat(1025))).contains("over 1024"));
}

#[test]
fn t110_listing_reads_both_places_and_a_usable_folder_skill_wins_a_shared_name() {
    let base = dir("skills-list");
    let (home, folder, data) = (base.join("home"), base.join("folder"), base.join("data"));
    fs::create_dir_all(&data).unwrap();
    skill(&home, "shared", &named("shared", "user"));
    skill(&home, "mine", &named("mine", "user only"));
    skill(&home, "broken", &named("broken", "user broken"));
    let theirs = skill(&folder, "shared", &named("shared", "folder"));
    skill(&folder, "broken", "no header");
    skill(&folder, "big", &named("big", &"x".repeat(BODY + 1)));
    skill(&folder, "full", &named("full", &"x".repeat(BODY)));
    fs::create_dir_all(root(&folder, Dir::Agents).join("empty")).unwrap();
    fs::write(root(&folder, Dir::Agents).join("README.md"), "not a skill").unwrap();
    let f = folder.display().to_string();
    let one = list(&data, Some(&home), std::slice::from_ref(&f), Dir::Agents, true).unwrap();
    let all = list(&data, Some(&home), std::slice::from_ref(&f), Dir::Agents, false).unwrap();
    set(&data, Dir::Agents, "mine", false).unwrap();
    let off = list(&data, Some(&home), &[], Dir::Agents, false).unwrap();
    let found = find(&data, Some(&home), &folder, Dir::Agents, "shared").map(|f| (f.entry.path.clone(), f.block(), f.size()));
    let full = find(&data, Some(&home), &folder, Dir::Agents, "full").map(|f| f.size());
    let fallback = find(&data, Some(&home), &folder, Dir::Agents, "broken").map(|f| f.entry.folder.clone());
    let errors = ["mine", "big", "nope"].map(|n| find(&data, Some(&home), &folder, Dir::Agents, n).err().map(|e| e.to_string()));
    set(&data, Dir::Agents, "mine", true).unwrap();
    let back = find(&data, Some(&home), &folder, Dir::Agents, "mine").is_ok();
    let stored = fs::read_to_string(data.join(FILE)).unwrap();
    fs::remove_dir_all(&base).unwrap();
    let r = |n: &str, f: bool, ok: bool| (n.to_owned(), f, ok);
    assert_eq!(rows(&one), [r("big", true, false), r("broken", true, false), r("full", true, true), r("shared", true, true), r("broken", false, true), r("mine", false, true)]);
    assert_eq!(rows(&all).len(), 7, "{all:?}");
    assert!(one.windows(2).all(|w| w[0].path < w[1].path), "path order");
    assert!(one[0].problem.as_deref().unwrap().contains("body") && one[0].problem.as_deref().unwrap().contains("over 65536"), "{:?}", one[0]);
    assert_eq!(full.unwrap(), named("full", &"x".repeat(BODY)).len() as u64, "a body of exactly 64 KiB is usable and size counts the whole file");
    assert_eq!(off.iter().map(|e| (e.name.as_str(), e.enabled)).collect::<Vec<_>>(), [("broken", true), ("mine", false), ("shared", true)]);
    let (path, block, size) = found.unwrap();
    assert_eq!(path, theirs.display().to_string());
    assert_eq!(size, named("shared", "folder").len() as u64);
    assert!(block.contains("<skill>\nfolder\n</skill>") && !block.contains("about shared"), "the body after the header only: {block}");
    assert_eq!(fallback.unwrap(), None, "a broken folder skill leaves the user's of its name usable");
    assert!(errors[0].as_deref().unwrap().contains("turned off"), "{errors:?}");
    assert!(errors[1].as_deref().unwrap().contains("over"), "{errors:?}");
    assert_eq!(errors[2].as_deref(), Some("no skill named nope"));
    assert!(back);
    assert_eq!(serde_json::from_str::<serde_json::Value>(&stored).unwrap(), serde_json::json!({"disabled": {}}));
}

#[test]
fn t110_skills_sharing_a_name_in_one_place_are_not_usable() {
    let base = dir("skills-twins");
    let (home, folder) = (base.join("home"), base.join("folder"));
    skill(&folder, "a", &named("demo", "a"));
    skill(&folder, "b", &named("demo", "b"));
    skill(&folder, "demo", "no header");
    skill(&folder, "z", &named("solo", "z"));
    skill(&home, "demo", &named("demo", "user"));
    let f = folder.display().to_string();
    let one = list(&base, Some(&home), std::slice::from_ref(&f), Dir::Agents, true).unwrap();
    let demo = find(&base, Some(&home), &folder, Dir::Agents, "demo").map(|f| f.entry.folder.clone());
    let solo = find(&base, None, &folder, Dir::Agents, "solo").is_ok();
    fs::remove_dir_all(&base).unwrap();
    assert!(one.iter().filter(|e| e.folder.is_some() && e.name == "demo").all(|e| e.problem.is_some()), "{one:?}");
    assert!(one.iter().any(|e| e.folder.is_none() && e.name == "demo" && e.problem.is_none()), "the user's demo stays listed and usable: {one:?}");
    assert_eq!(demo.unwrap(), None, "attaching demo takes the user's, as listed");
    assert!(solo);
}

#[test]
fn t110_bad_names_and_a_broken_skills_json_are_errors() {
    let data = dir("skills-bad");
    let names = ["", " a", "a\n", &"n".repeat(65)].map(|n| set(&data, Dir::Agents, n, false).is_err());
    fs::write(data.join(FILE), r#"{"off": []}"#).unwrap();
    let broken = list(&data, None, &[], Dir::Agents, false).err().map(|e| e.to_string());
    fs::write(data.join(FILE), vec![b' '; LARGEST as usize + 1]).unwrap();
    let huge = list(&data, None, &[], Dir::Agents, false).err().map(|e| e.to_string());
    fs::remove_file(data.join(FILE)).unwrap();
    fs::create_dir(data.join(FILE)).unwrap();
    let folder = set(&data, Dir::Agents, "a", false).err().map(|e| e.to_string());
    fs::remove_dir_all(&data).unwrap();
    assert_eq!(names, [true; 4]);
    assert!(broken.unwrap().contains("unknown field"));
    assert!(huge.unwrap().contains("over 1048576 bytes"));
    assert!(folder.is_some(), "a skills.json that is not a regular file is an error");
}

#[cfg(unix)]
fn mkfifo(path: &Path) {
    let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
}

#[cfg(unix)]
#[test]
fn t110_a_fifo_or_an_unreadable_folder_is_a_problem_not_a_hang_or_a_gap() {
    use std::os::unix::fs::PermissionsExt;
    let base = dir("skills-unix");
    let data = base.join("data");
    fs::create_dir_all(&data).unwrap();
    let fifo = root(&base, Dir::Agents).join("fifo");
    fs::create_dir_all(&fifo).unwrap();
    mkfifo(&fifo.join("SKILL.md"));
    skill(&base, "locked", &named("locked", "x"));
    let skills = root(&base, Dir::Agents);
    fs::set_permissions(&skills, fs::Permissions::from_mode(0o600)).unwrap();
    let denied = fs::metadata(skills.join("locked")).is_err();
    let locked = list(&data, Some(&base), &[], Dir::Agents, false);
    fs::set_permissions(&skills, fs::Permissions::from_mode(0o700)).unwrap();
    let open = list(&data, Some(&base), &[], Dir::Agents, false).unwrap();
    mkfifo(&data.join(FILE));
    let stored = [list(&data, Some(&base), &[], Dir::Agents, false).err(), set(&data, Dir::Agents, "a", false).err(), find(&data, Some(&base), &base, Dir::Agents, "locked").err()].map(|e| e.map(|e| e.to_string()));
    fs::remove_dir_all(&base).unwrap();
    let locked = locked.unwrap();
    assert_eq!(locked.len(), 2, "{locked:?}");
    if denied {
        assert!(locked.iter().all(|e| e.problem.is_some()), "a folder Core cannot stat is listed with its problem: {locked:?}");
    }
    let fifo = open.iter().find(|e| e.name == "fifo").unwrap();
    assert!(fifo.problem.as_deref().unwrap().contains("not a regular file"), "{fifo:?}");
    assert!(stored.iter().all(|e| e.as_deref().is_some_and(|e| e.contains("not a regular file"))), "a skills.json FIFO is an error, not a hang: {stored:?}");
}

#[cfg(target_os = "linux")]
#[test]
fn t110_a_skill_folder_whose_path_is_not_utf8_is_left_out() {
    use std::os::unix::ffi::OsStrExt;
    let base = dir("skills-bytes");
    for tail in [0xffu8, 0xfe] {
        let odd = root(&base, Dir::Agents).join(std::ffi::OsStr::from_bytes(&[b'x', tail]));
        fs::create_dir_all(&odd).unwrap();
        fs::write(odd.join("SKILL.md"), named("odd", "x")).unwrap();
    }
    skill(&base, "plain", &named("plain", "p"));
    let listed = list(&base, Some(&base), &[], Dir::Agents, false).unwrap();
    let odd = find(&base, Some(&base), &base, Dir::Agents, "odd").err().map(|e| e.to_string());
    fs::remove_dir_all(&base).unwrap();
    assert_eq!(rows(&listed), [("plain".to_owned(), false, true)]);
    assert_eq!(odd.as_deref(), Some("no skill named odd"));
}

/// T139a review: turning skills off stops before skills.json would pass its read limit, and a bad SKILL.md with a huge name lists with a short problem.
#[test]
fn t139a_skills_json_and_problems_stay_within_their_limits() {
    let data = dir("skills-limits");
    let names = |n: usize| (0..n).map(|i| format!("{i:0>60}")).collect::<BTreeSet<_>>();
    let size = |n: usize| serde_json::to_vec_pretty(&Stored { disabled: BTreeMap::from([("agents".to_owned(), names(n))]) }).unwrap().len() as u64;
    let each = size(2) - size(1);
    let written = 1 + ((LARGEST - size(1)) / each) as usize;
    fs::write(data.join(FILE), serde_json::to_vec_pretty(&Stored { disabled: BTreeMap::from([("agents".to_owned(), names(written))]) }).unwrap()).unwrap();
    let refused = set(&data, Dir::Agents, &format!("{written:0>60}"), false).unwrap_err();
    let still = off(&data, Dir::Agents).map(|d| d.len());
    let back = set(&data, Dir::Agents, &format!("{:0>60}", 0), true);
    let base = data.join("home");
    skill(&base, "big", &named(&"n".repeat(500_000), ""));
    let listed = list(&data, Some(&base), &[], Dir::Agents, true).unwrap();
    fs::remove_dir_all(&data).unwrap();
    assert!(matches!(&refused, SkillError::Invalid(m) if m.contains("would pass")), "{refused:?}");
    assert_eq!(still.unwrap(), written, "the file still reads after the refused write");
    assert!(back.is_ok(), "{back:?}");
    let problem = listed[0].problem.as_deref().unwrap_or_default();
    assert!(!problem.is_empty() && problem.chars().count() <= PROBLEM, "{} characters", problem.chars().count());
}

#[test]
fn t110_pages_hold_every_skill_once_in_path_order() {
    let entry = |i: usize| SkillEntry { name: format!("s{i}"), description: "d".repeat(1000), path: format!("p{i:04}"), folder: None, enabled: true, problem: None };
    let all: Vec<SkillEntry> = (0..3000).map(entry).collect();
    let (mut seen, mut after, mut pages) = (Vec::new(), None::<String>, 0);
    loop {
        let (page, more) = page(all.clone(), after.as_deref()).unwrap();
        assert!(serde_json::to_vec(&page).unwrap().len() <= LIST_PAGE_BYTES + 4096, "page {pages}");
        after = page.last().map(|e| e.path.clone());
        seen.extend(page.into_iter().map(|e| e.path));
        pages += 1;
        if !more {
            break;
        }
    }
    assert_eq!(seen, all.iter().map(|e| e.path.clone()).collect::<Vec<_>>());
    assert!(pages >= 3, "{pages} pages");
}

fn template(name: &str, path: &str, body: &str) -> String {
    let [a, rest] = BLOCK.trim_end().splitn(2, "{name}").collect::<Vec<_>>()[..] else { panic!("no name") };
    let [b, rest] = rest.splitn(2, "{path}").collect::<Vec<_>>()[..] else { panic!("no path") };
    let [c, d] = rest.splitn(2, "{body}").collect::<Vec<_>>()[..] else { panic!("no body") };
    format!("{a}{name}{b}{path}{c}{body}{d}")
}

proptest! {
    #[test]
    fn t110_each_field_fills_its_place_once_whatever_it_holds(name in "[{}a-z]{0,12}", path in "(\\{body\\}|\\{name\\}|[a-z/]){0,6}", body in "(\\{path\\}|\\{name\\}|[a-z\n]){0,8}") {
        let found = Found { entry: SkillEntry { name: name.clone(), description: String::new(), path: path.clone(), folder: None, enabled: true, problem: None }, body: body.clone(), size: 0 };
        prop_assert_eq!(found.block(), template(&name, &path, &body));
    }

    #[test]
    fn t110_a_usable_folder_skill_hides_only_the_user_skill_of_its_name(user in prop::collection::btree_set("[a-c]", 0..3), mine in prop::collection::btree_set("[a-c]", 0..3), broken in prop::collection::btree_set("[a-c]", 0..2)) {
        let base = dir(&format!("skills-prop-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let (home, folder) = (base.join("home"), base.join("folder"));
        for n in &user {
            skill(&home, n, &named(n, "u"));
        }
        for n in &mine {
            skill(&folder, n, &named(n, "f"));
        }
        for n in broken.iter().filter(|n| !mine.contains(*n)) {
            skill(&folder, n, "no header");
        }
        let f = folder.display().to_string();
        let one = list(&base, Some(&home), std::slice::from_ref(&f), Dir::Agents, true).unwrap();
        let all = list(&base, Some(&home), std::slice::from_ref(&f), Dir::Agents, false).unwrap();
        let picked: Vec<Option<bool>> = ["a", "b", "c"].iter().map(|n| find(&base, Some(&home), &folder, Dir::Agents, n).ok().map(|f| f.entry.folder.is_some())).collect();
        fs::remove_dir_all(&base).unwrap();
        let got: BTreeSet<(String, bool)> = one.iter().map(|e| (e.name.clone(), e.folder.is_some())).collect();
        let bad: BTreeSet<&String> = broken.iter().filter(|n| !mine.contains(*n)).collect();
        let want: BTreeSet<(String, bool)> = user.iter().filter(|n| !mine.contains(*n)).map(|n| (n.clone(), false)).chain(mine.iter().chain(bad.iter().copied()).map(|n| (n.clone(), true))).collect();
        prop_assert_eq!(got, want);
        prop_assert_eq!(all.len(), user.len() + mine.len() + bad.len());
        for (n, p) in ["a", "b", "c"].iter().zip(picked) {
            let listed = one.iter().find(|e| e.name == *n && e.problem.is_none()).map(|e| e.folder.is_some());
            prop_assert_eq!(p, listed, "attaching {} takes the usable skill the list shows", n);
        }
    }
}

static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// T154: Claude Code reads `.claude/skills`, every other agent `.agents/skills`, and each folder keeps its own turned-off names.
#[test]
fn t154_each_agent_reads_its_own_skills_folder_and_turning_off_stays_in_it() {
    let base = dir("skills-agents");
    let (home, folder, data) = (base.join("home"), base.join("folder"), base.join("data"));
    fs::create_dir_all(&data).unwrap();
    let put = |b: &Path, which: Dir, name: &str, body: &str| {
        let d = root(b, which).join(name);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), named(name, body)).unwrap();
    };
    put(&home, Dir::Claude, "review", "claude home");
    put(&folder, Dir::Claude, "local", "claude folder");
    put(&home, Dir::Agents, "review", "agents home");
    let f = folder.display().to_string();
    let names = |which: Dir| list(&data, Some(&home), std::slice::from_ref(&f), which, true).unwrap().into_iter().map(|e| (e.name, e.enabled)).collect::<Vec<_>>();
    let (claude, agents) = (names(Dir::of("claude")), names(Dir::of("codex")));
    let body = |which: Dir| find(&data, Some(&home), &folder, which, "review").map(|f| f.body().to_owned()).map_err(|e| e.to_string());
    let bodies = (body(Dir::Claude), body(Dir::Agents));
    set(&data, Dir::Claude, "review", false).unwrap();
    let after = (names(Dir::Claude), names(Dir::Agents), body(Dir::Claude), body(Dir::Agents));
    let stored = fs::read_to_string(data.join(FILE)).unwrap();
    fs::write(data.join(FILE), r#"{"disabled": ["review"]}"#).unwrap();
    let legacy = (names(Dir::Claude), names(Dir::Agents));
    fs::write(data.join(FILE), r#"{"disabled": {"gemini": ["review"]}}"#).unwrap();
    let unknown = list(&data, None, &[], Dir::Claude, false).err().map(|e| e.to_string());
    fs::remove_dir_all(&base).unwrap();
    let e = |n: &str, on: bool| (n.to_owned(), on);
    assert_eq!(claude, [e("local", true), e("review", true)]);
    assert_eq!(agents, [e("review", true)]);
    assert_eq!(bodies, (Ok("claude home".to_owned()), Ok("agents home".to_owned())));
    assert_eq!(after.0, [e("local", true), e("review", false)]);
    assert_eq!(after.1, [e("review", true)], "turning off in .claude/skills leaves .agents/skills alone");
    assert!(after.2.unwrap_err().contains("turned off"));
    assert_eq!(after.3, Ok("agents home".to_owned()));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&stored).unwrap(), serde_json::json!({"disabled": {"claude": ["review"]}}));
    assert_eq!(legacy, (vec![e("local", true), e("review", true)], vec![e("review", false)]), "a bare list is what Core wrote for .agents/skills");
    assert!(unknown.unwrap().contains("not a skills folder"));
}

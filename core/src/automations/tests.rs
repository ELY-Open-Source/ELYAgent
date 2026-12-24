use std::fs;

use super::*;
use crate::protocol::Rule;
use crate::session::Permission;

fn dir(name: &str) -> PathBuf {
    let d = crate::repo_tmp(name);
    fs::create_dir_all(&d).unwrap();
    d
}

fn utc() -> TimeZone {
    TimeZone::UTC
}

/// 2026-12-18T00:00Z.
const NOW: u64 = 1_797_552_000_000;

fn auto(name: &str, rule: Rule) -> Automation {
    Automation {
        id: String::new(),
        name: name.to_owned(),
        prompt: "check the build".to_owned(),
        dir: std::env::temp_dir(),
        agent: "claude".to_owned(),
        model: Some("m".to_owned()),
        level: None,
        permission: Permission::Ask,
        goal: true,
        rule,
        enabled: true,
        creator: Creator::Session { id: "ignored".to_owned() },
    }
}

fn every(minutes: u32) -> Rule {
    Rule::Every { minutes }
}

#[test]
fn t111_save_list_and_delete_keep_id_creator_and_anchor() {
    let d = dir("auto-crud");
    let made = save(&d, &utc(), NOW, auto("a", every(10)), Creator::Person {}).unwrap().0;
    let agent = save(&d, &utc(), NOW, auto("b", Rule::Daily { at: "09:00".into(), days: vec![1, 5] }), Creator::Session { id: ID.into() }).unwrap().0;
    let mut renamed = made.automation.clone();
    renamed.name = "a2".into();
    renamed.creator = Creator::Session { id: "forged".into() };
    let edited = save(&d, &utc(), NOW + 25 * 60_000, renamed.clone(), Creator::Person {}).unwrap().0;
    let mut slower = renamed.clone();
    slower.rule = every(30);
    let moved = save(&d, &utc(), NOW + 25 * 60_000, slower, Creator::Person {}).unwrap().0;
    let listed = list(&d, &utc()).unwrap();
    let missing = save(&d, &utc(), NOW, Automation { id: "nope".into(), ..auto("x", every(5)) }, Creator::Person {}).err().map(|e| e.to_string());
    delete(&d, &utc(), &made.automation.id).unwrap();
    let left = list(&d, &utc()).unwrap();
    let gone = delete(&d, &utc(), &made.automation.id).err().map(|e| e.to_string());
    #[cfg(unix)]
    let mode = std::os::unix::fs::PermissionsExt::mode(&fs::metadata(path(&d)).unwrap().permissions()) & 0o777;
    fs::remove_dir_all(&d).unwrap();
    assert!(made.automation.id.len() == 32 && made.automation.id.bytes().all(|b| b.is_ascii_hexdigit()), "{}", made.automation.id);
    assert_eq!(made.automation.creator, Creator::Person {}, "a frontend save is a person's whatever it sends");
    assert_eq!(made.next, Some(NOW + 10 * 60_000));
    assert_eq!(agent.automation.creator, Creator::Session { id: ID.into() });
    assert_eq!(edited.automation.creator, Creator::Person {}, "an edit keeps the creator");
    assert_eq!(edited.next, Some(NOW + 10 * 60_000), "a rename keeps the anchor");
    assert_eq!(moved.next, Some(NOW + 55 * 60_000), "a new rule counts from its save");
    assert_eq!(listed.iter().map(|e| e.automation.name.as_str()).collect::<Vec<_>>(), ["a2", "b"]);
    assert_eq!(listed[1].next, Some(NOW + 9 * 3_600_000), "2026-12-18 is a Friday, day 5");
    assert!(missing.unwrap().contains("no automation with id nope"));
    assert_eq!(left.len(), 1);
    assert!(gone.unwrap().contains("no automation"));
    #[cfg(unix)]
    assert_eq!(mode, 0o600);
}

#[test]
fn t111_bad_automations_are_refused_and_nothing_is_written() {
    let d = dir("auto-bad");
    let base = auto("ok", every(5));
    let cases: Vec<(Automation, &str)> = vec![
        (Automation { name: " ".into(), ..base.clone() }, "name"),
        (Automation { name: " a".into(), ..base.clone() }, "name"),
        (Automation { name: "a\nb".into(), ..base.clone() }, "name"),
        (Automation { name: "n".repeat(101), ..base.clone() }, "name"),
        (Automation { prompt: " \n".into(), ..base.clone() }, "prompt"),
        (Automation { prompt: "p".repeat(PROMPT + 1), ..base.clone() }, "prompt"),
        (Automation { dir: PathBuf::from("relative"), ..base.clone() }, "absolute"),
        (Automation { agent: " ".into(), ..base.clone() }, "agent"),
        (auto("a", every(4)), "not 5 to 525600"),
        (auto("a", every(525_601)), "not 5 to 525600"),
        (Automation { model: Some(" ".into()), ..base.clone() }, "model"),
        (Automation { level: Some("a\tb".into()), ..base.clone() }, "level"),
        (auto("a", Rule::Once { at: "1970-06-01T09:00".into() }), "years"),
        (auto("a", Rule::Once { at: "9998-01-01T09:00".into() }), "years"),
        (auto("a", Rule::Daily { at: "9:00".into(), days: vec![] }), "HH:MM"),
        (auto("a", Rule::Daily { at: "24:00".into(), days: vec![] }), "24:00"),
        (auto("a", Rule::Daily { at: "09:00".into(), days: vec![0] }), "days"),
        (auto("a", Rule::Daily { at: "09:00".into(), days: vec![3, 1] }), "days"),
        (auto("a", Rule::Daily { at: "09:00".into(), days: vec![2, 2] }), "days"),
        (auto("a", Rule::Once { at: "2026-13-01T09:00".into() }), "2026-13-01"),
        (auto("a", Rule::Once { at: "2026-12-18 09:00".into() }), "YYYY-MM-DDTHH:MM"),
        (auto("a", Rule::Once { at: "2026-12-18T09:00:00".into() }), "HH:MM"),
        (auto("a", Rule::Once { at: "2026-12-17T23:59".into() }), "has passed"),
    ];
    let errors: Vec<(String, &str)> = cases.into_iter().map(|(a, want)| (save(&d, &utc(), NOW, a, Creator::Person {}).unwrap_err().to_string(), want)).collect();
    let by = save(&d, &utc(), NOW, base.clone(), Creator::Session { id: "s1".into() }).unwrap_err().to_string();
    let written = path(&d).exists();
    fs::remove_dir_all(&d).unwrap();
    for (got, want) in &errors {
        assert!(got.contains(want), "{got:?} should name {want:?}");
    }
    assert!(by.contains("creating session"), "Core checks the creator it gives before writing: {by}");
    assert!(!written, "a refused save writes nothing");
}

#[test]
fn t111_a_one_time_rule_runs_once_and_turning_back_on_does_not_replay_the_past() {
    let d = dir("auto-once");
    let once = save(&d, &utc(), NOW, auto("o", Rule::Once { at: "2026-12-18T09:30".into() }), Creator::Person {}).unwrap().0;
    let mut off = once.automation.clone();
    off.enabled = false;
    let paused = save(&d, &utc(), NOW + 3_600_000, off.clone(), Creator::Person {}).unwrap().0;
    let mut on = off.clone();
    on.enabled = true;
    let late = save(&d, &utc(), NOW + 10 * 3_600_000, on.clone(), Creator::Person {}).err().map(|e| e.to_string());
    let mut tick = auto("t", every(60));
    tick.enabled = false;
    let tick = save(&d, &utc(), NOW, tick, Creator::Person {}).unwrap().0;
    let mut tick_on = tick.automation.clone();
    tick_on.enabled = true;
    let resumed = save(&d, &utc(), NOW + 1_000, tick_on, Creator::Person {}).unwrap().0;
    fs::remove_dir_all(&d).unwrap();
    assert_eq!(once.next, Some(NOW + 9 * 3_600_000 + 30 * 60_000));
    assert_eq!(paused.next, None, "an automation turned off has no next run");
    assert!(late.unwrap().contains("has passed"), "turning a past one-time rule back on is refused");
    assert_eq!(resumed.next, Some(NOW + 1_000 + 3_600_000), "turning on counts from that moment");
}

#[test]
fn t111_the_file_never_grows_past_what_it_reads_back() {
    let d = dir("auto-limit");
    let once = || Rule::Once { at: "2027-01-01T09:00".into() };
    let big = |i: usize| Automation { prompt: "\\".repeat(4096), ..auto(&format!("a{i}"), if i.is_multiple_of(2) { every(5) } else { once() }) };
    let mut refused = None;
    for i in 0..400 {
        if let Err(e) = save(&d, &utc(), NOW, big(i), Creator::Person {}) {
            refused = Some((i, e.to_string()));
            break;
        }
    }
    let ids: Vec<String> = list(&d, &utc()).unwrap().into_iter().map(|e| e.automation.id).collect();
    let mut failed: Vec<_> = ids.iter().map(|id| ran(&d, id, LATEST, version(&d, id).unwrap(), Some("\u{1}".repeat(ERROR * 600)))).collect();
    let errors = list(&d, &utc()).map(|l| l.iter().all(|e| e.error.as_ref().is_some_and(|e| e.chars().count() == ERROR)));
    failed.extend(ids.iter().skip(1).step_by(2).map(|id| ran(&d, id, LATEST, version(&d, id).unwrap(), None)));
    let readable = list(&d, &utc());
    let size = fs::metadata(path(&d)).unwrap().len();
    fs::remove_dir_all(&d).unwrap();
    let (at, why) = refused.expect("a save past the limit is refused");
    assert!(why.contains("over 1048576"), "{why}");
    assert!(failed.iter().all(Result::is_ok), "a saved automation always has room for its last run and error: {:?}", failed.iter().find(|r| r.is_err()));
    let readable = readable.unwrap();
    assert_eq!(readable.len(), at, "every saved automation reads back");
    assert!(errors.unwrap(), "an error is kept to its first {ERROR} characters");
    assert!(readable.iter().skip(1).step_by(2).all(|e| !e.automation.enabled), "opened one-time runs turn off");
    assert!(size <= LIMIT as u64);
}

#[test]
fn t111_a_foreign_or_broken_file_is_an_error_not_an_empty_list() {
    let d = dir("auto-broken");
    fs::write(path(&d), r#"{"automations": [], "extra": 1}"#).unwrap();
    let unknown = list(&d, &utc()).err().map(|e| e.to_string());
    fs::write(path(&d), vec![b' '; LIMIT + 1]).unwrap();
    let huge = list(&d, &utc()).err().map(|e| e.to_string());
    fs::remove_file(path(&d)).unwrap();
    fs::create_dir(path(&d)).unwrap();
    let folder = save(&d, &utc(), NOW, auto("a", every(5)), Creator::Person {}).err().map(|e| e.to_string());
    fs::remove_dir(path(&d)).unwrap();
    #[cfg(unix)]
    let fifo = {
        let c = std::ffi::CString::new(path(&d).as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        list(&d, &utc()).err().map(|e| e.to_string())
    };
    fs::remove_dir_all(&d).unwrap();
    assert!(unknown.unwrap().contains("unknown field"));
    assert!(huge.unwrap().contains("over 1048576"));
    assert!(folder.is_some(), "a folder in place of the file is an error");
    #[cfg(unix)]
    assert!(fifo.unwrap().contains("not a regular file"), "a FIFO is an error, not a hang");
}

fn record(id: &str, rule: serde_json::Value, since: u64, last: Option<u64>) -> serde_json::Value {
    let mut r = serde_json::json!({"automation": {"id": id, "name": "n", "prompt": "p", "dir": std::env::temp_dir(), "agent": "a", "goal": false, "rule": rule, "enabled": true, "creator": {"kind": "person"}}, "since": since});
    if let Some(last) = last {
        r["last"] = last.into();
    }
    r
}

fn put(d: &Path, records: Vec<serde_json::Value>) {
    fs::write(path(d), serde_json::to_vec_pretty(&serde_json::json!({"automations": records})).unwrap()).unwrap();
}

const ID: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn t111_a_new_rule_forgets_the_last_run_and_a_past_one_time_rule_is_refused_even_when_off() {
    let d = dir("auto-reset");
    put(&d, vec![record(ID, serde_json::json!({"kind": "daily", "at": "09:00"}), NOW - 86_400_000, Some(NOW - 3_600_000))]);
    let mut once = list(&d, &utc()).unwrap()[0].automation.clone();
    once.rule = Rule::Once { at: "2026-12-19T10:00".into() };
    let moved = save(&d, &utc(), NOW, once, Creator::Person {}).unwrap().0;
    put(&d, vec![record(ID, serde_json::json!({"kind": "once", "at": "2026-12-17T10:00"}), NOW - 86_400_000, Some(NOW - 3_600_000))]);
    let mut ran = list(&d, &utc()).unwrap()[0].automation.clone();
    ran.enabled = false;
    save(&d, &utc(), NOW, ran.clone(), Creator::Person {}).unwrap();
    ran.enabled = true;
    let replay = save(&d, &utc(), NOW, ran.clone(), Creator::Person {}).err().map(|e| e.to_string());
    let mut off = auto("off", Rule::Once { at: "2026-12-17T10:00".into() });
    off.enabled = false;
    let new_off = save(&d, &utc(), NOW, off.clone(), Creator::Person {}).err().map(|e| e.to_string());
    let mut later = auto("later", Rule::Once { at: "2026-12-20T10:00".into() });
    later.enabled = false;
    let mut later = save(&d, &utc(), NOW, later, Creator::Person {}).unwrap().0.automation;
    later.rule = Rule::Once { at: "2026-12-17T10:00".into() };
    let edit_off = save(&d, &utc(), NOW, later, Creator::Person {}).err().map(|e| e.to_string());
    fs::remove_dir_all(&d).unwrap();
    assert_eq!(moved.next, Some(NOW + 86_400_000 + 10 * 3_600_000), "a new one-time rule is due though the old rule ran");
    for e in [replay, new_off, edit_off] {
        assert!(e.as_deref().is_some_and(|e| e.contains("has passed")), "{e:?}");
    }
}

#[test]
fn t111_ids_bounds_and_the_written_form_are_checked_on_read() {
    let d = dir("auto-read");
    let tick = serde_json::json!({"kind": "every", "minutes": 5});
    let daily = serde_json::json!({"kind": "daily", "at": "09:00"});
    let read = |records: Vec<serde_json::Value>| {
        put(&d, records);
        list(&d, &utc()).map(|l| l.iter().map(|e| e.next).collect::<Vec<_>>()).map_err(|e| e.to_string())
    };
    let twins = read(vec![record(ID, tick.clone(), NOW, None), record(ID, tick.clone(), NOW, None)]);
    let blank = read(vec![record("", tick.clone(), NOW, None)]);
    let huge = read(vec![record(ID, tick.clone(), u64::MAX, None)]);
    let epoch = read(vec![record(ID, daily.clone(), 0, None)]);
    let mut extra = record(ID, tick.clone(), NOW, None);
    extra["automation"]["creator"] = serde_json::json!({"kind": "person", "extra": 1});
    let extra = read(vec![extra]);
    let mut empty_days = record(ID, daily.clone(), NOW, None);
    empty_days["automation"]["rule"]["days"] = serde_json::json!([]);
    let empty_days = read(vec![empty_days]);
    fs::write(path(&d), "[]").unwrap();
    let seq = list(&d, &utc()).map(|l| l.iter().map(|e| e.next).collect::<Vec<_>>()).map_err(|e| e.to_string());
    put(&d, vec![record(ID, tick.clone(), u64::MAX, None)]);
    let before = fs::read(path(&d)).unwrap();
    let blocked = save(&d, &utc(), NOW, auto("new", every(5)), Creator::Person {}).err().map(|e| e.to_string());
    let after = fs::read(path(&d)).unwrap();
    fs::remove_dir_all(&d).unwrap();
    for e in [&twins, &blank] {
        assert!(e.as_ref().is_err_and(|e| e.contains("32 hex digits")), "{e:?}");
    }
    assert!(huge.as_ref().is_err_and(|e| e.contains("after 9998-01-01")), "an anchor past 9998 is an error, not a panic or a wrap: {huge:?}");
    assert_eq!(epoch.unwrap(), [Some(9 * 3_600_000)], "1970-01-01 09:00 is due though the day before is not a time");
    for e in [&extra, &empty_days, &seq] {
        assert!(e.as_ref().is_err_and(|e| e.contains("not in the form Core writes") || e.contains("unknown field")), "{e:?}");
    }
    assert!(blocked.is_some(), "a save whose list cannot be computed is refused");
    assert_eq!(before, after, "and writes nothing");
}

#[test]
fn t111_every_record_is_checked_on_read_whatever_its_switch_or_rule_and_a_repeated_key_is_an_error() {
    let d = dir("auto-strict");
    let once = serde_json::json!({"kind": "once", "at": "2027-01-01T09:00"});
    let good = record(ID, once.clone(), NOW, None);
    let text = |records: &str| format!("{{\"automations\": [{records}]}}");
    let read = |body: String| {
        fs::write(path(&d), body).unwrap();
        list(&d, &utc()).map(|l| l.len()).map_err(|e| e.to_string())
    };
    let one = serde_json::to_string(&good).unwrap();
    let inner = |from: &str, to: &str| read(text(&one.replacen(from, to, 1)));
    let repeats = [
        read(format!("{{\"automations\": [{one}], \"automations\": []}}")),
        inner("\"since\":", "\"since\":1,\"since\":"),
        inner("\"name\":", "\"name\":\"x\",\"name\":"),
        inner("\"at\":", "\"at\":\"2027-01-01T08:00\",\"at\":"),
        inner("\"creator\":{\"kind\":\"person\"}", "\"creator\":{\"kind\":\"person\",\"kind\":\"person\"}"),
    ];
    let mut off = record(ID, once.clone(), u64::MAX, None);
    off["automation"]["enabled"] = false.into();
    let off = read(serde_json::to_string(&serde_json::json!({"automations": [off]})).unwrap());
    let ran = read(serde_json::to_string(&serde_json::json!({"automations": [record(ID, once.clone(), NOW, Some(u64::MAX))]})).unwrap());
    let mut forged = good.clone();
    forged["automation"]["creator"] = serde_json::json!({"kind": "session", "id": "s1"});
    let forged = read(serde_json::to_string(&serde_json::json!({"automations": [forged]})).unwrap());
    let forms = [
        inner(&format!("\"since\":{NOW}"), &format!("\"since\":{NOW}.0")),
        inner(&format!("\"since\":{NOW}"), "\"since\":1.797552e12"),
        read(format!("\u{feff}{}", text(&one))),
        read(format!("{} []", text(&one))),
    ];
    let fine = read(text(&one));
    fs::remove_dir_all(&d).unwrap();
    for e in &repeats {
        assert!(e.as_ref().is_err_and(|e| e.contains("duplicate field")), "a repeated key is an error, not the last one winning: {e:?}");
    }
    for e in [&off, &ran] {
        assert!(e.as_ref().is_err_and(|e| e.contains("after 9998-01-01")), "a time out of range is an error whether the record is off or ran: {e:?}");
    }
    assert!(forged.as_ref().is_err_and(|e| e.contains("creating session")), "{forged:?}");
    for e in &forms {
        assert!(e.is_err(), "floats, a BOM or trailing content are errors: {e:?}");
    }
    assert_eq!(fine.unwrap(), 1);
}

#[test]
fn t112_a_recorded_run_merges_earlier_due_runs_turns_a_one_time_rule_off_and_keeps_its_failure() {
    let d = dir("auto-ran");
    let once = serde_json::json!({"kind": "once", "at": "2027-01-01T09:00"});
    let every = serde_json::json!({"kind": "every", "minutes": 5});
    let other = "fedcba9876543210fedcba9876543210";
    put(&d, vec![record(ID, every, NOW - 16 * 60_000, None), record(other, once, NOW, None)]);
    let due = list(&d, &utc()).unwrap()[0].next.unwrap();
    ran(&d, ID, NOW, version(&d, ID).unwrap(), None).unwrap();
    let merged = list(&d, &utc()).unwrap();
    ran(&d, other, NOW, version(&d, other).unwrap(), Some("why".into())).unwrap();
    let failed = list(&d, &utc()).unwrap();
    ran(&d, other, NOW, version(&d, other).unwrap(), None).unwrap();
    let opened = list(&d, &utc()).unwrap();
    let missing = ran(&d, "0".repeat(32).as_str(), NOW, (Rule::Every { minutes: 5 }, NOW), None).unwrap_err().to_string();
    let (known, unknown) = (saved(&d, ID).unwrap(), saved(&d, &"0".repeat(32)).unwrap());
    fs::remove_dir_all(&d).unwrap();
    assert!(due <= NOW, "three runs were due");
    assert_eq!(merged[0].next, Some(NOW - 16 * 60_000 + 4 * 5 * 60_000), "the due runs merge into the one recorded now");
    assert_eq!((failed[1].error.as_deref(), failed[1].automation.enabled, failed[1].next), (Some("why"), true, None), "a failed run is kept and not retried");
    assert_eq!((opened[1].error.as_deref(), opened[1].automation.enabled), (None, false), "a one-time automation turns off once its session opens");
    assert!(missing.contains("no automation"), "{missing}");
    assert_eq!((known, unknown), (true, false));
}

/// T153 review: a run is recorded only under the rule it opened under; after a save that changes the rule, even in the same millisecond, the old run neither counts nor turns the new one-time rule off, while a save of only the prompt keeps it.
#[test]
fn a_run_opened_under_an_older_rule_is_not_recorded() {
    let d = dir("auto-version");
    let (saved_every, _) = save(&d, &utc(), NOW, auto("a", every(5)), Creator::Person {}).unwrap();
    let id = saved_every.automation.id.clone();
    let opened = version(&d, &id).unwrap();
    let once = Automation { id: id.clone(), ..auto("a", Rule::Once { at: "2027-01-01T09:00".into() }) };
    save(&d, &utc(), NOW, once.clone(), Creator::Person {}).unwrap();
    let changed = version(&d, &id).unwrap();
    ran(&d, &id, NOW, opened.clone(), None).unwrap();
    let kept = list(&d, &utc()).unwrap()[0].clone();
    save(&d, &utc(), NOW, Automation { prompt: "other".into(), ..once }, Creator::Person {}).unwrap();
    let same = version(&d, &id).unwrap();
    ran(&d, &id, NOW, same.clone(), None).unwrap();
    let recorded = list(&d, &utc()).unwrap()[0].clone();
    fs::remove_dir_all(&d).unwrap();
    assert_ne!(changed, opened);
    assert!(kept.automation.enabled && kept.next.is_some(), "the new one-time rule still runs: {kept:?}");
    assert_eq!(same, changed, "a prompt-only save keeps the version");
    assert!(!recorded.automation.enabled, "a run under the current rule is recorded: {recorded:?}");
}

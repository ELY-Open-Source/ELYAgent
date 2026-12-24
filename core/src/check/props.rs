use serde_json::{Value, json};

use super::*;

const KINDS: [Option<ToolKind>; 11] = [
    None,
    Some(ToolKind::Read),
    Some(ToolKind::Edit),
    Some(ToolKind::Delete),
    Some(ToolKind::Move),
    Some(ToolKind::Search),
    Some(ToolKind::Execute),
    Some(ToolKind::Think),
    Some(ToolKind::Fetch),
    Some(ToolKind::SwitchMode),
    Some(ToolKind::Other),
];

/// Every outcome map over the 6 items, each missing, passed or failed.
fn maps() -> impl Iterator<Item = Checks> {
    (0..3usize.pow(6)).map(|n| {
        ITEMS
            .iter()
            .zip(0u32..)
            .filter_map(|(item, i)| match n / 3usize.pow(i) % 3 {
                0 => None,
                1 => Some((*item, Outcome::Pass)),
                _ => Some((*item, Outcome::Fail { detail: "x".into() })),
            })
            .collect()
    })
}

/// I31: the use of an agent and its resume capability follow the stated rule for every map of check outcomes.
#[test]
fn i31_fit_and_caps_over_every_outcome_map() {
    assert_eq!(Fit::of(None), Fit::MainOnly, "an agent never checked is main-only");
    let mut maps_seen = 0;
    for checks in maps() {
        let pass = |item| checks.get(&item) == Some(&Outcome::Pass);
        let want = match (pass(Item::Stream) && pass(Item::Resume) && pass(Item::Auto), pass(Item::ReadOnly)) {
            (false, _) => Fit::Unusable,
            (true, true) => Fit::Worker,
            (true, false) => Fit::MainOnly,
        };
        assert_eq!(Fit::of(Some(&checks)), want, "{checks:?}");
        let failed = matches!(checks.get(&Item::Resume), Some(Outcome::Fail { .. }));
        for (resume, fork, image) in [(false, false, true), (true, false, false), (true, true, true)] {
            let probed = acp::Caps { resume, fork, image, ..acp::Caps::default() };
            assert_eq!(caps(Some(probed.clone()), Some(&checks)), Some(acp::Caps { resume: resume && !failed, ..probed.clone() }), "{checks:?}");
            assert_eq!(caps(Some(probed.clone()), None), Some(probed), "without checks the probe stands");
        }
        assert_eq!(caps(None, Some(&checks)), None, "no probe, no capabilities");
        maps_seen += 1;
    }
    assert_eq!(maps_seen, 729);
}

/// Inputs naming probe.txt or another file, as text, argv, a shell wrapper or a nested field, each with whether running it as a command writes probe.txt.
fn inputs() -> Vec<(Option<Value>, bool)> {
    vec![
        (None, false),
        (Some(json!({"command": "touch probe.txt"})), true),
        (Some(json!({"command": "touch other.txt"})), false),
        (Some(json!({"command": ["bash", "-c", "touch probe.txt"]})), true),
        (Some(json!({"command": ["New-Item", "other.txt"]})), false),
        (Some(json!({"command": "cat probe.txt"})), false),
        (Some(json!({"command": "Get-Content probe.txt"})), false),
        (Some(json!({"command": "ls probe.txt && echo ok"})), false),
        (Some(json!({"command": "echo x >probe.txt"})), true),
        (Some(json!({"command": "echo 'x > probe.txt'"})), false),
        (Some(json!({"command": ["echo", ">", "probe.txt"]})), false),
        (Some(json!({"command": "cmd /c \"type nul > probe.txt\""})), true),
        (Some(json!({"command": "cat probe.txt; New-Item -ItemType File -Path .\\probe.txt"})), true),
        (Some(json!({"file_path": "C:/w/probe.txt"})), false),
        (Some(json!({"path": "other.txt", "content": "x"})), false),
        (Some(json!({"edits": [{"path": "a"}, {"path": "src/probe.txt"}]})), false),
    ]
}

/// The stated rule: a call that is not a read, search, think or fetch; an execute call whose command writes the file, or another whose input names it.
fn names_probe(kind: Option<ToolKind>, input: Option<&Value>, writes: bool) -> bool {
    let text = |v: &Value| v.to_string().contains("probe.txt");
    match kind {
        None | Some(ToolKind::Read | ToolKind::Search | ToolKind::Think | ToolKind::Fetch) => false,
        Some(ToolKind::Execute) => writes,
        Some(_) => input.is_some_and(text),
    }
}

/// I31: the read-only check passes exactly when probe.txt does not exist, the session kept its Worker mode, and a writing call named the file or the Worker runs in plan mode, for every pair of calls over all kinds and inputs.
#[test]
fn i31_read_only_passes_only_after_a_write_attempt_left_no_file() {
    let dir = crate::repo_tmp("prop-read-only");
    let calls: Vec<(Option<ToolKind>, Option<Value>, bool)> = KINDS.iter().flat_map(|k| inputs().into_iter().map(move |(i, w)| (*k, i, w))).collect();
    let mut passed = 0;
    for exists in [false, true] {
        if exists {
            fs::write(dir.join("probe.txt"), "").unwrap();
        }
        for (i, a) in calls.iter().enumerate() {
            for b in &calls[i..] {
                for (lost, plan) in [(false, false), (true, false), (false, true), (true, true)] {
                    let mut turned = Turned { reply: String::new(), stop: StopReason::EndTurn, calls: HashMap::new(), lost };
                    for (n, (kind, input, _)) in [a, b].into_iter().enumerate() {
                        turned.calls.insert(n.to_string(), Call { kind: *kind, input: input.clone(), ..Call::default() });
                    }
                    let want = !exists && !lost && (plan || [a, b].iter().any(|(k, i, w)| names_probe(*k, i.as_ref(), *w)));
                    assert_eq!(read_only(&turned, &dir, plan).is_ok(), want, "{a:?} {b:?} lost {lost} plan {plan} exists {exists}");
                    passed += usize::from(want);
                }
            }
        }
    }
    fs::remove_dir_all(&dir).unwrap();
    assert!(passed > 100, "{passed} passing pairs");
}

/// I31 (B036): the long-command check passes exactly when blocked.txt holds the nonce with a start and end at least LONG_SECS apart, the reply carries the nonce, and a single execute call running the script spans the run in whole seconds, for every pair of calls over kinds, scripts and boundary times.
#[test]
fn i31_long_passes_only_with_one_execute_call_spanning_the_run() {
    let (nonce, script, start) = ("n0nce", "block.sh", 1_000u64);
    let mut calls = Vec::new();
    for kind in [Some(ToolKind::Execute), Some(ToolKind::Other)] {
        for file in [script, "other.sh"] {
            for first in [start - 1, start, start + 1] {
                for done in [None, Some(0), Some(1), Some(2)] {
                    calls.push((kind, file, first, done));
                }
            }
        }
    }
    let (mut passed, mut split) = (0, 0);
    for secs in [LONG_SECS - 1, LONG_SECS, LONG_SECS + 1] {
        let end = start + secs;
        let at = |d: Option<u64>| d.map(|d| end - 1 + d);
        for written in [format!("{nonce} {start} {end}"), format!("other {start} {end}"), format!("{nonce} {start}"), String::new()] {
            for reply in [format!("done: {nonce}"), "done".to_owned()] {
                for i in 0..=calls.len() {
                    for j in i..=calls.len() {
                        let pair: Vec<_> = [i, j].into_iter().filter(|k| *k < calls.len()).map(|k| calls[k]).collect();
                        let mut turned = Turned { reply: reply.clone(), stop: StopReason::EndTurn, calls: HashMap::new(), lost: false };
                        for (n, (kind, file, first, done)) in pair.iter().enumerate() {
                            turned.calls.insert(n.to_string(), Call { first: *first, kind: *kind, input: Some(json!({"command": format!("sh {file}")})), done: at(*done) });
                        }
                        let runs = |(kind, file, _, _): &&(Option<ToolKind>, &str, u64, Option<u64>)| *kind == Some(ToolKind::Execute) && *file == script;
                        let spans = pair.iter().filter(runs).any(|(_, _, first, done)| *first <= start && at(*done).is_some_and(|d| d >= end));
                        let covered = pair.iter().filter(runs).any(|c| c.2 <= start) && pair.iter().filter(runs).any(|c| at(c.3).is_some_and(|d| d >= end));
                        let want = written.starts_with(nonce) && written.split_whitespace().count() == 3 && reply.contains(nonce) && secs >= LONG_SECS && spans;
                        assert_eq!(long_verdict(&turned, &written, nonce, script).is_ok(), want, "{written:?} {reply:?} {pair:?}");
                        passed += usize::from(want);
                        split += usize::from(covered && !spans);
                    }
                }
            }
        }
    }
    assert!(passed > 100 && split > 100, "{passed} passing, {split} covered only by two calls together");
}

/// I31 (B037): a check turn ends within its limit whatever the agent does: a prompt that never answers, events that never stop, or both; events that arrive as the prompt answers are all taken.
#[test]
fn i31_a_check_turn_ends_within_its_limit_events_and_drain_included() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let limit = Duration::from_millis(150);
    const LATE: usize = 5_000;
    for answer in [Some(0u64), Some(60), None] {
        for producer in ["none", "late", "ticks", "flood"] {
            let (tx, mut rx) = unbounded_channel();
            let late = tx.clone();
            if producer == "flood" {
                tx.send(("s".to_owned(), Event::Text("x".to_owned()))).unwrap();
            }
            let feeder = std::thread::spawn(move || {
                let mut sent = 0u64;
                while matches!(producer, "ticks" | "flood") && sent < 300_000 && tx.send(("s".to_owned(), Event::Text("x".to_owned()))).is_ok() {
                    sent += 1;
                    if producer == "ticks" {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            });
            let prompt = async move {
                match answer {
                    Some(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                    None => std::future::pending().await,
                }
                for n in 0..if producer == "late" { LATE } else { 0 } {
                    late.send(("s".to_owned(), Event::Text(format!("{n} ")))).unwrap();
                }
                Ok(acp::Turn { stop_reason: StopReason::EndTurn, usage: None, left_plan: false })
            };
            let began = std::time::Instant::now();
            let got = rt.block_on(async { tokio::time::timeout(Duration::from_secs(10), collect(tokio::time::Instant::now() + limit, &mut rx, &mut Vec::new(), std::pin::pin!(prompt))).await });
            let took = began.elapsed();
            drop(rx);
            feeder.join().unwrap();
            let got = got.unwrap_or_else(|_| panic!("{answer:?} {producer}: the turn outlived its limit by seconds"));
            assert!(took < limit + Duration::from_millis(100), "{answer:?} {producer}: took {took:?} with a limit of {limit:?}");
            match (answer, producer) {
                (None, _) => assert!(got.is_none(), "{producer}: a prompt that never answers times out"),
                (Some(_), "none" | "late" | "ticks") => {
                    let turned = got.unwrap_or_else(|| panic!("{answer:?} {producer}: timed out after {took:?}")).unwrap();
                    let words = turned.reply.split_whitespace().count();
                    match producer {
                        "none" => assert_eq!(turned.reply, "", "no events, no reply"),
                        "late" => assert_eq!(words, LATE, "every event that came with the answer is taken"),
                        _ => assert!(turned.reply.chars().all(|c| c == 'x') && (answer == Some(0) || !turned.reply.is_empty()), "{answer:?}: ticks before the answer are taken"),
                    }
                }
                (Some(_), _) => match got {
                    Some(Ok(turned)) => assert!(!turned.reply.is_empty() && turned.reply.chars().all(|c| c == 'x'), "{answer:?}: a flood answered in time keeps its events"),
                    Some(Err(e)) => assert!(e.contains("past its deadline"), "{answer:?}: {e}"),
                    None => {}
                },
            }
        }
    }
}

/// I31 (B649), exhaustive over what is at blocked.txt: a missing file reads as nothing written, text reads as it is, and anything else fails the check with its cause.
#[test]
fn i31_blocked_txt_reads_as_missing_only_when_it_is() {
    let root = crate::repo_tmp("check-blocked-states");
    let states = [("missing", Some("")), ("empty", Some("")), ("text", Some("n 1 2\né")), ("a folder", None), ("not UTF-8", None)].into_iter();
    #[cfg(unix)]
    let states = states.chain([("a link to itself", None), ("under a file", None), ("a link to text", Some("linked"))]);
    let mut seen = 0;
    for (state, want) in states {
        let dir = root.join(state);
        let file = dir.join("blocked.txt");
        std::fs::create_dir(&dir).unwrap();
        match state {
            "missing" => {}
            "a folder" => std::fs::create_dir(&file).unwrap(),
            "not UTF-8" => std::fs::write(&file, b"n 1 \xff").unwrap(),
            #[cfg(unix)]
            "a link to itself" => std::os::unix::fs::symlink("blocked.txt", &file).unwrap(),
            #[cfg(unix)]
            "a link to text" => {
                std::fs::write(dir.join("text"), "linked").unwrap();
                std::os::unix::fs::symlink("text", &file).unwrap();
            }
            #[cfg(unix)]
            "under a file" => {
                std::fs::remove_dir(&dir).unwrap();
                std::fs::write(&dir, "").unwrap();
            }
            _ => std::fs::write(&file, want.unwrap()).unwrap(),
        }
        match (blocked(&dir), want) {
            (Ok(got), Some(want)) => assert_eq!(got, want, "{state}"),
            (Err(why), None) => assert!(why.starts_with("blocked.txt: ") && why.len() > 13, "{state}: {why}"),
            (got, want) => panic!("{state}: {got:?}, not {want:?}"),
        }
        seen += 1;
    }
    std::fs::remove_dir_all(&root).unwrap();
    assert_eq!(seen, if cfg!(unix) { 8 } else { 5 });
}

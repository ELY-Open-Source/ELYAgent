//! I38: what the Worker read-only rule refuses whatever git would do with it, asked of the rule alone: argument lists judged element by element, cmd wrappers, and words that start with characters a shell skips.

use std::collections::BTreeSet;

use agent_client_protocol::v1::schema::{PermissionOption, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest, ToolCallUpdate, ToolCallUpdateFields, ToolKind};
use ely::acp::worker_permission;
use serde_json::{Value, json};

fn allowed(input: Value) -> bool {
    let options = vec![PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce), PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce)];
    let fields = ToolCallUpdateFields::new().kind(ToolKind::Execute).raw_input(input);
    match worker_permission(&RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), options)).outcome {
        RequestPermissionOutcome::Selected(s) => s.option_id.to_string() == "allow",
        other => panic!("{other:?}"),
    }
}

/// One approved command of each subcommand, with options, a revision and paths.
const GOOD: [&str; 6] = [
    "git --no-optional-locks status -sb -- src/",
    "git --no-optional-locks diff --no-ext-diff --no-textconv --cached HEAD~1 -- src/a.rs b.md",
    "git --no-optional-locks log --no-ext-diff --no-textconv --oneline -5 main",
    "git --no-optional-locks show --no-textconv --no-ext-diff --stat abc123",
    "git --no-optional-locks blame --no-textconv -w src/a.rs",
    "git --no-optional-locks diff --no-textconv --no-ext-diff",
];

/// I38 (B019): a command given as an argument list is refused when one argument holds a space or shell syntax, although its words apart are approved.
#[test]
fn i38_an_argument_list_is_judged_element_by_element() {
    let (mut spoiled, mut joined) = (0, 0);
    for good in GOOD {
        let words: Vec<String> = good.split(' ').map(str::to_owned).collect();
        assert!(allowed(json!({"command": words})) && allowed(json!({"command": good})), "{good}");
        for at in 0..words.len() {
            let mut put = |element: String| {
                let mut list = words.clone();
                list[at] = element;
                assert!(!allowed(json!({"command": list})), "{list:?}");
                spoiled += 1;
            };
            put(String::new());
            put(" ".to_owned());
            for odd in [" ", "\t", "\n", "|", "&", ";", ">", "<", "$", "`", "(", ")", "'", "\"", "\\", "{", "}", "%", "*", "\u{a0}"] {
                put(format!("{}{odd}", words[at]));
                put(format!("{odd}{}", words[at]));
                put(format!("{}{odd}x", words[at]));
            }
            // Words the rule wants or knows, inside one element.
            for more in ["--no-ext-diff --no-textconv", "-- a", "HEAD", "--stat"] {
                put(format!("{} {more}", words[at]));
                put(format!("{more} {}", words[at]));
            }
            for end in at + 2..=words.len() {
                let mut list = words[..at].to_vec();
                list.push(words[at..end].join(" "));
                list.extend_from_slice(&words[end..]);
                assert!(!allowed(json!({"command": list})), "{list:?}");
                joined += 1;
            }
        }
    }
    assert!(spoiled > 2000 && joined > 80, "{spoiled} spoiled, {joined} joined");
}

/// I38 (B020): a command that may run in `bash -c` is refused once it is wrapped in cmd.
#[test]
fn i38_a_command_wrapped_in_cmd_is_refused() {
    let names = ["cmd", "cmd.exe", "CMD", "Cmd.EXE", "C:\\Windows\\System32\\cmd.exe", "C:/Windows/System32/cmd", "\"C:\\Windows\\System32\\cmd.exe\"", "%COMSPEC%", "./cmd"];
    let flags = ["/c", "/C", "/k", "/d /c", "/s /c", "/d /s /c", "-c", "-lc", "-Command", "//c"];
    let (mut refused, mut in_bash) = (BTreeSet::new(), 0);
    for good in GOOD {
        for quoted in [good.to_owned(), format!("\"{good}\""), format!("'{good}'")] {
            for name in names {
                for flag in flags {
                    let text = format!("{name} {flag} {quoted}");
                    let mut list = vec![name];
                    list.extend(flag.split(' '));
                    list.push(&quoted);
                    for input in [json!({"command": text}), json!({"CommandLine": text}), json!({"command": list}), json!({"command": ["bash", "-c", text]}), json!({"command": format!("pwsh -Command '{text}'")}), json!({"command": format!("pwsh -Command \"{text}\"")}), json!({"command": format!("bash -c '{text}'")}), json!({"command": format!("bash -c \"{text}\"")})] {
                        assert!(!allowed(input.clone()), "{input}");
                        refused.insert(input.to_string());
                    }
                }
            }
            in_bash += usize::from(quoted != good && allowed(json!({"command": format!("bash -c {quoted}")})));
        }
        in_bash += usize::from(allowed(json!({"command": ["bash", "-c", good]})));
    }
    assert_eq!((refused.len(), in_bash), (6 * 3 * 9 * 10 * 8, 6 * 3), "different inputs refused, commands that may run in bash");
}

/// I38 (B370): a word is refused when no letter or digit follows its leading run of `_~^@`.
#[test]
fn i38_a_leading_run_ends_at_a_letter_or_digit() {
    let (mut runs, mut all) = (vec![String::new()], Vec::new());
    for _ in 0..5 {
        runs = runs.iter().flat_map(|r| "_~^@".chars().map(move |c| format!("{r}{c}"))).collect();
        all.extend(runs.iter().cloned());
    }
    let (mut approved, mut refused) = (0, 0);
    for run in &all {
        for (after, may) in [("", false), (".", false), ("/", false), (":", false), ("-", false), ("/x", false), (".x", false), ("-a", false), (":a", false), ("a", true), ("Z9", true), ("0/b.c", true)] {
            if !may && !after.is_empty() && run.chars().all(|c| c == '^') {
                continue;
            }
            for place in ["", "-- "] {
                let got = allowed(json!({"command": format!("git --no-optional-locks status {place}{run}{after}")}));
                assert!(may || !got, "{place}{run}{after} is approved");
                approved += usize::from(got);
                refused += usize::from(!got);
            }
        }
    }
    assert!(approved > 1000 && refused > 10_000, "{approved} approved, {refused} refused");
}

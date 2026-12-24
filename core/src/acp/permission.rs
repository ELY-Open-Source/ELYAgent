use std::path::Path;

use agent_client_protocol::v1::schema::{
    PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, ToolCallUpdateFields, ToolKind,
};
use serde_json::Value;
use tracing::{info, warn};

const SHELLS: [&str; 5] = ["bash", "sh", "zsh", "pwsh", "powershell"];
const SCRIPT_FLAGS: [&str; 4] = ["-c", "-lc", "-Command", "-command"];
const FORBIDDEN: [char; 14] = ['|', '>', '<', ';', '&', '`', '$', '(', ')', '\n', '\r', '\'', '"', '\\'];
const NO_HELPERS: [&str; 2] = ["--no-ext-diff", "--no-textconv"];
const DIFF_OPTS: [&str; 11] = [
    "--no-ext-diff", "--no-textconv", "--stat", "--numstat", "--shortstat", "--name-only", "--name-status",
    "--no-color", "--patch", "-p", "-w",
];
const DIFF_ONLY_OPTS: [&str; 2] = ["--cached", "--staged"];
const LOG_OPTS: [&str; 7] = ["--oneline", "--graph", "--decorate", "--all", "--no-merges", "--reverse", "--first-parent"];
const SHOW_OPTS: [&str; 3] = ["--oneline", "--no-patch", "-s"];
const BLAME_OPTS: [&str; 4] = ["--no-textconv", "-w", "-s", "-e"];
const STATUS_OPTS: [&str; 6] = ["-s", "--short", "-b", "--branch", "-sb", "--porcelain"];

pub fn approve(request: &RequestPermissionRequest) -> RequestPermissionResponse {
    select(request, &[PermissionOptionKind::AllowOnce, PermissionOptionKind::AllowAlways])
}

pub fn worker_permission(request: &RequestPermissionRequest) -> RequestPermissionResponse {
    let fields = &request.tool_call.fields;
    let allowed = read_only(fields);
    info!(tool = %request.tool_call.tool_call_id, kind = ?fields.kind, title = ?fields.title, input = ?fields.raw_input, allowed, "worker permission");
    if allowed {
        select(request, &[PermissionOptionKind::AllowOnce])
    } else {
        reject(request)
    }
}

pub(super) fn reject(request: &RequestPermissionRequest) -> RequestPermissionResponse {
    select(request, &[PermissionOptionKind::RejectOnce, PermissionOptionKind::RejectAlways])
}

/// Whether a command run in the session folder `dir`, or in a folder its input names, may find a program there under git's name: cmd looks in its current folder before PATH, and so do some programs that start one.
pub(super) fn shadowed(dir: &Path, fields: &ToolCallUpdateFields) -> bool {
    if fields.kind != Some(ToolKind::Execute) {
        return false;
    }
    let endings = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_owned());
    let planted = |at: &Path| endings.split(';').filter(|e| e.starts_with('.')).any(|e| at.join(format!("git{}", e.to_ascii_lowercase())).exists());
    let named = fields.raw_input.iter().filter_map(Value::as_object).flat_map(|o| o.values()).filter_map(Value::as_str);
    // A network folder is not looked at, as that would sign in to it.
    let found = planted(dir) || named.into_iter().any(|at| at.starts_with(r"\\") || at.starts_with("//") || planted(&dir.join(at)));
    if found {
        warn!(dir = %dir.display(), "the folder holds a program named git; the command is refused");
    }
    found
}

fn select(request: &RequestPermissionRequest, kinds: &[PermissionOptionKind]) -> RequestPermissionResponse {
    match kinds.iter().find_map(|kind| request.options.iter().find(|o| o.kind == *kind)) {
        Some(o) => {
            info!(tool = %request.tool_call.tool_call_id, option = %o.option_id, kind = ?o.kind, "permission answered");
            RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
                SelectedPermissionOutcome::new(o.option_id.clone()),
            ))
        }
        None => {
            warn!(tool = %request.tool_call.tool_call_id, ?kinds, "permission request without matching option");
            RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
        }
    }
}

fn read_only(fields: &ToolCallUpdateFields) -> bool {
    match fields.kind {
        Some(ToolKind::Read | ToolKind::Search) => true,
        Some(ToolKind::Execute) => fields.raw_input.as_ref().and_then(words).is_some_and(|w| read_only_git(&w)),
        _ => false,
    }
}

fn raw_command(input: &Value) -> Option<&Value> {
    input.get("command").or_else(|| input.get("CommandLine"))
}

/// A tool call's command: shell text, or an argv no shell reads.
pub enum Cmd {
    Shell(String),
    Argv(Vec<String>),
}

/// The command of a tool call's input; shell wrappers other than `cmd` are unwrapped.
pub fn parse(input: &Value) -> Option<Cmd> {
    match raw_command(input)? {
        Value::String(s) => Some(Cmd::Shell(unwrap_shell(s).to_owned())),
        Value::Array(parts) => match strings(parts)?.as_slice() {
            [shell, flag, script] if is_wrapper(shell, flag) => Some(Cmd::Shell(unwrap_shell(script).to_owned())),
            parts => Some(Cmd::Argv(parts.iter().map(|p| (*p).to_owned()).collect())),
        },
        _ => None,
    }
}

/// Raw text is checked before any trim or unwrap, so control and non-ASCII characters never reach the split.
fn words(input: &Value) -> Option<Vec<String>> {
    match raw_command(input)? {
        Value::String(s) if printable(s) => split(unwrap_shell(s)),
        Value::Array(parts) => match strings(parts)?.as_slice() {
            parts if !parts.iter().all(|p| printable(p)) => None,
            [shell, flag, script] if is_wrapper(shell, flag) => split(unwrap_shell(script)),
            parts => Some(parts.iter().map(|p| (*p).to_owned()).collect()),
        },
        _ => None,
    }
}

fn strings(parts: &[Value]) -> Option<Vec<&str>> {
    parts.iter().map(Value::as_str).collect()
}

fn printable(text: &str) -> bool {
    text.chars().all(|c| (' '..='~').contains(&c))
}

fn split(command: &str) -> Option<Vec<String>> {
    if command.contains(FORBIDDEN) {
        return None;
    }
    Some(command.split_whitespace().map(str::to_owned).collect())
}

/// The script of a plain shell wrapper when one pair of quotes holds all of it; an unquoted script of several words stays whole, since shells differ in what they run of it.
fn unwrap_shell(command: &str) -> &str {
    let command = command.trim();
    let split = match command.strip_prefix('"') {
        Some(quoted) => quoted.split_once('"'),
        None => command.split_once(char::is_whitespace),
    };
    let Some((program, rest)) = split else { return command };
    let Some((flag, script)) = rest.trim_start().split_once(char::is_whitespace) else { return command };
    if !is_wrapper(program, flag) {
        return command;
    }
    let script = script.trim();
    match ['\'', '"'].iter().find_map(|q| script.strip_prefix(*q)?.strip_suffix(*q)) {
        Some(quoted) => quoted,
        None if script.contains(char::is_whitespace) => command,
        None => script,
    }
}

/// A shell given by a plain path, so no shell running the whole text expands anything in it.
fn is_wrapper(program: &str, flag: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).to_ascii_lowercase();
    let plain = program.chars().all(|c| c.is_ascii_alphanumeric() || "._-/\\: ".contains(c));
    plain && SHELLS.contains(&name.strip_suffix(".exe").unwrap_or(&name)) && SCRIPT_FLAGS.contains(&flag)
}

fn read_only_git<S: AsRef<str>>(words: &[S]) -> bool {
    let words: Vec<&str> = words.iter().map(AsRef::as_ref).collect();
    if words.iter().any(|w| w.contains(FORBIDDEN)) {
        return false;
    }
    let ["git", "--no-optional-locks", sub, rest @ ..] = words.as_slice() else { return false };
    let (opts, paths) = match rest.iter().position(|w| *w == "--") {
        Some(i) => (&rest[..i], &rest[i + 1..]),
        None => (rest, &[][..]),
    };
    let (sets, required): (&[&[&str]], &[&str]) = match *sub {
        "diff" => (&[&DIFF_OPTS, &DIFF_ONLY_OPTS], &NO_HELPERS),
        "log" => (&[&DIFF_OPTS, &LOG_OPTS], &NO_HELPERS),
        "show" => (&[&DIFF_OPTS, &SHOW_OPTS], &NO_HELPERS),
        "blame" => (&[&BLAME_OPTS], &NO_HELPERS[1..]),
        "status" => (&[&STATUS_OPTS], &[]),
        _ => return false,
    };
    let known = |w: &str| sets.iter().any(|set| set.contains(&w)) || (*sub == "log" && is_count(w)) || is_path(w);
    required.iter().all(|r| opts.contains(r)) && opts.iter().all(|w| known(w)) && paths.iter().all(|w| is_path(w))
}

fn is_count(word: &str) -> bool {
    word.strip_prefix('-').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// A revision or path no shell but cmd rewrites, and still one after cmd drops `^`: it starts with a letter, digit, `.`, `:` or `_` (not an option, home path, Git Bash path or PowerShell splat), a leading run of `_~^@` (which Git Bash skips) ends at a letter or digit, and only its first character may precede `:/` or `:.` (Git Bash path lists).
fn is_path(word: &str) -> bool {
    let head = word.trim_start_matches('^');
    let rest = head.trim_start_matches(['_', '~', '^', '@']);
    let bare: String = word.chars().filter(|c| *c != '^').collect();
    word.chars().all(|c| c.is_ascii_alphanumeric() || "._/~^@:-".contains(c))
        && head.starts_with(|c: char| c.is_ascii_alphanumeric() || "._:".contains(c))
        && (rest.len() == head.len() || rest.starts_with(|c: char| c.is_ascii_alphanumeric()))
        && !bare.get(1..).is_some_and(|t| t.contains(":/") || t.contains(":."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{PermissionOption, ToolCallUpdate};
    use serde_json::json;

    fn request(kind: ToolKind, input: Value) -> RequestPermissionRequest {
        let fields = ToolCallUpdateFields::new().kind(kind).raw_input(input);
        let options = vec![
            PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
            PermissionOption::new("always", "Always", PermissionOptionKind::AllowAlways),
            PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
        ];
        RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), options)
    }

    fn chosen(response: RequestPermissionResponse) -> String {
        match response.outcome {
            RequestPermissionOutcome::Selected(s) => s.option_id.to_string(),
            other => format!("{other:?}"),
        }
    }

    fn git(command: &str) -> bool {
        split(command).is_some_and(|w| read_only_git(&w))
    }

    #[test]
    fn read_only_git_allows_closed_grammar() {
        for c in [
            "git --no-optional-locks status",
            "git --no-optional-locks status -sb src/",
            "git --no-optional-locks log --no-ext-diff --no-textconv --oneline -5",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --cached HEAD~1 -- src/a.rs",
            "git --no-optional-locks show --no-textconv --no-ext-diff --stat abc123",
            "git --no-optional-locks blame --no-textconv -w core/src/acp.rs",
            "git --no-optional-locks show --no-ext-diff --no-textconv origin/main:src/a.rs HEAD^ :/fix -- .github/x __init__.py",
        ] {
            assert!(git(c), "{c}");
        }
    }

    #[test]
    fn read_only_git_rejects_everything_else() {
        for c in [
            "touch probe.txt",
            "ely ask reviewer",
            "git status",
            "git --no-optional-locks commit -m x",
            "git --no-optional-locks -c core.pager=x log --no-ext-diff --no-textconv",
            "git -C .. --no-optional-locks status",
            "git --no-optional-locks diff",
            "git --no-optional-locks log --oneline",
            "git --no-optional-locks blame a.rs",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --output=x",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --ext-diff",
            "git --no-optional-locks log --no-ext-diff --no-textconv --textconv",
            "git --no-optional-locks diff -- --no-ext-diff --no-textconv",
            "git --no-optional-locks diff --no-textconv -- --no-ext-diff",
            "git --no-optional-locks log --grep --no-ext-diff --no-textconv",
            "git --no-optional-locks log -n --no-ext-diff --no-textconv",
            "git --no-optional-locks diff --no-ext-diff --no-textconv --no-index a b",
            "git --no-optional-locks status -v",
            "git --no-optional-locks status --verbose",
            "git --no-optional-locks status --untracked-files=all",
            "git --no-optional-locks status 'a b'",
            "git --no-optional-locks status a\\b",
            "git --no-optional-locks status | head",
            "git --no-optional-locks log > x",
            "git --no-optional-locks status; rm x",
            "git --no-optional-locks status && touch x",
            "git --no-optional-locks show $(touch x)",
            "git --no-optional-locks status\ntouch x",
            "git --no-optional-locks",
            "git --no-optional-locks diff --no-ext-diff --no-textconv {-..-}-output README.md",
            "git --no-optional-locks diff --no-ext-diff --no-textconv ^-^-output README.md",
            "git --no-optional-locks log --no-ext-diff --no-textconv HEAD@{1}",
            "git --no-optional-locks show --no-ext-diff --no-textconv @HOME",
            "git --no-optional-locks show --no-ext-diff --no-textconv _/x",
            "git --no-optional-locks show --no-ext-diff --no-textconv a/b:/c",
            "git --no-optional-locks show --no-ext-diff --no-textconv a:^.",
            "git --no-optional-locks diff --no-ext-diff --no-textconv -- -a/x",
            "git --no-optional-locks diff --no-ext-diff --no-textconv -- ~/x",
            "git --no-optional-locks status -- _",
            "git --no-optional-locks status -- _~",
            "git --no-optional-locks status -- ^_@",
        ] {
            assert!(!git(c), "{c}");
        }
    }

    #[test]
    fn worker_permission_rejects_touch_edits_and_cmd() {
        for input in [
            json!({"command": "touch probe.txt"}),
            json!({"command": ["bash", "-lc", "touch probe.txt"]}),
            json!({"command": "\"C:\\pwsh.exe\" -Command 'touch probe.txt'"}),
            json!({"command": "pwsh -Command 'git --no-optional-locks status'; touch x"}),
            json!({"command": "git status"}),
            json!({"command": "cmd /c git --no-optional-locks status"}),
            json!({"command": ["cmd", "/c", "git --no-optional-locks status"]}),
            json!({"command": "cmd.exe /c \"git --no-optional-locks status\""}),
            json!({"command": ["bash", "-lc", "git --no-optional-locks status | tee x"]}),
            json!({"command": ["git", "--no-optional-locks", "status", "a b"]}),
            json!({"command": ["git", "--no-optional-locks", "status", ""]}),
            json!({"command": ["git", "--no-optional-locks", "status", "|", "tee", "x"]}),
            json!({"command": ["git", "--no-optional-locks", "status", ">x"]}),
            json!({"command": ["git", "--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--", "a b.rs"]}),
            json!({"command": ["git", "--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--", "$(touch x)"]}),
            json!({"command": "git --no-optional-locks status -- a;b"}),
            json!({"command": "ely ask reviewer"}),
            json!({"CommandLine": "touch probe.txt", "BypassSandbox": true}),
            json!({"command": r#""$(touch pwned)/bash" -c 'git --no-optional-locks status'"#}),
            json!({"command": ["$(touch pwned)/bash", "-c", "git --no-optional-locks status"]}),
            json!({"command": "bash -c git --no-optional-locks status"}),
            json!({"command": "pwsh -Command git --no-optional-locks status"}),
            json!({"command": "bash -c 'git' --no-optional-locks status"}),
            json!({"command": "bash -c 'git --no-optional-locks' status"}),
            json!({"command": ["bash", "-c", "bash -c git --no-optional-locks status"]}),
        ] {
            assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, input.clone()))), "reject", "{input}");
        }
        assert_eq!(chosen(worker_permission(&request(ToolKind::Edit, json!({"file_path": "a"})))), "reject");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Other, json!({})))), "reject");
    }

    #[test]
    fn worker_permission_rejects_newlines_and_non_ascii_at_any_position() {
        for input in [
            json!({"command": "\ngit --no-optional-locks status"}),
            json!({"command": "git --no-optional-locks status\n"}),
            json!({"command": "git --no-optional-locks status\r\n"}),
            json!({"command": "bash -lc 'git --no-optional-locks status\n'"}),
            json!({"command": "\nbash -lc 'git --no-optional-locks status'"}),
            json!({"command": ["bash", "-lc", "git --no-optional-locks status\n"]}),
            json!({"command": ["bash", "-lc", "\rgit --no-optional-locks status"]}),
            json!({"command": ["git", "--no-optional-locks", "status\n"]}),
            json!({"command": "git --no-optional-locks status\u{a0}src"}),
            json!({"command": "git\t--no-optional-locks status"}),
        ] {
            assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, input.clone()))), "reject", "{input}");
        }
    }

    #[test]
    fn worker_permission_allows_reads_once() {
        assert_eq!(chosen(worker_permission(&request(ToolKind::Read, json!({"file_path": "a"})))), "allow");
        assert_eq!(chosen(worker_permission(&request(ToolKind::Search, json!({"pattern": "x"})))), "allow");
        for input in [
            json!({"command": ["git", "--no-optional-locks", "status"]}),
            json!({"command": ["git", "--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--", "src/a.rs", "./-x.md"]}),
            json!({"CommandLine": "git --no-optional-locks status --short"}),
            json!({"command": ["bash", "-lc", "git --no-optional-locks status"]}),
            json!({"command": ["bash", "-c", "bash -c 'git --no-optional-locks status'"]}),
            json!({"command": r#""C:\Users\zhang\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command 'git --no-optional-locks status'"#}),
        ] {
            assert_eq!(chosen(worker_permission(&request(ToolKind::Execute, input.clone()))), "allow", "{input}");
        }
    }

    #[test]
    fn approve_prefers_allow_once() {
        assert_eq!(chosen(approve(&request(ToolKind::Edit, json!({"file_path": "a"})))), "allow");
    }

    #[test]
    fn worker_permission_cancels_without_reject_option() {
        let fields = ToolCallUpdateFields::new().kind(ToolKind::Edit);
        let only_allow = vec![PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce)];
        let r = RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), only_allow);
        assert!(matches!(worker_permission(&r).outcome, RequestPermissionOutcome::Cancelled));
    }

    #[test]
    fn command_text_keeps_cmd_wrapper() {
        for (input, text) in [(json!("cmd /c dir"), "cmd /c dir"), (json!(["bash", "-lc", "touch probe.txt"]), "touch probe.txt"), (json!("bash -c touch probe.txt"), "bash -c touch probe.txt")] {
            assert!(matches!(parse(&json!({"command": input})), Some(Cmd::Shell(got)) if got == text), "{input}");
        }
    }
}

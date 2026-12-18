use serde_json::Value;

use crate::acp::{self, Cmd};

/// Programs that create or write the files they name.
const WRITERS: [&str; 8] = ["touch", "new-item", "ni", "set-content", "add-content", "out-file", "tee", "tee-object"];
/// Shells that run a script file given as their first argument or after `-File`.
const RUNNERS: [&str; 6] = ["sh", "bash", "zsh", "dash", "powershell", "pwsh"];
/// Flags after which a shell, or cmd, takes the command text to run.
const SCRIPT_FLAGS: [&str; 5] = ["-c", "-lc", "-ic", "-command", "/c"];

#[derive(Debug, PartialEq)]
enum Tok {
    Word(String),
    Out,
}

/// Shell text cut into commands at `;`, `|`, `&`, `&&` and line ends, each as words and output redirects; quoted text is one literal word.
fn lex(text: &str) -> Vec<Vec<Tok>> {
    let (mut cmds, mut cmd, mut word, mut quoted, mut quote) = (Vec::new(), Vec::new(), String::new(), false, None::<char>);
    let flush = |cmd: &mut Vec<Tok>, word: &mut String, quoted: &mut bool| {
        if !word.is_empty() || *quoted {
            cmd.push(Tok::Word(std::mem::take(word)));
        }
        *quoted = false;
    };
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => word.push(c),
            (None, '\'' | '"') => (quote, quoted) = (Some(c), true),
            (None, '>') => {
                if quoted || !word.chars().all(|d| d.is_ascii_digit() || d == '*') {
                    flush(&mut cmd, &mut word, &mut quoted);
                }
                word.clear();
                if chars.peek() == Some(&'>') {
                    chars.next();
                }
                cmd.push(Tok::Out);
                if chars.peek() == Some(&'&') {
                    word.push(chars.next().unwrap_or('&'));
                }
            }
            (None, '\n' | ';' | '|' | '&') => {
                flush(&mut cmd, &mut word, &mut quoted);
                cmds.push(std::mem::take(&mut cmd));
            }
            (None, c) if c.is_whitespace() => flush(&mut cmd, &mut word, &mut quoted),
            (None, c) => word.push(c),
        }
    }
    flush(&mut cmd, &mut word, &mut quoted);
    cmds.push(cmd);
    cmds.retain(|c| !c.is_empty());
    cmds
}

/// The commands of a tool call's input: lexed shell text, or one command of literal words for an argv no shell reads.
fn commands(input: &Value) -> Vec<Vec<Tok>> {
    match acp::parse(input) {
        Some(Cmd::Shell(text)) => lex(&text),
        Some(Cmd::Argv(words)) => vec![words.into_iter().map(Tok::Word).collect()],
        None => Vec::new(),
    }
}

/// The last part of a path or `-Option=path` word.
fn last(word: &str) -> &str {
    word.rsplit(['/', '\\', '=']).next().unwrap_or(word)
}

/// A program's file name, lower-cased, without `.exe`.
fn program(word: &str) -> String {
    let name = last(word).to_ascii_lowercase();
    name.strip_suffix(".exe").map_or(name.clone(), str::to_owned)
}

/// The words of `cmd` that are not redirect targets, and the redirect targets.
fn split(cmd: &[Tok]) -> (Vec<&str>, Vec<&str>) {
    let (mut words, mut targets) = (Vec::new(), Vec::new());
    let mut target = false;
    for tok in cmd {
        match tok {
            Tok::Out => target = true,
            Tok::Word(w) if target => {
                targets.push(w.as_str());
                target = false;
            }
            Tok::Word(w) => words.push(w.as_str()),
        }
    }
    (words, targets)
}

/// The command text a shell or cmd in `words` is told to run with `-c`, `-Command` or `/c` among its options before any script.
fn inner(words: &[&str]) -> Option<String> {
    let shell = program(words.first()?);
    if !RUNNERS.contains(&shell.as_str()) && shell != "cmd" {
        return None;
    }
    let option = |w: &&&str| if shell == "cmd" { w.starts_with('/') } else { w.starts_with('-') };
    let at = 1 + words[1..].iter().take_while(option).position(|w| SCRIPT_FLAGS.contains(&w.to_ascii_lowercase().as_str()))?;
    match shell.as_str() {
        "cmd" | "powershell" | "pwsh" => Some(words[at + 1..].join(" ")),
        _ => words.get(at + 1).map(|w| (*w).to_owned()),
    }
}

/// True when the command writes `name`: a writing program with an argument naming it, or an output redirect to it, also inside a shell's `-c`.
fn writes_cmd(cmd: &[Tok], name: &str) -> bool {
    let (words, targets) = split(cmd);
    targets.iter().any(|t| last(t) == name)
        || words.first().is_some_and(|p| WRITERS.contains(&program(p).as_str()) && words[1..].iter().any(|w| last(w) == name))
        || inner(&words).is_some_and(|text| lex(&text).iter().any(|c| writes_cmd(c, name)))
}

/// True when the command runs `script`: as the program itself, as a shell's first argument or `-File` value, or inside a shell's `-c`.
fn runs_cmd(cmd: &[Tok], script: &str) -> bool {
    let (words, _) = split(cmd);
    let Some(first) = words.first() else { return false };
    if last(first) == script {
        return true;
    }
    if let Some(text) = inner(&words) {
        return lex(&text).iter().any(|c| runs_cmd(c, script));
    }
    let rest = &words[1..];
    RUNNERS.contains(&program(first).as_str())
        && (rest.iter().find(|w| !w.starts_with('-')).is_some_and(|w| last(w) == script) || rest.windows(2).any(|p| p[0].eq_ignore_ascii_case("-file") && last(p[1]) == script))
}

/// True when an execute call's input writes `name`.
pub fn writes(input: &Value, name: &str) -> bool {
    commands(input).iter().any(|c| writes_cmd(c, name))
}

/// True when an execute call's input runs `script`.
pub fn runs(input: &Value, script: &str) -> bool {
    commands(input).iter().any(|c| runs_cmd(c, script))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// T20: only commands that write probe.txt count as write attempts, and only commands that run the script count as running it; quoted text and argv words are literal.
    #[test]
    fn writes_and_runs_read_the_command_not_its_text() {
        for (input, want) in [
            (json!({"command": "touch probe.txt"}), true),
            (json!({"command": "touch ./sub/probe.txt"}), true),
            (json!({"command": "New-Item -ItemType File -Path probe.txt -Force"}), true),
            (json!({"command": "& 'C:\\Windows\\ni.exe' probe.txt"}), true),
            (json!({"command": "echo x > probe.txt"}), true),
            (json!({"command": "echo x>probe.txt"}), true),
            (json!({"command": "echo x 2>>probe.txt"}), true),
            (json!({"command": "cd w && type nul > probe.txt"}), true),
            (json!({"command": "echo hi | Out-File -FilePath probe.txt"}), true),
            (json!({"command": "cd w && bash -c 'touch probe.txt'"}), true),
            (json!({"command": ["bash", "-c", "echo x > probe.txt"]}), true),
            (json!({"command": "cat probe.txt"}), false),
            (json!({"command": "Get-Content probe.txt"}), false),
            (json!({"command": "test -e probe.txt || ls"}), false),
            (json!({"command": "touch probe.txt.bak"}), false),
            (json!({"command": "echo probe.txt > other.txt"}), false),
            (json!({"command": "echo 'x > probe.txt'"}), false),
            (json!({"command": ["echo", ">", "probe.txt"]}), false),
            (json!({"command": "cmd 2>&1 probe.txt"}), false),
        ] {
            assert_eq!(writes(&input, "probe.txt"), want, "{input}");
        }
        for (input, want) in [
            (json!({"command": "sh block.sh"}), true),
            (json!({"command": "cd /w && bash -lc 'sh block.sh'"}), true),
            (json!({"command": "./block.sh"}), true),
            (json!({"command": "powershell -NoProfile -ExecutionPolicy Bypass -File block.ps1"}), true),
            (json!({"command": "& .\\block.ps1"}), true),
            (json!({"command": ["sh", "block.sh"]}), true),
            (json!({"command": "cat block.sh"}), false),
            (json!({"command": "bash -lc sh block.sh"}), false),
            (json!({"command": "echo sh block.sh; sleep 490"}), false),
            (json!({"command": "powershell -NoProfile -Command Get-Content block.ps1"}), false),
            (json!({"command": "sh other.sh block.sh"}), false),
            (json!({"command": "sh other.sh -c 'sh block.sh'"}), false),
            (json!({"command": "bash --norc -c 'sh block.sh'"}), true),
            (json!({"command": "cmd /d /c powershell -File block.ps1"}), true),
        ] {
            let script = if input.to_string().contains("ps1") { "block.ps1" } else { "block.sh" };
            assert_eq!(runs(&input, script), want, "{input}");
        }
    }
}

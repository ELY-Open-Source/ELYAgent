//! What "allow for the session" stands for: the listed programs of a command, the host of a page, or files in the session's folder. Anything not on the list, or not read for certain, is not offered and always asked.

use std::collections::BTreeSet;
use std::path::{Component, Path};

use agent_client_protocol::v1::schema::{PermissionOptionKind, RequestPermissionRequest, ToolCallContent, ToolCallUpdateFields, ToolKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::permission::{Cmd, parse};

/// What a program is allowed as.
enum Key {
    /// Its name.
    Name,
    /// Its name; no word may name a PowerShell drive such as `env:`.
    Look,
    /// Its name and subcommand; `deep` ones take one more word, `inner` ones run a program that has to be listed itself, `not` ones are always asked.
    Sub { deep: &'static [&'static str], inner: &'static [&'static str], not: &'static [&'static str] },
    /// Its name and one of these subcommands.
    Only(&'static [&'static str]),
    /// As `Sub`, with MANAGED subcommands beside `deep` and `inner` ones: these run any program given by its bare name.
    Manager { deep: &'static [&'static str], inner: &'static [&'static str] },
    /// Its name and script, or `-m` and a module; `not` modules run code they are given.
    Script { not: &'static [&'static str] },
    /// Its name and what the program behind it, one of these, is allowed as.
    Wrap(&'static [&'static str]),
    /// Its name and the one host all its addresses share.
    Host,
    Git,
}

/// Every program that can be allowed for a session: its names, what it is then allowed as, and its options that run, write or delete by themselves, with which it is asked every time.
const LISTED: &[(&[&str], Key, &[&str])] = &[
    (&["cargo"], Key::Sub { deep: &[], inner: &[], not: &["login", "publish", "owner", "yank"] }, &["--config", "-Z"]),
    (&["go"], Key::Sub { deep: &["run", "tool", "mod", "work", "env"], inner: &[], not: &[] }, &["-toolexec", "-vettool", "-exec", "-w"]),
    (&["npm", "pnpm", "yarn"], Key::Manager { deep: &["run", "run-script", "config", "pkg"], inner: &["exec", "x", "dlx"] }, &["--script-shell", "--node-options", "--userconfig", "--globalconfig", "--location", "--global", "--call", "--shell-mode", "--package", "-g", "-c"]),
    (&["bun"], Key::Manager { deep: &["run"], inner: &["x"] }, &["--eval", "--print", "--preload", "--require", "--import", "--global", "--shell", "-e", "-p", "-r", "-g"]),
    (&["deno"], Key::Sub { deep: &["run", "task"], inner: &[], not: &["eval", "repl", "publish"] }, &[]),
    (&["uv"], Key::Sub { deep: &["pip"], inner: &["run"], not: &["tool", "publish"] }, &["--system", "--break-system-packages", "--python", "-p"]),
    (&["poetry", "pipenv", "pdm"], Key::Sub { deep: &[], inner: &["run"], not: &["shell", "publish", "config", "self"] }, &[]),
    (&["git"], Key::Git, &["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune", "--exec", "--output", "--repo", "--upload-pack", "--receive-pack", "--ext-diff", "--strategy"]),
    (&["gh"], Key::Sub { deep: &["*"], inner: &[], not: &["api", "alias", "extension", "auth", "config", "secret", "variable", "delete"] }, &[]),
    (&["docker"], Key::Only(&["ps", "images", "logs", "inspect", "version", "info", "stats", "top", "port", "diff", "history"]), &[]),
    (&["python", "python3", "py"], Key::Script { not: &["timeit", "pdb", "code", "trace", "profile", "cprofile", "runpy"] }, &[]),
    (&["node"], Key::Script { not: &[] }, &[]),
    (&["rustfmt", "prettier", "eslint", "tsc", "vitest", "jest", "pytest", "ruff", "mypy", "gofmt"], Key::Name, &[]),
    (&["ls", "dir", "cat", "type", "head", "tail", "get-childitem", "gci", "get-content", "gc", "select-string", "sls", "test-path"], Key::Look, &[]),
    (&["wc", "uniq", "cut", "tr", "grep", "findstr", "stat", "diff", "echo", "printf", "pwd", "which", "where", "test", "true", "jq", "mkdir", "touch", "cp"], Key::Name, &[]),
    (&["sort"], Key::Name, &["--output", "--compress-program", "-o"]),
    (&["file"], Key::Name, &["--compile", "-C"]),
    (&["rg"], Key::Name, &["--pre", "--hostname-bin"]),
    (&["find"], Key::Name, &["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls", "-files0-from"]),
    (&["fd"], Key::Name, &["--exec", "--exec-batch", "-x", "-X"]),
    (&["curl", "wget"], Key::Host, &[]),
    // It shortens what these print; its `test`, `err`, `run` and `uv` run whatever follows.
    (&["rtk"], Key::Wrap(&["git", "gh", "cargo", "go", "docker", "pnpm", "ls", "grep", "rg", "find", "wc", "diff", "curl", "wget", "jest", "vitest", "tsc", "prettier", "ruff", "pytest", "mypy", "deno", "bun"]), &[]),
];
/// What package managers do by themselves, or by a script of that common name.
const MANAGED: [&str; 24] = [
    "install", "i", "ci", "add", "remove", "update", "upgrade", "up", "dedupe", "list", "ls", "why", "outdated", "audit", "pack", "init", "test", "t", "start", "build", "lint", "format", "typecheck", "dev",
];
/// The options of a program that fetches: those that take a value, those that do not, the letters of such behind one dash, and those without one of which it writes a file; with any other it is asked.
struct Fetcher {
    valued: &'static [&'static str],
    flags: &'static [&'static str],
    letters: &'static str,
    prints: &'static [&'static str],
}
const CURL: Fetcher = Fetcher {
    valued: &["-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--json", "-X", "--request", "-A", "--user-agent", "-m", "--max-time", "--connect-timeout"],
    flags: &["--silent", "--show-error", "--fail", "--location", "--compressed", "--head", "--include", "--verbose", "--insecure"],
    letters: "sSfLkviI46",
    prints: &[],
};
const WGET: Fetcher = Fetcher { valued: &["--header", "--user-agent", "--timeout"], flags: &["--quiet", "--no-verbose", "--spider", "--server-response", "-nv", "-qO-", "-O-"], letters: "qS46", prints: &["--spider", "-qO-", "-O-"] };
/// Git's subcommands that neither rewrite nor delete, or do so only in the forms `git` refuses.
const GIT: [&str; 20] = [
    "status", "diff", "log", "show", "blame", "rev-parse", "ls-files", "ls-tree", "merge-base", "describe", "rev-list", "add", "commit", "fetch", "pull", "push", "stash", "branch", "checkout", "switch",
];
/// Names, at any depth, of what git, the agents and the editor take their settings and hooks from.
const KEPT: [&str; 13] = [".git", ".gitmodules", ".husky", ".vscode", ".claude", ".claude.json", ".codex", ".agents", ".gemini", ".cursor", ".mcp.json", ".opencode", "opencode.json"];
/// Keys of a file request whose text goes into a file or is looked for, so it names no path.
const TEXTS: [&str; 10] = ["oldstring", "newstring", "oldstr", "newstr", "oldtext", "newtext", "content", "newsource", "query", "regex"];
/// The longest text looked at as a path.
const LONGEST: usize = 4096;

/// What one answer for the session covers: `items` are programs or hosts, none for files in the session's folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cover {
    pub kind: ToolKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<String>,
}

impl Cover {
    /// Whether what the user allowed includes all of this.
    pub(super) fn within(&self, allowed: &[Cover]) -> bool {
        allowed.iter().any(|a| a.kind == self.kind && self.items.iter().all(|i| a.items.contains(i)))
    }

    pub(super) fn join(self, allowed: &mut Vec<Cover>) {
        match allowed.iter_mut().find(|a| a.kind == self.kind) {
            Some(a) => a.items.extend(self.items.into_iter().filter(|i| !a.items.contains(i)).collect::<Vec<_>>()),
            None => allowed.push(self),
        }
    }
}

/// The allow-once option of a request that can be allowed for the whole session in folder `dir`, and what that then covers; a command that writes a file by a redirect needs changing files to be `allowed` already.
pub(super) fn repeatable(request: &RequestPermissionRequest, dir: Option<&Path>, allowed: &[Cover]) -> Option<(String, Cover)> {
    let once = request.options.iter().find(|o| o.kind == PermissionOptionKind::AllowOnce)?;
    let (fields, dir) = (&request.tool_call.fields, dir?);
    let kind = fields.kind?;
    let items = match kind {
        ToolKind::Execute => {
            let input = fields.raw_input.as_ref()?;
            let located = fields.locations.iter().flatten().all(|l| safe(dir, dir, &l.path.to_string_lossy()));
            if !located || !plainly(input, dir) {
                return None;
            }
            match parse(input)? {
                Cmd::Shell(text) => {
                    let (items, writes) = shell(&text, dir)?;
                    if writes && !allowed.iter().any(|a| a.kind == ToolKind::Edit) {
                        return None;
                    }
                    items
                }
                Cmd::Argv(argv) => vec![program(&argv.iter().map(String::as_str).collect::<Vec<_>>(), dir, dir)?],
            }
        }
        ToolKind::Fetch => vec![host(["url", "uri", "href"].iter().find_map(|k| fields.raw_input.as_ref()?.get(k)?.as_str())?)?],
        ToolKind::Read | ToolKind::Search | ToolKind::Edit | ToolKind::Move => {
            let least = match kind {
                ToolKind::Search => 0,
                ToolKind::Move => 2,
                _ => 1,
            };
            if named(fields, dir)? < least {
                return None;
            }
            Vec::new()
        }
        _ => return None,
    };
    Some((once.option_id.to_string(), Cover { kind, items }))
}

/// Whether a command's input asks for no more than the command: codex puts access to a host or further folders beside it. A full path there has to be the session's folder.
fn plainly(input: &Value, dir: &Path) -> bool {
    let home = dir.canonicalize().ok();
    let folder = |p: &str| home.is_some() && dir.join(p).canonicalize().ok() == home;
    input.as_object().is_none_or(|all| all.iter().all(|(key, value)| match value {
        _ if ["command", "cmd"].contains(&key.as_str()) => true,
        Value::Array(v) => v.is_empty(),
        Value::Object(v) => v.is_empty(),
        Value::Null => true,
        _ if ["cwd", "workdir", "workingdirectory", "workingdir", "directory", "dirpath", "dir", "path", "folder"].contains(&key_name(key).as_str()) => value.as_str().is_some_and(folder),
        Value::String(v) => !["url", "uri", "href"].contains(&key.as_str()) && (!(Path::new(v).is_absolute() || drive(v) || v.starts_with(['~', '/', '\\'])) || folder(v)),
        _ => true,
    }))
}

/// A key without what tells its spellings apart.
fn key_name(key: &str) -> String {
    key.replace(['_', '-'], "").to_lowercase()
}

/// The programs of a shell command, once each, and whether it writes a file by a redirect. A separator, redirect or comment inside quotes refuses the command, so no reading of the quotes, whichever shell runs it, can hide another part.
fn shell(text: &str, dir: &Path) -> Option<(Vec<String>, bool)> {
    // An escaped quote ends no word for one shell and does for another; PowerShell takes any blank or line break of Unicode as one.
    let odd = |c: char| c.is_whitespace() && !c.is_ascii() || c.is_control() && !['\t', '\n', '\r'].contains(&c);
    if ["`", "$(", "${", "\\\"", "\\'"].iter().any(|s| text.contains(s)) || text.contains(odd) {
        return None;
    }
    // Each part with what stands after it.
    let (mut parts, mut part, mut quote) = (Vec::new(), String::new(), None::<char>);
    let mut targets = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let after = match c {
            ';' | '&' | '|' | '\n' | '\r' | '<' | '>' if quote.is_some() => return None,
            '\'' | '"' => {
                match quote {
                    None => quote = Some(c),
                    Some(q) if q == c => quote = None,
                    Some(_) => {}
                }
                part.push(c);
                continue;
            }
            '(' | ')' | '{' | '}' if quote.is_none() => return None,
            ';' | '\n' | '\r' => ";",
            '|' if chars.next_if_eq(&'|').is_some() => "||",
            '|' => {
                chars.next_if_eq(&'&');
                "|"
            }
            '&' if chars.peek() == Some(&'>') => return None,
            '&' if chars.next_if_eq(&'&').is_some() => "&&",
            '&' => "&",
            '<' | '>' => {
                if chars.next_if_eq(&c).is_some() && c == '<' {
                    return None;
                }
                if chars.next_if_eq(&'&').is_some() {
                    chars.next_if(char::is_ascii_digit)?;
                    continue;
                }
                while chars.next_if(|c| *c == ' ').is_some() {}
                let mut to = String::new();
                while let Some(c) = chars.next_if(|c| !c.is_whitespace() && !";&|<>".contains(*c)) {
                    to.push(c);
                }
                if !matches!(to.as_str(), "/dev/null" | "$null") {
                    targets.push((c, to));
                }
                part.push(' ');
                continue;
            }
            // Blanks inside quotes keep a word whole.
            c if c.is_whitespace() && quote.is_some() => {
                part.push('\u{a0}');
                continue;
            }
            c => {
                part.push(c);
                continue;
            }
        };
        if !part.trim().is_empty() {
            parts.push((std::mem::take(&mut part), after));
        }
    }
    if quote.is_some() {
        return None;
    }
    if !part.trim().is_empty() {
        parts.push((part, ""));
    }
    let mut parts: Vec<(Vec<&str>, &str)> = parts.iter().map(|(p, after)| (p.split_ascii_whitespace().collect(), *after)).collect();
    // One `cd` in front says where all the rest runs.
    let (mut base, mut within) = (dir.to_owned(), String::new());
    if let [(first, after), _, ..] = &parts[..]
        && let ["cd", to] = first[..]
    {
        if !matches!(*after, "&&" | ";") || !to.chars().all(plain) || !safe(dir, dir, to) {
            return None;
        }
        base = dir.join(to);
        let (real, home) = (base.canonicalize().ok()?, dir.canonicalize().ok()?);
        let under = real.strip_prefix(&home).ok().filter(|_| real.is_dir())?;
        if under != Path::new("") {
            within = format!("{}: ", under.to_string_lossy().replace('\\', "/"));
        }
        parts.remove(0);
    }
    // A comma before a word makes a list in PowerShell, whose next item git and others get as a word of its own.
    let list = |w: &&str| bare(w).starts_with(',') || [",-", ",+", ",:"].iter().any(|s| bare(w).contains(s));
    if parts.iter().any(|(words, _)| words.iter().any(list)) {
        return None;
    }
    if !targets.iter().all(|(_, to)| !to.is_empty() && to.chars().all(plain) && safe(dir, &base, to)) {
        return None;
    }
    let mut found = Vec::new();
    for (words, _) in &parts {
        // The file descriptor of `2>` is left behind as a word of its own, or at the end of one that was no number.
        let item = format!("{within}{}", program(words, dir, &base)?);
        if !found.contains(&item) {
            found.push(item);
        }
    }
    (!found.is_empty()).then(|| (found, targets.iter().any(|(c, _)| *c == '>')))
}

/// Characters a program, subcommand or redirect target is made of when every shell reads it as written.
fn plain(c: char) -> bool {
    c.is_ascii_alphanumeric() || "/._-+:@".contains(c)
}

/// A word as a POSIX shell, or cmd, hands it on.
fn bare(word: &str) -> String {
    word.replace(['"', '\'', '\\', '^'], "")
}

/// What a command of these words, run in `base`, is allowed as; None when it is not LISTED, has an option listed with it, or has a word that leads out of the session's folder `dir`.
fn program(words: &[&str], dir: &Path, base: &Path) -> Option<String> {
    let word = |i: usize| words.get(i).copied().filter(|w| !w.is_empty() && w.chars().all(plain) && !w.starts_with(['-', '+']));
    let first = word(0)?;
    let name = first.to_lowercase();
    let name = [".exe", ".cmd", ".bat"].iter().find_map(|e| name.strip_suffix(e)).unwrap_or(&name);
    let (_, key, never) = LISTED.iter().find(|(names, ..)| names.contains(&name) || name.strip_prefix("python3.").is_some_and(|v| v.bytes().all(|b| b.is_ascii_digit())) && names.contains(&"python"))?;
    let powershell = name.contains('-') || ["gci", "gc", "sls"].contains(&name);
    // What follows `--` is no option of the program's own, but for find, whose expression goes on.
    let own = words[1..].iter().take_while(|w| name == "find" || bare(w) != "--");
    let strange = |w: &&&str| match key {
        // findstr's options start with a slash.
        _ if name == "findstr" && w.starts_with('/') => !w.to_lowercase().starts_with("/c:") && !(w.len() <= 4 && w[1..].chars().all(|c| c.is_ascii_alphabetic())),
        // Looked at on their own.
        Key::Host | Key::Wrap(_) => false,
        Key::Look if w.trim_start_matches('-').contains(':') && !drive(&w.replace(['"', '\''], "")) => true,
        _ => !stays(dir, base, w, powershell || cfg!(windows)),
    };
    if own.clone().any(|w| listed(&bare(w), never)) || words[1..].iter().any(|w| strange(&w)) {
        return None;
    }
    let item = match key {
        Key::Name if name == "uniq" && words[1..].iter().filter(|w| !w.starts_with('-')).count() > 1 => return None,
        Key::Name | Key::Look => return Some(first.to_owned()),
        Key::Only(subs) => word(1).filter(|s| subs.contains(s))?.to_owned(),
        Key::Git => {
            let rest = words[1..].iter().position(|w| !["--no-pager", "--no-optional-locks"].contains(w))?;
            git(&words[1 + rest..].iter().map(|w| bare(w)).collect::<Vec<_>>(), base)?.to_owned()
        }
        Key::Wrap(behind) => {
            word(1).filter(|w| behind.contains(w))?;
            program(&words[1..], dir, base)?
        }
        Key::Host => one_host(if name == "curl" { &CURL } else { &WGET }, &words[1..], dir, base)?,
        // Without a script it runs what it is handed.
        Key::Script { not } => match words.get(1) {
            Some(&"-m") => format!("-m {}", word(2).filter(|m| !not.contains(&m.to_lowercase().as_str()))?),
            _ => word(1)?.to_owned(),
        },
        Key::Sub { .. } | Key::Manager { .. } => {
            let (deep, inner, not): (_, _, &[&str]) = match key {
                Key::Sub { deep, inner, not } => (deep, inner, not),
                Key::Manager { deep, inner } => (deep, inner, &[]),
                _ => return None,
            };
            let sub = word(1).filter(|s| !not.contains(s) && (!matches!(key, Key::Manager { .. }) || [*deep, *inner, &MANAGED].iter().any(|known| known.contains(s))))?;
            if inner.contains(&sub) {
                let rest = &words[2..];
                format!("{sub} {}", program(rest.strip_prefix(&["--"]).unwrap_or(rest), dir, base)?)
            } else if deep.contains(&sub) || deep.contains(&"*") {
                format!("{sub} {}", word(2).filter(|s| !not.contains(s))?)
            } else {
                sub.to_owned()
            }
        }
    };
    Some(format!("{first} {item}"))
}

/// Whether `word` is one of the options `never`: a long one whole or cut short, a letter among those behind one dash, or a longer name behind one dash.
fn listed(word: &str, never: &[&str]) -> bool {
    let option = word.split('=').next().unwrap_or(word);
    let Some(name) = option.strip_prefix('-') else { return false };
    never.iter().any(|n| match (n.strip_prefix("--"), name.strip_prefix('-')) {
        (Some(n), Some(name)) => !name.is_empty() && n.starts_with(name),
        (None, None) if n.len() == 2 => word[1..].contains(&n[1..]),
        (None, long) => n.len() > 2 && n[1..].eq_ignore_ascii_case(long.unwrap_or(name)),
        (Some(_), None) => false,
    })
}

/// The git subcommand `words` start with, in a form that neither rewrites nor deletes, nor talks to an address of its own.
fn git(words: &[String], base: &Path) -> Option<&'static str> {
    let sub = *GIT.iter().find(|g| words.first().is_some_and(|w| w == *g))?;
    let rest: Vec<&str> = words[1..].iter().map(String::as_str).collect();
    let short = |any: &[char]| rest.iter().any(|w| w.starts_with('-') && !w.starts_with("--") && w.contains(any));
    let given: Vec<&str> = rest.iter().copied().filter(|w| !w.starts_with('-')).collect();
    // The first word that is no option's number names the remote; an address may follow an option that takes a value.
    let remotes = || !given.iter().any(|w| ["://", "::", "@"].iter().any(|a| w.contains(a))) && given.iter().find(|w| !w.bytes().all(|b| b.is_ascii_digit())).is_none_or(|w| w.chars().all(|c| plain(c) && !"/:".contains(c)) && !w.starts_with('.'));
    let fresh = |w: &str| w.chars().all(plain) && !w.contains(':') && base.join(w).symlink_metadata().is_err();
    let fine = match sub {
        "push" => !short(&['f', 'd', 'o']) && !given.iter().any(|w| w.starts_with(['+', ':'])) && remotes(),
        "fetch" | "pull" => !short(&['s', 'X', 'o']) && remotes(),
        "stash" => !given.first().is_some_and(|w| ["drop", "clear"].contains(w)),
        "branch" => !short(&['d', 'D', 'M', 'C', 'f']),
        "checkout" | "switch" => match rest[..] {
            [name] => !name.starts_with('-') && fresh(name),
            [new, name] => new == if sub == "switch" { "-c" } else { "-b" } && !name.starts_with('-') && fresh(name),
            _ => false,
        },
        _ => true,
    };
    fine.then_some(sub)
}

/// The host every address among a fetching program's `words` is on; None with an option not known here, or without an address.
fn one_host(known: &Fetcher, words: &[&str], dir: &Path, base: &Path) -> Option<String> {
    if !known.prints.is_empty() && !words.iter().any(|w| known.prints.contains(w)) {
        return None;
    }
    let mut found = None;
    let mut words = words.iter();
    while let Some(w) = words.next() {
        let w = w.replace(['"', '\''], "");
        let letters = |w: &str| w.len() > 1 && w[1..].chars().all(|c| known.letters.contains(c));
        if known.valued.contains(&w.as_str()) {
            let value = words.next()?.replace(['"', '\''], "");
            // `@` sends a file, from the folder only.
            if value.contains('$') || value.strip_prefix('@').is_some_and(|file| !stays(dir, base, file, true)) {
                return None;
            }
        } else if w.starts_with('-') {
            if !known.flags.contains(&w.as_str()) && (w.starts_with("--") || !letters(&w)) {
                return None;
            }
        } else {
            let host = host(&w).filter(|_| !w.contains(['$', '\\', '%']))?;
            if found.get_or_insert_with(|| host.clone()) != &host {
                return None;
            }
        }
    }
    found
}

/// Whether nothing in a command's `word`, run in `base`, leads out of the folder `dir`: the word itself, and what follows an option's letters or a `=`, `:`, `@` or `,` in it. `dotted`: a pattern's `*` takes a leading dot too, as on Windows.
fn stays(dir: &Path, base: &Path, word: &str, dotted: bool) -> bool {
    fn fits(dir: &Path, base: &Path, word: &str) -> bool {
        if !safe(dir, base, word) {
            return false;
        }
        let glued = word.char_indices().skip(2).filter(|(_, c)| word.starts_with('-') && !word.starts_with("--") && "/~.\\".contains(*c)).map(|(i, _)| &word[i..]);
        let after = word.char_indices().filter(|(i, c)| "=:@,".contains(*c) && !(*i == 1 && drive(word))).map(|(i, _)| &word[i + 1..]);
        glued.chain(after).all(|w| safe(dir, base, w))
    }
    if word.len() > LONGEST {
        return false;
    }
    let word = word.replace(['"', '\''], "");
    let pieces = || word.split(['\u{a0}']);
    // What a variable of a shell, or of cmd, holds is not known here.
    let percents: Vec<&str> = word.split('%').collect();
    let unknown = word.find('$').is_some_and(|i| i + 1 < word.len()) || percents[1..percents.len().max(2) - 1].iter().any(|name| name.len() > 1 && name.chars().all(|c| c.is_ascii_alphanumeric() || "_()".contains(c)));
    let wild = word.split(['/', '\\', '=', ',', ':', '\u{a0}']).filter(|p| p.contains(['*', '?', '['])).any(|p| {
        let p: Vec<char> = p.to_lowercase().chars().collect();
        ".[?".contains(p[0]) || KEPT.iter().any(|k| (dotted || !k.starts_with('.')) && matches(&p, &k.chars().collect::<Vec<_>>()))
    });
    // A POSIX shell drops the backslashes that Windows reads as separators; cmd drops carets.
    let readings = |w: &str| [w.to_owned(), if drive(w) { w.to_owned() } else { w.replace('\\', "") }, w.replace('\\', "/"), w.replace('^', "")];
    !unknown && !wild && pieces().flat_map(readings).all(|w| fits(dir, base, &w))
}

/// Whether a shell pattern can match `name`; a bracket stands for any one character.
fn matches(pattern: &[char], name: &[char]) -> bool {
    match pattern {
        [] => name.is_empty(),
        ['*', rest @ ..] => (0..=name.len()).any(|i| matches(rest, &name[i..])),
        ['[', rest @ ..] => !name.is_empty() && matches(rest.iter().position(|c| *c == ']').map_or(rest, |i| &rest[i + 1..]), &name[1..]),
        [c, rest @ ..] => name.first().is_some_and(|n| *c == '?' || c == n) && matches(rest, &name[1..]),
    }
}

/// The host a web address is on.
fn host(url: &str) -> Option<String> {
    let url = url::Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https"))?;
    url.host_str().map(str::to_owned)
}

/// How many paths a request names for certain, by its locations, its diffs and the full paths in its input; None when any text of it but TEXTS leads out of `dir`, or holds a patch, whose paths are not read.
fn named(fields: &ToolCallUpdateFields, dir: &Path) -> Option<usize> {
    fn strings<'a>(value: &'a Value, to: &mut Vec<&'a str>) {
        match value {
            Value::String(s) => to.push(s),
            Value::Array(all) => all.iter().for_each(|v| strings(v, to)),
            Value::Object(all) => all.iter().filter(|(k, _)| !TEXTS.contains(&key_name(k).as_str())).for_each(|(k, v)| {
                to.push(k);
                // A name to look for may be a path, a text to look for hardly starts like one.
                if k != "pattern" || v.as_str().is_none_or(|p| drive(p) || p.starts_with(['~', '\\']) || p.contains("..") || p.starts_with('/') && !p.starts_with("//")) {
                    strings(v, to);
                }
            }),
            _ => {}
        }
    }
    let located = fields.locations.iter().flatten().map(|l| l.path.to_string_lossy().into_owned());
    let changed = fields.content.iter().flatten().filter_map(|c| if let ToolCallContent::Diff(d) = c { Some(d.path.to_string_lossy().into_owned()) } else { None });
    let mut paths: BTreeSet<String> = located.chain(changed).collect();
    let mut texts = Vec::new();
    fields.raw_input.iter().for_each(|v| strings(v, &mut texts));
    let (lines, blocks): (Vec<&str>, Vec<&str>) = texts.into_iter().partition(|t| !t.contains('\n'));
    let lines: Vec<&str> = lines.into_iter().filter(|l| l.len() <= LONGEST).collect();
    if blocks.iter().any(|b| b.contains("*** ")) || !lines.iter().copied().chain(paths.iter().map(String::as_str)).all(|p| safe(dir, dir, p)) {
        return None;
    }
    paths.extend(lines.into_iter().filter(|l| Path::new(l).is_absolute()).map(str::to_owned));
    Some(paths.len())
}

/// Whether `path` starts with a Windows drive.
fn drive(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

/// Whether `path`, taken from `base` with links followed as far as it exists, lies in `dir` and in none of KEPT there. The one place that decides on a path.
fn safe(dir: &Path, base: &Path, path: &str) -> bool {
    // A network path is not looked at, as that would sign in to it.
    let foreign = path.starts_with(['~', '\\']) || path.starts_with("//") || path.to_lowercase().starts_with("file:") || cfg!(not(windows)) && drive(path);
    if foreign || Path::new(path).components().any(|c| c == Component::ParentDir) {
        return false;
    }
    let kept = |name: &std::ffi::OsStr| {
        let name = name.to_string_lossy().to_lowercase();
        // Windows drops dots and blanks at the end of a name, and a stream's name after it.
        KEPT.contains(&name.split(':').next().unwrap_or(&name).trim_end_matches(['.', ' ']))
    };
    let Ok(home) = dir.canonicalize() else { return false };
    for at in base.join(path).ancestors() {
        match at.canonicalize() {
            Ok(real) => return real.strip_prefix(&home).is_ok_and(|under| !under.iter().any(kept)),
            // A link that leads nowhere would be written through.
            Err(_) if at.symlink_metadata().is_ok() => return false,
            Err(_) if at.file_name().is_some_and(kept) => return false,
            Err(_) => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use agent_client_protocol::v1::schema::{PermissionOption, ToolCallLocation, ToolCallUpdate};
    use proptest::prelude::*;
    use serde_json::json;

    use super::*;

    /// Changing files is allowed, so a redirect is no reason to ask.
    const EDITS: [Cover; 1] = [Cover { kind: ToolKind::Edit, items: Vec::new() }];

    fn request(kind: ToolKind, input: Value, at: &[&str]) -> RequestPermissionRequest {
        let locations = at.iter().map(|p| ToolCallLocation::new(PathBuf::from(p))).collect::<Vec<_>>();
        let fields = ToolCallUpdateFields::new().kind(kind).raw_input(input).locations(locations);
        let options = vec![PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce), PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce)];
        RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), options)
    }

    fn covers(dir: &Path, kind: ToolKind, input: Value, at: &[&str]) -> Option<Vec<String>> {
        repeatable(&request(kind, input, at), Some(dir), &EDITS).map(|(once, cover)| {
            assert_eq!((once.as_str(), cover.kind), ("allow", kind));
            cover.items
        })
    }

    /// A folder whose path is as a session has it, a plain drive path on Windows, with a folder `app` and a file `there`.
    fn folder(name: &str) -> PathBuf {
        let dir = PathBuf::from(crate::repo_tmp(name).to_str().unwrap().trim_start_matches(r"\\?\"));
        std::fs::create_dir(dir.join("app")).unwrap();
        std::fs::write(dir.join("there"), "").unwrap();
        dir
    }

    fn run(dir: &Path, command: &str) -> Option<Vec<String>> {
        covers(dir, ToolKind::Execute, json!({ "command": command }), &[])
    }

    #[test]
    fn a_command_covers_its_programs() {
        let dir = folder("cover-programs");
        let (within, full) = (dir.to_str().unwrap().replace('\\', "/"), dir.join("app").to_str().unwrap().replace('\\', "/"));
        for (command, want) in [
            ("cargo test --lib", &["cargo test"][..]),
            ("git status && cargo test; git status | grep x", &["git status", "cargo test", "grep"]),
            ("ls -la\nwc -l there", &["ls", "wc"]),
            ("npm run build -- --prod", &["npm run build"]),
            ("npm run build:prod", &["npm run build:prod"]),
            ("npm install x", &["npm install"]),
            ("pnpm exec tsc -p .", &["pnpm exec tsc"]),
            ("bun run lint", &["bun run lint"]),
            ("deno task build", &["deno task build"]),
            ("gh pr view 3", &["gh pr view"]),
            ("python3 a.py x", &["python3 a.py"]),
            ("python3.12 a.py", &["python3.12 a.py"]),
            ("python -m pytest -q", &["python -m pytest"]),
            ("cat a | python -m json.tool", &["cat", "python -m json.tool"]),
            ("node app/a.js", &["node app/a.js"]),
            ("cd app && cargo test && ls > a", &["app: cargo test", "app: ls"]),
            (&format!("cd {full}; ls {full}/a"), &["app: ls"]),
            (&format!("cd {within} && ls"), &["ls"]),
            ("uv run pytest -q", &["uv run pytest"]),
            ("uv run python a.py", &["uv run python a.py"]),
            ("poetry run -- pytest", &["poetry run pytest"]),
            ("cargo fmt --check", &["cargo fmt"]),
            ("cargo clippy --all-targets -- -D warnings", &["cargo clippy"]),
            ("prettier --check .", &["prettier"]),
            ("rg --pretty x", &["rg"]),
            ("vitest --config a.ts --host", &["vitest"]),
            ("go test ./...", &["go test"]),
            ("go run ./app", &["go run ./app"]),
            ("docker ps -a", &["docker ps"]),
            ("Get-ChildItem -Recurse app", &["Get-ChildItem"]),
            ("gc there -Tail 5", &["gc"]),
            ("cat *.rs app/*.txt", &["cat"]),
            ("findstr /s /c:x /i *.rs", &["findstr"]),
            ("yarn lint", &["yarn lint"]),
            ("rtk git add there", &["rtk git add"]),
            ("rtk curl -sI https://docs.rs/a", &["rtk curl docs.rs"]),
            ("find . -name '*.rs'", &["find"]),
            ("sort -k2 there", &["sort"]),
            ("git --no-pager log --oneline main..x", &["git log"]),
            ("git --no-optional-locks status", &["git status"]),
            ("git log --pretty=oneline", &["git log"]),
            ("git log --format='%h %s'", &["git log"]),
            ("git diff --check HEAD^", &["git diff"]),
            ("git rev-parse HEAD", &["git rev-parse"]),
            ("git ls-files app", &["git ls-files"]),
            ("git push -u origin main:main", &["git push"]),
            ("git fetch --depth 1 origin main", &["git fetch"]),
            ("git stash push -m x", &["git stash"]),
            ("git switch main", &["git switch"]),
            ("git switch -c new", &["git switch"]),
            ("git checkout -b new/x", &["git checkout"]),
            ("npm run format", &["npm run format"]),
            ("git commit -m \"remove format\"", &["git commit"]),
            ("grep rm there", &["grep"]),
            ("curl https://docs.rs/a", &["curl docs.rs"]),
            ("curl -sSfL -H 'Accept: application/json' https://docs.rs/a https://docs.rs/b", &["curl docs.rs"]),
            ("curl -X POST -d '{\"a\":1}' http://localhost:3000/x", &["curl localhost"]),
            ("wget -qO- https://docs.rs/a", &["wget docs.rs"]),
            ("wget --spider https://docs.rs/a", &["wget docs.rs"]),
            ("git diff HEAD^", &["git diff"]),
            ("git log --format=%h,%s", &["git log"]),
            ("uv pip install x", &["uv pip install"]),
            ("find . -name x -print", &["find"]),
            ("grep caf\u{e9} there", &["grep"]),
            ("cargo build 2>&1 | tail -5", &["cargo build", "tail"]),
            ("ls > out.txt 2> /dev/null", &["ls"]),
            ("git commit -m 'one two'", &["git commit"]),
            ("bash -lc 'cargo test'", &["cargo test"]),
            ("pwsh -Command 'cargo test'", &["cargo test"]),
        ] {
            assert_eq!(run(&dir, command).as_deref(), Some(&want.iter().map(|w| (*w).to_owned()).collect::<Vec<_>>()[..]), "{command}");
        }
        assert_eq!(covers(&dir, ToolKind::Execute, json!({"command": ["git", "log", "a; b"]}), &[]), Some(vec!["git log".to_owned()]));
        let given: Vec<&str> = [
            "./gradlew build", "./run", "app/git status", "poetry run rm -rf build", "poetry shell", "pnpm exec bash -c ls", "npm x node -e 1", "yarn workspace a rm", "gh api graphql", "gh repo delete a", "docker run a", "docker compose up",
            "awk 1 there", "sed -n 1p there", "tee a", "xargs", "ssh a", "tar tf a", "git ls-remote", "python -m timeit x", "python -m cProfile a.py",
            "git fetch --depth 1 https://a.b/r", "git fetch --depth 1 a.b:r", "git push origin https://a.b/r", "git push --tags ext::sh", "git fetch origin a@b", "git pull -s ours a.b:r", "git pull --strategy ours a.b:r", "git diff --ext-diff",
            "sort -uo/home/u/x a", "sort -uo../x a", "sort -uoapp/x a", "sort --outp=x a", "grep -rf../x a", "head -c5/etc/x", "type %USERPROFILE%\\x", "type ..^/x", "type .^./x", "type ^/etc/x", "cat ..\\x", "cat app\\..\\..\\x", "cat app/.g*/x", "cat [.]git/x", "cat ?git/x",
            "gc *\\config", "gc *", "Get-Content *.json", "gc env:PATH", "cat env:PATH", "gci HKCU:", "Select-String x -Path:../a", "cat opencode.jso*", "cat .husky/x", "ls .vscode", "ls .opencode", "cat opencode.json",
            "findstr x /g:../a", "findstr x /f:a", "findstr x /etc/x", "yarn bash -c ls", "pnpm node -e 1", "bun sh -c ls", "bun a.ts", "wget -i https://docs.rs/a", "wget -H https://docs.rs https://docs.rs", "wget -r https://docs.rs", "curl -nv https://docs.rs", "curl -O- https://docs.rs",
            "rtk test rm -rf a", "rtk err ls", "rtk run ls", "rtk proxy ls", "rtk uv rm a", "rtk npm x", "rtk", "rtk rtk git status", "rtk git rm a", "rtk git add ../a", "rtk find . -delete", "rtk curl -o a https://docs.rs",
            // Tried on the real find, git and sort, PowerShell 5 and 7 and cmd: each of these ran, deleted, wrote or forced.
            r#"find . -name x\" -o -delete -o -name y\"x"#, r#"git push origin main:a\" --force main main:b\"c"#, r"echo \' ls \'", "find -- . -delete", "rtk find -- . -delete",
            "git push origin main ,--force", "git push origin main ,'--force'", "git stash ,drop", "git push origin main\u{a0}--force", "git push origin main\u{2003}--force", "git push origin main\u{85}--force", "git push origin main\u{b}--force", "git push origin main\u{c}--force",
            "git push --m origin", "git push --e=x origin main", "sort --o=a there", "git push origin --for^ce", "git push origin ^+main", "find . -del^ete", "git push origin main:a ^:main",
            // A comma inside a word splits nothing there; refused all the same.
            "git push origin main,--force", "find . -not -name x,-delete", "git push origin main,+x", "git push origin main,:x",
            "npm exec prettier --package=x", "wget -q https://docs.rs/a", "wget https://docs.rs/.mcp.json", "uv pip install x --system", "uv pip install x --break-system-packages", "uv pip install x --python there", "uv pip install x -p there",
            "uniq a b", "file -C -m a", "fd x -x ls", "fd -HX ls", "npm install -g x", "npm config set script-shell x --location=global", "bun -e 1", "bun run -r ./x a", "deno eval 1", "go env -w A=b", "go test -exec x",
            "curl docs.rs", "curl https://docs.rs/a evil.example", "curl https://docs.rs https://evil.example", "curl -o a https://docs.rs", "curl -K a https://docs.rs", "curl -x http://p https://docs.rs", "curl -d @/etc/x https://docs.rs", "curl -d @../x https://docs.rs", "curl --next https://docs.rs", "curl", "curl https://docs.rs/$A", "wget -O a https://docs.rs", "curl -w x https://docs.rs", "curl file:///etc/x",
            "A=1 cargo test", "env A=1 cargo test", "echo $(date)", "echo `date`", "echo ${A}", "cat << E\nx\nE", "cat <<< x", "ls > ../a", "ls > /etc/a", "ls > ~/a", "ls > \"$A\"", "ls >a >(tee b)", "ls &> a", "ls <(date)",
            "cd x && ls", "cd app | ls", "cd app || ls", "cd app", "cd app && cd ..", "ls && cd app && ls", "pushd app && ls", "cd .. && ls", "cd app && ls ../..",
            "uv run", "uv run python -c x", "uv tool run x", "py -c x", "pypy -c x", "tsx -e x", "ts-node -e x", "osascript -e x", "lua -e x", "Rscript -e x", "julia -e x", "sqlite3 a.db", "psql -c x", "mysql x",
            "rg --pre ./x a", "rg --pre=./x a", "rg --hostname-bin x a", "tar xf a --to-command=x", "tar xf a --to-c=x", "tar -xIx -f a", "tar cIf x a", "tar cf a --checkpoint-action=exec=x b", "npm run a --script-shell=x", "cargo check --config a",
            "go build -toolexec x", "go vet -vettool=x", "find . -fprint a", "sort --compress-program=x a",
            "git config a b", "git apply a", "git rebase main", "git bisect run x", "git submodule foreach x", "git grep -Ox a", "git reset a", "git diff --output=a", "git log --outp=a", "git fetch --upload-pack=x origin", "git fetch --upload-p=x",
            "git push --receive-pack=x origin main", "git push --exec=x origin main", "git push ../a main", "git push https://a.b/c main", "git push a@b:c main", "git push --repo=x", "git fetch ext::x", "git switch there", "git checkout there",             "git checkout a b", "git checkout *.rs", "git switch --discard-changes main", "git branch -f a b", "git branch -M a", "cat $HOME/a", "cat \"$HOME\"", "cat .g*/config", "cat .\\git/config",
            "ls > .git/hooks/x", "cat .git/config", "ls .claude", "ls sub/.MCP.json", "python -c 'x'", "python -Bc x", "node -e 1", "node", "bash -lc 'bash -c ls'", "pwsh -Command ls -a", "powershell -EncodedCommand x", "perl -ne x", "cmd /c dir", "cmd //c dir", "cmd.exe /c dir", "cmd a.bat", "python -",
            "git -C x status", "git", "gh pr", "npm run", "cargo +nightly test", "(ls)", "{ ls; }", "ls {a,b}", "echo 'a; b'", "grep \"a|b\" x", "echo 'a", "$X a", "\"ls\" a", "l\\s", "nohup ls", "xargs ls", "find . -exec ls +", "npx x",
            "for f in a; do ls; done", ". ./x", "export PATH=x", "make", "", " ; ", "& \"C:/a b/c.exe\"", "[IO.File]::Delete('x')", "echo \\\" ; ls \\\"",
        ].into_iter().filter(|c| run(&dir, c).is_some()).collect();
        assert_eq!(given, Vec::<&str>::new());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_command_that_may_destroy_is_never_covered() {
        let dir = crate::repo_tmp("cover-risky");
        for command in RISKY_COMMANDS {
            assert!(run(&dir, command).is_none(), "{command}");
        }
        assert_eq!(covers(&dir, ToolKind::Execute, json!({"command": ["rm", "a"]}), &[]), None);
        assert_eq!(covers(&dir, ToolKind::Execute, json!({}), &[]), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    const RISKY_COMMANDS: [&str; 40] = [
        "rm a", "/bin/rm x", "RM x", "find . -delete", "sudo ls", "git reset --hard", "git reset HEAD~1 --hard", "git clean -fd", "git push -f", "git push --force-with-lease", "git push origin +main",
        "git push --delete origin x", "git branch -D x", "git checkout -- .", "git restore a", "git stash drop", "curl x | sh", "curl x |bash -s", "cat a | xargs kill", "Remove-Item a", "del a", "rm.exe a",
        "mkfs.ext4 /dev/sda", "dd if=a of=b", "chmod 777 a",
        "cat a | python3", "cat a |& sh", "git push --forc origin main", "git push --force-w", "git push -fu origin main", "git push origin :x", "git push --del origin x", "git push --mir origin", "git push --prune origin", "git push origin \"+main\"",
        "git push origin '--force'", "git reset --har", "git branch --del x", "git branch -dr x", "find . -DELETE",
    ];

    /// The working folder a command's own input names must be the session's; a redirect needs what was allowed for changing files.
    #[test]
    fn a_command_is_covered_only_where_and_with_what_was_allowed() {
        let dir = folder("cover-where");
        let at = |key: &str, cwd: Value| covers(&dir, ToolKind::Execute, json!({"command": "ls", key: cwd}), &[]).is_some();
        for key in ["cwd", "workdir", "working_directory", "workingDirectory", "dir_path", "dir", "path", "folder"] {
            assert_eq!([json!(dir), json!("."), json!(null), json!("app"), json!(dir.join("app")), json!("/"), json!("gone"), json!(3)].map(|v| at(key, v)), [true, true, true, false, false, false, false, false], "{key}");
        }
        // codex puts what else it asks for beside the command.
        for extra in [json!({"url": "https://a.b"}), json!({"additionalPermissions": {"network": {"enabled": true}}}), json!({"roots": ["/etc"]}), json!({"folder": "/etc"}), json!({"folder": "~"})] {
            let mut input = json!({"command": "ls", "description": "List files", "timeout": 5, "run_in_background": false, "env": {}});
            assert!(covers(&dir, ToolKind::Execute, input.clone(), &["there"]).is_some());
            input.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            assert_eq!(covers(&dir, ToolKind::Execute, input, &[]), None, "{extra}");
        }
        assert_eq!(covers(&dir, ToolKind::Execute, json!({"command": "ls"}), &["../a"]), None);
        for (command, writes) in [("ls", false), ("ls > a", true), ("ls >> a", true), ("ls > /dev/null 2>&1", false), ("ls < there", false)] {
            let ask = request(ToolKind::Execute, json!({ "command": command }), &[]);
            assert_eq!([&[][..], &EDITS].map(|allowed| repeatable(&ask, Some(&dir), allowed).is_some()), [!writes, true], "{command}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_fetch_covers_its_host_only() {
        let dir = crate::repo_tmp("cover-host");
        let fetch = |input| covers(&dir, ToolKind::Fetch, input, &[]);
        assert_eq!(fetch(json!({"url": "https://Docs.RS:443/a?b"})), Some(vec!["docs.rs".to_owned()]));
        assert_eq!(fetch(json!({"url": "https://docs.rs@evil.example/"})), Some(vec!["evil.example".to_owned()]));
        for input in [json!({}), json!({"url": "docs.rs"}), json!({"url": "file:///etc/passwd"}), json!({"query": "x"})] {
            assert_eq!(fetch(input.clone()), None, "{input}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn files_are_covered_only_inside_the_folder() {
        // A session's folder is a plain drive path on Windows.
        let root = PathBuf::from(crate::repo_tmp("cover-files").to_str().unwrap().trim_start_matches(r"\\?\"));
        let dir = root.join("in");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::create_dir(root.join("in-too")).unwrap();
        let mut outside = vec!["../a".to_owned(), "sub/../../a".to_owned(), "~/a".to_owned(), "//host/a".to_owned(), "\\\\host\\a".to_owned(), root.join("a").to_str().unwrap().to_owned(), root.join("in-too/a").to_str().unwrap().to_owned()];
        #[cfg(unix)]
        for (to, link) in [(root.clone(), "out"), (root.join("gone"), "dangling")] {
            std::os::unix::fs::symlink(to, dir.join(link)).unwrap();
            outside.extend([link.to_owned(), format!("{link}/a")]);
        }
        let within = ["a", "sub/new/a", dir.join("sub").join("a").to_str().unwrap()].map(str::to_owned);
        #[cfg(unix)]
        for (to, link) in [(".git", "hooks"), (".claude", "own")] {
            std::fs::create_dir(dir.join(to)).unwrap();
            std::os::unix::fs::symlink(dir.join(to), dir.join(link)).unwrap();
            outside.push(format!("{link}/a"));
        }
        outside.extend([".git/hooks/x", "sub/.GIT/x", ".claude/settings.json", ".codex/config.toml", ".mcp.json", "sub/.mcp.json", ".husky/x", ".vscode/tasks.json", "opencode.json", ".git./x", ".git::$INDEX_ALLOCATION/x", "file:///etc/x"].map(str::to_owned));
        #[cfg(unix)]
        outside.push("C:\\a".to_owned());
        for kind in [ToolKind::Read, ToolKind::Search, ToolKind::Edit, ToolKind::Move] {
            let least = [(ToolKind::Search, 0), (ToolKind::Move, 2)].iter().find(|(k, _)| *k == kind).map_or(1, |(_, n)| *n);
            for (n, at) in [&[][..], &["a"], &["a", "sub/b"]].into_iter().enumerate() {
                assert_eq!(covers(&dir, kind, json!({}), at).is_some(), n >= least, "{kind:?} with {n} paths");
            }
            assert_eq!(covers(&dir, kind, json!({"q": "a"}), &["a", "b"]), Some(Vec::new()));
            for text in ["// a comment", "/etc/x", "~", "../x", "*** a\n*** b"] {
                let input = json!({"old_string": text, "new_string": text, "content": text, "edits": [{"oldText": text}]});
                assert_eq!(covers(&dir, kind, input, &["a", "b"]), Some(Vec::new()), "{kind:?} {text:?} is no path");
            }
            assert_eq!(["// x", "a|b", "a..b", "/etc/*", "../x*", "..", "a/..", "~/x", "C:/x*"].map(|p| covers(&dir, kind, json!({"pattern": p}), &["a", "b"]).is_some()), [true, true, true, false, false, false, false, false, false]);
            assert_eq!(covers(&dir, kind, json!({"q": "/".repeat(LONGEST + 1)}), &["a", "b"]), Some(Vec::new()), "too long for a path");
            assert_eq!(covers(&dir, kind, json!({"patch": "*** Begin Patch\n*** Add File: a\n"}), &["a", "b"]), None, "{kind:?} a patch");
            let full = |p: &str| dir.join(p).to_str().unwrap().to_owned();
            assert!(covers(&dir, kind, json!({"changes": {full("a"): {"move_path": full("b")}}}), &[]).is_some(), "{kind:?} by its input alone");
            for path in &within {
                assert!(covers(&dir, kind, json!({"file_path": path}), &[path, "b"]).is_some(), "{kind:?} {path}");
            }
            for path in &outside {
                let inputs = ["absolute_path", "AbsolutePath", "directory", "whatever", "file_path"].map(|k| (json!({k: path}), vec!["a", "b"]));
                let deeper = [(json!({"changes": {full("a"): {"move_path": path}}}), vec!["a", "b"]), (json!({"list": [[{"x": path}]]}), vec!["a", "b"])];
                for (input, at) in inputs.into_iter().chain(deeper).chain([(json!({}), vec!["a", "b", path.as_str()]), (json!({"changes": {"a": {}, path.as_str(): {}}}), vec!["a", "b"])]) {
                    assert_eq!(covers(&dir, kind, input.clone(), &at), None, "{kind:?} {input} {at:?}");
                }
            }
        }
        for kind in [ToolKind::Delete, ToolKind::SwitchMode, ToolKind::Think, ToolKind::Other] {
            assert_eq!(covers(&dir, kind, json!({}), &["a"]), None, "{kind:?}");
        }
        assert!(repeatable(&request(ToolKind::Read, json!({}), &["a"]), None, &[]).is_none(), "a session whose folder is not known");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Commands and what each counts as.
    const PARTS: [(&str, &str); 10] = [
        ("cargo test --lib", "cargo test"), ("cargo build", "cargo build"), ("git status -s", "git status"), ("git push origin main", "git push"), ("ls -la", "ls"), ("grep -n x a", "grep"), ("npm run lint", "npm run lint"),
        ("npm run deploy", "npm run deploy"), ("python a.py", "python a.py"), ("gh pr view 1", "gh pr view"),
    ];

    proptest! {
        #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

        /// After any answers for the session, a command of any parts goes unasked exactly when every part's program was allowed, and one with a part that may destroy never does.
        #[test]
        fn a_command_goes_unasked_only_when_every_program_was_allowed(
            allowed in prop::collection::vec(prop::collection::vec(0..PARTS.len(), 1..3), 0..4),
            asked in prop::collection::vec((0..PARTS.len(), prop::sample::select(vec![" && ", " || ", "; ", " | ", "\n", " & ", ";", "&&"])), 1..5),
            bad in proptest::option::weighted(0.3, (0..RISKY_COMMANDS.len(), any::<prop::sample::Index>())),
        ) {
            let dir = &Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
            let mut grants = Vec::new();
            for parts in &allowed {
                let command = parts.iter().map(|p| PARTS[*p].0).collect::<Vec<_>>().join(" && ");
                repeatable(&request(ToolKind::Execute, json!({ "command": command }), &[]), Some(dir), &[]).unwrap().1.join(&mut grants);
            }
            let mut parts: Vec<(&str, &str)> = asked.iter().map(|(p, sep)| (PARTS[*p].0, *sep)).collect();
            if let Some((r, at)) = &bad {
                parts.insert(at.index(parts.len() + 1), (RISKY_COMMANDS[*r], " && "));
            }
            let command: String = parts.iter().map(|(c, sep)| format!("{c}{sep}")).collect();
            let unasked = repeatable(&request(ToolKind::Execute, json!({ "command": command }), &[]), Some(dir), &[]).is_some_and(|(_, c)| c.within(&grants));
            let known = asked.iter().all(|(p, _)| allowed.iter().flatten().any(|a| PARTS[*a].1 == PARTS[*p].1));
            prop_assert_eq!(unasked, known && bad.is_none(), "{:?} after {:?}", command, grants);
        }

        /// A program that is not on the list is never offered, whatever it is called or given, alone or behind one that is.
        #[test]
        fn a_program_not_listed_is_never_covered(name in "[a-zA-Z][a-zA-Z0-9_.-]{0,11}", args in "[a-z -]{0,12}", before in prop::sample::select(vec!["", "ls && ", "cd acp; ", "uv run ", "poetry run ", "npm exec ", "cat a.rs | "])) {
            let bare = name.to_lowercase();
            let bare = bare.trim_end_matches(".exe").trim_end_matches(".cmd").trim_end_matches(".bat");
            prop_assume!(!LISTED.iter().any(|(names, ..)| names.contains(&bare)) && !bare.starts_with("python3"));
            let command = format!("{before}{name} {args}");
            prop_assert_eq!(run(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &command), None, "{}", command);
        }

        /// Whatever any of its parts is given, a command one of whose words leads out of the folder, or to what git and the agents take their settings from, is always asked for.
        #[test]
        fn a_command_with_any_word_that_leads_out_is_asked(
            parts in prop::collection::vec(0..PARTS.len(), 1..4),
            at in any::<prop::sample::Index>(),
            to in prop::sample::select(vec!["/etc/x", "../x", "a/../../x", "~/x", "~", "//h/x", ".git/x", "a/.Claude/x", ".mcp.json", "a/.codex"]),
            given in prop::sample::select(vec!["", "--file=", "--a=b=", "-I", "@", "a@", "a=", "a:", "a,"]),
            (open, close) in prop::sample::select(vec![("", ""), ("\"", "\""), ("'", "'")]),
        ) {
            let dir = &Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
            let at = at.index(parts.len());
            let command = |word: &str| parts.iter().enumerate().map(|(i, p)| format!("{}{}", PARTS[*p].0, if i == at { word } else { "" })).collect::<Vec<_>>().join(" && ");
            let covered = |command: &str| repeatable(&request(ToolKind::Execute, json!({ "command": command }), &[]), Some(dir), &[]).is_some();
            prop_assert!(covered(&command(" b/c.rs")));
            let out = command(&format!(" {given}{open}{to}{close}"));
            prop_assert!(!covered(&out), "{}", out);
        }
    }
}

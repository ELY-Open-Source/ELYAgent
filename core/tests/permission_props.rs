//! I38: a command the Worker read-only rule approves, run as text by every shell found here or as arguments, reaches git with exactly its words (cmd drops `^` escapes outside double quotes) and writes nothing; shells run with a home folder of their own, so login shells read its profile, never the user's.
mod common;

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use agent_client_protocol::v1::schema::{
    PermissionOption, PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
};
use ely::acp::{Cmd, parse, worker_permission};
use proptest::prelude::*;
use proptest::test_runner::{Config, TestCaseError, TestRunner};
use serde_json::{Value, json};

use common::{STUB, workdir};

const SUBS: [&str; 6] = ["status", "diff", "log", "show", "blame", "commit"];
const OPTIONS: [&str; 16] = [
    "--no-ext-diff", "--no-textconv", "--stat", "--cached", "--oneline", "-s", "-sb", "--porcelain", "-w", "-p", "-5", "--all", "--output", "--output=x", "-o",
    "--no-index",
];
const ODD: [&str; 76] = [
    "{-..-}-output", "{--output}", "^-^-output", "^--output", "HEAD@{1}", "@{u}", "HEAD^{tree}", "~/x", "~", "/x", "//x", "C:/x", ":/fix", "@", "@x", "@-x",
    "-", "--", "1..5", "a..b", "HEAD~2", "HEAD^", "^main", "a:b", "x.md", ".", "..", "-x.md", "$(touch p)", "`touch p`", "%PATH%", "!x", "*", "a*", "?",
    "[a]", "a,b", "#x", "a=b", "x&y", "x|y", "x;y", "x>y", "'a'", "\"a\"", "a\\b", "%x", "--%", "a^b",
    "/ab", "/tmp/x", "//ab", "^/ab", "^~/x",
    "@HOME", "@PWD", "@true", "@PID", "@PSVersionTable", "_/x", "__/x", "_~/x", "^_/x", "_@/x", "@/x", "_-a/x", "-a/x", "a/b:/c", "a/:.", ".:/x", "..:/x",
    "./:.", "a:^/", "origin/main:src/a.rs", ".github/x", "./-x.md",
];
const WRAPPERS: [&str; 9] = [
    "bash", "sh", "zsh", "pwsh", "powershell", "/bin/bash", r#""C:\Program Files\Git\bin\bash.exe""#, r#""$(touch pwned)/bash""#, r#""%COMSPEC%""#,
];
const FLAGS: [&str; 3] = ["-c", "-lc", "-Command"];

/// A shell that runs command text the way agents hand it over.
struct Shell {
    name: &'static str,
    program: PathBuf,
    flags: &'static [&'static str],
}

/// The fake git, the PATH commands see, the shells found here and the home folder they run with.
struct Bench {
    root: PathBuf,
    git: PathBuf,
    path: std::ffi::OsString,
    shells: Vec<Shell>,
    home: PathBuf,
}

/// One thread's folder, where commands run, and the log its fake git writes.
struct Desk {
    dir: PathBuf,
    log: PathBuf,
}

const THREADS: usize = 8;

fn find(name: &str) -> Option<PathBuf> {
    let exe = if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() };
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(&exe)).find(|p| p.is_file())
}

/// cmd and Windows PowerShell, or sh and bash, are required; Git Bash (its MSYS bash, as the launcher in `bin` puts Git's own git first on PATH), zsh and pwsh run when found.
fn shells() -> Vec<Shell> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot")).join("System32");
        out.push(Shell { name: "cmd", program: system.join("cmd.exe"), flags: &["/d", "/c"] });
        out.push(Shell { name: "powershell", program: system.join("WindowsPowerShell").join("v1.0").join("powershell.exe"), flags: &["-NoProfile", "-NonInteractive", "-Command"] });
        let git = find("git").expect("git on PATH");
        if let Some(bash) = git.ancestors().map(|d| d.join("usr").join("bin").join("bash.exe")).find(|b| b.is_file()) {
            out.push(Shell { name: "git bash", program: bash, flags: &["-c"] });
        }
    }
    #[cfg(unix)]
    {
        out.push(Shell { name: "sh", program: PathBuf::from("/bin/sh"), flags: &["-c"] });
        out.push(Shell { name: "bash", program: find("bash").expect("bash on PATH"), flags: &["-c"] });
        if let Some(zsh) = find("zsh") {
            out.push(Shell { name: "zsh", program: zsh, flags: &["-c"] });
        }
    }
    if let Some(pwsh) = find("pwsh") {
        out.push(Shell { name: "pwsh", program: pwsh, flags: &["-NoProfile", "-NonInteractive", "-Command"] });
    }
    for s in &out {
        assert!(s.program.is_file(), "{} not at {}", s.name, s.program.display());
    }
    out
}

/// The bench: Git Bash's folder comes before System32 on PATH, so `bash` there is Git Bash and never WSL's; login shells read the home's profiles, which put the fake git first again.
fn bench(root: &Path) -> Bench {
    let bin = root.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let git = bin.join(if cfg!(windows) { "git.exe" } else { "git" });
    common::copy_exec(Path::new(STUB), &git);
    let shells = shells();
    let mut dirs = vec![bin.clone()];
    dirs.extend(shells.iter().filter(|s| s.name == "git bash").chain(shells.iter().filter(|s| s.name != "git bash")).filter_map(|s| s.program.parent().map(Path::to_owned)));
    dirs.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
    let path = std::env::join_paths(dirs).unwrap();
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let posix = if cfg!(windows) {
        let plain = bin.to_str().unwrap();
        let s = plain.strip_prefix(r"\\?\").unwrap_or(plain).replace('\\', "/");
        format!("/{}{}", s[..1].to_ascii_lowercase(), &s[2..])
    } else {
        bin.to_str().unwrap().to_owned()
    };
    for profile in [".profile", ".bash_profile", ".zprofile"] {
        fs::write(home.join(profile), format!("PATH='{posix}':\"$PATH\"; export PATH\n")).unwrap();
    }
    eprintln!("shells: {:?}", shells.iter().map(|s| s.name).collect::<Vec<_>>());
    Bench { root: root.to_owned(), git, path, shells, home }
}

fn desk(bench: &Bench, k: usize) -> Desk {
    let dir = bench.root.join(format!("work-{k}"));
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(dir.join("README.md"), "readme").unwrap();
    fs::write(dir.join("src").join("a.rs"), "fn main() {}").unwrap();
    Desk { dir, log: bench.root.join(format!("git-{k}.log")) }
}

/// What the rule answers a Worker for `input`; a Worker never gets AllowAlways.
fn allowed(input: &Value) -> bool {
    let fields = ToolCallUpdateFields::new().kind(ToolKind::Execute).raw_input(input.clone());
    let options = vec![
        PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
        PermissionOption::new("always", "Always", PermissionOptionKind::AllowAlways),
        PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
    ];
    match worker_permission(&RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), options)).outcome {
        RequestPermissionOutcome::Selected(s) => {
            let chosen = s.option_id.to_string();
            assert_ne!(chosen, "always", "a Worker got AllowAlways for {input}");
            chosen == "allow"
        }
        other => panic!("no option chosen for {input}: {other:?}"),
    }
}

/// Every file under `dir` with its bytes.
fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        for entry in fs::read_dir(&d).unwrap() {
            let path = entry.unwrap().path();
            match path.is_dir() {
                true => stack.push(path),
                false => drop(out.insert(path.strip_prefix(dir).unwrap().to_owned(), fs::read(&path).unwrap())),
            }
        }
    }
    out
}

/// Runs `cmd` in the bench folder and returns the argument lists git got; a program that does not exist gets none.
fn invoke(mut cmd: Command, bench: &Bench, desk: &Desk) -> Vec<Vec<String>> {
    match fs::remove_file(&desk.log) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => panic!("remove {}: {e}", desk.log.display()),
    }
    cmd.current_dir(&desk.dir).env("PATH", &bench.path).env("ELY_STUB_GIT_LOG", &desk.log).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd.env("HOME", &bench.home).env("USERPROFILE", &bench.home).env("APPDATA", bench.home.join("AppData").join("Roaming")).env("LOCALAPPDATA", bench.home.join("AppData").join("Local"));
    for name in ["ZDOTDIR", "BASH_ENV", "ENV", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"] {
        cmd.env_remove(name);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) if e.kind() == ErrorKind::NotFound => return Vec::new(),
        Err(e) => panic!("spawn {cmd:?}: {e}"),
    };
    let start = Instant::now();
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > Duration::from_secs(60) {
            child.kill().unwrap();
            panic!("{cmd:?} did not finish in 60 s");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    match fs::read_to_string(&desk.log) {
        Ok(text) => text.lines().map(|l| serde_json::from_str(l).unwrap()).collect(),
        Err(e) if e.kind() == ErrorKind::NotFound => Vec::new(),
        Err(e) => panic!("read {}: {e}", desk.log.display()),
    }
}

/// Runs `text` with `shell`, passing it as cmd and agents do.
fn in_shell(shell: &Shell, text: &str, bench: &Bench, desk: &Desk) -> Vec<Vec<String>> {
    let mut cmd = Command::new(&shell.program);
    cmd.args(shell.flags);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        match shell.name {
            "cmd" => drop(cmd.raw_arg(text)),
            _ => drop(cmd.arg(text)),
        }
    }
    #[cfg(unix)]
    cmd.arg(text);
    invoke(cmd, bench, desk)
}

/// Runs argument lists as given: `git` is the fake git, a known shell name is that shell, any other program as named.
fn as_argv(parts: &[String], bench: &Bench, desk: &Desk) -> Vec<Vec<String>> {
    let name = parts[0].rsplit(['/', '\\']).next().unwrap_or(&parts[0]).trim_end_matches(".exe").to_ascii_lowercase();
    let program = match name.as_str() {
        "git" => bench.git.clone(),
        _ => bench.shells.iter().find(|s| s.program.file_stem().is_some_and(|f| f.to_string_lossy().eq_ignore_ascii_case(&name))).map_or_else(|| PathBuf::from(&parts[0]), |s| s.program.clone()),
    };
    let mut cmd = Command::new(program);
    cmd.args(&parts[1..]);
    invoke(cmd, bench, desk)
}

/// Text as cmd passes it on: outside double quotes `^x` becomes `x` and a trailing `^` goes; inside them `^` stays.
fn cmd_unescape(text: &str) -> String {
    let (mut out, mut quoted, mut chars) = (String::new(), false, text.chars());
    while let Some(c) = chars.next() {
        quoted ^= c == '"';
        out.extend(if c == '^' && !quoted { chars.next() } else { Some(c) });
    }
    out
}

/// The arguments the fake git must get when `shell` runs an approved `input`, and whether `input` is wrapped in a shell, which may never reach the fake git (a shell missing here, Git's launcher with its own git, a flag the shell refuses).
fn expected(input: &Value, shell: &str) -> (Vec<String>, bool) {
    let mut passed = input.clone();
    let key = if passed.get("command").is_some() { "command" } else { "CommandLine" };
    if shell == "cmd"
        && let Some(Value::String(text)) = passed.get_mut(key)
    {
        *text = cmd_unescape(text);
    }
    let words = match parse(&passed).unwrap() {
        Cmd::Shell(text) => text.split_whitespace().skip(1).map(str::to_owned).collect(),
        Cmd::Argv(words) => words.into_iter().skip(1).collect(),
    };
    let first = match input.get("command").or_else(|| input.get("CommandLine")).unwrap() {
        Value::String(text) => text.split_whitespace().next().map(str::to_owned),
        Value::Array(parts) => parts[0].as_str().map(str::to_owned),
        other => panic!("unexpected command {other}"),
    };
    (words, first.as_deref() != Some("git"))
}

/// Runs an approved `input` in every shell (text) or as given (argument list); the number of git runs, or what went wrong.
fn check(input: &Value, bench: &Bench, desk: &Desk) -> Result<usize, String> {
    let before = files(&desk.dir);
    let command = input.get("command").or_else(|| input.get("CommandLine")).unwrap();
    let runs: Vec<(&str, Vec<Vec<String>>)> = match command {
        Value::String(text) => bench.shells.iter().map(|s| (s.name, in_shell(s, text, bench, desk))).collect(),
        Value::Array(parts) => vec![("argv", as_argv(&parts.iter().map(|p| p.as_str().unwrap().to_owned()).collect::<Vec<_>>(), bench, desk))],
        other => panic!("unexpected command {other}"),
    };
    let mut reached = 0;
    for (shell, calls) in runs {
        if files(&desk.dir) != before {
            return Err(format!("{shell} wrote files running {input}"));
        }
        let (want, wrapped) = expected(input, shell);
        if calls.len() > 1 || (calls.is_empty() && !wrapped) || calls.iter().any(|args| *args != want) {
            return Err(format!("{shell} ran {input} as git {calls:?}, want {want:?} once"));
        }
        for args in calls {
            reached += 1;
            let argv: Vec<String> = std::iter::once("git".to_owned()).chain(args).collect();
            if !allowed(&json!({"command": argv})) {
                return Err(format!("{shell} ran {input} as git {argv:?}"));
            }
        }
    }
    Ok(reached)
}

fn word() -> impl Strategy<Value = String> {
    prop_oneof![
        3 => prop::sample::select(OPTIONS.to_vec()).prop_map(str::to_owned),
        3 => "[A-Za-z0-9][A-Za-z0-9._/~^@:-]{0,5}",
        1 => "[._/~^@:-][A-Za-z0-9._/~^@:-]{1,5}",
        2 => prop::sample::select(ODD.to_vec()).prop_map(str::to_owned),
        1 => "[!-~]{1,4}",
    ]
}

fn git_words() -> impl Strategy<Value = Vec<String>> {
    let paths = prop::option::of(prop::collection::vec(word(), 0..3));
    (prop::sample::select(SUBS.to_vec()), prop::bool::weighted(0.85), prop::collection::vec(word(), 0..4), paths).prop_map(|(sub, helpers, opts, paths)| {
        let mut w = vec!["git".to_owned(), "--no-optional-locks".to_owned(), sub.to_owned()];
        if helpers {
            w.extend(["--no-ext-diff".to_owned(), "--no-textconv".to_owned()]);
        }
        w.extend(opts);
        if let Some(paths) = paths {
            w.push("--".to_owned());
            w.extend(paths);
        }
        w
    })
}

/// How a wrapper's script is written: in single or double quotes, bare, a quoted first word, quoted words then a bare one.
const SHAPES: [&str; 5] = ["single", "double", "bare", "first", "tail"];

fn script(shape: &str, words: &[String]) -> String {
    let (head, tail) = words.split_at(words.len() - 1);
    match shape {
        "single" => format!("'{}'", words.join(" ")),
        "double" => format!("\"{}\"", words.join(" ")),
        "bare" => words.join(" "),
        "first" => format!("'{}' {}", words[0], words[1..].join(" ")),
        _ => format!("'{}' {}", head.join(" "), tail[0]),
    }
}

/// The tool input an agent could send: text, an argument list, or either wrapped in a shell.
fn input() -> impl Strategy<Value = Value> {
    let wrapper = (prop::sample::select(WRAPPERS.to_vec()), prop::sample::select(FLAGS.to_vec()));
    prop_oneof![
        4 => git_words().prop_map(|w| json!({"command": w.join(" ")})),
        1 => git_words().prop_map(|w| json!({"CommandLine": w.join(" ")})),
        2 => git_words().prop_map(|w| json!({"command": w})),
        2 => (wrapper.clone(), git_words(), prop::sample::select(SHAPES.to_vec())).prop_map(|((shell, flag), w, shape)| json!({"command": format!("{shell} {flag} {}", script(shape, &w))})),
        1 => (wrapper.clone(), git_words()).prop_map(|((shell, flag), w)| json!({"command": [shell.trim_matches('"'), flag, w.join(" ")]})),
        1 => (wrapper.clone(), wrapper, git_words(), prop::sample::select(SHAPES.to_vec())).prop_map(|((outer, flag), (inner, inner_flag), w, shape)| json!({"command": [outer.trim_matches('"'), flag, format!("{inner} {inner_flag} {}", script(shape, &w))]})),
    ]
}

/// Every printable character other than letters and digits (those four stand for the rest) alone and next to a letter, every pair of the characters the rule allows, and the odd words and options above.
fn words() -> Vec<String> {
    let allowed = "._/~^@:-a";
    let chars = (b'!'..=b'~').map(char::from).filter(|c| !c.is_ascii_alphanumeric() || "aZ09".contains(*c));
    let mut out: Vec<String> = chars.flat_map(|c| [format!("{c}"), format!("{c}a"), format!("a{c}"), format!("a{c}a")]).collect();
    out.extend(allowed.chars().flat_map(|x| allowed.chars().map(move |y| format!("{x}{y}a"))));
    out.extend(ODD.iter().chain(&OPTIONS).map(|w| (*w).to_owned()));
    out
}

/// Runs `inputs` that the rule approves on THREADS threads, each in its own folder; panics with every violation.
fn sweep(bench: &Bench, inputs: &[Value]) -> (usize, usize) {
    let approved: Vec<&Value> = inputs.iter().filter(|i| allowed(i)).collect();
    let (reached, wrong) = (AtomicUsize::new(0), std::sync::Mutex::new(Vec::new()));
    std::thread::scope(|s| {
        for k in 0..THREADS {
            let (approved, reached, wrong) = (&approved, &reached, &wrong);
            s.spawn(move || {
                let desk = desk(bench, k);
                for input in approved.iter().skip(k).step_by(THREADS) {
                    match check(input, bench, &desk) {
                        Ok(n) => drop(reached.fetch_add(n, Ordering::Relaxed)),
                        Err(e) => wrong.lock().unwrap().push(e),
                    }
                }
            });
        }
    });
    let wrong = wrong.into_inner().unwrap();
    assert!(wrong.is_empty(), "{wrong:#?}");
    (approved.len(), reached.into_inner())
}

#[test]
fn i38_each_word_as_a_revision_or_path_and_each_wrapper_in_each_shell() {
    let root = workdir("permission-words");
    let bench = bench(&root);
    let skeleton = "git --no-optional-locks diff --no-ext-diff --no-textconv";
    let mut inputs: Vec<Value> = words().iter().flat_map(|w| [json!({"command": format!("{skeleton} {w}")}), json!({"command": format!("{skeleton} -- {w}")})]).collect();
    let words: Vec<String> = format!("{skeleton} HEAD").split(' ').map(str::to_owned).collect();
    for program in WRAPPERS.iter().chain(&["./bash", r"a\bash", r"C:\x\bash.exe", "-bash", "~/bash"]) {
        for flag in FLAGS {
            for shape in SHAPES {
                inputs.push(json!({"command": format!("{program} {flag} {}", script(shape, &words))}));
                inputs.push(json!({"command": ["bash", "-c", format!("{program} {flag} {}", script(shape, &words))]}));
            }
            inputs.push(json!({"command": [program.trim_matches('"'), flag, words.join(" ")]}));
        }
    }
    let (approved, reached) = sweep(&bench, &inputs);
    let desk = desk(&bench, THREADS);
    let evidence: Vec<(Value, usize)> = ["-c", "-lc"]
        .iter()
        .flat_map(|flag| [json!({"command": format!("bash {flag} '{skeleton} HEAD'")}), json!({"command": ["bash", flag, format!("{skeleton} HEAD")]}), json!({"command": ["bash", "-c", format!("bash {flag} '{skeleton} HEAD'")]})])
        .map(|input| {
            let n = check(&input, &bench, &desk).unwrap();
            (input, n)
        })
        .collect();
    fs::remove_dir_all(&root).unwrap();
    eprintln!("inputs {}, approved {approved}, git runs {reached}, bash runs {evidence:?}", inputs.len());
    assert!(approved >= 100 && reached >= 100, "too few approved words reached git: approved {approved}, git runs {reached}");
    assert!(evidence.iter().all(|(_, n)| *n >= 1), "a bash wrapper, login or not, reaches the fake git: {evidence:?}");
}

/// I38: every word of up to 4 letters, digits and characters the rule allows that the rule approves reaches git unchanged (cmd drops `^` escapes) from each shell, a batch per run, and nothing is written.
#[test]
fn i38_every_short_approved_word_reaches_git_whole_from_each_shell() {
    let root = workdir("permission-short");
    let bench = bench(&root);
    let desk = desk(&bench, 0);
    let skeleton = "git --no-optional-locks diff --no-ext-diff --no-textconv";
    let (mut words, mut all) = (vec![String::new()], Vec::new());
    for _ in 0..4 {
        words = words.iter().flat_map(|w| "a0._/~^@:-".chars().map(move |c| format!("{w}{c}"))).collect();
        all.extend(words.iter().cloned());
    }
    let approved: Vec<String> = all.into_iter().filter(|w| allowed(&json!({"command": format!("{skeleton} {w}")}))).collect();
    let mut wrong = Vec::new();
    for batch in approved.chunks(1000) {
        let text = format!("{skeleton} {}", batch.join(" "));
        for shell in &bench.shells {
            let before = files(&desk.dir);
            let calls = in_shell(shell, &text, &bench, &desk);
            let (want, _) = expected(&json!({"command": text}), shell.name);
            let got = calls.first().map_or(&[][..], |c| &c[..]);
            let argv: Vec<String> = std::iter::once("git".to_owned()).chain(got.iter().cloned()).collect();
            let wrote = files(&desk.dir) != before;
            if calls.len() != 1 || got != want || wrote || !allowed(&json!({"command": argv})) {
                let odd: Vec<(&String, &String)> = want.iter().zip(got).filter(|(w, g)| w != g).take(8).collect();
                wrong.push(format!("{}: {} words, git runs {}, arguments {}, rewritten {odd:?}, wrote files {wrote}", shell.name, batch.len(), calls.len(), got.len()));
            }
        }
    }
    fs::remove_dir_all(&root).unwrap();
    eprintln!("approved {} of 11110 words", approved.len());
    assert!(wrong.is_empty() && approved.len() > 4000, "{} approved: {wrong:#?}", approved.len());
}

#[test]
fn i38_cmd_keeps_a_caret_inside_quotes() {
    let root = workdir("permission-caret");
    let bench = bench(&root);
    let desk = desk(&bench, 0);
    let input = json!({"command": "pwsh -c \"git --no-optional-locks diff --no-ext-diff --no-textconv a^@\""});
    let ran = allowed(&input).then(|| check(&input, &bench, &desk));
    fs::remove_dir_all(&root).unwrap();
    assert!(matches!(ran, Some(Ok(_))), "{ran:?}");
    assert_eq!(cmd_unescape("git a^b \"c^d\" ^"), "git ab \"c^d\" ");
}

#[test]
fn i38_approved_commands_reach_git_only_with_approved_arguments_and_write_nothing() {
    let root = workdir("permission-props");
    let bench = bench(&root);
    let desk = desk(&bench, 0);
    let (approved, reached) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let config = Config { cases: 48, failure_persistence: None, max_shrink_iters: 16, ..Config::default() };
    let result = TestRunner::new(config).run(&input().prop_filter("approved by the rule", allowed), |input| {
        approved.fetch_add(1, Ordering::Relaxed);
        let n = check(&input, &bench, &desk).map_err(TestCaseError::fail)?;
        reached.fetch_add(n, Ordering::Relaxed);
        Ok(())
    });
    fs::remove_dir_all(&root).unwrap();
    if let Err(e) = result {
        panic!("{e}");
    }
    let (approved, reached) = (approved.into_inner(), reached.into_inner());
    eprintln!("approved {approved}, git runs {reached}");
    assert!(reached >= 16, "too few approved commands reached git: approved {approved}, git runs {reached}");
}

fn option_kind() -> impl Strategy<Value = PermissionOptionKind> {
    prop::sample::select(vec![PermissionOptionKind::AllowOnce, PermissionOptionKind::AllowAlways, PermissionOptionKind::RejectOnce, PermissionOptionKind::RejectAlways])
}

fn tool_kind() -> impl Strategy<Value = Option<ToolKind>> {
    use ToolKind::*;
    prop::option::of(prop::sample::select(vec![Read, Edit, Delete, Move, Search, Execute, Think, Fetch, SwitchMode, Other]))
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2048, failure_persistence: None, ..ProptestConfig::default() })]

    /// I38: whatever options an agent offers and in whatever order, a Worker gets the first AllowOnce for reads, searches and approved git commands, else the first RejectOnce, else the first RejectAlways, else Cancelled; never AllowAlways.
    #[test]
    fn i38_workers_pick_allow_once_or_a_reject_and_never_allow_always(kinds in prop::collection::vec(option_kind(), 0..6), kind in tool_kind(), git in prop::option::of(prop::bool::ANY)) {
        let options: Vec<PermissionOption> = kinds.iter().enumerate().map(|(n, k)| PermissionOption::new(format!("o{n}"), format!("Option {n}"), *k)).collect();
        let mut fields = ToolCallUpdateFields::new();
        if let Some(kind) = kind {
            fields = fields.kind(kind);
        }
        if let Some(approved) = git {
            fields = fields.raw_input(json!({"command": if approved { "git --no-optional-locks status -sb" } else { "git push origin main" }}));
        }
        let read_only = matches!(kind, Some(ToolKind::Read | ToolKind::Search)) || (kind == Some(ToolKind::Execute) && git == Some(true));
        let wants: &[PermissionOptionKind] = if read_only { &[PermissionOptionKind::AllowOnce] } else { &[PermissionOptionKind::RejectOnce, PermissionOptionKind::RejectAlways] };
        let want = wants.iter().find_map(|w| kinds.iter().position(|k| k == w)).map(|n| format!("o{n}"));
        let got = match worker_permission(&RequestPermissionRequest::new("s", ToolCallUpdate::new("t", fields), options)).outcome {
            RequestPermissionOutcome::Selected(s) => Some(s.option_id.to_string()),
            RequestPermissionOutcome::Cancelled => None,
            other => panic!("unexpected outcome {other:?}"),
        };
        prop_assert_eq!(got, want);
    }
}

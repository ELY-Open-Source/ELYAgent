//! I71 over every host: the phone library's build script against the NDKs and Pythons a machine has, and the remote helper against known, unknown and changed hosts, with stub tools.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn repo() -> PathBuf {
    fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap()
}

/// The first of `names` on this machine's PATH.
fn tool(names: &[&str]) -> PathBuf {
    let path = std::env::var_os("PATH").unwrap();
    names.iter().find_map(|n| which::which_in(n, Some(&path), ".").ok()).unwrap_or_else(|| panic!("none of {names:?} on PATH"))
}

/// Runs `scripts/build-libtailscale.sh android` on a host with these NDK versions installed and only this Python: whether it succeeded, stderr, and the stub compiler and Python calls.
#[cfg(unix)]
fn build(case: usize, ndks: &[&str], python: Option<&str>, home: bool) -> (bool, String, String) {
    let root = common::workdir(&format!("script-ndk-{case}"));
    let (bin, sdk, log) = (root.join("bin"), root.join("sdk"), root.join("log"));
    for d in [&bin, &sdk, &root.join("scripts"), &root.join(".tmp/libtailscale"), &root.join("app/ext/ely-tailscale/go"), &root.join("given/toolchains")] {
        fs::create_dir_all(d).unwrap();
    }
    for f in ["ely_bridge.go", "ely_android.go"] {
        fs::write(root.join("app/ext/ely-tailscale/go").join(f), "").unwrap();
    }
    for v in ndks {
        fs::create_dir_all(sdk.join("ndk").join(v)).unwrap();
    }
    for name in ["bash", "cat", "cp", "dirname", "ls", "mkdir", "rm", "sort", "tail", "touch"] {
        std::os::unix::fs::symlink(tool(&[name]), bin.join(name)).unwrap();
    }
    common::write_exec(&bin.join("git"), "#!/bin/sh\n");
    common::write_exec(&bin.join("go"), "#!/bin/sh\necho \"cc $CC\" >> \"$STUB_LOG\"\nwhile [ $# -gt 1 ]; do [ \"$1\" = -o ] && touch \"$2\"; shift; done\n");
    if let Some(name) = python {
        common::write_exec(&bin.join(name), &format!("#!/bin/sh\necho \"python {name}\" >> \"$STUB_LOG\"\nexec '{}' \"$@\"\n", tool(&["python3", "python"]).display()));
    }
    fs::write(&log, "").unwrap();
    common::copy_exec(&repo().join("scripts/build-libtailscale.sh"), &root.join("scripts/build-libtailscale.sh"));
    let mut run = Command::new(bin.join("bash"));
    run.arg(root.join("scripts/build-libtailscale.sh")).arg("android").env_clear().env("PATH", &bin).env("HOME", &root).env("ANDROID_HOME", &sdk).env("STUB_LOG", &log);
    if home {
        run.env("ANDROID_NDK_HOME", root.join("given"));
    }
    let out = run.output().unwrap();
    let calls = fs::read_to_string(&log).unwrap().replace(&format!("{}/", root.display()), "");
    let made = root.join("app/ext/ely-tailscale/prebuilt/android/libtailscale.aar").exists();
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(out.status.success(), made, "{calls}");
    (made, String::from_utf8_lossy(&out.stderr).into_owned(), calls)
}

/// I71 (B012, B013), exhaustive over the sets of 4 installed NDKs × ANDROID_NDK_HOME and over the Pythons: the library is built with the given NDK, else the newest installed, else the script fails saying so, and packed by python3 or python, whichever there is.
#[cfg(unix)]
#[test]
fn i71_the_phone_library_builds_with_the_newest_ndk_and_either_python() {
    let versions = ["9.0.1", "27.0.12077973", "28.1.9", "28.1.13356709"];
    let mut case = 0;
    for set in 0..1usize << versions.len() {
        let ndks: Vec<&str> = versions.iter().enumerate().filter(|(i, _)| set >> i & 1 == 1).map(|(_, v)| *v).collect();
        for home in [false, true] {
            case += 1;
            let (ok, stderr, calls) = build(case, &ndks, Some("python3"), home);
            let at = match (home, ndks.last()) {
                (true, _) => "given".to_owned(),
                (_, Some(newest)) => format!("sdk/ndk/{newest}"),
                _ => {
                    assert!(!ok && stderr.contains("Android NDK not found"), "no NDK: {stderr:?}");
                    continue;
                }
            };
            assert!(ok, "{ndks:?}: {stderr}");
            let compilers: Vec<&str> = calls.lines().filter_map(|l| l.strip_prefix("cc ")).collect();
            assert!(compilers.len() == 3 && compilers.iter().all(|c| c.starts_with(&format!("{at}/toolchains/"))), "{ndks:?}, given {home}: {calls}");
        }
    }
    for python in [Some("python3"), Some("python"), None] {
        case += 1;
        let (ok, stderr, calls) = build(case, &versions, python, false);
        assert_eq!(ok, python.is_some(), "{python:?}: {stderr}");
        assert!(python.is_none_or(|p| calls.contains(&format!("python {p}"))), "{calls}");
    }
}

/// A stand-in for paramiko: an unknown host passes only under a policy that lets it, a changed key never does, and what reaches the host is logged.
const PARAMIKO: &str = r#"
import os
def note(line):
    with open(os.environ["FAKE_LOG"], "a") as f: f.write(line + "\n")
class SSHException(Exception): pass
class RejectPolicy: pass
class WarningPolicy: pass
class AutoAddPolicy: pass
class Channel:
    data = [b"out", b""]
    def set_combine_stderr(self, on): pass
    def exec_command(self, cmd): note("exec " + cmd)
    def recv(self, n): return self.data.pop(0)
    def recv_exit_status(self): return int(os.environ["FAKE_EXIT"])
class Files:
    def put(self, a, b): note(f"put {a} {b}")
    def get(self, a, b): note(f"get {a} {b}")
class SSHClient:
    policy, keys = RejectPolicy(), False
    def load_system_host_keys(self): self.keys = True
    def set_missing_host_key_policy(self, policy): self.policy = policy() if isinstance(policy, type) else policy
    def connect(self, host, port, username, password, **more):
        kind = os.environ["FAKE_HOST"]
        known = self.keys and kind == "known"
        if kind == "changed" or not known and isinstance(self.policy, RejectPolicy): raise SSHException("host key")
        note("password " + password)
    def get_transport(self): return self
    def open_session(self): return Channel()
    def open_sftp(self): return Files()
"#;

/// I71 (B016, B017), exhaustive over the kind of host × operation × exit code: the password goes only to a host whose key is known, each step leaves its log line, and a command's exit code is the helper's.
#[test]
fn i71_the_remote_helper_trusts_only_known_hosts_and_logs_each_step() {
    let root = common::workdir("script-remote");
    fs::write(root.join("paramiko.py"), PARAMIKO).unwrap();
    let ops: [(&[&str], [&str; 2]); 3] = [(&["exec", "it's me"], ["exec it's me", "exit"]), (&["put", "a", "b"], ["put a -> b", "put done"]), (&["get", "a", "b"], ["get a -> b", "get done"])];
    for host in ["known", "unknown", "changed"] {
        for (args, steps) in ops {
            for code in [0, 7] {
                let log = root.join("log");
                fs::write(&log, "").unwrap();
                let out = Command::new(tool(&["python3", "python"]))
                    .arg(repo().join("scripts/remote.py"))
                    .arg("mac")
                    .args(args)
                    .envs([("ELY_REMOTE_HOST", "gate"), ("ELY_REMOTE_USER", "u"), ("ELY_REMOTE_PORT_MAC", "22"), ("ELY_REMOTE_PASS", "hunter2"), ("FAKE_HOST", host), ("PYTHONDONTWRITEBYTECODE", "1")])
                    .env("PYTHONPATH", &root)
                    .env("FAKE_LOG", &log)
                    .env("FAKE_EXIT", code.to_string())
                    .output()
                    .unwrap();
                let (reached, stderr) = (fs::read_to_string(&log).unwrap(), String::from_utf8_lossy(&out.stderr).into_owned());
                let case = format!("{host} host, {args:?}, exit {code}: {stderr}{reached}");
                assert!(stderr.contains("connect mac gate:22") && !stderr.contains("hunter2"), "{case}");
                if host != "known" {
                    assert!(!out.status.success() && reached.is_empty(), "{case}");
                    continue;
                }
                assert!(reached.starts_with("password hunter2") && reached.lines().count() == 2, "{case}");
                assert_eq!(out.status.code(), Some(if args[0] == "exec" { code } else { 0 }), "{case}");
                let last = if args[0] == "exec" { format!("exit {code}") } else { steps[1].to_owned() };
                let at: Vec<Option<usize>> = ["connected mac", steps[0], &last].iter().map(|s| stderr.find(s)).collect();
                assert!(at.iter().all(Option::is_some) && at.is_sorted(), "{case}");
            }
        }
    }
    fs::remove_dir_all(&root).unwrap();
}

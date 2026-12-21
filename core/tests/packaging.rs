//! I71: release packaging, by dry runs of the shipped scripts with stub tools and by reading the files they ship.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::workdir;

fn repo() -> PathBuf {
    fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap()
}

fn read(rel: &str) -> String {
    fs::read_to_string(repo().join(rel)).unwrap()
}

fn yaml(rel: &str) -> serde_json::Value {
    serde_saphyr::from_str(&read(rel)).unwrap()
}

/// The lines a job runs, its steps' `run` scripts in order.
fn job_lines(job: &serde_json::Value) -> Vec<String> {
    let steps = job["steps"].as_array().unwrap();
    steps.iter().filter_map(|s| s["run"].as_str()).flat_map(|r| r.lines().map(str::to_owned).collect::<Vec<_>>()).collect()
}

/// The line calls a command named `nsh`.
fn calls_nsh(line: &str) -> bool {
    line.split(|c: char| c.is_whitespace() || "();&|`".contains(c)).any(|w| w == "nsh")
}

/// T156: no release job leaves the checkout's GitHub token in the repository's git config.
#[test]
fn every_release_checkout_drops_its_credentials() {
    let flow = yaml(".github/workflows/release.yml");
    let mut checkouts = 0;
    for (name, job) in flow["jobs"].as_object().unwrap() {
        for step in job["steps"].as_array().unwrap().iter().filter(|s| s["uses"].as_str().is_some_and(|u| u.starts_with("actions/checkout@"))) {
            checkouts += 1;
            assert_eq!(step["with"]["persist-credentials"], serde_json::Value::Bool(false), "job {name} keeps its checkout credentials");
        }
    }
    assert_eq!(checkouts, 5);
}

#[test]
fn every_release_job_runs_nsh_only_after_the_pinned_download() {
    let flow = yaml(".github/workflows/release.yml");
    let jobs = flow["jobs"].as_object().unwrap();
    let mut using = Vec::new();
    for (name, job) in jobs {
        let lines = job_lines(job);
        let pinned = lines.iter().position(|l| l.contains("\"$(bash packaging/nsh.sh)\""));
        let first = lines.iter().position(|l| calls_nsh(l) || l.contains("package.sh") || l.contains("package.ps1"));
        if let Some(first) = first {
            using.push(name.clone());
            let pinned = pinned.unwrap_or_else(|| panic!("job {name} builds without packaging/nsh.sh"));
            assert!(pinned < first, "job {name} calls nsh or a packaging script before packaging/nsh.sh");
            assert!(lines[pinned + 1].trim() == "export PATH=\"$nsh_bin:$PATH\"", "job {name} does not put the pinned nsh first on PATH");
        }
    }
    using.sort();
    assert_eq!(using, ["ios", "linux", "macos", "manifest", "windows"]);
    let script = read("packaging/nsh.sh");
    let version = script.lines().find_map(|l| l.strip_prefix("version=\"v")).and_then(|v| v.strip_suffix('"')).unwrap();
    let wanted: serde_json::Value = serde_json::from_str(&read("app/nsh.json")).unwrap();
    let (major, minor) = version.split_once('.').map(|(a, b)| (a, b.split('.').next().unwrap())).unwrap();
    assert_eq!(wanted["nsh"], format!(">={major}.{minor}, <{major}.{}", minor.parse::<u32>().unwrap() + 1), "nsh.sh pins {version}");
    assert!(script.contains("curl -fsSL \"$url.sha256\"") && script.contains("sha256sum -c") && script.contains("shasum -a 256 -c"));
}

/// Stub `uname` and `curl` for `packaging/nsh.sh`: curl copies `$STUB_ASSET`, writes the right or a wrong checksum, or fails, as `$STUB_MODE` says.
#[cfg(unix)]
fn nsh_stubs(bin: &Path) {
    common::write_exec(&bin.join("uname"), "#!/bin/sh\ncase \"$1\" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n");
    common::write_exec(
        &bin.join("curl"),
        r#"#!/bin/sh
url="$2"; out="$4"
case "$url" in
  *.sha256)
    [ "$STUB_MODE" = sum-fails ] && exit 22
    name="${out##*/}"; name="${name%.sha256}"
    if [ "$STUB_MODE" = wrong ]; then echo "0000000000000000000000000000000000000000000000000000000000000000  $name" > "$out"
    else (cd "${out%/*}" && { sha256sum "$name" 2>/dev/null || shasum -a 256 "$name"; } > "$out"); fi ;;
  *) [ "$STUB_MODE" = asset-fails ] && exit 22; cp "$STUB_ASSET" "$out" ;;
esac
"#,
    );
}

/// I71: `packaging/nsh.sh` installs NSH only when the download matches the published checksum; a mismatch or a failed download stops before anything is unpacked.
#[cfg(unix)]
#[test]
fn nsh_sh_unpacks_only_a_download_matching_its_checksum() {
    let root = workdir("packaging-nsh");
    let (bin, pkg, src) = (root.join("bin"), root.join("packaging"), root.join("src"));
    for d in [&bin, &pkg, &src.join("nsh").join("bin")] {
        fs::create_dir_all(d).unwrap();
    }
    common::copy_exec(&repo().join("packaging/nsh.sh"), &pkg.join("nsh.sh"));
    common::write_exec(&src.join("nsh").join("bin").join("nsh"), "#!/bin/sh\necho nsh 0.10.1\n");
    let asset = root.join("asset.tar.gz");
    assert!(Command::new("tar").arg("-czf").arg(&asset).arg("-C").arg(&src).arg("nsh").status().unwrap().success());
    nsh_stubs(&bin);
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let mut seen = Vec::new();
    for mode in ["right", "wrong", "asset-fails", "sum-fails"] {
        let out = Command::new("bash").arg(pkg.join("nsh.sh")).env("PATH", &path).env("STUB_MODE", mode).env("STUB_ASSET", &asset).output().unwrap();
        let unpacked = root.join(".tmp/nsh/nsh/bin/nsh").exists();
        seen.push((mode, out.status.success(), String::from_utf8_lossy(&out.stdout).trim().to_owned(), unpacked));
    }
    fs::remove_dir_all(&root).unwrap();
    let bin_dir = root.join(".tmp/nsh/nsh/bin").display().to_string();
    assert_eq!(seen, [("right", true, bin_dir, true), ("wrong", false, String::new(), false), ("asset-fails", false, String::new(), false), ("sum-fails", false, String::new(), false)]);
}

/// I71: the manifest job (on the Linux runner, whose bash expands an empty array under `set -u`) runs after the three desktop jobs only, signs what the release holds, links the APK only when it is on the release, and removes the key file.
#[cfg(target_os = "linux")]
#[test]
fn the_manifest_job_links_the_apk_only_when_the_release_has_it() {
    let flow = yaml(".github/workflows/release.yml");
    assert_eq!(flow["jobs"]["manifest"]["needs"], serde_json::json!(["macos", "windows", "linux"]));
    let script = job_lines(&flow["jobs"]["manifest"]).join("\n");
    let mut seen = Vec::new();
    for listed in [true, false] {
        let root = workdir(if listed { "packaging-manifest-apk" } else { "packaging-manifest-none" });
        let (bin, log) = (root.join("bin"), root.join("log"));
        fs::create_dir_all(root.join("packaging")).unwrap();
        fs::create_dir_all(root.join("packaging/notes")).unwrap();
        fs::create_dir_all(&bin).unwrap();
        common::write_exec(&root.join("packaging/nsh.sh"), &format!("#!/bin/sh\necho {}\n", bin.display()));
        common::write_exec(
            &bin.join("gh"),
            r#"#!/bin/sh
echo "gh $*" >> "$STUB_LOG"
case "$1 $2" in
  "release download") dir="$9"; touch "$dir/Ely-1.2.3-windows-x86_64.zip" "$dir/Ely-1.2.3-macos-aarch64.tar.gz" ;;
  "release view") echo Ely-1.2.3-windows-x86_64.zip; [ -n "$STUB_APK" ] && echo Ely-1.2.3-android.apk; true ;;
esac
"#,
        );
        common::write_exec(&bin.join("nsh"), "#!/bin/bash\nk=; p=; for a in \"$@\"; do [ \"$p\" = --key ] && k=\"$a\"; p=\"$a\"; done\necho \"nsh $* key=$(cat \"$k\")\" >> \"$STUB_LOG\"\n");
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let mut run = Command::new("bash");
        run.arg("-c").arg(&script).current_dir(&root).env("PATH", &path).env("HOME", &root).env("STUB_LOG", &log);
        run.env("RELEASE_TAG", "v1.2.3").env("NSH_UPDATE_KEY", "secret").env("GITHUB_REPOSITORY", "o/r");
        if listed {
            run.env("STUB_APK", "1");
        }
        let out = run.output().unwrap();
        let logged = fs::read_to_string(&log).unwrap_or_default();
        let key_left = root.join(".tmp/manifest/update.secret").exists();
        fs::remove_dir_all(&root).unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let signed = logged.lines().find(|l| l.starts_with("nsh update-manifest")).unwrap().to_owned();
        seen.push((signed.contains("Ely-1.2.3-windows-x86_64.zip") && signed.contains("Ely-1.2.3-macos-aarch64.tar.gz"), signed.contains("key=secret"), signed.contains("--link android=https://github.com/o/r/releases/download/v1.2.3/Ely-1.2.3-android.apk"), key_left));
        assert!(logged.lines().last().unwrap().starts_with("gh release upload v1.2.3"), "{logged}");
    }
    assert_eq!(seen, [(true, true, true, false), (true, true, false, false)]);
}

/// Stub `security`, `nsh` and `uuidgen` for `packaging/ios/package.sh`; `$STUB_FAIL` names the step that fails.
#[cfg(unix)]
fn ios_stubs(bin: &Path) {
    common::write_exec(
        &bin.join("security"),
        r#"#!/bin/bash
printf '%s\n' "$*" >> "$STUB_LOG"
step="$1"
if [ "$1" = list-keychains ] && [ "$4" = -s ]; then
  case "$5" in *signing.keychain-db) step=list-keychains-set ;; *) step=restore ;; esac
fi
[ "$STUB_FAIL" = "$step" ] && exit 1
case "$1" in
  list-keychains) [ "$4" = -s ] || while IFS= read -r k; do echo "    \"$k\""; done <<<"$STUB_LIST" ;;
  create-keychain) touch "${!#}" ;;
  find-identity) [ "$STUB_FAIL" = identity ] || echo '  1) ABC "Apple Distribution: Test (T)"' ;;
esac
exit 0
"#,
    );
    common::write_exec(&bin.join("uuidgen"), "#!/bin/sh\necho pw\n");
    common::write_exec(
        &bin.join("nsh"),
        "#!/bin/bash\n[ \"$STUB_FAIL\" = nsh ] && exit 1\nwhile [ $# -gt 0 ]; do [ \"$1\" = -o ] && { mkdir -p \"$2\"; touch \"$2/Ely.ipa\"; }; shift; done\n",
    );
}

/// I71: the iOS packaging restores the keychain search list it read before changing any keychain and removes its work, whichever step fails; a failed restore fails the job.
#[cfg(unix)]
#[test]
fn ios_packaging_restores_the_keychain_list_whichever_step_fails() {
    let steps = ["none", "create-keychain", "set-keychain-settings", "unlock-keychain", "import", "set-key-partition-list", "list-keychains-set", "identity", "nsh", "restore"];
    let lists = ["/Users/t/Library/Keychains/login.keychain-db", "/Users/t/Library/Keychains/login.keychain-db\n/Users/t/my keys/extra.keychain-db"];
    for (n, list) in lists.iter().enumerate() {
        for fail in steps {
            let root = workdir(&format!("packaging-ios-{n}-{fail}"));
            let (bin, signing, log) = (root.join("bin"), root.join("signing"), root.join("log"));
            for d in [&bin, &signing, &root.join("packaging/ios"), &root.join("app/ext/ely-tailscale/prebuilt/ios")] {
                fs::create_dir_all(d).unwrap();
            }
            for f in ["dist.key", "dist.cer", "ely-appstore.mobileprovision", "app/ext/ely-tailscale/prebuilt/ios/libtailscale.a"] {
                fs::write(if f.contains('/') { root.join(f) } else { signing.join(f) }, "").unwrap();
            }
            common::copy_exec(&repo().join("packaging/ios/package.sh"), &root.join("packaging/ios/package.sh"));
            ios_stubs(&bin);
            let out = Command::new("bash")
                .arg(root.join("packaging/ios/package.sh"))
                .arg("1.2.3")
                .env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()))
                .env("ELY_IOS_SIGNING", &signing)
                .env("ELY_IOS_BUILD", "7")
                .env("ELY_IOS_UPLOAD", "0")
                .env("STUB_LOG", &log)
                .env("STUB_LIST", list)
                .env("STUB_FAIL", fail)
                .output()
                .unwrap();
            let logged: Vec<String> = fs::read_to_string(&log).unwrap().lines().map(str::to_owned).collect();
            let left: Vec<_> = fs::read_dir(root.join(".tmp")).unwrap().map(|e| e.unwrap().file_name()).collect();
            fs::remove_dir_all(&root).unwrap();
            let case = format!("list {n}, failing {fail}: {logged:?}\n{}", String::from_utf8_lossy(&out.stderr));
            assert_eq!(out.status.success(), fail == "none", "{case}");
            assert_eq!(logged[0], "list-keychains -d user", "{case}");
            let restore = format!("list-keychains -d user -s {}", list.replace('\n', " "));
            assert_eq!(logged.iter().rfind(|l| l.starts_with("list-keychains")), Some(&restore), "{case}");
            assert_eq!(logged.iter().any(|l| l.starts_with("delete-keychain")), fail != "create-keychain", "{case}");
            assert!(left.is_empty(), "work left in .tmp: {left:?}; {case}");
        }
    }
}

/// I71: the installer's stop command ends Ely, Core and tailnet running inside the install folder only, and waits for them.
#[cfg(windows)]
#[test]
fn the_installer_stops_only_processes_inside_its_folder() {
    use std::process::Stdio;
    let nsis = read("packaging/windows/stop.nsh");
    let command = nsis.split('`').nth(1).unwrap().replace("$$", "$");
    let inner = command.split_once("-Command \"").unwrap().1.strip_suffix('"').unwrap().to_owned();
    for (before, after) in [("${If} $0 != 0", "MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL \"${STOP_FAILED}\" /SD IDCANCEL IDRETRY retry"), ("/SD IDCANCEL IDRETRY retry", "SetErrorLevel 3"), ("SetErrorLevel 3", "Abort")] {
        let (b, a) = (nsis.find(before).unwrap(), nsis.find(after).unwrap());
        assert!(b < a, "{before} before {after}");
    }
    assert!(inner.starts_with("$ErrorActionPreference = 'Stop';") && inner.contains("exit 2"));
    let root = workdir("packaging-stop");
    let install = PathBuf::from(root.join("Ely").display().to_string().trim_start_matches(r"\\?\"));
    let places = [(install.join("Ely.exe"), true), (install.join("core").join("ely.exe"), true), (install.join("core").join("ely-tailnet.exe"), true), (install.join("other.exe"), false), (root.join("Ely2").join("Ely.exe"), false)];
    let mut running = Vec::new();
    for (exe, _) in &places {
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        common::copy_exec(Path::new(common::STUB), exe);
        running.push(Command::new(exe).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
    }
    let out = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", &inner]).env("ELY_STOP_DIR", &install).output().unwrap();
    let mut gone = Vec::new();
    for child in &mut running {
        let ended = child.try_wait().unwrap().is_some();
        if !ended {
            child.kill().unwrap();
        }
        child.wait().unwrap();
        gone.push(ended);
    }
    fs::remove_dir_all(&root).unwrap();
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert_eq!(gone, places.iter().map(|(_, inside)| *inside).collect::<Vec<_>>(), "{}", String::from_utf8_lossy(&out.stdout));
}

/// I71: the iOS icon is a 1024x1024 RGB PNG without transparency, and the iOS build declares no non-exempt encryption.
#[test]
fn the_ios_icon_has_no_alpha_and_the_build_declares_no_encryption() {
    let png = fs::read(repo().join("app/assets/icon-ios.png")).unwrap();
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(&png[12..16], b"IHDR");
    let size = |at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap());
    assert_eq!((size(16), size(20), png[25]), (1024, 1024, 2), "width, height, colour type (2 = RGB)");
    let mut at = 8;
    while at + 8 <= png.len() {
        let kind = &png[at + 4..at + 8];
        assert_ne!(kind, b"tRNS", "a transparency chunk");
        at += 12 + size(at) as usize;
    }
    let app: serde_json::Value = serde_json::from_str(&read("app/nsh.json")).unwrap();
    assert_eq!(app["ios"]["infoPlist"]["ITSAppUsesNonExemptEncryption"], false);
}

/// I71: every NSH API the app calls that needs a capability has it declared in app/nsh.json; ely-tailnet spawns windowless on Windows.
#[test]
fn the_app_declares_the_capabilities_its_code_uses() {
    let app: serde_json::Value = serde_json::from_str(&read("app/nsh.json")).unwrap();
    let declared = app["capabilities"].as_object().unwrap();
    let mut code = String::new();
    let mut dirs = vec![repo().join("app/src")];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                dirs.push(path);
            } else if (name.ends_with(".ts") || name.ends_with(".tsx")) && !name.contains(".test.") && !name.contains(".fixture.") {
                code.push_str(&fs::read_to_string(&path).unwrap());
            }
        }
    }
    for (api, capability) in [("Clipboard.", "clipboard"), ("Notifications.", "notifications"), ("Picker.", "picker"), ("openUrl(", "openUrl"), ("WebView", "webview")] {
        if code.contains(api) {
            assert!(declared.contains_key(capability), "the app uses {api} without the {capability} capability");
        }
    }
    let spawn = read("core/src/link/tailscale.rs");
    let (flag, start) = (spawn.find("cmd.creation_flags(CREATE_NO_WINDOW);").unwrap(), spawn.find("let mut child = cmd.spawn()").unwrap());
    assert!(flag < start && spawn[..flag].rfind("#[cfg(windows)]").is_some_and(|c| c > spawn[..flag].rfind("Command::new(bin)").unwrap()));
}

/// I71: every tracked text file is stored with LF, and the remote helper only talks to hosts whose keys are already known.
#[test]
fn text_files_are_lf_and_the_remote_helper_pins_host_keys() {
    let out = Command::new("git").args(["ls-files", "--eol"]).current_dir(repo()).output().unwrap();
    assert!(out.status.success());
    let listed = String::from_utf8(out.stdout).unwrap();
    let crlf: Vec<&str> = listed.lines().filter(|l| l.starts_with("i/crlf") || l.starts_with("i/mixed")).collect();
    assert!(crlf.is_empty(), "text files stored with CRLF: {crlf:?}");
    assert!(read(".gitattributes").lines().next() == Some("* text=auto eol=lf"));
    let remote = read("scripts/remote.py");
    assert!(remote.contains("client.load_system_host_keys()") && remote.contains("set_missing_host_key_policy(paramiko.RejectPolicy())"));
    assert!(!remote.contains("AutoAddPolicy") && !remote.contains("WarningPolicy"));
}

//! I71 over what the sources and the release hold: the process starts in Core's code, the PowerShell scripts the workflows run, the app's files, and the steps at which the iOS signing and the listing for the update manifest can fail.

#[cfg(unix)]
mod common;

use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;

fn repo() -> PathBuf {
    fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap()
}

/// The files under `dir` with extension `ext`, tests and fixtures aside.
fn sources(dir: &Path, ext: &[&str], out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if path.is_dir() {
            if !name.starts_with('.') && name != "target" {
                sources(&path, ext, out);
            }
        } else if ext.iter().any(|e| name.ends_with(e)) && ![".test.", ".fixture.", "tests.rs", "props.rs"].iter().any(|t| name.contains(t)) {
            out.push(path);
        }
    }
}

/// Whether a `creation_flags` call on the process made on the first of `lines` names the flag below it; importing the flag does not count.
fn windowless(lines: &[&str]) -> bool {
    let name = lines[0].trim().trim_start_matches("let mut ").split(" = ").next().unwrap();
    let sets = |l: &str| l.split_once("creation_flags(").is_some_and(|(on, flags)| flags.contains("CREATE_NO_WINDOW") && (on.trim() == format!("{name}.") || flags.starts_with(&format!("&mut {name},"))));
    lines[1..].iter().any(|l| sets(l))
}

/// The files Core is built from: lib.rs, main.rs and what they take in by `mod`, test modules aside.
fn modules(src: &Path) -> Vec<PathBuf> {
    let mut files = vec![src.join("lib.rs"), src.join("main.rs")];
    let mut at = 0;
    while let Some(file) = files.get(at).cloned() {
        at += 1;
        let home = if ["mod.rs", "lib.rs", "main.rs"].iter().any(|n| file.ends_with(n)) { file.parent().unwrap().to_owned() } else { file.with_extension("") };
        let text = fs::read_to_string(&file).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        for (n, line) in lines.iter().enumerate() {
            let Some((before, name)) = line.strip_suffix(';').and_then(|l| l.split_once("mod ")) else { continue };
            let test = n > 0 && lines[n - 1].starts_with("#[cfg(") && lines[n - 1].contains("test");
            if test || !(before.is_empty() || before.starts_with("pub")) {
                continue;
            }
            let found = [home.join(format!("{name}.rs")), home.join(name).join("mod.rs")].into_iter().find(|f| f.exists());
            files.push(found.unwrap_or_else(|| panic!("{}: no file for {line}", file.display())));
        }
    }
    files
}

/// I71 (B010): in the files Core is built from, tests and Unix-only functions aside, for each `Command::new` the source of its function names `CREATE_NO_WINDOW` in a `creation_flags` call on it. Only the text is read: whether that call runs, or a window shows, is not.
#[test]
fn i71_every_process_start_in_core_names_the_no_window_flag() {
    let files = modules(&repo().join("core/src"));
    let starts = |l: &str| l.match_indices("Command::new(").any(|(i, _)| !l[..i].ends_with(|c: char| c.is_alphanumeric() || c == '_'));
    let mut seen = 0;
    for file in files {
        let text = fs::read_to_string(&file).unwrap().replace("\r\n", "\n");
        let mut lines: Vec<&str> = text.lines().collect();
        // Test modules in the file are blanked, which keeps the line numbers.
        for at in 1..lines.len() {
            if lines[at - 1] == "#[cfg(test)]" && lines[at].contains("mod ") && lines[at].ends_with('{') {
                let end = (at..lines.len()).find(|i| lines[*i] == "}").unwrap();
                lines[at..=end].fill("");
            }
        }
        for (n, line) in lines.iter().enumerate().filter(|(_, l)| starts(l)) {
            // The function around the call, from its `fn` line to the brace that closes it.
            let from = (0..=n).rev().find(|i| lines[*i].contains("fn ")).unwrap();
            let indent = lines[from].len() - lines[from].trim_start().len();
            let to = (n..lines.len()).find(|i| lines[*i] == format!("{}}}", " ".repeat(indent))).unwrap_or(lines.len());
            let unix = lines[from.saturating_sub(4)..from].iter().any(|l| l.contains("#[cfg(unix)]") || l.contains("#[cfg(test)]"));
            if unix {
                continue;
            }
            seen += 1;
            assert!(windowless(&lines[n..to]), "{}:{}: {}", file.display(), n + 1, line.trim());
        }
    }
    assert!(seen >= 5, "found only {seen} process starts");
    let start = "    let mut cmd = Command::new(\"git\");";
    let import = "        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;";
    assert!(windowless(&[start, import, "        cmd.creation_flags(CREATE_NO_WINDOW);"]));
    assert!(!windowless(&[start, import]) && !windowless(&[start, import, "        cmd.creation_flags(CREATE_SUSPENDED);"]) && !windowless(&[start, "        other.creation_flags(CREATE_NO_WINDOW);"]));
}

/// I71 (B014): each line of the workflow files that runs a `.ps1` through `powershell` or `pwsh` says `-ExecutionPolicy Bypass` before `-File`.
#[test]
fn i71_every_release_script_bypasses_the_execution_policy() {
    let mut calls = Vec::new();
    for entry in fs::read_dir(repo().join(".github/workflows")).unwrap() {
        let text = fs::read_to_string(entry.unwrap().path()).unwrap();
        calls.extend(text.lines().filter(|l| !l.trim_start().starts_with('#') && ["powershell", "pwsh"].iter().any(|p| l.to_lowercase().contains(p)) && l.contains(".ps1")).map(str::to_owned));
    }
    assert!(!calls.is_empty());
    for call in calls {
        assert!(call.contains("-ExecutionPolicy Bypass") && call.find("-ExecutionPolicy") < call.find("-File"), "{call}");
    }
}

/// I71 (B143): no `.ts` or `.tsx` file of app/src, tests, fixtures and dot folders aside, holds a NUL, raw or written `\0`, `\x00`, `\u0000` or `\u{0}`, which `nsh package` cannot pass on.
#[test]
fn i71_no_app_source_holds_a_nul() {
    let mut files = Vec::new();
    sources(&repo().join("app/src"), &[".ts", ".tsx"], &mut files);
    assert!(files.len() > 60, "{}", files.len());
    for file in files {
        let text = fs::read_to_string(&file).unwrap();
        for (n, line) in text.lines().enumerate() {
            let escaped = line.match_indices("\\").any(|(i, _)| {
                let odd = line[..i].bytes().rev().take_while(|b| *b == b'\\').count() % 2 == 0;
                let rest = &line[i + 1..];
                let braces = rest.strip_prefix("u{").and_then(|r| r.split('}').next()).is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b == b'0'));
                odd && (rest.starts_with('0') && !rest[1..].starts_with(|c: char| c.is_ascii_digit()) || rest.starts_with("x00") || rest.starts_with("u0000") || braces)
            });
            assert!(!line.contains('\0') && !escaped, "{}:{}: {line}", file.display(), n + 1);
        }
    }
}

/// Stubs for `packaging/ios/package.sh`: `$STUB_FAIL` names the step that fails, each import being its own; `$STUB_LIST` is what the first listing prints, and `$STUB_SEARCH` holds the machine's search list, one entry a line. A call is logged as its step and its arguments, each ended by a tab.
#[cfg(unix)]
fn ios_stubs(bin: &Path) {
    common::write_exec(
        &bin.join("security"),
        r#"#!/bin/bash
step="$1"
if [ "$1" = list-keychains ]; then
  if [ "$4" != -s ]; then step=first-listing
  else case "$5" in *signing.keychain-db) step=list-set ;; *) step=restore ;; esac; fi
fi
[ "$1" = import ] && step="import-${2##*/}"
{ printf '%s\t' "$step" "$@"; echo; } >> "$STUB_LOG"
[ "$STUB_FAIL" = "$step" ] && exit 1
case "$step" in
  first-listing) printf '%s' "$STUB_LIST" ;;
  list-set|restore) shift 4; printf '%s\n' "$@" > "$STUB_SEARCH" ;;
  create-keychain) touch "${!#}" ;;
  delete-keychain) rm -f "$2" ;;
  find-identity) echo '  1) ABC "Apple Distribution: Test (T)"' ;;
esac
exit 0
"#,
    );
    common::write_exec(&bin.join("uuidgen"), "#!/bin/sh\nprintf 'uuidgen\\t\\n' >> \"$STUB_LOG\"\n[ \"$STUB_FAIL\" = uuidgen ] && exit 1\necho pw\n");
    common::write_exec(&bin.join("nsh"), "#!/bin/bash\nprintf 'nsh\\t\\n' >> \"$STUB_LOG\"\n[ \"$STUB_FAIL\" = nsh ] && exit 1\nwhile [ $# -gt 0 ]; do [ \"$1\" = -o ] && { mkdir -p \"$2\"; touch \"$2/Ely.ipa\"; }; shift; done\n");
}

/// I71 (B347-B351), exhaustive over the calls `packaging/ios/package.sh` makes to `security`, `uuidgen` and `nsh`, each failing in turn or none × a search list that is empty, blank, of one entry or of two: the job fails when a call fails or the list is empty, its work folder is gone, no keychain is touched before the list and the password are there, and the search list is what it was. When the call that restores the list is the one that fails, the list does not come back: then only that call's arguments, the list as it was, and the job's failure are checked.
#[cfg(unix)]
#[test]
fn i71_ios_signing_leaves_the_machine_as_it_was() {
    const STEPS: [&str; 14] = ["none", "first-listing", "uuidgen", "create-keychain", "set-keychain-settings", "unlock-keychain", "import-dist.key", "import-dist.cer", "set-key-partition-list", "list-set", "find-identity", "nsh", "restore", "delete-keychain"];
    let lists = ["", "\n", "    \"/k/login.keychain-db\"\n", "    \"/k/login.keychain-db\"\n    \"/k/my keys/extra.keychain-db\"\n"];
    for (n, list) in lists.iter().enumerate() {
        let entries: Vec<&str> = list.lines().map(|l| l.trim().trim_matches('"')).filter(|l| !l.is_empty()).collect();
        for fail in STEPS {
            let case = format!("list {n}, {fail} fails");
            let root = common::workdir(&format!("release-ios-{n}-{fail}"));
            let (bin, signing, log, search) = (root.join("bin"), root.join("signing"), root.join("log"), root.join("search"));
            for d in [&bin, &signing, &root.join("packaging/ios"), &root.join("app/ext/ely-tailscale/prebuilt/ios")] {
                fs::create_dir_all(d).unwrap();
            }
            for f in ["dist.key", "dist.cer", "ely-appstore.mobileprovision"] {
                fs::write(signing.join(f), "").unwrap();
            }
            fs::write(root.join("app/ext/ely-tailscale/prebuilt/ios/libtailscale.a"), "").unwrap();
            fs::write(&log, "").unwrap();
            let had: String = entries.iter().map(|e| format!("{e}\n")).collect();
            fs::write(&search, &had).unwrap();
            common::copy_exec(&repo().join("packaging/ios/package.sh"), &root.join("packaging/ios/package.sh"));
            ios_stubs(&bin);
            let out = Command::new("bash")
                .arg(root.join("packaging/ios/package.sh"))
                .arg("1.2.3")
                .env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()))
                .envs([("ELY_IOS_BUILD", "7"), ("ELY_IOS_UPLOAD", "0"), ("STUB_FAIL", fail), ("STUB_LIST", list)])
                .env("ELY_IOS_SIGNING", &signing)
                .env("ELY_DIST", root.join("dist"))
                .env("STUB_LOG", &log)
                .env("STUB_SEARCH", &search)
                .output()
                .unwrap();
            let (calls, has) = (fs::read_to_string(&log).unwrap(), fs::read_to_string(&search).unwrap());
            let left: Vec<_> = fs::read_dir(root.join(".tmp")).map(|d| d.map(|e| e.unwrap().file_name()).collect()).unwrap_or_default();
            fs::remove_dir_all(&root).unwrap();
            let stderr = String::from_utf8_lossy(&out.stderr);
            assert_eq!(out.status.success(), fail == "none" && !entries.is_empty(), "{case}: {stderr}");
            assert!(left.is_empty(), "{case}: left {left:?}");
            let touched = calls.lines().any(|l| !l.starts_with("first-listing") && !l.starts_with("uuidgen"));
            // Only a restore that itself failed leaves another list.
            assert!(fail == "restore" || has == had, "{case}: the search list is now {has:?}");
            if entries.is_empty() || ["first-listing", "uuidgen"].contains(&fail) {
                assert!(!touched, "{case}: a keychain was touched: {calls}");
                continue;
            }
            let steps: Vec<Vec<&str>> = calls.lines().map(|l| l.trim_end_matches('\t').split('\t').collect()).collect();
            if fail == "none" {
                // The steps failed in turn are the calls the stubs got, each once.
                let mut made: Vec<&str> = steps.iter().map(|s| s[0]).chain(["none"]).collect();
                let mut all = STEPS.to_vec();
                made.sort_unstable();
                all.sort_unstable();
                assert_eq!(made, all, "{case}");
            }
            assert!(fail == "none" || steps.iter().any(|s| s[0] == fail), "{case}: the step was never reached: {calls}");
            let want: Vec<&str> = ["restore", "list-keychains", "-d", "user", "-s"].into_iter().chain(entries.iter().copied()).collect();
            assert_eq!(steps.iter().rfind(|s| ["restore", "list-set"].contains(&s[0])), Some(&want), "{case}: {calls}");
            assert!(fail == "create-keychain" || steps.iter().any(|s| s[0] == "delete-keychain"), "{case}: {calls}");
            assert!(["none", "nsh", "restore", "delete-keychain"].contains(&fail) == steps.iter().any(|s| s[0] == "find-identity") || fail == "find-identity", "{case}: the step did not stop the work: {calls}");
        }
    }
}

/// I71 (B321, B326): the update manifest's job needs the three desktop jobs; when `gh` fails to list the release's files, having named some or none, it fails before a manifest is made or sent; else the manifest, signature and notes just made are the files sent, and link the APK exactly when the listing names it.
#[cfg(unix)]
#[test]
fn i71_the_manifest_is_never_made_from_a_listing_that_failed() {
    let flow: serde_json::Value = serde_saphyr::from_str(&fs::read_to_string(repo().join(".github/workflows/release.yml")).unwrap()).unwrap();
    let manifest = &flow["jobs"]["manifest"];
    let mut needs: Vec<&str> = manifest["needs"].as_array().unwrap().iter().map(|n| n.as_str().unwrap()).collect();
    needs.sort_unstable();
    assert_eq!(needs, ["linux", "macos", "windows"]);
    let script: Vec<&str> = manifest["steps"].as_array().unwrap().iter().filter_map(|s| s["run"].as_str()).collect();
    // What the listing does, then whether the job succeeds, making and sending a manifest, and whether that links the APK.
    for (listing, done, linked) in [("exit 1", false, false), ("echo Ely-1.2.3-android.apk; exit 1", false, false), ("echo Ely-1.2.3-android.apk", true, true), ("echo other", true, false), (":", true, false)] {
        let root = common::workdir(&format!("release-listing-{}", listing.replace(|c: char| !c.is_ascii_alphanumeric(), "")));
        let bin = root.join("home/bin");
        for d in [&bin, &root.join("packaging/notes")] {
            fs::create_dir_all(d).unwrap();
        }
        common::write_exec(&root.join("packaging/nsh.sh"), "#!/bin/bash\necho \"$HOME/bin\"\n");
        common::write_exec(&root.join("packaging/publish.sh"), r##"#!/bin/bash
set -e
printf '%s\n' "$@" > "$HOME/sent"
cat "${@:3}" > "$HOME/sent-files"
"##);
        common::write_exec(&bin.join("gh"), &format!("#!/bin/bash\ncase \"$1 $2\" in\n\"release download\") while [ $# -gt 1 ]; do shift; done; touch \"$1/a.zip\" ;;\n\"release view\") {listing} ;;\nesac\n"));
        common::write_exec(&bin.join("nsh"), r##"#!/bin/bash
set -e
printf '%s\n' "$@" > "$HOME/made"
while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done
mkdir -p "$out"
mark="$$-$RANDOM-$RANDOM"
for f in latest.json latest.json.sig notes.en.md notes.zh-CN.md; do echo "$f $mark" > "$out/$f"; done
(cd "$out" && cat latest.json latest.json.sig notes.en.md notes.zh-CN.md) > "$HOME/made-files"
"##);
        let out = Command::new("bash")
            .args(["-c", &script.join("\n")])
            .current_dir(&root)
            .env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()))
            .env("HOME", root.join("home"))
            .envs([("RELEASE_TAG", "v1.2.3"), ("NSH_UPDATE_KEY", "k"), ("GITHUB_REPOSITORY", "o/r"), ("GH_TOKEN", "")])
            .output()
            .unwrap();
        let [made, sent, wrote, took] = ["made", "sent", "made-files", "sent-files"].map(|f| fs::read_to_string(root.join("home").join(f)).ok());
        fs::remove_dir_all(&root).unwrap();
        let case = format!("listing `{listing}`: {}", String::from_utf8_lossy(&out.stderr));
        assert_eq!((out.status.success(), made.is_some(), sent.is_some()), (done, done, done), "{case}");
        let (Some(made), Some(sent)) = (made, sent) else { continue };
        let links: Vec<&str> = made.lines().zip(made.lines().skip(1)).filter(|(flag, _)| *flag == "--link").map(|(_, link)| link).collect();
        assert_eq!(links, if linked { vec!["android=https://github.com/o/r/releases/download/v1.2.3/Ely-1.2.3-android.apk"] } else { vec![] }, "{case}");
        assert!(wrote.as_ref().is_some_and(|w| w.lines().count() == 4) && took == wrote, "{case}: made {wrote:?}, sent {took:?}");
        assert!(sent.starts_with("manifest\nv1.2.3\n.tmp/manifest/latest.json\n.tmp/manifest/latest.json.sig\n"), "{case}: sent {sent}");
    }
}

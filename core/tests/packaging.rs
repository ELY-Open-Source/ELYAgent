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

/// A stand-in for GitHub's releases: a folder per tag with its assets, `<tag>.starter` naming those whose upload broke off, and `latest` naming a tag. `gh` acts on it and logs its calls; a call holding the words `$STUB_FAIL` fails.
#[cfg(unix)]
const GH: &str = r#"#!/bin/bash
echo "gh $*" >> "$STUB_HUB/log"
[ -z "$STUB_FAIL" ] || [[ " $* " != *" $STUB_FAIL "* ]] || exit 1
cd "$STUB_HUB" || exit 1
listed() {
  for f in "$1"/*; do
    [ -e "$f" ] || continue
    state=uploaded; grep -qxsF "${f##*/}" "$1.starter" && state=starter
    printf '{"name":"%s","state":"%s","size":%d}\n' "${f##*/}" "$state" "$(wc -c < "$f")"
  done | jq -s '{assets: .}'
}
case "$1 $2" in
  "release view") if [ "$3" = --json ]; then cat latest; else [ -d "$3" ] && { [ "$4" != --json ] || listed "$3" | jq -r "$7"; }; fi ;;
  "release create") mkdir "$3" && { [[ " $* " == *" --latest=false "* ]] || echo "$3" > latest; } ;;
  "release edit") [ -d "$3" ] && [ "$4" = --latest ] && echo "$3" > latest ;;
  "release download")
    at="$3"; shift 3; got=1
    while [ "$1" = -p ]; do for f in "$at"/$2; do [ -e "$f" ] && cp "$f" "$OLDPWD/${!#}" && got=0; done; shift 2; done
    exit $got ;;
  "release upload") at="$PWD/$3"; cd "$OLDPWD" && [ "${!#}" = --clobber ] && cp "${@:4:$#-4}" "$at/" ;;
  *) exit 1 ;;
esac
"#;

/// Logs its arguments and the key file's content, and writes what `nsh update-manifest` writes.
#[cfg(unix)]
const NSH: &str = r#"#!/bin/bash
p=; for a in "$@"; do case "$p" in --key) key="$(cat "$a")" ;; -o) out="$a" ;; esac; p="$a"; done
echo "nsh $* key=$key" | tee "$out/latest.json" "$out/latest.json.sig" "$out/notes.zh-CN.md" >> "$STUB_HUB/log"
"#;

/// Releases on the stand-in, and the runner folder its jobs work in.
#[cfg(unix)]
struct Hub {
    root: PathBuf,
}

#[cfg(unix)]
impl Hub {
    /// v1.2.9 is out and the latest.
    fn new(name: &str) -> Self {
        let root = workdir(name);
        let bin = root.join("bin");
        for d in ["hub", "bin", "dist", "packaging/notes", "packaging/macos", "packaging/linux"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        common::write_exec(&root.join("packaging/nsh.sh"), "#!/bin/bash\necho \"$HOME/bin\"\n");
        common::copy_exec(&repo().join("packaging/publish.sh"), &root.join("packaging/publish.sh"));
        let build = |files: &str| format!("#!/bin/bash\nv=\"${{RELEASE_TAG#v}}\"\nfor f in {files}; do echo new > \"dist/$f\"; done\n");
        common::write_exec(&root.join("packaging/macos/package.sh"), &build("Ely-$v-macos-arm64.dmg Ely-$v-macos-aarch64.tar.gz"));
        common::write_exec(&root.join("packaging/linux/package.sh"), &build("Ely-$v-linux-x86_64.AppImage ely_${v}_amd64.deb"));
        common::write_exec(&bin.join("powershell.exe"), &build("Ely-$v-windows-x64-setup.exe Ely-$v-windows-x86_64.zip"));
        common::write_exec(&bin.join("gh"), GH);
        common::write_exec(&bin.join("nsh"), NSH);
        let hub = Self { root };
        hub.release("v1.2.9", &["latest.json"]);
        fs::write(hub.root.join("hub/latest"), "v1.2.9\n").unwrap();
        hub
    }

    /// Puts a release of `tag` on the stand-in with its desktop files and `more`, all holding "old".
    fn release(&self, tag: &str, more: &[&str]) {
        let (at, v) = (self.root.join("hub").join(tag), &tag[1..]);
        fs::create_dir_all(&at).unwrap();
        let built = ["macos-arm64.dmg", "macos-aarch64.tar.gz", "windows-x64-setup.exe", "windows-x86_64.zip", "linux-x86_64.AppImage"].map(|f| format!("Ely-{v}-{f}"));
        for f in built.into_iter().chain([format!("ely_{v}_amd64.deb")]).chain(more.iter().map(|f| f.to_string())) {
            fs::write(at.join(f), "old").unwrap();
        }
    }

    /// Runs a job's script for `tag`, `gh` calls holding the words `fail` failing: whether it succeeded, and its `gh` and `nsh` calls.
    fn job(&self, job: &str, tag: &str, fail: &str) -> (bool, String) {
        let log = self.root.join("hub/log");
        fs::write(&log, "").unwrap();
        let out = Command::new("bash")
            .args(["-c", &job_lines(&yaml(".github/workflows/release.yml")["jobs"][job]).join("\n")])
            .current_dir(&self.root)
            .env("PATH", format!("{}:{}", self.root.join("bin").display(), std::env::var("PATH").unwrap()))
            .env("HOME", &self.root)
            .env("STUB_HUB", self.root.join("hub"))
            .envs([("RELEASE_TAG", tag), ("NSH_UPDATE_KEY", "secret"), ("GITHUB_REPOSITORY", "o/r"), ("NOTARY_KEY_P8", ""), ("STUB_FAIL", fail)])
            .output()
            .unwrap();
        assert!(!self.root.join(".tmp/manifest/update.secret").exists(), "{job} left the signing key");
        assert!(out.status.success() || !fail.is_empty(), "{job} of {tag}: {}", String::from_utf8_lossy(&out.stderr));
        (out.status.success(), fs::read_to_string(log).unwrap())
    }

    /// The names of the assets of `tag` that a job uploaded.
    fn new_assets(&self, tag: &str) -> Vec<String> {
        let listed = fs::read_dir(self.root.join("hub").join(tag)).unwrap().map(|e| e.unwrap());
        let mut names: Vec<String> = listed.filter(|e| fs::read_to_string(e.path()).unwrap() != "old").map(|e| e.file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    fn latest(&self) -> String {
        fs::read_to_string(self.root.join("hub/latest")).unwrap().trim().to_owned()
    }
}

#[cfg(unix)]
impl Drop for Hub {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[cfg(unix)]
const DESKTOP: [(&str, [&str; 2]); 3] = [
    ("macos", ["Ely-1.2.10-macos-aarch64.tar.gz", "Ely-1.2.10-macos-arm64.dmg"]),
    ("windows", ["Ely-1.2.10-windows-x64-setup.exe", "Ely-1.2.10-windows-x86_64.zip"]),
    ("linux", ["Ely-1.2.10-linux-x86_64.AppImage", "ely_1.2.10_amd64.deb"]),
];

/// T209: whichever desktop job is first creates the release without making it the latest.
#[cfg(unix)]
#[test]
fn a_desktop_job_creates_the_release_without_making_it_the_latest() {
    for (job, files) in DESKTOP {
        let hub = Hub::new(&format!("packaging-create-{job}"));
        let (_, calls) = hub.job(job, "v1.2.10", "");
        assert!(calls.lines().any(|l| l.starts_with("gh release create v1.2.10 ") && l.ends_with(" --latest=false")), "{job}: {calls}");
        assert_eq!((hub.latest().as_str(), hub.new_assets("v1.2.10")), ("v1.2.9", files.map(str::to_owned).to_vec()), "{job}");
    }
}

/// T209: a desktop job run again replaces its files only while the release has no manifest; one whose upload broke off is none.
#[cfg(unix)]
#[test]
fn a_release_with_its_manifest_keeps_its_desktop_files() {
    for (job, files) in DESKTOP {
        for (n, (more, starter, want)) in [(vec![], "", files.to_vec()), (vec!["latest.json"], "", vec![]), (vec!["latest.json"], "latest.json", files.to_vec())].into_iter().enumerate() {
            let hub = Hub::new(&format!("packaging-again-{job}-{n}"));
            hub.release("v1.2.10", &more);
            fs::write(hub.root.join("hub/v1.2.10.starter"), starter).unwrap();
            let (_, calls) = hub.job(job, "v1.2.10", "");
            assert_eq!(hub.new_assets("v1.2.10"), want, "{job} with {more:?}: {calls}");
        }
    }
}

/// T209: the manifest makes its release the latest only when no newer version is, and only once it is up, also when it is made again for the APK; it waits for the three desktop jobs, and runs go one at a time, so none changes the latest in between.
#[cfg(unix)]
#[test]
fn the_manifest_makes_only_the_newest_version_the_latest() {
    let flow = yaml(".github/workflows/release.yml");
    assert_eq!(flow["concurrency"], serde_json::json!({ "group": "release", "queue": "max" }));
    assert_eq!(flow["jobs"]["manifest"]["needs"], serde_json::json!(["macos", "windows", "linux"]));
    assert_eq!(flow["jobs"]["manifest"]["if"], "${{ !cancelled() && !failure() && !inputs.iphone }}", "one left out by `packaged` counts as neither");
    for job in ["macos", "windows", "linux"] {
        assert_eq!(flow["jobs"][job]["if"], "${{ !inputs.packaged && !inputs.iphone }}", "{job}");
    }
    let ios = &flow["jobs"]["ios"];
    assert_eq!(ios["if"], "${{ !inputs.packaged || inputs.iphone }}");
    assert_eq!(ios["steps"][0]["with"]["ref"], "${{ inputs.iphone && github.sha || inputs.tag || github.ref }}", "a new iPhone build is of the branch");
    let hub = Hub::new("packaging-latest");
    hub.release("v1.2.10", &[]);
    let (ok, calls) = hub.job("manifest", "v1.2.10", "release upload");
    assert_eq!((ok, hub.latest().as_str()), (false, "v1.2.9"), "the manifest is not up: {calls}");
    for tag in ["v1.2.10", "v1.2.9", "v1.2.10"] {
        let (_, calls) = hub.job("manifest", tag, "");
        assert_eq!((hub.latest().as_str(), hub.new_assets(tag)), ("v1.2.10", ["latest.json", "latest.json.sig", "notes.zh-CN.md"].map(str::to_owned).to_vec()), "{tag}: {calls}");
    }
}

/// T209: a job that cannot read which release is the latest, or what a release holds, fails without replacing a file or changing the latest; a new tag may be left with an empty release, which the job run again fills.
#[cfg(unix)]
#[test]
fn a_failed_read_of_the_releases_fails_the_job_and_replaces_nothing() {
    for (job, field) in [("macos", "assets"), ("windows", "assets"), ("linux", "assets"), ("manifest", "assets"), ("manifest", "tagName")] {
        let hub = Hub::new(&format!("packaging-read-{job}-{field}"));
        hub.release("v1.2.10", &["latest.json"]);
        let (ok, calls) = hub.job(job, "v1.2.10", &format!("--json {field}"));
        assert!(!ok, "{job} succeeds without {field}: {calls}");
        assert!(calls.contains(&format!("--json {field}")) && !calls.contains("release upload") && !calls.contains("release edit"), "{job} without {field}: {calls}");
    }
    for (job, files) in DESKTOP {
        let hub = Hub::new(&format!("packaging-read-new-{job}"));
        let (ok, calls) = hub.job(job, "v1.2.10", "--json assets");
        assert!(!ok && calls.contains("release create") && !calls.contains("release upload"), "{job}: {calls}");
        assert_eq!((hub.latest().as_str(), hub.new_assets("v1.2.10")), ("v1.2.9", vec![]), "{job}: {calls}");
        let (_, calls) = hub.job(job, "v1.2.10", "");
        assert!(!calls.contains("release create"), "{job} again: {calls}");
        assert_eq!((hub.latest().as_str(), hub.new_assets("v1.2.10")), ("v1.2.9", files.map(str::to_owned).to_vec()), "{job} again: {calls}");
    }
}

/// I71: the manifest is signed with the update key over the archives the release holds, and links the APK only when the release has all of it: listed as uploaded, and not empty.
#[cfg(unix)]
#[test]
fn the_manifest_is_signed_with_the_key_and_links_only_an_apk_the_release_has() {
    let link = "--link android=https://github.com/o/r/releases/download/v1.2.10/Ely-1.2.10-android.apk";
    let apk = "Ely-1.2.10-android.apk";
    for (n, (state, bytes)) in [("none", ""), ("uploaded", "apk"), ("uploaded", ""), ("starter", ""), ("starter", "apk")].into_iter().enumerate() {
        let hub = Hub::new(&format!("packaging-sign-{n}"));
        hub.release("v1.2.10", &[]);
        if state != "none" {
            fs::write(hub.root.join("hub/v1.2.10").join(apk), bytes).unwrap();
        }
        fs::write(hub.root.join("hub/v1.2.10.starter"), if state == "starter" { apk } else { "" }).unwrap();
        let whole = (state, bytes) == ("uploaded", "apk");
        let (_, calls) = hub.job("manifest", "v1.2.10", "");
        let signed = calls.lines().find(|l| l.starts_with("nsh update-manifest ")).unwrap_or_else(|| panic!("nothing signed: {calls}"));
        assert!(signed.ends_with(" key=secret"), "{signed}");
        assert!(["Ely-1.2.10-windows-x86_64.zip", "Ely-1.2.10-macos-aarch64.tar.gz"].iter().all(|f| signed.contains(f)), "{signed}");
        assert_eq!((signed.contains(link), signed.contains("--link")), (whole, whole), "{state}, {} bytes: {signed}", bytes.len());
    }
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

/// T209: a libtailscale built before its Go sources last changed is built again, never packaged; a newer one is packaged as it is.
#[cfg(unix)]
#[test]
fn packaging_rebuilds_a_libtailscale_older_than_its_sources() {
    use std::time::{Duration, SystemTime};
    let bridge = "app/ext/ely-tailscale/go/ely_bridge.go";
    let android = "app/ext/ely-tailscale/go/ely_android.go";
    let script = "scripts/build-libtailscale.sh";
    let cases = [("ios", "app/ext/ely-tailscale/prebuilt/ios/libtailscale.a", vec![bridge, script]), ("android", "app/ext/ely-tailscale/prebuilt/android/libtailscale.aar", vec![bridge, android, script])];
    for (os, lib, sources) in cases {
        for touched in std::iter::once(None).chain(sources.iter().copied().map(Some)) {
            let root = workdir(&format!("packaging-stale-{os}"));
            let (bin, signing, log) = (root.join("bin"), root.join("signing"), root.join("log"));
            let package = format!("packaging/{os}/package.sh");
            for f in [bridge, android, lib, "app/ext/ely-tailscale/prebuilt/android/jni/arm64-v8a/libtailscale.so", "app/.nsh/out/Ely.apk", "signing/dist.key", "signing/dist.cer", "signing/ely-appstore.mobileprovision"] {
                fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
                fs::write(root.join(f), "").unwrap();
            }
            for d in [bin.clone(), root.join("scripts"), root.join("packaging").join(os)] {
                fs::create_dir_all(d).unwrap();
            }
            ios_stubs(&bin);
            common::write_exec(&root.join(script), "#!/bin/sh\necho \"build $1\" >> \"$STUB_LOG\"\n");
            common::copy_exec(&repo().join(&package), &root.join(&package));
            let now = SystemTime::now();
            let stamp = |f: &str, ago: u64| fs::File::open(root.join(f)).unwrap().set_modified(now - Duration::from_secs(ago)).unwrap();
            for f in [bridge, android, script] {
                stamp(f, 300);
            }
            stamp(lib, 200);
            if let Some(f) = touched {
                stamp(f, 100);
            }
            let out = Command::new("bash")
                .arg(root.join(&package))
                .arg("1.2.3")
                .env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()))
                .envs([("ELY_IOS_BUILD", "7"), ("ELY_IOS_UPLOAD", "0"), ("STUB_LIST", "/k"), ("STUB_FAIL", "none")])
                .env("ELY_IOS_SIGNING", &signing)
                .env("STUB_LOG", &log)
                .output()
                .unwrap();
            let built = fs::read_to_string(&log).unwrap_or_default().lines().filter(|l| *l == format!("build {os}")).count();
            fs::remove_dir_all(&root).unwrap();
            assert!(out.status.success(), "{os}, {touched:?}: {}", String::from_utf8_lossy(&out.stderr));
            assert_eq!(built, usize::from(touched.is_some()), "{os} with {touched:?} newer than the library");
        }
    }
}

/// T209: the Windows script for the APK refuses a libtailscale older than its sources, naming the build command.
#[cfg(windows)]
#[test]
fn the_windows_apk_script_refuses_a_libtailscale_older_than_its_sources() {
    use std::time::{Duration, SystemTime};
    let root = workdir("packaging-stale-ps1");
    let bridge = "app/ext/ely-tailscale/go/ely_bridge.go";
    let lib = "app/ext/ely-tailscale/prebuilt/android/libtailscale.aar";
    for f in [bridge, "app/ext/ely-tailscale/go/ely_android.go", "scripts/build-libtailscale.sh", lib, "app/ext/ely-tailscale/prebuilt/android/jni/arm64-v8a/libtailscale.so", "app/.nsh/out/Ely.apk", "bin/nsh.cmd", "packaging/android/package.ps1"] {
        fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
        fs::write(root.join(f), "").unwrap();
    }
    fs::write(root.join("app/nsh.json"), r#"{"version":"1.2.3"}"#).unwrap();
    fs::write(root.join("bin/nsh.cmd"), "@exit /b 0\r\n").unwrap();
    fs::copy(repo().join("packaging/android/package.ps1"), root.join("packaging/android/package.ps1")).unwrap();
    let script = root.join("packaging/android/package.ps1").display().to_string().trim_start_matches(r"\\?\").to_owned();
    let mut seen = Vec::new();
    for ago in [300, 0] {
        let stamp = |f: &str, ago: u64| fs::File::options().write(true).open(root.join(f)).unwrap().set_modified(SystemTime::now() - Duration::from_secs(ago)).unwrap();
        stamp("app/ext/ely-tailscale/go/ely_android.go", 300);
        stamp("scripts/build-libtailscale.sh", 300);
        stamp(lib, 200);
        stamp(bridge, ago);
        let path = format!("{};{}", root.join("bin").display().to_string().trim_start_matches(r"\\?\"), std::env::var("PATH").unwrap());
        let out = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", &script]).env("PATH", path).env_remove("ELY_ANDROID_KEYSTORE").output().unwrap();
        seen.push((out.status.success(), String::from_utf8_lossy(&out.stderr).contains("build-libtailscale.sh android")));
    }
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(seen, [(true, false), (false, true)]);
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
    let helper = read("core/src/link/tailscale.rs");
    let spawn = &helper[helper.find("Command::new(bin)").unwrap()..];
    let (flag, start) = (spawn.find("cmd.creation_flags(CREATE_NO_WINDOW);").unwrap(), spawn.find("start::spawn_async(&mut cmd)").unwrap());
    assert!(flag < start && spawn[..flag].contains("#[cfg(windows)]"));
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

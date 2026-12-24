//! I71 on Windows: the installer's stop command, run by the 32-bit PowerShell the installer gets, over install folders and failures; and where `package.ps1` writes.
#![cfg(windows)]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};

/// A path without the `\\?\` prefix, as Windows programs take it.
fn plain(path: &Path) -> PathBuf {
    PathBuf::from(path.display().to_string().trim_start_matches(r"\\?\"))
}

fn repo(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(rel)
}

/// Runs the stop command of `stop.nsh` for `install`, behind `before`, as a 32-bit process.
fn stop(install: &str, before: &str) -> Output {
    let nsis = fs::read_to_string(repo("packaging/windows/stop.nsh")).unwrap();
    let command = nsis.split('`').nth(1).unwrap().replace("$$", "$");
    let inner = command.split_once("-Command \"").unwrap().1.strip_suffix('"').unwrap().to_owned();
    let shell = r"C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe";
    Command::new(shell).args(["-NoProfile", "-NonInteractive", "-Command", &format!("{before}{inner}")]).env("ELY_STOP_DIR", install).output().unwrap()
}

/// Running copies of the stub at `places`.
fn start(places: &[PathBuf]) -> Vec<Child> {
    let run = |exe: &PathBuf| {
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        common::copy_exec(Path::new(common::STUB), exe);
        Command::new(exe).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
    };
    places.iter().map(run).collect()
}

/// Ends the children; whether each had already ended.
fn end(children: &mut [Child]) -> Vec<bool> {
    let ended = |c: &mut Child| {
        let gone = c.try_wait().unwrap().is_some();
        if !gone {
            c.kill().unwrap();
        }
        c.wait().unwrap();
        gone
    };
    children.iter_mut().map(ended).collect()
}

/// I71 (B308, B309): for install folders with spaces, quotes, brackets and other scripts, spelled in another case or with a trailing separator, the 32-bit installer stops exactly the Ely processes under the folder, not those in folders whose names start the same.
#[test]
fn i71_the_installer_stops_exactly_the_processes_under_its_folder() {
    let root = common::workdir("installer-stop");
    std::thread::scope(|s| {
        for (n, name) in ["Ely", "Ely App", "it's Ely", "Ely [1] (x86)", "雷 $env"].iter().enumerate() {
            let base = plain(&root.join(n.to_string()));
            s.spawn(move || {
                let install = base.join(name);
                let word = name.split(' ').next().unwrap();
                let beside = [format!("{name}2"), format!("{name} 2"), format!("{word}-old")];
                let inside = [install.join("Ely.exe"), install.join(r"core\ely.exe"), install.join(r"core\ely-tailnet.exe")];
                let outside: Vec<PathBuf> = beside.iter().map(|b| base.join(b).join("Ely.exe")).chain([base.join("Ely.exe"), install.join("other.exe")]).collect();
                let mut running = start(&[&inside[..], &outside[..]].concat());
                let spelled = match n % 3 {
                    0 => format!("{}\\", install.display()),
                    1 => install.display().to_string().to_uppercase(),
                    _ => install.display().to_string(),
                };
                let out = stop(&spelled, "");
                let gone = end(&mut running);
                assert!(out.status.success(), "{name}: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
                assert_eq!(gone, [vec![true; 3], vec![false; outside.len()]].concat(), "{name}: {}", String::from_utf8_lossy(&out.stdout));
            });
        }
    });
    fs::remove_dir_all(&root).unwrap();
}

/// I71 (B310, B311): the command fails, so the installer asks again instead of writing files, whichever of its process queries fails, and when a process outlives the wait.
#[test]
fn i71_the_installer_goes_on_only_when_nothing_runs() {
    let root = common::workdir("installer-fails");
    let query = |k: usize| format!("$global:n = 0; function Get-CimInstance {{ $global:n++; if ($global:n -eq {k}) {{ Write-Error 'query failed' }} else {{ CimCmdlets\\Get-CimInstance @args }} }}; ");
    let cases = [(query(1), 1), (query(2), 1), (query(3), 1), ("function Stop-Process { }; ".to_owned(), 2), (query(0), 0)];
    std::thread::scope(|s| {
        for (n, (before, code)) in cases.iter().enumerate() {
            let install = plain(&root.join(n.to_string()));
            s.spawn(move || {
                let mut running = start(&[install.join("Ely.exe")]);
                let out = stop(&install.display().to_string(), before);
                end(&mut running);
                assert_eq!(out.status.code(), Some(*code), "{before}: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            });
        }
    });
    fs::remove_dir_all(&root).unwrap();
}

/// I71 (V133), exhaustive over whether the install folder and the running Ely are named through a folder link: the installer stops the Ely of its folder by whichever path it was started, and not one beside it; its command stays within the 1024 characters NSIS keeps.
#[test]
fn i71_the_installer_stops_an_ely_started_through_a_folder_link() {
    let nsis = fs::read_to_string(repo("packaging/windows/stop.nsh")).unwrap();
    assert!(nsis.split('`').nth(1).unwrap().replace("$$", "$").len() < 1000, "NSIS cuts the command");
    let root = plain(&common::workdir("installer-link"));
    fs::create_dir(root.join("real")).unwrap();
    for (at, to) in [("link", "real"), ("chain", "link")] {
        let native = |p: &str| root.join(p).display().to_string().replace('/', "\\");
        let made = Command::new("cmd").args(["/c", "mklink", "/J", &native(at), &native(to)]).output().unwrap();
        assert!(made.status.success(), "mklink: {}", String::from_utf8_lossy(&made.stderr));
    }
    let names = ["real", "link", "chain"];
    std::thread::scope(|s| {
        for (i, installed) in names.iter().enumerate() {
            for (j, started) in names.iter().enumerate() {
                let root = &root;
                s.spawn(move || {
                    // Each pair has a folder of its own under the same real parent.
                    let own = format!("Ely {i}{j}");
                    let parent = root.join(installed);
                    let exe = |folder: &str| root.join(started).join(folder).join("Ely.exe");
                    let mut running = start(&[exe(&own), exe(&format!("{own}2"))]);
                    let out = stop(&parent.join(&own).display().to_string(), "");
                    let gone = end(&mut running);
                    assert!(out.status.success(), "{installed}, started by {started}: {}", String::from_utf8_lossy(&out.stderr));
                    assert_eq!(gone, [true, false], "installed in {installed}, started by {started}: {}", String::from_utf8_lossy(&out.stdout));
                });
            }
        }
    });
    for link in ["link", "chain"] {
        fs::remove_dir(root.join(link)).unwrap();
    }
    fs::remove_dir_all(&root).unwrap();
}

/// Makes what makensis makes, taking a relative path from the script's folder as it does; the first program it writes must run.
const MAKENSIS: &str = r#"
$nsi = Split-Path $args[-1]
foreach ($a in $args) {
  if ("$a" -match '^/D(OUTFILE|UNINSTALLER)=(.*)$') {
    $to = $Matches[2]; if (-not [IO.Path]::IsPathRooted($to)) { $to = Join-Path $nsi $to }
    Copy-Item "$env:SystemRoot\System32\hostname.exe" $to
  }
}
exit 0
"#;

/// I71 (B312): wherever -OutDir points, relative to the folder the script is called from or absolute, the installer and the update archive are written there.
#[test]
fn i71_the_windows_package_is_written_where_its_caller_says() {
    let root = plain(&common::workdir("installer-out"));
    std::thread::scope(|s| {
        for (n, out) in ["out", r".\out dir", r"..\beside", r"a\..\b", "absolute"].iter().enumerate() {
            let root = root.join(n.to_string());
            s.spawn(move || {
                let (bin, from) = (root.join("bin"), root.join("caller"));
                for f in ["bin/x", "caller/x", "core/target/release/ely.exe", "tailnet/x", "app/.nsh/out/Ely/Ely.exe", "packaging/windows/installer.nsi"] {
                    fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
                    fs::write(root.join(f), "").unwrap();
                }
                fs::write(root.join("app/nsh.json"), r#"{"version":"1.2.3"}"#).unwrap();
                fs::copy(repo("packaging/windows/package.ps1"), root.join("packaging/windows/package.ps1")).unwrap();
                let target = serde_json::json!({ "target_directory": root.join(r"core\target") });
                fs::write(bin.join("cargo.ps1"), format!("if ($args[0] -eq 'metadata') {{ '{target}' }}\nexit 0\n")).unwrap();
                fs::write(bin.join("go.ps1"), "for ($i = 0; $i -lt $args.Count; $i++) { if ($args[$i] -eq '-o') { Set-Content $args[$i + 1] 'x' } }\nexit 0\n").unwrap();
                fs::write(bin.join("nsh.ps1"), "exit 0\n").unwrap();
                fs::write(bin.join("makensis.ps1"), MAKENSIS).unwrap();
                let system = r"C:\Windows\System32";
                let (given, want) = if *out == "absolute" { (root.join("abs").display().to_string(), root.join("abs")) } else { (out.to_string(), from.join(out)) };
                let run = Command::new(format!(r"{system}\WindowsPowerShell\v1.0\powershell.exe"))
                    .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(root.join(r"packaging\windows\package.ps1"))
                    .args(["-Version", "v1.2.3", "-OutDir", &given])
                    .current_dir(&from)
                    .env("PATH", format!("{};{system}", bin.display()))
                    .env("MAKENSIS", bin.join("makensis.ps1"))
                    .output()
                    .unwrap();
                assert!(run.status.success(), "{out}: {}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
                for f in ["Ely-1.2.3-windows-x64-setup.exe", "Ely-1.2.3-windows-x86_64.zip"] {
                    assert!(want.join(f).is_file(), "{out}: no {f} in {}", want.display());
                }
            });
        }
    });
    fs::remove_dir_all(&root).unwrap();
}

use std::path::Path;

use anyhow::Context;
use tracing::info;

use crate::text;

pub fn register(home: &Path) -> anyhow::Result<()> {
    let exe = std::env::current_exe()?;
    let target = write(home, &exe)?;
    info!(exe = %exe.display(), %target, "login autostart registered");
    Ok(())
}

fn failed(target: &str) -> String {
    text::ERR_AUTOSTART.replace("{path}", target)
}

#[cfg(unix)]
fn write_regular(path: &Path, body: String, target: &str) -> anyhow::Result<()> {
    use std::fs;
    use anyhow::bail;
    use tracing::warn;
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e).with_context(|| failed(target)),
        Ok(meta) if meta.is_file() => {}
        Ok(_) => {
            warn!(path = %path.display(), "login autostart file exists and is not a regular file; left untouched");
            bail!(failed(target))
        }
    }
    fs::write(path, body).with_context(|| failed(target))
}

#[cfg(target_os = "linux")]
fn write(home: &Path, exe: &Path) -> anyhow::Result<String> {
    use std::fs;
    use std::io::ErrorKind;
    let dir = home.join(".config/systemd/user");
    let unit = dir.join("ely.service");
    let link = dir.join("default.target.wants/ely.service");
    let target = unit.display().to_string();
    let exec = exe.display().to_string().replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%");
    let body = format!(
        "[Unit]\nDescription=Ely Core\n\n[Service]\nExecStart=\"{exec}\" up\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n"
    );
    fs::create_dir_all(dir.join("default.target.wants")).with_context(|| failed(&target))?;
    write_regular(&unit, body, &target)?;
    let want = Path::new("../ely.service");
    match fs::symlink_metadata(&link) {
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e).with_context(|| failed(&target)),
        Ok(_) if fs::read_link(&link).is_ok_and(|current| current == want) => return Ok(target),
        Ok(_) => {
            info!(link = %link.display(), "replacing stale login link");
            fs::remove_file(&link).with_context(|| failed(&target))?;
        }
    }
    std::os::unix::fs::symlink(want, &link).with_context(|| failed(&target))?;
    Ok(target)
}

#[cfg(target_os = "macos")]
fn write(home: &Path, exe: &Path) -> anyhow::Result<String> {
    use std::fs;
    let dir = home.join("Library/LaunchAgents");
    let plist = dir.join("dev.ely.core.plist");
    let target = plist.display().to_string();
    let exec = exe.display().to_string().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n<key>Label</key><string>dev.ely.core</string>\n<key>ProgramArguments</key><array><string>{exec}</string><string>up</string></array>\n<key>RunAtLoad</key><true/>\n</dict>\n</plist>\n"
    );
    fs::create_dir_all(&dir).with_context(|| failed(&target))?;
    write_regular(&plist, body, &target)?;
    Ok(target)
}

#[cfg(windows)]
fn write(_home: &Path, exe: &Path) -> anyhow::Result<String> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;
    // Tests point ELY_RUN_KEY at a scratch key under HKCU so they never rewrite the user's Run value.
    let key = std::env::var("ELY_RUN_KEY").ok().filter(|k| !k.is_empty()).unwrap_or_else(|| r"Software\Microsoft\Windows\CurrentVersion\Run".to_owned());
    let target = format!(r"HKCU\{key}\Ely");
    let (run, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(&key).with_context(|| failed(&target))?;
    let value = format!("conhost.exe --headless \"{}\" up", exe.display());
    run.set_value("Ely", &value).with_context(|| failed(&target))?;
    Ok(target)
}

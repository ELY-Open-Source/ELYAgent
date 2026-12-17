//! I33: on Windows an agent dies with the Core that started it, even when Core is killed.
#![cfg(windows)]
mod common;

use std::fs;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use common::{STUB, workdir};

const ELY: &str = env!("CARGO_BIN_EXE_ely");

/// `ely check` starts a copy of the stub; killing `ely` during the first prompt must end it, though it would outlive its closed stdin by 20 s, so the copy can be deleted at once.
#[test]
fn i33_an_agent_dies_with_a_killed_core() {
    let home = workdir("job-core");
    let data = home.join(".config").join("ely");
    fs::create_dir_all(&data).unwrap();
    let log = home.join("stub.log");
    let agent = home.join("agent.exe");
    fs::copy(STUB, &agent).unwrap();
    let command = [agent.to_str().unwrap(), "--delay", "30", "--linger", "20", "--log", log.to_str().unwrap()];
    let agents = serde_json::json!({"custom": [{"id": "stub", "name": "Stub", "detect": "ely-stub", "command": command}]});
    fs::write(data.join("agents.json"), agents.to_string()).unwrap();
    let mut core = Command::new(ELY)
        .args(["check", "stub"])
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let start = Instant::now();
    while !fs::read_to_string(&log).is_ok_and(|l| l.contains("start ")) {
        assert!(start.elapsed() < Duration::from_secs(60), "the stub never received its prompt");
        assert!(core.try_wait().unwrap().is_none(), "ely check ended before the prompt");
        std::thread::sleep(Duration::from_millis(20));
    }
    core.kill().unwrap();
    core.wait().unwrap();
    let killed = Instant::now();
    while let Err(e) = fs::remove_file(&agent) {
        assert!(killed.elapsed() < Duration::from_secs(3), "the agent outlived Core: {e}");
        std::thread::sleep(Duration::from_millis(50));
    }
    fs::remove_dir_all(&home).unwrap();
}

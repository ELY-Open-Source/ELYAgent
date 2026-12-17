//! I72 (B141): stopping a managed process tree ends every process in it.
mod common;

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use common::tree::ManagedTree;
#[cfg(unix)]
use common::write_exec;
use common::workdir;

/// Writes a chain of `depth` scripts in `dir`: level k marks `started<k>`, starts level k+1 in its tree, then marks `marker<k>` 4 s later; with `gone` level 1 marks `gone` and exits at once.
fn chain(dir: &Path, depth: usize, gone: bool) -> Command {
    for k in 1..=depth {
        #[cfg(windows)]
        {
            let next = if k < depth { format!("@start \"\" /b cmd /c \"%~dp0level{}.cmd\"\r\n", k + 1) } else { String::new() };
            let end = if gone && k == 1 { "@echo x > \"%~dp0gone\"\r\n".to_owned() } else { format!("@ping -n 5 127.0.0.1 >nul\r\n@echo late > \"%~dp0marker{k}\"\r\n") };
            fs::write(dir.join(format!("level{k}.cmd")), format!("@echo x > \"%~dp0started{k}\"\r\n{next}{end}")).unwrap();
        }
        #[cfg(unix)]
        {
            let next = if k < depth { format!("sh \"$(dirname \"$0\")/level{}\" &\n", k + 1) } else { String::new() };
            let end = if gone && k == 1 { "touch \"$(dirname \"$0\")/gone\"\n".to_owned() } else { format!("sleep 4\ntouch \"$(dirname \"$0\")/marker{k}\"\n") };
            write_exec(&dir.join(format!("level{k}")), &format!("#!/bin/sh\ntouch \"$(dirname \"$0\")/started{k}\"\n{next}{end}"));
        }
    }
    #[cfg(windows)]
    let mut cmd = {
        let mut cmd = Command::new("cmd");
        cmd.arg("/c").arg(format!(r"{}\level1.cmd", dir.to_string_lossy().trim_start_matches(r"\\?\")));
        cmd
    };
    #[cfg(unix)]
    let mut cmd = Command::new(dir.join("level1"));
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit());
    cmd
}

fn appear(path: &Path, within: Duration) {
    let start = Instant::now();
    while !path.exists() {
        assert!(start.elapsed() < within, "{} never appeared", path.display());
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// I72 (B141): stop ends every process still in a managed tree at depths 1 to 3, whether its leader already exited or still runs.
#[test]
fn managed_tree_stop_ends_every_process_at_any_depth() {
    let runs: Vec<_> = (1..=3usize)
        .flat_map(|depth| [false, true].map(move |gone| (depth, gone)))
        .map(|(depth, gone)| {
            std::thread::spawn(move || {
                let dir = workdir(&format!("t45-tree-{depth}-{gone}"));
                let mut tree = ManagedTree::spawn(chain(&dir, depth, gone));
                (1..=depth).for_each(|k| appear(&dir.join(format!("started{k}")), Duration::from_secs(20)));
                if gone {
                    appear(&dir.join("gone"), Duration::from_secs(20));
                    std::thread::sleep(Duration::from_millis(300));
                }
                tree.stop().unwrap();
                std::thread::sleep(Duration::from_secs(6));
                let late: Vec<usize> = (1..=depth).filter(|k| dir.join(format!("marker{k}")).exists()).collect();
                fs::remove_dir_all(&dir).unwrap();
                (depth, gone, late)
            })
        })
        .collect();
    for run in runs {
        let (depth, gone, late) = run.join().expect("tree run");
        assert!(late.is_empty(), "depth {depth}, leader gone {gone}: levels {late:?} outlived stop");
    }
}

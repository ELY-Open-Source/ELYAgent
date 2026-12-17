//! Process trees the tests start and must end whole.
#![allow(dead_code)]

use std::process::{Child, Command};

/// Spawns a child in its own process tree (Windows Job Object / Unix process group) and kills the whole tree before reaping the leader.
pub struct ManagedTree {
    child: Child,
    #[cfg(windows)]
    job: Option<ely::job::Tree>,
    exited: bool,
}

impl ManagedTree {
    pub fn spawn(mut cmd: Command) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use std::os::windows::process::CommandExt;
            const CREATE_SUSPENDED: u32 = 0x0000_0004;
            cmd.creation_flags(CREATE_SUSPENDED);
            let mut child = cmd.spawn().expect("spawn suspended process tree");
            let job = match ely::job::adopt(child.as_raw_handle(), child.id()) {
                Ok(j) => j,
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("adopt process tree into job object failed: {e}");
                }
            };
            Self { child, job: Some(job), exited: false }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
            let child = cmd.spawn().expect("spawn process group");
            Self { child, exited: false }
        }
    }

    pub fn stop(&mut self) -> Result<(), String> {
        if self.exited {
            return Ok(());
        }
        #[cfg(windows)]
        {
            drop(self.job.take());
            self.child.wait().map_err(|e| format!("wait process tree leader: {e}"))?;
            self.exited = true;
            Ok(())
        }
        #[cfg(unix)]
        {
            let pgid = self.child.id() as libc::pid_t;
            // Signal the whole group BEFORE reaping the leader so PGID stays pinned and cannot be reused.
            let rc = unsafe { libc::killpg(pgid, libc::SIGKILL) };
            if rc == 0 {
                self.child.wait().map_err(|e| format!("wait process group leader: {e}"))?;
                self.exited = true;
                return Ok(());
            }
            let err = std::io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::ESRCH) => {
                    self.child.wait().map_err(|e| format!("wait process group leader: {e}"))?;
                    self.exited = true;
                    Ok(())
                }
                Some(libc::EPERM) => {
                    // macOS returns EPERM when only a zombie leader remains in the group; reap it then confirm group is empty.
                    self.child.wait().map_err(|e| format!("wait zombie leader: {e}"))?;
                    self.exited = true;
                    let probe = unsafe { libc::killpg(pgid, 0) };
                    if probe != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                        Ok(())
                    } else {
                        Err(format!("killpg({pgid}, SIGKILL) returned EPERM and process group still exists"))
                    }
                }
                _ => {
                    let _ = self.child.wait();
                    self.exited = true;
                    Err(format!("killpg({pgid}, SIGKILL) failed: {err}"))
                }
            }
        }
    }
}

impl Drop for ManagedTree {
    fn drop(&mut self) {
        if let Err(e) = self.stop() {
            eprintln!("ManagedTree cleanup failed: {e}");
        }
    }
}

use std::ffi::c_void;
use std::os::windows::io::RawHandle;
use std::sync::OnceLock;

use tracing::{info, warn};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

static JOB: OnceLock<Result<(), String>> = OnceLock::new();

fn os(call: &str) -> String {
    format!("{call}: {}", std::io::Error::last_os_error())
}

fn kill_on_close() -> Result<HANDLE, String> {
    // SAFETY: plain Win32 calls with valid arguments; the caller owns the returned handle.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(os("CreateJobObjectW"));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        if SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const limits).cast::<c_void>(), size) == 0 {
            let e = os("SetInformationJobObject");
            CloseHandle(job);
            return Err(e);
        }
        Ok(job)
    }
}

/// Puts this process in a kill-on-close Job Object; agents inherit it and die when this process exits.
pub fn contain() -> Result<(), String> {
    JOB.get_or_init(|| {
        let job = kill_on_close()?;
        // SAFETY: the job handle stays open for the process lifetime, so the job lives as long as Core.
        if unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
            return Err(os("AssignProcessToJobObject"));
        }
        info!("process contained in kill-on-close job object");
        Ok(())
    })
    .clone()
}

/// A kill-on-close job that holds one short-lived process tree; dropping it ends the tree.
pub struct Tree(HANDLE);

// SAFETY: a job handle is a kernel object handle; Win32 allows closing it from any thread.
unsafe impl Send for Tree {}

impl Drop for Tree {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreateJobObjectW and is closed once.
        if unsafe { CloseHandle(self.0) } == 0 {
            warn!("{}", os("CloseHandle job"));
        }
    }
}

/// Moves a child started with CREATE_SUSPENDED into its own job, then resumes it, so no descendant escapes.
pub fn adopt(process: RawHandle, pid: u32) -> Result<Tree, String> {
    let tree = Tree(kill_on_close()?);
    // SAFETY: `process` is a live child handle; snapshot and thread handles are closed after use.
    unsafe {
        if AssignProcessToJobObject(tree.0, process.cast()) == 0 {
            return Err(os("AssignProcessToJobObject"));
        }
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(os("CreateToolhelp32Snapshot"));
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut resumed = 0;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    if ResumeThread(thread) != u32::MAX {
                        resumed += 1;
                    }
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        if resumed == 0 {
            return Err(format!("no thread of process {pid} resumed: {}", std::io::Error::last_os_error()));
        }
    }
    Ok(tree)
}

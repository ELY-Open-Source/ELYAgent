use std::ffi::c_void;
use std::sync::OnceLock;

use tracing::info;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::GetCurrentProcess;

use super::event::AcpError;

static JOB: OnceLock<Result<(), String>> = OnceLock::new();

/// Puts this process in a kill-on-close Job Object; agents inherit it and die when this process exits.
pub fn contain() -> Result<(), AcpError> {
    JOB.get_or_init(create).clone().map_err(AcpError::ProcessGroup)
}

fn create() -> Result<(), String> {
    let os = |call: &str| format!("{call}: {}", std::io::Error::last_os_error());
    // SAFETY: plain Win32 calls with valid arguments; the job handle stays open for the process lifetime.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(os("CreateJobObjectW"));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        if SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const limits).cast::<c_void>(), size) == 0 {
            return Err(os("SetInformationJobObject"));
        }
        if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            return Err(os("AssignProcessToJobObject"));
        }
    }
    info!("process contained in kill-on-close job object");
    Ok(())
}

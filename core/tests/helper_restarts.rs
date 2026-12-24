//! I96: how soon Core starts a Tailscale helper again that dies; this binary has a single test, since the helper is named by an environment variable.

mod common;

use std::ffi::OsString;
use std::fs;
use std::time::{Duration, Instant};

use ely::link::SavedLink;
use ely::server::Core;

/// I96: a helper that reports its port and exits at once is started again after 0.5, 1, then 2 s, not every 0.5 s.
#[tokio::test(flavor = "multi_thread")]
async fn i96_a_helper_that_dies_once_started_backs_off() {
    // SAFETY: set before Core or any other thread of this single test reads the environment.
    unsafe { std::env::set_var("ELY_TAILNET_BIN", env!("CARGO_BIN_EXE_ely-tailnet-stub")) };
    let dir = common::workdir("helper-restarts");
    fs::create_dir(dir.join("tailnet")).unwrap();
    fs::write(dir.join("tailnet/mock_state.json"), r#"{"exit_once_started": true}"#).unwrap();
    SavedLink::Tailscale.save(&dir).unwrap();
    let core = Core::open(&dir, &dir, "tok".into(), OsString::new()).unwrap();
    let _listener = core.listen(&dir).await.unwrap();
    core.start_link();
    let began = Instant::now();
    let starts = loop {
        let starts: Vec<u64> = fs::read_to_string(dir.join("tailnet/starts")).unwrap_or_default().lines().filter_map(|l| l.parse().ok()).collect();
        if starts.len() >= 4 {
            break starts;
        }
        assert!(began.elapsed() < Duration::from_secs(30), "started {} times in 30 s", starts.len());
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    core.stop_link();
    drop(core);
    let gaps: Vec<u64> = starts.windows(2).map(|w| w[1] - w[0]).collect();
    assert!(gaps.iter().zip([500, 1000, 2000]).all(|(gap, least)| *gap >= least), "started again after {gaps:?} ms");
    fs::remove_dir_all(&dir).unwrap();
}

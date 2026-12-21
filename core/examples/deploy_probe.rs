use std::path::PathBuf;
use std::time::Duration;

use anyhow::{bail, ensure};
use ely::link::{deploy_hub, issue_code, pair_cloudflare, settled};
use ely::protocol::ErrorKind;
use tokio::sync::watch;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: deploy_probe <hub dir> <worker name>";

/// Deploys the bundled hub as a throwaway worker, checks cancel, the secret reuse and rotation, two pairing codes that pair, then deletes the worker.
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(EnvFilter::builder().with_default_directive(LevelFilter::INFO.into()).from_env_lossy()).init();
    let mut args = std::env::args().skip(1);
    let (Some(dir), Some(name)) = (args.next().map(PathBuf::from), args.next()) else { bail!(USAGE) };
    ensure!(name != ely::link::HUB_NAME, "use a throwaway worker name, not {}", ely::link::HUB_NAME);
    let step = |s| println!("STEP {s:?}");

    let (cancel, cancelled) = watch::channel(false);
    let canceller = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        cancel.send_replace(true);
    });
    let early = deploy_hub(&dir, &name, cancelled, &step).await;
    canceller.await?;
    ensure!(matches!(&early, Err(f) if f.kind == ErrorKind::Cancelled), "cancel did not end the deploy: {:?}", early.as_ref().map(|d| &d.url));
    println!("CANCEL ok");

    let (_keep, mut never) = watch::channel(false);
    let first = deploy_hub(&dir, &name, never.clone(), &step).await.map_err(|f| anyhow::anyhow!("{f:?}"))?;
    println!("DEPLOYED {}", first.url);
    let again = deploy_hub(&dir, &name, never.clone(), &step).await.map_err(|f| anyhow::anyhow!("{f:?}"))?;
    ensure!(again.url == first.url && again.secret == first.secret && !again.fresh, "a second deploy changed the URL or secret");
    println!("REDEPLOY reused the secret");
    std::fs::write(dir.join("secret"), "stale")?;
    let hub = deploy_hub(&dir, &name, never.clone(), &step).await.map_err(|f| anyhow::anyhow!("{f:?}"))?;
    ensure!(hub.fresh && hub.secret != "stale" && std::fs::read_to_string(dir.join("secret"))? == hub.secret, "a refused saved secret was not replaced");
    println!("ROTATE replaced a secret the hub refused");
    let (url, code, secret) = (hub.url.as_str(), hub.code.0.as_str(), hub.secret.as_str());
    let (phone, minutes) = settled(hub.fresh, &mut never, || issue_code(url, secret)).await.map_err(|f| anyhow::anyhow!("{f:?}"))?;
    println!("CODES {code} and {phone} for {minutes} min");
    settled(false, &mut never, || async { pair_cloudflare(url, code, "deploy-probe").await.map_err(|e| e.into_failure()) }).await.map_err(|f| anyhow::anyhow!("{f:?}"))?;
    println!("PAIRED");
    pair_cloudflare(url, &phone, "deploy-probe-phone").await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    println!("PAIRED with the second code");
    Ok(())
}

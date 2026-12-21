//! `link.deploy`: deploys the bundled hub with a pinned wrangler, sets or reuses its secret, and issues pairing codes.

use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;
use tracing::{info, warn};

use crate::protocol::{DeployStep, ErrorKind, Failure};
use crate::remote::normalize_base;
use crate::{home, text};

/// The worker name in the bundled `wrangler.jsonc`.
pub const HUB_NAME: &str = "ely-hub";
const PACKAGE: &str = include_str!("../../../hub-cloudflare/package.json");
const FILES: [(&str, &str); 5] = [
    ("wrangler.jsonc", include_str!("../../../hub-cloudflare/wrangler.jsonc")),
    ("src/index.ts", include_str!("../../../hub-cloudflare/src/index.ts")),
    ("src/crypto.ts", include_str!("../../../hub-cloudflare/src/crypto.ts")),
    ("src/wire.ts", include_str!("../../../hub-cloudflare/src/wire.ts")),
    ("src/page.ts", include_str!("../../../hub-cloudflare/src/page.ts")),
];
const OUTPUT_TAIL: usize = 2000;
/// How long a just deployed hub or just set secret may take to reach the edge.
const SETTLE: Duration = Duration::from_secs(90);
const SETTLE_EVERY: Duration = Duration::from_secs(3);

fn fail(kind: ErrorKind, message: String) -> Failure {
    Failure { kind, message }
}

/// The wrangler version `hub-cloudflare/package.json` pins.
fn wrangler() -> Result<String, Failure> {
    let package: serde_json::Value = serde_json::from_str(PACKAGE).map_err(|e| fail(ErrorKind::Io, format!("hub package.json: {e}")))?;
    let version = package.pointer("/devDependencies/wrangler").and_then(|v| v.as_str()).ok_or_else(|| fail(ErrorKind::Io, "hub package.json pins no wrangler".to_owned()))?;
    Ok(format!("wrangler@{version}"))
}

/// The last characters of what a command printed, stdout then stderr.
fn tail(out: &Output) -> String {
    let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let text = text.trim();
    let skip = (text.len().saturating_sub(OUTPUT_TAIL)..=text.len()).find(|at| text.is_char_boundary(*at)).unwrap_or(text.len());
    text[skip..].to_owned()
}

async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    if cancel.wait_for(|c| *c).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// The failure a cancelled deploy ends with.
pub fn cancel_failure() -> Failure {
    fail(ErrorKind::Cancelled, text::ERR_DEPLOY_CANCELLED.to_owned())
}

/// Runs `work` unless the deploy is cancelled first.
pub async fn unless_cancelled<T>(cancel: &mut watch::Receiver<bool>, work: impl Future<Output = Result<T, Failure>>) -> Result<T, Failure> {
    tokio::select! {
        out = work => out,
        () = cancelled(cancel) => Err(cancel_failure()),
    }
}

/// Runs `npx -y wrangler@<pinned> <args>` in `hub` without a window; cancelling ends its whole process tree.
async fn run(hub: &Path, args: &[&str], input: Option<&str>, envs: &[(&str, &Path)], cancel: &mut watch::Receiver<bool>) -> Result<Output, Failure> {
    let npx = which::which("npx").map_err(|e| fail(ErrorKind::MissingExecutable, text::ERR_DEPLOY_NPX.replace("{error}", &e.to_string())))?;
    let mut cmd = tokio::process::Command::new(&npx);
    cmd.arg("-y").arg(wrangler()?).args(args).current_dir(hub).env("WRANGLER_HIDE_BANNER", "true").env("FORCE_COLOR", "0").env("NO_COLOR", "1");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    info!(?args, "deploy: running wrangler");
    let mut child = cmd.spawn().map_err(|e| fail(ErrorKind::MissingExecutable, text::ERR_DEPLOY_NPX.replace("{error}", &format!("{}: {e}", npx.display()))))?;
    let pid = child.id().ok_or_else(|| fail(ErrorKind::Io, "wrangler exited before it was tracked".to_owned()))?;
    #[cfg(windows)]
    let _tree = crate::job::adopt(child.raw_handle().ok_or_else(|| fail(ErrorKind::Io, "wrangler has no process handle".to_owned()))?, pid).map_err(|e| fail(ErrorKind::Io, e))?;
    #[cfg(unix)]
    let _tree = crate::agents::Group(Some(pid));
    if let Some(input) = input {
        let mut stdin = child.stdin.take().ok_or_else(|| fail(ErrorKind::Io, "wrangler has no stdin".to_owned()))?;
        stdin.write_all(input.as_bytes()).await.map_err(|e| fail(ErrorKind::Io, format!("write to wrangler: {e}")))?;
    }
    tokio::select! {
        out = child.wait_with_output() => out.map_err(|e| fail(ErrorKind::Io, format!("wait for wrangler: {e}"))),
        () = cancelled(cancel) => {
            info!(?args, "deploy: cancelled; ending wrangler");
            Err(cancel_failure())
        }
    }
}

/// Runs a wrangler command that must succeed.
async fn must(hub: &Path, args: &[&str], input: Option<&str>, envs: &[(&str, &Path)], cancel: &mut watch::Receiver<bool>) -> Result<Output, Failure> {
    let out = run(hub, args, input, envs, cancel).await?;
    if out.status.success() {
        return Ok(out);
    }
    let output = tail(&out);
    warn!(?args, status = %out.status, %output, "deploy: wrangler failed");
    Err(fail(ErrorKind::Upstream, text::ERR_DEPLOY_STEP.replace("{command}", args[0]).replace("{output}", &output)))
}

/// The first https target of the `deploy` entry in wrangler's ND-JSON output file.
pub fn deployed_url(ndjson: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Entry {
        #[serde(rename = "type")]
        kind: String,
        #[serde(default)]
        targets: Vec<String>,
    }
    ndjson.lines().filter_map(|l| serde_json::from_str::<Entry>(l).ok()).filter(|e| e.kind == "deploy").flat_map(|e| e.targets).find_map(|t| normalize_base(&t).ok().filter(|u| u.starts_with("https://")))
}

/// Whether `wrangler secret list --format json` names `HUB_SECRET`.
pub fn has_secret(json: &str) -> Result<bool, String> {
    #[derive(Deserialize)]
    struct Secret {
        name: String,
    }
    let list: Vec<Secret> = serde_json::from_str(json.trim()).map_err(|e| format!("secret list: {e}"))?;
    Ok(list.iter().any(|s| s.name == "HUB_SECRET"))
}

/// A deployed hub: its URL, `HUB_SECRET`, a first pairing code with when it expires (Unix ms), and whether the secret was just set.
pub struct Deployed {
    pub url: String,
    pub secret: String,
    pub code: (String, u64),
    pub fresh: bool,
}

/// Signs in when needed, writes the bundled hub to `hub`, deploys it as `name`, and sets `HUB_SECRET`: the one saved in `hub/secret` while the hub holds one and accepts it, else a new one.
pub async fn deploy_hub(hub: &Path, name: &str, mut cancel: watch::Receiver<bool>, step: &(dyn Fn(DeployStep) + Sync)) -> Result<Deployed, Failure> {
    let io = |what: &str, e: std::io::Error| fail(ErrorKind::Io, format!("{what}: {e}"));
    let hub = &std::path::absolute(hub).map_err(|e| io("hub folder path", e))?;
    std::fs::create_dir_all(hub.join("src")).map_err(|e| io("create hub folder", e))?;
    if !run(hub, &["whoami", "--json"], None, &[], &mut cancel).await?.status.success() {
        step(DeployStep::Login);
        must(hub, &["login"], None, &[], &mut cancel).await?;
    }
    step(DeployStep::Deploy);
    for (file, body) in FILES {
        home::write_file(&hub.join(file), body.as_bytes()).map_err(|e| io(file, e))?;
    }
    let out: PathBuf = hub.join("deploy.ndjson");
    if let Err(e) = std::fs::remove_file(&out)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        return Err(io("remove old deploy output", e));
    }
    must(hub, &["deploy", "--name", name], None, &[("WRANGLER_OUTPUT_FILE_PATH", &out)], &mut cancel).await?;
    let ndjson = std::fs::read_to_string(&out).map_err(|e| io("read deploy output", e))?;
    let url = deployed_url(&ndjson).ok_or_else(|| fail(ErrorKind::Upstream, text::ERR_DEPLOY_NO_URL.to_owned()))?;
    info!(%url, "deploy: hub deployed");
    step(DeployStep::Secret);
    let saved = hub.join("secret");
    let local = match std::fs::read_to_string(&saved) {
        Ok(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        Ok(_) => None,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(io("read hub secret", e)),
    };
    let listed = must(hub, &["secret", "list", "--name", name, "--format", "json"], None, &[], &mut cancel).await?;
    let remote = has_secret(&String::from_utf8_lossy(&listed.stdout)).map_err(|e| fail(ErrorKind::Upstream, e))?;
    if let Some(secret) = &local
        && remote
    {
        match settled(false, &mut cancel, || issue_code(&url, secret)).await {
            Ok(code) => {
                info!("deploy: reusing the saved HUB_SECRET");
                return Ok(Deployed { url, secret: secret.clone(), code, fresh: false });
            }
            Err(e) if e.kind == ErrorKind::Forbidden => warn!("deploy: the hub refuses the saved HUB_SECRET; setting a new one"),
            Err(e) => return Err(e),
        }
    }
    if local.is_some() && !remote {
        info!("deploy: the hub holds no HUB_SECRET; replacing the saved one");
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| fail(ErrorKind::Io, format!("generate hub secret: {e}")))?;
    let secret = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    must(hub, &["secret", "put", "HUB_SECRET", "--name", name], Some(&secret), &[], &mut cancel).await?;
    home::write_file(&saved, secret.as_bytes()).map_err(|e| io("save hub secret", e))?;
    info!("deploy: HUB_SECRET set");
    let code = settled(true, &mut cancel, || issue_code(&url, &secret)).await?;
    Ok(Deployed { url, secret, code, fresh: true })
}

/// Sends `ask` to a just-deployed hub until it answers: retries a hub error, and when `fresh` a refused secret, while the new version and secret reach every edge.
pub async fn settled<T, F: Future<Output = Result<T, Failure>>>(fresh: bool, cancel: &mut watch::Receiver<bool>, mut ask: impl FnMut() -> F) -> Result<T, Failure> {
    let start = tokio::time::Instant::now();
    loop {
        match unless_cancelled(cancel, ask()).await {
            Err(e) if (e.kind == ErrorKind::Upstream || (fresh && e.kind == ErrorKind::Forbidden)) && start.elapsed() < SETTLE => {
                info!(error = %e.message, "deploy: the hub is not ready yet; asking again");
                unless_cancelled(cancel, async {
                    tokio::time::sleep(SETTLE_EVERY).await;
                    Ok(())
                })
                .await?;
            }
            done => return done,
        }
    }
}

/// Pairs this machine with a just-deployed hub, first with `code`; each retry asks for a new code, as the hub may have used up the last one before its answer was lost, and when `fresh` waits out a refused secret too.
pub async fn pair_hub(url: &str, secret: &str, code: String, name: &str, fresh: bool, cancel: &mut watch::Receiver<bool>) -> Result<super::SavedLink, Failure> {
    let mut first = Some(code);
    settled(fresh, cancel, || {
        let first = first.take();
        async move {
            let code = match first {
                Some(code) => code,
                None => issue_code(url, secret).await?.0,
            };
            super::pair_cloudflare(url, &code, name).await.map_err(super::LinkError::into_failure)
        }
    })
    .await
}

/// Asks the hub at `url` for a pairing code with its secret; returns the code and when it expires (Unix ms), counted from before the hub issued it.
pub async fn issue_code(url: &str, secret: &str) -> Result<(String, u64), Failure> {
    let asked = crate::server::unix_ms();
    #[derive(Deserialize)]
    struct Issued {
        code: String,
        minutes: u32,
    }
    let failed = |e: String| fail(ErrorKind::Upstream, text::ERR_DEPLOY_CODE.replace("{error}", &e));
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(super::PAIR_TIMEOUT)
        .build()
        .map_err(|e| failed(e.to_string()))?;
    let res = http
        .post(format!("{url}/"))
        .bearer_auth(secret)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&[("action", "code")])
        .send()
        .await
        .map_err(|e| failed(e.to_string()))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| failed(e.to_string()))?;
    if !status.is_success() {
        let said: String = body.chars().take(500).collect();
        warn!(%status, body = %said, "deploy: hub refused a pairing code");
        let kind = if matches!(status, reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN) { ErrorKind::Forbidden } else { ErrorKind::Upstream };
        return Err(fail(kind, text::ERR_DEPLOY_CODE.replace("{error}", &format!("HTTP {status}: {said}"))));
    }
    let issued: Issued = serde_json::from_str(&body).map_err(|e| failed(format!("invalid hub reply: {e}")))?;
    Ok((issued.code, asked + u64::from(issued.minutes) * 60_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake hub that issues codes after `delay`, refuses the first `refusals` code requests with 403, and answers the first pairing with 502 after using its code up.
    #[derive(Default)]
    struct Hub {
        issued: u8,
        refusals: u8,
        delay: u64,
        open: std::collections::HashSet<String>,
        pairs: Vec<(String, u16)>,
        last: u64,
    }

    async fn fake(hub: Hub) -> (String, std::sync::Arc<std::sync::Mutex<Hub>>) {
        use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
        use std::sync::{Arc, Mutex};
        type Shared = State<Arc<Mutex<Hub>>>;
        async fn code(State(hub): Shared, head: axum::http::HeaderMap) -> (StatusCode, Json<serde_json::Value>) {
            assert_eq!(head.get("authorization").and_then(|v| v.to_str().ok()), Some("Bearer s3cret"));
            let (delay, code) = {
                let mut h = hub.lock().unwrap();
                if h.refusals > 0 {
                    h.refusals -= 1;
                    return (StatusCode::FORBIDDEN, Json(serde_json::json!({})));
                }
                h.issued += 1;
                h.last = crate::server::unix_ms();
                let code = format!("AAAAAAA{}", h.issued + 1);
                h.open.insert(code.clone());
                (h.delay, code)
            };
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            (StatusCode::OK, Json(serde_json::json!({ "code": code, "minutes": 10 })))
        }
        async fn pair(State(hub): Shared, Json(body): Json<serde_json::Value>) -> (StatusCode, Json<serde_json::Value>) {
            let mut hub = hub.lock().unwrap();
            let code = body["code"].as_str().unwrap().to_owned();
            let status = match (hub.open.remove(&code), hub.pairs.len()) {
                (false, _) => StatusCode::UNAUTHORIZED,
                (true, 0) => StatusCode::BAD_GATEWAY,
                (true, _) => StatusCode::OK,
            };
            hub.pairs.push((code, status.as_u16()));
            (status, Json(serde_json::json!({ "id": "m-1", "kind": "machine", "name": "pc", "token": "t" })))
        }
        let hub = Arc::new(Mutex::new(hub));
        let app = Router::new().route("/", post(code)).route("/api/pair", post(pair)).with_state(hub.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, hub)
    }

    #[tokio::test]
    async fn a_pairing_retry_takes_a_new_code_when_the_hub_used_up_the_last() {
        for (fresh, refusals) in [(false, 0), (true, 1)] {
            let open = std::collections::HashSet::from(["AAAAAAA2".to_owned()]);
            let (url, hub) = fake(Hub { issued: 1, refusals, open, ..Hub::default() }).await;
            let (_keep, mut cancel) = watch::channel(false);
            let saved = pair_hub(&url, "s3cret", "AAAAAAA2".to_owned(), "pc", fresh, &mut cancel).await.unwrap();
            assert!(matches!(saved, super::super::SavedLink::Cloudflare { ref id, .. } if id == "m-1"));
            assert_eq!(hub.lock().unwrap().pairs, vec![("AAAAAAA2".to_owned(), 502), ("AAAAAAA3".to_owned(), 200)]);
        }
    }

    #[tokio::test]
    async fn a_pairing_code_expires_counted_from_before_the_hub_issued_it() {
        let (url, hub) = fake(Hub { delay: 1500, ..Hub::default() }).await;
        let (code, expires) = issue_code(&url, "s3cret").await.unwrap();
        assert_eq!(code, "AAAAAAA2");
        assert!(expires <= hub.lock().unwrap().last + 600_000, "{expires} {}", hub.lock().unwrap().last);
    }

    #[tokio::test(start_paused = true)]
    async fn settled_retries_only_what_the_edge_can_still_change() {
        let (_keep, mut cancel) = watch::channel(false);
        let hub_error = || fail(ErrorKind::Upstream, "HTTP 500".to_owned());
        let refused = || fail(ErrorKind::Forbidden, "HTTP 403".to_owned());
        let mut asked = 0;
        let out = settled(false, &mut cancel, || {
            asked += 1;
            let n = asked;
            async move { if n < 3 { Err(hub_error()) } else { Ok(n) } }
        })
        .await;
        assert_eq!(out, Ok(3));
        let mut asked = 0;
        let out = settled(false, &mut cancel, || {
            asked += 1;
            async { Err::<(), _>(refused()) }
        })
        .await;
        assert_eq!((out.map_err(|f| f.kind), asked), (Err(ErrorKind::Forbidden), 1));
        let mut asked = 0;
        let out = settled(true, &mut cancel, || {
            asked += 1;
            let n = asked;
            async move { if n < 2 { Err(refused()) } else { Ok(n) } }
        })
        .await;
        assert_eq!(out, Ok(2));
        let mut asked = 0;
        let out = settled(true, &mut cancel, || {
            asked += 1;
            async { Err::<(), _>(fail(ErrorKind::InvalidCode, "code".to_owned())) }
        })
        .await;
        assert_eq!((out.map_err(|f| f.kind), asked), (Err(ErrorKind::InvalidCode), 1));
        let out = settled(false, &mut cancel, || async { Err::<(), _>(hub_error()) }).await;
        assert_eq!(out.map_err(|f| f.kind), Err(ErrorKind::Upstream));
    }

    #[test]
    fn deployed_url_takes_the_https_target_of_the_deploy_entry() {
        let out = "{\"type\":\"wrangler-session\",\"version\":1}\n{\"type\":\"deploy\",\"version\":1,\"targets\":[\"https://ely-hub.me.workers.dev\"]}\n";
        assert_eq!(deployed_url(out).as_deref(), Some("https://ely-hub.me.workers.dev"));
        assert_eq!(deployed_url("{\"type\":\"deploy\",\"targets\":[]}\n"), None);
        assert_eq!(deployed_url("{\"type\":\"deploy\",\"targets\":[\"http://example.com\"]}\n"), None);
        assert_eq!(deployed_url("not json\n"), None);
    }

    #[test]
    fn has_secret_reads_the_secret_list() {
        assert_eq!(has_secret("[]"), Ok(false));
        assert_eq!(has_secret("[\n  {\n    \"name\": \"HUB_SECRET\",\n    \"type\": \"secret_text\"\n  }\n]\n"), Ok(true));
        assert!(has_secret("oops").is_err());
    }

    #[test]
    fn the_bundled_hub_pins_wrangler_and_names_the_worker() {
        assert!(wrangler().is_ok_and(|w| w.starts_with("wrangler@4.")));
        assert!(FILES[0].1.contains(&format!("\"name\": \"{HUB_NAME}\"")));
    }
}

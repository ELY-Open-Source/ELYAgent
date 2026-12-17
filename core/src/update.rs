//! `update.check`: the latest GitHub release against this Core's version; nothing is downloaded or installed.

use std::time::Duration;

use serde::Deserialize;
use tracing::{info, warn};

use crate::protocol::{ErrorKind, Failure, Release};

const LATEST: &str = "https://api.github.com/repos/ELY-Open-Source/ELYAgent/releases/latest";
const CURRENT: &str = env!("CARGO_PKG_VERSION");

#[derive(Deserialize)]
struct Latest {
    tag_name: String,
    html_url: String,
}

pub async fn check() -> Result<Release, Failure> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("ely/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| fail(ErrorKind::Io, format!("update check client: {e}")))?;
    let resp = client
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| fail(ErrorKind::Upstream, format!("GitHub releases unreachable: {e}")))?;
    let status = resp.status();
    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        warn!(%status, "update check rate limited by GitHub");
        return Err(fail(ErrorKind::RateLimited, format!("GitHub releases rate limited ({status})")));
    }
    if !status.is_success() {
        warn!(%status, "update check failed");
        return Err(fail(ErrorKind::Upstream, format!("GitHub releases answered {status}")));
    }
    let latest: Latest = resp.json().await.map_err(|e| fail(ErrorKind::Upstream, format!("GitHub release reply: {e}")))?;
    release(latest, CURRENT)
}

fn release(l: Latest, current: &str) -> Result<Release, Failure> {
    let latest = l.tag_name.strip_prefix('v').unwrap_or(&l.tag_name).to_owned();
    let newer = parse(&latest)? > parse(current)?;
    info!(current, latest = %latest, newer, "update checked");
    Ok(Release { current: current.to_owned(), latest, url: l.html_url, newer })
}

fn parse(version: &str) -> Result<(u64, u64, u64), Failure> {
    let bad = || fail(ErrorKind::Upstream, format!("release version is not x.y.z: {version:?}"));
    let mut parts = version.split('.').map(|p| match p.bytes().all(|b| b.is_ascii_digit()) {
        true => p.parse::<u64>().map_err(|_| bad()),
        false => Err(bad()),
    });
    let triple = (parts.next().ok_or_else(bad)??, parts.next().ok_or_else(bad)??, parts.next().ok_or_else(bad)??);
    if parts.next().is_some() {
        return Err(bad());
    }
    Ok(triple)
}

fn fail(kind: ErrorKind, message: String) -> Failure {
    Failure { kind, message }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn latest(tag: &str) -> Latest {
        Latest { tag_name: tag.to_owned(), html_url: format!("https://github.com/ELY-Open-Source/ELYAgent/releases/tag/{tag}") }
    }

    #[test]
    fn newer_tag_is_offered_with_its_page() {
        let r = release(latest("v0.1.10"), "0.1.9").unwrap();
        assert!(r.newer);
        assert_eq!((r.current.as_str(), r.latest.as_str()), ("0.1.9", "0.1.10"));
        assert!(r.url.ends_with("/tag/v0.1.10"));
    }

    #[test]
    fn same_or_older_tag_is_not_newer() {
        assert!(!release(latest("v0.1.0"), "0.1.0").unwrap().newer);
        assert!(!release(latest("0.0.9"), "0.1.0").unwrap().newer);
    }

    #[test]
    fn malformed_tag_fails_upstream() {
        for tag in ["nightly", "v0.1", "v0.1.1-rc1", "v0.1.1.2", "v0.1.+2", "v0..1", "v 0.1.1"] {
            assert_eq!(release(latest(tag), "0.1.0").unwrap_err().kind, ErrorKind::Upstream, "{tag}");
        }
    }

    /// I34: every text of up to 6 symbols parses exactly when it is three non-empty runs of ASCII digits joined by dots, each fitting u64.
    #[test]
    fn i34_parse_accepts_exactly_three_ascii_digit_parts() {
        let symbols = ["0", "1", "9", ".", "a", "+", "²", "١"];
        let mut texts = vec![String::new()];
        let mut layer = vec![String::new()];
        for _ in 0..6 {
            layer = layer.iter().flat_map(|t| symbols.iter().map(move |s| format!("{t}{s}"))).collect();
            texts.extend(layer.iter().cloned());
        }
        let max = u64::MAX.to_string();
        let over = "18446744073709551616";
        texts.extend([format!("{max}.0.{max}"), format!("{over}.0.0"), format!("0.{over}.0"), format!("00{max}.1.2")]);
        for text in &texts {
            let parts: Vec<&str> = text.split('.').collect();
            let want = parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u64>().is_ok());
            assert_eq!(parse(text).is_ok(), want, "{text:?}");
        }
    }

    /// I34: newer is a strict total order over all versions with parts up to 3 and at the u64 edges.
    #[test]
    fn i34_newer_is_a_strict_total_order() {
        let parts = [0u64, 1, 2, 3, u64::MAX - 1, u64::MAX];
        let mut versions = Vec::new();
        for a in parts {
            for b in parts {
                versions.extend(parts.iter().map(|c| format!("{a}.{b}.{c}")));
            }
        }
        let newer = |a: &str, b: &str| release(latest(&format!("v{a}")), b).unwrap().newer;
        let table: Vec<Vec<bool>> = versions.iter().map(|a| versions.iter().map(|b| newer(a, b)).collect()).collect();
        let n = versions.len();
        for i in 0..n {
            assert!(!table[i][i], "{} newer than itself", versions[i]);
            for j in 0..n {
                assert_eq!(u8::from(table[i][j]) + u8::from(table[j][i]) + u8::from(i == j), 1, "{} vs {}", versions[i], versions[j]);
                for k in 0..n {
                    assert!(!(table[i][j] && table[j][k]) || table[i][k], "{} > {} > {}", versions[i], versions[j], versions[k]);
                }
            }
        }
    }
}

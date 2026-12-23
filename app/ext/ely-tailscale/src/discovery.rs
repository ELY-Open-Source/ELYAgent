use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

pub const TAILNET_PORT: u16 = 7710;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiscoveredMachine {
    pub id: String,
    pub name: String,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TailscaleStatus {
    pub state: String,
    pub online: bool,
    pub expired: bool,
    pub login: String,
    pub auth_url: String,
    pub self_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerLookupError {
    BadId,
    Expired,
    Offline,
    NotFound,
    PeerOffline,
}

/// Monotonic login state for one embedded node lifetime; once logged in, stale non-online snapshots never clear it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoginRecord {
    pub had_login: bool,
    pub persisted_login: String,
}

impl LoginRecord {
    pub fn from_persisted(login: String) -> Self {
        let trimmed = login.trim().to_owned();
        Self { had_login: !trimmed.is_empty(), persisted_login: trimmed }
    }

    /// Records an observed status; returns the login to persist when newly observed or changed.
    pub fn observe(&mut self, online: bool, login: &str) -> Option<String> {
        let trimmed = login.trim();
        if !online || trimmed.is_empty() {
            return None;
        }
        self.had_login = true;
        if self.persisted_login != trimmed { Some(trimmed.to_owned()) } else { None }
    }

    pub fn mark_persisted(&mut self, login: &str) {
        self.persisted_login = login.to_owned();
    }
}

pub fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Sanitizes a phone device name into a valid Tailscale hostname that never starts with `ely-`.
pub fn mobile_hostname(raw: &str) -> String {
    let short = raw.trim().split('.').next().unwrap_or("").to_ascii_lowercase();
    let mut slug = String::new();
    let mut prev_dash = false;
    for b in short.bytes() {
        if b.is_ascii_lowercase() || b.is_ascii_digit() {
            slug.push(b as char);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let without_ely = trimmed.strip_prefix("ely-").unwrap_or(trimmed).trim_matches('-');
    let mut host = if without_ely.is_empty() {
        "phone-mobile".to_owned()
    } else if without_ely.starts_with("phone-") || without_ely.starts_with("mobile-") {
        without_ely.to_owned()
    } else {
        format!("phone-{without_ely}")
    };
    if host.len() > 63 {
        host.truncate(63);
        while host.ends_with('-') {
            host.pop();
        }
    }
    host
}

pub fn valid_machine_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 128 || id == "." || id == ".." {
        return false;
    }
    id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn valid_auth_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// Joins host and port, bracketing IPv6 literals as `[host]:port`.
pub fn join_host_port(host: &str, port: u16) -> String {
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    if trimmed.contains(':') {
        format!("[{trimmed}]:{port}")
    } else {
        format!("{trimmed}:{port}")
    }
}

/// Parses a non-zero Go RFC3339 timestamp to UTC Unix seconds; returns `None` for zero time or malformed text.
pub fn parse_rfc3339_utc(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if year <= 1 || !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|c| c.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        rest = &after_dot[frac_len..];
    }
    let offset_secs: i64 = if rest == "Z" || rest == "z" {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) && rest.as_bytes()[3] == b':' {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3600 + minute * 60 + second.min(59) - offset_secs)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn is_tagged(peer: &Value) -> bool {
    peer.get("Tags").and_then(Value::as_array).is_some_and(|a| !a.is_empty())
}

fn key_expired(peer: &Value, now: i64) -> bool {
    if peer.get("Expired").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    let Some(raw) = peer.get("KeyExpiry").and_then(Value::as_str) else {
        return false;
    };
    parse_rfc3339_utc(raw).is_some_and(|exp| now >= exp)
}

fn user_id_key(peer: &Value) -> Option<String> {
    match peer.get("UserID")? {
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        _ => None,
    }
}

fn user_login(st: &Value, peer: &Value) -> String {
    let Some(uid) = user_id_key(peer) else {
        return String::new();
    };
    st.get("User")
        .and_then(|u| u.get(&uid))
        .and_then(|u| u.get("LoginName"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
        .unwrap_or_default()
}

pub fn peer_node_id(peer: &Value) -> String {
    if let Some(dns) = peer.get("DNSName").and_then(Value::as_str) {
        let trimmed = dns.trim().trim_end_matches('.');
        if let Some(label) = trimmed.split('.').next()
            && !label.is_empty()
        {
            return label.to_ascii_lowercase();
        }
    }
    peer.get("HostName")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn first_ip(peer: &Value) -> Option<String> {
    peer.get("TailscaleIPs")
        .and_then(Value::as_array)?
        .iter()
        .find_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
}

fn detect_expired(st: &Value, had_login: bool, now: i64) -> bool {
    if let Some(self_peer) = st.get("Self")
        && key_expired(self_peer, now)
    {
        return true;
    }
    let state = st.get("BackendState").and_then(Value::as_str).unwrap_or("");
    had_login && matches!(state, "NeedsLogin" | "NeedsMachineAuth")
}

/// This login's other Ely machines by name, each with its address, or `None` while offline; of nodes sharing a name an online one wins, and an online one without an address yet counts for nothing.
fn ely_peers(st: &Value, login: &str, self_id: &str, now: i64) -> BTreeMap<String, Option<String>> {
    let mut found = BTreeMap::new();
    for peer in st.get("Peer").and_then(Value::as_object).into_iter().flat_map(|peers| peers.values()) {
        if peer.get("ShareeNode").and_then(Value::as_bool) == Some(true) || is_tagged(peer) || key_expired(peer, now) || user_login(st, peer) != login {
            continue;
        }
        let id = peer_node_id(peer);
        if !id.starts_with("ely-") || id == self_id || !valid_machine_id(&id) {
            continue;
        }
        let online = peer.get("Online").and_then(Value::as_bool) == Some(true);
        let ip = if online { first_ip(peer) } else { None };
        if online && ip.is_none() {
            continue;
        }
        let known = found.entry(id).or_insert(None);
        if known.is_none() {
            *known = ip;
        }
    }
    found
}

/// Parses `tailscale_status_json` into status and same-login `ely-` machines (including offline ones).
pub fn parse_status(raw_json: &str, had_login: bool, now: i64) -> Result<(TailscaleStatus, Vec<DiscoveredMachine>), String> {
    let st: Value = serde_json::from_str(raw_json).map_err(|e| format!("invalid tailscale status json: {e}"))?;
    let state = st.get("BackendState").and_then(Value::as_str).unwrap_or("").to_owned();
    let auth_url = st
        .get("AuthURL")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| valid_auth_url(u))
        .unwrap_or("")
        .to_owned();
    let self_peer = st.get("Self");
    let self_id = self_peer.map(peer_node_id).unwrap_or_default();
    let login = match self_peer {
        Some(p) if !is_tagged(p) => user_login(&st, p),
        _ => String::new(),
    };
    let expired = detect_expired(&st, had_login, now);
    let online = state == "Running" && !expired && !login.is_empty();
    let status = TailscaleStatus { state, online, expired, login: login.clone(), auth_url, self_id: self_id.clone() };
    if !online {
        return Ok((status, Vec::new()));
    }
    let machines = ely_peers(&st, &login, &self_id, now)
        .into_iter()
        .map(|(id, ip)| {
            let short = id.strip_prefix("ely-").unwrap_or(&id);
            let name = if short.is_empty() { id.clone() } else { short.to_owned() };
            DiscoveredMachine { name, online: ip.is_some(), id }
        })
        .collect();
    Ok((status, machines))
}

/// Resolves one same-login online `ely-` machine's Tailscale IP from fresh status JSON.
pub fn lookup_peer_ip(raw_json: &str, id: &str, had_login: bool, now: i64) -> Result<String, PeerLookupError> {
    let st: Value = serde_json::from_str(raw_json).map_err(|_| PeerLookupError::Offline)?;
    let expired = detect_expired(&st, had_login, now);
    if expired {
        return Err(PeerLookupError::Expired);
    }
    let state = st.get("BackendState").and_then(Value::as_str).unwrap_or("");
    let self_peer = st.get("Self").ok_or(PeerLookupError::Offline)?;
    if state != "Running" || is_tagged(self_peer) {
        return Err(PeerLookupError::Offline);
    }
    let login = user_login(&st, self_peer);
    if login.is_empty() {
        return Err(PeerLookupError::Offline);
    }
    let self_id = peer_node_id(self_peer);
    if !id.starts_with("ely-") || id == self_id || !valid_machine_id(id) {
        return Err(PeerLookupError::BadId);
    }
    match ely_peers(&st, &login, &self_id, now).remove(id) {
        Some(Some(ip)) => Ok(ip),
        Some(None) => Err(PeerLookupError::PeerOffline),
        None => Err(PeerLookupError::NotFound),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_status_json() -> &'static str {
        r#"{
          "BackendState": "Running",
          "AuthURL": "",
          "Self": {
            "HostName": "phone-ios",
            "DNSName": "phone-ios.tail123.ts.net.",
            "UserID": 100,
            "Expired": false,
            "KeyExpiry": "2027-01-01T00:00:00Z"
          },
          "User": {
            "100": { "LoginName": "alice@example.com" },
            "200": { "LoginName": "bob@example.com" }
          },
          "Peer": {
            "k1": { "HostName": "ely-mac", "DNSName": "ely-mac.tail123.ts.net.", "UserID": 100, "Online": true, "TailscaleIPs": ["100.64.0.1"] },
            "k2": { "HostName": "ely-win", "DNSName": "ely-win.tail123.ts.net.", "UserID": 100, "Online": true, "TailscaleIPs": ["100.64.0.2"] },
            "k3": { "HostName": "ely-offline", "DNSName": "ely-offline.tail123.ts.net.", "UserID": 100, "Online": false, "TailscaleIPs": ["100.64.0.3"] },
            "k4": { "HostName": "ely-other-user", "DNSName": "ely-other-user.tail123.ts.net.", "UserID": 200, "Online": true, "TailscaleIPs": ["100.64.0.4"] },
            "k5": { "HostName": "ely-tagged", "DNSName": "ely-tagged.tail123.ts.net.", "UserID": 100, "Online": true, "Tags": ["tag:ci"], "TailscaleIPs": ["100.64.0.5"] },
            "k6": { "HostName": "ely-sharee", "DNSName": "ely-sharee.tail123.ts.net.", "UserID": 100, "Online": true, "ShareeNode": true, "TailscaleIPs": ["100.64.0.6"] },
            "k7": { "HostName": "ely-expired", "DNSName": "ely-expired.tail123.ts.net.", "UserID": 100, "Online": true, "KeyExpiry": "2025-01-01T00:00:00Z", "TailscaleIPs": ["100.64.0.7"] },
            "k8": { "HostName": "my-laptop", "DNSName": "my-laptop.tail123.ts.net.", "UserID": 100, "Online": true, "TailscaleIPs": ["100.64.0.8"] }
          }
        }"#
    }

    #[test]
    fn filters_same_login_ely_peers_and_marks_offline_state() {
        let now = parse_rfc3339_utc("2026-12-13T00:00:00Z").unwrap();
        let (st, list) = parse_status(sample_status_json(), true, now).unwrap();
        assert!(st.online);
        assert!(!st.expired);
        assert_eq!(st.login, "alice@example.com");
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, "ely-mac");
        assert_eq!(list[0].name, "mac");
        assert!(list[0].online);
        assert_eq!(list[1].id, "ely-offline");
        assert_eq!(list[1].name, "offline");
        assert!(!list[1].online);
        assert_eq!(list[2].id, "ely-win");
        assert_eq!(list[2].name, "win");
        assert!(list[2].online);
    }

    /// Of two nodes with one name and login the online one counts, whichever the status lists first.
    #[test]
    fn an_online_node_wins_over_an_offline_one_of_the_same_name() {
        let now = parse_rfc3339_utc("2026-12-13T00:00:00Z").unwrap();
        let node = |online: bool, ip: &str| format!(r#"{{ "HostName": "ely-mac", "DNSName": "ely-mac.tail123.ts.net.", "UserID": 100, "Online": {online}, "TailscaleIPs": ["{ip}"] }}"#);
        for (a, b) in [(false, true), (true, false), (false, false)] {
            let raw = format!(
                r#"{{ "BackendState": "Running", "Self": {{ "HostName": "phone-ios", "UserID": 100 }}, "User": {{ "100": {{ "LoginName": "alice@example.com" }} }}, "Peer": {{ "k1": {}, "k2": {} }} }}"#,
                node(a, "100.64.0.1"),
                node(b, "100.64.0.2")
            );
            let (_, list) = parse_status(&raw, true, now).unwrap();
            assert_eq!(list.iter().map(|m| (m.id.as_str(), m.online)).collect::<Vec<_>>(), [("ely-mac", a || b)], "{a} {b}");
            let want = if a { Ok("100.64.0.1".to_owned()) } else if b { Ok("100.64.0.2".to_owned()) } else { Err(PeerLookupError::PeerOffline) };
            assert_eq!(lookup_peer_ip(&raw, "ely-mac", true, now), want, "{a} {b}");
        }
    }

    /// Every three nodes of every kind, two of one name and the third of that name or another: the list and the lookup agree.
    #[test]
    fn the_list_and_the_lookup_agree_on_every_table_of_nodes() {
        let now = parse_rfc3339_utc("2026-12-13T00:00:00Z").unwrap();
        let kinds: [(&str, Value); 5] = [
            ("own", serde_json::json!({ "UserID": 100 })),
            ("other account", serde_json::json!({ "UserID": 200 })),
            ("tagged", serde_json::json!({ "UserID": 100, "Tags": ["tag:ci"] })),
            ("expired", serde_json::json!({ "UserID": 100, "KeyExpiry": "2025-01-01T00:00:00Z" })),
            ("shared", serde_json::json!({ "UserID": 100, "ShareeNode": true })),
        ];
        // A node by number: its kind, then whether it is online and whether it has an address.
        let node = |n: usize, name: &str, ip: &str| {
            let (online, addressed) = (n & 1 == 1, n & 2 == 2);
            let mut peer = kinds[n / 4].1.clone();
            peer["HostName"] = name.into();
            peer["Online"] = online.into();
            peer["TailscaleIPs"] = if addressed { serde_json::json!([ip]) } else { Value::Null };
            peer
        };
        for case in 0..20 * 20 * 20 * 2 {
            let picks = [case % 20, case / 20 % 20, case / 400 % 20];
            let names = ["ely-a", "ely-a", if case < 8000 { "ely-a" } else { "ely-b" }];
            let ips = ["100.64.0.1", "100.64.0.2", "100.64.0.3"];
            let raw = serde_json::json!({
                "BackendState": "Running",
                "Self": { "HostName": "phone-ios", "UserID": 100 },
                "User": { "100": { "LoginName": "alice@example.com" }, "200": { "LoginName": "bob@example.com" } },
                "Peer": { "k0": node(picks[0], names[0], ips[0]), "k1": node(picks[1], names[1], ips[1]), "k2": node(picks[2], names[2], ips[2]) }
            })
            .to_string();
            let (_, list) = parse_status(&raw, true, now).unwrap();
            for name in ["ely-a", "ely-b"] {
                let own = || (0..3).filter(|&i| names[i] == name && picks[i] < 4);
                let reached = own().find(|&i| picks[i] == 3);
                let want = match reached {
                    Some(i) => Ok(ips[i].to_owned()),
                    None if own().any(|i| picks[i] & 1 == 0) => Err(PeerLookupError::PeerOffline),
                    None => Err(PeerLookupError::NotFound),
                };
                let listed: Vec<bool> = list.iter().filter(|m| m.id == name).map(|m| m.online).collect();
                let shown = match want {
                    Ok(_) => vec![true],
                    Err(PeerLookupError::PeerOffline) => vec![false],
                    _ => vec![],
                };
                assert_eq!((listed, lookup_peer_ip(&raw, name, true, now)), (shown, want), "{name} in {raw}");
            }
        }
    }

    #[test]
    fn join_host_port_brackets_ipv6_addresses() {
        assert_eq!(join_host_port("100.64.0.1", TAILNET_PORT), "100.64.0.1:7710");
        assert_eq!(join_host_port("fd7a:115c:a1e0::1", TAILNET_PORT), "[fd7a:115c:a1e0::1]:7710");
        assert_eq!(join_host_port("[fd7a:115c:a1e0::1]", TAILNET_PORT), "[fd7a:115c:a1e0::1]:7710");
        let ipv6_status = r#"{
          "BackendState": "Running",
          "Self": { "HostName": "phone-ios", "UserID": 100 },
          "User": { "100": { "LoginName": "alice@example.com" } },
          "Peer": {
            "k1": { "HostName": "ely-v6", "DNSName": "ely-v6.tail123.ts.net.", "UserID": 100, "Online": true, "TailscaleIPs": ["fd7a:115c:a1e0::1"] }
          }
        }"#;
        let now = parse_rfc3339_utc("2026-12-13T00:00:00Z").unwrap();
        let ip = lookup_peer_ip(ipv6_status, "ely-v6", true, now).unwrap();
        assert_eq!(join_host_port(&ip, TAILNET_PORT), "[fd7a:115c:a1e0::1]:7710");
    }

    #[test]
    fn lookup_rejects_other_login_offline_and_expired_peers() {
        let now = parse_rfc3339_utc("2026-12-13T00:00:00Z").unwrap();
        assert_eq!(lookup_peer_ip(sample_status_json(), "ely-mac", true, now), Ok("100.64.0.1".into()));
        assert_eq!(lookup_peer_ip(sample_status_json(), "ely-offline", true, now), Err(PeerLookupError::PeerOffline));
        assert_eq!(lookup_peer_ip(sample_status_json(), "ely-other-user", true, now), Err(PeerLookupError::NotFound));
        assert_eq!(lookup_peer_ip(sample_status_json(), "ely-tagged", true, now), Err(PeerLookupError::NotFound));
        assert_eq!(lookup_peer_ip(sample_status_json(), "ely-expired", true, now), Err(PeerLookupError::NotFound));
        assert_eq!(lookup_peer_ip(sample_status_json(), "my-laptop", true, now), Err(PeerLookupError::BadId));
    }

    #[test]
    fn detects_key_expiry_and_needs_login_after_prior_login() {
        let past_exp = parse_rfc3339_utc("2027-02-01T00:00:00Z").unwrap();
        let (st, list) = parse_status(sample_status_json(), true, past_exp).unwrap();
        assert!(st.expired);
        assert!(!st.online);
        assert!(list.is_empty());

        let needs_login = r#"{"BackendState":"NeedsLogin","AuthURL":"https://login.tailscale.com/a/123","Self":{"HostName":"phone-ios","UserID":100},"User":{"100":{"LoginName":"alice@example.com"}}}"#;
        let (fresh, _) = parse_status(needs_login, false, past_exp).unwrap();
        assert!(!fresh.expired);
        assert!(!fresh.online);
        assert_eq!(fresh.auth_url, "https://login.tailscale.com/a/123");

        let (relapsed, _) = parse_status(needs_login, true, past_exp).unwrap();
        assert!(relapsed.expired);
        assert!(!relapsed.online);
    }

    #[test]
    fn rfc3339_handles_zero_time_fractions_and_offsets() {
        assert_eq!(parse_rfc3339_utc("0001-01-01T00:00:00Z"), None);
        let z = parse_rfc3339_utc("2026-12-13T05:00:00.123456Z").unwrap();
        let plus = parse_rfc3339_utc("2026-12-13T13:00:00+08:00").unwrap();
        let minus = parse_rfc3339_utc("2026-12-13T00:00:00-05:00").unwrap();
        assert_eq!(z, plus);
        assert_eq!(z, minus);
    }

    #[test]
    fn mobile_hostname_never_starts_with_ely_prefix() {
        assert_eq!(mobile_hostname("iPhone"), "phone-iphone");
        assert_eq!(mobile_hostname("ely-iphone"), "phone-iphone");
        assert_eq!(mobile_hostname("Android 15.local"), "phone-android-15");
        assert_eq!(mobile_hostname("ely-"), "phone-ely");
        assert_eq!(mobile_hostname(""), "phone-mobile");
    }

    #[test]
    fn login_record_is_monotonic_against_stale_non_online_snapshots() {
        let mut rec = LoginRecord::from_persisted(String::new());
        assert!(!rec.had_login);
        assert_eq!(rec.observe(false, ""), None);
        assert!(!rec.had_login);

        assert_eq!(rec.observe(true, "alice@example.com"), Some("alice@example.com".into()));
        rec.mark_persisted("alice@example.com");
        assert!(rec.had_login);
        assert_eq!(rec.persisted_login, "alice@example.com");

        assert_eq!(rec.observe(false, ""), None);
        assert_eq!(rec.observe(false, "bob@example.com"), None);
        assert!(rec.had_login);
        assert_eq!(rec.persisted_login, "alice@example.com");

        assert_eq!(rec.observe(true, "alice@example.com"), None);
        assert_eq!(rec.observe(true, "bob@example.com"), Some("bob@example.com".into()));
    }
}

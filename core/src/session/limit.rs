//! The reset moment an agent's usage-limit error names.

use jiff::civil::Time;
use jiff::tz::{AmbiguousOffset, TimeZone};
use jiff::{SignedDuration, Timestamp};

/// The latest reset moment the error names anywhere: a `|`-separated field of 10 or more digits of Unix seconds, `try again in <duration>`, `try again at <time>` or `resets <time>`; a clock time needs `zone` unless the error names a known one in parentheses.
pub fn reset(error: &str, now: Timestamp, zone: Option<&TimeZone>) -> Option<Timestamp> {
    let error = error.to_lowercase();
    let unix = error.split('|').skip(1).filter_map(|field| {
        let digits: String = field.trim_start().chars().take_while(char::is_ascii_digit).collect();
        (digits.len() >= 10).then(|| digits.parse().ok().and_then(|s| Timestamp::from_second(s).ok())).flatten()
    });
    let waits = after(&error, "try again in ").filter_map(duration).filter_map(|d| now.checked_add(d).ok());
    let moments = ["try again at ", "resets "].into_iter().flat_map(|key| after(&error, key)).filter_map(|rest| moment(rest, now, zone));
    unix.chain(waits).chain(moments).max()
}

fn after<'a>(error: &'a str, key: &'a str) -> impl Iterator<Item = &'a str> {
    error.match_indices(key).map(move |(i, _)| &error[i + key.len()..])
}

/// A run of `<number> <unit>` pairs such as `2 hours 13 minutes`, `1h30m` or `25.3s`.
fn duration(text: &str) -> Option<SignedDuration> {
    let mut rest = text.trim_start();
    let mut seconds = 0.0;
    let mut any = false;
    loop {
        let number: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let Ok(n) = number.parse::<f64>() else { break };
        let tail = rest[number.len()..].trim_start();
        let unit: String = tail.chars().take_while(char::is_ascii_alphabetic).collect();
        let scale = match unit.as_str() {
            "ms" | "msec" | "millisecond" | "milliseconds" => 0.001,
            "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
            "h" | "hr" | "hrs" | "hour" | "hours" => 3600.0,
            "d" | "day" | "days" => 86400.0,
            _ => break,
        };
        seconds += n * scale;
        any = true;
        rest = tail[unit.len()..].trim_start_matches([' ', ',']).trim_start_matches("and ").trim_start();
    }
    any.then(|| SignedDuration::try_from_secs_f64(seconds).ok()).flatten()
}

/// An RFC 3339 timestamp (the longest run of its characters, ending in a digit or `z`, so JSON quotes, escapes and full stops end it), or a clock time such as `3pm`, `3:05 pm` or `15:05` (optionally followed by `(Area/City)`) at its next occurrence.
fn moment(text: &str, now: Timestamp, zone: Option<&TimeZone>) -> Option<Timestamp> {
    let run: String = text.chars().take_while(|c| c.is_ascii_digit() || matches!(c, 't' | 'z' | ':' | '.' | '+' | '-')).collect();
    let word = run.trim_end_matches(|c: char| !c.is_ascii_digit() && c != 'z');
    if let Ok(at) = word.to_uppercase().parse::<Timestamp>() {
        return Some(at);
    }
    let digits: String = text.chars().take_while(|c| c.is_ascii_digit() || *c == ':').collect();
    let (hour, minute) = match digits.split_once(':') {
        Some((h, m)) => (h.parse::<i8>().ok()?, m.parse::<i8>().ok()?),
        None => (digits.parse::<i8>().ok()?, 0),
    };
    let tail = text[digits.len()..].trim_start();
    let (hour, tail) = match (tail.strip_prefix("am"), tail.strip_prefix("pm")) {
        (Some(t), _) if (1..=12).contains(&hour) => (hour % 12, t),
        (_, Some(t)) if (1..=12).contains(&hour) => (hour % 12 + 12, t),
        _ if digits.contains(':') => (hour, tail),
        _ => return None,
    };
    let named = match tail.trim_start().strip_prefix('(') {
        Some(t) => Some(TimeZone::get(t.split_once(')')?.0.trim()).ok()?),
        None => None,
    };
    let zone = named.as_ref().or(zone)?;
    let time = Time::new(hour, minute, 0, 0).ok()?;
    let today = zone.to_datetime(now).date();
    let at = |date: jiff::civil::Date| {
        let at = zone.to_ambiguous_timestamp(date.to_datetime(time));
        match at.offset() {
            AmbiguousOffset::Fold { .. } => [at.earlier().ok(), at.later().ok()].into_iter().flatten().find(|t| *t > now),
            _ => at.compatible().ok().filter(|t| *t > now),
        }
    };
    at(today).or_else(|| at(today.tomorrow().ok()?))
}

#[cfg(test)]
mod props;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_agent_messages_give_their_reset() {
        let now: Timestamp = "2026-12-17T10:00:00Z".parse().unwrap();
        let utc = TimeZone::UTC;
        let at = |s: &str| reset(s, now, Some(&utc)).map(|t| t.to_string());
        assert_eq!(at("Claude AI usage limit reached|1797516000").as_deref(), Some("2026-12-17T14:00:00Z"));
        assert_eq!(at("You've hit your usage limit. Try again in 2 hours 13 minutes.").as_deref(), Some("2026-12-17T12:13:00Z"));
        assert_eq!(at("Quota exceeded, please try again in 25.5s").as_deref(), Some("2026-12-17T10:00:25.5Z"));
        assert_eq!(at("rate limit; try again in 1h30m").as_deref(), Some("2026-12-17T11:30:00Z"));
        assert_eq!(at("You've hit your usage limit. Try again at 3:05 PM.").as_deref(), Some("2026-12-17T15:05:00Z"));
        assert_eq!(at("5-hour limit reached ∙ resets 9am").as_deref(), Some("2026-12-18T09:00:00Z"));
        assert_eq!(at("limit reached, resets 3pm (America/New_York)").as_deref(), Some("2026-12-17T20:00:00Z"));
        assert_eq!(at("usage limit reached; try again at 2026-12-17T18:00:00Z").as_deref(), Some("2026-12-17T18:00:00Z"));
        assert_eq!(at("usage limit reached"), None);
        assert_eq!(reset("limit reached, resets 9am", now, None), None, "a clock time without a zone is unknown");
        for data in ["\"rate limit; try again at 2026-12-17T18:00:00Z\"", "{\"detail\":\"rate limit; try again at 2026-12-17T18:00:00Z\"}", "\"rate limit; try again at 2026-12-17T18:00:00Z\\n\"", "\"{\\\"error\\\":\\\"rate limit, try again at 2026-12-17T18:00:00Z\\\"}\""] {
            assert_eq!(at(&format!("Internal error: {data}")).as_deref(), Some("2026-12-17T18:00:00Z"), "ACP's JSON data: {data}");
        }
        assert_eq!(at("usage limit resets 2 days from now"), None, "a bare number is no clock time");
        assert_eq!(at("rate limit, try again in a while; resets 3pm").as_deref(), Some("2026-12-17T15:00:00Z"));
        assert_eq!(at("limit reached, resets 3pm (Mars/Olympus)"), None, "an unknown named zone is not this machine's");
        let fold: Timestamp = "2026-11-01T05:45:00Z".parse().unwrap();
        let fall = reset("rate limit resets 1:30 AM (America/New_York)", fold, None).map(|t| t.to_string());
        assert_eq!(fall.as_deref(), Some("2026-11-01T06:30:00Z"), "the second 1:30 of a fall-back night is the next one");
        assert_eq!(at("Try again in a while: \"Try again in 2 hours\"").as_deref(), Some("2026-12-17T12:00:00Z"), "a later occurrence of a phrase is read");
        assert_eq!(at("usage limit|1797516000|plan").as_deref(), Some("2026-12-17T14:00:00Z"), "any field holds the Unix seconds");
        assert_eq!(at("5-hour limit|5 left"), None, "a short number is no Unix second");
        assert_eq!(at("limit|1797516000; try again in 5 hours").as_deref(), Some("2026-12-17T15:00:00Z"), "the latest moment named wins");
    }
}

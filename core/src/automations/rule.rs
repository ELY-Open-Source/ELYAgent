use jiff::Timestamp;
use jiff::civil::{Date, DateTime, Time};
use jiff::tz::TimeZone;

use crate::protocol::Rule;

/// Shortest gap of an every-N-minutes rule.
pub const MINUTES: u32 = 5;
/// Longest gap of an every-N-minutes rule: 365 days.
pub const LONGEST: u32 = 525_600;
/// 9998-01-01T00:00Z: no saved or last-run time is later, so every next run stays a jiff timestamp.
pub const LATEST: u64 = 253_339_228_800_000;
/// One-time rules fall in these years in any zone.
const YEARS: std::ops::RangeInclusive<i16> = 1971..=9997;

/// A strict local `HH:MM`.
pub(super) fn time(at: &str) -> Result<Time, String> {
    let b = at.as_bytes();
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    if b.len() != 5 || b[2] != b':' || !digits(0..2) || !digits(3..5) {
        return Err(format!("{at:?} is not HH:MM"));
    }
    let two = |i: usize| ((b[i] - b'0') * 10 + b[i + 1] - b'0') as i8;
    Time::new(two(0), two(3), 0, 0).map_err(|e| format!("{at:?}: {e}"))
}

/// A strict local `YYYY-MM-DDTHH:MM`.
pub(super) fn datetime(at: &str) -> Result<DateTime, String> {
    let (day, clock) = at.split_once('T').ok_or_else(|| format!("{at:?} is not YYYY-MM-DDTHH:MM"))?;
    let b = day.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return Err(format!("{at:?} is not YYYY-MM-DDTHH:MM"));
    }
    let date: Date = day.parse().map_err(|e| format!("{at:?}: {e}"))?;
    if !YEARS.contains(&date.year()) {
        return Err(format!("{at:?} is not in the years {}–{}", YEARS.start(), YEARS.end()));
    }
    Ok(date.to_datetime(time(clock)?))
}

/// The local `dt` as an instant: a time skipped by a clock change moves forward by the skip, a repeated one takes its first pass (RFC 5545).
fn instant(tz: &TimeZone, dt: DateTime) -> Result<Timestamp, String> {
    tz.to_ambiguous_timestamp(dt).compatible().map_err(|e| format!("{dt}: {e}"))
}

pub(super) fn millis(ts: Timestamp) -> Result<u64, String> {
    u64::try_from(ts.as_millisecond()).map_err(|_| format!("{ts} is before 1970"))
}

/// The instant `rule` is first due after its last run, or after `since` (when it was saved) if it has not run since; none once a one-time rule has run.
pub fn next(rule: &Rule, since: u64, last: Option<u64>, tz: &TimeZone) -> Result<Option<u64>, String> {
    let after = last.map_or(since, |l| l.max(since));
    if after > LATEST {
        return Err(format!("{after} ms is after 9998-01-01"));
    }
    match rule {
        Rule::Once { at } => match last {
            Some(_) => Ok(None),
            None => millis(instant(tz, datetime(at)?)?).map(Some),
        },
        Rule::Every { minutes } => {
            if !(MINUTES..=LONGEST).contains(minutes) {
                return Err(format!("every {minutes} minutes is not {MINUTES} to {LONGEST}"));
            }
            let step = u64::from(*minutes) * 60_000;
            Ok(Some(since + ((after - since) / step + 1) * step))
        }
        Rule::Daily { at, days } => {
            let clock = time(at)?;
            let from = Timestamp::from_millisecond(after as i64).map_err(|e| e.to_string())?;
            let mut day = tz.to_datetime(from).date().yesterday().map_err(|e| e.to_string())?;
            for _ in 0..9 {
                let due = instant(tz, day.to_datetime(clock))?;
                if due > from && (days.is_empty() || days.contains(&(day.weekday().to_monday_one_offset() as u32))) {
                    return millis(due).map(Some);
                }
                day = day.tomorrow().map_err(|e| e.to_string())?;
            }
            Err(format!("daily at {at} on days {days:?} has no day in the next week"))
        }
    }
}

/// How far past its next run a daily rule's later runs are listed.
pub const LATER: u64 = 7 * 24 * 3_600_000;

/// A daily rule's runs after `first` and within `LATER` of it, each the next after the one before; empty for other rules, whose later runs need no zone.
pub fn later(rule: &Rule, since: u64, first: u64, tz: &TimeZone) -> Result<Vec<u64>, String> {
    let mut out = Vec::new();
    if !matches!(rule, Rule::Daily { .. }) {
        return Ok(out);
    }
    let mut last = first;
    while last <= LATEST
        && let Some(due) = next(rule, since, Some(last), tz)?
    {
        if due > first + LATER {
            break;
        }
        out.push(due);
        last = due;
    }
    Ok(out)
}

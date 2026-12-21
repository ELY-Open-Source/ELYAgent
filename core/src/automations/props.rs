use jiff::{SignedDuration, Timestamp};
use jiff::civil::date;
use jiff::tz::{AmbiguousOffset, TimeZone};
use proptest::prelude::*;

use super::{LATER, later, next};
use crate::protocol::Rule;

fn york() -> TimeZone {
    TimeZone::get("America/New_York").unwrap()
}

fn ms(ts: Timestamp) -> u64 {
    ts.as_millisecond() as u64
}

fn utc(s: &str) -> u64 {
    ms(s.parse().unwrap())
}

/// 2026-01-01T00:00Z to 2027-12-31, across two spring and two autumn clock changes in New York.
fn instant() -> impl Strategy<Value = u64> {
    1_767_225_600_000u64..1_830_297_600_000u64
}

#[test]
fn t111_a_skipped_time_runs_an_hour_later_and_a_repeated_time_runs_once() {
    let tz = york();
    let daily = |at: &str| Rule::Daily { at: at.into(), days: vec![] };
    let spring = next(&daily("02:30"), utc("2026-03-08T05:00:00Z"), None, &tz).unwrap();
    assert_eq!(spring, Some(utc("2026-03-08T07:30:00Z")), "02:30 does not exist on 2026-03-08; it runs at 03:30 EDT");
    let first = next(&daily("01:30"), utc("2026-11-01T04:00:00Z"), None, &tz).unwrap().unwrap();
    assert_eq!(first, utc("2026-11-01T05:30:00Z"), "01:30 comes twice on 2026-11-01; the first is 01:30 EDT");
    let again = next(&daily("01:30"), utc("2026-11-01T04:00:00Z"), Some(first), &tz).unwrap();
    assert_eq!(again, Some(utc("2026-11-02T06:30:00Z")), "the repeated 01:30 EST does not run again");
    let once = next(&Rule::Once { at: "2026-03-08T02:30".into() }, 0, None, &tz).unwrap();
    assert_eq!(once, Some(utc("2026-03-08T07:30:00Z")));
    assert_eq!(next(&Rule::Once { at: "2026-03-08T02:30".into() }, 0, once, &tz).unwrap(), None, "a one-time rule that ran is done");
    let hourly = next(&Rule::Every { minutes: 60 }, utc("2026-03-08T06:00:00Z"), Some(utc("2026-03-08T06:30:00Z")), &tz).unwrap();
    assert_eq!(hourly, Some(utc("2026-03-08T07:00:00Z")), "every-N-minutes counts real time across a clock change");
    let monday = next(&Rule::Daily { at: "09:00".into(), days: vec![1, 5] }, utc("2026-12-20T12:00:00Z"), None, &TimeZone::UTC).unwrap();
    assert_eq!(monday, Some(utc("2026-12-21T09:00:00Z")), "from a Sunday, Monday comes before Friday");
    let skipped = later(&daily("02:30"), utc("2027-03-14T05:00:00Z"), utc("2027-03-14T07:30:00Z"), &tz).unwrap();
    assert_eq!(skipped, (15..=21).map(|d| utc(&format!("2027-03-{d}T06:30:00Z"))).collect::<Vec<_>>(), "after the skipped 02:30 ran at 03:30, the next days of the week run at 02:30 again");
    let fridays = Rule::Daily { at: "08:00".into(), days: vec![5] };
    let shanghai = TimeZone::get("Asia/Shanghai").unwrap();
    assert_eq!(later(&fridays, 0, utc("2026-12-18T00:00:00Z"), &shanghai).unwrap(), vec![utc("2026-12-25T00:00:00Z")], "a Friday-only rule runs once more within the week, in its machine's zone");
    let last = next(&daily("09:00"), super::LATEST, None, &TimeZone::UTC).unwrap().unwrap();
    assert_eq!(later(&daily("09:00"), super::LATEST, last, &TimeZone::UTC).unwrap(), Vec::<u64>::new(), "a rule saved at the latest time lists its next run and stops there, not failing the list");
}

proptest! {
    #[test]
    fn t111_every_runs_on_its_grid_once_after_the_last_run(since in instant(), gap in 0u64..40_000_000_000, minutes in 5u32..10_000) {
        let last = since + gap;
        let step = u64::from(minutes) * 60_000;
        let due = next(&Rule::Every { minutes }, since, Some(last), &york()).unwrap().unwrap();
        prop_assert!(due > last && due - last <= step, "missed runs collapse into one due after the last");
        prop_assert_eq!((due - since) % step, 0);
        prop_assert_eq!(next(&Rule::Every { minutes }, since, Some(due - 1), &york()).unwrap(), Some(due), "nothing due in between");
    }

    #[test]
    fn t111_daily_runs_at_its_local_time_on_its_days_and_nothing_in_between(after in instant(), hour in 0i8..24, minute in 0i8..60, days in prop::collection::btree_set(1u32..=7, 0..4)) {
        let tz = york();
        let at = format!("{hour:02}:{minute:02}");
        let days: Vec<u32> = days.into_iter().collect();
        let rule = Rule::Daily { at: at.clone(), days: days.clone() };
        let due = next(&rule, after, None, &tz).unwrap().unwrap();
        prop_assert!(due > after && due - after <= 8 * 86_400_000);
        let local = tz.to_datetime(Timestamp::from_millisecond(due as i64).unwrap());
        let wanted = local.date().at(hour, minute, 0, 0);
        let exact = local == wanted;
        let gap = matches!(tz.to_ambiguous_timestamp(wanted).offset(), AmbiguousOffset::Gap { .. });
        let skipped = gap && local == wanted.checked_add(SignedDuration::from_hours(1)).unwrap();
        prop_assert!(exact || skipped, "{local} for {at}");
        prop_assert!(days.is_empty() || days.contains(&(local.date().weekday().to_monday_one_offset() as u32)));
        let mut day = tz.to_datetime(Timestamp::from_millisecond(after as i64).unwrap()).date().yesterday().unwrap();
        while day <= local.date() {
            let at_day = ms(tz.to_ambiguous_timestamp(day.at(hour, minute, 0, 0)).compatible().unwrap());
            let on = days.is_empty() || days.contains(&(day.weekday().to_monday_one_offset() as u32));
            prop_assert!(!(on && at_day > after && at_day < due), "{day} {at} is due before {local}");
            day = day.tomorrow().unwrap();
        }
        let later = next(&rule, after, Some(due), &tz).unwrap().unwrap();
        prop_assert!(later - due >= 23 * 3_600_000, "one run per local day, a repeated hour included");
    }

    #[test]
    fn t159_a_daily_rules_later_runs_are_each_next_after_the_one_before_within_a_week(after in instant(), hour in 0i8..24, minute in 0i8..60, days in prop::collection::btree_set(1u32..=7, 0..4)) {
        let tz = york();
        let rule = Rule::Daily { at: format!("{hour:02}:{minute:02}"), days: days.into_iter().collect() };
        let first = next(&rule, after, None, &tz).unwrap().unwrap();
        let runs = later(&rule, after, first, &tz).unwrap();
        let mut last = first;
        for &due in &runs {
            prop_assert_eq!(next(&rule, after, Some(last), &tz).unwrap(), Some(due));
            prop_assert!(due > last && due <= first + LATER);
            last = due;
        }
        prop_assert!(next(&rule, after, Some(last), &tz).unwrap().unwrap() > first + LATER, "nothing within the week is left out");
        let every = Rule::Every { minutes: 5 };
        prop_assert!(later(&every, after, first, &tz).unwrap().is_empty());
    }

    #[test]
    fn t111_once_is_due_at_its_local_time_until_it_runs(y in 2026i16..2028, m in 1i8..13, d in 1i8..29, hour in 0i8..24, minute in 0i8..60) {
        let tz = york();
        let at = format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}");
        let due = next(&Rule::Once { at: at.clone() }, 0, None, &tz).unwrap().unwrap();
        let want = tz.to_ambiguous_timestamp(date(y, m, d).at(hour, minute, 0, 0)).compatible().unwrap();
        prop_assert_eq!(due, ms(want));
        prop_assert_eq!(next(&Rule::Once { at }, 0, Some(due), &tz).unwrap(), None);
    }
}

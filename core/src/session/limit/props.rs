//! I78: errors that name more than one moment, or name one after words that only look like it.

use std::cell::RefCell;

use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngAlgorithm, TestRng, TestRunner};

use super::reset;

/// 10:20:30 on a day without a clock change.
const NOW: &str = "2026-12-17T10:20:30Z";

/// A phrase of an error and how many seconds from now the moment it names is, None when it names none.
fn phrase() -> impl Strategy<Value = (String, Option<i64>)> {
    prop_oneof![
        prop::sample::select(vec!["Try again in a while", "try again in ", "resets 2 days from now", "resets soon", "try again at noon", "limit|5 left", "limit||plan", "limit|12345|", "usage limit reached", "resets"]).prop_map(|s| (s.to_owned(), None)),
        (1i64..48, 0i64..60).prop_map(|(h, m)| (format!("Try again in {h}h{m}m"), Some(h * 3600 + m * 60))),
        (1i64..48).prop_map(|h| (format!("try again in {h} hours"), Some(h * 3600))),
        (0i64..200_000, any::<bool>()).prop_map(|(s, plan)| (format!("limit|{}{}", now().as_second() + s, if plan { "|plan" } else { "|" }), Some(s))),
        (0i64..200_000).prop_map(|s| (format!("try again at {}", now() + SignedDuration::from_secs(s)), Some(s))),
        (0i64..24, 0i64..60).prop_map(|(h, m)| {
            let today = (h * 60 + m) * 60 - (10 * 3600 + 20 * 60 + 30);
            (format!("resets {h}:{m:02}"), Some(if today > 0 { today } else { today + 86_400 }))
        }),
    ]
}

fn now() -> Timestamp {
    NOW.parse().unwrap()
}

/// I78 (B621): when an error names several moments, or one after words that only look like one, the wait ends at the latest named; it has no end when none is named.
#[test]
fn i78_the_latest_moment_named_counts() {
    // Told by the answer: none; the latest is not the first named; a phrase that names none stands before it.
    let met = RefCell::new([0u32; 3]);
    let config = Config { cases: 2048, failure_persistence: None, ..Config::default() };
    let mut runner = TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha));
    let seps = prop::sample::select(vec!["; ", ". ", " \"", " - "]);
    let ran = runner.run(&(prop::collection::vec(phrase(), 1..7), seps), |(parts, sep)| {
        let error = parts.iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>().join(sep);
        let at = |s: i64| now() + SignedDuration::from_secs(s);
        let named: Vec<i64> = parts.iter().filter_map(|(_, s)| *s).collect();
        let got = reset(&error, now(), Some(&TimeZone::UTC));
        prop_assert_eq!(got, named.iter().max().map(|s| at(*s)), "{}", error);
        let mut met = met.borrow_mut();
        met[0] += u32::from(got.is_none());
        met[1] += u32::from(got.is_some() && got != named.first().map(|s| at(*s)));
        met[2] += u32::from(got.is_some() && parts[0].1.is_none());
        Ok(())
    });
    ran.unwrap_or_else(|e| panic!("{e}"));
    let met = met.into_inner();
    println!("no moment {}, latest not the first {}, after words that only look like one {}", met[0], met[1], met[2]);
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
}

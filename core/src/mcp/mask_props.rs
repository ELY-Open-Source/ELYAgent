//! I89: which bytes of a text the mask covers, and in which spellings it knows a value.

use std::cell::RefCell;
use std::collections::BTreeMap;

use proptest::prelude::*;
use proptest::test_runner::{Config, RngAlgorithm, TestRng, TestRunner};

use super::MASK;
use super::check::{masked, secrets};
use crate::protocol::{McpKind, McpServer};

/// Every text of `least` to `most` letters from `alphabet`.
fn texts(alphabet: &[char], least: usize, most: usize) -> Vec<String> {
    let mut all = vec![String::new()];
    let mut last = all.clone();
    for _ in 0..most {
        last = last.iter().flat_map(|t| alphabet.iter().map(move |c| format!("{t}{c}"))).collect();
        all.extend(last.clone());
    }
    all.retain(|t| t.chars().count() >= least);
    all
}

/// I89 (B607): where matches of a secret overlap, each other's or another secret's, the letters they cover together show as one mask, and the letters beside them stay.
#[test]
fn i89_overlapping_matches_are_masked_whole() {
    let (mut cases, mut own, mut crossed) = (0, 0, 0);
    // Three letters in texts of up to 4, two in those of 5 to 7; with secrets of up to 3 letters, by pairs, and from each letter on.
    for (alphabet, least, most, expected) in [(&['a', 'b', 'é'][..], 0, 4, (1 + 3 * 2 + 9 * 3 + 27 * 4 + 81 * 5) * (39 * 40 / 2)), (&['a', 'é'][..], 5, 7, (32 * 6 + 64 * 7 + 128 * 8) * (14 * 15 / 2))] {
        let words = texts(alphabet, 1, 3);
        let before = cases;
        for text in texts(alphabet, least, most) {
            let letters: Vec<char> = text.chars().collect();
            let covers = |word: &String| {
                let word: Vec<char> = word.chars().collect();
                let mut hits = vec![0; letters.len()];
                for (at, _) in letters.windows(word.len()).enumerate().filter(|(_, w)| *w == word) {
                    hits[at..at + word.len()].iter_mut().for_each(|h| *h += 1);
                }
                hits
            };
            let covered: Vec<Vec<u32>> = words.iter().map(covers).collect();
            for (i, one) in words.iter().enumerate() {
                for (j, two) in words.iter().enumerate().skip(i) {
                    let pair = [one.clone(), two.clone()];
                    let hit = |at: usize| covered[i][at] + covered[j][at] > 0;
                    for skip in 0..=letters.len() {
                        cases += 1;
                        let mut want = String::new();
                        for (at, letter) in letters.iter().enumerate().skip(skip) {
                            match hit(at) {
                                false => want.push(*letter),
                                true if at == skip || !hit(at - 1) => want.push_str(MASK),
                                true => {}
                            }
                        }
                        let bytes = letters[..skip].iter().map(|c| c.len_utf8()).sum();
                        let got = masked(&text, bytes, &pair);
                        assert_eq!(got, want, "{text:?} without {pair:?} from letter {skip}");
                        own += usize::from(skip == 0 && got.contains(MASK) && covered[i].iter().any(|h| *h > 1));
                        crossed += usize::from(skip == 0 && i != j && letters.len() >= 6 && got.contains(MASK) && covered[i].iter().zip(&covered[j]).any(|(a, b)| *a > 0 && *b > 0));
                    }
                }
            }
        }
        assert_eq!(cases - before, expected);
    }
    println!("{cases} cases; a secret over itself {own}, two over each other in 6 letters or more {crossed}");
    assert!(own > 0 && crossed > 0);
}

/// I89 (B614): a header's or environment's value that a server puts into the path, the query, the fragment, the user name or the password of an address does not show in that address as an address parser writes it, nor in it as JSON.
#[test]
fn i89_a_value_in_an_address_is_masked_as_the_parser_writes_it() {
    let part = r#"[ !"$-.0-9;-=A-Z^-~é]{0,6}"#;
    // Per source and place: addresses the parser took, and those in which it wrote the value another way.
    let met = RefCell::new([[[0u32; 2]; 6]; 2]);
    let config = Config { cases: 1024, failure_persistence: None, ..Config::default() };
    let mut runner = TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha));
    let ran = runner.run(&(any::<bool>(), 0usize..6, part, part), |(env, place, before, after)| {
        let value = format!("{before}zQ9x7{after}");
        let one = BTreeMap::from([("X".to_owned(), value.clone())]);
        let server = match env {
            true => McpServer { command: Some("c".into()), env: one, ..McpServer::default() },
            false => McpServer { kind: Some(McpKind::Sse), url: Some("http://h/sse".into()), headers: one, ..McpServer::default() },
        };
        let raw = [format!("/m/{value}/x"), format!("m?k={value}&y"), format!("#{value}"), format!("http://{value}@h/"), format!("http://u:{value}@h/"), format!("m;{value}")][place].clone();
        let url = url::Url::parse("http://h/sse").unwrap().join(&raw);
        prop_assume!(url.is_ok());
        let shown = url.unwrap().to_string();
        let secrets = secrets(&server, &[]);
        for text in [format!("POST {shown}: refused"), serde_json::to_string(&shown).unwrap(), format!("error {}", serde_json::json!({"endpoint": shown}))] {
            let out = masked(&text, 0, &secrets);
            prop_assert!(!out.contains("zQ9x7") && out.contains(MASK), "{:?} at place {}: {} shown as {}", value, place, text, out);
        }
        let mut met = met.borrow_mut();
        met[usize::from(env)][place][0] += 1;
        met[usize::from(env)][place][1] += u32::from(!shown.contains(&value));
        Ok(())
    });
    ran.unwrap_or_else(|e| panic!("{e}"));
    let met = met.into_inner();
    println!("addresses, and those that write the value another way: {met:?}");
    assert!(met.iter().flatten().flatten().all(|n| *n > 0), "{met:?}");
}

use std::time::Duration;

use proptest::collection::vec;
use proptest::prelude::*;
use proptest::test_runner::{RngAlgorithm, TestRng};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMsg;

use super::cloudflare::{HubFrame, decode_hub_frame, encode_binary, encode_close, encode_text, hub_name, normalize_code, uplink_url};
use super::coalesce::{EventCoalescer, PushError};
use super::{COALESCE_WINDOW, SavedLink};
use crate::protocol::Frame;
use crate::session::Note;
use crate::store::{Event, Kind};

const ALPHABET: &str = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

fn conn_id() -> impl Strategy<Value = String> {
    "[A-Za-z0-9_-]{1,64}"
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

    /// I46: the Rust decoder inverts each encoder for every valid id and payload.
    #[test]
    fn i46_decoder_inverts_the_encoders(id in conn_id(), text in ".{0,64}", data in vec(any::<u8>(), 0..64)) {
        prop_assert_eq!(decode_hub_frame(&WsMsg::text(encode_close(&id))), Some(HubFrame::Close(id.clone())));
        prop_assert_eq!(decode_hub_frame(&WsMsg::text(format!("O {id}"))), Some(HubFrame::Open(id.clone())));
        prop_assert_eq!(decode_hub_frame(&WsMsg::text(encode_text(&id, &text))), Some(HubFrame::Text { conn_id: id.clone(), data: text }));
        prop_assert_eq!(decode_hub_frame(&WsMsg::binary(encode_binary(&id, &data))), Some(HubFrame::Binary { conn_id: id, data }));
    }

    /// I51: every case, space and dash form of a code drawn from the alphabet normalizes back to it; one more symbol outside it makes the code invalid.
    #[test]
    fn i51_code_forms_normalize_back(picks in vec((0usize..32, any::<bool>(), 0usize..6), 8), bad in "[^23456789A-HJ-NP-Za-hj-np-z\\s-]", at in 0usize..9) {
        let code: String = picks.iter().map(|(i, _, _)| ALPHABET.as_bytes()[*i] as char).collect();
        let seps = ["", " ", "-", "\t", " - ", "\u{3000}"];
        let typed: String = picks.iter().map(|(i, lower, sep)| {
            let c = ALPHABET.as_bytes()[*i] as char;
            format!("{}{}", seps[*sep], if *lower { c.to_ascii_lowercase() } else { c })
        }).collect();
        prop_assert_eq!(normalize_code(&typed), Some(code.clone()));
        let mut broken: Vec<char> = typed.chars().collect();
        broken.insert(at.min(broken.len()), bad.chars().next().unwrap());
        prop_assert_eq!(normalize_code(&broken.into_iter().collect::<String>()), None);
    }

    /// V67: the name Core pairs and dials with is the host name trimmed as JavaScript trims, cut to its longest prefix of at most 64 UTF-16 units and trimmed again; None when that is blank.
    #[test]
    fn v67_machine_name_fits_the_hub(name in "[ \t\u{feff}\u{3000}]{0,3}[a-z\u{e9}\u{1f600} \u{feff}-]{0,90}[ \u{feff}\u{85}]{0,3}") {
        let js_space = |c: char| c.is_whitespace() && c != '\u{85}' || c == '\u{feff}';
        let trimmed: Vec<char> = name.trim_matches(js_space).chars().collect();
        let fit = (0..=trimmed.len()).rev().find(|n| trimmed[..*n].iter().map(|c| c.len_utf16()).sum::<usize>() <= 64).unwrap();
        let want: String = trimmed[..fit].iter().collect::<String>().trim_matches(js_space).to_owned();
        prop_assert_eq!(hub_name(&name), (!want.is_empty()).then_some(want));
    }

    /// I48 (V61): a saved link loads back with its URL normalized, so the uplink path never doubles a slash.
    #[test]
    fn i48_saved_url_loads_normalized(host in "[a-z]{1,8}(\\.[a-z]{2,4})?", path in "(/[a-z]{1,4}){0,2}", slashes in "/{0,3}") {
        let dir = crate::repo_tmp("prop-link-url");
        let raw = format!(" https://{host}{path}{slashes} ");
        SavedLink::Cloudflare { url: raw.clone(), id: "m_1".into(), token: "t".into() }.save(&dir).unwrap();
        let Some(SavedLink::Cloudflare { url, .. }) = SavedLink::load(&dir).unwrap() else { panic!("no link") };
        prop_assert_eq!(&url, &crate::remote::normalize_base(&raw).unwrap());
        let uplink = uplink_url(&url).unwrap();
        prop_assert!(!uplink["wss://".len()..].contains("//"), "{}", uplink);
        SavedLink::Cloudflare { url: url.clone(), id: "m_1".into(), token: "t".into() }.save(&dir).unwrap();
        prop_assert_eq!(SavedLink::load(&dir).unwrap(), Some(SavedLink::Cloudflare { url, id: "m_1".into(), token: "t".into() }));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[derive(Debug, Clone)]
enum Step {
    Push { watched: bool, size: usize },
    /// A watched event sized to end this many bytes past the open batch's page.
    Fill(i64),
    Wait(u64),
}

fn steps() -> impl Strategy<Value = Vec<Step>> {
    let size = prop_oneof![5 => 1usize..2000, 2 => 1usize..3_000_000, 1 => 3_000_000usize..4_200_000];
    vec(prop_oneof![3 => size.prop_map(|size| Step::Push { watched: true, size }), 1 => (1usize..2000).prop_map(|size| Step::Push { watched: false, size }), 2 => (-300i64..300).prop_map(Step::Fill), 2 => (0u64..700).prop_map(Step::Wait)], 1..40)
}

/// The coalescer as specified: batches of one thread's events, each counting 256 bytes of envelope, a new batch when one more event would pass a 4 MiB page, at most 16 MiB queued.
#[derive(Default)]
struct Model {
    batches: std::collections::VecDeque<(usize, Vec<u64>)>,
}

impl Model {
    fn push(&mut self, seq: u64, bytes: usize) -> bool {
        let queued: usize = self.batches.iter().map(|b| b.0).sum();
        let fits = self.batches.back().is_some_and(|b| b.0 + bytes <= 4 << 20);
        if queued + bytes + if fits { 0 } else { 256 } > 16 << 20 {
            return false;
        }
        match self.batches.back_mut() {
            Some(b) if fits => {
                b.0 += bytes;
                b.1.push(seq);
            }
            _ => self.batches.push_back((256 + bytes, vec![seq])),
        }
        true
    }
}

/// Flushes `c` as the uplink does until `until`, checking each frame against the model's next batch and recording its send time.
async fn drain(c: &mut EventCoalescer, model: &mut Model, until: tokio::time::Instant, times: &mut Vec<tokio::time::Instant>) {
    loop {
        tokio::select! {
            biased;
            _ = c.wait_flush(), if c.armed() => {
                if let Some((_, _, frame)) = c.flush() {
                    let now = tokio::time::Instant::now();
                    let bytes = serde_json::to_vec(&frame).unwrap().len();
                    let got = seqs(frame);
                    assert!(bytes <= (4 << 20) + 256 || got.len() == 1, "a batch of {} events is {bytes} bytes", got.len());
                    assert_eq!(Some(got), model.batches.pop_front().map(|b| b.1), "a frame other than the model's next batch");
                    times.push(now);
                    c.mark_sent(now);
                }
            }
            _ = tokio::time::sleep_until(until) => return,
        }
    }
}

fn seqs(frame: Frame) -> Vec<u64> {
    match frame {
        Frame::Event { event, .. } => vec![event.seq],
        Frame::Events { events, .. } => events.iter().map(|e| e.seq).collect(),
        other => panic!("unexpected frame {other:?}"),
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 96, failure_persistence: None, ..ProptestConfig::default() })]

    /// I47: on a paused clock, the coalescer accepts exactly the watched events the model accepts (16 MiB queued at most), sends the model's batches in order, none lost, frames at least 250 ms apart, every frame at most a page unless one event is larger.
    #[test]
    fn i47_coalescer_paces_keeps_order_and_caps(steps in steps()) {
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
        rt.block_on(async {
            let watch = Some(("s".to_owned(), "main".to_owned()));
            let mut c = EventCoalescer::new(Some(COALESCE_WINDOW));
            let (mut seq, mut model, mut times) = (0u64, Model::default(), Vec::new());
            let mut out = Vec::new();
            for step in &steps {
                let (watched, size) = match step {
                    Step::Push { watched, size } => (*watched, *size),
                    Step::Fill(past) => {
                        let open = model.batches.back().map_or(256, |b| b.0) as i64;
                        let empty = serde_json::to_vec(&Event { seq: seq + 1, at: seq + 1, kind: Kind::Text { text: String::new() } }).unwrap().len() as i64 + 1;
                        (true, ((4 << 20) - open + past - empty).max(1) as usize)
                    }
                    Step::Wait(ms) => {
                        let until = tokio::time::Instant::now() + Duration::from_millis(*ms);
                        drain(&mut c, &mut model, until, &mut times).await;
                        continue;
                    }
                };
                seq += 1;
                let thread = if watched { "main" } else { "other" };
                let event = Event { seq, at: seq, kind: Kind::Text { text: "a".repeat(size) } };
                let bytes = serde_json::to_vec(&event).unwrap().len() + 1;
                let want = watched && model.push(seq, bytes);
                match c.push(Note::Event { session: "s".into(), thread: thread.into(), event: Box::new(event) }, watch.as_ref(), &mut out) {
                    Ok(()) => assert!(want || !watched, "took {seq} ({bytes} bytes) past the 16 MiB cap"),
                    Err(PushError::Overflow { bytes: over, limit }) => assert!(watched && !want && over > limit && limit == 16 << 20, "refused {seq} ({bytes} bytes): {over} of {limit}"),
                    Err(e) => panic!("{e:?}"),
                }
                assert!(out.is_empty(), "an event bypassed the window");
            }
            while c.has_pending() {
                let until = tokio::time::Instant::now() + Duration::from_secs(1);
                drain(&mut c, &mut model, until, &mut times).await;
            }
            assert!(model.batches.is_empty(), "lost {:?}", model.batches);
            for pair in times.windows(2) {
                assert!(pair[1] - pair[0] >= Duration::from_millis(250), "frames {:?} apart", pair[1] - pair[0]);
            }
        });
    }
}

/// A seeded corpus of uplink frames and pairing codes, each with what Rust makes of it, that `hub-cloudflare/test/props.test.mjs` decodes with the hub's TypeScript and compares (I46, I51).
#[test]
fn i46_i51_corpus_for_the_hub() {
    let mut rng = TestRng::from_seed(RngAlgorithm::ChaCha, &[46; 32]);
    let mut pick = |n: usize| rng.next_u32() as usize % n;
    let ids = ['a', 'Z', '0', '9', '_', '-', ' ', '\n', '.', '\u{e9}', '\u{feff}', '\r'];
    let make_id = |pick: &mut dyn FnMut(usize) -> usize| -> String {
        let len = [0, 1, 2, 63, 64, 65, 66][pick(7)].max(pick(5));
        (0..len).map(|_| if pick(8) == 0 { ids[6 + pick(6)] } else { ids[pick(6)] }).collect()
    };
    let mut cases: Vec<Value> = ["pong", "pong\n", "PONG", " pong"].iter().map(|t| json!({ "text": t, "rust": frame(decode_hub_frame(&WsMsg::text(*t))) })).collect();
    for _ in 0..400 {
        let head = ["M ", "O ", "C ", "pong", "X ", "M", "m ", "", "M  "][pick(9)];
        let id = make_id(&mut pick);
        let tail = match pick(4) {
            0 => String::new(),
            1 => "\n".to_owned(),
            2 => "\nhello\nworld".to_owned(),
            _ => format!("\n\u{feff}\u{1f600}{}", "x".repeat(pick(80))),
        };
        let text = format!("{head}{id}{tail}");
        cases.push(json!({ "text": text, "rust": frame(decode_hub_frame(&WsMsg::text(text.clone()))) }));
    }
    for _ in 0..400 {
        let raw: Vec<u8> = match pick(3) {
            0 => {
                let id = make_id(&mut pick);
                let mut bytes = encode_binary(&id, &[1, 2, 3]);
                if pick(3) == 0 {
                    bytes[1] = pick(2) as u8;
                    bytes[2] = pick(256) as u8;
                }
                bytes
            }
            1 => {
                let parts: [&[u8]; 5] = [&[0xef, 0xbb, 0xbf], b"ab", &[0xff], &[0xc3, 0xa9], b"_-9"];
                let mut chosen: Vec<u8> = (0..1 + pick(3)).flat_map(|_| parts[pick(5)].to_vec()).collect();
                let mut out = vec![if pick(6) == 0 { 0x41 } else { 0x42 }, 0, chosen.len() as u8];
                out.append(&mut chosen);
                out.extend((0..pick(4)).map(|_| pick(256) as u8));
                out
            }
            _ => (0..pick(8)).map(|_| pick(256) as u8).collect(),
        };
        let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        cases.push(json!({ "bin": hex, "rust": frame(decode_hub_frame(&WsMsg::binary(raw))) }));
    }
    let odd = ['\u{feff}', '\u{85}', '\u{a0}', '\u{3000}', '\u{17f}', '\u{131}', '\u{df}', '\u{fb00}', '0', 'O', '1', 'I', '\u{2028}', '\u{180e}'];
    for _ in 0..400 {
        let code: String = (0..[7, 8, 8, 8, 9][pick(5)])
            .map(|_| match pick(10) {
                0 => odd[pick(odd.len())].to_string(),
                1 => [" ", "-", "\t", "--"][pick(4)].to_owned(),
                n => {
                    let c = ALPHABET.as_bytes()[pick(32)] as char;
                    (if n < 5 { c.to_ascii_lowercase() } else { c }).to_string()
                }
            })
            .collect();
        cases.push(json!({ "code": code, "rust": normalize_code(&code) }));
    }
    let body = format!("{}\n", serde_json::to_string_pretty(&cases).unwrap());
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../hub-cloudflare/test/corpus.json");
    match std::fs::read_to_string(&path) {
        Ok(old) if old == body => {}
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => panic!("read {}: {e}", path.display()),
        _ => std::fs::write(&path, body).unwrap(),
    }
}

fn frame(f: Option<HubFrame>) -> Value {
    match f {
        None => Value::Null,
        Some(HubFrame::Pong) => json!({ "kind": "pong" }),
        Some(HubFrame::Open(id)) => json!({ "kind": "open", "connId": id }),
        Some(HubFrame::Close(id)) => json!({ "kind": "close", "connId": id }),
        Some(HubFrame::Text { conn_id, data }) => json!({ "kind": "text", "connId": conn_id, "data": data }),
        Some(HubFrame::Binary { conn_id, data }) => json!({ "kind": "binary", "connId": conn_id, "data": data.iter().map(|b| format!("{b:02x}")).collect::<String>() }),
    }
}

/// I36 (B093), exhaustive over who holds each lock and whether an old core.json lies there: `ely link` works offline while no Core holds core.lock, asks the Core only while a ready one holds core.live.lock, and else reports busy without reading core.json.
#[test]
fn i36_ely_link_asks_only_a_ready_core() {
    use super::cli::{cli_cloudflare_in, offline, open_lock};
    let root = crate::repo_tmp("link-locks");
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    for core in [false, true] {
        for live in ["free", "another ely link", "ready Core"] {
            for old in [false, true] {
                let case = format!("core.lock held: {core}, core.live.lock: {live}, old core.json: {old}");
                // A folder per case: a process another test starts meanwhile may still hold the last case's locks.
                let dir = root.join(format!("{core} {live} {old}"));
                std::fs::create_dir(&dir).unwrap();
                if old {
                    std::fs::write(dir.join("core.json"), "not for you").unwrap();
                }
                let (a, b) = (open_lock(&dir.join("core.lock")).unwrap(), open_lock(&dir.join("core.live.lock")).unwrap());
                if core {
                    a.try_lock().unwrap();
                }
                match live {
                    "free" => {}
                    "ready Core" => b.try_lock().unwrap(),
                    _ => b.try_lock_shared().unwrap(),
                }
                let got = offline(&dir).map(|held| held.is_some()).map_err(|e| format!("{e:#}"));
                let want = match (core, live) {
                    (false, _) => Ok(true),
                    (true, "ready Core") => Ok(false),
                    _ => Err(crate::text::ERR_LINK_BUSY.to_owned()),
                };
                assert_eq!(got, want, "{case}");
                if core && live != "ready Core" {
                    let said = runtime.block_on(cli_cloudflare_in(&dir, "https://hub.example", "ABCD2345", "m")).unwrap_err();
                    assert_eq!(format!("{said:#}"), crate::text::ERR_LINK_BUSY, "{case}");
                }
            }
        }
    }
    std::fs::remove_dir_all(&root).unwrap();
}

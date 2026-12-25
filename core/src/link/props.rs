use std::time::Duration;

use proptest::collection::vec;
use proptest::prelude::*;
use proptest::test_runner::{RngAlgorithm, TestRng, TestRunner};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMsg;

use super::cloudflare::{HubFrame, decode_hub_frame, encode_binary, encode_close, encode_text, hub_name, normalize_code, uplink_url};
use super::coalesce::{EventCoalescer, PushError};
use super::SavedLink;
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

/// As specified: what a batch counts for its envelope, the size of a page and of the whole queue.
const ROOM: usize = 512;
const PAGE: usize = 4 << 20;
const QUEUE: usize = 16 << 20;

#[derive(Debug, Clone)]
enum Step {
    Push { watched: bool, size: usize },
    /// A push of the watched session and an answer.
    Other,
    /// A watched event sized to end this many bytes past the open batch's page.
    Fill(i64),
    /// A watched event sized to end this many bytes past the queue's limit, when less than a page is free.
    Cap(i64),
    Wait(u64),
}

/// Small events at any pace; or a few events at the edge of a page; or events of 2 to 3 MB up to the queue's limit. Only the last two are large.
fn steps() -> impl Strategy<Value = Vec<Step>> {
    let small = || prop_oneof![3 => (1usize..2000).prop_map(|size| Step::Push { watched: true, size }), 1 => (1usize..2000).prop_map(|size| Step::Push { watched: false, size }), 1 => Just(Step::Other), 2 => (0u64..700).prop_map(Step::Wait)];
    let paged = vec(prop_oneof![1 => small(), 1 => (-600i64..600).prop_map(Step::Fill)], 2..8);
    let large = vec((2_100_000usize..3_100_000).prop_map(|size| Step::Push { watched: true, size }), 5..7);
    let capped = (large, vec(prop_oneof![1 => small(), 2 => (-600i64..600).prop_map(Step::Cap)], 1..6)).prop_map(|(large, rest)| [large, rest].concat());
    prop_oneof![8 => vec(small(), 1..40), 2 => paged, 1 => capped]
}

/// The coalescer as specified: batches of one thread's events, each counting `ROOM` bytes of envelope, a new batch when one more event would pass a 4 MiB page, at most 16 MiB queued.
#[derive(Default)]
struct Model {
    batches: std::collections::VecDeque<(usize, Vec<u64>)>,
}

impl Model {
    fn queued(&self) -> usize {
        self.batches.iter().map(|b| b.0).sum()
    }

    fn fits(&self, bytes: usize) -> bool {
        self.batches.back().is_some_and(|b| b.0 + bytes <= PAGE)
    }

    fn push(&mut self, seq: u64, bytes: usize) -> bool {
        let fits = self.fits(bytes);
        if self.queued() + bytes + if fits { 0 } else { ROOM } > QUEUE {
            return false;
        }
        match self.batches.back_mut() {
            Some(b) if fits => {
                b.0 += bytes;
                b.1.push(seq);
            }
            _ => self.batches.push_back((ROOM + bytes, vec![seq])),
        }
        true
    }
}

/// Flushes `c` as the uplink does until `until`, checking each frame against the model's next batch and recording its send time.
async fn drain(c: &mut EventCoalescer, model: &mut Model, until: tokio::time::Instant, times: &mut Vec<tokio::time::Instant>, met: &Met) {
    loop {
        tokio::select! {
            biased;
            _ = c.wait_flush(), if c.armed() => {
                if let Some((_, _, frame)) = c.flush() {
                    let now = tokio::time::Instant::now();
                    let got = seqs(&frame);
                    let (bytes, want) = model.batches.pop_front().expect("a batch the model has");
                    assert_eq!(got, want, "a frame other than the model's next batch");
                    // Encoding megabytes is slow, so of the larger frames those at the edge of a page and every fourth are.
                    if bytes < 100_000 || bytes.abs_diff(PAGE) < 1300 || times.len().is_multiple_of(4) {
                        let sent = serde_json::to_vec(&frame).unwrap().len();
                        assert!(sent <= PAGE || got.len() == 1, "a frame of {} events is {sent} bytes", got.len());
                        if got.len() > 1 {
                            // The names around the events, and a comma after each but the last.
                            let bare = Frame::Events { session: "s".into(), thread: "main".into(), events: Vec::new() };
                            assert_eq!(sent, bytes - ROOM + serde_json::to_vec(&bare).unwrap().len() - 1, "the bytes of a frame of {} events", got.len());
                        }
                        met[7].set(met[7].get() + usize::from(sent.abs_diff(PAGE) < 1300));
                        met[8].set(met[8].get() + usize::from(sent > 100_000 && sent.abs_diff(PAGE) >= 1300));
                    }
                    times.push(now);
                    c.mark_sent(now);
                }
            }
            _ = tokio::time::sleep_until(until) => return,
        }
    }
}

fn seqs(frame: &Frame) -> Vec<u64> {
    match frame {
        Frame::Event { event, .. } => vec![event.seq],
        Frame::Events { events, .. } => events.iter().map(|e| e.seq).collect(),
        other => panic!("unexpected frame {other:?}"),
    }
}

fn text(seq: u64, size: usize) -> Event {
    Event { seq, at: seq, kind: Kind::Text { text: "a".repeat(size) } }
}

/// What the cases met: an event refused, one taken within 600 bytes of the queue's limit, one that ended a page within 600 bytes of its end, one that began a new batch for less than 600 bytes too many, one larger than a page, frames that waited for the window, other frames that passed queued events, frames within 1,300 bytes of a page encoded, other large frames encoded.
type Met = [std::cell::Cell<usize>; 9];

async fn paces(steps: &[Step], met: &Met) {
    let count = |i: usize, on: bool| met[i].set(met[i].get() + usize::from(on));
    let watch = Some(("s".to_owned(), "main".to_owned()));
    let mut c = EventCoalescer::uplink();
    let (mut seq, mut model, mut times) = (0u64, Model::default(), Vec::new());
    let mut out = Vec::new();
    for step in steps {
        let empty = serde_json::to_vec(&text(seq + 1, 0)).unwrap().len() + 1;
        let sized = |bytes: i64| (true, (bytes - empty as i64).max(1) as usize);
        let (watched, size) = match step {
            Step::Push { watched, size } => (*watched, *size),
            Step::Other => {
                count(6, c.has_pending());
                let queued = model.queued();
                c.push(Note::Session { id: "s".into(), meta: None }, watch.as_ref(), &mut out).unwrap();
                assert_eq!(std::mem::take(&mut out), [Frame::Session { id: "s".into(), session: None }], "with {queued} bytes queued");
                c.send(Frame::Halted { halted: None }, &mut out);
                assert_eq!(std::mem::take(&mut out), [Frame::Halted { halted: None }], "with {queued} bytes queued");
                continue;
            }
            Step::Fill(past) => sized((PAGE - model.batches.back().map_or(ROOM, |b| b.0.min(PAGE))) as i64 + past),
            Step::Cap(past) => {
                let free = QUEUE - model.queued();
                if free > PAGE {
                    continue;
                }
                let room = if model.fits((free as i64 + past).max(0) as usize) { 0 } else { ROOM as i64 };
                sized(free as i64 - room + past)
            }
            Step::Wait(ms) => {
                let until = tokio::time::Instant::now() + Duration::from_millis(*ms);
                drain(&mut c, &mut model, until, &mut times, met).await;
                continue;
            }
        };
        seq += 1;
        // No letter of the text is escaped, so its length is its bytes.
        let bytes = empty + size;
        let open = model.batches.back().map(|b| b.0 + bytes);
        let want = watched && model.push(seq, bytes);
        if watched {
            count(0, !want);
            count(1, want && QUEUE - model.queued() < 600);
            count(2, want && open.is_some_and(|b| b <= PAGE && PAGE - b < 600));
            count(3, want && open.is_some_and(|b| b > PAGE && b - PAGE < 600));
            count(4, want && bytes > PAGE);
        }
        let thread = if watched { "main" } else { "other" };
        match c.push(Note::Event { session: "s".into(), thread: thread.into(), event: Box::new(text(seq, size)) }, watch.as_ref(), &mut out) {
            Ok(()) => assert!(want || !watched, "took {seq} ({bytes} bytes) past the 16 MiB cap"),
            Err(PushError::Overflow { bytes: over, limit }) => assert!(watched && !want && over > limit && limit == QUEUE, "refused {seq} ({bytes} bytes): {over} of {limit}"),
            Err(e) => panic!("{e:?}"),
        }
        assert!(out.is_empty(), "an event bypassed the window");
    }
    while c.has_pending() {
        let until = tokio::time::Instant::now() + Duration::from_secs(1);
        drain(&mut c, &mut model, until, &mut times, met).await;
    }
    assert!(model.batches.is_empty(), "lost {:?}", model.batches);
    for pair in times.windows(2) {
        assert!(pair[1] - pair[0] >= Duration::from_millis(250), "frames {:?} apart", pair[1] - pair[0]);
        count(5, pair[1] - pair[0] == Duration::from_millis(250));
    }
}

/// I47: on a paused clock, the coalescer of the uplink accepts exactly the watched events the model accepts (16 MiB queued at most), sends the model's batches in order, none lost, frames at least 250 ms apart, every frame encoded (the small ones, those at the edge of a page and every fourth) at most a page unless it is one event, and passes every other frame on at once, ahead of the events queued.
#[test]
fn i47_coalescer_paces_keeps_order_and_caps() {
    let met = Met::default();
    let config = ProptestConfig { cases: 96, failure_persistence: None, ..ProptestConfig::default() };
    let mut runner = TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha));
    let checked = runner.run(&steps(), |steps| {
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
        rt.block_on(paces(&steps, &met));
        Ok(())
    });
    checked.unwrap_or_else(|e| panic!("{e}"));
    let met = met.map(|n| n.get());
    println!("refused {}, up to the limit {}, a page filled {}, a page passed {}, larger than a page {}, frames held to the window {}, other frames ahead of events {}, encoded at the edge of a page {}, other large ones encoded {}", met[0], met[1], met[2], met[3], met[4], met[5], met[6], met[7], met[8]);
    assert!(met.iter().all(|n| *n > 0), "{met:?}");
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

/// What the link is, as the model has it: nothing, or the activation of that number.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Used {
    Nothing,
    Cloudflare(usize),
    Tailscale(usize),
}

/// A Tailscale activation: its runtime, and its helper's port and token now, with the ones before.
struct Helper {
    rt: super::TailscaleRuntime,
    now: Option<(u16, String)>,
    before: Vec<(u16, String)>,
}

/// I48, I49: when a replaced or stopped link, or a helper as it was before its restart, still reports, nothing installed changes (B095, B583), and a stop takes away the remote backend and the helper's token (B100, B590).
#[tokio::test]
async fn i48_only_the_link_in_use_changes_what_is_installed() {
    use std::sync::atomic::Ordering;
    use super::{HelperStatus, LinkManager, abort_task, cloudflare, lock};
    let dir = crate::repo_tmp("link-model");
    let core = crate::server::Core::open(&dir, &dir, "tok".into(), std::ffi::OsString::new()).unwrap();
    // Two helpers' ports: each answers with an empty directory and keeps the token it was sent.
    let sent = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let mut ports = Vec::new();
    for _ in 0..2 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        ports.push(listener.local_addr().unwrap().port());
        let sent = sent.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (mut head, mut chunk) = (Vec::new(), [0u8; 1024]);
                while !head.ends_with(b"\r\n\r\n") {
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n > 0, "the request was cut");
                    head.extend_from_slice(&chunk[..n]);
                }
                let head = String::from_utf8(head).unwrap();
                *lock(&sent) = head.lines().find_map(|l| l.strip_prefix("authorization: Bearer ")).unwrap_or("none").to_owned();
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]").await.unwrap();
            }
        });
    }
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut pick = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    let mut seen = std::collections::BTreeMap::<&str, usize>::new();
    for run in 0..1500 {
        let mgr = LinkManager::open(&dir);
        core.set_remote(None);
        let (mut flags, mut helpers, mut steps) = (Vec::new(), Vec::<Helper>::new(), Vec::new());
        // The link in use, whether its remote is installed, whether it is revoked, the token whose remote is installed.
        let (mut used, mut installed, mut revoked) = (Used::Nothing, false, false);
        for step in 0..30 {
            let mut say = |what: &'static str| {
                steps.push(what);
                *seen.entry(what).or_insert(0) += 1;
            };
            let action = loop {
                let action = pick(14);
                if match action { 0..=2 => true, 3 | 4 => !flags.is_empty(), 7..=12 => helpers.iter().any(|h| h.now.is_some()), _ => !helpers.is_empty() } {
                    break action;
                }
            };
            match action {
                0 => {
                    say("pair");
                    let saved = SavedLink::Cloudflare { url: "http://127.0.0.1:1".into(), id: format!("m_{step}"), token: "t".into() };
                    let (stop, task) = mgr.activate_cloudflare(&core, saved.clone(), cloudflare::build_remote(&saved).unwrap());
                    abort_task(stop, task);
                    flags.push(lock(&mgr.state).revoked.clone());
                    (used, installed, revoked) = (Used::Cloudflare(flags.len() - 1), true, false);
                }
                1 => {
                    say("sign in");
                    let (stop, task) = mgr.activate_tailscale(&core, &dir, "m", dir.join("none"), None, None);
                    abort_task(stop, task);
                    let rt = lock(&mgr.state).ts.clone().unwrap();
                    helpers.push(Helper { rt, now: None, before: Vec::new() });
                    (used, installed, revoked) = (Used::Tailscale(helpers.len() - 1), false, false);
                }
                2 => {
                    say("stop");
                    mgr.stop(&core);
                    // The stopped link is still the saved one, but none of its tasks speaks for it.
                    (used, installed, revoked) = (Used::Nothing, false, false);
                }
                3 | 4 => {
                    let of = if pick(2) == 0 { flags.len() - 1 } else { pick(flags.len()) };
                    mgr.mark_revoked(&core, &flags[of]);
                    if used == Used::Cloudflare(of) {
                        say("the link in use is revoked");
                        (installed, revoked) = (false, true);
                    } else {
                        say("a replaced link is revoked");
                    }
                }
                5 | 6 => {
                    say("a helper starts again");
                    let of = if pick(3) > 0 { helpers.len() - 1 } else { pick(helpers.len()) };
                    mgr.clear_tailscale_runtime(&core, &helpers[of].rt);
                    let h = &mut helpers[of];
                    h.before.extend(h.now.take());
                    let new = (ports[pick(2)], format!("token {step}"));
                    h.rt.helper_port.store(new.0, Ordering::Release);
                    *lock(&h.rt.helper_token) = Some(new.1.clone());
                    h.now = Some(new);
                    installed &= used != Used::Tailscale(of);
                }
                7..=12 => {
                    let up: Vec<usize> = (0..helpers.len()).filter(|n| helpers[*n].now.is_some()).collect();
                    let of = if pick(3) > 0 { up[up.len() - 1] } else { up[pick(up.len())] };
                    let h = &helpers[of];
                    let now = h.now.clone().unwrap();
                    let old = h.before.last().cloned().filter(|_| pick(3) == 0);
                    let (port, token) = old.clone().unwrap_or(now);
                    let online = pick(3) > 0;
                    mgr.update_tailscale_status(&core, &h.rt, HelperStatus { online, expired: false, login: "a@b".into() }, port, &token);
                    match (used == Used::Tailscale(of), old.is_some()) {
                        (true, false) => {
                            say(if online { "the helper in use is online" } else { "the helper in use is offline" });
                            installed = online;
                        }
                        (true, true) => {
                            say("a status of the helper before the restart");
                            if online && installed && Some(port) == h.now.as_ref().map(|n| n.0) {
                                say("one that says online at the port in use");
                            }
                        }
                        (false, _) => say("a status of a replaced helper"),
                    }
                }
                _ => {
                    say("a helper is lost");
                    let of = pick(helpers.len());
                    mgr.mark_tailscale_offline(&core, &helpers[of].rt);
                    installed &= used != Used::Tailscale(of);
                }
            }
            let at = format!("run {run}, {steps:?}");
            assert_eq!(core.has_remote(), installed, "{at}: remote backend");
            let shown = mgr.get().unwrap();
            assert_eq!((shown.revoked, shown.online), (revoked, installed && matches!(used, Used::Tailscale(_))), "{at}: link.get");
            if let (Used::Tailscale(n), true, 5..=13) = (used, installed, action) {
                core.backend().unwrap().machines().await.unwrap();
                assert_eq!(Some(&*lock(&sent)), helpers[n].now.as_ref().map(|now| &now.1), "{at}: the token the backend sends");
                *seen.entry("the backend's token is checked").or_insert(0) += 1;
            }
            for (n, h) in helpers.iter().enumerate() {
                for (token, present) in h.before.iter().map(|b| (&b.1, false)).chain(h.now.iter().map(|b| (&b.1, true))) {
                    let taken = mgr.authorize_tailnet(&core, token, "a@b", None).is_ok();
                    assert_eq!(taken, present && installed && used == Used::Tailscale(n), "{at}: helper {n}'s {token}");
                }
            }
        }
    }
    drop(core);
    std::fs::remove_dir_all(&dir).unwrap();
    println!("{seen:#?}");
    let checks = ["one that says online at the port in use", "the backend's token is checked"];
    assert_eq!(seen.iter().filter(|(what, _)| !checks.contains(what)).map(|(_, n)| n).sum::<usize>(), 1500 * 30, "a step did nothing");
    assert_eq!(seen.len(), 13, "{seen:#?}");
    assert!(seen.values().all(|n| *n > 50), "{seen:#?}");
}

/// What the fake helper and hub answer, and what reached them.
#[derive(Default)]
struct FarSide {
    /// The directory they list; `None` fails the read.
    list: Option<Vec<crate::protocol::Machine>>,
    /// Holds the next directory read: told once it has arrived, then answered with what it is sent.
    hold: Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<String>)>,
    /// The bearer token and login of each tunnel dialled.
    dialled: Vec<String>,
}

/// A directory read on its way: what answers it, the read, how often the remote had been replaced, and whether a later read has landed.
type Held = (tokio::sync::oneshot::Sender<String>, tokio::task::JoinHandle<Vec<crate::protocol::Machine>>, i32, bool);

/// I49 (B757): while this machine's own Tailscale is down, unanswered or restarting, the machines known so far stay listed as offline and no tunnel passes; they are back once the directory is read again, a read that fails does not drop them, and one sent before the change changes nothing. A stop, another link, another login, also when the remote for it cannot be built, and an expired login empty the list. Each machine keeps the login it was listed under, and a tunnel the one it is asked for, which the helper is told and a hub is not.
#[tokio::test]
async fn i49_known_machines_outlast_an_outage_of_the_own_tailscale() {
    use std::sync::{Arc, Mutex, atomic::Ordering};
    use super::{HelperStatus, LinkManager, abort_task, cloudflare, lock};
    use crate::protocol::Machine;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = crate::repo_tmp("link-outage");
    let core = crate::server::Core::open(&dir, &dir, "tok".into(), std::ffi::OsString::new()).unwrap();
    let far = Arc::new(Mutex::new(FarSide::default()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let side = far.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let side = side.clone();
            tokio::spawn(async move {
                let (mut head, mut chunk) = (Vec::new(), [0u8; 1024]);
                while !head.ends_with(b"\r\n\r\n") {
                    let n = socket.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        return;
                    }
                    head.extend_from_slice(&chunk[..n]);
                }
                let head = String::from_utf8(head).unwrap().to_lowercase();
                let mut body = None;
                if head.starts_with("get /api/machines ") {
                    let (hold, list) = { let mut side = lock(&side); (side.hold.take(), side.list.clone()) };
                    body = list.map(|l| serde_json::to_string(&l).unwrap());
                    if let Some((arrived, answer)) = hold {
                        arrived.send(()).unwrap();
                        body = answer.await.ok();
                    }
                } else if head.starts_with("get /api/m/") {
                    let of = |name: &str| head.lines().find_map(|l| l.strip_prefix(name)).unwrap_or("none").to_owned();
                    lock(&side).dialled.push(format!("{} {}", of("authorization: bearer "), of("x-ely-login: ")));
                }
                let reply = match body {
                    Some(b) => format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len()),
                    None => "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
                };
                // Core lets go of a read when its caller is gone.
                socket.write_all(reply.as_bytes()).await.ok();
            });
        }
    });
    let served = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("127.0.0.1:{}", served.local_addr().unwrap().port());
    let serving = tokio::spawn(crate::server::serve(served, core.clone()));
    let http = reqwest::Client::new();
    let read = || {
        let req = http.get(format!("http://{base}/api/machines")).bearer_auth("tok");
        async move { req.send().await.unwrap().json::<Vec<Machine>>().await.unwrap().into_iter().filter(|m| m.id != "local").collect::<Vec<_>>() }
    };
    let dial = || {
        let req = http.get(format!("http://{base}/api/m/ely-a")).bearer_auth("tok").header("x-ely-login", "a%40x").header("connection", "upgrade").header("upgrade", "websocket");
        let req = req.header("sec-websocket-version", "13").header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
        async move { req.send().await.unwrap().status() }
    };
    let machine = |id: &str, online: bool| Machine { id: id.into(), name: id.into(), online, login: Some("a@x".into()) };
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut pick = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    let mut seen = std::collections::BTreeMap::<&str, usize>::new();
    for run in 0..300 {
        let mgr = LinkManager::open(&dir);
        core.set_remote(None);
        let sign_in = |mgr: &LinkManager| {
            let (stop, task) = mgr.activate_tailscale(&core, &dir, "m", dir.join("none"), None, None);
            abort_task(stop, task);
            lock(&mgr.state).ts.clone().unwrap()
        };
        let helper = |rt: &super::TailscaleRuntime, token: &str| {
            rt.helper_port.store(port, Ordering::Release);
            *lock(&rt.helper_token) = Some(token.to_owned());
        };
        let mut rt = Some(sign_in(&mgr));
        let mut token = format!("t{run}-0");
        helper(rt.as_ref().unwrap(), &token);
        // The machines known, the login they belong to, whether a remote is installed, how often it was replaced, whether the login expired.
        let (mut known, mut login, mut up, mut swaps, mut expired) = (Vec::<Machine>::new(), String::new(), false, 0, false);
        let mut held: Option<Held> = None;
        let mut steps = Vec::new();
        for step in 0..24 {
            let action = if held.is_some() && pick(4) == 0 { 10 } else if rt.is_none() { [6, 7, 8, 9, 10][pick(5)] } else { [0, 0, 0, 0, 1, 2, 2, 2, 3, 4, 4, 5, 6, 7, 8, 8, 8, 9, 9, 10, 11, 11][pick(22)] };
            let had = known.len();
            let away = |known: &mut Vec<Machine>| known.iter_mut().for_each(|m| m.online = false);
            let what = match (action, &rt) {
                (0 | 1, Some(rt)) => {
                    let next = if action == 0 { "a@x" } else { ["a@x", "b@x"][pick(2)] };
                    let st = HelperStatus { online: true, expired: false, login: next.into() };
                    mgr.update_tailscale_status(&core, rt, st, port, &token);
                    let other = login != next;
                    if !up || other {
                        swaps += 1;
                        away(&mut known);
                    }
                    if other {
                        known.clear();
                    }
                    let back = !up;
                    (login, up, expired) = (next.to_owned(), true, false);
                    if other && had > 0 { "another login" } else if back && had > 0 { "back after an outage" } else { "online" }
                }
                (2 | 3, Some(rt)) => {
                    // A node that is starting may not say who it belongs to.
                    let said = if pick(2) == 0 { String::new() } else { login.clone() };
                    let exp = action == 3;
                    if exp {
                        mgr.update_tailscale_status(&core, rt, HelperStatus { online: false, expired: true, login: said }, port, &token);
                    } else if pick(2) == 0 {
                        mgr.update_tailscale_status(&core, rt, HelperStatus { online: false, expired: false, login: said }, port, &token);
                        expired = false;
                    } else {
                        mgr.mark_tailscale_offline(&core, rt);
                    }
                    swaps += i32::from(up || (exp && !expired));
                    expired |= exp;
                    away(&mut known);
                    if exp {
                        known.clear();
                    }
                    let was = std::mem::take(&mut up);
                    match (exp, was, had > 0) { (true, false, true) => "expired during an outage", (true, ..) => "expired", (_, true, true) => "down with machines known", _ => "down" }
                }
                (4, Some(rt)) => {
                    mgr.clear_tailscale_runtime(&core, rt);
                    token = format!("t{run}-{step}");
                    helper(rt, &token);
                    swaps += i32::from(up);
                    up = false;
                    away(&mut known);
                    "the helper restarts"
                }
                (5, Some(_)) => {
                    rt = Some(sign_in(&mgr));
                    token = format!("t{run}-{step}");
                    helper(rt.as_ref().unwrap(), &token);
                    swaps += 1;
                    (up, expired) = (false, false);
                    away(&mut known);
                    if had > 0 { "signs in again with machines known" } else { "signs in again" }
                }
                (11, Some(rt)) => {
                    let next = ["a@x", "b@x"][pick(2)];
                    // No request can carry this token, so the remote for it cannot be built.
                    helper(rt, "bad\n");
                    mgr.update_tailscale_status(&core, rt, HelperStatus { online: true, expired: false, login: next.into() }, port, "bad\n");
                    helper(rt, &token);
                    let keep = login == next;
                    if !up || !keep {
                        swaps += 1;
                        up = false;
                        away(&mut known);
                    }
                    if !keep {
                        known.clear();
                    }
                    (login, expired) = (next.to_owned(), false);
                    match (keep, had > 0) { (true, true) => "the remote cannot be built, same login", (false, true) => "the remote cannot be built, another login", _ => "the remote cannot be built" }
                }
                (6, _) if pick(3) == 0 => {
                    mgr.stop(&core);
                    swaps += 1;
                    known.clear();
                    (rt, up, expired) = (None, false, false);
                    login.clear();
                    if had > 0 { "stop with machines known" } else { "stop" }
                }
                (7, _) if pick(3) == 0 => {
                    let saved = SavedLink::Cloudflare { url: format!("http://127.0.0.1:{port}"), id: "m_self".into(), token: "hub".into() };
                    let (stop, task) = mgr.activate_cloudflare(&core, saved.clone(), cloudflare::build_remote(&saved).unwrap());
                    abort_task(stop, task);
                    swaps += 1;
                    known.clear();
                    (rt, up, expired, token) = (None, true, false, "hub".into());
                    login.clear();
                    if had > 0 { "another link with machines known" } else { "another link" }
                }
                (9, _) if held.is_none() && up => {
                    let (arrived, has) = tokio::sync::oneshot::channel();
                    let (answer, waits) = tokio::sync::oneshot::channel();
                    lock(&far).hold = Some((arrived, waits));
                    let reading = tokio::spawn(read());
                    has.await.unwrap();
                    held = Some((answer, reading, swaps, false));
                    "a read is held"
                }
                (10, _) if held.is_some() => {
                    let (answer, reading, at, passed) = held.take().unwrap();
                    let late = vec![machine("ely-late", true)];
                    answer.send(serde_json::to_string(&late).unwrap()).unwrap();
                    let lands = at == swaps && !passed;
                    if lands {
                        known = late;
                    }
                    assert_eq!(reading.await.unwrap(), known, "run {run}, {steps:?}: a held read, lands {lands}");
                    if lands { "a held read lands" } else if !up && had > 0 { "a held read comes late in an outage" } else { "a held read comes late" }
                }
                _ => {
                    let fails = pick(3) == 0;
                    let list: Vec<Machine> = ["ely-a", "ely-b"].iter().filter_map(|id| [None, Some(false), Some(true), Some(true)][pick(4)].map(|on| machine(id, on))).collect();
                    lock(&far).list = (!fails).then(|| list.clone());
                    if up && fails {
                        away(&mut known);
                    } else if up {
                        known = list;
                    }
                    if up && let Some(held) = &mut held {
                        held.3 = true;
                    }
                    assert_eq!(read().await, known, "run {run}, {steps:?}: a read, fails {fails}, up {up}");
                    match (up, fails, had > 0) { (true, true, true) => "a read fails with machines known", (false, _, true) => "a read in an outage", _ => "a read" }
                }
            };
            steps.push(what);
            *seen.entry(what).or_insert(0) += 1;
            let at = format!("run {run}, {steps:?}");
            assert_eq!(core.has_remote(), up, "{at}: a remote is installed");
            if !up {
                assert_eq!(read().await, known, "{at}: the list with no remote");
            }
            lock(&far).dialled.clear();
            let status = dial().await;
            assert!(status.is_client_error() || status.is_server_error(), "{at}: {status}");
            assert_eq!(lock(&far).dialled, if up { vec![format!("{token} {}", if rt.is_some() { "a%40x" } else { "none" })] } else { vec![] }, "{at}: the tunnels let through");
        }
        if let Some((answer, reading, ..)) = held {
            drop(answer);
            reading.await.unwrap();
        }
        mgr.stop(&core);
    }
    serving.abort();
    drop(core);
    println!("{seen:#?}");
    for what in ["the remote cannot be built, same login", "the remote cannot be built, another login", "another login", "back after an outage", "expired during an outage", "down with machines known", "the helper restarts", "signs in again with machines known", "stop with machines known", "another link with machines known", "a held read lands", "a held read comes late in an outage", "a read fails with machines known", "a read in an outage"] {
        assert!(seen.get(what).is_some_and(|n| *n >= 10), "{what}: {seen:#?}");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// I49 (B757): signing in again with a helper that is up keeps the machines known, offline, only under the same login, also when the remote for it cannot be built.
#[tokio::test]
async fn i49_signing_in_again_keeps_the_machines_only_under_the_same_login() {
    use super::{HelperStatus, LinkManager, abort_task, lock, tailscale::RunningHelper};
    use crate::protocol::Machine;
    let dir = crate::repo_tmp("link-again");
    let core = crate::server::Core::open(&dir, &dir, "tok".into(), std::ffi::OsString::new()).unwrap();
    let known = Machine { id: "ely-a".into(), name: "a".into(), online: true, login: Some("a@x".into()) };
    for login in ["a@x", "b@x"] {
        for token in ["good", "bad\n"] {
            let mgr = LinkManager::open(&dir);
            let signed = |login: &str, token: &str| {
                let st = HelperStatus { online: true, expired: false, login: login.into() };
                let (stop, task) = mgr.activate_tailscale(&core, &dir, "m", dir.join("none"), Some(RunningHelper::fake(1, token)), Some(st));
                abort_task(stop, task);
            };
            signed("a@x", "good");
            core.know(vec![known.clone()]);
            signed(login, token);
            let left = if login == "a@x" { vec![Machine { online: false, ..known.clone() }] } else { vec![] };
            assert_eq!((core.known(), core.has_remote()), (left, token == "good"), "{login}, {token:?}");
            assert_eq!(lock(&mgr.state).ts_remote_port.is_some(), token == "good", "{login}, {token:?}");
            mgr.stop(&core);
        }
    }
    drop(core);
    std::fs::remove_dir_all(&dir).unwrap();
}

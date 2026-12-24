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

/// I48, I49 (B095, B100, B583, B590), 1500 seeded runs of 30 steps, each pairing, signing in, stopping or having a task of a present, replaced or stopped link report a revocation, a helper's status, its loss or its restart: only the link in use changes whether a remote backend is installed, whether `link.get` shows it online or revoked which helper token `/api/tailnet` takes and which one the backend sends; a status read before its helper's restart changes nothing.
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

//! I56: what `request_quit` makes of Core's answer, however its first 12 bytes arrive.
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::Duration;

use super::{CoreFile, Quit, request_quit};

/// What `request_quit` says to a Core that sends `parts` one after another, each its own packet, and then closes.
fn answered(parts: &[&str]) -> Result<Quit, String> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::scope(|threads| {
        threads.spawn(|| {
            let (mut conn, _) = listener.accept().unwrap();
            conn.set_nodelay(true).unwrap();
            let (mut request, mut chunk) = (Vec::new(), [0u8; 512]);
            while !request.ends_with(b"\r\n\r\n") {
                let n = conn.read(&mut chunk).unwrap();
                assert!(n > 0, "the request was cut: {}", String::from_utf8_lossy(&request));
                request.extend_from_slice(&chunk[..n]);
            }
            for (i, part) in parts.iter().enumerate() {
                if i > 0 {
                    std::thread::sleep(Duration::from_millis(10));
                }
                // The app hangs up once it knows the status.
                let _ = conn.write_all(part.as_bytes());
            }
        });
        request_quit(&CoreFile { port, token: "t".into(), version: None })
    })
}

/// I56 (B325), exhaustive over six statuses × the 12 bytes that tell them sent whole, cut at any one or two places, or a byte at a time, and × an answer that ends after any fewer: a whole status is taken as what it says however it was cut (409 busy, 404 and 405 a Core without the route, 401 an error, others consent), and one that ends early as consent, since Core may stop before its answer is out.
#[test]
fn i56_a_status_line_is_read_whole_however_it_is_cut() {
    const HEAD: usize = "HTTP/1.1 409".len();
    let statuses = ["204 No Content", "401 Unauthorized", "404 Not Found", "405 Method Not Allowed", "409 Conflict", "500 Internal Server Error"];
    let mut cuts: Vec<Vec<usize>> = vec![Vec::new(), (1..HEAD).collect()];
    for a in 1..HEAD {
        cuts.push(vec![a]);
        cuts.extend((a + 1..HEAD).map(|b| vec![a, b]));
    }
    assert_eq!(cuts.len(), 2 + 11 + 55);
    let told: Vec<[usize; 4]> = std::thread::scope(|threads| {
        let runs: Vec<_> = statuses.map(|status| {
            let cuts = &cuts;
            threads.spawn(move || {
                let line = format!("HTTP/1.1 {status}\r\n\r\n");
                let mut told = [0; 4];
                for cut in cuts {
                    let ends = cut.iter().copied().chain([line.len()]);
                    let mut from = 0;
                    let parts: Vec<&str> = ends.map(|to| &line[std::mem::replace(&mut from, to)..to]).collect();
                    let got = answered(&parts);
                    let right = match &status[..3] {
                        "401" => got.is_err(),
                        "404" | "405" => got == Ok(Quit::Unsupported),
                        "409" => got == Ok(Quit::Busy),
                        _ => got == Ok(Quit::Asked),
                    };
                    assert!(right, "{parts:?}: {got:?}");
                    told[match got { Err(_) => 0, Ok(Quit::Unsupported) => 1, Ok(Quit::Busy) => 2, Ok(Quit::Asked) => 3 }] += 1;
                }
                for early in 0..HEAD {
                    assert_eq!(answered(&[&line[..early]]), Ok(Quit::Asked), "{:?} and no more", &line[..early]);
                }
                told
            })
        }).into_iter().collect();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    let sum = |i: usize| told.iter().map(|t| t[i]).sum::<usize>();
    assert_eq!([sum(0), sum(1), sum(2), sum(3)], [68, 2 * 68, 68, 2 * 68], "errors, missing routes, busy, consent");
}

//! I24: what the agents Core starts hold of the files and sockets it opens at the same moment. Only Unix hands open files to a child by default.
#![cfg(unix)]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use ely::acp::Connection;
use tokio::task::JoinHandle;

const AGENTS: usize = 30;
const GITS: usize = 6;
const LIMIT: Duration = Duration::from_secs(20);

/// The tests take turns, as an agent of the one could hold what the other opens.
static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Agents that never answer; each wrote its open files to a file of its own and stays until its connection is dropped, which ends its input.
struct Agents(Vec<(PathBuf, JoinHandle<()>)>);

impl Agents {
    fn start(root: &Path, round: usize, count: usize) -> Self {
        let one = |n| {
            let file = root.join(format!("agent-{round}-{n}"));
            // Its output stays open as file 3, or Core would take the agent for ended.
            let command = ["sh", "-c", "ls /dev/fd > \"$0.new\" && mv \"$0.new\" \"$0\" && exec cat 3>&1 > /dev/null", file.to_str().unwrap()].map(str::to_owned);
            let agent = tokio::spawn(async move {
                let ended = Connection::start(&command, &[], tokio::sync::mpsc::unbounded_channel().0).await;
                eprintln!("an agent ended: {:?}", ended.map(drop));
            });
            (file, agent)
        };
        Self((0..count).map(one).collect())
    }

    /// The open files each agent began with.
    async fn open_files(&self) -> Vec<Vec<u32>> {
        let start = Instant::now();
        while !self.0.iter().all(|(file, _)| file.exists()) {
            assert!(start.elapsed() < LIMIT * 3, "the agents never started");
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        self.0.iter().map(|(file, _)| fs::read_to_string(file).unwrap().lines().map(|fd| fd.parse().unwrap()).collect()).collect()
    }

    /// Whether every agent still runs: Core's wait for its answer ends with it.
    fn stay(&self) -> bool {
        self.0.iter().all(|(_, agent)| !agent.is_finished())
    }
}

impl Drop for Agents {
    fn drop(&mut self) {
        for (_, agent) in &self.0 {
            agent.abort();
        }
    }
}

/// Threads that run git again and again until dropped, also by a failed test; one that a git holds longer than the wait for it is left behind.
struct Gits {
    over: Arc<AtomicBool>,
    ran: Receiver<usize>,
    left: usize,
}

impl Gits {
    fn start(repo: &Path) -> Self {
        let (tell, ran) = channel();
        let mut gits = Self { over: Arc::new(AtomicBool::new(false)), ran, left: 0 };
        for _ in 0..GITS {
            let (repo, over, tell) = (repo.to_owned(), gits.over.clone(), tell.clone());
            std::thread::spawn(move || {
                let mut runs = 0;
                while runs == 0 || !over.load(Ordering::Relaxed) {
                    ely::files::base(&repo).unwrap();
                    runs += 1;
                }
                let _ = tell.send(runs);
            });
            gits.left += 1;
        }
        gits
    }

    /// Lets no thread start another git, waits up to `limit` for them, and gives how often those that ended ran it.
    fn end(&mut self, limit: Duration) -> usize {
        self.over.store(true, Ordering::Relaxed);
        let (start, mut runs) = (Instant::now(), 0);
        while self.left > 0
            && let Ok(ran) = self.ran.recv_timeout(limit.saturating_sub(start.elapsed()))
        {
            self.left -= 1;
            runs += ran;
        }
        runs
    }
}

impl Drop for Gits {
    fn drop(&mut self) {
        self.end(Duration::from_secs(5));
    }
}

/// I24 (B736): git that Core runs while agents start ends without waiting for one, and an agent holds no pipe that Core opened at the same moment.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn i24_an_agent_holds_no_pipe_core_opens_as_it_starts() {
    let _turn = TURN.lock().await;
    let root = common::workdir("start-races");
    let repo = root.join("repo");
    fs::create_dir(&repo).unwrap();
    for args in [&["init", "-q"][..], &["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "base"]] {
        assert!(Command::new("git").arg("-C").arg(&repo).args(args).status().unwrap().success(), "git {args:?}");
    }
    let calm = Agents::start(&root, 0, 1);
    let own = calm.open_files().await.remove(0);
    assert!([0, 1, 2].iter().all(|fd| own.contains(fd)), "an agent's own files: {own:?}");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(calm.stay(), "an agent ended by itself");
    drop(calm);
    let (mut held, mut foreign, mut stayed, mut runs, mut rounds) = (0, Vec::new(), true, 0, 0);
    while rounds < 25 && held == 0 && foreign.is_empty() && stayed {
        rounds += 1;
        let mut gits = Gits::start(&repo);
        let agents = Agents::start(&root, rounds, AGENTS);
        foreign.extend(agents.open_files().await.into_iter().filter(|files| *files != own));
        runs += gits.end(LIMIT);
        held += gits.left;
        // Only agents that are still there show that nothing waited for them.
        stayed = agents.stay();
    }
    fs::remove_dir_all(&root).unwrap();
    println!("{rounds} rounds, {runs} git runs");
    assert!(stayed, "round {rounds}: an agent ended by itself");
    assert_eq!((held, foreign), (0, Vec::new()), "round {rounds}: what waited for an agent, and agents' open files, their own being {own:?}");
}

/// Whether this process has the socket at the other end of the one at `caller`.
#[cfg(target_os = "macos")]
fn accepted(caller: std::net::SocketAddr) -> bool {
    fs::read_dir("/dev/fd").unwrap().any(|entry| {
        let fd = entry.unwrap().file_name().to_str().unwrap().parse().unwrap();
        // SAFETY: a query with room for the answer; a number that is no such socket gives an error.
        unsafe {
            let mut peer: libc::sockaddr_in = std::mem::zeroed();
            let mut len = size_of_val(&peer) as libc::socklen_t;
            libc::getpeername(fd, (&raw mut peer).cast(), &mut len) == 0 && i32::from(peer.sin_family) == libc::AF_INET && u16::from_be(peer.sin_port) == caller.port()
        }
    })
}

/// I24 (B736): Core takes no connection while a process starts, or the process would hold it; it takes it right after.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn i24_core_takes_no_connection_while_a_process_starts() {
    use std::io::{Read, Write};

    let _turn = TURN.lock().await;
    let root = common::workdir("start-accept");
    let core = ely::server::Core::open(&root, &root, "tok".into(), Default::default()).unwrap();
    let listener = core.listen(&root).await.unwrap();
    let at = listener.local_addr().unwrap();
    let served = tokio::spawn(ely::server::serve(listener, core.clone()));
    let (early, late, taken) = tokio::task::spawn_blocking(move || {
        const ASK: &[u8] = b"GET /api/machines HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
        let mut answer = [0; 12];
        let mut first = std::net::TcpStream::connect(at).unwrap();
        first.set_read_timeout(Some(LIMIT)).unwrap();
        first.write_all(ASK).unwrap();
        first.read_exact(&mut answer).unwrap();
        // Core waits for the next connection again by then; one that had not yet looked for any would look only after the start.
        std::thread::sleep(Duration::from_millis(300));
        // As a start that takes a second.
        let (mut socket, early, taken) = ely::start::alone(|| {
            let mut socket = std::net::TcpStream::connect(at).unwrap();
            socket.write_all(ASK).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let early = socket.read(&mut answer).map_err(|e| e.kind());
            let taken = accepted(socket.local_addr().unwrap());
            (socket, early, taken)
        });
        socket.set_read_timeout(Some(LIMIT)).unwrap();
        let late = socket.read_exact(&mut answer).map(|()| answer);
        (early, late, (taken, accepted(socket.local_addr().unwrap())))
    })
    .await
    .unwrap();
    served.abort();
    drop(core);
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(taken, (false, true), "whether Core had the connection during the start, and after");
    assert_eq!(early, Err(std::io::ErrorKind::WouldBlock), "answered during the start");
    assert_eq!(&late.unwrap(), b"HTTP/1.1 401");
}

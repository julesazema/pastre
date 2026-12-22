use crate::{now_ms, ring::Ring, status};
use pastre_protocol::{
    AgentKind, Event, HistoryEvent, HistoryKind, LaunchSpec, SessionId, SessionInfo, SessionStatus,
};
use std::collections::VecDeque;
use anyhow::{Context, Result};
use bytes::Bytes;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::{
    io::{Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc as std_mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::broadcast;
use tracing::{debug, info};

/// Output chunks buffered per subscriber before it is considered lagging.
const OUTPUT_CHANNEL: usize = 1024;
/// Activity log entries kept per session.
const HISTORY: usize = 300;

pub struct SpawnArgs {
    pub id: SessionId,
    pub name: String,
    pub agent: AgentKind,
    pub cwd: PathBuf,
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub cols: u16,
    pub rows: u16,
    pub hooked: bool,
    pub ring_capacity: usize,
    pub dir: PathBuf,
    pub spec: LaunchSpec,
    pub worktree: Option<pastre_protocol::SessionWorktree>,
    pub project: Option<PathBuf>,
    pub restarted_from: Option<SessionId>,
}

/// Timing data for heuristic status detection.
pub struct Activity {
    pub last_output: Instant,
    /// None until the user first types.
    pub last_input: Option<Instant>,
    pub input_since_idle: bool,
    pub working_since: Option<Instant>,
}

struct Output {
    ring: Ring,
    tx: broadcast::Sender<Bytes>,
}

pub struct Session {
    pub id: SessionId,
    /// Per-session runtime dir, removed with the session.
    pub dir: PathBuf,
    pub activity: Mutex<Activity>,
    info: Mutex<SessionInfo>,
    output: Mutex<Output>,
    /// None for a session brought back from disk, which has no process.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    input: Mutex<Option<std_mpsc::Sender<Bytes>>>,
    events: broadcast::Sender<Event>,
    hooked: AtomicBool,
    history: Mutex<VecDeque<HistoryEvent>>,
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }
}

impl Session {
    pub fn spawn(a: SpawnArgs, events: broadcast::Sender<Event>) -> Result<Arc<Session>> {
        let program = a.argv.first().context("empty command line")?.clone();
        let pair = native_pty_system().openpty(pty_size(a.cols, a.rows)).context("opening a pty")?;
        let mut cmd = CommandBuilder::new(&program);
        cmd.args(&a.argv[1..]);
        cmd.cwd(&a.cwd);
        for key in &a.env_remove {
            cmd.env_remove(key);
        }
        for (k, v) in &a.env {
            cmd.env(k, v);
        }
        let mut child =
            pair.slave.spawn_command(cmd).with_context(|| format!("failed to start `{program}`"))?;
        drop(pair.slave);
        let reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let pid = child.process_id();

        let now = now_ms();
        let info = SessionInfo {
            id: a.id,
            name: a.name,
            agent: a.agent,
            cwd: a.cwd,
            argv: a.argv,
            pid,
            status: SessionStatus::Starting,
            attention: false,
            detail: None,
            exit_code: None,
            agent_session_id: None,
            created_at_ms: now,
            status_changed_at_ms: now,
            cols: a.cols,
            rows: a.rows,
            spec: a.spec,
            worktree: a.worktree,
            project: a.project,
            activity: None,
            last_prompt: None,
            turn_started_ms: None,
            last_turn_ms: None,
            interrupted: false,
            touched_files: Vec::new(),
            restarted_from: a.restarted_from,
            ports: Vec::new(),
            last_reply: None,
        };
        let (tx, _) = broadcast::channel(OUTPUT_CHANNEL);
        let (in_tx, in_rx) = std_mpsc::channel::<Bytes>();
        let start = Instant::now();
        let session = Arc::new(Session {
            id: a.id,
            dir: a.dir,
            activity: Mutex::new(Activity {
                last_output: start,
                last_input: None,
                input_since_idle: false,
                working_since: None,
            }),
            info: Mutex::new(info.clone()),
            output: Mutex::new(Output { ring: Ring::new(a.ring_capacity), tx }),
            master: Mutex::new(Some(pair.master)),
            input: Mutex::new(Some(in_tx)),
            events,
            hooked: AtomicBool::new(a.hooked),
            history: Mutex::new(VecDeque::new()),
        });
        session.record(HistoryKind::Start, format!("Started {program}"));
        // Announce before any thread can emit an update for this session.
        let _ = session.events.send(Event::SessionUpdated { session: info });
        info!(id = %session.id, ?pid, %program, "session started");

        let short = &a.id.to_string()[..8];
        thread::Builder::new().name(format!("pty-w-{short}")).spawn(move || {
            let mut w = writer;
            for data in in_rx {
                if w.write_all(&data).and_then(|_| w.flush()).is_err() {
                    break;
                }
            }
        })?;

        let (done_tx, done_rx) = std_mpsc::channel::<()>();
        let rs = session.clone();
        thread::Builder::new().name(format!("pty-r-{short}")).spawn(move || {
            let mut r = reader;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match r.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => rs.on_output(&buf[..n]),
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break, // EIO once the child side is gone
                }
            }
            let _ = done_tx.send(());
        })?;

        let ws = session.clone();
        thread::Builder::new().name(format!("pty-x-{short}")).spawn(move || {
            let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(-1);
            // Let the reader drain the last output before announcing the exit.
            let _ = done_rx.recv_timeout(Duration::from_millis(500));
            ws.on_exit(code);
        })?;

        Ok(session)
    }

    /// A session saved by a previous daemon (see `persist`): exited, with no
    /// process, kept so its tab survives and it can be resumed.
    pub fn restored(info: SessionInfo, dir: PathBuf, ring_capacity: usize, events: broadcast::Sender<Event>) -> Arc<Session> {
        let (tx, _) = broadcast::channel(OUTPUT_CHANNEL);
        let now = Instant::now();
        let interrupted = info.interrupted;
        let session = Arc::new(Session {
            id: info.id,
            dir,
            activity: Mutex::new(Activity { last_output: now, last_input: None, input_since_idle: false, working_since: None }),
            info: Mutex::new(info),
            output: Mutex::new(Output { ring: Ring::new(ring_capacity), tx }),
            master: Mutex::new(None),
            input: Mutex::new(None),
            events,
            hooked: AtomicBool::new(false),
            history: Mutex::new(VecDeque::new()),
        });
        if interrupted {
            session.record(HistoryKind::Exit, "Stopped with the daemon (restart or reboot)".into());
        }
        session
    }

    pub fn info(&self) -> SessionInfo {
        self.info.lock().unwrap().clone()
    }

    pub fn is_exited(&self) -> bool {
        self.info.lock().unwrap().status == SessionStatus::Exited
    }

    /// What runs in the session besides its own process (a shell's foreground
    /// program, else one of its background jobs), by name; `None` when it is
    /// alone (a shell at its prompt). Also its current folder.
    pub fn running(&self) -> (Option<String>, Option<PathBuf>) {
        let Some(pid) = self.info().pid.filter(|_| !self.is_exited()).map(|p| p as libc::pid_t) else {
            return (None, None);
        };
        let cwd = std::fs::read_link(format!("/proc/{pid}/cwd")).ok();
        let foreground = self.master.lock().unwrap().as_ref().and_then(|m| m.process_group_leader());
        let other = match foreground {
            Some(fg) if fg > 0 && fg != pid => Some(fg),
            _ => child_processes(pid).into_iter().next(),
        };
        (other.map(|p| process_name(p).unwrap_or_else(|| "a program".into())), cwd)
    }

    pub fn status(&self) -> SessionStatus {
        self.info.lock().unwrap().status
    }

    pub fn agent(&self) -> AgentKind {
        self.info.lock().unwrap().agent
    }

    pub fn status_changed_at_ms(&self) -> u64 {
        self.info.lock().unwrap().status_changed_at_ms
    }

    pub fn is_hooked(&self) -> bool {
        self.hooked.load(Ordering::Relaxed)
    }

    pub fn set_hooked(&self) {
        self.hooked.store(true, Ordering::Relaxed);
    }

    /// Applies `f` to the session info and broadcasts the result if anything changed.
    /// The event is sent under the lock so clients see updates in order.
    pub fn update(&self, f: impl FnOnce(&mut SessionInfo)) {
        let mut info = self.info.lock().unwrap();
        let before = info.clone();
        f(&mut info);
        if *info == before {
            return;
        }
        if info.status != before.status {
            info.status_changed_at_ms = now_ms();
        }
        let _ = self.events.send(Event::SessionUpdated { session: info.clone() });
    }

    /// Scrollback snapshot plus a receiver for everything after it, taken atomically
    /// so a client sees no gap and no duplicate.
    pub fn subscribe(&self) -> (Vec<u8>, broadcast::Receiver<Bytes>) {
        let out = self.output.lock().unwrap();
        let (snapshot, rx) = (out.ring.snapshot(), out.tx.subscribe());
        drop(out);
        (snapshot.replay(), rx)
    }

    /// Writes `parts` one after the other, then Enter. Each part waits for the
    /// program to show something (at most `ECHO_MAX`), then `pause`, so that it
    /// reads each apart: text and Enter read together count as a paste.
    pub async fn submit(&self, parts: Vec<(Bytes, Duration)>) {
        const ECHO_MAX: Duration = Duration::from_millis(1000);
        for (data, pause) in parts {
            let mut output = self.output.lock().unwrap().tx.subscribe();
            self.write(data);
            let _ = tokio::time::timeout(ECHO_MAX, output.recv()).await;
            tokio::time::sleep(pause).await;
        }
        self.write(Bytes::from_static(b"\r"));
    }

    pub fn write(&self, data: Bytes) {
        if let Some(tx) = self.input.lock().unwrap().as_ref() {
            let _ = tx.send(data);
        }
        status::on_input(self);
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        anyhow::ensure!(cols > 0 && rows > 0, "terminal size must be positive");
        if self.is_exited() {
            return Ok(());
        }
        if let Some(master) = self.master.lock().unwrap().as_ref() {
            master.resize(pty_size(cols, rows))?;
        }
        self.update(|i| {
            i.cols = cols;
            i.rows = rows;
        });
        Ok(())
    }

    /// Makes full-screen programs repaint by bouncing the terminal size (SIGWINCH).
    pub fn nudge_redraw(self: &Arc<Self>) {
        let (cols, rows) = {
            let i = self.info.lock().unwrap();
            (i.cols, i.rows)
        };
        if rows < 2 || self.is_exited() {
            return;
        }
        if let Some(master) = self.master.lock().unwrap().as_ref() {
            let _ = master.resize(pty_size(cols, rows - 1));
        }
        let s = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            if !s.is_exited() {
                if let Some(master) = s.master.lock().unwrap().as_ref() {
                    let _ = master.resize(pty_size(cols, rows));
                }
            }
        });
    }

    /// Sends `sig` to the session's whole process group (the child leads its own session).
    pub fn signal_group(&self, sig: libc::c_int) {
        let info = self.info.lock().unwrap();
        if info.status == SessionStatus::Exited {
            return; // the pid may have been reused
        }
        if let Some(pid) = info.pid {
            // SAFETY: plain syscall; pid is the leader of the session's group.
            unsafe { libc::killpg(pid as libc::pid_t, sig) };
        }
    }

    /// SIGHUP like a closed terminal, then escalate to SIGTERM and SIGKILL.
    pub fn kill(self: &Arc<Self>) {
        self.signal_group(libc::SIGHUP);
        let s = self.clone();
        tokio::spawn(async move {
            for sig in [libc::SIGTERM, libc::SIGKILL] {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if s.is_exited() {
                    return;
                }
                debug!(id = %s.id, sig, "escalating kill");
                s.signal_group(sig);
            }
        });
    }

    fn on_output(&self, data: &[u8]) {
        {
            let mut out = self.output.lock().unwrap();
            out.ring.push(data);
            let _ = out.tx.send(Bytes::copy_from_slice(data));
        }
        status::on_output(self);
    }

    fn on_exit(&self, code: i32) {
        *self.input.lock().unwrap() = None; // stops the writer thread
        info!(id = %self.id, code, "session exited");
        self.record(HistoryKind::Exit, format!("Exited with code {code}"));
        self.update(|i| {
            i.status = SessionStatus::Exited;
            i.exit_code = Some(code);
            i.detail = None;
            i.activity = None;
            i.turn_started_ms = None;
        });
    }

    /// Adds a line to the activity log (the same text twice in a row is kept once).
    pub fn record(&self, kind: HistoryKind, text: String) {
        let mut h = self.history.lock().unwrap();
        if h.back().is_some_and(|e| e.kind == kind && e.text == text) {
            return;
        }
        if h.len() == HISTORY {
            h.pop_front();
        }
        h.push_back(HistoryEvent { at_ms: now_ms(), kind, text });
    }

    pub fn history(&self) -> Vec<HistoryEvent> {
        self.history.lock().unwrap().iter().cloned().collect()
    }
}

/// The processes started by `pid` (Linux: `/proc/<pid>/task/*/children`).
pub(crate) fn child_processes(pid: libc::pid_t) -> Vec<libc::pid_t> {
    let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else { return Vec::new() };
    tasks
        .flatten()
        .filter_map(|t| std::fs::read_to_string(t.path().join("children")).ok())
        .flat_map(|list| list.split_whitespace().filter_map(|p| p.parse().ok()).collect::<Vec<_>>())
        .collect()
}

fn process_name(pid: libc::pid_t) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    Some(name.trim().to_string()).filter(|n| !n.is_empty())
}

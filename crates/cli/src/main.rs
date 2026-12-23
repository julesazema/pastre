//! `pastre`: command-line client for pastred, and the relay agent hooks call.

use pastre_protocol::{
    activity::{edited_file, one_line, summarize_tool, without_paste_tags},
    client::{connect_or_spawn, live_socket, terminate_daemon, Client, ClientError, Incoming},
    paths, AgentKind, Event, LaunchSpec, Profile, RemoteAction, Reply, Request, SessionId, SessionInfo, SessionStatus,
    WorktreeAction, WorktreeInfo, WorktreeSpec,
};
use anyhow::{bail, Context, Result};
use bytes::Bytes;
use clap::{Parser, Subcommand};
use std::{
    io::Read,
    path::PathBuf,
    process::ExitCode,
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    signal::unix::{signal, SignalKind},
    sync::mpsc,
};

/// Ctrl+] detaches from a session, as in telnet.
const DETACH_KEY: u8 = 0x1d;

#[derive(Subcommand)]
enum WtCmd {
    /// List worktrees with uncommitted changes and unmerged commits
    Ls,
    /// Merge the worktree's branch into its base, then delete it (unless --keep)
    Merge {
        /// Worktree path or branch
        worktree: String,
        /// Commit uncommitted changes first, with this message
        #[arg(short, long)]
        message: Option<String>,
        /// Keep the worktree after merging
        #[arg(long)]
        keep: bool,
    },
    /// Delete the worktree and its branch
    Rm {
        worktree: String,
        /// Even if it has uncommitted changes or unmerged commits
        #[arg(short, long)]
        force: bool,
    },
    /// Stop tracking the worktree, leaving it on disk
    Forget { worktree: String },
}

#[derive(Subcommand)]
enum RemoteCmd {
    /// Whether it is on, the port, paired devices
    Status,
    /// Listen for paired devices on 127.0.0.1 (publish it with `tailscale serve`)
    On {
        /// Port (default: the last one, else 7458)
        #[arg(short, long)]
        port: Option<u16>,
    },
    /// Stop listening; connected devices are cut off
    Off,
    /// A one-time code to pair a new device (valid 10 minutes)
    Pair,
    /// Forget a device (by id, from `pastre remote status`)
    Revoke { device: String },
    /// Publish it on your tailnet with HTTPS (`tailscale serve`)
    Publish,
    /// Stop publishing it on the tailnet
    Unpublish,
}

#[derive(Parser)]
#[command(name = "pastre", version, about = "Control Pastre agent sessions")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// List sessions (`*` after the status: needs your attention)
    Ls,
    /// List launch profiles (edit them in the app or in ~/.config/pastre/profiles.toml)
    Profiles,
    /// Start a session: `pastre new claude`, `pastre new -p "Claude Opus"`, `pastre new shell -- htop`
    New {
        /// claude, agy or shell (ignored with --profile)
        #[arg(default_value = "claude")]
        agent: AgentKind,
        /// Saved profile to use (see `pastre profiles`)
        #[arg(short, long)]
        profile: Option<String>,
        /// Working directory (default: current)
        #[arg(short = 'C', long)]
        cwd: Option<PathBuf>,
        #[arg(short, long)]
        name: Option<String>,
        /// Conversation id to resume
        #[arg(short, long)]
        resume: Option<String>,
        /// Attach right after starting
        #[arg(short, long)]
        attach: bool,
        /// Start in a new git worktree on this branch (created unless it exists)
        #[arg(short, long, value_name = "BRANCH")]
        worktree: Option<String>,
        /// Base of the worktree's new branch (default: the folder's current branch)
        #[arg(long, requires = "worktree")]
        base: Option<String>,
        /// Extra agent arguments; for `shell`, the command to run
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Agent conversations on this computer (resume one with `pastre new <agent> -r <id>`)
    Convs {
        /// Only claude or agy
        #[arg(long)]
        agent: Option<AgentKind>,
        /// Only those started in this folder or below
        #[arg(short = 'C', long)]
        cwd: Option<PathBuf>,
        #[arg(short = 'n', long, default_value_t = 30)]
        limit: usize,
    },
    /// What a session's agent did: prompts, tools, turns
    History { session: String },
    /// Tokens used by each agent (today, last 7 days) and Claude's plan limits
    Usage,
    /// Worktrees created by Pastre: list, merge, delete or forget
    #[command(subcommand)]
    Wt(WtCmd),
    /// Remote access from a phone or another computer (over Tailscale)
    #[command(subcommand)]
    Remote(RemoteCmd),
    /// Attach this terminal to a session (Ctrl+] detaches)
    Attach { session: String },
    /// Stop a session (SIGHUP, then SIGTERM, then SIGKILL)
    Kill { session: String },
    /// Forget an exited session
    Rm { session: String },
    /// Clear a session's attention flag
    Ack { session: String },
    /// Type text into a session, then press Enter (unless --no-enter)
    Send {
        session: String,
        text: String,
        #[arg(long)]
        no_enter: bool,
    },
    /// Print a session's recent output without attaching (raw terminal bytes)
    Tail { session: String },
    /// Check that the daemon is up (starts it if needed)
    Ping,
    /// Stop the daemon and every session it runs
    Shutdown,
    /// Precise agy status: show, install (`on`) or remove (`off`) the Pastre hook
    /// in ~/.gemini/config/hooks.json
    AgyHooks {
        #[arg(value_parser = ["on", "off", "status"], default_value = "status")]
        action: String,
    },
    /// Relay an agent hook event to the daemon (called by agent hook configs)
    #[command(hide = true)]
    Hook { agent: AgentKind, event: String },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    if let Cmd::Hook { agent, event } = &cli.cmd {
        relay_hook(*agent, event);
        return ExitCode::SUCCESS; // never fail or slow down the agent
    }
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
    let result = rt.block_on(run(cli.cmd));
    rt.shutdown_timeout(Duration::from_millis(100));
    match result {
        Ok(code) => code,
        Err(e) => {
            eprintln!("pastre: {e:#}");
            ExitCode::FAILURE
        }
    }
}

async fn run(cmd: Cmd) -> Result<ExitCode> {
    if let Cmd::Shutdown = cmd {
        return shutdown().await;
    }
    let (client, incoming) = connect_or_spawn("pastre").await?;
    match cmd {
        Cmd::Ls => print_sessions(&client.list().await?),
        Cmd::Ping => {
            let n = client.list().await?.len();
            println!("pastred {} at {} — {n} session(s)", client.daemon_version, live_socket().display());
        }
        Cmd::Profiles => {
            for p in profiles(&client).await? {
                let mut line = format!("{:<24} {}", p.name, p.agent);
                if let Some(model) = &p.model {
                    line += &format!("  --model {model}");
                }
                for part in p.command.iter().chain(&p.args) {
                    line += &format!(" {part}");
                }
                if !p.env.is_empty() {
                    line += &format!("  [env: {}]", p.env.keys().cloned().collect::<Vec<_>>().join(", "));
                }
                println!("{line}");
            }
        }
        Cmd::Wt(cmd) => worktree_cmd(&client, cmd).await?,
        Cmd::Remote(cmd) => remote_cmd(&client, cmd).await?,
        Cmd::Convs { agent, cwd, limit } => {
            let cwd = cwd.map(|c| std::fs::canonicalize(&c).unwrap_or(c));
            match client.request(Request::ListConversations { agent, cwd, limit: Some(limit) }).await? {
                Reply::Conversations { conversations } => {
                    if conversations.is_empty() {
                        println!("no conversations found");
                    }
                    for c in conversations {
                        let mark = if c.open_in.is_some() {
                            " [open]"
                        } else if c.recently_active {
                            " [active]"
                        } else {
                            ""
                        };
                        println!("{:<6} {:<38} {:<34} {}{mark}", c.agent.to_string(), c.id, tilde(&c.cwd), c.title);
                    }
                }
                other => bail!("unexpected reply {other:?}"),
            }
        }
        Cmd::Usage => match client.request(Request::Usage).await? {
            Reply::Usage { agents } => {
                if agents.is_empty() {
                    println!("no agent found (claude, agy)");
                }
                for a in agents {
                    println!("{}", a.agent);
                    if let Some(limits) = &a.limits {
                        for (label, w) in [("5 h", &limits.five_hour), ("week", &limits.seven_day)] {
                            if let Some(w) = w {
                                println!("  {label:<6} {:>5.1}%  {}", w.used_percent, resets_in(w.resets_at_ms));
                            }
                        }
                    }
                    for (label, t) in [("today", &a.today), ("7 days", &a.week)] {
                        println!(
                            "  {label:<6} {:>8} tokens  (in {}, out {}, cache write {}, cache read {})",
                            short_count(t.total()),
                            short_count(t.input),
                            short_count(t.output),
                            short_count(t.cache_write),
                            short_count(t.cache_read)
                        );
                    }
                    if let Some(note) = &a.note {
                        println!("  ({note})");
                    }
                }
            }
            other => bail!("unexpected reply {other:?}"),
        },
        Cmd::History { session } => {
            let info = resolve(&client, &session).await?;
            match client.request(Request::History { session: info.id }).await? {
                Reply::History { events } => {
                    for e in events {
                        let secs = e.at_ms / 1000;
                        let (h, m, s) = ((secs / 3600) % 24, (secs / 60) % 60, secs % 60);
                        println!("{h:02}:{m:02}:{s:02} UTC  {:<8} {}", format!("{:?}", e.kind).to_lowercase(), e.text);
                    }
                }
                other => bail!("unexpected reply {other:?}"),
            }
        }
        Cmd::New { agent, profile, cwd, name, resume, attach: and_attach, worktree, base, args } => {
            let cwd = match cwd {
                Some(dir) => dir,
                None => std::env::current_dir()?,
            };
            let mut spec = match profile {
                Some(wanted) => {
                    let all = profiles(&client).await?;
                    let Some(p) = all.iter().find(|p| p.name.eq_ignore_ascii_case(&wanted)) else {
                        let names: Vec<_> = all.iter().map(|p| p.name.as_str()).collect();
                        bail!("no profile named '{wanted}' (have: {})", names.join(", "));
                    };
                    p.launch_spec(cwd, &args)
                }
                None => {
                    let mut spec = LaunchSpec::new(agent, cwd);
                    if agent == AgentKind::Custom {
                        spec.command = args;
                    } else {
                        spec.args = args;
                    }
                    spec
                }
            };
            spec.name = name;
            spec.resume = resume;
            spec.worktree = worktree.map(|branch| WorktreeSpec { branch, base, from: None });
            if let Ok((cols, rows)) = crossterm::terminal::size() {
                (spec.cols, spec.rows) = (cols, rows);
            }
            let info = client.create(spec).await?;
            if and_attach {
                return attach(client, incoming, info).await;
            }
            println!("{}", info.id);
        }
        Cmd::Attach { session } => {
            let info = resolve(&client, &session).await?;
            return attach(client, incoming, info).await;
        }
        Cmd::Kill { session } => {
            let info = resolve(&client, &session).await?;
            client.request(Request::Kill { session: info.id }).await?;
        }
        Cmd::Rm { session } => {
            let info = resolve(&client, &session).await?;
            client.request(Request::Remove { session: info.id }).await?;
        }
        Cmd::AgyHooks { action } => {
            let enable = match action.as_str() {
                "on" => Some(true),
                "off" => Some(false),
                _ => None,
            };
            match client.request(Request::AgyHooks { enable }).await? {
                Reply::Integration { installed, path } => println!(
                    "agy hook {} ({})",
                    if installed { "installed" } else { "not installed" },
                    path.display()
                ),
                other => bail!("unexpected reply {other:?}"),
            }
        }
        Cmd::Ack { session } => {
            let info = resolve(&client, &session).await?;
            client.request(Request::Ack { session: info.id }).await?;
        }
        Cmd::Send { session, text, no_enter } => {
            let info = resolve(&client, &session).await?;
            client.send_input(info.id, Bytes::from(text)).await?;
            if !no_enter {
                // A separate keystroke, so TUIs don't treat Enter as part of a paste.
                tokio::time::sleep(Duration::from_millis(150)).await;
                client.send_input(info.id, Bytes::from_static(b"\r")).await?;
            }
            client.list().await?; // round trip: input is delivered before we exit
        }
        Cmd::Tail { session } => {
            let info = resolve(&client, &session).await?;
            return tail(client, incoming, info).await;
        }
        Cmd::Hook { .. } | Cmd::Shutdown => unreachable!("handled earlier"),
    }
    Ok(ExitCode::SUCCESS)
}

/// Stops the daemon (an AgentsHub one too); never starts one.
async fn shutdown() -> Result<ExitCode> {
    let socket = live_socket();
    let (client, rx) = match Client::connect(&socket, "pastre").await {
        Ok(conn) => conn,
        Err(ClientError::Protocol(why)) => {
            // Another version: stop it by signal instead.
            let pid = terminate_daemon(&socket).await?;
            println!("pastred (pid {pid}, other version: {why}) stopped");
            return Ok(ExitCode::SUCCESS);
        }
        Err(ClientError::Io(e))
            if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) =>
        {
            println!("pastred is not running");
            return Ok(ExitCode::SUCCESS);
        }
        Err(e) => return Err(e.into()),
    };
    drop(rx);
    let running = client.list().await?.iter().filter(|s| s.status != SessionStatus::Exited).count();
    client.request(Request::Shutdown).await?;
    // Wait for the socket to go away so a following command starts a fresh daemon.
    for _ in 0..50 {
        if !socket.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    println!("pastred stopped ({running} running session(s) hung up)");
    Ok(ExitCode::SUCCESS)
}

async fn profiles(client: &Client) -> Result<Vec<Profile>> {
    match client.request(Request::ListProfiles).await? {
        Reply::Profiles { profiles } => Ok(profiles),
        other => bail!("unexpected reply {other:?}"),
    }
}

/// Finds a session by id prefix or exact name.
async fn list_worktrees(client: &Client) -> Result<Vec<WorktreeInfo>> {
    match client.request(Request::ListWorktrees).await? {
        Reply::Worktrees { worktrees } => Ok(worktrees),
        other => bail!("unexpected reply {other:?}"),
    }
}

/// 1234 → "1.2k", 5_600_000 → "5.6M".
fn short_count(n: u64) -> String {
    match n {
        0..1_000 => n.to_string(),
        1_000..1_000_000 => format!("{:.1}k", n as f64 / 1e3),
        1_000_000..1_000_000_000 => format!("{:.1}M", n as f64 / 1e6),
        _ => format!("{:.1}B", n as f64 / 1e9),
    }
}

fn resets_in(at_ms: Option<u64>) -> String {
    let Some(at) = at_ms else { return String::new() };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let mins = at.saturating_sub(now) / 60_000;
    match mins {
        0..60 => format!("resets in {mins} min"),
        60..1440 => format!("resets in {}h{:02}", mins / 60, mins % 60),
        _ => format!("resets in {} days", mins.div_ceil(1440)),
    }
}

fn tilde(path: &std::path::Path) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let shown = path.display().to_string();
    match shown.strip_prefix(&home) {
        Some(rest) if !home.is_empty() => format!("~{rest}"),
        _ => shown,
    }
}

async fn worktree_cmd(client: &Client, cmd: WtCmd) -> Result<()> {
    let all = list_worktrees(client).await?;
    let find = |query: &str| -> Result<WorktreeInfo> {
        let as_path = std::fs::canonicalize(query).ok();
        all.iter()
            .find(|w| Some(&w.path) == as_path.as_ref() || w.branch == query)
            .cloned()
            .with_context(|| format!("no Pastre worktree '{query}' (see `pastre wt ls`)"))
    };
    let (target, action) = match cmd {
        WtCmd::Ls => {
            if all.is_empty() {
                println!("no worktrees — start one with `pastre new claude --worktree <branch>`");
            }
            for w in &all {
                let state = match &w.error {
                    Some(e) => e.clone(),
                    None => format!(
                        "{} change(s), {} ahead / {} behind {}{}",
                        w.changes,
                        w.ahead,
                        w.behind,
                        w.base,
                        if w.sessions.is_empty() { String::new() } else { format!(", {} running", w.sessions.len()) }
                    ),
                };
                println!("{:<28} {:<44} {state}", w.branch, tilde(&w.path));
            }
            return Ok(());
        }
        WtCmd::Merge { worktree, message, keep } => {
            (find(&worktree)?, WorktreeAction::Merge { commit_message: message, delete: !keep })
        }
        WtCmd::Rm { worktree, force } => (find(&worktree)?, WorktreeAction::Delete { force }),
        WtCmd::Forget { worktree } => (find(&worktree)?, WorktreeAction::Forget),
    };
    match client.request(Request::Worktree { path: target.path, action }).await? {
        Reply::Worktree { message, .. } => println!("{message}"),
        other => bail!("unexpected reply {other:?}"),
    }
    Ok(())
}

async fn resolve(client: &Client, query: &str) -> Result<SessionInfo> {
    let sessions = client.list().await?;
    let matches: Vec<_> = sessions
        .into_iter()
        .filter(|s| s.id.to_string().starts_with(query) || s.name == query)
        .collect();
    match matches.len() {
        1 => Ok(matches.into_iter().next().unwrap()),
        0 => bail!("no session matches '{query}' (see `pastre ls`)"),
        n => bail!("'{query}' matches {n} sessions; use more of the id"),
    }
}

fn print_sessions(sessions: &[SessionInfo]) {
    if sessions.is_empty() {
        println!("no sessions — start one with `pastre new claude`");
        return;
    }
    let home = std::env::var("HOME").unwrap_or_default();
    println!("{:<8}  {:<6}  {:<9}  {:<28}  CWD", "ID", "AGENT", "STATUS", "NAME");
    for s in sessions {
        let mut status = s.status.as_str().to_string();
        if s.status == SessionStatus::Exited {
            status = format!("exit {}", s.exit_code.unwrap_or(-1));
        }
        if s.attention {
            status.push('*');
        }
        let cwd = s.cwd.to_string_lossy();
        let cwd = match cwd.strip_prefix(&home) {
            Some(rest) if !home.is_empty() => format!("~{rest}"),
            _ => cwd.into_owned(),
        };
        let name: String = s.name.chars().take(28).collect();
        println!("{:<8}  {:<6}  {:<9}  {:<28}  {}", &s.id.to_string()[..8], s.agent.as_str(), status, name, cwd);
    }
}

async fn tail(client: Client, mut incoming: mpsc::Receiver<Incoming>, info: SessionInfo) -> Result<ExitCode> {
    client.attach(info.id, info.cols, info.rows, false).await?;
    let mut stdout = tokio::io::stdout();
    // The replay arrives right after the attach reply; stop once output goes quiet.
    while let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(300), incoming.recv()).await {
        if let Incoming::Output { session, data } = msg {
            if session == info.id {
                stdout.write_all(&data).await?;
            }
        }
    }
    stdout.flush().await?;
    let _ = client.request(Request::Detach { session: info.id }).await;
    Ok(ExitCode::SUCCESS)
}

struct RawMode;
impl RawMode {
    fn enable() -> Result<Self> {
        crossterm::terminal::enable_raw_mode().context("this command needs a terminal")?;
        Ok(RawMode)
    }
}
impl Drop for RawMode {
    fn drop(&mut self) {
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

async fn attach(client: Client, mut incoming: mpsc::Receiver<Incoming>, info: SessionInfo) -> Result<ExitCode> {
    let id = info.id;
    let (cols, rows) = crossterm::terminal::size().unwrap_or((120, 40));
    let raw = RawMode::enable()?;
    client.attach(id, cols, rows, true).await?;

    // Blocking stdin reader on its own thread: it may stay blocked at exit, which is fine.
    let (keys_tx, mut keys) = mpsc::channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin();
        let mut buf = [0u8; 4096];
        while let Ok(n) = stdin.read(&mut buf) {
            if n == 0 || keys_tx.blocking_send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });

    let mut stdout = tokio::io::stdout();
    let mut winch = signal(SignalKind::window_change())?;
    let outcome = loop {
        tokio::select! {
            msg = incoming.recv() => match msg {
                None => break "lost the connection to pastred".to_string(),
                Some(Incoming::Output { session, data }) if session == id => {
                    stdout.write_all(&data).await?;
                    stdout.flush().await?;
                }
                Some(Incoming::Event(Event::OutputReset { session })) if session == id => {
                    stdout.write_all(b"\x1b[H\x1b[2J\x1b[3J").await?;
                }
                Some(Incoming::Event(Event::SessionUpdated { session })) if session.id == id && session.status == SessionStatus::Exited => {
                    // Output and events travel separately: give the last output a moment.
                    let deadline = tokio::time::Instant::now() + Duration::from_millis(150);
                    while let Ok(Some(msg)) = tokio::time::timeout_at(deadline, incoming.recv()).await {
                        if let Incoming::Output { session, data } = msg {
                            if session == id { stdout.write_all(&data).await?; }
                        }
                    }
                    break format!("session exited with code {}", session.exit_code.unwrap_or(-1));
                }
                Some(Incoming::Event(Event::SessionRemoved { id: removed })) if removed == id => {
                    break "session was removed".to_string();
                }
                Some(_) => {}
            },
            keys = keys.recv() => {
                let Some(keys) = keys else { break "stdin closed".to_string() };
                if let Some(pos) = keys.iter().position(|&b| b == DETACH_KEY) {
                    if pos > 0 {
                        client.send_input(id, Bytes::copy_from_slice(&keys[..pos])).await?;
                    }
                    break "detached".to_string();
                }
                client.send_input(id, Bytes::from(keys)).await?;
            }
            _ = winch.recv() => {
                if let Ok((cols, rows)) = crossterm::terminal::size() {
                    let _ = client.request(Request::Resize { session: id, cols, rows }).await;
                }
            }
        }
    };
    stdout.flush().await?;
    drop(raw);
    let _ = client.request(Request::Detach { session: id }).await;
    eprintln!("\r\n[pastre] {outcome} — {}", info.name);
    Ok(ExitCode::SUCCESS)
}

/// Payload fields the daemon uses; tool inputs and outputs can be huge, so they are dropped.
const HOOK_FIELDS: &[&str] = &[
    "session_id",
    "message",
    "notification_type",
    "source",
    "tool_name",
    "hook_event_name",
    "reason",
    // agy (camelCase)
    "conversationId",
    "invocationNum",
    "hookEventName",
];

/// Called by agent hooks. Silent (claude adds some hooks' stdout to the conversation
/// and shows stderr as a hook failure), quick, and always successful: a broken relay
/// must never get in the agent's way.
fn relay_hook(agent: AgentKind, event: &str) {
    std::panic::set_hook(Box::new(|_| {}));
    let _ = std::panic::catch_unwind(|| try_relay_hook(agent, event));
    if agent == AgentKind::Agy {
        // agy parses hook stdout as JSON; `{}` means "no changes".
        println!("{{}}");
    }
}

fn try_relay_hook(agent: AgentKind, event: &str) {
    // A session AgentsHub (Pastre before 0.2) started sets the old names, until the
    // daemon restarts it.
    let var = |name: &str, legacy: &str| std::env::var_os(name).or_else(|| std::env::var_os(legacy));
    let Some(session) = var("PASTRE_SESSION_ID", paths::legacy::SESSION_ID_VAR)
        .and_then(|s| s.to_str().and_then(|s| s.parse::<SessionId>().ok()))
    else {
        return; // not started by Pastre
    };
    let mut input = Vec::new();
    let _ = std::io::stdin().take(4 * 1024 * 1024).read_to_end(&mut input);
    let full: serde_json::Value = serde_json::from_slice(&input).unwrap_or_default();
    let mut payload = serde_json::Map::new();
    for key in HOOK_FIELDS {
        if let Some(v) = full.get(*key) {
            payload.insert((*key).to_string(), v.clone());
        }
    }
    // What the agent does, summarized here so tool inputs (file contents…) stay out
    // of the daemon; and the prompt, shortened.
    let field = |keys: &[&str]| keys.iter().find_map(|k| full.get(*k)).cloned();
    if let Some(name) = field(&["tool_name", "toolName"]).and_then(|v| v.as_str().map(str::to_owned)) {
        let input = field(&["tool_input", "toolInput", "toolArgs"]).unwrap_or_default();
        let cwd = full.get("cwd").and_then(|v| v.as_str());
        payload.insert("tool_summary".into(), summarize_tool(&name, &input, cwd).into());
        // For the files panel: which file it wrote (absolute).
        if let Some(file) = edited_file(&name, &input) {
            let file = match cwd {
                Some(cwd) if !file.starts_with('/') => format!("{}/{file}", cwd.trim_end_matches('/')),
                _ => file.to_string(),
            };
            payload.insert("edited_file".into(), file.into());
        }
    }
    if let Some(prompt) = field(&["prompt", "userPrompt"]).and_then(|v| v.as_str().map(str::to_owned)) {
        payload.insert("prompt".into(), one_line(without_paste_tags(&prompt).trim(), 300).into());
    }
    let socket = var("PASTRE_SOCKET", paths::legacy::SOCKET_VAR).map(PathBuf::from).unwrap_or_else(paths::socket_path);
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
    let request = Request::Hook { session, agent, event: event.to_string(), payload: payload.into() };
    rt.block_on(async {
        // The timer must be created inside the runtime.
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let (client, rx) = Client::connect(&socket, "pastre-hook").await?;
            drop(rx);
            client.request(request).await
        })
        .await;
    });
}

async fn remote_cmd(client: &Client, cmd: RemoteCmd) -> Result<()> {
    let action = match cmd {
        RemoteCmd::Status => RemoteAction::Status,
        RemoteCmd::On { port } => RemoteAction::Enable { port },
        RemoteCmd::Off => RemoteAction::Disable,
        RemoteCmd::Pair => RemoteAction::Pair,
        RemoteCmd::Revoke { device } => RemoteAction::Revoke { device },
        RemoteCmd::Publish => RemoteAction::Publish,
        RemoteCmd::Unpublish => RemoteAction::Unpublish,
    };
    let status = match client.request(Request::Remote { action }).await? {
        Reply::Remote { remote } => remote,
        Reply::Error { message } => bail!(message),
        other => bail!("unexpected reply {other:?}"),
    };
    if !status.enabled {
        println!("remote access: off");
    } else if let Some(error) = &status.error {
        println!("remote access: on, but not listening: {error}");
    } else {
        println!("remote access: on, http://127.0.0.1:{}", status.port);
    }
    let ts = &status.tailscale;
    if !ts.installed {
        println!("tailscale: not installed (https://tailscale.com/download)");
    } else if !ts.running {
        println!("tailscale: not connected (run `tailscale up`)");
    } else if let Some(url) = &ts.url {
        println!("tailscale: published at {url}");
    } else if !ts.https {
        println!("tailscale: connected; turn on HTTPS certificates (admin console → DNS) to publish");
    } else {
        println!("tailscale: connected as {}; `pastre remote publish` to publish", ts.dns_name.as_deref().unwrap_or("?"));
    }
    if let Some(error) = &ts.error {
        println!("tailscale error: {error}");
    }
    if let Some(pairing) = &status.pairing {
        let minutes = pairing.expires_ms.saturating_sub(now_ms()).div_ceil(60_000);
        println!("pairing code: {} (valid {minutes} min, once)", pairing.code);
    }
    if status.devices.is_empty() {
        println!("no paired device");
    }
    for d in &status.devices {
        let seen = match d.last_seen_ms {
            _ if d.connections > 0 => "connected now".to_string(),
            Some(ms) => format!("last seen {} ago", ago(ms)),
            None => "never connected".to_string(),
        };
        println!("  {}  {:<24} {seen}", d.id, d.name);
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// "5 min", "3 h", "2 days".
fn ago(ms: u64) -> String {
    let secs = now_ms().saturating_sub(ms) / 1000;
    match secs {
        0..60 => format!("{secs} s"),
        60..3600 => format!("{} min", secs / 60),
        3600..86400 => format!("{} h", secs / 3600),
        _ => format!("{} days", secs / 86400),
    }
}

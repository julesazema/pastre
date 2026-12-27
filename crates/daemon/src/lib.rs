//! pastred: owns agent sessions (PTYs) so they outlive any UI.

pub mod agent_commands;
pub mod agent_folders;
pub mod agents;
pub mod conn;
pub mod conversations;
pub mod files;
pub mod avatars;
pub mod github;
mod fsutil;
pub mod hub;
pub mod integrations;
pub mod legacy;
mod persist;
mod ports;
pub mod preview;
pub mod profiles;
pub mod recent;
pub mod remote;
pub mod ring;
pub mod session;
pub mod shell;
pub mod status;
pub mod push;
pub mod tailscale;
pub mod transcript;
pub mod updates;
pub mod uploads;
pub mod usage;
pub mod video;
pub mod worktrees;

use anyhow::{bail, Context, Result};
use std::{
    fs::Permissions,
    future::Future,
    os::unix::{
        fs::{DirBuilderExt, PermissionsExt},
        io::AsRawFd,
    },
    path::PathBuf,
};
use tokio::net::UnixListener;
use tracing::{info, warn};

#[derive(Debug, Clone)]
pub struct Config {
    pub socket: PathBuf,
    /// Holds per-session files (e.g. generated claude settings).
    pub runtime_dir: PathBuf,
    /// `pastre` binary that agent hooks call back into.
    pub pastre_bin: PathBuf,
    /// Scrollback kept in memory per session, replayed on attach.
    pub ring_capacity: usize,
    /// Holds `profiles.toml`.
    pub config_dir: PathBuf,
    /// Holds persistent state such as recent folders and the saved sessions.
    pub state_dir: PathBuf,
    /// agy's global hooks file (`~/.gemini/config/hooks.json`).
    pub agy_hooks: PathBuf,
    /// claude's data folder (`$CLAUDE_CONFIG_DIR` or `~/.claude`), for its conversations.
    pub claude_dir: PathBuf,
    /// agy's data folder (`~/.gemini/antigravity-cli`), for its conversations.
    pub agy_dir: PathBuf,
    /// claude's state file (`.claude.json`), which caches its plan limits.
    pub claude_state: PathBuf,
    /// The release manifest Pastre's updates are read from; empty: no checks.
    pub update_manifest: String,
    /// The key releases are signed with (base64 of a minisign public key).
    pub update_key: String,
    /// Installs a .deb or Arch update, given the file and its signature.
    pub install_helper: Vec<String>,
}

impl Config {
    pub fn for_socket(socket: PathBuf, pastre_bin: PathBuf) -> Self {
        let runtime_dir = socket.parent().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
        Self {
            socket,
            runtime_dir,
            pastre_bin,
            ring_capacity: 4 * 1024 * 1024,
            config_dir: pastre_protocol::paths::config_dir(),
            state_dir: pastre_protocol::paths::state_dir(),
            agy_hooks: home().join(".gemini/config/hooks.json"),
            claude_dir: std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home().join(".claude")),
            agy_dir: home().join(".gemini/antigravity-cli"),
            claude_state: std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(|d| PathBuf::from(d).join(".claude.json"))
                .unwrap_or_else(|| home().join(".claude.json")),
            update_manifest: updates::MANIFEST.into(),
            update_key: pastre_install_update::RELEASE_KEY.into(),
            install_helper: vec!["pkexec".into(), updates::HELPER.into()],
        }
    }

    /// Socket, config and state all under `dir`: for tests and side-by-side instances.
    pub fn in_dir(dir: &std::path::Path, pastre_bin: PathBuf) -> Self {
        Self {
            config_dir: dir.join("config"),
            state_dir: dir.join("state"),
            agy_hooks: dir.join("agy/hooks.json"),
            claude_dir: dir.join("claude"),
            agy_dir: dir.join("agy-data"),
            claude_state: dir.join("claude.json"),
            update_manifest: String::new(),
            ..Self::for_socket(dir.join("d.sock"), pastre_bin)
        }
    }
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/// Set when the daemon stops to restart into a new version (after an update):
/// `pastred`'s main then runs its binary again.
pub static RESTART: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Runs the daemon until `shutdown` resolves. Fails if another daemon holds the socket's lock.
pub async fn run(cfg: Config, shutdown: impl Future<Output = ()>) -> Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&cfg.runtime_dir)
        .with_context(|| format!("creating {}", cfg.runtime_dir.display()))?;

    let lock_path = cfg.socket.with_extension("lock");
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .with_context(|| format!("opening {}", lock_path.display()))?;
    // SAFETY: valid fd owned by `lock`, which lives until the end of this function.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        bail!("another pastred is already running (lock {})", lock_path.display());
    }

    // We hold the lock, so any existing socket file is stale.
    let _ = std::fs::remove_file(&cfg.socket);
    let listener = UnixListener::bind(&cfg.socket)
        .with_context(|| format!("binding {}", cfg.socket.display()))?;
    std::fs::set_permissions(&cfg.socket, Permissions::from_mode(0o600))?;
    info!(socket = %cfg.socket.display(), version = env!("CARGO_PKG_VERSION"), "pastred listening");

    let hub = hub::Hub::new(cfg.clone());
    remote::Remote::start(&hub);
    let ticker = tokio::spawn(status::run_ticker(hub.clone()));
    let saver = tokio::spawn(persist::run(hub.clone()));
    let ports = tokio::spawn(ports::run(hub.clone()));
    let updater = tokio::spawn(updates::run(hub.clone()));
    // Count tokens now (the first pass reads every recent transcript), so the
    // app's first usage request is answered at once.
    let warm = hub.clone();
    tokio::task::spawn_blocking(move || warm.usage.lock().unwrap().warm(&warm.cfg));

    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            _ = hub.shutdown.notified() => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => { tokio::spawn(conn::handle(hub.clone(), stream)); }
                Err(e) => warn!("accept failed: {e}"),
            },
        }
    }

    info!("shutting down");
    ticker.abort();
    saver.abort();
    ports.abort();
    updater.abort();
    hub.remote.stop();
    hub.shutdown();
    let _ = std::fs::remove_file(&cfg.socket);
    // Released, not only closed: a process being started at this moment holds a copy of it
    // until it runs its program, and the next daemon would find it locked.
    // SAFETY: as above.
    unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_UN) };
    Ok(())
}

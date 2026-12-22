//! Async client for the daemon socket, used by `pastre` and the desktop app.

use crate::{
    frame::{read_frame, write_frame, Frame},
    messages::*,
    paths,
};
use bytes::Bytes;
use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::{
    net::UnixStream,
    sync::{mpsc, oneshot},
};

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("cannot reach pastred: {0}")]
    Io(#[from] io::Error),
    #[error("connection to pastred closed")]
    Disconnected,
    #[error("{0}")]
    Daemon(String),
    #[error("protocol error: {0}")]
    Protocol(String),
}

/// Unsolicited traffic from the daemon.
#[derive(Debug)]
pub enum Incoming {
    Event(Event),
    Output { session: SessionId, data: Bytes },
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>;

/// Cheap to clone; all clones share one connection.
#[derive(Clone)]
pub struct Client {
    tx: mpsc::Sender<Frame>,
    pending: Pending,
    next_id: Arc<AtomicU64>,
    closed: Arc<AtomicBool>,
    pub daemon_version: String,
}

/// Capacity of the incoming queue. When the consumer stops reading, the queue fills,
/// the socket stops being read, and the daemon resyncs this client instead of blocking.
const INCOMING_CAPACITY: usize = 1024;

impl Client {
    /// Connects and performs the handshake. Drop the returned receiver if you don't
    /// need events or output; keeping it without reading it stalls the connection.
    pub async fn connect(
        socket: &Path,
        client_name: &str,
    ) -> Result<(Client, mpsc::Receiver<Incoming>), ClientError> {
        let stream = UnixStream::connect(socket).await?;
        let (mut rd, mut wr) = stream.into_split();
        let hello = ClientMsg::Hello { protocol: PROTOCOL_VERSION, client: client_name.into() };
        write_frame(&mut wr, &Frame::json(&hello)).await?;

        let welcome = match read_frame(&mut rd).await? {
            Some(Frame::Json(d)) => Frame::decode_json::<ServerMsg>(&d)?,
            Some(_) => return Err(ClientError::Protocol("expected a welcome message".into())),
            None => return Err(ClientError::Disconnected),
        };
        let daemon_version = match welcome {
            ServerMsg::Welcome { protocol, daemon_version } if protocol == PROTOCOL_VERSION => {
                daemon_version
            }
            ServerMsg::Welcome { protocol, .. } => {
                return Err(ClientError::Protocol(format!(
                    "daemon speaks protocol v{protocol}, this client v{PROTOCOL_VERSION}; restart pastred"
                )))
            }
            // The daemon refuses a hello only when protocol versions differ.
            ServerMsg::Response { result: Reply::Error { message }, .. } => {
                return Err(ClientError::Protocol(message))
            }
            other => return Err(ClientError::Protocol(format!("unexpected handshake reply {other:?}"))),
        };

        let (tx, mut out_rx) = mpsc::channel::<Frame>(256);
        tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if write_frame(&mut wr, &frame).await.is_err() {
                    break;
                }
            }
        });

        let pending: Pending = Default::default();
        let closed = Arc::new(AtomicBool::new(false));
        let (in_tx, in_rx) = mpsc::channel(INCOMING_CAPACITY);
        let (reader_pending, reader_closed) = (pending.clone(), closed.clone());
        tokio::spawn(async move {
            while let Ok(Some(frame)) = read_frame(&mut rd).await {
                match frame {
                    Frame::Json(d) => match Frame::decode_json::<ServerMsg>(&d) {
                        Ok(ServerMsg::Response { id, result }) => {
                            if let Some(waiter) = reader_pending.lock().unwrap().remove(&id) {
                                let _ = waiter.send(result);
                            }
                        }
                        Ok(ServerMsg::Event { event }) => {
                            let _ = in_tx.send(Incoming::Event(event)).await;
                        }
                        Ok(ServerMsg::Welcome { .. }) => {}
                        Err(_) => break,
                    },
                    Frame::Output { session, data } => {
                        let _ = in_tx.send(Incoming::Output { session, data }).await;
                    }
                    Frame::Input { .. } => {}
                }
            }
            reader_closed.store(true, Ordering::SeqCst);
            reader_pending.lock().unwrap().clear();
        });

        let client = Client { tx, pending, next_id: Arc::new(AtomicU64::new(1)), closed, daemon_version };
        Ok((client, in_rx))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub async fn request(&self, request: Request) -> Result<Reply, ClientError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (waiter, reply) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, waiter);
        if self.is_closed() {
            self.pending.lock().unwrap().remove(&id);
            return Err(ClientError::Disconnected);
        }
        let frame = Frame::json(&ClientMsg::Request { id, request });
        self.tx.send(frame).await.map_err(|_| ClientError::Disconnected)?;
        match reply.await {
            Ok(Reply::Error { message }) => Err(ClientError::Daemon(message)),
            Ok(reply) => Ok(reply),
            Err(_) => Err(ClientError::Disconnected),
        }
    }

    pub async fn send_input(&self, session: SessionId, data: Bytes) -> Result<(), ClientError> {
        self.tx.send(Frame::Input { session, data }).await.map_err(|_| ClientError::Disconnected)
    }

    pub async fn list(&self) -> Result<Vec<SessionInfo>, ClientError> {
        match self.request(Request::ListSessions).await? {
            Reply::Sessions { sessions } => Ok(sessions),
            other => Err(unexpected(other)),
        }
    }

    pub async fn create(&self, spec: LaunchSpec) -> Result<SessionInfo, ClientError> {
        match self.request(Request::Create { spec }).await? {
            Reply::Session { session } => Ok(session),
            other => Err(unexpected(other)),
        }
    }

    pub async fn attach(
        &self,
        session: SessionId,
        cols: u16,
        rows: u16,
        redraw: bool,
    ) -> Result<SessionInfo, ClientError> {
        match self.request(Request::Attach { session, cols, rows, redraw }).await? {
            Reply::Session { session } => Ok(session),
            other => Err(unexpected(other)),
        }
    }
}

fn unexpected(reply: Reply) -> ClientError {
    ClientError::Protocol(format!("unexpected reply {reply:?}"))
}

/// Locates the daemon binary: `$PASTRED_BIN`, next to the current executable, or `$PATH`.
pub fn daemon_binary() -> PathBuf {
    if let Some(p) = std::env::var_os("PASTRED_BIN") {
        return p.into();
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("pastred")))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("pastred"))
}

/// Variables an AppImage's launcher sets that hold no path into its mount (those
/// are found by value). Its GTK hook forces `GTK_THEME` (e.g. "Adwaita:light"),
/// which would reach every GTK app an agent opens.
const APPIMAGE_VARS: &[&str] = &["APPDIR", "APPIMAGE", "ARGV0", "OWD", "PYTHONDONTWRITEBYTECODE", "GTK_THEME"];

/// When running from an AppImage, the changes that keep the daemon (and so every
/// session it starts) away from the AppImage's mount: it disappears when the app
/// quits, and its bundled libraries must not leak into the agents. Path lists lose
/// their entries under the mount; variables left empty are removed (`None`).
fn appimage_env_fixes(
    vars: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) -> Vec<(std::ffi::OsString, Option<std::ffi::OsString>)> {
    let vars: Vec<_> = vars.collect();
    let Some(appdir) = vars.iter().find(|(k, _)| k == "APPDIR").map(|(_, v)| v.to_string_lossy().into_owned())
    else {
        return Vec::new();
    };
    let appdir = appdir.trim_end_matches('/').to_owned();
    if appdir.is_empty() {
        return Vec::new();
    }
    let mut fixes = Vec::new();
    for (key, value) in vars {
        if APPIMAGE_VARS.iter().any(|v| key == *v) {
            fixes.push((key, None));
            continue;
        }
        let text = value.to_string_lossy();
        if !text.contains(&appdir) {
            continue;
        }
        let kept: Vec<&str> = text.split(':').filter(|part| !part.is_empty() && !part.starts_with(&appdir)).collect();
        fixes.push((key, (!kept.is_empty()).then(|| kept.join(":").into())));
    }
    fixes
}

/// Variables the desktop app set for its own window only (`PASTRE_APP_ENV`, their
/// names, comma-separated: drawing in software), and that list: kept from the daemon,
/// so from the sessions and the programs they start.
pub fn app_only_env() -> Vec<std::ffi::OsString> {
    let Some(list) = std::env::var_os("PASTRE_APP_ENV") else { return Vec::new() };
    let mut names: Vec<std::ffi::OsString> =
        list.to_string_lossy().split(',').filter(|k| !k.is_empty()).map(Into::into).collect();
    names.push("PASTRE_APP_ENV".into());
    names
}

/// Starts the daemon fully detached (own session, reparented to init), logging to
/// `<state_dir>/daemon.log`.
pub fn spawn_daemon() -> io::Result<()> {
    use std::os::unix::process::CommandExt;

    let log_dir = paths::state_dir();
    std::fs::create_dir_all(&log_dir)?;
    let log = std::fs::OpenOptions::new().create(true).append(true).open(log_dir.join("daemon.log"))?;
    let mut cmd = std::process::Command::new(daemon_binary());
    cmd.stdin(std::process::Stdio::null()).stdout(log.try_clone()?).stderr(log);
    for (key, value) in appimage_env_fixes(std::env::vars_os()) {
        match value {
            Some(v) => cmd.env(key, v),
            None => cmd.env_remove(key),
        };
    }
    for key in app_only_env() {
        cmd.env_remove(key);
    }
    // SAFETY: only async-signal-safe calls (fork, _exit, setsid) between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            // Double fork: the intermediate child exits at once so the daemon is
            // reparented to init and never lingers as our zombie.
            match libc::fork() {
                -1 => return Err(io::Error::last_os_error()),
                0 => {}
                _ => libc::_exit(0),
            }
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn()?.wait()?;
    Ok(())
}

/// Stops whatever daemon listens on `socket` with SIGTERM. The daemon is found
/// through the socket's peer credentials, so this works even when it speaks another
/// protocol version (the upgrade path). Returns its pid once the socket is gone.
pub async fn terminate_daemon(socket: &Path) -> io::Result<i32> {
    let stream = UnixStream::connect(socket).await?;
    let pid = stream
        .peer_cred()?
        .pid()
        .ok_or_else(|| io::Error::other("the daemon's pid is unknown"))?;
    drop(stream);
    // SAFETY: plain syscall on the pid owning our private (0600) socket.
    if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for _ in 0..100 {
        if !socket.exists() {
            return Ok(pid);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(io::Error::other(format!("pastred (pid {pid}) did not stop within 5 s")))
}

/// Where a daemon may listen, in order: pastred's socket, then (unless
/// `PASTRE_SOCKET` names one) the daemon of AgentsHub, Pastre's name before 0.2,
/// still running the sessions until the user restarts it.
pub fn daemon_sockets() -> Vec<PathBuf> {
    let mut sockets = vec![paths::socket_path()];
    if std::env::var_os("PASTRE_SOCKET").is_none_or(|v| v.is_empty()) {
        sockets.push(paths::legacy::socket_path());
    }
    sockets
}

/// The socket of the daemon running now, if any: the first of `daemon_sockets`
/// that exists, else pastred's.
pub fn live_socket() -> PathBuf {
    let sockets = daemon_sockets();
    sockets.iter().find(|s| s.exists()).cloned().unwrap_or_else(|| sockets[0].clone())
}

/// Connects to the daemon, starting it first if nobody is listening.
pub async fn connect_or_spawn(
    client_name: &str,
) -> Result<(Client, mpsc::Receiver<Incoming>), ClientError> {
    for socket in daemon_sockets() {
        match Client::connect(&socket, client_name).await {
            Ok(conn) => return Ok(conn),
            Err(ClientError::Io(e))
                if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => {}
            Err(e) => return Err(e),
        }
    }
    let socket = paths::socket_path();
    spawn_daemon()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        match Client::connect(&socket, client_name).await {
            Ok(conn) => return Ok(conn),
            Err(ClientError::Io(_)) if Instant::now() < deadline => continue,
            Err(e) => return Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::appimage_env_fixes;
    use std::ffi::OsString;

    fn vars(list: &[(&str, &str)]) -> impl Iterator<Item = (OsString, OsString)> {
        list.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect::<Vec<_>>().into_iter()
    }

    #[test]
    fn outside_an_appimage_nothing_changes() {
        assert!(appimage_env_fixes(vars(&[("PATH", "/usr/bin"), ("HOME", "/home/u")])).is_empty());
    }

    #[test]
    fn appimage_mount_is_scrubbed() {
        let mut fixes = appimage_env_fixes(vars(&[
            ("APPDIR", "/tmp/.mount_Agentx/"),
            ("APPIMAGE", "/home/u/Pastre.AppImage"),
            ("PATH", "/tmp/.mount_Agentx/usr/bin:/usr/local/bin:/usr/bin"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_Agentx/usr/lib"),
            ("GDK_PIXBUF_MODULE_FILE", "/tmp/.mount_Agentx/usr/lib/loaders.cache"),
            ("PYTHONHOME", "/tmp/.mount_Agentx/usr/"),
            ("XDG_DATA_DIRS", "/tmp/.mount_Agentx//usr/share:/usr/share:/usr/local/share"),
            ("GTK_THEME", "Adwaita:light"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            ("HOME", "/home/u"),
        ]));
        fixes.sort();
        let fixes: Vec<(String, Option<String>)> = fixes
            .into_iter()
            .map(|(k, v)| (k.into_string().unwrap(), v.map(|v| v.into_string().unwrap())))
            .collect();
        assert_eq!(
            fixes,
            vec![
                ("APPDIR".into(), None),
                ("APPIMAGE".into(), None),
                ("GDK_PIXBUF_MODULE_FILE".into(), None),
                ("GTK_THEME".into(), None),
                ("LD_LIBRARY_PATH".into(), None),
                ("PATH".into(), Some("/usr/local/bin:/usr/bin".into())),
                ("PYTHONDONTWRITEBYTECODE".into(), None),
                ("PYTHONHOME".into(), None),
                ("XDG_DATA_DIRS".into(), Some("/usr/share:/usr/local/share".into())),
            ]
        );
    }
}

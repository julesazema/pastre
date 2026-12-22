//! Bridge between the webview and pastred.
//!
//! One connection to the daemon, kept alive for the app's lifetime: if the daemon
//! dies it is restarted and the UI is told to resync. Daemon traffic reaches the
//! webview over a single IPC channel: JSON for events, raw bytes for output
//! (16-byte session id followed by the data).
//!
//! The bridge also mirrors every session's state, independently of the webview, to
//! drive desktop notifications and the tray, including while the window is hidden.

use crate::{
    install, notices,
    notify::Notifier,
    settings::{self, AppSettings},
    tray,
};
use pastre_protocol::{
    client::{connect_or_spawn, live_socket, terminate_daemon, Client, ClientError, Incoming},
    Event, Reply, Request, SessionId, SessionInfo, UpdateAction,
};
use serde_json::json;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    AppHandle, Manager, State,
};
use tokio::sync::RwLock;

const NOTIFICATION_ICON: &[u8] = include_bytes!("../icons/128x128.png");

#[derive(Default)]
pub struct Bridge(Arc<Inner>);

#[derive(Default)]
struct Inner {
    client: RwLock<Option<Client>>,
    channel: Mutex<Option<Channel<InvokeResponseBody>>>,
    app: OnceLock<AppHandle>,
    notifier: OnceLock<Notifier>,
    settings_path: OnceLock<Option<PathBuf>>,
    settings: Mutex<AppSettings>,
    sessions: Mutex<HashMap<SessionId, SessionInfo>>,
    /// Sessions on screen in the UI (the panes of the selected tab).
    visible: Mutex<Vec<SessionId>>,
    tray_signature: Mutex<String>,
}

impl Bridge {
    /// Called once from `setup`: loads settings and starts the daemon connection.
    pub fn start(&self, app: &AppHandle) {
        let inner = self.0.clone();
        let _ = inner.app.set(app.clone());
        let path = settings::path(app);
        *inner.settings.lock().unwrap() = settings::load(path.as_deref());
        let _ = inner.settings_path.set(path);

        let icon = app.path().app_cache_dir().ok().and_then(|dir| {
            let file = dir.join("pastre-notification.png");
            std::fs::create_dir_all(&dir).ok()?;
            std::fs::write(&file, NOTIFICATION_ICON).ok()?;
            Some(file)
        });
        let handle = app.clone();
        let _ = inner.notifier.set(Notifier::new(icon, Arc::new(move |id| show_session(&handle, id))));

        tauri::async_runtime::spawn(run_connection(inner));
    }

    pub fn close_to_tray(&self) -> bool {
        self.0.settings.lock().unwrap().close_to_tray
    }

    /// The first time the window is closed to the tray, say where it went.
    pub fn tray_hint_once(&self) {
        let mut settings = self.0.settings.lock().unwrap();
        if settings.tray_hint_shown {
            return;
        }
        settings.tray_hint_shown = true;
        let _ = settings::save(self.0.settings_path.get().and_then(|p| p.as_deref()), &settings);
        if let Some(n) = self.0.notifier.get() {
            n.info(
                "Pastre is still running",
                "Your sessions keep going. Reopen Pastre from its tray icon; quit from the tray menu.",
            );
        }
    }
}

impl Inner {
    fn emit(&self, body: InvokeResponseBody) {
        if let Some(channel) = self.channel.lock().unwrap().as_ref() {
            let _ = channel.send(body); // fails only while the webview reloads
        }
    }

    fn emit_json(&self, value: serde_json::Value) {
        self.emit(InvokeResponseBody::Json(value.to_string()));
    }

    async fn client(&self) -> Result<Client, String> {
        self.client.read().await.clone().ok_or_else(|| "not connected to pastred".to_string())
    }

    fn replace_sessions(&self, list: Vec<SessionInfo>) {
        *self.sessions.lock().unwrap() = list.into_iter().map(|s| (s.id, s)).collect();
        self.refresh_tray();
    }

    /// Updates the mirror from a daemon event and raises notifications.
    fn observe(&self, event: &Event) {
        match event {
            Event::SessionUpdated { session } => {
                let prev = self.sessions.lock().unwrap().insert(session.id, session.clone());
                self.maybe_notify(prev.as_ref(), session);
            }
            Event::SessionRemoved { id } => {
                self.sessions.lock().unwrap().remove(id);
            }
            Event::Sessions { sessions } => {
                self.replace_sessions(sessions.clone());
                return;
            }
            Event::OutputReset { .. } | Event::Update { .. } | Event::Unknown => return,
        }
        self.refresh_tray();
    }

    fn maybe_notify(&self, prev: Option<&SessionInfo>, next: &SessionInfo) {
        let Some(notice) = notices::notice_for(prev, next) else { return };
        if !notices::allowed(&notice, &self.settings.lock().unwrap()) || self.user_is_looking_at(next.id) {
            return;
        }
        let (title, body) = notices::text(&notice, next);
        if let Some(n) = self.notifier.get() {
            n.show(next.id, title, body);
        }
    }

    fn user_is_looking_at(&self, id: SessionId) -> bool {
        let Some(window) = self.app.get().and_then(|app| app.get_webview_window("main")) else {
            return false;
        };
        window.is_visible().unwrap_or(false)
            && window.is_focused().unwrap_or(false)
            && self.visible.lock().unwrap().contains(&id)
    }

    fn refresh_tray(&self) {
        let Some(app) = self.app.get() else { return };
        let sessions: Vec<SessionInfo> = self.sessions.lock().unwrap().values().cloned().collect();
        tray::update(app, &sessions, &mut self.tray_signature.lock().unwrap());
    }
}

/// The UI offers to restart a daemon older than the app (same protocol, so it still
/// works): until then, fixes in the daemon don't apply.
fn daemon_connected(daemon_version: &str) -> serde_json::Value {
    json!({ "kind": "daemon_connected", "version": daemon_version, "app_version": install::VERSION })
}

async fn run_connection(inner: Arc<Inner>) {
    let mut backoff = Duration::from_millis(250);
    loop {
        match connect_or_spawn("desktop").await {
            Ok((client, mut incoming)) => {
                backoff = Duration::from_millis(250);
                let version = client.daemon_version.clone();
                if let Ok(list) = client.list().await {
                    inner.replace_sessions(list);
                }
                // How this app is installed, for the daemon's updates (an older daemon
                // doesn't know the request: no updates until it restarts).
                let installation = crate::updates::installation();
                let _ = client.request(Request::Update { action: UpdateAction::Installation { installation } }).await;
                *inner.client.write().await = Some(client);
                install::remove_old_copies(&version);
                inner.emit_json(daemon_connected(&version));
                while let Some(msg) = incoming.recv().await {
                    match msg {
                        Incoming::Event(event) => {
                            inner.observe(&event);
                            if let Ok(value) = serde_json::to_value(&event) {
                                inner.emit_json(value);
                            }
                        }
                        Incoming::Output { session, data } => {
                            let mut body = Vec::with_capacity(16 + data.len());
                            body.extend_from_slice(session.as_bytes());
                            body.extend_from_slice(&data);
                            inner.emit(InvokeResponseBody::Raw(body));
                        }
                    }
                }
                *inner.client.write().await = None;
                inner.replace_sessions(Vec::new());
                inner.emit_json(json!({ "kind": "daemon_disconnected" }));
            }
            // A daemon from another version is running: the user decides when to restart it.
            Err(ClientError::Protocol(message)) => {
                inner.emit_json(json!({ "kind": "daemon_outdated", "message": message }))
            }
            Err(e) => inner.emit_json(json!({ "kind": "daemon_error", "message": e.to_string() })),
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(5));
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Brings the window up on `id` (notification click, tray menu).
pub fn show_session(app: &AppHandle, id: SessionId) {
    show_main(app);
    let bridge = app.state::<Bridge>();
    *bridge.0.visible.lock().unwrap() = vec![id]; // until the UI reports its layout
    bridge.0.emit_json(json!({ "kind": "activate_session", "id": id }));
}

pub fn on_tray_menu(app: &AppHandle, id: &str) {
    match id {
        "show" => show_main(app),
        "quit" => app.exit(0),
        other => {
            if let Some(session) = other.strip_prefix("session:").and_then(|s| s.parse().ok()) {
                show_session(app, session);
            }
        }
    }
}

/// Registers the webview's channel (again after a reload).
#[tauri::command]
pub async fn subscribe(bridge: State<'_, Bridge>, channel: Channel<InvokeResponseBody>) -> Result<(), String> {
    let inner = bridge.0.clone();
    *inner.channel.lock().unwrap() = Some(channel);
    if let Ok(client) = inner.client().await {
        inner.emit_json(daemon_connected(&client.daemon_version));
    }
    Ok(())
}

#[tauri::command]
pub async fn daemon_request(bridge: State<'_, Bridge>, request: Request) -> Result<Reply, String> {
    let client = bridge.0.client().await?;
    client.request(request).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn send_input(bridge: State<'_, Bridge>, session: SessionId, data: String) -> Result<(), String> {
    let client = bridge.0.client().await?;
    client.send_input(session, data.into_bytes().into()).await.map_err(|e| e.to_string())
}

/// Stops the running daemon (hanging up its sessions); the connection loop then
/// starts the current version.
#[tauri::command]
pub async fn restart_daemon() -> Result<(), String> {
    terminate_daemon(&live_socket()).await.map(|_| ()).map_err(|e| e.to_string())
}

/// The sessions on screen: no notification for them while the window has focus.
#[tauri::command]
pub fn set_visible_sessions(bridge: State<'_, Bridge>, sessions: Vec<SessionId>) {
    *bridge.0.visible.lock().unwrap() = sessions;
}

#[tauri::command]
pub fn get_settings(bridge: State<'_, Bridge>) -> AppSettings {
    bridge.0.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn set_settings(bridge: State<'_, Bridge>, settings: AppSettings) -> Result<AppSettings, String> {
    settings::save(bridge.0.settings_path.get().and_then(|p| p.as_deref()), &settings)?;
    *bridge.0.settings.lock().unwrap() = settings.clone();
    Ok(settings)
}

/// Starts `argv` detached (reaped from a thread). False if it could not start.
fn launch_detached(argv: &[String]) -> bool {
    let Some((program, args)) = argv.split_first() else { return false };
    let spawned = crate::rendering::for_child(&mut std::process::Command::new(program))
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    match spawned {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            true
        }
        Err(_) => false,
    }
}

/// The command line for the `editor` setting: words split on spaces, `{file}`
/// replaced by the path (else the path is appended).
fn editor_command(editor: &str, file: &str) -> Vec<String> {
    let mut argv: Vec<String> = editor.split_whitespace().map(str::to_owned).collect();
    if argv.iter().any(|a| a.contains("{file}")) {
        for a in &mut argv {
            *a = a.replace("{file}", file);
        }
    } else if !argv.is_empty() {
        argv.push(file.to_owned());
    }
    argv
}

/// Opens a file with the `editor` setting, else the desktop's default app for it.
#[tauri::command]
pub fn open_file(bridge: State<'_, Bridge>, path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).is_file() {
        return Err(format!("{path} is not a file (deleted?)"));
    }
    let editor = bridge.0.settings.lock().unwrap().editor.trim().to_owned();
    if !editor.is_empty() {
        let argv = editor_command(&editor, &path);
        return if launch_detached(&argv) { Ok(()) } else { Err(format!("Could not start `{}`", argv[0])) };
    }
    for opener in [&["xdg-open"][..], &["gio", "open"]] {
        let mut argv: Vec<String> = opener.iter().map(|s| s.to_string()).collect();
        argv.push(path.clone());
        if launch_detached(&argv) {
            return Ok(());
        }
    }
    Err("No opener found (xdg-open)".into())
}

/// `file://` URI of an absolute path.
fn file_uri(path: &str) -> String {
    let mut uri = String::from("file://");
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || b"/-_.~".contains(&b) {
            uri.push(b as char);
        } else {
            uri.push_str(&format!("%{b:02X}"));
        }
    }
    uri
}

/// Shows a file selected in the file manager (freedesktop FileManager1, which
/// Nautilus and most others implement), else opens its folder.
#[tauri::command]
pub fn reveal_file(path: String) -> Result<(), String> {
    let parent = std::path::Path::new(&path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    std::thread::spawn(move || {
        let shown = std::process::Command::new("gdbus")
            .args([
                "call",
                "--session",
                "--dest",
                "org.freedesktop.FileManager1",
                "--object-path",
                "/org/freedesktop/FileManager1",
                "--method",
                "org.freedesktop.FileManager1.ShowItems",
            ])
            .arg(format!("['{}']", file_uri(&path))) // quotes are escaped in the URI
            .arg("")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !shown {
            let _ = open_folder(parent);
        }
    });
    Ok(())
}

/// Opens a web page (http or https only) in the default browser.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(format!("not a web address: {url}"));
    }
    for cmd in [&["xdg-open"][..], &["gio", "open"]] {
        let spawned = crate::rendering::for_child(&mut std::process::Command::new(cmd[0]))
            .args(&cmd[1..])
            .arg(&url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        if let Ok(mut child) = spawned {
            std::thread::spawn(move || child.wait());
            return Ok(());
        }
    }
    Err("No browser opener found (xdg-open)".into())
}

/// Shows a folder in the desktop's file manager.
#[tauri::command]
pub fn open_folder(path: String) -> Result<(), String> {
    let dir = std::path::Path::new(&path);
    if !dir.is_dir() {
        return Err(format!("{path} is not a folder (deleted?)"));
    }
    #[cfg(target_os = "macos")]
    let openers: &[&[&str]] = &[&["open"]];
    #[cfg(not(target_os = "macos"))]
    let openers: &[&[&str]] = &[&["xdg-open"], &["gio", "open"]];
    for cmd in openers {
        let spawned = crate::rendering::for_child(&mut std::process::Command::new(cmd[0]))
            .args(&cmd[1..])
            .arg(dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        if let Ok(mut child) = spawned {
            // Reap it without blocking the UI.
            std::thread::spawn(move || child.wait());
            return Ok(());
        }
    }
    Err("No file manager opener found (xdg-open)".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_command_places_the_file() {
        assert_eq!(editor_command("code -g", "/a b.rs"), ["code", "-g", "/a b.rs"]);
        assert_eq!(editor_command("subl {file}:1", "/x.rs"), ["subl", "/x.rs:1"]);
    }

    #[test]
    fn file_uris_are_escaped() {
        assert_eq!(file_uri("/home/me/a b/é'.rs"), "file:///home/me/a%20b/%C3%A9%27.rs");
    }
}

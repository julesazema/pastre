//! Remote access: the daemon's sessions from a phone or another computer.
//!
//! Off by default. Once enabled, an HTTP server listens on `127.0.0.1` only;
//! Tailscale (`tailscale serve`) publishes it on the user's tailnet with HTTPS.
//! - `GET /api/about` says this is Pastre, and its version: the Windows app (`apps/remote`)
//!   asks before it shows the page.
//! - `POST /api/pair` trades a one-time pairing code (made by the desktop app,
//!   shown as a QR code) for a device token.
//! - `GET /ws` is a WebSocket: its first message is `{"token": "…"}`, then each
//!   binary message is one protocol frame (`Frame::encode_body`), exactly as on
//!   the Unix socket, served by the same handler (`conn`).
//! - `GET /video/<ticket>` streams a video file a device asked to play, by
//!   ranges (`video`): a player can't send the token, the ticket stands for it.
//! - Any other path serves the UI's web build, which pairs and connects with
//!   the two above.
//!
//! Tokens are only stored hashed (SHA-256), in `remote.json` (0600). A revoked
//! device's connections close at once.
//!
//! Previews (`preview`): a port a session listens on, opened from a device
//! through a gateway that Tailscale publishes too, while the port stays open.

use crate::{conn, files, fsutil::write_atomic, hub::Hub, now_ms, preview, push, tailscale, video, Config};
use pastre_protocol::{
    frame::{read_frame, write_frame},
    Event, Frame, PairingCode, RemoteAction, RemoteDevice, RemoteStatus,
};
use anyhow::{bail, Context, Result};
use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Read,
    net::{IpAddr, SocketAddr},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::broadcast, task::JoinHandle};
use tracing::{info, warn};

pub const DEFAULT_PORT: u16 = 7458;
/// How long a pairing code stays valid.
const PAIRING_TTL_MS: u64 = 10 * 60 * 1000;
/// Wrong codes tried before the current one is thrown away.
const PAIRING_TRIES: u32 = 10;
/// Time a new WebSocket has to send its token.
const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
/// Pairing codes: no 0/O, 1/I/L, easy to read aloud and type.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/// Close codes sent to remote clients.
const CLOSE_UNAUTHORIZED: u16 = 4401;
const CLOSE_REVOKED: u16 = 4403;
/// Sent on `closing` when remote access is turned off: every connection closes.
const EVERYONE: &str = "*";
/// How long the address of a preview opens it, and how many such addresses wait.
const PREVIEW_TICKET_TTL_MS: u64 = 2 * 60 * 1000;
const PREVIEW_TICKETS: usize = 20;
/// How long a video's address works after its last use, and how many are kept.
const VIDEO_TICKET_TTL_MS: u64 = 6 * 60 * 60 * 1000;
const VIDEO_TICKETS: usize = 50;

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    devices: Vec<SavedDevice>,
    /// Published on the tailnet by us (`tailscale serve`), to undo when turned off.
    #[serde(default)]
    published: bool,
    /// Private VAPID key for web push (base64url), made when a device first asks.
    #[serde(default)]
    push_key: Option<String>,
    /// Preview gateways published on the tailnet, to undo after a crash.
    #[serde(default)]
    previews: Vec<SavedPreview>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct SavedPreview {
    /// The tailnet's HTTPS port.
    https: u16,
    /// The gateway's port on 127.0.0.1.
    gateway: u16,
}

/// A port opened for devices: its gateway serves while the port stays open.
struct OpenPreview {
    url: String,
    gateway: u16,
    task: JoinHandle<()>,
}
#[derive(Clone, Serialize, Deserialize)]
struct SavedDevice {
    id: String,
    name: String,
    /// SHA-256 of the token, in hex.
    token_sha256: String,
    paired_ms: u64,
    #[serde(default)]
    last_seen_ms: Option<u64>,
    /// Its browser's push subscription (JSON), when it wants notifications.
    #[serde(default)]
    push: Option<String>,
    /// SHA-256 of the preview cookie it was last given.
    #[serde(default)]
    preview_sha256: Option<String>,
}

/// A video a device is playing.
struct VideoTicket {
    ticket: String,
    device: String,
    path: PathBuf,
    expires_ms: u64,
}

#[derive(Default)]
struct Inner {
    saved: Saved,
    server: Option<JoinHandle<()>>,
    /// The port actually bound (differs from the saved one when that was 0).
    bound: Option<u16>,
    error: Option<String>,
    pairing: Option<(String, u64)>,
    wrong_codes: u32,
    connections: HashMap<String, u32>,
    /// Why publishing on Tailscale failed, the last time.
    tailscale_error: Option<String>,
    /// Ports the sessions listen on, and the address to reach each.
    listening: HashMap<u16, IpAddr>,
    /// Open previews, by port.
    previews: HashMap<u16, OpenPreview>,
    /// One-time preview tickets: (ticket, device, expiry).
    preview_tickets: Vec<(String, String, u64)>,
    /// The least recently used first.
    video_tickets: Vec<VideoTicket>,
}

pub struct Remote {
    file: PathBuf,
    inner: Mutex<Inner>,
    /// Device ids whose connections must close (`EVERYONE` for all).
    closing: broadcast::Sender<String>,
    /// Serializes opening previews (each port gets one gateway).
    opening: Mutex<()>,
}

impl Remote {
    pub fn load(cfg: &Config) -> Self {
        let file = cfg.state_dir.join("remote.json");
        let saved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self {
            file,
            inner: Mutex::new(Inner { saved, ..Default::default() }),
            closing: broadcast::channel(16).0,
            opening: Mutex::new(()),
        }
    }

    fn save(&self, saved: &Saved) {
        let write = || -> Result<()> {
            write_atomic(&self.file, &serde_json::to_vec_pretty(saved)?)?;
            std::fs::set_permissions(&self.file, std::fs::Permissions::from_mode(0o600))?;
            Ok(())
        };
        if let Err(e) = write() {
            warn!("could not save remote access settings: {e:#}");
        }
    }

    /// At daemon start: listens again if remote access was on, and watches
    /// sessions for the notifications of paired devices.
    pub fn start(hub: &Arc<Hub>) {
        let mut inner = hub.remote.inner.lock().unwrap();
        if inner.saved.enabled {
            listen(hub, &mut inner);
        }
        let stale = inner.saved.previews.clone();
        if !stale.is_empty() {
            let hub = hub.clone();
            tokio::task::spawn_blocking(move || hub.remote.forget_previews(&stale));
        }
        tokio::spawn(notify_devices(Arc::downgrade(hub)));
    }

    /// The public web push key, made on first use.
    pub fn push_key(&self) -> Result<String> {
        let mut inner = self.inner.lock().unwrap();
        let private = match &inner.saved.push_key {
            Some(key) => key.clone(),
            None => {
                let key = push::new_key();
                inner.saved.push_key = Some(key.clone());
                self.save(&inner.saved);
                key
            }
        };
        push::public_key(&private).map_err(anyhow::Error::msg)
    }

    /// A paired device turns its notifications on (with its subscription) or off.
    pub fn set_push(&self, device: &str, subscription: Option<String>) -> Result<()> {
        if let Some(s) = &subscription {
            push::check_subscription(s).map_err(anyhow::Error::msg)?;
        }
        let mut inner = self.inner.lock().unwrap();
        let Some(d) = inner.saved.devices.iter_mut().find(|d| d.id == device) else { bail!("unknown device") };
        info!(device = %d.name, on = subscription.is_some(), "remote device notifications");
        d.push = subscription;
        self.save(&inner.saved);
        Ok(())
    }

    /// Who to notify now: (device id, subscription), with the private key.
    fn push_targets(&self) -> Option<(String, Vec<(String, String)>)> {
        let inner = self.inner.lock().unwrap();
        if !inner.saved.enabled {
            return None;
        }
        let key = inner.saved.push_key.clone()?;
        let targets: Vec<_> =
            inner.saved.devices.iter().filter_map(|d| Some((d.id.clone(), d.push.clone()?))).collect();
        (!targets.is_empty()).then_some((key, targets))
    }

    /// Sends `device` a test notification, to show the user that notifications work
    /// (or why not: the push service's answer).
    pub async fn test_push(&self, device: &str) -> Result<()> {
        let (key, subscription) = {
            let inner = self.inner.lock().unwrap();
            let Some(d) = inner.saved.devices.iter().find(|d| d.id == device) else { bail!("unknown device") };
            let Some(subscription) = d.push.clone() else { bail!("notifications are off on this device") };
            let Some(key) = inner.saved.push_key.clone() else { bail!("no push key: turn remote access off and on") };
            (key, subscription)
        };
        let message = push::Message {
            title: "Pastre".into(),
            body: "Notifications work: you'll hear when a session needs you.".into(),
            session: String::new(),
            kind: "test",
        };
        let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).build().unwrap_or_default();
        match push::send(&http, &key, &subscription, &message).await {
            Ok(push::Sent::Delivered) => {
                info!(device, "test notification sent");
                Ok(())
            }
            Ok(push::Sent::Gone) => {
                self.drop_push(device, &subscription);
                bail!("the push service no longer knows this device: turn notifications on again")
            }
            Err(e) => {
                warn!(device, "test notification failed: {e}");
                bail!("{e}")
            }
        }
    }

    /// Forgets a subscription the push service no longer knows, unless it was replaced meanwhile.
    fn drop_push(&self, device: &str, subscription: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(d) = inner.saved.devices.iter_mut().find(|d| d.id == device && d.push.as_deref() == Some(subscription)) {
            d.push = None;
            self.save(&inner.saved);
        }
    }

    pub fn stop(&self) {
        self.close_previews();
        let mut inner = self.inner.lock().unwrap();
        if let Some(server) = inner.server.take() {
            server.abort();
        }
        inner.bound = None;
        let _ = self.closing.send(EVERYONE.into());
    }

    /// The ports sessions listen on now: the previews of ports gone are closed.
    pub fn ports_changed(&self, listening: HashMap<u16, IpAddr>) {
        let gone: Vec<OpenPreview> = {
            let mut inner = self.inner.lock().unwrap();
            inner.listening = listening;
            let ports: Vec<u16> = inner.previews.keys().filter(|p| !inner.listening.contains_key(p)).copied().collect();
            ports.iter().filter_map(|p| inner.previews.remove(p)).collect()
        };
        for preview in gone {
            self.close_preview(preview);
        }
    }

    /// An address where `device` opens what a session serves on `port`: the port's
    /// gateway on the tailnet, with a one-time ticket. Blocks (tailscale CLI).
    pub fn preview(hub: &Arc<Hub>, device: &str, port: u16) -> Result<String> {
        let remote = &hub.remote;
        let _opening = remote.opening.lock().unwrap();
        let (open, ip) = {
            let inner = remote.inner.lock().unwrap();
            if !inner.saved.enabled {
                bail!("Remote access is off.");
            }
            let Some(&ip) = inner.listening.get(&port) else { bail!("Nothing listens on port {port} any more.") };
            (inner.previews.get(&port).map(|p| p.url.clone()), ip)
        };
        let url = match open {
            Some(url) => url,
            None => remote.open_preview(hub, port, ip)?,
        };
        let ticket = random_hex(24)?;
        let now = now_ms();
        let mut inner = remote.inner.lock().unwrap();
        inner.preview_tickets.retain(|(_, _, expires)| *expires > now);
        if inner.preview_tickets.len() >= PREVIEW_TICKETS {
            inner.preview_tickets.remove(0);
        }
        inner.preview_tickets.push((ticket.clone(), device.to_string(), now + PREVIEW_TICKET_TTL_MS));
        Ok(format!("{url}{}?ticket={ticket}", preview::OPEN_PATH))
    }

    /// Starts a gateway to `ip`:`port` and publishes it on the tailnet.
    fn open_preview(&self, hub: &Arc<Hub>, port: u16, ip: IpAddr) -> Result<String> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let gateway = listener.local_addr()?.port();
        let keys: Arc<dyn preview::Keys> = hub.clone();
        let task = preview::serve(tokio::net::TcpListener::from_std(listener)?, keys, SocketAddr::new(ip, port));
        match tailscale::publish_preview(port, gateway) {
            Ok(url) => {
                info!(port, %url, "preview published on the tailnet");
                let mut inner = self.inner.lock().unwrap();
                inner.saved.previews.push(SavedPreview { https: tailscale::https_port(&url), gateway });
                self.save(&inner.saved);
                inner.previews.insert(port, OpenPreview { url: url.clone(), gateway, task });
                Ok(url)
            }
            Err(e) => {
                task.abort();
                warn!(port, "cannot publish the preview: {e}");
                bail!("{e}")
            }
        }
    }

    fn close_preview(&self, preview: OpenPreview) {
        preview.task.abort();
        let saved = SavedPreview { https: tailscale::https_port(&preview.url), gateway: preview.gateway };
        self.forget_previews(&[saved]);
        info!(url = %preview.url, "preview closed");
    }

    fn close_previews(&self) {
        let open: Vec<OpenPreview> = self.inner.lock().unwrap().previews.drain().map(|(_, p)| p).collect();
        for preview in open {
            self.close_preview(preview);
        }
    }

    /// Unpublishes these gateways from the tailnet (those it refuses stay listed).
    fn forget_previews(&self, previews: &[SavedPreview]) {
        let done: Vec<&SavedPreview> = previews
            .iter()
            .filter(|p| match tailscale::unpublish_preview(p.https, p.gateway) {
                Ok(()) => true,
                Err(e) => {
                    warn!(https = p.https, "cannot unpublish a preview: {e}");
                    false
                }
            })
            .collect();
        let mut inner = self.inner.lock().unwrap();
        inner.saved.previews.retain(|p| !done.contains(&p));
        self.save(&inner.saved);
    }

    /// Trades a preview ticket for a new cookie secret of its device.
    fn redeem_preview(&self, ticket: &str) -> Option<String> {
        let mut inner = self.inner.lock().unwrap();
        let now = now_ms();
        let at = inner.preview_tickets.iter().position(|(t, _, expires)| t == ticket && *expires > now)?;
        let (_, device, _) = inner.preview_tickets.remove(at);
        if !inner.saved.enabled {
            return None;
        }
        let secret = random_hex(32).ok()?;
        let d = inner.saved.devices.iter_mut().find(|d| d.id == device)?;
        d.preview_sha256 = Some(sha256_hex(&secret));
        self.save(&inner.saved);
        Some(secret)
    }

    fn preview_allowed(&self, secret: &str) -> bool {
        let hash = sha256_hex(secret);
        let inner = self.inner.lock().unwrap();
        inner.saved.enabled && inner.saved.devices.iter().any(|d| d.preview_sha256.as_deref() == Some(hash.as_str()))
    }

    /// An address where `device` plays the video at `path`, and the file's size.
    pub fn open_video(&self, device: &str, path: &Path) -> Result<(String, u64)> {
        let (_, size) = files::check_video(path)?;
        let ticket = random_hex(32)?;
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        inner.video_tickets.retain(|t| t.expires_ms > now);
        if inner.video_tickets.len() >= VIDEO_TICKETS {
            inner.video_tickets.remove(0);
        }
        inner.video_tickets.push(VideoTicket {
            ticket: ticket.clone(),
            device: device.into(),
            path: path.into(),
            expires_ms: now + VIDEO_TICKET_TTL_MS,
        });
        Ok((format!("/video/{ticket}"), size))
    }

    /// The file a video ticket opens, while its device is still paired and remote access on.
    pub fn video_file(&self, ticket: &str) -> Option<PathBuf> {
        let mut inner = self.inner.lock().unwrap();
        let now = now_ms();
        let at = inner.video_tickets.iter().position(|t| t.ticket == ticket && t.expires_ms > now)?;
        let mut found = inner.video_tickets.remove(at);
        if !inner.saved.enabled || !inner.saved.devices.iter().any(|d| d.id == found.device) {
            return None;
        }
        found.expires_ms = now + VIDEO_TICKET_TTL_MS;
        let path = found.path.clone();
        inner.video_tickets.push(found);
        Some(path)
    }

    /// Runs `action`, then reports the state. Blocks (it may call the tailscale CLI).
    pub fn action(hub: &Arc<Hub>, action: RemoteAction) -> Result<RemoteStatus> {
        let remote = &hub.remote;
        match action {
            RemoteAction::Publish => remote.publish()?,
            RemoteAction::Unpublish => remote.unpublish(),
            RemoteAction::Disable => {
                remote.close_previews();
                remote.unpublish();
                Self::change(hub, RemoteAction::Disable)?;
                remote.inner.lock().unwrap().tailscale_error = None;
            }
            other => Self::change(hub, other)?,
        }
        let mut status = status(&remote.inner.lock().unwrap());
        status.tailscale = tailscale::info(status.port);
        status.tailscale.error = remote.inner.lock().unwrap().tailscale_error.clone();
        Ok(status)
    }

    /// Publishes remote access on the tailnet (it must be on and listening).
    fn publish(&self) -> Result<()> {
        let port = {
            let inner = self.inner.lock().unwrap();
            match inner.bound {
                Some(port) => port,
                None => bail!("Turn remote access on first."),
            }
        };
        let result = tailscale::publish(port);
        let mut inner = self.inner.lock().unwrap();
        match result {
            Ok(url) => {
                info!(%url, "remote access published on the tailnet");
                inner.tailscale_error = None;
                inner.saved.published = true;
            }
            Err(e) => {
                warn!("tailscale serve failed: {e}");
                inner.tailscale_error = Some(e);
            }
        }
        self.save(&inner.saved);
        Ok(())
    }

    fn unpublish(&self) {
        let port = {
            let inner = self.inner.lock().unwrap();
            if !inner.saved.published {
                return;
            }
            inner.bound.or(inner.saved.port).unwrap_or(DEFAULT_PORT)
        };
        let result = tailscale::unpublish(port);
        let mut inner = self.inner.lock().unwrap();
        match result {
            Ok(()) => {
                inner.saved.published = false;
                inner.tailscale_error = None;
                self.save(&inner.saved);
            }
            Err(e) => inner.tailscale_error = Some(e),
        }
    }

    fn change(hub: &Arc<Hub>, action: RemoteAction) -> Result<()> {
        let remote = &hub.remote;
        let mut inner = remote.inner.lock().unwrap();
        match action {
            RemoteAction::Status | RemoteAction::Publish | RemoteAction::Unpublish => {}
            RemoteAction::Enable { port } => {
                let port = port.or(inner.saved.port).unwrap_or(DEFAULT_PORT);
                let restart = inner.server.is_none() || inner.saved.port != Some(port);
                inner.saved.enabled = true;
                inner.saved.port = Some(port);
                remote.save(&inner.saved);
                if restart {
                    if let Some(server) = inner.server.take() {
                        server.abort();
                    }
                    listen(hub, &mut inner);
                }
            }
            RemoteAction::Disable => {
                inner.saved.enabled = false;
                remote.save(&inner.saved);
                if let Some(server) = inner.server.take() {
                    server.abort();
                }
                inner.bound = None;
                inner.error = None;
                inner.pairing = None;
                let _ = remote.closing.send(EVERYONE.into());
                info!("remote access off");
            }
            RemoteAction::Pair => {
                inner.pairing = Some((pairing_code()?, now_ms() + PAIRING_TTL_MS));
                inner.wrong_codes = 0;
            }
            RemoteAction::Revoke { device } => {
                let before = inner.saved.devices.len();
                inner.saved.devices.retain(|d| d.id != device);
                if inner.saved.devices.len() == before {
                    bail!("no device {device}");
                }
                remote.save(&inner.saved);
                let _ = remote.closing.send(device.clone());
                info!(%device, "remote device revoked");
            }
        }
        Ok(())
    }

    /// Trades a pairing code for a new device's token.
    fn pair(&self, code: &str, name: &str) -> Result<(String, String), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let wanted = normalize_code(code);
        match &inner.pairing {
            Some((current, expires)) if *expires > now_ms() && !wanted.is_empty() && *current == wanted => {}
            Some(_) => {
                inner.wrong_codes += 1;
                if inner.wrong_codes >= PAIRING_TRIES {
                    inner.pairing = None;
                }
                return Err("This pairing code is wrong or has expired: make a new one in Pastre.");
            }
            None => return Err("No pairing code is open: make one in Pastre (Settings → Remote access)."),
        }
        inner.pairing = None;
        let token = random_hex(32).map_err(|_| "Could not make a token.")?;
        let id = random_hex(8).map_err(|_| "Could not make a token.")?;
        let name: String = name.trim().chars().filter(|c| !c.is_control()).take(60).collect();
        inner.saved.devices.push(SavedDevice {
            id: id.clone(),
            name: if name.is_empty() { "Device".into() } else { name },
            token_sha256: sha256_hex(&token),
            paired_ms: now_ms(),
            last_seen_ms: None,
            push: None,
            preview_sha256: None,
        });
        self.save(&inner.saved);
        info!(device = %id, "remote device paired");
        Ok((token, id))
    }

    /// The device a token belongs to; records that it was seen.
    fn authenticate(&self, token: &str) -> Option<(String, String)> {
        let hash = sha256_hex(token);
        let mut inner = self.inner.lock().unwrap();
        let device = inner.saved.devices.iter_mut().find(|d| d.token_sha256 == hash)?;
        device.last_seen_ms = Some(now_ms());
        let found = (device.id.clone(), device.name.clone());
        let saved = std::mem::take(&mut inner.saved);
        self.save(&saved);
        inner.saved = saved;
        Some(found)
    }

    fn connected(&self, device: &str, delta: i32) {
        let mut inner = self.inner.lock().unwrap();
        let count = inner.connections.entry(device.to_string()).or_default();
        *count = count.saturating_add_signed(delta);
    }
}

/// Sends `message` to every device that wants notifications, in the background.
pub fn push_all(hub: &Arc<Hub>, message: push::Message) {
    let Some((key, targets)) = hub.remote.push_targets() else { return };
    let message = Arc::new(message);
    let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).build().unwrap_or_default();
    for (device, subscription) in targets {
        let (hub, http, key, message) = (hub.clone(), http.clone(), key.clone(), message.clone());
        tokio::spawn(async move {
            match push::send(&http, &key, &subscription, &message).await {
                Ok(push::Sent::Delivered) => {}
                Ok(push::Sent::Gone) => hub.remote.drop_push(&device, &subscription),
                Err(e) => warn!(%device, "push failed: {e}"),
            }
        });
    }
}

/// Follows the sessions and sends their notices to the devices that want them.
/// Holds the hub weakly: it ends with the daemon (its event channel then closes).
async fn notify_devices(hub: std::sync::Weak<Hub>) {
    use pastre_protocol::{notice::notice_for, SessionId, SessionInfo};
    use tokio::sync::broadcast::error::RecvError;

    let (mut events, mut last) = {
        let Some(hub) = hub.upgrade() else { return };
        let last: HashMap<SessionId, SessionInfo> = hub.list().into_iter().map(|s| (s.id, s)).collect();
        (hub.events.subscribe(), last)
    };
    let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).build().unwrap_or_default();
    loop {
        let event = events.recv().await;
        let Some(hub) = hub.upgrade() else { return };
        let session = match event {
            Ok(Event::SessionUpdated { session }) => session,
            Ok(Event::SessionRemoved { id }) => {
                last.remove(&id);
                continue;
            }
            Ok(Event::Sessions { sessions }) => {
                last = sessions.into_iter().map(|s| (s.id, s)).collect();
                continue;
            }
            Ok(_) => continue,
            // Fell behind: start over from the current state, without notices.
            Err(RecvError::Lagged(_)) => {
                last = hub.list().into_iter().map(|s| (s.id, s)).collect();
                continue;
            }
            Err(RecvError::Closed) => return,
        };
        let notice = notice_for(last.get(&session.id), &session);
        last.insert(session.id, session.clone());
        let Some(notice) = notice else { continue };
        let Some((key, targets)) = hub.remote.push_targets() else { continue };
        let message = Arc::new(push::Message::new(&notice, &session));
        for (device, subscription) in targets {
            let (hub, http, key, message) = (hub.clone(), http.clone(), key.clone(), message.clone());
            tokio::spawn(async move {
                match push::send(&http, &key, &subscription, &message).await {
                    Ok(push::Sent::Delivered) => {}
                    Ok(push::Sent::Gone) => {
                        info!(%device, "push subscription gone: notifications off for this device");
                        hub.remote.drop_push(&device, &subscription);
                    }
                    Err(e) => warn!(%device, "push failed: {e}"),
                }
            });
        }
    }
}

impl preview::Keys for Hub {
    fn redeem(&self, ticket: &str) -> Option<String> {
        self.remote.redeem_preview(ticket)
    }
    fn allowed(&self, secret: &str) -> bool {
        self.remote.preview_allowed(secret)
    }
}

fn status(inner: &Inner) -> RemoteStatus {
    RemoteStatus {
        enabled: inner.saved.enabled,
        port: inner.bound.or(inner.saved.port).unwrap_or(DEFAULT_PORT),
        error: inner.error.clone(),
        devices: inner
            .saved
            .devices
            .iter()
            .map(|d| RemoteDevice {
                id: d.id.clone(),
                name: d.name.clone(),
                paired_ms: d.paired_ms,
                last_seen_ms: d.last_seen_ms,
                connections: inner.connections.get(&d.id).copied().unwrap_or(0),
                push: d.push.is_some(),
            })
            .collect(),
        pairing: inner
            .pairing
            .as_ref()
            .filter(|(_, expires)| *expires > now_ms())
            .map(|(code, expires)| PairingCode { code: format_code(code), expires_ms: *expires }),
        tailscale: Default::default(),
    }
}

/// Binds the port and serves; on failure, keeps the reason for the status.
fn listen(hub: &Arc<Hub>, inner: &mut Inner) {
    let port = inner.saved.port.unwrap_or(DEFAULT_PORT);
    let bound = std::net::TcpListener::bind(("127.0.0.1", port)).and_then(|l| {
        l.set_nonblocking(true)?;
        let port = l.local_addr()?.port();
        Ok((tokio::net::TcpListener::from_std(l)?, port))
    });
    match bound {
        Ok((listener, port)) => {
            info!(port, "remote access listening on 127.0.0.1");
            inner.bound = Some(port);
            inner.error = None;
            let app = router(hub.clone());
            inner.server = Some(tokio::spawn(async move {
                if let Err(e) = axum::serve(listener, app).await {
                    warn!("remote access server stopped: {e}");
                }
            }));
        }
        Err(e) => {
            warn!(port, "remote access cannot listen: {e}");
            inner.bound = None;
            inner.error = Some(format!("Cannot listen on port {port}: {e}"));
        }
    }
}

fn router(hub: Arc<Hub>) -> Router {
    Router::new()
        .route("/api/about", get(about))
        .route("/api/pair", post(pair_handler))
        .route("/ws", get(ws_handler))
        .route("/video/{ticket}", get(video::handler))
        .fallback(get(web_file))
        .with_state(hub)
}

/// The UI's web build (`apps/desktop/dist`, the same files as in the desktop
/// app), built into release binaries. Debug builds read it from disk, so
/// `npm run build` updates it without rebuilding the daemon.
#[derive(rust_embed::RustEmbed)]
#[folder = "../../apps/desktop/dist"]
#[allow_missing = true]
struct Web;

/// A file of the web build; any other path gets the app's page.
async fn web_file(uri: axum::http::Uri) -> Response {
    use axum::http::header;
    let path = uri.path().trim_start_matches('/');
    let (file, path) = match Web::get(path).filter(|_| !path.is_empty()) {
        Some(file) => (file, path),
        None => match Web::get("index.html") {
            Some(file) => (file, "index.html"),
            None => {
                return (StatusCode::NOT_FOUND, "This Pastre was built without its web interface.").into_response()
            }
        },
    };
    // Vite names assets after their content: they never change.
    let cache = if path.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    (
        [
            (header::CONTENT_TYPE, file.metadata.mimetype().to_string()),
            (header::CACHE_CONTROL, cache.to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (header::REFERRER_POLICY, "no-referrer".to_string()),
        ],
        file.data,
    )
        .into_response()
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    #[serde(default)]
    name: String,
}

#[derive(Serialize)]
struct Paired {
    token: String,
    device: String,
}

async fn about() -> Response {
    Json(serde_json::json!({ "app": "pastre", "version": env!("CARGO_PKG_VERSION") })).into_response()
}

async fn pair_handler(State(hub): State<Arc<Hub>>, Json(req): Json<PairRequest>) -> Response {
    match hub.remote.pair(&req.code, &req.name) {
        Ok((token, device)) => Json(Paired { token, device }).into_response(),
        Err(message) => (StatusCode::FORBIDDEN, Json(serde_json::json!({ "error": message }))).into_response(),
    }
}

async fn ws_handler(State(hub): State<Arc<Hub>>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(pastre_protocol::frame::MAX_FRAME_LEN + 64)
        .on_upgrade(move |socket| serve_socket(hub, socket))
}

#[derive(Deserialize)]
struct Auth {
    token: String,
}

async fn close(mut socket: WebSocket, code: u16, reason: &str) {
    let frame = CloseFrame { code, reason: reason.into() };
    let _ = socket.send(Message::Close(Some(frame))).await;
}

/// One remote client: checks its token, then relays frames to the protocol handler.
async fn serve_socket(hub: Arc<Hub>, mut socket: WebSocket) {
    // Subscribed before checking the token, so a revocation in between is not missed.
    let mut closing = hub.remote.closing.subscribe();
    let first = tokio::time::timeout(AUTH_TIMEOUT, socket.recv()).await;
    let token = match first {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Auth>(&text).ok().map(|a| a.token),
        _ => None,
    };
    let Some((device, name)) = token.and_then(|t| hub.remote.authenticate(&t)) else {
        return close(socket, CLOSE_UNAUTHORIZED, "unknown device: pair it again").await;
    };
    if socket.send(Message::Text(serde_json::json!({ "ok": true, "device": device }).to_string().into())).await.is_err() {
        return;
    }

    // The protocol handler speaks length-prefixed frames on a stream: give it one end of a pipe.
    let (ours, theirs) = tokio::io::duplex(1 << 20);
    hub.remote.connected(&device, 1);
    let handler = tokio::spawn(conn::serve_remote(hub.clone(), theirs, device.clone(), name));
    let (mut from_handler, mut to_handler) = tokio::io::split(ours);
    let (mut ws_tx, mut ws_rx) = socket.split();

    // Each way on its own, to its end: reading a frame can't be given up halfway (the rest
    // of it would be taken for the next one), nor may a slow phone hold back what it sends.
    let to_daemon = async {
        while let Some(Ok(msg)) = ws_rx.next().await {
            match msg {
                Message::Binary(body) => {
                    let Ok(frame) = Frame::decode_body(body) else { return };
                    if write_frame(&mut to_handler, &frame).await.is_err() {
                        return;
                    }
                }
                Message::Close(_) => return,
                _ => {}
            }
        }
    };
    let to_phone = async {
        while let Ok(Some(frame)) = read_frame(&mut from_handler).await {
            if ws_tx.send(Message::Binary(frame.encode_body().into())).await.is_err() {
                return;
            }
        }
    };
    let revocation = async {
        loop {
            match closing.recv().await {
                Ok(id) if id == device || id == EVERYONE => return,
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    };
    let revoked = tokio::select! {
        _ = to_daemon => false,
        _ = to_phone => false,
        _ = revocation => true,
    };
    if revoked {
        let frame = CloseFrame { code: CLOSE_REVOKED, reason: "access revoked".into() };
        // A phone out of reach takes nothing more: it is let go all the same.
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, ws_tx.send(Message::Close(Some(frame)))).await;
    }
    handler.abort();
    hub.remote.connected(&device, -1);
}

fn random_bytes(n: usize) -> Result<Vec<u8>> {
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .context("reading /dev/urandom")?;
    Ok(buf)
}

fn random_hex(n: usize) -> Result<String> {
    Ok(random_bytes(n)?.iter().map(|b| format!("{b:02x}")).collect())
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Eight characters from `CODE_ALPHABET` (about 40 bits).
fn pairing_code() -> Result<String> {
    Ok(random_bytes(8)?.iter().map(|b| CODE_ALPHABET[*b as usize % CODE_ALPHABET.len()] as char).collect())
}

/// Shown as `ABCD-EFGH`.
fn format_code(code: &str) -> String {
    let (a, b) = code.split_at(code.len() / 2);
    format!("{a}-{b}")
}

/// What was typed, compared without dashes, spaces or case.
fn normalize_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_read_back_however_they_are_typed() {
        let code = pairing_code().unwrap();
        assert_eq!(code.len(), 8);
        assert!(code.bytes().all(|b| CODE_ALPHABET.contains(&b)));
        let shown = format_code(&code);
        assert_eq!(shown.len(), 9);
        assert_eq!(normalize_code(&shown.to_lowercase()), code);
        assert_eq!(normalize_code(&format!(" {} ", shown.replace('-', " "))), code);
    }

    #[test]
    fn tokens_are_long_and_hashes_stable() {
        let token = random_hex(32).unwrap();
        assert_eq!(token.len(), 64);
        assert_ne!(token, random_hex(32).unwrap());
        assert_eq!(sha256_hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn a_preview_ticket_gives_its_device_a_cookie_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("state")).unwrap();
        let remote = Remote::load(&Config::in_dir(dir.path(), "pastre".into()));
        let device = {
            let mut inner = remote.inner.lock().unwrap();
            inner.saved.enabled = true;
            inner.pairing = Some(("ABCDEFGH".into(), now_ms() + 60_000));
            drop(inner);
            remote.pair("ABCD-EFGH", "phone").unwrap().1
        };
        let ticket = |remote: &Remote, expires: u64| {
            let t = random_hex(24).unwrap();
            remote.inner.lock().unwrap().preview_tickets.push((t.clone(), device.clone(), expires));
            t
        };

        let t = ticket(&remote, now_ms() + 60_000);
        let secret = remote.redeem_preview(&t).expect("a fresh ticket");
        assert!(remote.preview_allowed(&secret));
        assert!(!remote.preview_allowed("guess"));
        assert_eq!(remote.redeem_preview(&t), None, "once");
        assert_eq!(remote.redeem_preview(&ticket(&remote, now_ms() - 1)), None, "expired");

        // Saved hashed, so it holds across restarts.
        let saved = std::fs::read_to_string(dir.path().join("state/remote.json")).unwrap();
        assert!(!saved.contains(&secret) && saved.contains(&sha256_hex(&secret)));

        // A new cookie replaces the old one; revoking the device ends both.
        let newer = remote.redeem_preview(&ticket(&remote, now_ms() + 60_000)).unwrap();
        assert!(remote.preview_allowed(&newer) && !remote.preview_allowed(&secret));
        remote.inner.lock().unwrap().saved.devices.clear();
        assert!(!remote.preview_allowed(&newer));
    }
}

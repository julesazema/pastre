//! One task per connected client.

use crate::{
    agent_commands,
    conversations, files, hub::Hub, integrations, profiles, recent, session::Session, shell, status, transcript,
    uploads, worktrees,
};
use pastre_protocol::{
    frame::{read_frame, write_frame},
    AgentKind, ClientMsg, Event, Frame, Reply, Request, ServerMsg, SessionId, SessionStatus, UpdateAction, PROTOCOL_VERSION,
};
use anyhow::{bail, Context, Result};
use bytes::{Bytes, BytesMut};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::UnixStream,
    sync::{
        broadcast::error::{RecvError, TryRecvError},
        mpsc,
    },
    task::JoinHandle,
};
use tracing::debug;

/// Largest output frame built by coalescing queued chunks.
const MAX_COALESCE: usize = 256 * 1024;
/// Frames queued for a client's socket. A client that stops reading fills this queue,
/// its output forwarders fall behind and get resynced; the PTYs never block.
const CLIENT_QUEUE: usize = 256;

/// Who is on the other end of a connection.
#[derive(Debug, Clone, PartialEq)]
enum Peer {
    /// This computer (the Unix socket is the user's alone).
    Local,
    /// A paired device, over remote access.
    Remote { id: String, name: String },
}

pub async fn handle(hub: Arc<Hub>, stream: UnixStream) {
    if let Err(e) = serve(hub, stream, Peer::Local).await {
        debug!("client connection ended: {e:#}");
    }
}

/// A remote device's connection (see `remote`), relayed as a byte stream.
pub async fn serve_remote<S: AsyncRead + AsyncWrite + Send + 'static>(
    hub: Arc<Hub>,
    stream: S,
    id: String,
    name: String,
) {
    if let Err(e) = serve(hub, stream, Peer::Remote { id, name }).await {
        debug!("remote connection ended: {e:#}");
    }
}

async fn serve<S: AsyncRead + AsyncWrite + Send + 'static>(hub: Arc<Hub>, stream: S, peer: Peer) -> Result<()> {
    let (mut rd, mut wr) = tokio::io::split(stream);

    let client = match read_frame(&mut rd).await?.context("closed before hello")? {
        Frame::Json(d) => match Frame::decode_json::<ClientMsg>(&d)? {
            ClientMsg::Hello { protocol, client } if protocol == PROTOCOL_VERSION => client,
            ClientMsg::Hello { protocol, .. } => {
                let message = format!(
                    "pastred speaks protocol v{PROTOCOL_VERSION}, client v{protocol}"
                );
                let reply = ServerMsg::Response { id: 0, result: Reply::Error { message: message.clone() } };
                write_frame(&mut wr, &Frame::json(&reply)).await?;
                bail!(message);
            }
            _ => bail!("expected hello"),
        },
        _ => bail!("expected hello"),
    };
    let welcome =
        ServerMsg::Welcome { protocol: PROTOCOL_VERSION, daemon_version: env!("CARGO_PKG_VERSION").into() };
    write_frame(&mut wr, &Frame::json(&welcome)).await?;
    let client = match &peer {
        Peer::Local => client,
        Peer::Remote { name, .. } => format!("{client} (remote: {name})"),
    };
    debug!(%client, "client connected");

    let (out, mut out_rx) = mpsc::channel::<Frame>(CLIENT_QUEUE);
    let writer = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if write_frame(&mut wr, &frame).await.is_err() {
                break;
            }
        }
    });
    let events = tokio::spawn(forward_events(hub.clone(), out.clone()));
    let mut attached: HashMap<SessionId, JoinHandle<()>> = HashMap::new();

    let result: Result<()> = async {
        while let Some(frame) = read_frame(&mut rd).await? {
            match frame {
                Frame::Input { session, data } => {
                    if let Ok(s) = hub.get(session) {
                        s.write(data);
                    }
                }
                Frame::Output { .. } => {}
                Frame::Json(d) => {
                    let (id, request) = match Frame::decode_json::<ClientMsg>(&d) {
                        Ok(ClientMsg::Request { id, request }) => (id, request),
                        Ok(_) => continue,
                        Err(e) => {
                            // A request this daemon doesn't know (newer client): answer
                            // with an error instead of hanging up.
                            let id = serde_json::from_slice::<serde_json::Value>(&d)
                                .ok()
                                .and_then(|v| v.get("id")?.as_u64());
                            let Some(id) = id else { return Err(e.into()) };
                            let result = Reply::Error { message: format!("this pastred does not support that request: {e}") };
                            out.send(Frame::json(&ServerMsg::Response { id, result })).await?;
                            continue;
                        }
                    };
                    // Only this connection knows which device it is.
                    if let Request::PushTest = request {
                        let (hub, out, peer) = (hub.clone(), out.clone(), peer.clone());
                        tokio::spawn(async move {
                            let result = match &peer {
                                Peer::Remote { id: device, .. } => match hub.remote.test_push(device).await {
                                    Ok(()) => Reply::Ok,
                                    Err(e) => Reply::Error { message: format!("{e:#}") },
                                },
                                Peer::Local => Reply::Error { message: "only from a paired device".into() },
                            };
                            let _ = out.send(Frame::json(&ServerMsg::Response { id, result })).await;
                        });
                        continue;
                    }
                    if let Request::Submit { session, text, pastes } = request {
                        let (hub, out) = (hub.clone(), out.clone());
                        tokio::spawn(async move {
                            let result = match hub.get(session) {
                                Ok(s) => {
                                    // A pasted picture: the agent reads the file before the next part.
                                    let text = (!text.is_empty()).then(|| (Bytes::from(text), Duration::from_millis(60)));
                                    let pastes = pastes.into_iter().map(|p| (Bytes::from(p), Duration::from_millis(300)));
                                    s.submit(text.into_iter().chain(pastes).collect()).await;
                                    Reply::Ok
                                }
                                Err(e) => Reply::Error { message: format!("{e:#}") },
                            };
                            let _ = out.send(Frame::json(&ServerMsg::Response { id, result })).await;
                        });
                        continue;
                    }
                    if let (Request::Preview { port }, Peer::Remote { id: device, .. }) = (&request, &peer) {
                        let (hub, out, device, port) = (hub.clone(), out.clone(), device.clone(), *port);
                        tokio::spawn(async move {
                            let result = tokio::task::spawn_blocking(move || crate::remote::Remote::preview(&hub, &device, port))
                                .await
                                .unwrap_or_else(|e| Err(anyhow::anyhow!("request failed: {e}")));
                            let result = match result {
                                Ok(url) => Reply::Preview { url },
                                Err(e) => Reply::Error { message: format!("{e:#}") },
                            };
                            let _ = out.send(Frame::json(&ServerMsg::Response { id, result })).await;
                        });
                        continue;
                    }
                    if let (Request::OpenVideo { path }, Peer::Remote { id: device, .. }) = (&request, &peer) {
                        let (hub, out, device, path) = (hub.clone(), out.clone(), device.clone(), path.clone());
                        tokio::spawn(async move {
                            let result = tokio::task::spawn_blocking(move || hub.remote.open_video(&device, &path))
                                .await
                                .unwrap_or_else(|e| Err(anyhow::anyhow!("request failed: {e}")));
                            let result = match result {
                                Ok((url, size)) => Reply::Video { url, size },
                                Err(e) => Reply::Error { message: format!("{e:#}") },
                            };
                            let _ = out.send(Frame::json(&ServerMsg::Response { id, result })).await;
                        });
                        continue;
                    }
                    if let Request::PushSubscribe { subscription } = request {
                        let result = match &peer {
                            Peer::Remote { id: device, .. } => match hub.remote.set_push(device, subscription) {
                                Ok(()) => Reply::Ok,
                                Err(e) => Reply::Error { message: format!("{e:#}") },
                            },
                            Peer::Local => Reply::Error { message: "only from a paired device".into() },
                        };
                        out.send(Frame::json(&ServerMsg::Response { id, result })).await?;
                        continue;
                    }
                    if let Err(message) = allowed(&peer, &request) {
                        out.send(Frame::json(&ServerMsg::Response { id, result: Reply::Error { message } })).await?;
                        continue;
                    }
                    let attach = match &request {
                        Request::Attach { session, redraw, .. } => Some((*session, *redraw)),
                        Request::Detach { session } => {
                            if let Some(task) = attached.remove(session) {
                                task.abort();
                            }
                            None
                        }
                        _ => None,
                    };
                    if is_slow(&request) {
                        // git can take a while: answer later, keep serving input and output.
                        let (hub, out) = (hub.clone(), out.clone());
                        tokio::spawn(async move {
                            let reply = tokio::task::spawn_blocking(move || dispatch(&hub, request))
                                .await
                                .unwrap_or_else(|e| Err(anyhow::anyhow!("request failed: {e}")))
                                .unwrap_or_else(|e| Reply::Error { message: format!("{e:#}") });
                            let _ = out.send(Frame::json(&ServerMsg::Response { id, result: reply })).await;
                        });
                        continue;
                    }
                    let reply = dispatch(&hub, request).unwrap_or_else(|e| Reply::Error { message: format!("{e:#}") });
                    let ok = !matches!(reply, Reply::Error { .. });
                    out.send(Frame::json(&ServerMsg::Response { id, result: reply })).await?;
                    // Output starts only after the reply, so the client knows the attach succeeded.
                    if let (Some((sid, redraw)), true) = (attach, ok) {
                        if let Ok(s) = hub.get(sid) {
                            // Attached again: the last output of the old one must not land in the new replay.
                            if let Some(old) = attached.remove(&sid) {
                                old.abort();
                                let _ = old.await;
                            }
                            attached.insert(sid, tokio::spawn(forward_output(s, out.clone(), redraw)));
                        }
                    }
                }
            }
        }
        Ok(())
    }
    .await;

    for task in attached.into_values() {
        task.abort();
    }
    events.abort();
    drop(out);
    let _ = writer.await;
    debug!(%client, "client disconnected");
    result
}

/// What remote devices may not do: stop the daemon, manage remote access
/// itself, pose as an agent hook, change agy's configuration, or say where the
/// app is installed (an update replaces that file).
fn allowed(peer: &Peer, request: &Request) -> Result<(), String> {
    if *peer == Peer::Local {
        return Ok(());
    }
    match request {
        Request::Shutdown
        | Request::Remote { .. }
        | Request::Hook { .. }
        | Request::AgyHooks { enable: Some(_) }
        | Request::Update { action: UpdateAction::Installation { .. } } => Err("not allowed over remote access".into()),
        _ => Ok(()),
    }
}

/// Requests that run git, answered off the connection's read loop.
fn is_slow(request: &Request) -> bool {
    match request {
        Request::Create { spec } => spec.worktree.is_some(),
        Request::RepoInfo { .. }
        | Request::ListWorktrees
        | Request::Worktree { .. }
        | Request::ListConversations { .. }
        | Request::ListDir { .. }
        | Request::SessionFolders { .. }
        | Request::GitHub { .. }
        | Request::GitHubPull { .. }
        | Request::GitHubDiff { .. }
        | Request::GitHubIssue { .. }
        | Request::GitHubAct { .. }
        | Request::GitHubSetDates { .. }
        | Request::GitHubRun { .. }
        | Request::GitHubJobLog { .. }
        | Request::GitHubRerun { .. }
        | Request::GitHubAvatars { .. }
        | Request::GitChanges { .. }
        | Request::Usage
        | Request::Remote { .. }
        | Request::Upload { .. }
        | Request::ReadFile { .. }
        | Request::ReadPicture { .. }
        | Request::ReadPdf { .. }
        | Request::GitDiff { .. }
        | Request::Transcript { .. }
        | Request::AgentCommands { .. } => true,
        _ => false,
    }
}

fn dispatch(hub: &Arc<Hub>, request: Request) -> Result<Reply> {
    Ok(match request {
        Request::ListSessions => Reply::Sessions { sessions: hub.list() },
        Request::Create { spec } => Reply::Session { session: hub.create(spec)? },
        Request::Attach { session, cols, rows, .. } => {
            let s = hub.get(session)?;
            s.resize(cols, rows)?;
            Reply::Session { session: s.info() }
        }
        Request::Detach { .. } => Reply::Ok,
        Request::Resize { session, cols, rows } => {
            hub.get(session)?.resize(cols, rows)?;
            Reply::Ok
        }
        Request::Kill { session } => {
            hub.get(session)?.kill();
            Reply::Ok
        }
        Request::Running { session } => {
            let (program, cwd) = hub.get(session)?.running();
            Reply::Running { program, cwd }
        }
        Request::Preview { port } => Reply::Preview { url: format!("http://localhost:{port}") },
        Request::Submit { .. } => bail!("submit is answered by the connection"),
        Request::Restart { session } => Reply::Session { session: hub.restart(session)? },
        Request::Remove { session } => {
            hub.remove(session)?;
            Reply::Ok
        }
        Request::Rename { session, name } => {
            hub.get(session)?.update(|i| i.name = name);
            Reply::Ok
        }
        Request::Ack { session } => {
            hub.get(session)?.update(|i| i.attention = false);
            Reply::Ok
        }
        Request::Hook { session, agent, event, payload } => {
            let s = hub.get(session)?;
            status::on_hook(&s, agent, &event, &payload);
            if agent == AgentKind::Claude && matches!(event.as_str(), "Stop" | "SessionStart") {
                let hub = hub.clone();
                tokio::task::spawn_blocking(move || {
                    // The answer's last lines may still be on their way to the transcript.
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    let id = s.info().agent_session_id;
                    let path = id.as_deref().and_then(|id| transcript::find(&hub.cfg, id));
                    let reply = path.and_then(|p| transcript::last_reply(&p));
                    s.update(|i| i.last_reply = reply);
                });
            }
            Reply::Ok
        }
        Request::ListProfiles => Reply::Profiles { profiles: profiles::load(&hub.cfg)? },
        Request::SaveProfiles { profiles } => Reply::Profiles { profiles: profiles::save(&hub.cfg, profiles)? },
        Request::RecentDirs => Reply::Dirs { dirs: recent::load(&hub.cfg) },
        Request::AgyHooks { enable } => {
            if let Some(enable) = enable {
                integrations::set_agy_hooks(&hub.cfg, enable)?;
            }
            Reply::Integration { installed: integrations::agy_hooks_installed(&hub.cfg)?, path: hub.cfg.agy_hooks.clone() }
        }
        Request::History { session } => Reply::History { events: hub.get(session)?.history() },
        Request::ListConversations { agent, cwd, limit } => {
            let mut found = conversations::list(&hub.cfg, agent, cwd.as_deref(), limit.unwrap_or(100).min(1000));
            // Point at the sessions already running them.
            let running: Vec<_> = hub.list().into_iter().filter(|s| s.status != SessionStatus::Exited).collect();
            for c in &mut found {
                c.open_in = running
                    .iter()
                    .find(|s| s.agent == c.agent && s.agent_session_id.as_deref() == Some(c.id.as_str()))
                    .map(|s| s.id);
            }
            Reply::Conversations { conversations: found }
        }
        Request::RepoInfo { path } => Reply::Repo { repo: worktrees::repo_info(&path)? },
        Request::ListWorktrees => Reply::Worktrees { worktrees: hub.list_worktrees() },
        Request::Worktree { path, action } => {
            let (worktree, message) = hub.worktree_action(&path, &action)?;
            Reply::Worktree { worktree, message }
        }
        Request::SessionFolders { session } => {
            let info = hub.get(session)?.info();
            let folders = match (info.agent, info.agent_session_id.as_deref()) {
                (AgentKind::Claude, Some(id)) => crate::agent_folders::claude(&hub.cfg, id, &hub.scratchpads),
                _ => Vec::new(),
            };
            Reply::Folders { folders }
        }
        Request::GitHub { path, page } => {
            let (repo, data) = crate::github::page(&path, page)?;
            Reply::GitHub { repo, data }
        }
        Request::GitHubPull { path, number } => Reply::GitHubPull { pull: crate::github::pull(&path, number)? },
        Request::GitHubDiff { path, number } => {
            let (files, more) = crate::github::diff(&path, number)?;
            Reply::GitHubDiff { files, more }
        }
        Request::GitHubIssue { path, number } => Reply::GitHubIssue { issue: crate::github::issue(&path, number)? },
        Request::GitHubAct { path, number, action } => {
            crate::github::act(&path, number, &action)?;
            Reply::Ok
        }
        Request::GitHubSetDates { dates } => {
            crate::github::set_dates(&dates)?;
            Reply::Ok
        }
        Request::GitHubRun { path, run_id } => Reply::GitHubRun { jobs: crate::github::jobs(&path, run_id)? },
        Request::GitHubJobLog { path, job_id } => Reply::GitHubJobLog { log: crate::github::job_log(&path, job_id)? },
        Request::GitHubRerun { path, run_id } => {
            crate::github::rerun(&path, run_id)?;
            Reply::Ok
        }
        Request::GitHubAvatars { avatars } => {
            Reply::GitHubAvatars { images: crate::avatars::images(&hub.cfg.state_dir.join("avatars"), avatars) }
        }
        Request::ListDir { path } => {
            let (entries, truncated) = files::list_dir(&path)?;
            Reply::Dir { entries, truncated }
        }
        Request::GitChanges { path } => {
            let (root, changes) = files::git_changes(&path)?;
            Reply::GitChanges { root, changes }
        }
        Request::Usage => Reply::Usage { agents: hub.usage.lock().unwrap().report(&hub.cfg) },
        Request::Shell { set } => {
            if set.is_some() {
                shell::set(&hub.cfg, set)?;
            }
            Reply::Shell { chosen: shell::chosen(&hub.cfg)?, login: shell::login(), available: shell::available() }
        }
        Request::Remote { action } => Reply::Remote { remote: crate::remote::Remote::action(hub, action)? },
        Request::PushKey => Reply::PushKey { key: hub.remote.push_key()? },
        Request::PushSubscribe { .. } | Request::PushTest | Request::OpenVideo { .. } => anyhow::bail!("only from a paired device"),
        Request::Upload { name, data } => Reply::Uploaded { path: uploads::save(&hub.cfg.state_dir, &name, &data)? },
        Request::ReadFile { path } => {
            let (text, size, truncated) = files::read_file(&path)?;
            Reply::File { text, size, truncated }
        }
        Request::ReadPicture { path } => {
            use base64ct::{Base64, Encoding};
            let (mime, bytes) = files::read_picture(&path)?;
            Reply::Picture { mime: mime.into(), data: Base64::encode_string(&bytes), size: bytes.len() as u64 }
        }
        Request::ReadPdf { path, from } => {
            use base64ct::{Base64, Encoding};
            let (bytes, size) = files::read_pdf(&path, from)?;
            Reply::Pdf { data: Base64::encode_string(&bytes), size }
        }
        Request::GitDiff { path } => {
            let (diff, truncated) = files::file_diff(&path)?;
            Reply::Diff { diff, truncated }
        }
        Request::Transcript { session, from, before } => {
            let info = hub.get(session)?.info();
            anyhow::ensure!(info.agent == AgentKind::Claude, "only claude sessions have a conversation view");
            let found = info.agent_session_id.as_deref().and_then(|id| transcript::find(&hub.cfg, id));
            match found {
                None => Reply::Transcript {
                    conversation: None,
                    items: Vec::new(),
                    next: 0,
                    reset: true,
                    earlier: false,
                    start: 0,
                    context: None,
                },
                Some(path) => {
                    let cwd = info.cwd.to_str();
                    let chunk = match before {
                        Some(before) => transcript::read_before(&path, before, cwd)?,
                        None => transcript::read(&path, from, cwd)?,
                    };
                    Reply::Transcript {
                        conversation: info.agent_session_id,
                        items: chunk.items,
                        next: chunk.next,
                        reset: chunk.reset,
                        earlier: chunk.earlier,
                        start: chunk.start,
                        context: chunk.context,
                    }
                }
            }
        }
        Request::AgentCommands { session } => {
            let info = hub.get(session)?.info();
            anyhow::ensure!(info.agent == AgentKind::Claude, "only claude sessions have commands");
            Reply::AgentCommands { commands: agent_commands::list(&hub.cfg.claude_dir, &info.cwd) }
        }
        Request::Update { action } => {
            match action {
                UpdateAction::Status => {}
                UpdateAction::Check => {
                    let hub = hub.clone();
                    tokio::spawn(async move {
                        if let Err(e) = crate::updates::check(&hub).await {
                            tracing::info!("update check failed: {e:#}");
                        }
                    });
                }
                UpdateAction::Install => {
                    let hub = hub.clone();
                    tokio::spawn(async move {
                        if let Err(e) = crate::updates::install(&hub).await {
                            tracing::warn!("update failed: {e:#}");
                        }
                    });
                }
                UpdateAction::Settings { check, auto } => crate::updates::configure(hub, check, auto, None),
                UpdateAction::Installation { installation } => {
                    crate::updates::configure(hub, None, None, Some(installation))
                }
            }
            Reply::Update { state: hub.updates.state() }
        }
        Request::Shutdown => {
            tracing::info!("shutdown requested by a client");
            // Leave time for the reply to go out.
            let hub = hub.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                hub.shutdown.notify_one();
            });
            Reply::Ok
        }
    })
}

async fn forward_events(hub: Arc<Hub>, out: mpsc::Sender<Frame>) {
    let mut rx = hub.events.subscribe();
    loop {
        let event = match rx.recv().await {
            Ok(event) => event,
            Err(RecvError::Lagged(_)) => Event::Sessions { sessions: hub.list() },
            Err(RecvError::Closed) => return,
        };
        if out.send(Frame::json(&ServerMsg::Event { event })).await.is_err() {
            return;
        }
    }
}

/// Clears the client's terminal and replays what it needs of the output (ring.rs).
async fn send_replay(s: &Session, out: &mpsc::Sender<Frame>, snapshot: Vec<u8>) -> Result<(), ()> {
    let reset = ServerMsg::Event { event: Event::OutputReset { session: s.id } };
    out.send(Frame::json(&reset)).await.map_err(drop)?;
    for chunk in snapshot.chunks(1024 * 1024) {
        let frame = Frame::Output { session: s.id, data: Bytes::copy_from_slice(chunk) };
        out.send(frame).await.map_err(drop)?;
    }
    Ok(())
}

async fn forward_output(s: Arc<Session>, out: mpsc::Sender<Frame>, redraw: bool) {
    let (snapshot, mut rx) = s.subscribe();
    if send_replay(&s, &out, snapshot).await.is_err() {
        return;
    }
    if redraw {
        s.nudge_redraw();
    }
    loop {
        let mut lagged = false;
        let mut buf = match rx.recv().await {
            Ok(first) => BytesMut::from(&first[..]),
            Err(RecvError::Lagged(_)) => {
                lagged = true;
                BytesMut::new()
            }
            Err(RecvError::Closed) => return,
        };
        while !lagged && buf.len() < MAX_COALESCE {
            match rx.try_recv() {
                Ok(chunk) => buf.extend_from_slice(&chunk),
                Err(TryRecvError::Lagged(_)) => lagged = true,
                Err(_) => break,
            }
        }
        if lagged {
            // This client fell behind: start over from a fresh snapshot.
            let (snapshot, fresh) = s.subscribe();
            rx = fresh;
            if send_replay(&s, &out, snapshot).await.is_err() {
                return;
            }
            if redraw {
                s.nudge_redraw();
            }
            continue;
        }
        if out.send(Frame::Output { session: s.id, data: buf.freeze() }).await.is_err() {
            return;
        }
    }
}

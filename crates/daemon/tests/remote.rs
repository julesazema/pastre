//! Remote access end to end: a real daemon, pairing over HTTP, protocol frames over WebSocket.

use pastre_protocol::{
    client::Client, AgentKind, ClientMsg, Event, Frame, LaunchSpec, RemoteAction, RemoteStatus, Reply, Request, ServerMsg,
    PROTOCOL_VERSION,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::{net::TcpStream, sync::oneshot};
use tokio_tungstenite::{tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct TestDaemon {
    dir: tempfile::TempDir,
    socket: PathBuf,
    stop: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<anyhow::Result<()>>,
}

impl TestDaemon {
    async fn start_in(dir: tempfile::TempDir) -> Self {
        let deadline = Instant::now() + Duration::from_secs(5);
        'start: loop {
            let cfg = pastred::Config::in_dir(dir.path(), "/nonexistent/pastre".into());
            let socket = cfg.socket.clone();
            let (stop, stopped) = oneshot::channel::<()>();
            let mut task = tokio::spawn(pastred::run(cfg, async {
                let _ = stopped.await;
            }));
            while !socket.exists() {
                if task.is_finished() {
                    let result = (&mut task).await;
                    // Tests share one process: a session another test is starting holds a
                    // copy of the lock between fork and exec. Not a thing between real daemons.
                    if matches!(&result, Ok(Err(e)) if e.to_string().contains("already running"))
                        && Instant::now() < deadline
                    {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue 'start;
                    }
                    panic!("daemon did not start: {result:?}");
                }
                assert!(Instant::now() < deadline, "daemon did not start");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            return Self { dir, socket, stop: Some(stop), task };
        }
    }

    async fn local(&self) -> Client {
        Client::connect(&self.socket, "test").await.unwrap().0
    }

    async fn stop(mut self) -> tempfile::TempDir {
        self.stop.take().unwrap().send(()).unwrap();
        self.task.await.unwrap().unwrap();
        self.dir
    }
}

async fn remote(client: &Client, action: RemoteAction) -> RemoteStatus {
    match client.request(Request::Remote { action }).await.unwrap() {
        Reply::Remote { remote } => remote,
        other => panic!("unexpected reply {other:?}"),
    }
}

/// POST /api/pair: the token, or the HTTP status.
async fn pair(port: u16, code: &str) -> Result<String, u16> {
    let url = format!("http://127.0.0.1:{port}/api/pair");
    let code = code.to_string();
    tokio::task::spawn_blocking(move || match ureq::post(&url).send_json(json!({ "code": code, "name": "Test phone" })) {
        Ok(mut resp) => Ok(resp.body_mut().read_json::<Value>().unwrap()["token"].as_str().unwrap().to_string()),
        Err(ureq::Error::StatusCode(status)) => Err(status),
        Err(e) => panic!("pair request failed: {e}"),
    })
    .await
    .unwrap()
}

/// A WebSocket that sent `token`; returns it with the server's first message.
async fn ws_with(port: u16, token: &str) -> (Ws, Message) {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/ws")).await.unwrap();
    ws.send(Message::Text(json!({ "token": token }).to_string().into())).await.unwrap();
    let first = next(&mut ws).await;
    (ws, first)
}

async fn next(ws: &mut Ws) -> Message {
    tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("no message from the server")
        .expect("connection ended")
        .unwrap_or_else(|e| Message::Text(format!("error: {e}").into()))
}

fn close_code(msg: &Message) -> Option<u16> {
    match msg {
        Message::Close(Some(frame)) => Some(frame.code.into()),
        _ => None,
    }
}

async fn send(ws: &mut Ws, msg: &ClientMsg) {
    ws.send(Message::Binary(Frame::json(msg).encode_body().into())).await.unwrap();
}

/// The next JSON message from the daemon (terminal output is skipped).
async fn recv(ws: &mut Ws) -> ServerMsg {
    loop {
        match next(ws).await {
            Message::Binary(body) => {
                if let Frame::Json(d) = Frame::decode_body(body).unwrap() {
                    return Frame::decode_json(&d).unwrap();
                }
            }
            other => panic!("unexpected message {other:?}"),
        }
    }
}

async fn request(ws: &mut Ws, id: u64, request: Request) -> Reply {
    send(ws, &ClientMsg::Request { id, request }).await;
    loop {
        if let ServerMsg::Response { id: got, result } = recv(ws).await {
            if got == id {
                return result;
            }
        }
    }
}

#[tokio::test]
async fn pairing_then_protocol_over_websocket() {
    let daemon = TestDaemon::start_in(tempfile::tempdir().unwrap()).await;
    let local = daemon.local().await;

    let off = remote(&local, RemoteAction::Status).await;
    assert!(!off.enabled && off.devices.is_empty() && off.pairing.is_none());

    let on = remote(&local, RemoteAction::Enable { port: Some(0) }).await;
    assert!(on.enabled && on.error.is_none());
    let port = on.port;
    assert_ne!(port, 0);

    // What the Windows app asks before showing the page.
    let (status, _, about) = get(port, "/api/about", None).await;
    let about: serde_json::Value = serde_json::from_slice(&about).unwrap();
    assert_eq!((status, &about["app"], &about["version"]), (200, &"pastre".into(), &env!("CARGO_PKG_VERSION").into()));

    // No code yet, then a wrong one; the right one works once.
    assert_eq!(pair(port, "AAAA-AAAA").await, Err(403));
    let code = remote(&local, RemoteAction::Pair).await.pairing.unwrap().code;
    assert_eq!(code.len(), 9);
    assert_eq!(pair(port, "WRONG-CODE").await, Err(403));
    let token = pair(port, &code.to_lowercase().replace('-', " ")).await.unwrap();
    assert_eq!(pair(port, &code).await, Err(403), "a code works once");

    let status = remote(&local, RemoteAction::Status).await;
    assert_eq!(status.devices.len(), 1);
    assert_eq!(status.devices[0].name, "Test phone");
    assert!(status.pairing.is_none());
    // Only the token's hash is stored.
    let saved = std::fs::read_to_string(daemon.dir.path().join("state/remote.json")).unwrap();
    assert!(!saved.contains(&token));

    // A wrong token is turned away.
    let (_, first) = ws_with(port, "not-a-token").await;
    assert_eq!(close_code(&first), Some(4401));

    // The right one speaks the protocol, as on the Unix socket.
    let (mut ws, first) = ws_with(port, &token).await;
    assert!(matches!(first, Message::Text(ref t) if t.contains("\"ok\":true")), "{first:?}");
    send(&mut ws, &ClientMsg::Hello { protocol: PROTOCOL_VERSION, client: "phone".into() }).await;
    assert!(matches!(recv(&mut ws).await, ServerMsg::Welcome { .. }));
    assert!(matches!(request(&mut ws, 1, Request::ListSessions).await, Reply::Sessions { .. }));

    // What remote devices may not do.
    for (id, forbidden) in [
        (2, Request::Shutdown),
        (3, Request::Remote { action: RemoteAction::Pair }),
        (4, Request::AgyHooks { enable: Some(true) }),
    ] {
        let reply = request(&mut ws, id, forbidden).await;
        assert!(matches!(reply, Reply::Error { ref message } if message.contains("not allowed")), "{reply:?}");
    }
    assert!(matches!(request(&mut ws, 5, Request::ListSessions).await, Reply::Sessions { .. }), "still connected");
    assert_eq!(remote(&local, RemoteAction::Status).await.devices[0].connections, 1);

    // Revoking closes its connection and its token stops working.
    let device = status.devices[0].id.clone();
    let after = remote(&local, RemoteAction::Revoke { device }).await;
    assert!(after.devices.is_empty());
    let closed = loop {
        match next(&mut ws).await {
            Message::Binary(_) => continue,
            other => break other,
        }
    };
    assert_eq!(close_code(&closed), Some(4403));
    let (_, first) = ws_with(port, &token).await;
    assert_eq!(close_code(&first), Some(4401));

    daemon.stop().await;
}

#[tokio::test]
async fn remote_access_survives_a_restart_and_turns_off() {
    let daemon = TestDaemon::start_in(tempfile::tempdir().unwrap()).await;
    let local = daemon.local().await;
    // A free port, kept for the restart.
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert_eq!(remote(&local, RemoteAction::Enable { port: Some(port) }).await.port, port);
    let code = remote(&local, RemoteAction::Pair).await.pairing.unwrap().code;
    let token = pair(port, &code).await.unwrap();
    drop(local);

    // Back after a restart: still listening, the device still paired.
    let daemon = TestDaemon::start_in(daemon.stop().await).await;
    let local = daemon.local().await;
    let status = remote(&local, RemoteAction::Status).await;
    assert!(status.enabled && status.error.is_none());
    assert_eq!(status.devices.len(), 1);
    let (mut ws, first) = ws_with(port, &token).await;
    assert!(matches!(first, Message::Text(_)), "{first:?}");

    // Turning it off closes connections and the port.
    let off = remote(&local, RemoteAction::Disable).await;
    assert!(!off.enabled);
    let closed = next(&mut ws).await;
    assert_eq!(close_code(&closed), Some(4403));
    let deadline = Instant::now() + Duration::from_secs(5);
    while TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
        assert!(Instant::now() < deadline, "port still open");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // A port already taken is reported, not fatal.
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let busy = taken.local_addr().unwrap().port();
    let status = remote(&local, RemoteAction::Enable { port: Some(busy) }).await;
    assert!(status.enabled);
    assert!(status.error.as_deref().is_some_and(|e| e.contains(&busy.to_string())), "{status:?}");

    daemon.stop().await;
}

#[tokio::test]
async fn notifications_reach_subscribed_devices() {
    use base64ct::{Base64UrlUnpadded, Encoding as _};
    use web_push_native::p256::{elliptic_curve::Generate as _, SecretKey};

    // A push service of our own: it hands over what it gets.
    let (got_tx, mut got) = tokio::sync::mpsc::unbounded_channel::<(axum::http::HeaderMap, Vec<u8>)>();
    let app = axum::Router::new().route(
        "/push/{id}",
        axum::routing::post(move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
            let got_tx = got_tx.clone();
            async move {
                let _ = got_tx.send((headers, body.to_vec()));
                axum::http::StatusCode::CREATED
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let push_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let daemon = TestDaemon::start_in(tempfile::tempdir().unwrap()).await;
    let local = daemon.local().await;
    let port = remote(&local, RemoteAction::Enable { port: Some(0) }).await.port;
    let code = remote(&local, RemoteAction::Pair).await.pairing.unwrap().code;
    let token = pair(port, &code).await.unwrap();
    let (mut ws, _) = ws_with(port, &token).await;
    send(&mut ws, &ClientMsg::Hello { protocol: PROTOCOL_VERSION, client: "phone".into() }).await;
    assert!(matches!(recv(&mut ws).await, ServerMsg::Welcome { .. }));

    // The browser side: the daemon's key, then a subscription with keys of our own.
    let Reply::PushKey { key } = request(&mut ws, 1, Request::PushKey).await else { panic!("no push key") };
    assert_eq!(Base64UrlUnpadded::decode_vec(&key).unwrap().len(), 65);
    let ua = SecretKey::generate();
    let auth = [9u8; 16];
    let subscription = json!({
        "endpoint": format!("http://127.0.0.1:{push_port}/push/phone"),
        "expirationTime": null,
        "keys": {
            "p256dh": Base64UrlUnpadded::encode_string(&ua.public_key().to_sec1_bytes()),
            "auth": Base64UrlUnpadded::encode_string(&auth),
        },
    })
    .to_string();
    let bad = request(&mut ws, 2, Request::PushSubscribe { subscription: Some("{}".into()) }).await;
    assert!(matches!(bad, Reply::Error { .. }), "{bad:?}");
    let ok = request(&mut ws, 3, Request::PushSubscribe { subscription: Some(subscription) }).await;
    assert!(matches!(ok, Reply::Ok), "{ok:?}");
    assert!(remote(&local, RemoteAction::Status).await.devices[0].push);
    // This computer's own clients have no subscription to give.
    let from_local = local.request(Request::PushSubscribe { subscription: None }).await;
    assert!(matches!(from_local, Err(_) | Ok(Reply::Error { .. })), "{from_local:?}");

    // A session that fails is worth a notification.
    let mut spec = pastre_protocol::LaunchSpec::new(pastre_protocol::AgentKind::Custom, daemon.dir.path());
    spec.command = vec!["sh".into(), "-c".into(), "sleep 0.3; exit 3".into()];
    spec.name = Some("failing job".into());
    local.request(Request::Create { spec }).await.unwrap();

    let (headers, body) = tokio::time::timeout(Duration::from_secs(10), got.recv()).await.expect("no push").unwrap();
    assert!(headers["authorization"].to_str().unwrap().starts_with("vapid t="));
    assert!(headers["authorization"].to_str().unwrap().contains(&format!("k={key}")));
    assert_eq!(headers["urgency"], "high");
    let plain = web_push_native::decrypt(body, &ua, &auth).unwrap();
    let message: Value = serde_json::from_slice(&plain).unwrap();
    assert_eq!(message["title"], "failing job");
    assert_eq!(message["kind"], "crashed");
    assert_eq!(message["body"], "Exited with code 3");

    // Turned off: nothing more is sent.
    assert!(matches!(request(&mut ws, 4, Request::PushSubscribe { subscription: None }).await, Reply::Ok));
    assert!(!remote(&local, RemoteAction::Status).await.devices[0].push);
    daemon.stop().await;
}

/// Output in several big frames, and a phone that talks while they come: whichever way
/// its messages fall, nothing is lost and the connection holds.
#[tokio::test(flavor = "multi_thread")]
async fn a_phone_can_talk_while_a_long_replay_comes() {
    let daemon = TestDaemon::start_in(tempfile::tempdir().unwrap()).await;
    let local = daemon.local().await;
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    remote(&local, RemoteAction::Enable { port: Some(port) }).await;
    let code = remote(&local, RemoteAction::Pair).await.pairing.unwrap().code;
    let token = pair(port, &code).await.unwrap();

    // Few lines, but long ones: replayed whole, about 3 MB.
    let script = "awk 'BEGIN{for(i=0;i<3000;i++) printf \"%01000d\\n\", i}'; printf THE-END; sleep 60";
    let mut spec = LaunchSpec::new(AgentKind::Custom, daemon.dir.path());
    spec.command = vec!["sh".into(), "-c".into(), script.into()];
    let Reply::Session { session } = local.request(Request::Create { spec }).await.unwrap() else { panic!("no session") };
    tokio::time::sleep(Duration::from_secs(1)).await;

    let (mut ws, _) = ws_with(port, &token).await;
    send(&mut ws, &ClientMsg::Hello { protocol: PROTOCOL_VERSION, client: "phone".into() }).await;
    assert!(matches!(recv(&mut ws).await, ServerMsg::Welcome { .. }));
    let (mut tx, mut rx) = ws.split();
    const ASKED: u64 = 400;
    // Attached again as often: the replay cut short leaves nothing in the next one.
    const EACH: u64 = 4;
    let talk = tokio::spawn(async move {
        for id in 1..=ASKED {
            let request = match id % EACH {
                1 => Request::Attach { session: session.id, cols: 80, rows: 24, redraw: false },
                _ => Request::ListSessions,
            };
            let body = Frame::json(&ClientMsg::Request { id, request }).encode_body();
            tx.send(Message::Binary(body.into())).await.unwrap();
            if id % EACH == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        tx
    });
    let mut whole: Vec<u8> = (0..3000).flat_map(|i| format!("{i:01000}\r\n").into_bytes()).collect();
    whole.extend_from_slice(b"THE-END");
    let (mut answers, mut last) = (0, Vec::new());
    while answers < ASKED || !last.ends_with(b"THE-END") {
        let msg = tokio::time::timeout(Duration::from_secs(10), rx.next()).await.expect("the connection went quiet");
        let Some(Ok(Message::Binary(body))) = msg else { panic!("connection lost after {answers} answers: {msg:?}") };
        match Frame::decode_body(body).unwrap() {
            Frame::Json(d) => match Frame::decode_json(&d).unwrap() {
                ServerMsg::Response { .. } => answers += 1,
                ServerMsg::Event { event: Event::OutputReset { .. } } => last.clear(),
                _ => {}
            },
            Frame::Output { data, .. } => {
                let at = last.len();
                last.extend_from_slice(&data);
                assert!(whole.get(at..last.len()) == Some(&data[..]), "not what follows at {at}: {} bytes", data.len());
            }
            Frame::Input { .. } => panic!("input from the daemon"),
        }
    }
    assert_eq!(last.len(), whole.len());
    let _tx = talk.await.unwrap();
    daemon.stop().await;
}

/// GET `path` (with a `Range`): the status, its Content-Range and the body.
async fn get(port: u16, path: &str, range: Option<&str>) -> (u16, Option<String>, Vec<u8>) {
    let mut request = reqwest::Client::new().get(format!("http://127.0.0.1:{port}{path}"));
    if let Some(range) = range {
        request = request.header("range", range);
    }
    let response = request.send().await.unwrap();
    let content_range = response.headers().get("content-range").map(|v| v.to_str().unwrap().to_string());
    (response.status().as_u16(), content_range, response.bytes().await.unwrap().to_vec())
}

#[tokio::test]
async fn a_paired_device_plays_a_video_by_ranges() {
    let daemon = TestDaemon::start_in(tempfile::tempdir().unwrap()).await;
    let local = daemon.local().await;
    let port = remote(&local, RemoteAction::Enable { port: Some(0) }).await.port;
    let code = remote(&local, RemoteAction::Pair).await.pairing.unwrap().code;
    let token = pair(port, &code).await.unwrap();
    let (mut ws, _) = ws_with(port, &token).await;
    send(&mut ws, &ClientMsg::Hello { protocol: PROTOCOL_VERSION, client: "phone".into() }).await;
    assert!(matches!(recv(&mut ws).await, ServerMsg::Welcome { .. }));

    let mut content = b"\0\0\0\x20ftypisom".to_vec();
    content.extend((0..700_000u32).map(|i| i as u8));
    let path = daemon.dir.path().join("a.mp4");
    std::fs::write(&path, &content).unwrap();
    let total = content.len();

    let open = Request::OpenVideo { path: path.clone() };
    let Reply::Video { url, size } = request(&mut ws, 1, open).await else { panic!("no video") };
    assert_eq!(size as usize, total);
    let part = get(port, &url, Some("bytes=0-1")).await;
    assert_eq!(part, (206, Some(format!("bytes 0-1/{total}")), content[..2].to_vec()));
    let end = get(port, &url, Some("bytes=300000-")).await;
    assert_eq!(end, (206, Some(format!("bytes 300000-{}/{total}", total - 1)), content[300_000..].to_vec()));
    assert_eq!(get(port, &url, None).await, (200, None, content));
    let outside = get(port, &url, Some("bytes=9999999-")).await;
    assert_eq!((outside.0, outside.1), (416, Some(format!("bytes */{total}"))));

    // Only what was asked for, and only videos.
    assert_eq!(get(port, "/video/0000", None).await.0, 404);
    std::fs::write(daemon.dir.path().join("b.mp4"), "text").unwrap();
    let text = request(&mut ws, 2, Request::OpenVideo { path: daemon.dir.path().join("b.mp4") }).await;
    assert!(matches!(text, Reply::Error { ref message } if message.contains("not a video")), "{text:?}");

    // Revoked: its videos stop too.
    let device = remote(&local, RemoteAction::Status).await.devices[0].id.clone();
    remote(&local, RemoteAction::Revoke { device }).await;
    assert_eq!(get(port, &url, Some("bytes=0-1")).await.0, 404);
    daemon.stop().await;
}

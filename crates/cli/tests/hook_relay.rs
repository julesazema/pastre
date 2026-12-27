//! Runs the real `pastre hook` binary the way an agent's hook config does.

use pastre_protocol::{client::Client, AgentKind, LaunchSpec, Request, SessionStatus};
use std::{
    io::Write,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

fn run_hook(socket: &std::path::Path, session: Option<&str>, event: &str, stdin: &str) -> std::process::Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_pastre"));
    cmd.args(["hook", "claude", event])
        .env("PASTRE_SOCKET", socket)
        .env_remove("PASTRE_SESSION_ID")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(id) = session {
        cmd.env("PASTRE_SESSION_ID", id);
    }
    let mut child = cmd.spawn().unwrap();
    // With nothing to relay, the hook may be gone before it is written to.
    if let Err(e) = child.stdin.take().unwrap().write_all(stdin.as_bytes()) {
        assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe, "{e}");
    }
    child.wait_with_output().unwrap()
}

fn assert_silent_success(out: &std::process::Output) {
    assert!(out.status.success(), "status {:?}", out.status);
    assert!(out.stdout.is_empty(), "stdout: {}", String::from_utf8_lossy(&out.stdout));
    assert!(out.stderr.is_empty(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
}

#[tokio::test(flavor = "multi_thread")]
async fn hook_binary_updates_status_silently() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = pastred::Config::in_dir(dir.path(), env!("CARGO_BIN_EXE_pastre").into());
    let socket = cfg.socket.clone();
    tokio::spawn(pastred::run(cfg, std::future::pending()));
    let deadline = Instant::now() + Duration::from_secs(5);
    while !socket.exists() {
        assert!(Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let (client, _rx) = Client::connect(&socket, "test").await.unwrap();
    let mut spec = LaunchSpec::new(AgentKind::Custom, dir.path());
    spec.command = vec!["sleep".into(), "30".into()];
    let s = client.create(spec).await.unwrap();
    let id = s.id.to_string();

    let payload = r#"{"session_id":"conv-1","hook_event_name":"SessionStart","tool_response":"huge"}"#;
    let out = tokio::task::spawn_blocking({
        let (socket, id) = (socket.clone(), id.clone());
        move || run_hook(&socket, Some(&id), "SessionStart", payload)
    })
    .await
    .unwrap();
    assert_silent_success(&out);
    let out = tokio::task::spawn_blocking({
        let (socket, id) = (socket.clone(), id.clone());
        move || run_hook(&socket, Some(&id), "Stop", "{}")
    })
    .await
    .unwrap();
    assert_silent_success(&out);

    let info = client.list().await.unwrap().remove(0);
    assert_eq!(info.agent_session_id.as_deref(), Some("conv-1"));
    assert_eq!(info.status, SessionStatus::Idle);
    assert!(info.attention);

    // A turn: the prompt and the tool in use are summarized by the relay.
    let cwd = dir.path().to_string_lossy().into_owned();
    let hooks = [
        ("UserPromptSubmit", r#"{"prompt":"Run the tests\nthen fix them"}"#.to_string()),
        // Written files are kept for the files panel (relative paths resolved); reads are not.
        (
            "PostToolUse",
            format!(r#"{{"tool_name":"Write","cwd":"{cwd}","tool_input":{{"file_path":"notes/b.md","content":"secret"}}}}"#),
        ),
        ("PostToolUse", format!(r#"{{"tool_name":"Read","cwd":"{cwd}","tool_input":{{"file_path":"{cwd}/c.rs"}}}}"#)),
        (
            "PreToolUse",
            format!(r#"{{"tool_name":"Edit","cwd":"{cwd}","tool_input":{{"file_path":"{cwd}/src/a.rs","old_string":"secret"}}}}"#),
        ),
    ];
    for (event, payload) in hooks {
        let out = tokio::task::spawn_blocking({
            let (socket, id) = (socket.clone(), id.clone());
            move || run_hook(&socket, Some(&id), event, &payload)
        })
        .await
        .unwrap();
        assert_silent_success(&out);
    }
    let info = client.list().await.unwrap().remove(0);
    assert_eq!(info.status, SessionStatus::Working);
    assert_eq!(info.last_prompt.as_deref(), Some("Run the tests…"));
    assert_eq!(info.activity.as_deref(), Some("Edit: src/a.rs"));
    assert_eq!(info.touched_files, [std::path::PathBuf::from(format!("{cwd}/notes/b.md"))]);
    assert!(info.turn_started_ms.is_some());
    let history = match client.request(Request::History { session: s.id }).await.unwrap() {
        pastre_protocol::Reply::History { events } => events,
        other => panic!("unexpected {other:?}"),
    };
    let texts: Vec<_> = history.iter().map(|e| e.text.as_str()).collect();
    assert!(texts.contains(&"Edit: src/a.rs") && texts.contains(&"Run the tests…"), "{texts:?}");
    assert!(!format!("{history:?}").contains("secret"), "tool inputs stay out of the daemon");

    // /clear: claude starts a new conversation in the same process.
    let out = tokio::task::spawn_blocking({
        let (socket, id) = (socket.clone(), id.clone());
        move || run_hook(&socket, Some(&id), "SessionStart", r#"{"session_id":"conv-2","source":"clear"}"#)
    })
    .await
    .unwrap();
    assert_silent_success(&out);
    let info = client.list().await.unwrap().remove(0);
    assert_eq!(info.agent_session_id.as_deref(), Some("conv-2"), "resume must reopen the new conversation");
    assert_eq!(info.status, SessionStatus::Idle);
    assert!(info.last_prompt.is_none() && info.activity.is_none() && info.turn_started_ms.is_none());
    let history = match client.request(Request::History { session: s.id }).await.unwrap() {
        pastre_protocol::Reply::History { events } => events,
        other => panic!("unexpected {other:?}"),
    };
    assert!(history.last().unwrap().text.contains("/clear"), "{history:?}");
    client.request(Request::Kill { session: s.id }).await.unwrap();
}

#[test]
fn hook_outside_pastre_or_without_daemon_is_a_silent_noop() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nobody-here.sock");
    assert_silent_success(&run_hook(&missing, None, "Stop", "{}"));
    let id = uuid_like();
    assert_silent_success(&run_hook(&missing, Some(&id), "Stop", "not json"));
}

fn uuid_like() -> String {
    "6f1c2a4e-0000-4000-8000-000000000000".into()
}

/// A daemon speaking another protocol version rejects the hello with an error reply;
/// the client must report that as a version problem (it drives the upgrade path).
#[tokio::test]
async fn version_mismatch_is_reported_as_protocol_error() {
    use pastre_protocol::{
        client::ClientError,
        frame::{read_frame, write_frame},
        Frame, Reply, ServerMsg,
    };
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("old.sock");
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let _hello = read_frame(&mut stream).await.unwrap();
        let reject = ServerMsg::Response { id: 0, result: Reply::Error { message: "pastred speaks protocol v1".into() } };
        write_frame(&mut stream, &Frame::json(&reject)).await.unwrap();
    });
    match Client::connect(&socket, "test").await {
        Err(ClientError::Protocol(m)) => assert!(m.contains("v1")),
        Err(other) => panic!("expected a protocol error, got {other}"),
        Ok(_) => panic!("expected a protocol error, got a connection"),
    }
}

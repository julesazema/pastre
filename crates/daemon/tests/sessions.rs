//! End-to-end tests: a real daemon on a temp socket, real PTYs, protocol clients.

use pastre_protocol::{
    client::{Client, Incoming},
    AgentKind, Event, LaunchSpec, Reply, Request, SessionId, SessionInfo, SessionStatus,
};
use bytes::Bytes;
use serde_json::json;
use std::{
    collections::HashMap,
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

struct TestDaemon {
    dir: tempfile::TempDir,
    socket: PathBuf,
    stop: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<anyhow::Result<()>>,
}

impl TestDaemon {
    async fn start() -> Self {
        Self::start_in(tempfile::tempdir().unwrap()).await
    }

    /// A daemon on `dir`, which may hold a previous daemon's state.
    async fn start_in(dir: tempfile::TempDir) -> Self {
        let cfg = pastred::Config::in_dir(dir.path(), "/nonexistent/pastre".into());
        let socket = cfg.socket.clone();
        let (stop, stopped) = oneshot::channel::<()>();
        let task = tokio::spawn(pastred::run(cfg, async {
            let _ = stopped.await;
        }));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !socket.exists() {
            if task.is_finished() {
                panic!("daemon did not start: {:?}", task.await);
            }
            assert!(Instant::now() < deadline, "daemon did not start");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Self { dir, socket, stop: Some(stop), task }
    }

    async fn connect(&self) -> (Client, Watcher) {
        let (client, rx) = Client::connect(&self.socket, "test").await.unwrap();
        (client, Watcher { rx, out: HashMap::new(), infos: HashMap::new() })
    }

    async fn stop(self) {
        self.stop_keeping_state().await;
    }

    /// Stops the daemon and hands back its folder, to start another on it.
    async fn stop_keeping_state(mut self) -> tempfile::TempDir {
        self.stop.take().unwrap().send(()).unwrap();
        self.task.await.unwrap().unwrap();
        self.dir
    }
}

/// Collects what a client receives and waits for conditions on it.
struct Watcher {
    rx: mpsc::Receiver<Incoming>,
    out: HashMap<SessionId, Vec<u8>>,
    infos: HashMap<SessionId, SessionInfo>,
}

impl Watcher {
    fn text(&self, id: SessionId) -> String {
        String::from_utf8_lossy(self.out.get(&id).map(Vec::as_slice).unwrap_or_default()).into_owned()
    }

    async fn until(&mut self, what: &str, timeout: Duration, mut done: impl FnMut(&Watcher) -> bool) {
        let deadline = tokio::time::Instant::now() + timeout;
        while !done(self) {
            match tokio::time::timeout_at(deadline, self.rx.recv()).await {
                Ok(Some(Incoming::Output { session, data })) => {
                    self.out.entry(session).or_default().extend_from_slice(&data)
                }
                Ok(Some(Incoming::Event(Event::OutputReset { session }))) => {
                    self.out.insert(session, Vec::new());
                }
                Ok(Some(Incoming::Event(Event::SessionUpdated { session }))) => {
                    self.infos.insert(session.id, session);
                }
                Ok(Some(Incoming::Event(_))) => {}
                Ok(None) => panic!("connection closed while waiting for {what}"),
                Err(_) => panic!("timed out waiting for {what}; infos: {:#?}", self.infos),
            }
        }
    }

    async fn until_output(&mut self, id: SessionId, needle: &str) {
        self.until(needle, Duration::from_secs(10), |w| w.text(id).contains(needle)).await
    }

    async fn until_info(&mut self, what: &str, id: SessionId, pred: impl Fn(&SessionInfo) -> bool) -> SessionInfo {
        self.until(what, Duration::from_secs(10), |w| w.infos.get(&id).is_some_and(&pred)).await;
        self.infos[&id].clone()
    }
}

fn shell(dir: &std::path::Path, script: &str) -> LaunchSpec {
    let mut spec = LaunchSpec::new(AgentKind::Custom, dir);
    spec.command = vec!["sh".into(), "-c".into(), script.into()];
    spec
}

#[tokio::test]
async fn runs_command_relays_input_and_reports_exit() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "echo ready; read x; echo got:$x; exit 3")).await.unwrap();
    // Output may already have marked it working by the time the reply is built.
    assert!(matches!(s.status, SessionStatus::Starting | SessionStatus::Working), "{:?}", s.status);
    client.attach(s.id, 80, 24, false).await.unwrap();
    w.until_output(s.id, "ready").await;
    client.send_input(s.id, Bytes::from_static(b"hello\r")).await.unwrap();
    w.until_output(s.id, "got:hello").await;
    let info = w.until_info("exit", s.id, |i| i.status == SessionStatus::Exited).await;
    assert_eq!(info.exit_code, Some(3));
    d.stop().await;
}

#[tokio::test]
async fn second_client_gets_scrollback_replay() {
    let d = TestDaemon::start().await;
    let (a, mut wa) = d.connect().await;
    let s = a.create(shell(d.dir.path(), "echo first-line; sleep 30")).await.unwrap();
    a.attach(s.id, 80, 24, false).await.unwrap();
    wa.until_output(s.id, "first-line").await;

    let (b, mut wb) = d.connect().await;
    b.attach(s.id, 100, 30, true).await.unwrap();
    wb.until_output(s.id, "first-line").await;
    assert_eq!(b.list().await.unwrap()[0].cols, 100, "attach resizes the pty");
    a.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn kill_terminates_the_whole_process_group() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "sleep 100 & sleep 100; wait")).await.unwrap();
    let pid = s.pid.unwrap() as libc::pid_t;
    tokio::time::sleep(Duration::from_millis(200)).await;
    client.request(Request::Kill { session: s.id }).await.unwrap();
    w.until_info("exit after kill", s.id, |i| i.status == SessionStatus::Exited).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    // SAFETY: signal 0 only checks existence.
    assert_ne!(unsafe { libc::killpg(pid, 0) }, 0, "background child survived the kill");
    d.stop().await;
}

#[tokio::test]
async fn hooks_drive_status_and_attention() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "sleep 30")).await.unwrap();
    let hook = |event: &str, payload: serde_json::Value| Request::Hook {
        session: s.id,
        agent: AgentKind::Claude,
        event: event.into(),
        payload,
    };

    client.request(hook("SessionStart", json!({"session_id": "abc"}))).await.unwrap();
    let i = w.until_info("idle", s.id, |i| i.status == SessionStatus::Idle).await;
    assert_eq!(i.agent_session_id.as_deref(), Some("abc"));

    client.request(hook("UserPromptSubmit", json!({}))).await.unwrap();
    w.until_info("working", s.id, |i| i.status == SessionStatus::Working).await;

    client.request(hook("Notification", json!({"message": "Claude needs permission"}))).await.unwrap();
    let i = w.until_info("waiting", s.id, |i| i.status == SessionStatus::Waiting).await;
    assert!(i.attention);
    assert_eq!(i.detail.as_deref(), Some("Claude needs permission"));

    client.request(hook("PostToolUse", json!({}))).await.unwrap();
    let i = w.until_info("working again", s.id, |i| i.status == SessionStatus::Working).await;
    assert!(!i.attention);

    client.request(hook("Stop", json!({}))).await.unwrap();
    let i = w.until_info("stopped", s.id, |i| i.status == SessionStatus::Idle).await;
    assert!(i.attention);

    client.request(Request::Ack { session: s.id }).await.unwrap();
    w.until_info("acked", s.id, |i| !i.attention).await;
    client.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn heuristic_status_for_unhooked_sessions() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "read x; for i in 1 2 3; do echo tick$i; sleep 0.2; done; sleep 30")).await.unwrap();
    client.attach(s.id, 80, 24, false).await.unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await; // let the echo window pass after typing
    client.send_input(s.id, Bytes::from_static(b"go\r")).await.unwrap();
    w.until_info("working", s.id, |i| i.status == SessionStatus::Working).await;
    let i = w.until_info("idle after quiet", s.id, |i| i.status == SessionStatus::Idle).await;
    assert!(i.attention, "a turn the user started should ask for attention");
    client.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn stalled_client_never_blocks_the_session() {
    let d = TestDaemon::start().await;
    // This client attaches and then never reads anything.
    let (stalled, _stalled_rx) = Client::connect(&d.socket, "stalled").await.unwrap();
    let (client, mut w) = d.connect().await;
    let script = "yes 0123456789abcdefghijklmnopqrstuvwxyz | head -c 30000000; echo; echo ALL-DONE";
    let s = client.create(shell(d.dir.path(), script)).await.unwrap();
    stalled.attach(s.id, 80, 24, false).await.unwrap();
    client.attach(s.id, 80, 24, false).await.unwrap();
    w.until("flood to finish", Duration::from_secs(60), |w| {
        w.infos.get(&s.id).is_some_and(|i| i.status == SessionStatus::Exited)
    })
    .await;
    w.until_output(s.id, "ALL-DONE").await;
    // The daemon is still responsive.
    assert_eq!(client.list().await.unwrap().len(), 1);
    d.stop().await;
}

#[tokio::test]
async fn remove_only_after_exit_and_errors_are_reported() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "sleep 30")).await.unwrap();
    let err = client.request(Request::Remove { session: s.id }).await.unwrap_err();
    assert!(err.to_string().contains("still running"), "{err}");

    client.request(Request::Kill { session: s.id }).await.unwrap();
    w.until_info("exit", s.id, |i| i.status == SessionStatus::Exited).await;
    assert_eq!(client.request(Request::Remove { session: s.id }).await.unwrap(), Reply::Ok);
    assert!(client.list().await.unwrap().is_empty());

    let mut bad_dir = LaunchSpec::new(AgentKind::Custom, "/definitely/not/here");
    bad_dir.command = vec!["true".into()];
    assert!(client.create(bad_dir).await.unwrap_err().to_string().contains("not found"));

    let mut bad_cmd = LaunchSpec::new(AgentKind::Custom, d.dir.path());
    bad_cmd.command = vec!["pastre-no-such-program".into()];
    assert!(client.create(bad_cmd).await.is_err());
    d.stop().await;
}

#[tokio::test]
async fn a_session_is_restarted_once_whoever_asks() {
    let d = TestDaemon::start().await;
    let (desktop, mut w) = d.connect().await;
    let (phone, _) = d.connect().await;
    let (browser, _) = d.connect().await;
    let mut spec = shell(d.dir.path(), "echo run; sleep 30");
    spec.name = Some("my shell".into());
    let old = desktop.create(spec).await.unwrap();
    desktop.request(Request::Kill { session: old.id }).await.unwrap();
    w.until_info("exit", old.id, |i| i.status == SessionStatus::Exited).await;

    // Three clients resume it at the same time: one new session, the others are told.
    let restart = || Request::Restart { session: old.id };
    let (a, b, c) = tokio::join!(desktop.request(restart()), phone.request(restart()), browser.request(restart()));
    let replies: Vec<_> = [a, b, c].into_iter().collect();
    let new: Vec<_> = replies.iter().filter_map(|r| match r {
        Ok(Reply::Session { session }) => Some(session.clone()),
        _ => None,
    }).collect();
    assert_eq!(new.len(), 1, "{replies:?}");
    for err in replies.iter().filter_map(|r| r.as_ref().err()) {
        assert!(err.to_string().contains("already"), "{err}");
    }
    let new = &new[0];
    assert_eq!((new.restarted_from, new.name.as_str()), (Some(old.id), "my shell"));
    let ids: Vec<_> = desktop.list().await.unwrap().into_iter().map(|s| s.id).collect();
    assert_eq!(ids, [new.id], "the old one is gone, one new one runs");
    d.stop().await;
}

#[tokio::test]
async fn tells_whether_a_shell_runs_something() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let mut spec = LaunchSpec::new(AgentKind::Custom, d.dir.path());
    spec.command = vec!["sh".into()];
    let s = client.create(spec).await.unwrap();
    client.attach(s.id, 80, 24, false).await.unwrap();
    let running = |reply: Reply| match reply {
        Reply::Running { program, cwd } => (program, cwd),
        other => panic!("{other:?}"),
    };
    let ask = || client.request(Request::Running { session: s.id });
    // Polls: the shell needs a moment to start a program or get back to its prompt.
    async fn until<F: std::future::Future<Output = (Option<String>, Option<PathBuf>)>>(
        what: &str,
        mut get: impl FnMut() -> F,
        pred: impl Fn(&Option<String>) -> bool,
    ) -> (Option<String>, Option<PathBuf>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let got = get().await;
            if pred(&got.0) {
                return got;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}: {got:?}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    // Split so that the terminal's echo of the line doesn't match.
    client.send_input(s.id, Bytes::from_static(b"cd /tmp; echo at-''prompt\r")).await.unwrap();
    w.until_output(s.id, "at-prompt\r\n").await;
    let (_, cwd) = until("the prompt", || async { running(ask().await.unwrap()) }, Option::is_none).await;
    assert_eq!(cwd.as_deref(), Some(std::path::Path::new("/tmp")));

    client.send_input(s.id, Bytes::from_static(b"sleep 30\r")).await.unwrap();
    until("sleep in front", || async { running(ask().await.unwrap()) }, |p| p.as_deref() == Some("sleep")).await;
    client.send_input(s.id, Bytes::from_static(b"\x03")).await.unwrap();
    until("the prompt again", || async { running(ask().await.unwrap()) }, Option::is_none).await;

    client.send_input(s.id, Bytes::from_static(b"sleep 31 &\r")).await.unwrap();
    until("sleep behind", || async { running(ask().await.unwrap()) }, |p| p.as_deref() == Some("sleep")).await;
    client.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn submit_types_each_part_then_enter_apart() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    // Prints each chunk it reads, as a program reading its terminal raw (an agent) sees them.
    let script = "python3 -c 'import os, tty\ntty.setraw(0)\nprint(\"ready\", end=\"\\r\\n\", flush=True)\n\
                  while True:\n    c = os.read(0, 4096)\n    print(repr(c), end=\"\\r\\n\", flush=True)\n    if c == b\"\\r\": break'";
    let s = client.create(shell(d.dir.path(), script)).await.unwrap();
    client.attach(s.id, 80, 24, false).await.unwrap();
    w.until_output(s.id, "ready").await;
    let paste = "\x1b[200~/tmp/a.png\x1b[201~".to_string();
    let request = Request::Submit { session: s.id, text: "fix the bug".into(), pastes: vec![paste] };
    assert!(matches!(client.request(request).await.unwrap(), Reply::Ok));
    w.until_output(s.id, "b'fix the bug'\r\nb'\\x1b[200~/tmp/a.png\\x1b[201~'\r\nb'\\r'\r\n").await;
    d.stop().await;
}

#[tokio::test]
async fn lists_the_ports_a_session_listens_on() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let script = format!("python3 -c 'import socket,time; s=socket.socket(); s.bind((\"127.0.0.1\", {port})); s.listen(); time.sleep(30)'");
    let s = client.create(shell(d.dir.path(), &script)).await.unwrap();
    w.until_info("the port", s.id, |i| i.ports == [port]).await;
    // Here: the daemon answers with this computer's address.
    match client.request(Request::Preview { port }).await.unwrap() {
        Reply::Preview { url } => assert_eq!(url, format!("http://localhost:{port}")),
        other => panic!("{other:?}"),
    }
    client.request(Request::Kill { session: s.id }).await.unwrap();
    w.until_info("no port once it exits", s.id, |i| i.ports.is_empty()).await;
    d.stop().await;
}

#[tokio::test]
async fn an_agents_own_port_is_not_listed() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let free = || std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let (own, started) = (free(), free());
    // A fake agent: listens itself (like claude's local server), and starts a dev server.
    let bin = d.dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let listen = |port: u16| format!("import socket,time; s=socket.socket(); s.bind((\"127.0.0.1\", {port})); s.listen(); time.sleep(30)");
    let agent = format!(
        "#!/usr/bin/env python3\nimport subprocess,sys\nsubprocess.Popen([sys.executable, '-c', {:?}])\n{}\n",
        listen(started),
        listen(own)
    );
    std::fs::write(bin.join("agy"), agent).unwrap();
    std::fs::set_permissions(bin.join("agy"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let mut spec = LaunchSpec::new(AgentKind::Agy, d.dir.path());
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default());
    spec.env.insert("PATH".into(), path);
    let s = client.create(spec).await.unwrap();
    w.until_info("only the port it started", s.id, |i| i.ports == [started]).await;
    client.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn only_one_daemon_per_socket() {
    let d = TestDaemon::start().await;
    let cfg = pastred::Config::in_dir(d.dir.path(), "pastre".into());
    let err = pastred::run(cfg, std::future::pending()).await.unwrap_err();
    assert!(err.to_string().contains("already running"), "{err}");
    // The first daemon still works.
    let (client, _) = d.connect().await;
    assert!(client.list().await.unwrap().is_empty());
    d.stop().await;
}

#[tokio::test]
async fn startup_output_marks_working_then_idle_without_attention() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "echo banner; sleep 30")).await.unwrap();
    w.until_info("working", s.id, |i| i.status == SessionStatus::Working).await;
    let i = w.until_info("idle", s.id, |i| i.status == SessionStatus::Idle).await;
    assert!(!i.attention, "output nobody asked for must not notify");
    client.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn profiles_default_save_and_validate() {
    use pastre_protocol::Profile;
    let d = TestDaemon::start().await;
    let (client, _w) = d.connect().await;
    let list = |r: Reply| match r {
        Reply::Profiles { profiles } => profiles,
        other => panic!("unexpected {other:?}"),
    };

    let defaults = list(client.request(Request::ListProfiles).await.unwrap());
    assert_eq!(defaults, Profile::defaults());

    let mut opus = Profile::new("  Opus plan ", AgentKind::Claude);
    opus.model = Some(" opus ".into());
    opus.args = vec!["--permission-mode".into(), "plan".into()];
    opus.env.insert("FOO".into(), "bar baz".into());
    opus.command = vec!["ignored".into()];
    let saved = list(client.request(Request::SaveProfiles { profiles: vec![opus] }).await.unwrap());
    assert_eq!(saved[0].name, "Opus plan");
    assert_eq!(saved[0].model.as_deref(), Some("opus"));
    assert!(saved[0].command.is_empty(), "command only applies to custom profiles");
    assert_eq!(list(client.request(Request::ListProfiles).await.unwrap()), saved);

    let text = std::fs::read_to_string(d.dir.path().join("config/profiles.toml")).unwrap();
    assert!(text.contains("[[profile]]") && text.contains("FOO = \"bar baz\""), "{text}");

    let dup = vec![Profile::new("A", AgentKind::Agy), Profile::new("a", AgentKind::Claude)];
    let err = client.request(Request::SaveProfiles { profiles: dup }).await.unwrap_err();
    assert!(err.to_string().contains("two profiles"), "{err}");
    let err = client.request(Request::SaveProfiles { profiles: vec![] }).await.unwrap_err();
    assert!(err.to_string().contains("at least one"), "{err}");

    // Hand edits are picked up; broken files are reported, not silently replaced.
    std::fs::write(d.dir.path().join("config/profiles.toml"), "[[profile]]\nname = \"x\"\nagent = \"agy\"\n").unwrap();
    assert_eq!(list(client.request(Request::ListProfiles).await.unwrap())[0].name, "x");
    std::fs::write(d.dir.path().join("config/profiles.toml"), "[[profile]]\nname = 1").unwrap();
    let err = client.request(Request::ListProfiles).await.unwrap_err();
    assert!(err.to_string().contains("profiles.toml"), "{err}");
    d.stop().await;
}

#[tokio::test]
async fn sessions_record_spec_and_recent_dirs() {
    use pastre_protocol::Profile;
    let d = TestDaemon::start().await;
    let (client, _w) = d.connect().await;
    let a = d.dir.path().join("project-a");
    let b = d.dir.path().join("project-b");
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();

    let mut profile = Profile::new("sleeper", AgentKind::Custom);
    profile.command = vec!["sleep".into(), "30".into()];
    profile.env.insert("AH_TEST".into(), "1".into());
    let s1 = client.create(profile.launch_spec(&a, &[])).await.unwrap();
    assert_eq!(s1.spec.profile.as_deref(), Some("sleeper"));
    assert_eq!(s1.spec.env["AH_TEST"], "1");
    assert_eq!(s1.spec.cwd, a.canonicalize().unwrap());
    let s2 = client.create(profile.launch_spec(&b, &[])).await.unwrap();
    let s3 = client.create(profile.launch_spec(&a, &[])).await.unwrap();

    let dirs = match client.request(Request::RecentDirs).await.unwrap() {
        Reply::Dirs { dirs } => dirs,
        other => panic!("unexpected {other:?}"),
    };
    let paths: Vec<_> = dirs.iter().map(|d| d.path.clone()).collect();
    assert_eq!(paths, [a.canonicalize().unwrap(), b.canonicalize().unwrap()]);
    assert_eq!(dirs[0].uses, 2);
    for s in [s1, s2, s3] {
        client.request(Request::Kill { session: s.id }).await.unwrap();
    }
    d.stop().await;
}

#[tokio::test]
async fn shutdown_request_stops_the_daemon() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let s = client.create(shell(d.dir.path(), "sleep 30")).await.unwrap();
    assert_eq!(client.request(Request::Shutdown).await.unwrap(), Reply::Ok);
    let TestDaemon { task, socket, .. } = d;
    tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap().unwrap();
    assert!(!socket.exists(), "socket removed on shutdown");
    // The session was hung up.
    w.until_info("exit", s.id, |i| i.status == SessionStatus::Exited).await;
}

#[tokio::test]
async fn agy_hooks_give_status_and_detect_silent_prompts() {
    use std::os::unix::fs::PermissionsExt;
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    // A fake `agy` first on the session's PATH: silent until it reads a line (like a
    // permission prompt), then busy (like a spinner).
    let bin = d.dir.path().join("fake-bin");
    std::fs::create_dir_all(&bin).unwrap();
    let fake = bin.join("agy");
    std::fs::write(&fake, "#!/bin/sh\nread x\nwhile true; do echo spin; sleep 0.3; done\n").unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut spec = LaunchSpec::new(AgentKind::Agy, d.dir.path());
    spec.env.insert("PATH".into(), format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()));
    let s = client.create(spec).await.unwrap();
    assert_eq!(s.argv[0], "agy");
    client.attach(s.id, 80, 24, false).await.unwrap();

    let hook = |event: &str, payload: serde_json::Value| Request::Hook {
        session: s.id,
        agent: AgentKind::Agy,
        event: event.into(),
        payload,
    };
    client.request(hook("SessionStart", json!({"conversationId": "conv-agy"}))).await.unwrap();
    let i = w.until_info("idle", s.id, |i| i.status == SessionStatus::Idle).await;
    assert_eq!(i.agent_session_id.as_deref(), Some("conv-agy"));

    client.request(hook("PreInvocation", json!({"invocationNum": 0}))).await.unwrap();
    w.until_info("working", s.id, |i| i.status == SessionStatus::Working).await;
    // Silent mid-turn: taken as a permission prompt.
    let i = w.until_info("silent prompt", s.id, |i| i.status == SessionStatus::Waiting).await;
    assert!(i.attention);
    assert!(i.detail.as_deref().unwrap_or_default().contains("approval"));

    // The user answers; output resumes; the turn goes on.
    client.send_input(s.id, Bytes::from_static(b"y\r")).await.unwrap();
    let i = w.until_info("working after answer", s.id, |i| i.status == SessionStatus::Working).await;
    assert!(!i.attention);

    client.request(hook("Stop", json!({}))).await.unwrap();
    let i = w.until_info("done", s.id, |i| i.status == SessionStatus::Idle).await;
    assert!(i.attention);
    client.request(Request::Kill { session: s.id }).await.unwrap();
    d.stop().await;
}

#[tokio::test]
async fn agy_hooks_request_installs_into_configured_file() {
    let d = TestDaemon::start().await;
    let (client, _w) = d.connect().await;
    let installed = |r: Reply| match r {
        Reply::Integration { installed, .. } => installed,
        other => panic!("unexpected {other:?}"),
    };
    assert!(!installed(client.request(Request::AgyHooks { enable: None }).await.unwrap()));
    assert!(installed(client.request(Request::AgyHooks { enable: Some(true) }).await.unwrap()));
    assert!(d.dir.path().join("agy/hooks.json").exists());
    assert!(!installed(client.request(Request::AgyHooks { enable: Some(false) }).await.unwrap()));
    d.stop().await;
}

#[tokio::test]
async fn session_in_new_worktree_and_close_actions() {
    use pastre_protocol::{WorktreeAction, WorktreeSpec};
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let root = d.dir.path().join("proj");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    let git = std::process::Command::new("sh")
        .arg("-c")
        .arg("git init -q -b main && git config user.name T && git config user.email t@example.com \
              && git config commit.gpgsign false && touch sub/keep && git add -A && git commit -qm init")
        .current_dir(&root)
        .output()
        .unwrap();
    assert!(git.status.success(), "{}", String::from_utf8_lossy(&git.stderr));

    match client.request(Request::RepoInfo { path: root.join("sub") }).await.unwrap() {
        Reply::Repo { repo: Some(r) } => assert_eq!(r.head.as_deref(), Some("main")),
        other => panic!("unexpected {other:?}"),
    }

    let mut spec = shell(&root.join("sub"), "pwd; echo change > ../agent.txt; sleep 30");
    spec.worktree = Some(WorktreeSpec { branch: "agent/one".into(), base: None, from: None });
    let s = client.create(spec).await.unwrap();
    let wt = s.worktree.clone().expect("session knows its worktree");
    assert_eq!(wt.branch, "agent/one");
    assert_eq!(s.cwd, wt.path.join("sub"));
    assert_eq!((s.spec.worktree.clone(), s.spec.cwd.clone()), (None, s.cwd.clone()), "restart reuses the worktree");
    w.until("agent wrote", Duration::from_secs(10), |_| wt.path.join("agent.txt").exists()).await;

    let list = match client.request(Request::ListWorktrees).await.unwrap() {
        Reply::Worktrees { worktrees } => worktrees,
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(list.len(), 1);
    assert_eq!((list[0].sessions.clone(), list[0].changes), (vec![s.id], 1));

    let merge = Request::Worktree {
        path: wt.path.clone(),
        action: WorktreeAction::Merge { commit_message: Some("agent work".into()), delete: true },
    };
    let refused = client.request(merge.clone()).await.unwrap_err().to_string();
    assert!(refused.contains("still running"), "{refused}");

    client.request(Request::Kill { session: s.id }).await.unwrap();
    w.until_info("exit", s.id, |i| i.status == SessionStatus::Exited).await;
    match client.request(merge).await.unwrap() {
        Reply::Worktree { worktree: None, message } => assert!(message.contains("merged"), "{message}"),
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(std::fs::read_to_string(root.join("agent.txt")).unwrap(), "change\n");
    assert!(!wt.path.exists());
    d.stop().await;
}

#[tokio::test]
async fn sessions_come_back_after_a_daemon_restart() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let mut spec = shell(d.dir.path(), "echo up; sleep 30");
    spec.name = Some("long job".into());
    let running = client.create(spec).await.unwrap();
    let done = client.create(shell(d.dir.path(), "exit 4")).await.unwrap();
    let gone = client.create(shell(d.dir.path(), "true")).await.unwrap();
    w.until_info("exit", done.id, |i| i.status == SessionStatus::Exited).await;
    w.until_info("exit", gone.id, |i| i.status == SessionStatus::Exited).await;
    client.request(Request::Remove { session: gone.id }).await.unwrap();
    client.attach(running.id, 80, 24, false).await.unwrap();
    w.until_output(running.id, "up").await;
    drop(client);
    let dir = d.stop_keeping_state().await;

    let d = TestDaemon::start_in(dir).await;
    let (client, _) = d.connect().await;
    let list = client.list().await.unwrap();
    assert_eq!(list.iter().map(|i| i.id).collect::<Vec<_>>(), vec![running.id, done.id], "removed sessions stay gone");
    let back = &list[0];
    assert_eq!((back.name.as_str(), back.status, back.interrupted, back.pid), ("long job", SessionStatus::Exited, true, None));
    assert_eq!(back.spec.command, running.spec.command, "kept how to start it again");
    assert_eq!((list[1].interrupted, list[1].exit_code), (false, Some(4)), "already exited: kept as it was");

    // It can be attached (nothing to replay), resized and removed like any exited session.
    client.attach(back.id, 100, 30, true).await.unwrap();
    client.request(Request::Remove { session: back.id }).await.unwrap();
    assert_eq!(client.list().await.unwrap().len(), 1);
    d.stop().await;
}

#[tokio::test]
async fn unknown_request_gets_an_error_and_the_connection_stays() {
    use pastre_protocol::{
        frame::{read_frame, write_frame},
        ClientMsg, Frame, ServerMsg, PROTOCOL_VERSION,
    };
    let d = TestDaemon::start().await;
    let stream = tokio::net::UnixStream::connect(&d.socket).await.unwrap();
    let (mut rd, mut wr) = stream.into_split();
    let hello = ClientMsg::Hello { protocol: PROTOCOL_VERSION, client: "newer".into() };
    write_frame(&mut wr, &Frame::json(&hello)).await.unwrap();
    assert!(matches!(read_frame(&mut rd).await.unwrap(), Some(Frame::Json(_))), "welcome");

    // As sent by a newer client.
    let unknown = json!({"type": "request", "id": 9, "request": {"method": "from_the_future"}});
    write_frame(&mut wr, &Frame::Json(serde_json::to_vec(&unknown).unwrap().into())).await.unwrap();
    let list = ClientMsg::Request { id: 10, request: Request::ListSessions };
    write_frame(&mut wr, &Frame::json(&list)).await.unwrap();
    let mut replies = Vec::new();
    while replies.len() < 2 {
        let Some(Frame::Json(data)) = read_frame(&mut rd).await.unwrap() else { panic!("connection closed") };
        if let Ok(ServerMsg::Response { id, result }) = serde_json::from_slice::<ServerMsg>(&data) {
            replies.push((id, result));
        }
    }
    assert!(matches!(&replies[0], (9, Reply::Error { message }) if message.contains("does not support")), "{replies:?}");
    assert_eq!(replies[1], (10, Reply::Sessions { sessions: vec![] }));
    d.stop().await;
}

#[tokio::test]
async fn shell_sessions_start_the_chosen_shell() {
    let d = TestDaemon::start().await;
    let (client, mut w) = d.connect().await;
    let chosen = |r: Reply| match r {
        Reply::Shell { chosen, .. } => chosen,
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(chosen(client.request(Request::Shell { set: None }).await.unwrap()), None);
    assert!(client.request(Request::Shell { set: Some("/nonexistent/fish".into()) }).await.is_err());
    let set = client.request(Request::Shell { set: Some("/bin/sh".into()) }).await.unwrap();
    assert_eq!(chosen(set), Some("/bin/sh".into()));

    // No command: the chosen shell, which also finds itself in $SHELL.
    let s = client.create(LaunchSpec::new(AgentKind::Custom, d.dir.path())).await.unwrap();
    assert_eq!(s.argv, ["/bin/sh"]);
    client.attach(s.id, 80, 24, false).await.unwrap();
    client.send_input(s.id, Bytes::from_static(b"echo \"S=$SHELL\"\r")).await.unwrap();
    w.until_output(s.id, "S=/bin/sh").await;

    let reset = client.request(Request::Shell { set: Some(String::new()) }).await.unwrap();
    assert_eq!(chosen(reset), None);
    d.stop().await;
}

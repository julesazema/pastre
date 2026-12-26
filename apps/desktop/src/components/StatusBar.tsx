import { Folder, GitBranch } from "lucide-react";
import { nextAttention, revealFolder } from "../actions";
import { restartDaemon } from "../daemon";
import { duration, tildePath, useNow } from "../format";
import { AGENT_LABEL, type SessionInfo, type UpdatePhase } from "../protocol";
import { stateLine } from "../sessionText";
import { mainView, useApp } from "../store";
import { IS_DESKTOP, SHELL, setLayout } from "../platform";
import { offerUpdate } from "../updates";

function updateLabel(version: string, phase: UpdatePhase): string {
  switch (phase.phase) {
    case "downloading":
      return `Downloading ${version}… ${phase.percent}%`;
    case "installing":
      return `Installing ${version}…`;
    case "installed":
      return `Restarting into ${version}…`;
    case "failed":
      return `Update to ${version} failed`;
    default:
      return `Update to ${version}`;
  }
}

function confirmRestart() {
  useApp.setState({
    confirm: {
      title: "Restart pastred?",
      body: "Running sessions will be stopped. They stay in their tabs and resume their conversation when you open them.",
      confirmLabel: "Restart daemon",
      onConfirm: () => {
        restartDaemon().catch((e) => useApp.setState({ connectionError: String(e) }));
      },
    },
  });
}

export function StatusBar() {
  const connection = useApp((s) => s.connection);
  const version = useApp((s) => s.daemonVersion);
  const appVersion = useApp((s) => s.appVersion);
  const update = useApp((s) => s.update);
  const error = useApp((s) => s.connectionError);
  const info = useApp((s) => (s.active ? s.sessions[s.active] : undefined));
  const waiting = useApp((s) => Object.values(s.sessions).filter((x) => x.attention || x.status === "waiting").length);
  const working = useApp((s) => Object.values(s.sessions).filter((x) => x.status === "working").length);
  const home = useApp((s) => mainView(s) !== "terminals");

  if (connection === "outdated") {
    return (
      <footer className="statusbar">
        <span className="conn outdated" title={error ?? undefined}>
          <span className="conn-dot" />
          The running pastred is another version and must be restarted.
        </span>
        {IS_DESKTOP && (
          <button className="small-button" onClick={confirmRestart}>
            Restart daemon…
          </button>
        )}
      </footer>
    );
  }

  // Same protocol, so it works, but the daemon's own fixes wait for a restart.
  const behind = connection === "connected" && appVersion && version && appVersion !== version;

  const connectionText =
    connection === "connected"
      ? `pastred ${version ?? ""}`
      : connection === "connecting"
        ? "Connecting to pastred…"
        : `Reconnecting to pastred…${error ? ` (${error})` : ""}`;

  return (
    <footer className="statusbar">
      {behind ? (
        <>
          <span className="conn outdated" title={`${version} still runs your sessions`}>
            <span className="conn-dot" />
            Updated to {appVersion}: restart the daemon to finish
          </span>
          <button className="small-button" onClick={confirmRestart}>
            Restart daemon…
          </button>
        </>
      ) : (
        <span className={`conn ${connection}`} title={error ?? undefined}>
          <span className="conn-dot" />
          {connectionText}
        </span>
      )}
      {info && !home && <SessionMeta info={info} />}
      <span className="spacer" />
      {update?.available && (
        <button className="small-button primary" title={`You have ${update.current}`} onClick={offerUpdate}>
          {updateLabel(update.available.version, update.phase)}
        </button>
      )}
      {working > 0 && <span className="muted">{working} working</span>}
      {waiting > 0 && (
        <button className="attention-count" title="Ctrl+Shift+J jumps to the next one" onClick={nextAttention}>
          {waiting} need{waiting === 1 ? "s" : ""} you
        </button>
      )}
      {!IS_DESKTOP && !SHELL && (
        <button className="link muted" onClick={() => setLayout(null)}>
          Phone layout
        </button>
      )}
      <button className="link muted" onClick={() => useApp.setState({ shortcutsOpen: true })}>
        F1 shortcuts
      </button>
    </footer>
  );
}

function SessionMeta({ info }: { info: SessionInfo }) {
  const now = useNow(1000);
  return (
    <span className="session-meta">
      <span className={`meta-state ${info.status}`}>{stateLine(info, now)}</span>
      {IS_DESKTOP ? (
        <button className="link muted" title="Open in file manager" onClick={() => revealFolder(info.cwd)}>
          <Folder size={11} /> {tildePath(info.cwd)}
        </button>
      ) : (
        <span className="muted" title={info.cwd}>
          <Folder size={11} /> {tildePath(info.cwd)}
        </span>
      )}
      {info.worktree && (
        <span className="muted">
          <GitBranch size={11} /> {info.worktree.branch}
        </span>
      )}
      <span className="muted">
        {AGENT_LABEL[info.agent]} · up {duration(now - info.created_at_ms)} · {info.cols}×{info.rows}
      </span>
    </span>
  );
}

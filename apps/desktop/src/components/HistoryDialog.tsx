import { useEffect, useState } from "react";
import { sessionHistory } from "../daemon";
import { every } from "../format";
import type { HistoryEvent, HistoryKind } from "../protocol";
import { useApp } from "../store";
import { Modal } from "./Modal";

const ICON: Record<HistoryKind, string> = {
  start: "▶",
  prompt: "›",
  tool: "⚙",
  waiting: "?",
  done: "✓",
  exit: "■",
};

/** A session's activity log: prompts, tools, waits, finished turns. */
export function HistoryDialog({ session }: { session: string }) {
  const info = useApp((s) => s.sessions[session]);
  const [events, setEvents] = useState<HistoryEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => useApp.setState({ historyFor: null });

  // Follows the session while open.
  useEffect(() => {
    let stop = false;
    const load = () =>
      sessionHistory(session)
        .then((e) => !stop && setEvents(e))
        .catch((e) => !stop && setError(String(e)));
    load();
    const stopTimer = every(2000, load);
    return () => {
      stop = true;
      stopTimer();
    };
  }, [session]);

  return (
    <Modal title={`Activity — ${info?.name ?? "session"}`} onClose={close} wide>
      {events === null && !error && <p className="muted">Loading…</p>}
      {events !== null && events.length <= 1 && (
        <p className="muted small">
          Nothing yet. Prompts and tool calls appear here for agents with hooks (claude, and agy once its hook is
          installed in Settings).
        </p>
      )}
      <ol className="history">
        {[...(events ?? [])].reverse().map((e, i) => (
          <li key={`${e.at_ms}-${i}`} className={`history-${e.kind}`}>
            <span className="history-time">{new Date(e.at_ms).toLocaleTimeString()}</span>
            <span className="history-icon">{ICON[e.kind]}</span>
            <span className="history-text">{e.text}</span>
          </li>
        ))}
      </ol>
      {error && <div className="form-error">{error}</div>}
      <div className="modal-actions">
        <button className="primary" onClick={close}>
          Close
        </button>
      </div>
    </Modal>
  );
}

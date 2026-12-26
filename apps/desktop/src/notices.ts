// When a session change deserves a notification in the Windows app, whose page decides
// (web/shell.ts). Same rules as crates/protocol/src/notice.rs, which the desktop app and
// phones follow: change both.

import type { AppSettings, SessionInfo } from "./protocol";

type State = Pick<SessionInfo, "status" | "attention" | "exit_code" | "detail">;

export type Notice = { kind: "waiting" | "finished" | "crashed"; body: string };

/** Exit codes of the signals Pastre itself sends when stopping a session. */
const STOP_CODES = [129, 130, 137, 143];

/** Compares two consecutive states of a session; one seen for the first time never notifies. */
export function noticeFor(prev: State | undefined, next: State): Notice | null {
  if (!prev) return null;
  if (next.status === "waiting" && (prev.status !== "waiting" || (next.attention && !prev.attention))) {
    return { kind: "waiting", body: next.detail || "Waiting for you" };
  }
  if (next.status === "idle" && next.attention && !prev.attention) {
    return { kind: "finished", body: "Finished — ready for your next prompt" };
  }
  if (next.status === "exited" && prev.status !== "exited") {
    const code = next.exit_code;
    if (code && !STOP_CODES.includes(code)) return { kind: "crashed", body: `Exited with code ${code}` };
  }
  return null;
}

export function noticeAllowed(notice: Notice, settings: AppSettings): boolean {
  return settings.notifications && settings[`notify_${notice.kind}`];
}

/** Sessions that need the user, waiting ones first, then by name (as in src-tauri/src/tray.rs). */
export function needingYou(sessions: Pick<SessionInfo, "id" | "name" | "status" | "attention">[]) {
  const last = (s: { status: string }) => (s.status === "waiting" ? 0 : 1);
  return sessions
    .filter((s) => s.attention || s.status === "waiting")
    .sort((a, b) => last(a) - last(b) || a.name.localeCompare(b.name))
    .map((s) => {
      const what = s.status === "waiting" ? "waiting for you" : s.status === "exited" ? "exited" : "finished";
      return { id: s.id, label: `${s.name} — ${what}` };
    });
}

// How sessions are described in the sidebar, the home page and the status bar.

import { duration, shortDuration } from "./format.ts";
import { allSessions, leaves, type Tab } from "./layout.ts";
import { sortByOrder } from "./projectOrder.ts";
import type { SessionInfo } from "./protocol";

const QUESTION = "AskUserQuestion";

/** What claude asks with its question tool, while it waits for the answer; else null. */
export function askedQuestion(info: SessionInfo): string | null {
  if (info.agent !== "claude" || info.status !== "waiting" || !info.activity?.startsWith(QUESTION)) return null;
  return info.activity.slice(QUESTION.length + 2) || "Claude asks you something";
}

/** What the session is doing now, without for how long. */
export function stateText(info: SessionInfo): string {
  switch (info.status) {
    case "waiting":
      return askedQuestion(info) ?? info.detail ?? "Waiting for you";
    case "working":
      return info.activity ?? (info.turn_started_ms ? "Thinking…" : "Working");
    case "idle":
      return info.attention ? "Finished — your turn" : "Idle";
    case "starting":
      return "Starting…";
    case "exited":
      if (info.interrupted) return "Stopped by a restart";
      return info.exit_code === null ? "Exited" : `Exited (code ${info.exit_code})`;
  }
}

/** One line: what the session is doing now. */
export function stateLine(info: SessionInfo, now: number): string {
  const text = stateText(info);
  if (info.status === "working" && info.turn_started_ms) return `${text} · ${duration(now - info.turn_started_ms)}`;
  if (info.status === "idle" && info.last_turn_ms) return `${text} · last turn ${duration(info.last_turn_ms)}`;
  return text;
}

/** For how long it has been so: the turn under way to the second, the rest in short (4m, 2h). */
export function stateFor(info: SessionInfo, now: number): string {
  if (info.status === "starting") return "";
  if (info.status === "working") return duration(now - (info.turn_started_ms ?? info.status_changed_at_ms));
  return shortDuration(now - info.status_changed_at_ms);
}

/** Needs the user: waiting first, then finished turns not seen yet. */
export function needsYou(info: SessionInfo): boolean {
  return info.status === "waiting" || info.attention;
}

export interface ProjectGroup {
  /** Repository main folder, or the session folder. */
  path: string;
  sessions: SessionInfo[];
}

/** The project a session belongs to: its repository's main folder, else its folder. */
export function projectOf(info: SessionInfo): string {
  return info.project ?? info.spec.cwd ?? info.cwd;
}

/** A tab belongs to the project of its first pane (null until its sessions are known). */
export function tabProject(tab: Tab, sessions: Record<string, SessionInfo>): string | null {
  for (const id of leaves(tab.root)) {
    if (sessions[id]) return projectOf(sessions[id]);
  }
  return null;
}

/** Sessions grouped by project: projects in `order` (the store's projectOrder), sessions in tab order. */
export function byProject(tabs: Tab[], sessions: Record<string, SessionInfo>, order: string[] = []): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const id of allSessions(tabs)) {
    const info = sessions[id];
    if (!info) continue;
    const path = projectOf(info);
    if (!groups.has(path)) groups.set(path, { path, sessions: [] });
    groups.get(path)!.sessions.push(info);
  }
  return sortByOrder([...groups.values()], order);
}

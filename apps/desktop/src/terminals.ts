import type { Terminal } from "@xterm/xterm";
import type { SessionId, SessionInfo } from "./protocol";

/** Live xterm instances by session, for focus and shortcuts. */
export const terminals = new Map<SessionId, Terminal>();

/** The message bars of the sessions shown as a conversation: they cover their terminal. */
export const messageBars = new Map<
  SessionId,
  { focus: () => void; insert: (text: string) => void; addPictures: (files: File[]) => void }
>();

export function focusTerminal(id: SessionId | null) {
  if (id) (messageBars.get(id) ?? terminals.get(id))?.focus();
}

/** Types `text` into a session's prompt, as a paste, and gives it the keyboard. */
export function pasteInto(id: SessionId, text: string) {
  const bar = messageBars.get(id);
  if (bar) {
    bar.insert(text);
    bar.focus();
    return;
  }
  const t = terminals.get(id);
  if (!t) return;
  t.paste(text);
  t.focus();
}

/**
 * Types `text` into a session's prompt once its agent is up: not sent, for the user
 * to read and send. Through its terminal when one is on screen, else (the phone's
 * conversation view) as a paste sent to the session. Gives up after a minute.
 */
export function pasteWhenReady(
  id: SessionId,
  text: string,
  status: () => string | undefined,
  input: (data: string) => Promise<void>,
) {
  const until = Date.now() + 60_000;
  const tick = () => {
    const state = status();
    if (state === undefined || state === "exited" || Date.now() > until) return;
    if (state !== "starting") {
      // The agent draws its prompt right after it says it is ready; a tab just
      // shown mounts its terminal meanwhile.
      window.setTimeout(() => {
        if (terminals.has(id)) pasteInto(id, text);
        else input(`\x1b[200~${text}\x1b[201~`).catch(() => {});
      }, 400);
      return;
    }
    window.setTimeout(tick, 200);
  };
  tick();
}

/** `path` relative to `dir` when inside it, else null. */
export function relativeTo(dir: string, path: string): string | null {
  const base = dir.endsWith("/") ? dir : dir + "/";
  if (path === dir) return ".";
  return path.startsWith(base) ? path.slice(base.length) : null;
}

function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * How a file is named in a session's prompt: an `@` mention for agents (relative to
 * the session's folder), a quoted path for shells. Ends with a space.
 */
export function mentionFor(info: Pick<SessionInfo, "agent" | "cwd">, path: string): string {
  const rel = relativeTo(info.cwd, path) ?? path;
  if (info.agent === "custom") return shellQuote(rel) + " ";
  return (/\s/.test(rel) ? `@"${rel}"` : `@${rel}`) + " ";
}

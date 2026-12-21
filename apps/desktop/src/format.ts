// Small display helpers, and the clocks that keep them current.

import { useCallback, useSyncExternalStore } from "react";

/**
 * Calls `fn` every `ms` while the window is shown (not hidden in the tray, not a
 * phone tab in the background), and once at once when it shows again if a call was
 * missed meanwhile. Returns its stop.
 */
export function every(ms: number, fn: () => void): () => void {
  let timer = 0;
  let last = Date.now();
  const run = () => {
    last = Date.now();
    fn();
  };
  const onVisibility = () => {
    window.clearInterval(timer);
    if (document.visibilityState !== "visible") return;
    if (Date.now() - last >= ms) run();
    timer = window.setInterval(run, ms);
  };
  document.addEventListener("visibilitychange", onVisibility);
  onVisibility();
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

/** One clock for each period, shared by whoever shows durations with it. */
const clocks = new Map<number, { now: number; listeners: Set<() => void>; stop: () => void }>();

function clock(ms: number) {
  let c = clocks.get(ms);
  if (!c) clocks.set(ms, (c = { now: Date.now(), listeners: new Set(), stop: () => {} }));
  return c;
}

/**
 * Re-renders every `ms` so durations stay current, all at once rather than each on
 * its own timer, and not while the window is hidden.
 */
export function useNow(ms = 1000): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      const c = clock(ms);
      c.listeners.add(listener);
      if (c.listeners.size === 1) {
        const tick = () => {
          c.now = Date.now();
          for (const l of c.listeners) l();
        };
        c.stop = every(ms, tick);
        tick(); // a clock left idle has an old time
      }
      return () => {
        c.listeners.delete(listener);
        if (c.listeners.size > 0) return;
        c.stop();
        if (clocks.get(ms) === c) clocks.delete(ms);
      };
    },
    [ms],
  );
  return useSyncExternalStore(subscribe, () => clock(ms).now);
}

/** 45s, 3m 05s, 2h 10m */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** Its largest unit only: 45s, 3m, 2h, 4d */
export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

/** just now, 5 min ago, 3 h ago, yesterday, 12 Dec */
export function ago(at: number, now = Date.now()): string {
  const s = Math.floor((now - at) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 2 * 86400) return "yesterday";
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** Last part of a path. */
export function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

let home: string | null = null;
/** The user's home folder, guessed from paths seen (no API for it in the webview). */
export function rememberHome(path: string) {
  const m = /^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(\/|$)/.exec(path);
  if (m) home = m[1];
}

/** ~/Documents/x */
export function tildePath(path: string): string {
  rememberHome(path);
  return home && (path === home || path.startsWith(home + "/")) ? "~" + path.slice(home.length) : path;
}

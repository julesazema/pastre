// In the Windows app (apps/remote): what its window does for this page, served by the
// computer. The page may be newer than the app: what a command takes must not change.

import { invoke } from "@tauri-apps/api/core";
import { getSettings, visibleNow } from "../daemon";
import { needingYou, noticeAllowed, noticeFor } from "../notices";
import type { SessionId } from "../protocol";
import { SHELL } from "../platform";
import { useApp, type AppState } from "../store";

const UPDATE_EVERY_MS = 60 * 60 * 1000;

function quietly(done: Promise<unknown>) {
  done.catch((e) => console.warn("shell:", e));
}

async function tellNotices(s: AppState, prev: AppState) {
  const news = Object.values(s.sessions).flatMap((next) => {
    const notice = noticeFor(prev.sessions[next.id], next);
    // Not for what the user is looking at.
    return notice && !(document.hasFocus() && visibleNow().includes(next.id)) ? [{ next, notice }] : [];
  });
  if (!news.length) return;
  const settings = await getSettings();
  for (const { next, notice } of news) {
    if (noticeAllowed(notice, settings)) {
      quietly(invoke("shell_notify", { session: next.id, title: next.name, body: notice.body }));
    }
  }
}

function tellTray(s: AppState) {
  // Nothing is known of them while the computer is out of reach.
  const waiting = s.connection === "connected" ? needingYou(Object.values(s.sessions)) : [];
  quietly(invoke("shell_tray", { waiting }));
}

/** Offers this app's own update, once a version. */
async function offerShellUpdate(offered: { version?: string }) {
  const version = await invoke<string | null>("shell_update");
  if (!version || version === offered.version) return;
  offered.version = version;
  const run = () => quietly(invoke("shell_install_update"));
  useApp.setState({
    toast: { text: `Pastre ${version} is ready for this computer`, action: { label: "Restart and update", run } },
  });
}

/** Notifications, tray and updates, for as long as the page is there. */
export function followShell(): () => void {
  if (!SHELL) return () => {};
  const off = useApp.subscribe((s, prev) => {
    if (s.sessions === prev.sessions && s.connection === prev.connection) return;
    if (s.sessions !== prev.sessions) quietly(tellNotices(s, prev));
    tellTray(s);
  });
  tellTray(useApp.getState());
  getSettings()
    .then((settings) => quietly(invoke("shell_close_to_tray", { enabled: settings.close_to_tray })))
    .catch(() => {});

  // A notification or the tray menu, clicked.
  const onShell = (e: Event) => {
    const id = (e as CustomEvent<{ openSession?: SessionId }>).detail?.openSession;
    if (id && useApp.getState().sessions[id]) useApp.getState().activate(id);
  };
  window.addEventListener("pastre-shell", onShell);

  const offered = {};
  const look = () => quietly(offerShellUpdate(offered));
  // The app looks for one as it starts: leave it the time to fetch it.
  const first = window.setTimeout(look, 2 * 60 * 1000);
  const timer = window.setInterval(look, UPDATE_EVERY_MS);
  return () => {
    off();
    window.removeEventListener("pastre-shell", onShell);
    window.clearTimeout(first);
    window.clearInterval(timer);
  };
}

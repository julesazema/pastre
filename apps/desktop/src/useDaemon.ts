import { useEffect, useState } from "react";
import { connectBridge, onBridgeEvent, rendering, request } from "./daemon";
import { IS_DESKTOP, SHELL } from "./platform";
import { sessionInView, useApp } from "./store";
import { followShell } from "./web/shell";
import { followNotifications, registerServiceWorker } from "./web/push";

/** Connects to the daemon and keeps the store in step with it. */
export function useDaemon() {
  useEffect(() => {
    const off = onBridgeEvent((e) => useApp.getState().handleEvent(e));
    connectBridge().catch((e) => useApp.setState({ connection: "disconnected", connectionError: String(e) }));
    return off;
  }, []);
  useEffect(followShell, []);
  // In a browser: installable, notified, and opened on the session a notification is about.
  useEffect(() => {
    if (IS_DESKTOP || SHELL) return;
    void registerServiceWorker();
    return followNotifications();
  }, []);
  // Said once: Pastre had stopped, so it now draws in software (src-tauri/src/rendering.rs).
  useEffect(() => {
    void rendering().then((r) => {
      if (r.why !== "crash") return;
      const text = "Pastre had stopped: until it restarts, it draws without the graphics card.";
      const settings = { label: "Settings", run: () => useApp.setState({ settingsOpen: true }) };
      useApp.setState({ toast: { text, action: settings } });
    });
  }, []);
  useAttentionAck();
}

/** Clears the attention flag of the session the user is looking at. */
function useAttentionAck() {
  // Under the home page or a GitHub view no session is in view.
  const active = useApp(sessionInView);
  const attention = useApp((s) => {
    const id = sessionInView(s);
    return id ? (s.sessions[id]?.attention ?? false) : false;
  });
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  useEffect(() => {
    if (active && attention && focused) {
      request({ method: "ack", params: { session: active } }).catch(() => {});
    }
  }, [active, attention, focused]);
}

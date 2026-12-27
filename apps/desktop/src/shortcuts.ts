// App-wide shortcuts. They are handled in the capture phase, before xterm sees the
// key. Everything uses Ctrl+Shift, Alt+digit or F-keys, so plain Ctrl+C, Ctrl+R,
// Ctrl+J… still reach the agent.
//
// Letters match the produced character (layout-independent: Ctrl+Shift+W is the key
// labelled W on AZERTY too); digits match the physical key, since AZERTY needs Shift
// to type them.

import { useEffect } from "react";
import {
  startRename,
  closeSession,
  cycleProjects,
  cycleTabs,
  focusPane,
  goToTab,
  nextAttention,
  splitPane,
  toggleChat,
  toggleFiles,
  toggleHome,
  toggleZoom,
  newSession,
} from "./actions";
import type { Side } from "./layout";
import { overlayOpen, useApp } from "./store";

function handle(e: KeyboardEvent): boolean {
  const s = useApp.getState();
  const modal = overlayOpen(s);
  const key = e.key.toLowerCase();
  const ctrlShift = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;

  if (ctrlShift && key === "p") {
    useApp.setState({
      paletteOpen: !s.paletteOpen,
      launcherOpen: false,
      profilesOpen: false,
      settingsOpen: false,
      worktreesOpen: false,
    });
    return true;
  }
  if (modal) return false;

  if (ctrlShift) {
    switch (key) {
      case "t":
        newSession();
        return true;
      case "w":
        closeSession();
        return true;
      case "j":
        nextAttention();
        return true;
      case "f":
        toggleFiles();
        return true;
      case "e": // as in Terminator: split side by side
        splitPane("right");
        return true;
      case "o": // as in Terminator: split one above the other
        splitPane("down");
        return true;
      case "z":
        return toggleZoom();
      case "b":
        useApp.setState({ sidebarOpen: !s.sidebarOpen });
        return true;
      case "m":
        toggleChat();
        return true;
      case "h":
        toggleHome();
        return true;
      case "r":
        useApp.setState({ conversationsOpen: true });
        return true;
    }
    const arrows: Record<string, Side> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
    if (e.key in arrows) return focusPane(arrows[e.key]);
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "PageDown" || e.key === "PageUp")) {
    cycleProjects(e.key === "PageUp" ? -1 : 1);
    return true;
  }
  if (e.ctrlKey && !e.altKey && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp")) {
    cycleTabs(e.key === "PageUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1);
    return true;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && /^Digit[1-9]$/.test(e.code)) {
    const n = Number(e.code.slice(5));
    goToTab(n === 9 ? -1 : n - 1);
    return true;
  }
  if (e.key === "F1" && !e.ctrlKey && !e.altKey) {
    useApp.setState({ shortcutsOpen: true });
    return true;
  }
  if (e.key === "F2" && !e.ctrlKey && !e.altKey && s.active) {
    startRename(s.active);
    return true;
  }
  return false;
}

export function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (handle(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

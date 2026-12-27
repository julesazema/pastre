import { useEffect, useMemo, useRef, useState } from "react";
import {
  bringBeside,
  closeSession,
  cycleProjects,
  cycleTabs,
  movePaneToNewTab,
  projectsWithTabs,
  selectProject,
  toggleChat,
  toggleFiles,
  nextAttention,
  quickLaunch,
  restartSession,
  splitPane,
  toggleZoom,
  revealFolder,
  startRename,
  newSession,
} from "../actions";
import { baseName, tildePath } from "../format";
import { allSessions, findTab, leaves } from "../layout";
import { AGENT_LABEL } from "../protocol";
import { IS_DESKTOP } from "../platform";
import { useApp } from "../store";
import { THEMES } from "../themes";
import { StatusDot, statusLabel } from "./StatusDot";

interface Item {
  id: string;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  run(): void;
}

/** Characters of `query` appear in order in `text`; lower is better, -1 = no match. */
function score(text: string, query: string): number {
  if (!query) return 0;
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct;
  let pos = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, pos);
    if (found < 0) return -1;
    gaps += found - pos;
    pos = found + 1;
  }
  return 100 + gaps;
}

export function Palette() {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const sessions = useApp((s) => s.sessions);
  const tabs = useApp((s) => s.tabs);
  const active = useApp((s) => s.active);
  const profiles = useApp((s) => s.profiles);

  useEffect(() => input.current?.focus(), []);
  const close = () => useApp.setState({ paletteOpen: false });

  const items = useMemo<Item[]>(() => {
    const activeInfo = active ? sessions[active] : undefined;
    const commands: Item[] = [
      { id: "new", label: "New session…", hint: "Ctrl+Shift+T", run: () => newSession() },
      ...profiles.map((p) => ({
        id: `new-${p.name}`,
        label: `New ${p.name} in last folder`,
        hint: AGENT_LABEL[p.agent],
        run: () => void quickLaunch(p),
      })),
      { id: "conversations", label: "Open an existing conversation…", hint: "Ctrl+Shift+R", run: () => useApp.setState({ conversationsOpen: true }) },
      { id: "home", label: "Home", hint: "Ctrl+Shift+H", run: () => useApp.setState({ home: true }) },
      { id: "sidebar", label: "Show / hide the sidebar", hint: "Ctrl+Shift+B", run: () => useApp.setState((s) => ({ sidebarOpen: !s.sidebarOpen })) },
      { id: "files", label: "Show / hide the files panel", hint: "Ctrl+Shift+F", run: toggleFiles },
      { id: "shortcuts", label: "Keyboard shortcuts", hint: "F1", run: () => useApp.setState({ shortcutsOpen: true }) },
      { id: "profiles", label: "Edit launch profiles…", run: () => useApp.setState({ profilesOpen: true }) },
      { id: "worktrees", label: "Worktrees…", hint: "merge, delete", run: () => useApp.setState({ worktreesOpen: true }) },
      { id: "settings", label: "Settings…", hint: "notifications, tray, agy", run: () => useApp.setState({ settingsOpen: true }) },
      { id: "attention", label: "Go to next session needing attention", hint: "Ctrl+Shift+J", run: nextAttention },
      { id: "next", label: "Next tab", hint: "Ctrl+Tab", run: () => cycleTabs(1) },
      { id: "prev", label: "Previous tab", hint: "Ctrl+Shift+Tab", run: () => cycleTabs(-1) },
      { id: "next-project", label: "Next project", hint: "Alt+PgDn", run: () => cycleProjects(1) },
      { id: "prev-project", label: "Previous project", hint: "Alt+PgUp", run: () => cycleProjects(-1) },
      ...projectsWithTabs().map((p) => ({ id: `project-${p}`, label: `Project: ${baseName(p)}`, hint: tildePath(p), run: () => selectProject(p) })),
    ];
    if (activeInfo) {
      commands.push(
        ...(IS_DESKTOP
          ? [{ id: "folder", label: `Open folder of “${activeInfo.name}”`, hint: "file manager", run: () => revealFolder(activeInfo.cwd) }]
          : []),
        ...(activeInfo.agent === "claude"
          ? [{ id: "chat", label: "Switch between conversation and terminal", hint: "Ctrl+Shift+M", run: () => toggleChat() }]
          : []),
        { id: "activity", label: `Activity of “${activeInfo.name}”`, run: () => useApp.setState({ historyFor: activeInfo.id }) },
        { id: "rename", label: `Rename “${activeInfo.name}”`, hint: "F2", run: () => startRename(activeInfo.id) },
        { id: "close", label: `Close “${activeInfo.name}”`, hint: "Ctrl+Shift+W", run: () => closeSession(activeInfo.id) },
      );
      commands.push(
        { id: "split-right", label: "Split: new pane side by side", hint: "Ctrl+Shift+E", run: () => splitPane("right") },
        { id: "split-down", label: "Split: new pane below", hint: "Ctrl+Shift+O", run: () => splitPane("down") },
      );
      const tab = findTab(tabs, activeInfo.id);
      if (tab && leaves(tab.root).length > 1) {
        commands.push(
          { id: "zoom", label: tab.zoomed ? "Show all panes" : "Zoom pane", hint: "Ctrl+Shift+Z", run: () => void toggleZoom() },
          { id: "unsplit", label: `Move “${activeInfo.name}” to its own tab`, run: () => movePaneToNewTab(activeInfo.id) },
        );
      }
      // Sessions from other tabs, to show beside this one.
      for (const id of allSessions(tabs)) {
        const other = sessions[id];
        if (!other || (tab && leaves(tab.root).includes(id))) continue;
        commands.push({ id: `beside-${id}`, label: `Show “${other.name}” beside this pane`, run: () => bringBeside(id) });
      }
      if (activeInfo.status === "exited") {
        commands.push({
          id: "restart",
          label: activeInfo.agent_session_id ? `Resume “${activeInfo.name}”` : `Restart “${activeInfo.name}”`,
          run: () => restartSession(activeInfo.id),
        });
      }
    }
    for (const t of THEMES) {
      commands.push({ id: `theme-${t.id}`, label: `Theme: ${t.name}`, hint: t.description, run: () => useApp.setState({ theme: t.id }) });
    }
    const goTo: Item[] = allSessions(tabs)
      .map((id) => sessions[id])
      .filter(Boolean)
      .map((s) => ({
        id: `go-${s.id}`,
        label: s.name,
        hint: `${AGENT_LABEL[s.agent]} · ${statusLabel(s.status)}`,
        icon: <StatusDot status={s.status} attention={s.attention} />,
        run: () => useApp.getState().activate(s.id),
      }));
    return [...goTo, ...commands];
  }, [sessions, tabs, active, profiles]);

  const filtered = useMemo(
    () =>
      items
        .map((item) => ({ item, s: score(`${item.label} ${item.hint ?? ""}`, query) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => (query ? a.s - b.s : 0))
        .map((x) => x.item),
    [items, query],
  );

  useEffect(() => setSelected(0), [query]);

  const run = (item: Item | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  return (
    <div className="modal-backdrop palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          ref={input}
          value={query}
          placeholder="Type a command or a session name…"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
            else if (e.key === "ArrowDown") setSelected((i) => Math.min(i + 1, filtered.length - 1));
            else if (e.key === "ArrowUp") setSelected((i) => Math.max(i - 1, 0));
            else if (e.key === "Enter") run(filtered[selected]);
            else return;
            e.preventDefault();
          }}
        />
        <ul>
          {filtered.map((item, i) => (
            <li
              key={item.id}
              className={i === selected ? "selected" : ""}
              onMouseEnter={() => setSelected(i)}
              onClick={() => run(item)}
            >
              <span className="palette-icon">{item.icon}</span>
              <span className="palette-label">{item.label}</span>
              {item.hint && <span className="palette-hint">{item.hint}</span>}
            </li>
          ))}
          {filtered.length === 0 && <li className="empty">No match</li>}
        </ul>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bot, FolderGit2, FolderTree, Home, MessagesSquare, PanelLeftOpen, Plus, Settings, Sparkles, SquareTerminal, X } from "lucide-react";
import {
  closeGitHub,
  closeTab,
  dropInTabBar,
  endDrag,
  newSession,
  openContextMenu,
  openGitHub,
  portItems,
  startDrag,
  startRename,
  toggleChat,
  toggleFiles,
  toggleHome,
} from "../actions";
import { request } from "../daemon";
import { baseName } from "../format";
import { leaves, type Tab as TabModel } from "../layout";
import type { SessionInfo, SessionStatus } from "../protocol";
import { activeTab, currentProject, mainView, projectTabs, showsChat, useApp } from "../store";
import { GitHubMark } from "./GitHubMark";

const AGENT_ICON = { claude: Sparkles, agy: Bot, custom: SquareTerminal } as const;

export function TabBar() {
  // Only the current project's tabs; the sidebar (or Alt+PgUp/PgDn) picks the project.
  const tabs = useApp(useShallow(projectTabs));
  const project = useApp(currentProject);
  const shown = useApp(activeTab);
  const view = useApp(mainView);
  const home = view === "home";
  // The project's GitHub tab, when it has one.
  const githubTab = useApp((s) => (project && s.githubTabs.includes(project) ? project : null));
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const waiting = useApp((s) => Object.values(s.sessions).filter((x) => x.attention || x.status === "waiting").length);
  const current = view === "terminals" ? shown : undefined;
  const filesOpen = useApp((s) => s.filesOpen);
  const focused = useApp((s) => (s.active ? s.sessions[s.active] : undefined));
  const chat = useApp((s) => showsChat(s, focused));
  const backTo = useApp((s) => (s.home && s.active ? s.sessions[s.active]?.name : undefined));

  const dragging = useApp((s) => s.dragging);
  // Where a drop would land: before this tab, or at the end (null). Undefined: no drop here.
  const [dropBefore, setDropBefore] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!dragging) setDropBefore(undefined);
  }, [dragging]);
  // A tab dropped right where it is changes nothing: no marker for it.
  const draggedAt = dragging?.kind === "tab" ? tabs.findIndex((t) => t.id === dragging.id) : -1;
  const noop =
    draggedAt >= 0 &&
    (dropBefore === tabs[draggedAt].id || dropBefore === (tabs[draggedAt + 1]?.id ?? null));
  const marker = dropBefore === undefined || noop ? undefined : dropBefore;

  return (
    <div
      className={`tabbar${marker === null ? " drop-end" : ""}`}
      role="tablist"
      // The pointer's position among the tabs picks the spot, so moving over a
      // tab's text or the gaps between tabs never changes it.
      onDragOver={(e) => {
        if (!dragging) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        let before: string | null = null;
        for (const el of e.currentTarget.querySelectorAll<HTMLElement>("[data-tab]")) {
          const box = el.getBoundingClientRect();
          if (e.clientX < box.left + box.width / 2) {
            before = el.dataset.tab!;
            break;
          }
        }
        if (before !== dropBefore) setDropBefore(before);
      }}
      // WebKit also reports leaving for the bar's own children: only clear once the pointer is out.
      onDragLeave={(e) => {
        if (!inside(e.currentTarget, e.clientX, e.clientY)) setDropBefore(undefined);
      }}
      onDrop={(e) => {
        if (!dragging) return;
        e.preventDefault();
        if (!noop) dropInTabBar(dragging, dropBefore ?? null);
        endDrag();
      }}
    >
      {!sidebarOpen && (
        <button className="tab-icon" title="Show sidebar (Ctrl+Shift+B)" onClick={() => useApp.setState({ sidebarOpen: true })}>
          <PanelLeftOpen size={16} />
        </button>
      )}
      {!sidebarOpen && project && (
        <span className="tab-project" title={`${project}\nAlt+PgUp / Alt+PgDn: other projects`}>
          <FolderGit2 size={14} />
          {baseName(project)}
        </span>
      )}
      <button
        className={`tab tab-home${home ? " active" : ""}`}
        title={`${backTo ? `Back to “${backTo}”` : "Home"} (Ctrl+Shift+H)${waiting > 0 ? ` · ${waiting} need${waiting > 1 ? "" : "s"} you` : ""}`}
        aria-label="Home"
        onClick={toggleHome}
      >
        <span className="tab-home-icon">
          <Home size={16} />
          {waiting > 0 && <span className="tab-home-badge">{waiting > 9 ? "9+" : waiting}</span>}
        </span>
      </button>
      {githubTab && <GitHubTab project={githubTab} active={view === "github"} />}
      {tabs.map((tab, i) => (
        <Tab key={tab.id} tab={tab} index={i} active={tab === current} dropBefore={marker === tab.id} />
      ))}
      <button
        className="tab-new"
        title={project ? `New session in ${baseName(project)} (Ctrl+Shift+T)` : "New session (Ctrl+Shift+T)"}
        // In the project whose tabs these are.
        onClick={() => newSession(project)}
      >
        <Plus size={16} />
      </button>
      <span className="tabbar-spacer" />
      {!home && current && focused?.agent === "claude" && (
        <button
          className="tab-icon"
          title={`Show the ${chat ? "terminal" : "conversation"} (Ctrl+Shift+M)`}
          aria-label={`Show the ${chat ? "terminal" : "conversation"}`}
          onClick={() => toggleChat()}
        >
          {chat ? <SquareTerminal size={15} /> : <MessagesSquare size={15} />}
        </button>
      )}
      {!home && current && (
        <button
          className={`tab-icon${filesOpen ? " on" : ""}`}
          title={`${filesOpen ? "Hide" : "Show"} files (Ctrl+Shift+F)`}
          aria-label="Files"
          aria-pressed={filesOpen}
          onClick={toggleFiles}
        >
          <FolderTree size={15} />
        </button>
      )}
      {!sidebarOpen && (
        <button className="tab-icon" title="Settings" aria-label="Settings" onClick={() => useApp.setState({ settingsOpen: true })}>
          <Settings size={15} />
        </button>
      )}
    </div>
  );
}

/** A project's GitHub view, first among its tabs. */
function GitHubTab({ project, active }: { project: string; active: boolean }) {
  return (
    <div
      className={`tab tab-github${active ? " active" : ""}`}
      role="tab"
      aria-selected={active}
      title={`GitHub: ${baseName(project)}`}
      onMouseDown={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeGitHub(project);
        }
      }}
      onClick={() => openGitHub(project)}
      onContextMenu={(e) => openContextMenu(e, [{ label: "Close", run: () => closeGitHub(project) }])}
    >
      <span className="tab-agent">
        <GitHubMark size={14} />
      </span>
      <span className="tab-text">
        <span className="tab-name">GitHub</span>
      </span>
      <button
        className="tab-close"
        title="Close"
        onClick={(e) => {
          e.stopPropagation();
          closeGitHub(project);
        }}
      >
        <X size={13} />
      </button>
    </div>
  );
}

/** One status for the whole tab: whatever needs the user most. */
function summary(infos: SessionInfo[], focus: SessionInfo): { status: SessionStatus; attention: boolean } {
  const waiting = infos.find((i) => i.status === "waiting");
  if (waiting) return { status: "waiting", attention: waiting.attention };
  if (infos.some((i) => i.attention)) return { status: infos.find((i) => i.attention)!.status, attention: true };
  if (infos.some((i) => i.status === "working")) return { status: "working", attention: false };
  return { status: focus.status, attention: false };
}

/** The point is within `el`'s box. */
function inside(el: Element, x: number, y: number): boolean {
  const box = el.getBoundingClientRect();
  return x > box.left && x < box.right && y > box.top && y < box.bottom;
}

function Tab({ tab, index, active, dropBefore }: { tab: TabModel; index: number; active: boolean; dropBefore: boolean }) {
  const sessions = useApp((s) => s.sessions);
  const infos = leaves(tab.root).flatMap((id) => (sessions[id] ? [sessions[id]] : []));
  // Split tabs rename in the pane header instead.
  const renaming = useApp((s) => s.renaming?.id === tab.focus && s.renaming.in === "tabs") && infos.length === 1;
  const info = sessions[tab.focus] ?? infos[0];
  const dragged = useApp((s) => s.dragging?.kind === "tab" && s.dragging.id === tab.id);
  if (!info) return null;
  const state = summary(infos, info);
  const AgentIcon = AGENT_ICON[info.agent] ?? SquareTerminal;
  const classes = [
    "tab",
    `status-${state.status}`,
    active && "active",
    state.attention && "attention",
    infos.every((i) => i.status === "exited") && "exited",
    dragged && "dragged",
    dropBefore && "drop-before",
  ]
    .filter(Boolean)
    .join(" ");
  const hint = index < 9 ? ` (Alt+${index + 1})` : "";
  const title =
    infos.length > 1
      ? infos.map((i) => `${i.name} — ${i.status}${i.detail ? `: ${i.detail}` : ""}`).join("\n") + hint
      : `${info.name} — ${info.status}${info.detail ? `: ${info.detail}` : ""}${info.worktree ? `\nworktree: ${info.worktree.branch}` : ""}${hint}`;
  return (
    <div
      className={classes}
      role="tab"
      aria-selected={active}
      title={title}
      onMouseDown={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeTab(tab.id);
        }
      }}
      onClick={() => useApp.getState().activate(tab.focus)}
      data-tab={tab.id}
      draggable={!renaming}
      onDragStart={(e) => startDrag(e, { kind: "tab", id: tab.id })}
      onDragEnd={endDrag}
      onContextMenu={(e) =>
        openContextMenu(e, [
          {
            label: "Rename",
            hint: "F2",
            // A split tab renames in its pane header, which shows only on the active tab.
            run: () => {
              useApp.getState().activate(info.id);
              startRename(info.id);
            },
          },
          ...infos.flatMap(portItems),
          {
            label: infos.length > 1 ? "Close all panes" : "Close",
            hint: active && infos.length === 1 ? "Ctrl+Shift+W" : undefined,
            run: () => closeTab(tab.id),
          },
        ])
      }
    >
      <span className="tab-agent">
        <AgentIcon size={14} />
      </span>
      <span className="tab-text">
        {renaming ? <RenameInput info={info} /> : <span className="tab-name">{info.name}</span>}
      </span>
      {info.worktree && !renaming && <span className="tab-branch">⎇ {info.worktree.branch}</span>}
      {infos.length > 1 && (
        <span className="tab-panes" title={`${infos.length} panes`}>
          ⊞{infos.length}
        </span>
      )}
      <button
        className="tab-close"
        title={infos.length > 1 ? "Close all panes" : "Close (Ctrl+Shift+W)"}
        onClick={(e) => {
          e.stopPropagation();
          closeTab(tab.id);
        }}
      >
        <X size={13} />
      </button>
    </div>
  );
}

export function RenameInput({ info, className = "tab-rename" }: { info: SessionInfo; className?: string }) {
  const [value, setValue] = useState(info.name);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.select(), []);
  const done = (save: boolean) => {
    const name = value.trim();
    if (save && name && name !== info.name) {
      request({ method: "rename", params: { session: info.id, name } }).catch(() => {});
    }
    useApp.setState({ renaming: null });
  };
  return (
    <input
      ref={ref}
      className={className}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => done(true)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") done(true);
        if (e.key === "Escape") done(false);
      }}
    />
  );
}

import { phoneView, type PhoneView } from "./platform";
import { applyTheme, themeById } from "./themes";
import { create } from "zustand";
import { listProfiles, listSessions, request, setVisibleSessions, updates } from "./daemon";
import { withNewProjects } from "./projectOrder";
import {
  allSessions,
  findTab,
  leaves,
  newTab,
  placeSession,
  removeSession,
  sanitize,
  setFocus,
  sync,
  type Placement,
  type Tab,
} from "./layout";
import type { AgentKind, AgentUsage } from "./protocol";
import type { BridgeEvent, Profile, SessionId, SessionInfo, UpdateState } from "./protocol";
import { projectOf, tabProject } from "./sessionText";

export type Connection = "connecting" | "connected" | "disconnected" | "outdated";

/** Where a session's name is being edited: its tab (or pane header), or its sidebar row. */
export interface Renaming {
  id: SessionId;
  in: "tabs" | "sidebar";
}

/** What is being dragged: a tab (by id) or one pane of a split tab. */
export type DragItem = { kind: "tab"; id: string } | { kind: "pane"; id: SessionId };

export interface MenuItem {
  label: string;
  hint?: string;
  run: () => void;
}

/** A right-click menu, at a point of the window. */
export interface ContextMenuRequest {
  x: number;
  y: number;
  items: MenuItem[];
}

export interface ConfirmRequest {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
}

/** How the launcher opens: folder, profile, and where the new session goes. */
/** A message, or one with a button (to undo what just happened). */
export type Toast = string | { text: string; action: { label: string; run: () => void } };

export interface LauncherPreset {
  cwd?: string;
  profile?: string | null;
  placement?: Placement;
}

export interface AppState {
  connection: Connection;
  daemonVersion: string | null;
  /** The app's own version, when it differs from the daemon's (an update is half applied). */
  appVersion: string | null;
  /** Pastre's updates, as the daemon runs them (null until it said, or too old to know). */
  update: UpdateState | null;
  /** The update dialog: before installing, or once installed. */
  updateDialog: "offer" | "whats-new" | null;
  /** Agents whose usage the sidebar hides (Settings); null until loaded. */
  usageHidden: AgentKind[] | null;
  /** The sidebar's usage block is shown (its gauge button); on by default. */
  usageOpen: boolean;
  /** Last usage from the daemon (kept while the block is hidden); null until the first answer. */
  usage: AgentUsage[] | null;
  /** Why usage could not be read (e.g. a daemon from before usage existed). */
  usageError: string | null;
  connectionError: string | null;
  /** A short message shown at the bottom for a few seconds (components/Toast.tsx). */
  toast: Toast | null;
  /** Bumped on every (re)connection: terminals re-attach when it changes. */
  epoch: number;
  sessions: Record<SessionId, SessionInfo>;
  /** Tabs, each a tree of panes. */
  tabs: Tab[];
  /** The pane with the keyboard; its tab is the visible one, and its project's tabs are in the tab bar. */
  active: SessionId | null;
  /** Per project, the pane last used there: where selecting the project goes back to. */
  lastInProject: Record<string, SessionId>;
  /** Sessions closed from the UI: removed from the daemon once they have exited. */
  closing: SessionId[];
  /** Launch profiles, as stored by the daemon. */
  profiles: Profile[];
  profilesError: string | null;
  launcherOpen: boolean;
  launcherPreset: LauncherPreset | null;
  profilesOpen: boolean;
  worktreesOpen: boolean;
  /** Worktrees waiting for a keep / merge / delete decision; the first one is shown. */
  worktreeQueue: string[];
  settingsOpen: boolean;
  paletteOpen: boolean;
  /** "Open an existing conversation" dialog. */
  conversationsOpen: boolean;
  shortcutsOpen: boolean;
  /** Session whose activity log is shown. */
  historyFor: SessionId | null;
  /** Files panel beside the terminals (follows the focused pane). */
  filesOpen: boolean;
  /** Its width in px. */
  filesWidth: number;
  /** Home (overview) instead of the terminals. */
  home: boolean;
  /** Project whose GitHub view is shown instead of the terminals (unless Home is). */
  github: string | null;
  /** The issue to open in that project's GitHub view, once it shows. */
  githubIssue: { project: string; number: number } | null;
  /** Projects with a GitHub tab in the tab bar. */
  githubTabs: string[];
  sidebarOpen: boolean;
  /** Projects folded in the sidebar (their folders). */
  collapsedProjects: string[];
  /** The order of projects (see projectOrder.ts). */
  projectOrder: string[];
  /** Color theme id (themes.ts). */
  theme: string;
  /** How the sidebar marks the session in view. */
  renaming: Renaming | null;
  /** On the phone, what is written in each session's message bar and not sent yet. */
  drafts: Record<SessionId, string>;
  /** Claude sessions switched to the conversation (true) or the terminal, unlike `openAs`. */
  chatViews: Record<SessionId, boolean>;
  /** What claude sessions open as, on this device (Settings). */
  openAs: PhoneView;
  contextMenu: ContextMenuRequest | null;
  dragging: DragItem | null;
  confirm: ConfirmRequest | null;

  handleEvent(e: BridgeEvent): void;
  setSessions(list: SessionInfo[]): void;
  /** Gives `id` the keyboard, showing its tab. */
  activate(id: SessionId | null): void;
  /** Moves or adds a session in the layout. */
  place(id: SessionId, placement: Placement): void;
  set(partial: Partial<AppState>): void;
}

const LAYOUT_KEY = "pastre.layout";
const SIDEBAR_KEY = "pastre.sidebar";
const COLLAPSED_KEY = "pastre.collapsedProjects";
const PROJECT_ORDER_KEY = "pastre.projectOrder";

function loadPaths(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}
const USAGE_OPEN_KEY = "pastre.usageOpen";
const FILES_KEY = "pastre.files";
const GITHUB_TABS_KEY = "pastre.githubTabs";

function loadGitHubTabs(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(GITHUB_TABS_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}
/** The project whose GitHub view was in view, to show it again at the next start. */
const GITHUB_KEY = "pastre.github";

function loadGitHub(tabs: string[]): string | null {
  const project = localStorage.getItem(GITHUB_KEY);
  return project && tabs.includes(project) ? project : null;
}
const FILES_WIDTH_KEY = "pastre.filesWidth";
export const FILES_WIDTH = { min: 200, max: 640, initial: 300 };
const THEME_KEY = "pastre.theme";

// The sidebar's selection style and the tabs' style were settings while being tried out: forget them.
localStorage.removeItem("pastre.selectionStyle");
localStorage.removeItem("pastre.tabStyle");
const OLD_TABS_KEY = "pastre.tabs";

function loadLayout(): { tabs: Tab[]; active: SessionId | null } {
  try {
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null");
    if (saved) return { tabs: sanitize(saved.tabs), active: typeof saved.active === "string" ? saved.active : null };
    // Before split panes: a flat list of tabs.
    const old = JSON.parse(localStorage.getItem(OLD_TABS_KEY) ?? "{}");
    const order: unknown[] = Array.isArray(old.order) ? old.order : [];
    const ids = [...new Set(order.filter((id): id is string => typeof id === "string"))];
    return { tabs: ids.map((id) => newTab(id)), active: typeof old.active === "string" ? old.active : null };
  } catch {
    return { tabs: [], active: null };
  }
}

const CHAT_VIEWS_KEY = "pastre.chatViews";

function loadChatViews(): Record<SessionId, boolean> {
  try {
    return JSON.parse(localStorage.getItem(CHAT_VIEWS_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

/** The session shows its conversation rather than its terminal (on a computer). */
export function showsChat(s: Pick<AppState, "chatViews" | "openAs">, info: SessionInfo | undefined): boolean {
  return info?.agent === "claude" && (s.chatViews[info.id] ?? s.openAs === "chat");
}

/** A dialog or inline editor has the keyboard. */
export function overlayOpen(s: AppState): boolean {
  return (
    s.launcherOpen ||
    s.profilesOpen ||
    s.settingsOpen ||
    s.worktreesOpen ||
    s.conversationsOpen ||
    s.shortcutsOpen ||
    s.historyFor !== null ||
    s.worktreeQueue.length > 0 ||
    s.paletteOpen ||
    s.confirm !== null ||
    s.renaming !== null ||
    s.contextMenu !== null
  );
}

export function activeTab(s: Pick<AppState, "tabs" | "active">): Tab | undefined {
  return s.active ? findTab(s.tabs, s.active) : undefined;
}

type GitHubShown = Partial<Pick<AppState, "github" | "home">>;

/** The session on screen: none under the home page or a GitHub view (the active one stays for later). */
export function sessionInView(s: Pick<AppState, "active"> & GitHubShown): SessionId | null {
  return s.home || s.github ? null : s.active;
}

/** The project shown in the tab bar: the one of its GitHub view in view, else the active tab's. */
export function currentProject(s: Pick<AppState, "tabs" | "active" | "sessions"> & GitHubShown): string | null {
  if (s.github && !s.home) return s.github;
  const tab = activeTab(s);
  return tab ? tabProject(tab, s.sessions) : null;
}

/** Tabs of `project` (by default the current one), in order. */
export function projectTabs(
  s: Pick<AppState, "tabs" | "active" | "sessions"> & GitHubShown,
  project = currentProject(s),
): Tab[] {
  return project === null ? [] : s.tabs.filter((t) => tabProject(t, s.sessions) === project);
}

/** What the main area shows: Home, a GitHub view, or the terminals. */
export function mainView(s: Pick<AppState, "home" | "github" | "tabs">): "home" | "github" | "terminals" {
  if (s.home) return "home";
  if (s.github) return "github";
  return s.tabs.length === 0 ? "home" : "terminals";
}

/** Sessions on screen: the active tab's panes (only the focused one when zoomed). */
export function visibleSessions(s: Pick<AppState, "tabs" | "active" | "home"> & GitHubShown): SessionId[] {
  if (s.home || s.github) return [];
  const tab = activeTab(s);
  if (!tab) return [];
  return tab.zoomed ? [tab.focus] : leaves(tab.root);
}

const saved = loadLayout();
const savedGitHubTabs = loadGitHubTabs();
const savedGitHub = loadGitHub(savedGitHubTabs);

export const useApp = create<AppState>((set, get) => ({
  connection: "connecting",
  daemonVersion: null,
  appVersion: null,
  update: null,
  updateDialog: null,
  usageHidden: null,
  usage: null,
  usageError: null,
  usageOpen: localStorage.getItem(USAGE_OPEN_KEY) !== "0",
  connectionError: null,
  toast: null,
  epoch: 0,
  sessions: {},
  tabs: saved.tabs,
  active: saved.active,
  lastInProject: {},
  closing: [],
  profiles: [],
  profilesError: null,
  launcherOpen: false,
  launcherPreset: null,
  profilesOpen: false,
  worktreesOpen: false,
  worktreeQueue: [],
  settingsOpen: false,
  paletteOpen: false,
  conversationsOpen: false,
  shortcutsOpen: false,
  historyFor: null,
  filesOpen: localStorage.getItem(FILES_KEY) === "1",
  filesWidth: Math.min(FILES_WIDTH.max, Math.max(FILES_WIDTH.min, Number(localStorage.getItem(FILES_WIDTH_KEY)) || FILES_WIDTH.initial)),
  home: savedGitHub === null && saved.active === null,
  github: savedGitHub,
  githubIssue: null,
  githubTabs: savedGitHubTabs,
  sidebarOpen: localStorage.getItem(SIDEBAR_KEY) !== "0",
  collapsedProjects: loadPaths(COLLAPSED_KEY),
  projectOrder: loadPaths(PROJECT_ORDER_KEY),
  theme: themeById(localStorage.getItem(THEME_KEY)).id,
  renaming: null,
  drafts: {},
  chatViews: loadChatViews(),
  openAs: phoneView(),
  contextMenu: null,
  dragging: null,
  confirm: null,

  set: (partial) => set(partial),

  handleEvent(e) {
    switch (e.kind) {
      case "daemon_connected":
        set((s) => ({ connection: "connected", daemonVersion: e.version, appVersion: e.app_version ?? null, connectionError: null, epoch: s.epoch + 1 }));
        listSessions().then(get().setSessions).catch(() => {});
        updates({ action: "status" })
          .then((update) => set({ update }))
          .catch(() => set({ update: null }));
        listProfiles()
          .then((profiles) => set({ profiles, profilesError: null }))
          .catch((err) => set({ profilesError: String(err) }));
        break;
      case "daemon_disconnected":
        set({ connection: "disconnected" });
        break;
      case "daemon_error":
        set({ connection: "disconnected", connectionError: e.message });
        break;
      case "daemon_outdated":
        set({ connection: "outdated", connectionError: e.message });
        break;
      case "sessions":
        get().setSessions(e.sessions);
        break;
      case "session_updated": {
        const info = e.session;
        const before = info.restarted_from;
        const { chatViews, sessions } = get();
        if (before && !sessions[info.id] && before in chatViews) {
          set({ chatViews: { ...chatViews, [info.id]: chatViews[before] } });
        }
        set((s) => {
          if (findTab(s.tabs, info.id)) return { sessions: { ...s.sessions, [info.id]: info } };
          // A restart (from any client): in the old session's place.
          const from = info.restarted_from;
          if (from && findTab(s.tabs, from)) {
            return {
              sessions: { ...s.sessions, [info.id]: info },
              tabs: placeSession(s.tabs, info.id, { kind: "replace", target: from }),
              active: s.active === from ? info.id : s.active,
            };
          }
          return {
            sessions: { ...s.sessions, [info.id]: info },
            tabs: [...s.tabs, newTab(info.id)],
            active: s.active ?? info.id,
          };
        });
        if (info.status === "exited" && get().closing.includes(info.id)) {
          request({ method: "remove", params: { session: info.id } }).catch(() => {});
        }
        break;
      }
      case "session_removed": {
        const { tabs, active, sessions, closing, home } = get();
        const tab = findTab(tabs, e.id);
        const project = tab ? tabProject(tab, sessions) : null;
        const siblings = projectTabs({ tabs, active: e.id, sessions }, project);
        const index = tab ? siblings.indexOf(tab) : -1;
        const nextTabs = removeSession(tabs, e.id);
        const rest = { ...sessions };
        delete rest[e.id];
        const chatViews = { ...get().chatViews };
        delete chatViews[e.id];
        let nextActive = active;
        if (active === e.id) {
          // Next pane of the same tab, else the project's tab now at the same place;
          // Home once the project has none left.
          const same = tab && nextTabs.find((t) => t.id === tab.id);
          const left = projectTabs({ tabs: nextTabs, active: null, sessions: rest }, project);
          nextActive = same?.focus ?? left[Math.min(index, left.length - 1)]?.focus ?? null;
        }
        set({
          sessions: rest,
          chatViews,
          tabs: nextTabs,
          closing: closing.filter((id) => id !== e.id),
          active: nextActive,
          home: home || nextActive === null,
        });
        break;
      }
      case "output_reset":
        break; // handled by the terminal sink
      case "update":
        set({ update: e.state });
        break;
      case "activate_session":
        if (e.id in get().sessions) get().activate(e.id);
        break;
    }
  },

  setSessions(list) {
    const sessions = Object.fromEntries(list.map((s) => [s.id, s]));
    const ids = [...list].sort((a, b) => a.created_at_ms - b.created_at_ms).map((s) => s.id);
    const tabs = sync(get().tabs, ids);
    const active = get().active;
    set({ sessions, tabs, active: active && active in sessions ? active : (tabs[0]?.focus ?? null) });
  },

  activate(id) {
    set((s) => {
      const tab = id ? findTab(s.tabs, id) : undefined;
      const project = tab ? tabProject(tab, s.sessions) : null;
      return {
        active: id,
        tabs: id ? setFocus(s.tabs, id) : s.tabs,
        home: id === null ? s.home : false,
        github: id === null ? s.github : null,
        lastInProject: id && project ? { ...s.lastInProject, [project]: id } : s.lastInProject,
      };
    });
  },

  place(id, placement) {
    set((s) => ({ tabs: placeSession(s.tabs, id, placement) }));
  },
}));

// Persist the layout; tell the bridge what is on screen (no notifications for it
// while the window has focus).
let lastVisible = "";
useApp.subscribe((s, prev) => {
  if (s.tabs !== prev.tabs || s.active !== prev.active) {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ tabs: s.tabs, active: s.active }));
  }
  if (s.sidebarOpen !== prev.sidebarOpen) localStorage.setItem(SIDEBAR_KEY, s.sidebarOpen ? "1" : "0");
  if (s.collapsedProjects !== prev.collapsedProjects) {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(s.collapsedProjects));
  }
  // A project seen for the first time goes after the others.
  if (s.sessions !== prev.sessions || s.tabs !== prev.tabs) {
    const present = allSessions(s.tabs).flatMap((id) => (s.sessions[id] ? [projectOf(s.sessions[id])] : []));
    const order = withNewProjects(s.projectOrder, present);
    if (order !== s.projectOrder) useApp.setState({ projectOrder: order });
  }
  if (s.projectOrder !== prev.projectOrder) {
    localStorage.setItem(PROJECT_ORDER_KEY, JSON.stringify(s.projectOrder));
  }
  if (s.chatViews !== prev.chatViews) localStorage.setItem(CHAT_VIEWS_KEY, JSON.stringify(s.chatViews));
  if (s.usageOpen !== prev.usageOpen) localStorage.setItem(USAGE_OPEN_KEY, s.usageOpen ? "1" : "0");
  if (s.filesOpen !== prev.filesOpen) localStorage.setItem(FILES_KEY, s.filesOpen ? "1" : "0");
  if (s.githubTabs !== prev.githubTabs) localStorage.setItem(GITHUB_TABS_KEY, JSON.stringify(s.githubTabs));
  // The GitHub view in view (not under Home), to come back to it.
  const shown = (x: typeof s) => (x.home ? null : x.github);
  if (shown(s) !== shown(prev)) {
    const project = shown(s);
    if (project) localStorage.setItem(GITHUB_KEY, project);
    else localStorage.removeItem(GITHUB_KEY);
  }
  if (s.filesWidth !== prev.filesWidth) localStorage.setItem(FILES_WIDTH_KEY, String(Math.round(s.filesWidth)));
  if (s.theme !== prev.theme) {
    localStorage.setItem(THEME_KEY, s.theme);
    applyTheme(s.theme);
  }
  const visible = visibleSessions(s);
  const key = visible.join(",");
  if (key !== lastVisible || s.epoch !== prev.epoch) {
    lastVisible = key;
    setVisibleSessions(visible).catch(() => {});
  }
});

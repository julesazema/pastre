// User-level operations shared by shortcuts, the palette and the UI.

import { createSession, openFolder, openUrl, previewUrl, recentDirs, request } from "./daemon";
import { IS_DESKTOP, SHELL } from "./platform";
import { findTab, leaves, mergeTab, moveTab, neighbor, sessionToTab, type Placement, type Side } from "./layout";
import {
  profileSpec,
  type Conversation,
  type LaunchSpec,
  type Profile,
  type SessionId,
  type SessionInfo,
} from "./protocol";
import { activeTab, currentProject, projectTabs, useApp, visibleSessions, type DragItem, type MenuItem, showsChat } from "./store";
import { tabProject } from "./sessionText";

const LAST_PROFILE_KEY = "pastre.lastProfile";

export function lastProfileName(): string | null {
  return localStorage.getItem(LAST_PROFILE_KEY);
}

/** Starts a session and shows it: in a new tab unless `placement` says otherwise. */
export async function launch(spec: LaunchSpec, placement: Placement = { kind: "tab" }): Promise<SessionInfo> {
  const info = await createSession(spec);
  if (spec.profile) localStorage.setItem(LAST_PROFILE_KEY, spec.profile);
  useApp.setState((s) => ({ sessions: { ...s.sessions, [info.id]: s.sessions[info.id] ?? info }, launcherOpen: false }));
  const { place, activate } = useApp.getState();
  place(info.id, placement);
  activate(info.id);
  return info;
}

/**
 * Opens the launcher in `project`'s folder; by default the project in view (none
 * on Home: the launcher then offers the folder used last).
 */
export function newSession(project?: string | null) {
  const s = useApp.getState();
  const folder = project === undefined ? (s.home ? null : currentProject(s)) : project;
  useApp.setState({ launcherOpen: true, launcherPreset: folder ? { cwd: folder } : null });
}

/** Starts `profile` in the most recently used folder (or opens the launcher). */
export async function quickLaunch(profile: Profile) {
  const dirs = await recentDirs().catch(() => []);
  if (dirs.length === 0) {
    useApp.setState({ launcherOpen: true });
    return;
  }
  await launch(profileSpec(profile, dirs[0].path)).catch((e) => console.error(e));
}

export function activeId(): SessionId | null {
  return useApp.getState().active;
}

/** Shows or hides the files panel. */
export function toggleFiles() {
  useApp.setState((s) => ({ filesOpen: !s.filesOpen }));
}

/** Opens Home, or goes back to the session that was in view. */
export function toggleHome() {
  const s = useApp.getState();
  if (s.home && s.github) useApp.setState({ home: false });
  else if (s.home && s.active && s.sessions[s.active]) s.activate(s.active);
  else useApp.setState({ home: true });
}

/** Shows a project's GitHub view, giving it a tab in its tab bar. */
export function openGitHub(project: string, issue?: number) {
  useApp.setState((s) => ({
    githubIssue: issue === undefined ? null : { project, number: issue },
    github: project,
    home: false,
    githubTabs: s.githubTabs.includes(project) ? s.githubTabs : [...s.githubTabs, project],
  }));
}

/** Closes a project's GitHub tab; back to its sessions when it was in view. */
export function closeGitHub(project: string) {
  const s = useApp.getState();
  useApp.setState({ githubTabs: s.githubTabs.filter((p) => p !== project) });
  if (s.github !== project) return;
  useApp.setState({ github: null });
  if (projectTabs(s, project).length > 0) selectProject(project);
  else useApp.setState({ home: true });
}

/** Next or previous tab of the current project. */
export function cycleTabs(delta: number) {
  const s = useApp.getState();
  const tabs = projectTabs(s);
  if (tabs.length === 0) return;
  const current = activeTab(s);
  const i = current ? tabs.indexOf(current) : -1;
  s.activate(tabs[(i + delta + tabs.length) % tabs.length].focus);
}

/** Tab `n` of the current project; -1 for the last one. */
export function goToTab(n: number) {
  const s = useApp.getState();
  const tabs = projectTabs(s);
  const tab = n < 0 ? tabs[tabs.length - 1] : tabs[n];
  if (tab) s.activate(tab.focus);
}

/** Shows a project's tabs, back on the pane last used there. */
export function selectProject(project: string) {
  const s = useApp.getState();
  const tabs = projectTabs(s, project);
  if (tabs.length === 0) return;
  const last = s.lastInProject[project];
  const lastTab = last ? tabs.find((t) => leaves(t.root).includes(last)) : undefined;
  s.activate(lastTab ? last : tabs[0].focus);
}

/** Projects that have tabs, in tab order. */
export function projectsWithTabs(): string[] {
  const s = useApp.getState();
  return [...new Set(s.tabs.flatMap((t) => tabProject(t, s.sessions) ?? []))];
}

/** The next or previous project (in sidebar order). */
export function cycleProjects(delta: number) {
  const s = useApp.getState();
  const projects = projectsWithTabs();
  if (projects.length === 0) return;
  const current = activeTab(s);
  const i = current ? projects.indexOf(tabProject(current, s.sessions) ?? "") : -1;
  selectProject(projects[(i + delta + projects.length) % projects.length]);
}

/** Next session that needs the user, waiting ones first, cycling after the active pane. */
export function nextAttention() {
  const { tabs, sessions, active, activate } = useApp.getState();
  const order = tabs.flatMap((t) => leaves(t.root));
  const start = active ? order.indexOf(active) : -1;
  const rotated = [...order.slice(start + 1), ...order.slice(0, start + 1)];
  const pick =
    rotated.find((id) => sessions[id]?.status === "waiting") ??
    rotated.find((id) => sessions[id]?.attention);
  if (pick) activate(pick);
}

// ---- panes --------------------------------------------------------------

/** Opens the launcher for a new pane beside the focused one (same folder and profile). */
export function splitPane(side: Side) {
  const s = useApp.getState();
  const info = s.active ? s.sessions[s.active] : undefined;
  if (!info) {
    useApp.setState({ launcherOpen: true });
    return;
  }
  useApp.setState({
    launcherOpen: true,
    launcherPreset: { cwd: info.spec.cwd, profile: info.spec.profile, placement: { kind: "split", target: info.id, side } },
  });
}

/** Moves the keyboard to the pane on `side`. False if there is none (the key then goes to the terminal). */
export function focusPane(side: Side): boolean {
  const s = useApp.getState();
  const tab = activeTab(s);
  if (!tab || !s.active || tab.zoomed) return false;
  const next = neighbor(tab.root, s.active, side);
  if (next) s.activate(next);
  return next !== null;
}

/** Shows only the focused pane, or all again. False in a tab without splits. */
export function toggleZoom(): boolean {
  const s = useApp.getState();
  const tab = activeTab(s);
  if (!tab || leaves(tab.root).length < 2) return false;
  useApp.setState({ tabs: s.tabs.map((t) => (t === tab ? { ...t, zoomed: !t.zoomed } : t)) });
  return true;
}

/** Takes a pane out of its tab into a tab of its own, right after it. */
export function movePaneToNewTab(id: SessionId | null = activeId()) {
  const s = useApp.getState();
  const tab = id ? findTab(s.tabs, id) : undefined;
  if (!id || !tab || leaves(tab.root).length < 2) return;
  s.place(id, { kind: "tab", index: s.tabs.indexOf(tab) + 1 });
  s.activate(id);
}

/** Shows session `id` (from another tab) beside the focused pane. */
export function bringBeside(id: SessionId, side: Side = "right") {
  const s = useApp.getState();
  if (!s.active || id === s.active) return;
  s.place(id, { kind: "split", target: s.active, side });
  s.activate(id);
}

// ---- drag and drop ------------------------------------------------------

/** MIME type of tab and pane drags (the item itself is in the store's `dragging`). */
export const LAYOUT_DRAG = "application/x-pastre-layout";

let dragTimer: number | undefined;

export function startDrag(e: { dataTransfer: DataTransfer }, item: DragItem) {
  e.dataTransfer.setData(LAYOUT_DRAG, item.id);
  e.dataTransfer.effectAllowed = "move";
  // After the browser took its picture of the dragged element (it fades in hand).
  dragTimer = window.setTimeout(() => useApp.setState({ dragging: item }));
}

export function endDrag() {
  window.clearTimeout(dragTimer);
  useApp.setState({ dragging: null });
}

/** Dropped in the tab bar before tab `before` (null: at the end). */
export function dropInTabBar(item: DragItem, before: string | null) {
  const s = useApp.getState();
  if (item.kind === "tab") {
    useApp.setState({ tabs: moveTab(s.tabs, item.id, before) });
  } else {
    useApp.setState({ tabs: sessionToTab(s.tabs, item.id, before) });
    s.activate(item.id);
  }
}

/** Whether `item` can be dropped beside pane `target`. */
export function canDropOnPane(item: DragItem, target: SessionId): boolean {
  if (item.kind === "pane") return item.id !== target;
  const tab = useApp.getState().tabs.find((t) => t.id === item.id);
  return !!tab && !leaves(tab.root).includes(target);
}

/** Dropped on pane `target`, on its `side`: the tab (all its panes) or the pane goes there. */
export function dropOnPane(item: DragItem, target: SessionId, side: Side) {
  if (!canDropOnPane(item, target)) return;
  const s = useApp.getState();
  if (item.kind === "tab") {
    const tab = s.tabs.find((t) => t.id === item.id)!;
    useApp.setState({ tabs: mergeTab(s.tabs, item.id, target, side) });
    s.activate(tab.focus);
  } else {
    s.place(item.id, { kind: "split", target, side });
    s.activate(item.id);
  }
}

/** The side of a box nearest to a point: where a dropped pane goes. */
export function sideAt(box: DOMRect, x: number, y: number): Side {
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const near: [number, Side][] = [
    [fx, "left"],
    [1 - fx, "right"],
    [fy, "up"],
    [1 - fy, "down"],
  ];
  return near.reduce((a, b) => (b[0] < a[0] ? b : a))[1];
}

// ---- closing ------------------------------------------------------------

/** Another open session (not being closed) runs in the worktree at `path`. */
function worktreeStillUsed(path: string, except: SessionId[]): boolean {
  const { sessions, closing } = useApp.getState();
  return Object.values(sessions).some(
    (s) => !except.includes(s.id) && !closing.includes(s.id) && s.status !== "exited" && s.worktree?.path === path,
  );
}

/** Stops running sessions and forgets exited ones; then asks about their worktrees. */
function stopSessions(infos: SessionInfo[]) {
  const ids = infos.map((i) => i.id);
  const paths = [...new Set(infos.flatMap((i) => (i.worktree ? [i.worktree.path] : [])))];
  const orphaned = paths.filter((p) => !worktreeStillUsed(p, ids));
  useApp.setState((s) => ({
    closing: [...s.closing, ...ids],
    // Worktrees left without sessions: decide what happens to them.
    worktreeQueue: [...s.worktreeQueue, ...orphaned.filter((p) => !s.worktreeQueue.includes(p))],
  }));
  for (const info of infos) {
    const method = info.status === "exited" ? "remove" : "kill";
    request({ method, params: { session: info.id } }).catch(() => {});
  }
}

function worktreeNote(infos: SessionInfo[]): string {
  const branches = [...new Set(infos.flatMap((i) => (i.worktree ? [i.worktree.branch] : [])))];
  const what = infos.every((i) => !i.worktree || i.worktree.pull) ? "keep or delete" : "keep, merge or delete";
  return branches.length ? ` Then you can ${what} the worktree (${branches.join(", ")}).` : "";
}

/** Edits a session's name in its tab (or pane header) or in its sidebar row. */
export function startRename(id: SessionId, where: "tabs" | "sidebar" = "tabs") {
  useApp.setState({ renaming: { id, in: where } });
}

/** Opens a right-click menu where `e` happened. */
export function openContextMenu(e: { clientX: number; clientY: number; preventDefault(): void }, items: MenuItem[]) {
  e.preventDefault();
  useApp.setState({ contextMenu: { x: e.clientX, y: e.clientY, items } });
}

/** Forgets an exited session, with nothing to undo (one Pastre ran itself). */
export function forgetSession(id: SessionId) {
  const info = useApp.getState().sessions[id];
  if (info?.status === "exited") stopSessions([info]);
}

/** What the shells last asked about run (for the question when closing them). */
const running = new Map<SessionId, string>();

function isPlainShell(info: SessionInfo): boolean {
  return info.agent === "custom" && !info.spec.command?.length;
}

/**
 * Whether nothing is lost by closing it without asking: it has stopped, an agent
 * sits at its prompt (its conversation resumes), or a shell runs nothing (the
 * daemon looks: a quiet shell may still run a build or an editor). A shell is
 * then reopened in its current folder, set in `folders`.
 */
async function closesQuietly(info: SessionInfo, folders: Map<SessionId, string>): Promise<boolean> {
  if (info.status === "exited") return true;
  if (!isPlainShell(info)) return info.status === "idle" && info.agent !== "custom";
  try {
    const reply = await request({ method: "running", params: { session: info.id } });
    if (reply.kind !== "running") return false; // an older daemon can't tell
    if (reply.program) {
      running.set(info.id, reply.program);
      return false;
    }
    if (reply.cwd) folders.set(info.id, reply.cwd);
    return true;
  } catch {
    return false;
  }
}

/** Closes them at once when nothing is lost (see `closesQuietly`); false when it should ask. */
async function closedQuietly(infos: SessionInfo[]): Promise<boolean> {
  if (orphansWorktree(infos)) return false;
  const folders = new Map<SessionId, string>();
  const quiet = await Promise.all(infos.map((i) => closesQuietly(i, folders)));
  if (!quiet.every(Boolean)) return false;
  const s = useApp.getState();
  // Gone or already closing meanwhile (a double click): nothing more to do.
  if (infos.some((i) => !s.sessions[i.id] || s.closing.includes(i.id))) return true;
  closeWithUndo(infos.map((i) => (folders.has(i.id) ? { ...i, spec: { ...i.spec, cwd: folders.get(i.id)! } } : i)));
  return true;
}

/** Closing these would leave a worktree without sessions (which then asks what to do with it). */
function orphansWorktree(infos: SessionInfo[]): boolean {
  const ids = infos.map((i) => i.id);
  return infos.some((i) => i.worktree && !worktreeStillUsed(i.worktree.path, ids));
}

/** Closes sessions without asking, with a moment to reopen them where they were. */
function closeWithUndo(infos: SessionInfo[]) {
  const s = useApp.getState();
  const tab = findTab(s.tabs, infos[0].id);
  const index = tab ? s.tabs.indexOf(tab) : undefined;
  stopSessions(infos);
  useApp.setState({
    toast: {
      text: infos.length === 1 ? `Closed “${infos[0].name}”` : `Closed ${infos.length} sessions`,
      action: { label: "Reopen", run: () => void reopenSessions(infos, index) },
    },
  });
}

/** Starts closed sessions again (resuming their conversations), back in one tab at `index`. */
async function reopenSessions(infos: SessionInfo[], index?: number) {
  let first: SessionId | null = null;
  for (const info of infos) {
    const spec: LaunchSpec = { ...info.spec, name: info.name, resume: info.agent_session_id ?? null };
    try {
      const fresh = await launch(spec, first ? { kind: "split", target: first, side: "right" } : { kind: "tab", index });
      first ??= fresh.id;
    } catch (e) {
      showToast(`Could not reopen “${info.name}”: ${String(e).replace(/^Error: /, "")}`);
    }
  }
}

export async function closeSession(id: SessionId | null = activeId()) {
  if (!id) return;
  const info = useApp.getState().sessions[id];
  if (!info || useApp.getState().closing.includes(id)) return;
  running.delete(id);
  if (await closedQuietly([info])) return;
  if (info.status === "exited") {
    stopSessions([info]);
    return;
  }
  useApp.setState({
    confirm: {
      title: `Stop “${info.name}”?`,
      body:
        (running.has(id)
          ? `“${running.get(id)}” is running in it and will be stopped.`
          : isPlainShell(info)
            ? "The shell and what runs in it will be stopped."
            : "The process will be terminated. Its conversation can still be resumed later.") + worktreeNote([info]),
      confirmLabel: "Stop session",
      onConfirm: () => stopSessions([info]),
    },
  });
}

/** Closes every pane of a tab. */
export function closeTab(tabId: string) {
  const s = useApp.getState();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const infos = leaves(tab.root).flatMap((id) => (s.sessions[id] ? [s.sessions[id]] : []));
  if (infos.length === 1) {
    void closeSession(infos[0].id);
    return;
  }
  void closedQuietly(infos).then((closed) => {
    if (!closed) confirmCloseTab(infos);
  });
}

function confirmCloseTab(infos: SessionInfo[]) {
  const running = infos.filter((i) => i.status !== "exited");
  if (running.length === 0) {
    stopSessions(infos);
    return;
  }
  useApp.setState({
    confirm: {
      title: `Close ${infos.length} panes?`,
      body:
        `${running.length === 1 ? "1 session" : `${running.length} sessions`} will be terminated: ` +
        `${running.map((i) => i.name).join(", ")}. Conversations can still be resumed later.` +
        worktreeNote(infos),
      confirmLabel: running.length === 1 ? "Stop session" : `Stop ${running.length} sessions`,
      onConfirm: () => stopSessions(infos),
    },
  });
}

/**
 * Starts an exited session again with the same settings, resuming the agent's
 * conversation when its id is known. The new session takes the old one's pane.
 */
export function restartSession(id: SessionId) {
  const info = useApp.getState().sessions[id];
  if (!info || restarting.has(id)) return;
  restarting.add(id);
  const failed = (e: unknown) => {
    console.error(e);
    showToast(`Could not restart “${info.name}”: ${String(e).replace(/^Error: /, "")}`);
  };
  // The daemon restarts it once, however many clients ask (each resumes the
  // interrupted sessions it shows); every client then shows the new one in its place.
  request({ method: "restart", params: { session: id } })
    .then((reply) => {
      if (reply.kind === "session") {
        const fresh = reply.session;
        const s = useApp.getState();
        const wasActive = s.active === id;
        useApp.setState((st) => ({ sessions: { ...st.sessions, [fresh.id]: st.sessions[fresh.id] ?? fresh } }));
        // Placed here unless its event came first.
        if (!findTab(useApp.getState().tabs, fresh.id)) useApp.getState().place(fresh.id, { kind: "replace", target: id });
        if (wasActive || useApp.getState().active === fresh.id) useApp.getState().activate(fresh.id);
        return;
      }
      const message = reply.kind === "error" ? reply.message : `unexpected reply ${reply.kind}`;
      // Another client restarted it first: its new session shows up here too.
      if (message.includes("already")) return;
      if (!message.includes("does not support")) throw new Error(message);
      // An older daemon: start it again from here.
      const spec: LaunchSpec = { ...info.spec, name: info.name, resume: info.agent_session_id ?? null };
      return launch(spec, { kind: "replace", target: id }).then(() =>
        request({ method: "remove", params: { session: id } }),
      );
    })
    .catch(failed)
    .finally(() => restarting.delete(id));
}
const restarting = new Set<SessionId>();

/**
 * Sessions stopped by a daemon restart or a reboot come back in their tabs, and
 * resume by themselves the first time they are shown: agent conversations, and
 * plain shells. Other commands wait for the Restart button.
 */
const autoResumed = new Set<SessionId>();
useApp.subscribe((s) => {
  if (s.connection !== "connected") return;
  for (const id of visibleSessions(s)) {
    const info = s.sessions[id];
    if (!info?.interrupted || info.status !== "exited" || autoResumed.has(id) || s.closing.includes(id)) continue;
    const plainShell = info.agent === "custom" && !info.spec.command?.length;
    if (!info.agent_session_id && !plainShell) continue;
    autoResumed.add(id); // once: a failure leaves the banner
    restartSession(id);
  }
});

/**
 * Resumes a conversation found on this computer in a new tab, with the last used
 * profile of that agent (else the first one), or shows the session already running it.
 */
export async function resumeConversation(c: Conversation): Promise<void> {
  if (c.open_in && useApp.getState().sessions[c.open_in]) {
    useApp.getState().activate(c.open_in);
    useApp.setState({ conversationsOpen: false });
    return;
  }
  const profiles = useApp.getState().profiles.filter((p) => p.agent === c.agent);
  const profile = profiles.find((p) => p.name === lastProfileName()) ?? profiles[0];
  const spec: LaunchSpec = profile ? profileSpec(profile, c.cwd) : { agent: c.agent, cwd: c.cwd };
  spec.resume = c.id;
  spec.name = c.title.length > 40 ? c.title.slice(0, 39) + "…" : c.title;
  await launch(spec);
  useApp.setState({ conversationsOpen: false });
}

/** Opens what a session serves on `port` in a browser (from a phone, through the tailnet). */
export async function openPort(port: number) {
  const failed = (e: unknown) => {
    const why = String(e).replace(/^Error: /, "");
    const old = why.includes("does not support");
    const text = old ? "Update Pastre on the computer to open ports from here" : `Cannot open port ${port}: ${why}`;
    useApp.setState({ toast: { text, action: { label: "OK", run: () => {} } } });
  };
  try {
    const url = await previewUrl(port);
    if (IS_DESKTOP || SHELL) return await openUrl(url);
    // Safari opens windows only right after a tap: if the answer came too late, one more tap.
    if (!window.open(url, "_blank")) {
      useApp.setState({ toast: { text: `Port ${port} is ready`, action: { label: "Open", run: () => window.open(url, "_blank") } } });
    }
  } catch (e) {
    failed(e);
  }
}

/** Menu entries that open a session's ports. */
export function portItems(info: SessionInfo): MenuItem[] {
  if (info.status === "exited") return [];
  return (info.ports ?? []).map((port) => ({ label: `Open localhost:${port}`, hint: "in the browser", run: () => void openPort(port) }));
}

/** A short message at the bottom of the window. */
export function showToast(message: string) {
  useApp.setState({ toast: message });
}

/** Shows a folder (by default the focused session's) in the file manager. */
export function revealFolder(path?: string) {
  const s = useApp.getState();
  const target = path ?? (s.active ? s.sessions[s.active]?.cwd : undefined);
  if (!target) return;
  openFolder(target).catch((e) => showToast(String(e).replace(/^Error: /, "")));
}

/** Switches a claude session (by default the focused one) between its conversation and its terminal. */
export function toggleChat(id = useApp.getState().active) {
  const s = useApp.getState();
  const info = id ? s.sessions[id] : undefined;
  if (!info) return;
  if (info.agent !== "claude") return showToast("Only Claude sessions have a conversation view");
  useApp.setState({ chatViews: { ...s.chatViews, [info.id]: !showsChat(s, info) } });
}

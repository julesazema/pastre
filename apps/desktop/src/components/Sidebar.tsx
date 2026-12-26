import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ChevronRight,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  Gauge,
  GitBranch,
  GitPullRequest,
  History,
  Home,
  PanelLeftClose,
  Plus,
  Smartphone,
  Settings,
} from "lucide-react";
import { closeSession, openContextMenu, openGitHub, openPort, portItems, revealFolder, selectProject, showToast, startRename } from "../actions";
import { openUrl, recentDirs } from "../daemon";
import { needsAttention, pullOf, pullState, sessionBranch, useProjectGitHub } from "../githubState";
import { baseName, duration, tildePath, useNow } from "../format";
import type { RecentDir, SessionInfo } from "../protocol";
import { byProject, needsYou, projectOf, stateFor, stateLine, stateText } from "../sessionText";
import { IS_DESKTOP, SHELL, setLayout } from "../platform";
import { moveProject } from "../projectOrder";
import { currentProject, mainView, sessionInView, useApp } from "../store";
import { GitHubMark } from "./GitHubMark";
import { StatusDot } from "./StatusDot";
import { RenameInput } from "./TabBar";
import { UsagePanel } from "./UsagePanel";

function newSessionIn(cwd: string) {
  useApp.setState({ launcherOpen: true, launcherPreset: { cwd } });
}

/** Moves a project before another (the end when null), in the order every list uses. */
function placeProject(path: string, before: string | null) {
  useApp.setState((s) => ({ projectOrder: moveProject(s.projectOrder, path, before) }));
}

function toggleProject(path: string) {
  useApp.setState((s) => ({
    collapsedProjects: s.collapsedProjects.includes(path)
      ? s.collapsedProjects.filter((p) => p !== path)
      : [...s.collapsedProjects, path],
  }));
}

/** Folds (or unfolds) every project shown; folded projects not shown stay folded. */
function setAllProjects(paths: string[], collapsed: boolean) {
  useApp.setState((s) => {
    const others = s.collapsedProjects.filter((p) => !paths.includes(p));
    return { collapsedProjects: collapsed ? [...others, ...paths] : others };
  });
}

export function Sidebar() {
  const sessions = useApp((s) => s.sessions);
  const tabs = useApp((s) => s.tabs);
  const home = useApp((s) => s.home);
  const current = useApp(currentProject);
  const epoch = useApp((s) => s.epoch);
  const collapsed = useApp((s) => s.collapsedProjects);
  const [recent, setRecent] = useState<RecentDir[]>([]);
  const projectOrder = useApp((s) => s.projectOrder);
  const groups = byProject(tabs, sessions, projectOrder);
  // Dragging a project: which one, and the one it would go before (null: the end).
  const [draggedProject, setDraggedProject] = useState<string | null>(null);
  const [dropBefore, setDropBefore] = useState<string | null | undefined>(undefined);
  const draggedAt = groups.findIndex((g) => g.path === draggedProject);
  const noop =
    draggedAt >= 0 && (dropBefore === groups[draggedAt].path || dropBefore === (groups[draggedAt + 1]?.path ?? null));
  const marker = draggedProject === null || noop ? undefined : dropBefore;
  const endDrag = () => {
    setDraggedProject(null);
    setDropBefore(undefined);
  };
  const count = Object.keys(sessions).length;
  const waiting = Object.values(sessions).filter(needsYou).length;

  // Refresh recent folders when sessions come and go.
  useEffect(() => {
    recentDirs()
      .then(setRecent)
      .catch(() => {});
  }, [epoch, count]);

  const shown = new Set(groups.map((g) => g.path));
  const idleProjects = recent
    .filter((d) => !shown.has(d.path) && ![...shown].some((p) => d.path.startsWith(p + "/")))
    .slice(0, 6);

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <span className="brand">Pastre</span>
        {!IS_DESKTOP && !SHELL && (
          <button className="icon-button" title="Phone layout" aria-label="Phone layout" onClick={() => setLayout(null)}>
            <Smartphone size={16} />
          </button>
        )}
        <button
          className="icon-button"
          title="Hide sidebar (Ctrl+Shift+B)"
          onClick={() => useApp.setState({ sidebarOpen: false })}
        >
          <PanelLeftClose size={16} />
        </button>
      </div>

      <nav className="sidebar-nav">
        <button className={`nav-item${home ? " selected" : ""}`} onClick={() => useApp.setState({ home: true })}>
          <Home size={15} /> Home
          {waiting > 0 && <span className="nav-badge">{waiting}</span>}
        </button>
        <button className="nav-item" onClick={() => useApp.setState({ launcherOpen: true })}>
          <Plus size={15} /> New session
          <kbd>Ctrl+Shift+T</kbd>
        </button>
        <button className="nav-item" onClick={() => useApp.setState({ conversationsOpen: true })}>
          <History size={15} /> Open conversation
          <kbd>Ctrl+Shift+R</kbd>
        </button>
      </nav>

      <div className="sidebar-scroll">
        <SelectionMark />
        {groups.length > 0 && <div className="sidebar-section">Projects</div>}
        <div
          className={`project-list${marker === null ? " drop-end" : ""}`}
          // The pointer's height among the projects picks the spot.
          onDragOver={(e) => {
            if (!draggedProject) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            let before: string | null = null;
            for (const el of e.currentTarget.querySelectorAll<HTMLElement>("[data-project]")) {
              const box = el.getBoundingClientRect();
              if (e.clientY < box.top + Math.min(box.height, 30) / 2) {
                before = el.dataset.project!;
                break;
              }
            }
            if (before !== dropBefore) setDropBefore(before);
          }}
          onDrop={(e) => {
            if (!draggedProject) return;
            e.preventDefault();
            if (marker !== undefined) placeProject(draggedProject, marker);
            endDrag();
          }}
        >
        {groups.map((g, i) => {
          const folded = collapsed.includes(g.path);
          const paths = groups.map((x) => x.path);
          const classes = [
            "project",
            g.path === current && "current",
            folded && "folded",
            g.path === draggedProject && "dragged",
            g.path === marker && "drop-before",
          ];
          return (
            <div className={classes.filter(Boolean).join(" ")} key={g.path} data-project={g.path}>
              <div
                className="project-head"
                title={`${g.path}\nShow this project's tabs\nDrag to reorder`}
                role="button"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", g.path);
                  setDraggedProject(g.path);
                }}
                onDragEnd={endDrag}
                onClick={() => selectProject(g.path)}
                onDoubleClick={() => toggleProject(g.path)}
                onContextMenu={(e) =>
                  openContextMenu(e, [
                    { label: folded ? "Expand" : "Collapse", run: () => toggleProject(g.path) },
                    ...(i > 0 ? [{ label: "Move up", run: () => placeProject(g.path, paths[i - 1]) }] : []),
                    ...(i < paths.length - 1
                      ? [{ label: "Move down", run: () => placeProject(g.path, paths[i + 2] ?? null) }]
                      : []),
                    { label: "Collapse all projects", run: () => setAllProjects(paths, true) },
                    { label: "Expand all projects", run: () => setAllProjects(paths, false) },
                  ])
                }
              >
                <button
                  className="project-fold"
                  title={folded ? "Show its sessions" : "Hide its sessions"}
                  aria-expanded={!folded}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleProject(g.path);
                  }}
                >
                  <ChevronRight size={13} />
                </button>
                <FolderGit2 size={14} />
                <span className="project-name">{baseName(g.path)}</span>
                {folded && <FoldedSummary sessions={g.sessions} />}
                {IS_DESKTOP && (
                  <button
                    className="icon-button small"
                    title="Open folder in file manager"
                    onClick={(e) => {
                      e.stopPropagation();
                      revealFolder(g.path);
                    }}
                  >
                    <FolderOpen size={13} />
                  </button>
                )}
                <RepoPageButton path={g.path} sessions={g.sessions} />
                <button
                  className="icon-button small"
                  title="New session in this project"
                  onClick={(e) => {
                    e.stopPropagation();
                    newSessionIn(g.path);
                  }}
                >
                  <Plus size={13} />
                </button>
              </div>
              {!folded && g.sessions.map((info) => <SessionRow key={info.id} info={info} />)}
            </div>
          );
        })}
        </div>

        {idleProjects.length > 0 && <div className="sidebar-section">Recent folders</div>}
        {idleProjects.map((d) => (
          <button key={d.path} className="recent-row" title={`New session in ${d.path}`} onClick={() => newSessionIn(d.path)}>
            <FolderOpen size={14} />
            <span className="project-name">{baseName(d.path)}</span>
            <span className="muted small recent-path">{tildePath(d.path)}</span>
          </button>
        ))}
      </div>

      <UsagePanel />

      <div className="sidebar-foot">
        <button className="nav-item" onClick={() => useApp.setState({ worktreesOpen: true })}>
          <GitBranch size={15} /> Worktrees
        </button>
        <UsageButton />
        <button className="icon-button" title="Settings" onClick={() => useApp.setState({ settingsOpen: true })}>
          <Settings size={16} />
        </button>
      </div>
    </aside>
  );
}

/**
 * The tint behind the session in view: one, which slides to the session selected,
 * rather than one drawn on each row.
 */
function SelectionMark() {
  const mark = useRef<HTMLDivElement>(null);
  // Rendered again when the session in view changes (the sidebar itself isn't).
  useApp(sessionInView);
  useApp((s) => s.collapsedProjects);
  const place = useRef(() => {});
  // Re-placed after every render of the sidebar (sessions come, go, move, fold)…
  useLayoutEffect(() => place.current());
  // … and when a project's block changes height, or projects come and go.
  useLayoutEffect(() => {
    const el = mark.current;
    const box = el?.parentElement; // set before this runs, unlike the parent's own ref
    if (!el || !box) return;
    place.current = () => {
      const row = box.querySelector<HTMLElement>(".session-row.selected");
      if (!row) {
        el.classList.remove("shown");
        return;
      }
      const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      const left = row.getBoundingClientRect().left - box.getBoundingClientRect().left;
      // Appearing (from Home, or a folded project): in place at once, then fading in.
      const slide = el.classList.contains("shown");
      el.classList.toggle("no-slide", !slide);
      el.style.transform = `translate(${left}px, ${top}px)`;
      el.style.width = `${row.offsetWidth}px`;
      el.style.height = `${row.offsetHeight}px`;
      if (!slide) void el.offsetHeight; // apply the position before the transition comes back
      el.classList.remove("no-slide");
      el.classList.add("shown");
    };
    const sizes = new ResizeObserver(() => place.current());
    const observe = () => {
      sizes.disconnect();
      for (const child of box.children) sizes.observe(child); // calls place at once
    };
    const children = new MutationObserver(observe);
    children.observe(box, { childList: true });
    observe();
    return () => {
      sizes.disconnect();
      children.disconnect();
    };
  }, []);
  return <div ref={mark} className="selection-mark" aria-hidden />;
}

/** A folded project's sessions, as dots (so one that needs you still shows). */
function FoldedSummary({ sessions }: { sessions: SessionInfo[] }) {
  const waiting = sessions.filter(needsYou).length;
  const title = sessions.map((s) => `${s.name}: ${stateLine(s, Date.now())}`).join("\n");
  return (
    <span className="project-summary" title={title}>
      {sessions.slice(0, 6).map((s) => (
        <StatusDot key={s.id} status={s.status} attention={s.attention} />
      ))}
      {sessions.length > 6 && <span className="project-more">+{sessions.length - 6}</span>}
      {waiting > 0 && <span className="nav-badge">{waiting}</span>}
    </span>
  );
}

function SessionRow({ info }: { info: SessionInfo }) {
  const now = useNow(1000);
  const active = useApp((s) => sessionInView(s) === info.id);
  const renaming = useApp((s) => s.renaming?.id === info.id && s.renaming.in === "sidebar");
  const classes = ["session-row", active && "selected", needsYou(info) && "needs-you", info.status === "exited" && "exited"]
    .filter(Boolean)
    .join(" ");
  const open = () => useApp.getState().activate(info.id);
  const state = stateText(info);
  const ports = (info.status !== "exited" && info.ports) || [];
  const tip = [info.name, state, info.last_turn_ms && `Last turn: ${duration(info.last_turn_ms)}`, info.cwd];
  // A div rather than a button: a button cannot hold the rename field.
  return (
    <div
      className={classes}
      role="button"
      tabIndex={0}
      title={tip.filter(Boolean).join("\n")}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          open();
        }
      }}
      onDoubleClick={() => startRename(info.id, "sidebar")}
      onContextMenu={(e) =>
        openContextMenu(e, [
          { label: "Rename", run: () => startRename(info.id, "sidebar") },
          ...portItems(info),
          { label: "Close", run: () => closeSession(info.id) },
        ])
      }
    >
      <StatusDot status={info.status} attention={info.attention} />
      <span className="session-row-text">
        {renaming ? (
          <RenameInput info={info} className="session-rename" />
        ) : (
          <span className="session-row-head">
            <span className="session-row-name">{info.name}</span>
            <span className="session-row-time">{stateFor(info, now)}</span>
          </span>
        )}
        <span className="session-row-state">{state}</span>
        {/* Its branch, pull request and ports: no line at all without any. */}
        <span className="session-row-meta">
          {info.worktree && (
            <span className="session-row-branch" title={info.worktree.branch}>
              <GitBranch size={11} />
              <span>{info.worktree.branch}</span>
            </span>
          )}
          <PullChip info={info} />
          {ports.map((port) => (
            <button
              key={port}
              className="port-chip"
              title={`Open localhost:${port} in the browser`}
              onClick={(e) => (e.stopPropagation(), void openPort(port))}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {ports.length > 1 || info.worktree ? `:${port}` : `localhost:${port}`}
            </button>
          ))}
        </span>
      </span>
    </div>
  );
}

/** The state of the pull request of the session's branch; opens the project's GitHub view. */
function PullChip({ info }: { info: SessionInfo }) {
  const project = projectOf(info);
  const gh = useProjectGitHub(project);
  const pull = pullOf(info, gh);
  if (!pull) return null;
  const state = pullState(pull);
  return (
    <button
      className={`pr-chip ${state.kind}`}
      title={`Pull request #${pull.number}: ${pull.title}\n${state.text}`}
      onClick={(e) => {
        e.stopPropagation();
        openGitHub(project);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <GitPullRequest size={11} />#{pull.number}
    </button>
  );
}

/** On GitHub: opens the project's GitHub view (Ctrl+click: the repository in the browser).
 *  Elsewhere (GitLab…): opens the remote's page in the browser. Absent without a remote. */
function RepoPageButton({ path, sessions }: { path: string; sessions: SessionInfo[] }) {
  const gh = useProjectGitHub(path);
  const url = gh.repo?.web_url ?? null;
  const shown = useApp((s) => s.github === path && mainView(s) === "github");
  if (!url) return null;
  const browse = () => openUrl(url).catch((err) => showToast(String(err).replace(/^Error: /, "")));
  if (!/^https:\/\/github\.com\//.test(url)) {
    return (
      <button
        className="icon-button small"
        title={`Open ${url.replace(/^https?:\/\//, "")} in the browser`}
        onClick={(e) => {
          e.stopPropagation();
          void browse();
        }}
      >
        <ExternalLink size={13} />
      </button>
    );
  }
  const branches = new Set(sessions.flatMap((s) => sessionBranch(s, gh.repo) ?? []));
  const waiting = needsAttention(gh, branches);
  const why = waiting.map((p) => `#${p.number} ${p.review_requested ? "asks for your review" : pullState(p).text}`);
  return (
    <button
      className={`icon-button small github-button${shown ? " on" : ""}${waiting.length ? " attention" : ""}`}
      title={[`GitHub: ${url.replace(/^https:\/\/github\.com\//, "")}`, ...why, "Ctrl+click: open it in the browser"].join("\n")}
      aria-label="GitHub"
      onClick={(e) => {
        e.stopPropagation();
        if (e.ctrlKey || e.metaKey) void browse();
        else openGitHub(path);
      }}
    >
      <GitHubMark size={13} />
    </button>
  );
}

/** Shows or hides the usage block above it. */
function UsageButton() {
  const open = useApp((s) => s.usageOpen);
  return (
    <button
      className={`icon-button${open ? " active" : ""}`}
      title={open ? "Hide usage" : "Show usage"}
      aria-pressed={open}
      onClick={() => useApp.setState({ usageOpen: !open })}
    >
      <Gauge size={16} />
    </button>
  );
}

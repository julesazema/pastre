import { useEffect, useState } from "react";
import { ArrowRight, FolderGit2, FolderOpen, GitBranch, History, ListTree, Play, Plus, Square, X } from "lucide-react";
import { closeSession, launch, quickLaunch, resumeConversation, revealFolder } from "../actions";
import { listConversations, listWorktrees, recentDirs } from "../daemon";
import { ago, baseName, duration, tildePath, useNow } from "../format";
import { allSessions } from "../layout";
import { AGENT_LABEL, profileSpec, type Conversation, type RecentDir, type SessionInfo, type WorktreeInfo } from "../protocol";
import { byProject, needsYou, projectOf, stateLine } from "../sessionText";
import { IS_DESKTOP } from "../platform";
import { useApp } from "../store";
import { AssignedIssues } from "./AssignedIssues";
import { StatusDot } from "./StatusDot";
import { worktreeSummary } from "./Worktrees";

/** Overview: what needs you, every session, and ways to start. */
export function Home() {
  const sessions = useApp((s) => s.sessions);
  const tabs = useApp((s) => s.tabs);
  const projectOrder = useApp((s) => s.projectOrder);
  const profiles = useApp((s) => s.profiles);
  const epoch = useApp((s) => s.epoch);
  const connected = useApp((s) => s.connection === "connected");
  const now = useNow(1000);
  const [recent, setRecent] = useState<RecentDir[]>([]);
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const count = Object.keys(sessions).length;

  useEffect(() => {
    if (!connected) return;
    recentDirs().then(setRecent).catch(() => {});
    listConversations({ limit: 8 }).then(setConvs).catch(() => setConvs([]));
    listWorktrees().then(setWorktrees).catch(() => {});
  }, [connected, epoch, count]);

  const ordered = allSessions(tabs).flatMap((id) => (sessions[id] ? [sessions[id]] : []));
  const urgent = ordered
    .filter(needsYou)
    .sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting"));
  const folders = [...new Set([...ordered.map(projectOf), ...recent.slice(0, 6).map((d) => d.path)])];
  const working = ordered.filter((s) => s.status === "working").length;
  const pendingWorktrees = worktrees.filter((w) => w.exists && w.sessions.length === 0 && (w.changes > 0 || (w.pull ? (w.unsaved ?? 0) : w.ahead) > 0));
  const otherConvs = (convs ?? []).filter((c) => !c.open_in).slice(0, 6);
  // The other sessions, by project as in the sidebar.
  const groups = byProject(tabs, sessions, projectOrder)
    .map((g) => ({ ...g, sessions: g.sessions.filter((s) => !needsYou(s)) }))
    .filter((g) => g.sessions.length > 0);

  return (
    <div className="home">
      <div className="home-inner">
        <header className="home-header">
          <div>
            <h1>Home</h1>
            <p className="muted">
              {count === 0
                ? "No sessions running. Start an agent or pick up a conversation."
                : [
                    `${count} session${count === 1 ? "" : "s"}`,
                    working && `${working} working`,
                    urgent.length && `${urgent.length} need${urgent.length === 1 ? "s" : ""} you`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </p>
          </div>
          <div className="home-actions">
            <button className="primary" onClick={() => useApp.setState({ launcherOpen: true })}>
              <Plus size={15} /> New session
            </button>
            <button onClick={() => useApp.setState({ conversationsOpen: true })}>
              <History size={15} /> Open conversation
            </button>
          </div>
        </header>

        {urgent.length > 0 && (
          <section>
            <h2>Needs you</h2>
            <div className="card-grid">
              {urgent.map((info) => (
                <SessionCard key={info.id} info={info} now={now} showProject />
              ))}
            </div>
          </section>
        )}

        <AssignedIssues folders={folders} />

        {ordered.length > 0 && (
          <section>
            <h2>Sessions</h2>
            {groups.map((g) => (
              <div className="project-block" key={g.path}>
                <div className="project-head">
                  <FolderGit2 size={14} className="muted" />
                  <span className="strong">{baseName(g.path)}</span>
                  <span className="muted small">{tildePath(g.path)}</span>
                  <button
                    className="project-add"
                    title={`New session in ${tildePath(g.path)}`}
                    onClick={() => useApp.setState({ launcherOpen: true, launcherPreset: { cwd: g.path } })}
                  >
                    <Plus size={13} />
                  </button>
                </div>
                <div className="card-grid">
                  {g.sessions.map((info) => (
                    <SessionCard key={info.id} info={info} now={now} />
                  ))}
                </div>
              </div>
            ))}
            {groups.length === 0 && <p className="muted small">All of them are above.</p>}
          </section>
        )}

        {pendingWorktrees.length > 0 && (
          <section>
            <h2>Worktrees to review</h2>
            <div className="list">
              {pendingWorktrees.map((w) => (
                <div className="list-row" key={w.path}>
                  <GitBranch size={15} className="muted" />
                  <span className="list-main">
                    <span className="strong">{w.branch}</span>
                    <span className="muted small"> · {baseName(w.repo)} · {worktreeSummary(w)}</span>
                  </span>
                  <button onClick={() => useApp.setState({ worktreeQueue: [w.path] })}>{w.pull ? "Delete…" : "Merge / delete…"}</button>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="home-columns">
          <section>
            <h2>Start in a recent folder</h2>
            {recent.length === 0 && <p className="muted small">Folders you start sessions in show up here.</p>}
            <div className="list">
              {recent.slice(0, 6).map((d) => (
                <div className="list-row" key={d.path}>
                  <FolderOpen size={15} className="muted" />
                  <span className="list-main" title={d.path}>
                    <span className="strong">{baseName(d.path)}</span>
                    <span className="muted small"> {tildePath(d.path)}</span>
                  </span>
                  <span className="chips">
                    {profiles.slice(0, 3).map((p) => (
                      <button
                        key={p.name}
                        className="chip"
                        title={`Start ${p.name} here`}
                        onClick={() => launch(profileSpec(p, d.path)).catch((e) => console.error(e))}
                      >
                        <Play size={11} /> {p.name}
                      </button>
                    ))}
                  </span>
                </div>
              ))}
            </div>
            {recent.length === 0 && profiles.length > 0 && (
              <div className="chips">
                {profiles.slice(0, 3).map((p) => (
                  <button key={p.name} className="chip" onClick={() => void quickLaunch(p)}>
                    <Play size={11} /> {p.name}
                  </button>
                ))}
              </div>
            )}
          </section>

          <section>
            <h2>
              Recent conversations
              <button className="link" onClick={() => useApp.setState({ conversationsOpen: true })}>
                All <ArrowRight size={12} />
              </button>
            </h2>
            {convs === null && <p className="muted small">Looking for conversations…</p>}
            {convs !== null && otherConvs.length === 0 && <p className="muted small">No other conversations found.</p>}
            <div className="list">
              {otherConvs.map((c) => (
                <button
                  className="list-row clickable"
                  key={`${c.agent}:${c.id}`}
                  title={`Resume in ${c.cwd}`}
                  onClick={() => resumeConversation(c).catch((e) => console.error(e))}
                >
                  <span className={`agent-badge ${c.agent}`}>{AGENT_LABEL[c.agent]}</span>
                  <span className="list-main">
                    <span className="strong">{c.title}</span>
                    <span className="muted small">
                      {" "}
                      {baseName(c.cwd)} · {ago(c.last_active_ms, now)}
                      {c.recently_active ? " · open elsewhere?" : ""}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        </div>

        <p className="muted small home-tip">
          <kbd>Ctrl+Shift+P</kbd> commands · <kbd>Ctrl+Shift+H</kbd> home · <kbd>Ctrl+Shift+B</kbd> sidebar ·{" "}
          <kbd>F1</kbd> all shortcuts
        </p>
      </div>
    </div>
  );
}

/** A session: what it is doing, the last thing asked of it; actions show on hover. */
function SessionCard({ info, now, showProject = false }: { info: SessionInfo; now: number; showProject?: boolean }) {
  const project = projectOf(info);
  const exited = info.status === "exited";
  const classes = ["session-card", info.status, needsYou(info) && "needs-you"].filter(Boolean).join(" ");
  const open = () => useApp.getState().activate(info.id);
  return (
    <div
      className={classes}
      onClick={open}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && open()}
      role="button"
      tabIndex={0}
    >
      <div className="card-top">
        <StatusDot status={info.status} attention={info.attention} />
        <span className="card-name">{info.name}</span>
        <span className="card-age" title="Running for">
          {duration(now - info.created_at_ms)}
        </span>
        <div className="card-actions" onClick={(e) => e.stopPropagation()}>
          <button className="card-action" title="Activity" onClick={() => useApp.setState({ historyFor: info.id })}>
            <ListTree size={13} />
          </button>
          {IS_DESKTOP && (
            <button className="card-action" title={`Open ${tildePath(info.cwd)} in the file manager`} onClick={() => revealFolder(info.cwd)}>
              <FolderOpen size={13} />
            </button>
          )}
          <button className="card-action" title={exited ? "Close" : "Stop"} onClick={() => closeSession(info.id)}>
            {exited ? <X size={14} /> : <Square size={11} />}
          </button>
        </div>
      </div>
      <div className={`card-state ${info.status}${info.attention ? " attention" : ""}`}>{stateLine(info, now)}</div>
      {info.last_prompt && (
        <div className="card-prompt" title={info.last_prompt}>
          {info.last_prompt}
        </div>
      )}
      <div className="card-foot">
        <span className={`agent-badge ${info.agent}`}>{AGENT_LABEL[info.agent]}</span>
        {showProject && <span title={project}>{baseName(project)}</span>}
        {info.worktree && <span className="branch-chip">⎇ {info.worktree.branch}</span>}
      </div>
    </div>
  );
}

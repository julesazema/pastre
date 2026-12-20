// The GitHub view of a project, in place of its terminals: pull requests, issues,
// roadmap (milestones, GitHub projects), workflow runs and releases. The daemon
// asks GitHub through the user's `gh`. Each page is kept once read, so it shows at
// once and refreshes behind.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { create } from "zustand";
import {
  ArrowLeft,
  BookOpen,
  ChartGantt,
  ChevronRight,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Columns3,
  ExternalLink,
  FileDiff,
  GitCommitHorizontal,
  GitPullRequest,
  LoaderCircle,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import { launch, lastProfileName, showToast } from "../actions";
import {
  github,
  githubAct,
  githubIssue,
  githubJobLog,
  githubPull,
  githubRerun,
  githubRun,
  listDir,
  openFile,
  openUrl,
  readFile,
  repoInfo,
  sendInput,
  worktreeAction,
} from "../daemon";
import { ago, baseName, duration } from "../format";
import {
  profileSpec,
  type GhAction,
  type GhCheckRow,
  type GhEvent,
  type GhIssue,
  type GhIssueDetail,
  type GhItem,
  type GhJob,
  type GhPageData,
  type GhPull,
  type GhPullDetail,
  type GhRelease,
  type GhRepo,
  type GhReviewThread,
  type GhRun,
  type GhUnreleased,
  type GitHubPage,
  type LaunchSpec,
  type SessionInfo,
  type WorktreeSpec,
} from "../protocol";
import { projectOf } from "../sessionText";
import { useApp } from "../store";
import { pasteWhenReady } from "../terminals";
import { pullBranch, reviewAgainPrompt, reviewBranch, reviewPrompt, workPrompt } from "../githubPrompts";
import { groupChecks, rerunnable, type CheckStep } from "../githubChecks";
import { byMilestone, focusIssues, inProgress, type Focus } from "../githubOrder";
import { isUnread, markPullRead, pullState, recordIssues, recordPulls, useProjectGitHub, useSeenPulls } from "../githubState";
import { IS_DESKTOP } from "../platform";
import { plainMarkdown } from "../markdown";
import { Markdown, MarkdownFiles } from "./Markdown";
import { Avatar } from "./Avatar";
import { kept } from "../kept";
import { Act, Composer, MergeBox, ThreadActions } from "./GitHubActions";
import { Changes, type ChangeTarget } from "./GitHubChanges";
import { GitHubTimeline } from "./GitHubTimeline";
import { GitHubMark } from "./GitHubMark";
import "./GitHubView.css";

/** A page of the view: the overview (the issue in progress, what is current, the README)
 * and the others, each what the daemon reads for it. */
type View = "overview" | GitHubPage;

const PAGES: { id: View; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "issues", label: "Issues" },
  { id: "pulls", label: "Pull requests" },
  { id: "roadmap", label: "Roadmap" },
  { id: "actions", label: "Actions & releases" },
];

/** Refreshed this often while in view. */
const REFRESH_MS = 2 * 60_000;

type Loaded = { repo: GhRepo; data: GhPageData; at: number };

/** Pages read, by project and page, kept while Pastre runs. */
const cache = new Map<string, Loaded>();
/** What a page reads: the overview, the issues. */
const reads = (view: View): GitHubPage => (view === "overview" ? "issues" : view);

/** The page last shown, by project (kept across restarts). */
const lastPage = kept<View>("pastre.githubView", ["overview", "issues", "pulls", "roadmap", "actions"]);

function errorText(e: unknown): string {
  return String(e).replace(/^Error: /, "");
}

function browse(url: string) {
  openUrl(url).catch((e) => showToast(errorText(e)));
}

export function GitHubView() {
  const project = useApp((s) => s.github);
  if (!project) return null;
  return <ProjectGitHub key={project} project={project} />;
}

/** A project's GitHub view; `phone`: inside the phone's layer, below its own header. */
export function ProjectGitHub({ project, phone = false }: { project: string; phone?: boolean }) {
  const [page, setPage] = useState<View>(() => lastPage.get(project) ?? "overview");
  const [loaded, setLoaded] = useState<Loaded | undefined>(() => cache.get(`${project}|${reads(page)}`));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [opened, setOpened] = useState<Opened | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const scrolled = useRef(0);
  const links = useSessionLinks(project);
  // The pull requests, read in the background whatever the page: their count and what is unread.
  const watched = useProjectGitHub(project);
  const seen = useSeenPulls();
  const unread = watched.pulls?.some((p) => isUnread(project, p, seen)) ?? false;
  const open = useCallback((item: Opened) => {
    if (root.current) scrolled.current = root.current.scrollTop;
    setOpened(item);
  }, []);
  const close = useCallback(() => setOpened(null), []);
  // Back where the page was.
  useLayoutEffect(() => {
    if (!opened && root.current) root.current.scrollTop = scrolled.current;
  }, [opened]);
  // Another project, another page: nothing stays open.
  useEffect(() => setOpened(null), [project, page]);
  // Except the issue the view was opened for.
  const asked = useApp((s) => (s.githubIssue?.project === project ? s.githubIssue.number : null));
  useEffect(() => {
    if (asked === null) return;
    setOpened({ kind: "issue", number: asked });
    useApp.setState({ githubIssue: null });
  }, [asked]);

  const load = useCallback(
    (which: GitHubPage) => {
      setLoading(true);
      github(project, which)
        .then(({ repo, data }) => {
          const entry = { repo, data, at: Date.now() };
          cache.set(`${project}|${which}`, entry);
          if (data.page === "pulls") recordPulls(project, data.pulls, repo.viewer, data.total);
          if (data.page === "issues") recordIssues(project, data.issues, repo);
          setError(null);
          setLoaded((current) => (current === undefined || current.data.page === which ? entry : current));
        })
        .catch((e) => setError(errorText(e)))
        .finally(() => setLoading(false));
    },
    [project],
  );

  useEffect(() => {
    lastPage.set(project, page);
    const read = reads(page);
    setLoaded(cache.get(`${project}|${read}`));
    setError(null);
    load(read);
    const timer = window.setInterval(() => load(read), REFRESH_MS);
    const onFocus = () => {
      const at = cache.get(`${project}|${read}`)?.at ?? 0;
      if (Date.now() - at > 30_000) load(read);
    };
    window.addEventListener("focus", onFocus);
    // "Updated N min ago" moves on.
    const clock = window.setInterval(() => setTick((n) => n + 1), 30_000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(clock);
      window.removeEventListener("focus", onFocus);
    };
  }, [project, page, load]);

  const repo = loaded?.repo ?? cache.get(`${project}|pulls`)?.repo;
  const data = loaded?.data.page === reads(page) ? loaded.data : undefined;
  const count = (p: View) => {
    const d = cache.get(`${project}|${reads(p)}`)?.data;
    if (p === "pulls") return d?.page === "pulls" ? d.total : watched.total;
    if (p === "issues" && d?.page === "issues") return d.total;
    return undefined;
  };

  return (
    <div className={`github-view${phone ? " phone" : ""}`} ref={root}>
      <header className="gh-head">
        <div className="gh-title">
          <h1>
            <GitHubMark size={18} />
            {repo?.name ?? baseName(project)}
          </h1>
          <span className="gh-sub">
            {repo
              ? [
                  repo.visibility.charAt(0) + repo.visibility.slice(1).toLowerCase(),
                  repo.default_branch,
                  `signed in as ${repo.viewer} through gh`,
                  loaded && `updated ${ago(loaded.at)}`,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : error
                ? "GitHub could not be read"
                : <Bone width={320} />}
          </span>
        </div>
        <button className="icon-button" title="Refresh" aria-label="Refresh" onClick={() => load(reads(page))} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : undefined} />
        </button>
        {repo && (
          <button className="small-button gh-open" onClick={() => browse(repo.url)}>
            <ExternalLink size={13} />
            Open on GitHub
          </button>
        )}
      </header>
      <nav className="gh-pages" role="tablist" aria-label="GitHub pages">
        {PAGES.map((p) => (
          <button
            key={p.id}
            role="tab"
            aria-selected={page === p.id}
            className={page === p.id ? "on" : ""}
            onClick={() => (p.id === page ? close() : setPage(p.id))}
          >
            {p.label}
            {count(p.id) !== undefined && <span className="gh-count">{count(p.id)}</span>}
            {p.id === "pulls" && unread && <span className="gh-unread" title="Unread on GitHub" aria-label="unread" />}
          </button>
        ))}
      </nav>
      <div className="gh-body">
        {opened && repo && (
          <OpenedItem key={`${opened.kind}${opened.number}`} item={opened} page={page} repo={repo} links={links} project={project} onBack={close} onChanged={() => load(reads(page))} />
        )}
        <OpenItem.Provider value={open}>
          <div className="gh-page" hidden={opened !== null && repo !== undefined}>
            {error && (
              <div className="gh-error">
                {error}
                {data && <span className="gh-muted"> · showing what was read {ago(loaded!.at)}</span>}
              </div>
            )}
            {!data && !error && <PageSkeleton page={page} />}
            {data?.page === "pulls" && repo && (
              <Pulls pulls={data.pulls} total={data.total} repo={repo} links={links} project={project} />
            )}
            {data?.page === "issues" && repo && page === "overview" && (
              <Overview
                issues={data.issues}
                total={data.total}
                repo={repo}
                links={links}
                project={project}
                onAll={() => setPage("issues")}
              />
            )}
            {data?.page === "issues" && repo && page === "issues" && (
              <Issues issues={data.issues} total={data.total} repo={repo} links={links} project={project} />
            )}
            {data?.page === "roadmap" && repo && (
              <Roadmap data={data} repo={repo} links={links} project={project} phone={phone} />
            )}
            {data?.page === "actions" && repo && (
              <Actions data={data} repo={repo} links={links} project={project} onChanged={() => load("actions")} />
            )}
          </div>
        </OpenItem.Provider>
      </div>
    </div>
  );
}

/** The issue or pull request opened, with what the pages read of it already. */
function OpenedItem({
  item,
  page,
  repo,
  links,
  project,
  onBack,
  onChanged,
}: {
  item: Opened;
  page: View;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  onBack: () => void;
  /** Something was done on it: the page under it is out of date. */
  onChanged: () => void;
}) {
  // Issues and pull requests opened from this one (a mention, a linked pull request).
  const [stack, setStack] = useState<Opened[]>([item]);
  const open = useCallback((next: Opened) => setStack((s) => [...s, next]), []);
  const shown = stack[stack.length - 1];
  // Read here: its notification no longer counts as unread.
  useEffect(() => {
    if (shown.kind === "pull") markPullRead(project, shown.number);
  }, [project, shown]);
  const back = stack.length > 1 ? () => setStack((s) => s.slice(0, -1)) : onBack;
  const backTo =
    stack.length > 1
      ? `#${stack[stack.length - 2].number}`
      : (PAGES.find((p) => p.id === page)?.label ?? "Back");
  const pulls = cache.get(`${project}|pulls`)?.data;
  const issues = cache.get(`${project}|issues`)?.data;
  return (
    <OpenItem.Provider value={open}>
      {shown.kind === "pull" ? (
        <PullPage
          key={`p${shown.number}`}
          number={shown.number}
          summary={pulls?.page === "pulls" ? pulls.pulls.find((p) => p.number === shown.number) : undefined}
          repo={repo}
          links={links}
          project={project}
          back={backTo}
          onBack={back}
          onChanged={onChanged}
        />
      ) : (
        <IssuePage
          key={`i${shown.number}`}
          number={shown.number}
          summary={issues?.page === "issues" ? issues.issues.find((i) => i.number === shown.number) : undefined}
          repo={repo}
          links={links}
          project={project}
          back={backTo}
          onBack={back}
          onChanged={onChanged}
        />
      )}
    </OpenItem.Provider>
  );
}

// ---- sessions and branches ----------------------------------------------

export interface SessionLinks {
  /** All of them, the latest first, and the main checkout's branch. */
  all: SessionInfo[];
  head: string | null;
  /** Sessions by the branch they work on. */
  byBranch: Map<string, SessionInfo>;
  /** The session working on a pull request, and the one reviewing it. */
  forPull(pull: { number: number; branch: string; fork?: boolean }): SessionInfo | undefined;
  reviewing(n: number): SessionInfo | undefined;
  /** The session working on issue `n` (on a branch named `issue-<n>-…`). */
  forIssue(n: number): SessionInfo | undefined;
}

/** The project's sessions, by branch: a pull request's branch finds its session. */
export function useSessionLinks(project: string): SessionLinks {
  const sessions = useApp((s) => s.sessions);
  const epoch = useApp((s) => s.epoch);
  const [repo, setRepo] = useState<{ head: string | null } | null>(null);
  useEffect(() => {
    let current = true;
    repoInfo(project)
      .then((r) => current && setRepo(r && { head: r.head }))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [project, epoch]);
  return useMemo(() => {
    const byBranch = new Map<string, SessionInfo>();
    const mine = Object.values(sessions)
      .filter((s) => projectOf(s) === project && s.status !== "exited")
      .sort((a, b) => b.created_at_ms - a.created_at_ms);
    for (const s of mine) {
      // A session outside a worktree works on the main checkout's branch.
      const branch = s.worktree?.branch ?? repo?.head;
      if (branch && !byBranch.has(branch)) byBranch.set(branch, s);
    }
    return {
      all: mine,
      head: repo?.head ?? null,
      byBranch,
      forPull: (p) => byBranch.get(pullBranch(p)),
      reviewing: (n) => mine.find((s) => s.worktree?.pull?.review && s.worktree.pull.number === n),
      forIssue: (n) => [...byBranch].find(([b]) => b === `issue-${n}` || b.startsWith(`issue-${n}-`))?.[1],
    };
  }, [sessions, project, repo]);
}

const STATUS_COLOR: Record<string, string> = {
  working: "var(--working)",
  waiting: "var(--waiting)",
  idle: "var(--idle)",
  starting: "var(--starting)",
  exited: "var(--exited)",
};

export function SessionChip({ info }: { info: SessionInfo }) {
  return (
    <button
      className="gh-chip gh-session"
      title="Show the session"
      onClick={(e) => {
        e.stopPropagation();
        useApp.getState().activate(info.id);
      }}
    >
      <span className="gh-dot" style={{ background: STATUS_COLOR[info.status] }} />
      {info.name}
    </button>
  );
}

/** The claude profile used last, else the first one, else plain claude. */
function claudeSpec(cwd: string): LaunchSpec {
  const profiles = useApp.getState().profiles.filter((p) => p.agent === "claude");
  const profile = profiles.find((p) => p.name === lastProfileName()) ?? profiles[0];
  return profile ? profileSpec(profile, cwd) : { agent: "claude", cwd };
}

/** Starts claude in a worktree and writes `prompt` into it, unsent. */
async function startSession(project: string, name: string, worktree: WorktreeSpec, prompt: string) {
  const info = await launch({ ...claudeSpec(project), name: name.slice(0, 40), worktree });
  pasteWhenReady(info.id, prompt, () => useApp.getState().sessions[info.id]?.status, (d) => sendInput(info.id, d));
}

/** Being started: GitHub is read first, which takes a moment (a second click does nothing). */
const useStarting = create<{ keys: ReadonlySet<string> }>(() => ({ keys: new Set() }));

function startOnce(key: string, start: () => Promise<void>) {
  const { keys } = useStarting.getState();
  if (keys.has(key)) return;
  useStarting.setState({ keys: new Set([...keys, key]) });
  start()
    .catch((e) => showToast(errorText(e)))
    .finally(() => useStarting.setState((s) => ({ keys: new Set([...s.keys].filter((k) => k !== key)) })));
}

function StartButton({ id, label, title, className, onStart }: {
  /** What it starts, once whatever the button. */
  id: string;
  label: string;
  title: string;
  className?: string;
  onStart: () => Promise<void>;
}) {
  const busy = useStarting((s) => s.keys.has(id));
  return (
    <button
      className={className}
      title={title}
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        startOnce(id, onStart);
      }}
    >
      {busy ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}
      {label}
    </button>
  );
}

/** Writes `text` into a running session's prompt (unsent) and shows it. */
function sendTo(info: SessionInfo, text: string) {
  useApp.getState().activate(info.id);
  pasteWhenReady(info.id, text, () => useApp.getState().sessions[info.id]?.status, (d) => sendInput(info.id, d));
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .split("-")
    .slice(0, 5)
    .join("-");
}

// ---- pull requests --------------------------------------------------------

const CHECKS: Record<GhPull["checks"], { label: (p: GhPull) => string; color: string }> = {
  passing: { label: () => "Checks pass", color: "var(--idle)" },
  failing: { label: (p) => `${p.failed_checks.length} check${p.failed_checks.length > 1 ? "s" : ""} failing`, color: "var(--danger)" },
  pending: { label: () => "Checks running", color: "var(--waiting)" },
  none: { label: () => "No checks", color: "var(--muted)" },
};

const CONCLUSION: Record<string, string> = {
  FAILURE: "failed",
  TIMED_OUT: "timed out",
  STARTUP_FAILURE: "failed to start",
  ACTION_REQUIRED: "needs an action",
  ERROR: "error",
};

function reviewText(p: GhPull): { text: string; kind: string } {
  if (p.review_requested) return { text: "Your review is requested", kind: "accent" };
  if (p.review === "approved") return { text: "Approved", kind: "good" };
  if (p.review === "changes_requested") return { text: "Changes requested", kind: "warn" };
  if (p.review === "required") return { text: "Review required", kind: "muted" };
  return { text: p.reviews.length ? "Commented" : "No review yet", kind: "muted" };
}

/** Starts a session on pull request `number`, read whole first: to go on with it, or to review it. */
async function startOnPull(project: string, repo: GhRepo, number: number, what: "work" | "review") {
  const pull = await githubPull(project, number);
  if (pull.fork === undefined) throw new Error("this pastred is too old to start on a pull request: restart it");
  if (pull.state !== "OPEN") throw new Error(`pull request #${number} is ${pull.state.toLowerCase()}`);
  const title = `#${number} ${pull.title}`;
  if (what === "review") {
    const worktree = { branch: reviewBranch(number), base: pull.base, from: { kind: "review", number } as const };
    await startSession(project, `Review ${title}`, worktree, reviewPrompt(pull, repo));
  } else {
    const worktree = { branch: pullBranch(pull), base: pull.base, from: { kind: "pull", number, fork: pull.fork } as const };
    await startSession(project, title, worktree, workPrompt(pull, repo));
  }
}

/** The buttons that start a session on a pull request: what is expected of the user first. */
export function StartOnPull({ number, mine, work, review, repo, project, className }: {
  number: number;
  /** Written by the user: to work on, rather than to review. */
  mine: boolean;
  /** Which to offer: no session does it yet. */
  work: boolean;
  review: boolean;
  repo: GhRepo;
  project: string;
  /** Of the first one, then of the other. */
  className: [string, string];
}) {
  const buttons = [
    { what: "review" as const, label: "Review it", title: "Claude reads a copy of it and tells you what it finds; nothing is posted", shown: review },
    { what: "work" as const, label: "Work on it", title: "Claude goes on with it, on its branch", shown: work },
  ];
  if (mine) buttons.reverse();
  return (
    <>
      {buttons
        .filter((b) => b.shown)
        .map((b, i) => (
          <StartButton
            key={b.what}
            id={`${project}|${b.what}|${number}`}
            label={b.label}
            title={b.title}
            className={className[i]}
            onStart={() => startOnPull(project, repo, number, b.what)}
          />
        ))}
    </>
  );
}

/** The pull request moved since `session` reviewed it: its folder is brought up to date, then what is new is asked. */
async function reviewAgain(session: SessionInfo) {
  const { path, pull } = session.worktree!;
  const { worktree } = await worktreeAction(path, { action: "refresh" });
  if (!worktree?.pull) throw new Error("the review folder could not be brought up to date");
  sendTo(session, reviewAgainPrompt(pull!.number, pull!.head, worktree.pull.head));
}

/** What a pull request's session needs to hear: failed checks, open review comments. */
export function feedbackFor(pull: GhPull, repo: GhRepo): string {
  const lines = [`Pull request #${pull.number} (${pull.title}) on ${repo.name} needs work: ${pull.url}`];
  if (pull.failed_checks.length) {
    lines.push("", "Failed checks:");
    for (const c of pull.failed_checks) {
      lines.push(`- ${c.name}${c.title ? `: ${c.title}` : ""}${c.url ? ` (${c.url})` : ""}`);
    }
    lines.push("Their logs: gh run view <run id> --log-failed (the run id is in the link).");
  }
  if (pull.open_threads.length) {
    lines.push("", "Open review comments:");
    for (const t of pull.open_threads) {
      lines.push(`- ${t.path}${t.line ? `:${t.line}` : ""} (${t.author}): ${t.body.replace(/\s+/g, " ").trim()}`);
    }
  }
  return lines.join("\n");
}

/** Sessions by use: the project's last used one first, then the latest to change. */
function byUse(last: string | undefined) {
  return (a: SessionInfo, b: SessionInfo) =>
    a.id === last ? -1 : b.id === last ? 1 : b.status_changed_at_ms - a.status_changed_at_ms;
}

/** The pull request a session works on (its branch's): the last used session's first. */
function useCurrentPull(project: string, links: SessionLinks, pulls: GhPull[]) {
  const last = useApp((s) => s.lastInProject[project]);
  return useMemo(() => {
    const found = pulls.flatMap((pull) => {
      const session = links.forPull(pull);
      return session ? [{ pull, session }] : [];
    });
    found.sort((a, b) => byUse(last)(a.session, b.session));
    return found[0] ?? null;
  }, [pulls, links, last]);
}

function Pulls({
  pulls,
  total,
  repo,
  links,
  project,
}: {
  pulls: GhPull[];
  total: number;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
}) {
  const [filter, setFilter] = useState<"open" | "review" | "sessions">("open");
  const open = useContext(OpenItem);
  const setOpened = (number: number) => open({ kind: "pull", number });
  const seen = useSeenPulls();
  // At the top, the one a session works on (none when no session does).
  const pick = useCurrentPull(project, links, pulls)?.pull;
  if (pulls.length === 0) {
    return (
      <Empty
        title="No open pull requests"
        text="Pull requests opened from this repository's branches show here, with their checks and reviews."
      />
    );
  }
  const rest = pulls.filter((p) => p !== pick);
  const ours = (p: GhPull) => !!links.forPull(p);
  const shown = rest.filter((p) =>
    filter === "review" ? p.review_requested : filter === "sessions" ? ours(p) : true,
  );
  const filters = [
    { id: "open" as const, label: "Open", n: pick ? total - 1 : total },
    { id: "review" as const, label: "Review requested", n: rest.filter((p) => p.review_requested).length },
    { id: "sessions" as const, label: "From my sessions", n: rest.filter(ours).length },
  ];
  return (
    <div className="gh-list wide">
      {pick && (
        <PullBand pull={pick} repo={repo} links={links} project={project} onOpen={() => setOpened(pick.number)} />
      )}
      {rest.length > 0 && (
        <>
          {pick && <h2 className="gh-overview-title">Other pull requests</h2>}
          <Filters items={filters} value={filter} onChange={setFilter}>
            <span>Open one to read it here: its conversation, checks and reviewers.</span>
          </Filters>
          {shown.map((p) => {
            const session = links.forPull(p);
            const reviewer = links.reviewing(p.number);
            const review = reviewText(p);
            return (
              <div
                key={p.number}
                className="gh-row clickable"
                onClick={() => setOpened(p.number)}
              >
                <GitPullRequest size={16} className={p.draft ? "gh-icon muted" : "gh-icon open"} />
                <span className="gh-row-main">
                  <button className="gh-row-title link" onClick={() => setOpened(p.number)}>
                    {isUnread(project, p, seen) && <span className="gh-unread" title="Unread on GitHub" aria-label="unread" />}
                    {p.title} <span className="gh-muted">#{p.number}</span>
                  </button>
                  <span className="gh-row-meta">
                    <code>{p.branch}</code>
                    <span className="gh-row-author">
                      {p.draft ? "Draft · " : ""}
                      <Avatar login={p.author} url={p.avatars?.[p.author]} size={16} />
                      {p.author} · updated {ago(Date.parse(p.updated_at))}
                    </span>
                  </span>
                  <span className="gh-chips">
                    <span className="gh-chip">
                      <span className="gh-dot" style={{ background: CHECKS[p.checks].color }} />
                      {CHECKS[p.checks].label(p)}
                    </span>
                    <span className={`gh-chip ${review.kind}`}>{review.text}</span>
                    {session && <SessionChip info={session} />}
                    {reviewer && <SessionChip info={reviewer} />}
                  </span>
                </span>
                <span className="gh-comments" title="Comments">
                  <MessageSquare size={13} />
                  {p.comments}
                </span>
                <span className="gh-starts">
                  <StartOnPull
                    number={p.number}
                    mine={p.author === repo.viewer}
                    work={!session}
                    review={!reviewer}
                    repo={repo}
                    project={project}
                    className={["gh-start", "gh-start quiet"]}
                  />
                </span>
              </div>
            );
          })}
          {shown.length === 0 && <div className="gh-empty small">None here.</div>}
        </>
      )}
      {total > pulls.length && (
        <button className="gh-more" onClick={() => browse(`${repo.url}/pulls`)}>
          {total - pulls.length} more on GitHub
        </button>
      )}
    </div>
  );
}

/** The pull request in progress across the top: its checks, its review and every open comment. */
/** The button that sends them: short enough for one line. */
function feedbackLabel(pull: GhPull): string {
  if (pull.failed_checks.length === 0) return "Send the review comments";
  return pull.open_threads.length === 0 ? "Send the failed checks" : "Send failures & comments";
}

function PullBand({
  pull,
  repo,
  links,
  project,
  onOpen,
}: {
  pull: GhPull;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  /** Read it whole, here. */
  onOpen: () => void;
}) {
  const session = links.forPull(pull);
  const reviewer = links.reviewing(pull.number);
  const feedback = pull.failed_checks.length > 0 || pull.open_threads.length > 0;
  const review = reviewText(pull);
  return (
    <section className="gh-current gh-pull" aria-label={`Pull request #${pull.number}, in progress`}>
      <div className="gh-current-main">
        <span className="gh-current-kicker">
          <span className="gh-kicker">In progress</span>
          {session && <SessionChip info={session} />}
          {reviewer && <SessionChip info={reviewer} />}
        </span>
        <h2>
          <GitPullRequest size={17} className={pull.draft ? "gh-icon muted" : "gh-icon open"} />
          <button className="gh-band-title" onClick={onOpen} title="Read it here">
            {pull.title} <span className="gh-muted">#{pull.number}</span>
          </button>
        </h2>
        <span className="gh-row-meta">
          <span>
            <code>{pull.branch}</code> into <code>{pull.base}</code> · +{pull.additions} −{pull.deletions} in{" "}
            {pull.changed_files} file{pull.changed_files === 1 ? "" : "s"} · {pull.author} · updated{" "}
            {ago(Date.parse(pull.updated_at))}
          </span>
        </span>
        <div className="gh-pull-facts">
          <div className="gh-detail-part">
            <h3>Checks</h3>
            {pull.failed_checks.map((c) => (
              <button key={c.name + c.url} className="gh-check failed" onClick={() => c.url && browse(c.url)}>
                <CircleX size={15} />
                <span>
                  <strong>{c.name}</strong> · {CONCLUSION[c.conclusion] ?? c.conclusion.toLowerCase().replace(/_/g, " ")}
                  {c.title && <span className="gh-muted"> · {c.title}</span>}
                </span>
              </button>
            ))}
            {pull.pending_checks > 0 && (
              <div className="gh-check">
                <LoaderCircle size={15} className="spin" />
                {pull.pending_checks} running
              </div>
            )}
            {pull.passed_checks > 0 && (
              <div className="gh-check passed">
                <CircleCheck size={15} />
                {pull.passed_checks} passed
              </div>
            )}
            {pull.checks === "none" && <div className="gh-muted">No checks ran on its last commit.</div>}
          </div>
          <div className="gh-detail-part">
            <h3>Review</h3>
            <span className={`gh-chip ${review.kind}`}>{review.text}</span>
            {pull.reviews.length > 0 && (
              <div className="gh-muted">
                {pull.reviews.map((r) => `${r.login}: ${r.state.toLowerCase().replace("_", " ")}`).join(" · ")}
              </div>
            )}
          </div>
        </div>
        {pull.open_threads.length > 0 && (
          <details className="gh-band-comments">
            <summary>
              {pull.open_threads.length} open comment{pull.open_threads.length > 1 ? "s" : ""}
            </summary>
            {pull.open_threads.map((t, i) => (
              <div key={i} className="gh-thread">
                <span className="gh-muted">
                  {t.author} on{" "}
                  <code>
                    {t.path}
                    {t.line ? `:${t.line}` : ""}
                  </code>
                </span>
                <div className="gh-thread-body">
                  <Markdown text={plainMarkdown(t.body)} />
                </div>
              </div>
            ))}
          </details>
        )}
      </div>
      <div className="gh-current-actions">
        {session && (
          <button className="primary" onClick={() => useApp.getState().activate(session.id)}>
            Show the session
          </button>
        )}
        {session && feedback && (
          <button
            onClick={() => sendTo(session, feedbackFor(pull, repo))}
            title={`Writes them into the prompt of “${session.name}”, for you to send`}
          >
            {feedbackLabel(pull)}
          </button>
        )}
        <button onClick={onOpen}>Read the conversation</button>
        <StartOnPull
          number={pull.number}
          mine={pull.author === repo.viewer}
          work={!session}
          review={!reviewer}
          repo={repo}
          project={project}
          className={["", ""]}
        />
        <button onClick={() => browse(pull.url)}>
          <ExternalLink size={13} />
          Open on GitHub
        </button>
      </div>
    </section>
  );
}

// ---- an issue or pull request opened in the view --------------------------

type Opened = { kind: "issue" | "pull"; number: number };

/** Opens an issue or pull request of the repository in the view (instead of the page). */
const OpenItem = createContext<(item: Opened) => void>(() => {});

/** Opens `url` here when it is an issue or pull request of `repo`, else on GitHub. */
function useOpenLink(repo: GhRepo) {
  const open = useContext(OpenItem);
  return (url: string, kind: Opened["kind"], number: number | null) => {
    if (number !== null && url.startsWith(`${repo.url}/`)) open({ kind, number });
    else browse(url);
  };
}

/** What is done on the item shown: then it is read again, and the page under it. */
function useAct(project: string, number: number, load: () => Promise<void>, onChanged: () => void) {
  const reads = useRef(0);
  const latest = useRef({ load, onChanged });
  latest.current = { load, onChanged };
  const act = useCallback(
    async (action: GhAction) => {
      await githubAct(project, number, action);
      await latest.current.load();
      latest.current.onChanged();
    },
    [project, number],
  );
  // A reading overtaken by a later one says what was before: not kept.
  const reading = useCallback(() => {
    const turn = ++reads.current;
    return () => turn === reads.current;
  }, []);
  return { act, reading };
}

/** Back to the page. */
function ItemNav({ back, onBack, loading }: { back: string; onBack: () => void; loading: boolean }) {
  return (
    <div className="gh-pr-nav">
      <button className="gh-back-button" onClick={onBack}>
        <ArrowLeft size={14} />
        {back}
      </button>
      <span className="m-spacer" />
      {loading && <LoaderCircle size={14} className="spin gh-muted" aria-label="Reading" />}
    </div>
  );
}

/** The item's title, and its page on GitHub. */
function ItemTitle({ title, number, url }: { title: string; number: number; url: string }) {
  return (
    <h2 className="gh-pr-title">
      <span>{title}</span>{" "}
      {/* Together: the icon never goes to the next line alone. */}
      <span className="gh-pr-number">
        <span className="gh-muted">#{number}</span>
        <button className="icon-button" title="Open on GitHub" aria-label="Open on GitHub" onClick={() => browse(url)}>
          <ExternalLink size={16} />
        </button>
      </span>
    </h2>
  );
}

/** A conversation's entries after its description: comments, reviews, commits, mentions, closings. */
function Timeline({ events, faces, repo }: { events: GhEvent[]; faces: Record<string, string>; repo: GhRepo }) {
  const openLink = useOpenLink(repo);
  return (
    <>
      {events.map((e, i) => {
        switch (e.kind) {
          case "commit":
            return (
              <div key={i} className="gh-event-commit">
                <span className="gh-event-icon">
                  <GitCommitHorizontal size={15} className="gh-muted" />
                </span>
                <Avatar login={e.author} url={faces[e.author]} size={16} />
                <span className="gh-event-subject">{e.subject}</span>
                <span className="gh-muted">
                  {e.author} · {when(e.at)}
                </span>
                <code className="gh-muted">{e.hash}</code>
              </div>
            );
          case "review":
            return (
              <CommentCard
                key={i}
                author={e.author}
                at={e.at}
                body={e.body}
                url={e.url}
                face={faces[e.author]}
                head={REVIEW_STATE[e.state]?.icon}
                verb={REVIEW_STATE[e.state]?.word ?? "reviewed"}
              />
            );
          case "comment":
            return <CommentCard key={i} author={e.author} at={e.at} body={e.body} url={e.url} face={faces[e.author]} />;
          case "reference":
            return (
              <div key={i} className="gh-event-commit">
                <span className="gh-event-icon">
                  {e.pull ? (
                    <GitPullRequest size={15} className={`gh-icon ${e.state === "OPEN" ? "open" : "muted"}`} />
                  ) : (
                    <CircleDot size={15} className={`gh-icon ${e.state === "OPEN" ? "open" : "muted"}`} />
                  )}
                </span>
                <Avatar login={e.author} url={faces[e.author]} size={16} />
                <span className="gh-event-subject">
                  <strong>{e.author}</strong> <span className="gh-muted">mentioned this in</span>{" "}
                  <button className="gh-event-link" onClick={() => openLink(e.url, e.pull ? "pull" : "issue", e.number)}>
                    {e.title} <span className="gh-muted">#{e.number}</span>
                  </button>
                </span>
                <span className="gh-muted">{when(e.at)}</span>
              </div>
            );
          case "state":
            return (
              <div key={i} className="gh-event-commit">
                <span className="gh-event-icon">
                  {e.state === "reopened" ? (
                    <CircleDot size={15} className="gh-icon open" />
                  ) : (
                    <CircleCheck size={15} className={e.state === "closed" ? "gh-icon done" : "gh-icon muted"} />
                  )}
                </span>
                <Avatar login={e.author} url={faces[e.author]} size={16} />
                <span className="gh-event-subject">
                  <strong>{e.author}</strong> <span className="gh-muted">{e.state} this</span>
                </span>
                <span className="gh-muted">{when(e.at)}</span>
              </div>
            );
        }
      })}
    </>
  );
}

/** Issues read whole, by `project|number`. */
const issueCache = new Map<string, GhIssueDetail>();

function IssuePage({
  number,
  summary,
  repo,
  links,
  project,
  back,
  onBack,
  onChanged,
}: {
  number: number;
  /** The issue as the overview read it (when it did), shown until the whole is read. */
  summary?: GhIssue;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  back: string;
  onBack: () => void;
  onChanged: () => void;
}) {
  const key = `${project}|${number}`;
  const [issue, setIssue] = useState<GhIssueDetail | undefined>(() => issueCache.get(key));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const openLink = useOpenLink(repo);
  const { act, reading } = useAct(project, number, () => load(), onChanged);
  const load = useCallback(() => {
    const current = reading();
    setLoading(true);
    return githubIssue(project, number)
      .then((i) => {
        if (!current()) return;
        issueCache.set(key, i);
        setIssue(i);
        setError(null);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [key, project, number, reading]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    top.current?.scrollIntoView({ block: "start" });
  }, []);
  const head = issue ?? summary;
  if (!head) {
    return (
      <div className="gh-pr" ref={top}>
        <ItemNav back={back} onBack={onBack} loading={loading} />
        {error ? (
          <div className="gh-error">{error}</div>
        ) : (
          <div className="gh-comment gh-skeleton-lines" aria-label="Reading the issue">
            <Bone width="50%" height={20} />
            <Bone width="95%" />
            <Bone width="85%" />
          </div>
        )}
      </div>
    );
  }
  const faces = issue?.avatars ?? {};
  const session = links.forIssue(number);
  const closed = issue?.state === "CLOSED";
  const notPlanned = closed && issue?.state_reason === "NOT_PLANNED";
  const comments = issue?.timeline.filter((e) => e.kind === "comment").length;
  const facts = (
    <div className="gh-pr-sub">
      <span className={`gh-state ${notPlanned ? "draft" : closed ? "done" : "open"}`}>
        {closed ? <CircleCheck size={14} /> : <CircleDot size={14} />}
        {notPlanned ? "Not planned" : closed ? "Closed" : "Open"}
      </span>
      <span className="gh-pr-author">
        <Avatar login={head.author} url={faces[head.author]} size={20} />
        <span>
          <strong>{head.author}</strong> opened this issue {when(head.created_at)}
          {comments !== undefined && ` · ${comments} comment${comments === 1 ? "" : "s"}`}
        </span>
      </span>
    </div>
  );
  return (
    <div className="gh-pr" ref={top}>
      <div className="gh-pr-head">
        <ItemNav back={back} onBack={onBack} loading={loading} />
        <ItemTitle title={head.title} number={number} url={head.url} />
        {facts}
      </div>
      {/* The phone: out of the head, which keeps to the title. */}
      <div className="gh-pr-facts">{facts}</div>
      {error && !issue && <div className="gh-error">{error}</div>}
      <div className="gh-pr-columns">
        <div className="gh-pr-conversation">
          <CommentCard author={head.author} at={head.created_at} body={head.body} face={faces[head.author]} />
          {issue ? (
            <>
              <Timeline events={issue.timeline} faces={faces} repo={repo} />
              {issue.more_events > 0 && (
                <button className="gh-more" onClick={() => browse(issue.url)}>
                  {issue.more_events} more on GitHub
                </button>
              )}
              <Act.Provider value={act}>
                <Composer draft={`issue|${key}`} review={false} />
              </Act.Provider>
            </>
          ) : (
            <div className="gh-comment gh-skeleton-lines" aria-label="Reading the comments">
              <Bone width="30%" />
              <Bone width="90%" />
            </div>
          )}
        </div>
        <aside className="gh-pr-side">
          <div className="gh-side-part">
            <h3>Session</h3>
            {session ? (
              <>
                <SessionChip info={session} />
                <button className="primary" onClick={() => useApp.getState().activate(session.id)}>
                  Show the session
                </button>
              </>
            ) : closed ? (
              <span className="gh-muted">None</span>
            ) : (
              <StartOnIssue issue={head} repo={repo} project={project} className="primary" />
            )}
          </div>
          <div className="gh-side-part">
            <h3>Development</h3>
            {issue && issue.pulls.length === 0 && <span className="gh-muted">No pull request yet</span>}
            {issue?.pulls.map((p) => (
              <button key={p.number} className="gh-linked" onClick={() => p.url && openLink(p.url, "pull", p.number)}>
                <GitPullRequest size={14} className={`gh-icon ${p.state === "OPEN" ? "open" : p.state === "MERGED" ? "done" : "muted"}`} />
                <span>
                  {p.title} <span className="gh-muted">#{p.number}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="gh-side-part">
            <h3>Assignees</h3>
            {head.assignees.length === 0 && <span className="gh-muted">No one</span>}
            {head.assignees.map((a) => (
              <span key={a} className="gh-person">
                <Avatar login={a} url={faces[a]} />
                {a}
              </span>
            ))}
          </div>
          <div className="gh-side-part">
            <h3>Labels</h3>
            {head.labels.length === 0 && <span className="gh-muted">None yet</span>}
            {head.labels.length > 0 && (
              <span className="gh-row-meta">
                {head.labels.map((l) => (
                  <span key={l.name} className="gh-label" style={labelStyle(l.color)}>
                    {l.name}
                  </span>
                ))}
              </span>
            )}
          </div>
          <div className="gh-side-part">
            <h3>Milestone</h3>
            <span className={head.milestone ? undefined : "gh-muted"}>{head.milestone ?? "None"}</span>
          </div>
        </aside>
      </div>
    </div>
  );
}

// ---- a pull request, read whole -------------------------------------------

/** Pull requests read whole, by `project|number`. */
const pullCache = new Map<string, GhPullDetail>();

const REVIEW_STATE: Record<string, { word: string; icon: ReactNode }> = {
  APPROVED: { word: "approved these changes", icon: <CircleCheck size={15} className="gh-icon open" /> },
  CHANGES_REQUESTED: { word: "requested changes", icon: <CircleX size={15} className="gh-icon bad" /> },
  COMMENTED: { word: "reviewed", icon: <MessageSquare size={15} className="gh-icon muted" /> },
  DISMISSED: { word: "left a review, dismissed since", icon: <MessageSquare size={15} className="gh-icon muted" /> },
};

const CHECK_ICON: Record<string, ReactNode> = {
  failed: <CircleX size={15} className="gh-icon bad" />,
  pending: <LoaderCircle size={15} className="gh-icon pending spin" />,
  passed: <CircleCheck size={15} className="gh-icon open" />,
  skipped: <CircleSlash size={15} className="gh-icon muted" />,
};

/** A pull request whose checks run is read again this often. */
const CHECKS_MS = 30_000;
const MERGEABLE_MS = 5_000;

/** How long a check took, or has been running. */
function checkTime(c: GhCheckRow): string | null {
  if (!c.started_at || c.state === "skipped") return null;
  const end = c.completed_at ? Date.parse(c.completed_at) : c.state === "pending" ? Date.now() : null;
  return end === null ? null : duration(end - Date.parse(c.started_at));
}

/** A pull request's checks: their steps in a line per workflow, then how it went, in large. */
function Checks({ pull, project, onRerun }: { pull: GhPullDetail; project: string; onRerun: (runs: number[]) => void }) {
  const { checks } = pull;
  const groups = useMemo(() => groupChecks(checks), [checks]);
  const [asking, setAsking] = useState(false);
  const failed = checks.filter((c) => c.state === "failed");
  const running = checks.filter((c) => c.state === "pending").length;
  const ended = checks.filter((c) => c.state === "passed" || c.state === "failed").length;
  const runs = rerunnable(checks);
  const verdict = failed.length
    ? { kind: "bad", icon: <CircleX size={26} />, text: failed.length > 1 ? `${failed.length} checks failed` : `${failed[0].name} failed` }
    : running
      ? { kind: "pending", icon: <LoaderCircle size={26} className="spin" />, text: "Checks are running" }
      : ended
        ? { kind: "good", icon: <CircleCheck size={26} />, text: "All checks passed" }
        : { kind: "", icon: <CircleSlash size={26} />, text: checks.length ? "Every check was skipped" : "No checks ran" };
  const detail = failed.length
    ? failed.length > 1
      ? failed.map((c) => c.name).join(", ")
      : failed[0].title
    : running
      ? `${ended} of ${ended + running} done`
      : null;
  const conflicts = pull.state !== "OPEN" ? null : pull.mergeable === "CONFLICTING"
    ? "This branch has conflicts that must be resolved"
    : pull.mergeable === "MERGEABLE"
      ? `No conflicts with ${pull.base}`
      : "GitHub is still checking for conflicts";
  const rerun = () => {
    setAsking(true);
    Promise.all(runs.map((run) => githubRerun(project, run)))
      .then(() => onRerun(runs))
      .catch((e) => showToast(errorText(e)))
      .finally(() => setAsking(false));
  };
  const log = failed.find((c) => c.url)?.url ?? `${pull.url}/checks`;
  return (
    <section className="gh-merge-box" aria-label="Checks">
      {groups.map((g) => (
        <div key={g.workflow ?? ""} className="gh-workflow">
          {(g.workflow || groups.length > 1) && <h3>{g.workflow ?? "Other checks"}</h3>}
          <div className="gh-steps">
            {g.steps.map((c, i) => (
              <Step key={`${c.name}${i}`} step={c} />
            ))}
          </div>
        </div>
      ))}
      <div className={`gh-verdict ${verdict.kind}`} role="status">
        {verdict.icon}
        <div className="gh-verdict-text">
          <strong>{verdict.text}</strong>
          {detail && <span>{detail}</span>}
          {conflicts && <span className={pull.mergeable === "CONFLICTING" ? "gh-conflicts" : undefined}>{conflicts}</span>}
        </div>
        {failed.length > 0 && (
          <div className="gh-verdict-actions">
            <button className="small-button" onClick={() => browse(log)}>
              <ExternalLink size={13} />
              View on GitHub
            </button>
            {failed.some((c) => c.run_id) && (
              <button
                className="small-button"
                onClick={rerun}
                disabled={asking || runs.length === 0}
                title={runs.length ? "Runs the failed jobs again" : "Once the other jobs of this run have ended"}
              >
                <RotateCcw size={13} className={asking ? "spin" : undefined} />
                Re-run
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** A check in its workflow's line: it opens its log on GitHub. */
function Step({ step: c }: { step: CheckStep }) {
  const time = checkTime(c);
  const note = c.state === "skipped" ? "skipped" : time;
  const content = (
    <>
      {CHECK_ICON[c.state]}
      <span className="gh-step-note">{[c.runs > 1 && `×${c.runs}`, note].filter(Boolean).join(" · ")}</span>
      <span className="gh-step-name">{c.name}</span>
    </>
  );
  const title = [c.name, c.title, c.runs > 1 && `ran ${c.runs} times, the latest is shown`].filter(Boolean).join(" · ");
  return c.url ? (
    <button className={`gh-step ${c.state}`} title={`${title}\nOpen its log on GitHub`} onClick={() => browse(c.url!)}>
      {content}
    </button>
  ) : (
    <div className={`gh-step ${c.state}`} title={title}>
      {content}
    </div>
  );
}

function when(at: string): string {
  return ago(Date.parse(at));
}

/** A comment as GitHub shows it: who, when, the Markdown. */
function CommentCard({
  author,
  at,
  body,
  head,
  verb = "commented",
  url,
  face,
}: {
  author: string;
  at: string;
  body: string;
  head?: ReactNode;
  verb?: string;
  url?: string | null;
  /** The author's avatar address. */
  face?: string;
}) {
  return (
    <div className="gh-timeline-item">
      <Avatar login={author} url={face} size={32} />
      <article className="gh-comment">
        <header>
          <span className="gh-avatar-inline">
            <Avatar login={author} url={face} size={20} />
          </span>
          <strong>{author}</strong>
          {head}
          <span className="gh-muted">
            {verb} {when(at)}
          </span>
          <span className="m-spacer" />
          {url && (
            <button className="icon-button small" title="Open on GitHub" aria-label="Open the comment on GitHub" onClick={() => browse(url)}>
              <ExternalLink size={12} />
            </button>
          )}
        </header>
        {body.trim() ? (
          <div className="gh-comment-body">
            <Markdown text={plainMarkdown(body)} />
          </div>
        ) : (
          // A review may be its verdict alone.
          !head && <div className="gh-comment-body gh-muted">No description provided.</div>
        )}
      </article>
    </div>
  );
}

function PullPage({
  number,
  summary,
  repo,
  links,
  project,
  back,
  onBack,
  onChanged,
}: {
  number: number;
  /** The pull request as the list read it (when it was), shown until the whole is read. */
  summary?: GhPull;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  /** The page it was opened from. */
  back: string;
  onBack: () => void;
  onChanged: () => void;
}) {
  const key = `${project}|${number}`;
  const [pull, setPull] = useState<GhPullDetail | undefined>(() => pullCache.get(key));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Its conversation or its changes; a place to go to in the changes.
  const [view, setView] = useState<"conversation" | "changes">("conversation");
  const [target, setTarget] = useState<ChangeTarget | null>(null);
  // The changes stay once shown: what was folded in them, their place.
  const [changesShown, setChangesShown] = useState(false);
  const places = useRef<{ conversation?: number; changes?: number }>({});
  const top = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const { act, reading } = useAct(project, number, () => load(), onChanged);
  const load = useCallback(() => {
    const current = reading();
    setLoading(true);
    return githubPull(project, number)
      .then((p) => {
        if (!current()) return;
        pullCache.set(key, p);
        setPull(p);
        setError(null);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [key, project, number, reading]);
  useEffect(() => void load(), [load]);
  // Read again like the pages, more often while checks run or GitHub works out whether it merges.
  const running = pull?.checks.some((c) => c.state === "pending") ?? false;
  const unsure = pull?.state === "OPEN" && pull.mergeable === "UNKNOWN";
  const every = unsure ? MERGEABLE_MS : running ? CHECKS_MS : REFRESH_MS;
  useEffect(() => {
    const timer = window.setInterval(() => document.visibilityState === "visible" && load(), every);
    return () => window.clearInterval(timer);
  }, [every, load]);
  // Failed jobs run again: shown running at once, GitHub takes a moment to say so.
  const restarted = (runs: number[]) =>
    setPull((p) => {
      if (!p) return p;
      const again = (c: GhCheckRow): GhCheckRow =>
        c.state === "failed" && c.run_id && runs.includes(c.run_id)
          ? { ...c, state: "pending", title: null, started_at: null, completed_at: null }
          : c;
      const next = { ...p, checks: p.checks.map(again) };
      pullCache.set(key, next);
      return next;
    });
  useEffect(() => {
    top.current?.scrollIntoView({ block: "start" });
  }, []);
  const show = (next: typeof view, to: ChangeTarget | null = null) => {
    const scroller = top.current?.closest(".github-view");
    if (scroller && next !== view) places.current[view] = scroller.scrollTop;
    if (next === "changes") setChangesShown(true);
    setTarget(to);
    setView(next);
  };
  // Each view back at its place; one not seen yet from its start.
  useLayoutEffect(() => {
    const scroller = top.current?.closest(".github-view");
    if (!scroller || target) return;
    const start = top.current!.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = places.current[view] ?? Math.min(scroller.scrollTop, start);
  }, [view]);
  // The head stays in view: the heads of the files changed stop under it.
  const head = summary ?? pull;
  const known = head !== undefined;
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const measure = () => {
      const height = el.offsetHeight + (parseFloat(getComputedStyle(el).top) || 0);
      top.current?.style.setProperty("--pr-head", `${height}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [known, view]);
  if (!head) {
    return (
      <div className="gh-pr" ref={top}>
        <ItemNav back={back} onBack={onBack} loading={loading} />
        {error ? (
          <div className="gh-error">{error}</div>
        ) : (
          <div className="gh-comment gh-skeleton-lines" aria-label="Reading the pull request">
            <Bone width="50%" height={20} />
            <Bone width="95%" />
            <Bone width="85%" />
          </div>
        )}
      </div>
    );
  }
  const session = links.forPull(head);
  const reviewer = links.reviewing(head.number);
  const reviewed = reviewer?.worktree?.pull?.head;
  // Failures and comments to send: from the list's reading (the page's own has every thread).
  const feedback = summary ? summary.failed_checks.length > 0 || summary.open_threads.length > 0 : false;
  const state = pull?.state === "MERGED" ? "Merged" : pull?.state === "CLOSED" ? "Closed" : head.draft ? "Draft" : "Open";
  const commits = pull?.commits;
  const open = pull?.threads.filter((t) => !t.resolved) ?? [];
  const resolved = pull?.threads.filter((t) => t.resolved) ?? [];
  const faces = { ...summary?.avatars, ...pull?.avatars };
  const facts = (
    <div className="gh-pr-sub">
      <span className={`gh-state ${state.toLowerCase()}`}>
        <GitPullRequest size={14} />
        {state}
      </span>
      <span className="gh-pr-author">
        <Avatar login={head.author} url={faces[head.author]} size={20} />
        {/* One piece of text beside the picture, which wraps as text does. */}
        <span>
          <strong>{head.author}</strong> wants to merge{" "}
          {commits !== undefined && `${commits} commit${commits === 1 ? "" : "s"} `}into <code>{head.base}</code> from{" "}
          <code>{head.branch}</code>
        </span>
      </span>
    </div>
  );
  return (
    <Act.Provider value={act}>
      <div className={`gh-pr${view === "changes" ? " wide" : ""}`} ref={top}>
        <div className="gh-pr-head" ref={bar}>
          <ItemNav back={back} onBack={onBack} loading={loading} />
          <ItemTitle title={head.title} number={head.number} url={head.url} />
          {facts}
          <div className="gh-pr-views gh-segmented" role="tablist" aria-label="Pull request">
            <button role="tab" aria-selected={view === "conversation"} className={view === "conversation" ? "on" : ""} onClick={() => show("conversation")}>
              <MessageSquare size={13} />
              Conversation
            </button>
            <button role="tab" aria-selected={view === "changes"} className={view === "changes" ? "on" : ""} onClick={() => show("changes")}>
              <FileDiff size={13} />
              Changes
              <span className="gh-count">{head.changed_files}</span>
            </button>
          </div>
        </div>
        {/* The phone: out of the head, which keeps to the title and the views. */}
        {view === "conversation" && <div className="gh-pr-facts">{facts}</div>}
        {error && !pull && <div className="gh-error">{error}</div>}
        {changesShown && pull && (
          <Changes
            project={project}
            hidden={view !== "changes"}
            pull={pull}
            target={target}
            onReached={() => setTarget(null)}
            onBrowse={() => browse(`${pull.url}/files`)}
            renderThread={(t, key) => <ReviewThread key={key} thread={t} faces={faces} placed />}
          />
        )}
        <div className="gh-pr-columns" hidden={view === "changes" && pull !== undefined}>
          <div className="gh-pr-conversation">
            {!pull ? (
              <div className="gh-comment gh-skeleton-lines" aria-label="Reading the pull request">
                <Bone width="30%" />
                <Bone width="95%" />
                <Bone width="85%" />
                <Bone width="60%" />
              </div>
            ) : (
              <>
                <CommentCard author={pull.author} at={pull.created_at} body={pull.body} face={faces[pull.author]} />
                <Timeline events={pull.timeline} faces={faces} repo={repo} />
                {pull.more_events > 0 && (
                  <button className="gh-more" onClick={() => browse(pull.url)}>
                    {pull.more_events} more on GitHub
                  </button>
                )}
                {pull.threads.length > 0 && (
                  <section className="gh-pr-threads">
                    <h3>
                      Comments on the code
                      <span className="gh-muted">
                        {" "}
                        · {open.length} open{resolved.length > 0 && `, ${resolved.length} resolved`}
                      </span>
                    </h3>
                    {open.map((t, i) => (
                      <ReviewThread key={t.id || i} thread={t} faces={faces} onShow={() => show("changes", { path: t.path, thread: t })} />
                    ))}
                    {resolved.length > 0 && (
                      <details className="gh-resolved">
                        <summary>
                          {resolved.length} resolved conversation{resolved.length > 1 ? "s" : ""}
                        </summary>
                        {resolved.map((t, i) => (
                          <ReviewThread key={t.id || i} thread={t} faces={faces} />
                        ))}
                      </details>
                    )}
                  </section>
                )}
                <Checks pull={pull} project={project} onRerun={restarted} />
                <MergeBox pull={pull} session={session} />
                <Composer draft={`pull|${key}`} review={pull.state === "OPEN" && pull.mine === false} />
              </>
            )}
          </div>
          <aside className="gh-pr-side">
            <div className="gh-side-part">
              <h3>Session</h3>
              {session && (
                <>
                  <SessionChip info={session} />
                  <button className="primary" onClick={() => useApp.getState().activate(session.id)}>
                    Show the session
                  </button>
                </>
              )}
              {session && feedback && (
                <button onClick={() => summary && sendTo(session, feedbackFor(summary, repo))} title="Writes them into the session’s prompt, for you to send">
                  {summary && feedbackLabel(summary)}
                </button>
              )}
              {reviewer && <SessionChip info={reviewer} />}
              {reviewer && pull?.head && reviewed && pull.head !== reviewed && (
                <StartButton
                  id={`${project}|again|${head.number}`}
                  label="Review the new commits"
                  title="Brings its copy up to date and writes what to look at into its prompt, for you to send"
                  onStart={() => reviewAgain(reviewer)}
                />
              )}
              {(pull?.state ?? "OPEN") === "OPEN" ? (
                <StartOnPull
                  number={head.number}
                  mine={pull?.mine ?? head.author === repo.viewer}
                  work={!session}
                  review={!reviewer}
                  repo={repo}
                  project={project}
                  className={[session || reviewer ? "" : "primary", ""]}
                />
              ) : (
                !session && !reviewer && <span className="gh-muted">None</span>
              )}
            </div>
            <div className="gh-side-part">
              <h3>Reviewers</h3>
              {(pull?.reviews ?? summary?.reviews ?? []).map((r) => (
                <span key={r.login} className="gh-person">
                  <Avatar login={r.login} url={faces[r.login]} />
                  {r.login}
                  {REVIEW_STATE[r.state]?.icon ?? <MessageSquare size={15} className="gh-icon muted" />}
                </span>
              ))}
              {pull?.review_requests
                .filter((login) => !pull.reviews.some((r) => r.login === login))
                .map((login) => (
                  <span key={login} className="gh-person">
                    <Avatar login={login} url={faces[login]} />
                    {login}
                    <span className="gh-dot pending" title="Review requested" />
                  </span>
                ))}
              {(pull?.reviews ?? summary?.reviews ?? []).length === 0 && !pull?.review_requests.length && (
                <span className="gh-muted">No reviews</span>
              )}
            </div>
            <div className="gh-side-part">
              <h3>Assignees</h3>
              {pull && pull.assignees.length === 0 && <span className="gh-muted">No one</span>}
              {pull?.assignees.map((a) => (
                <span key={a} className="gh-person">
                  <Avatar login={a} url={faces[a]} />
                  {a}
                </span>
              ))}
            </div>
            <div className="gh-side-part">
              <h3>Labels</h3>
              {pull && pull.labels.length === 0 && <span className="gh-muted">None yet</span>}
              {pull && pull.labels.length > 0 && (
                <span className="gh-row-meta">
                  {pull.labels.map((l) => (
                    <span key={l.name} className="gh-label" style={labelStyle(l.color)}>
                      {l.name}
                    </span>
                  ))}
                </span>
              )}
            </div>
            <div className="gh-side-part">
              <h3>Changes</h3>
              <span>
                <span className="gh-add">+{head.additions}</span> <span className="gh-del">−{head.deletions}</span> in{" "}
                {head.changed_files} file{head.changed_files === 1 ? "" : "s"}
              </span>
              <button onClick={() => show("changes")}>View the changes</button>
            </div>
          </aside>
        </div>
      </div>
    </Act.Provider>
  );
}

function ReviewThread({
  thread,
  faces,
  placed = false,
  onShow,
}: {
  thread: GhReviewThread;
  faces: Record<string, string>;
  /** Shown among the changes: no need to say where it is. */
  placed?: boolean;
  /** Shows its line among the changes. */
  onShow?: () => void;
}) {
  const where = (
    <code>
      {thread.path}
      {thread.line ? `:${thread.line}` : ""}
    </code>
  );
  return (
    <div className="gh-review-thread">
      {(!placed || thread.outdated) && (
        <header>
          {onShow ? (
            <button className="gh-event-link" title="Show it in the changes" onClick={onShow}>
              {where}
            </button>
          ) : (
            where
          )}
          {thread.outdated && <span className="gh-chip">Outdated</span>}
          {thread.resolved && <span className="gh-chip good">Resolved</span>}
        </header>
      )}
      {thread.comments.map((c, i) => (
        <div key={i} className="gh-thread-comment">
          <span className="gh-thread-author">
            <Avatar login={c.author} url={faces[c.author]} size={18} />
            <strong>{c.author}</strong> <span className="gh-muted">{when(c.at)}</span>
          </span>
          <Markdown text={plainMarkdown(c.body)} />
        </div>
      ))}
      <ThreadActions thread={thread} />
    </div>
  );
}

// ---- issues ---------------------------------------------------------------

/** The prompt a session started from an issue gets. */
type IssueText = Pick<GhIssue, "number" | "title" | "url" | "body">;

function issuePrompt(issue: IssueText, repo: GhRepo): string {
  const body = issue.body.trim();
  return `Work on issue #${issue.number} of ${repo.name}: ${issue.title}\n${issue.url}${body ? `\n\n${body}` : ""}`;
}

/** Starts a session on an issue, on a branch from the default one as it is on GitHub. */
export function StartOnIssue({ issue, repo, project, className }: { issue: IssueText; repo: GhRepo; project: string; className: string }) {
  const branch = `issue-${issue.number}-${slug(issue.title)}`.replace(/-$/, "");
  const worktree = { branch, base: repo.default_branch, from: { kind: "base" } as const };
  return (
    <StartButton
      id={`${project}|issue|${issue.number}`}
      label="Start a session"
      title={`Claude works on it, on a new branch from ${repo.default_branch}`}
      className={className}
      onStart={() => startSession(project, `#${issue.number} ${issue.title}`, worktree, issuePrompt(issue, repo))}
    />
  );
}

/** A label's own color, readable on the dark background. */
function labelStyle(color: string) {
  const hex = /^[0-9a-f]{6}$/i.test(color) ? `#${color}` : "#8a91a3";
  return { background: `color-mix(in srgb, ${hex} 18%, transparent)`, color: `color-mix(in srgb, ${hex} 60%, var(--text))` };
}

/** A session's branch for issue `n`: `issue-<n>-…`. */
const ISSUE_BRANCH = /^issue-(\d+)(?:-|$)/;

interface CurrentWork {
  number: number;
  /** None when it is not among the open issues read (closed, or further down). */
  issue?: GhIssue;
  session: SessionInfo;
  /** The pull request of the session's branch. */
  pull?: GhPull;
  /** Other issues sessions work on. */
  others: { number: number; session: SessionInfo }[];
}

/** The issue the project's sessions work on: the last used session's first. */
function useCurrentWork(project: string, links: SessionLinks, issues: GhIssue[]): CurrentWork | null {
  const last = useApp((s) => s.lastInProject[project]);
  const pulls = useProjectGitHub(project).pulls;
  return useMemo(() => {
    const working = [...links.byBranch]
      .flatMap(([branch, session]) => {
        const m = ISSUE_BRANCH.exec(branch);
        return m ? [{ number: Number(m[1]), branch, session }] : [];
      })
      .sort((a, b) => byUse(last)(a.session, b.session));
    const first = working[0];
    if (!first) return null;
    return {
      number: first.number,
      issue: issues.find((i) => i.number === first.number),
      session: first.session,
      pull: pulls?.find((p) => p.branch === first.branch),
      others: working.slice(1).map(({ number, session }) => ({ number, session })),
    };
  }, [links, last, issues, pulls]);
}

/** The first paragraph of an issue, as plain text. */
function excerpt(body: string, max = 280): string {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^\s*[-*+]\s+\[ \]/gm, "☐")
    .replace(/^\s*[-*+]\s+\[x\]/gim, "☑")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/[#>*_`]/g, "").replace(/\s+/g, " ").trim())
    .find((p) => p.length > 0);
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max).replace(/\s+\S*$/, "")}…` : text;
}

/** `milestone`: name it (not when the issue shows under its milestone). */
function IssueMeta({ issue, milestone = true }: { issue: GhIssue; milestone?: boolean }) {
  return (
    <span className="gh-row-meta">
      {issue.labels.map((l) => (
        <span key={l.name} className="gh-label" style={labelStyle(l.color)}>
          {l.name}
        </span>
      ))}
      <span>
        {[
          milestone && issue.milestone,
          issueDates(issue),
          `opened ${ago(Date.parse(issue.created_at))} by ${issue.author}`,
          issue.assignees.length > 0 && `assigned to ${issue.assignees.join(", ")}`,
          issue.comments > 0 && `${issue.comments} comment${issue.comments > 1 ? "s" : ""}`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </span>
  );
}

/** The issue in progress, as a band across the top. */
function CurrentIssue({ work, repo }: { work: CurrentWork; repo: GhRepo }) {
  const { issue, number, session, pull } = work;
  const open = useContext(OpenItem);
  const state = pull && pullState(pull);
  const feedback = pull && (pull.failed_checks.length > 0 || pull.open_threads.length > 0);
  const summary = issue ? excerpt(issue.body) : "";
  return (
    <section className="gh-current" aria-label={`Issue #${number}, in progress`}>
      <div className="gh-current-main">
        <span className="gh-current-kicker">
          <span className="gh-kicker">In progress</span>
          <SessionChip info={session} />
        </span>
        <h2>
          <CircleDot size={17} className="gh-icon open" />
          <button className="gh-band-title" onClick={() => open({ kind: "issue", number })} title="Read it here">
            {issue?.title ?? session.name} <span className="gh-muted">#{number}</span>
          </button>
        </h2>
        {issue && <IssueMeta issue={issue} />}
        {summary && <p className="gh-current-body">{summary}</p>}
        {pull && state && (
          <button className={`gh-current-pull ${state.kind}`} onClick={() => browse(pull.url)} title="Open the pull request">
            <GitPullRequest size={14} />
            Pull request #{pull.number} · {state.text}
            {pull.open_threads.length > 0 &&
              ` · ${pull.open_threads.length} open comment${pull.open_threads.length > 1 ? "s" : ""}`}
          </button>
        )}
        {work.others.length > 0 && (
          <span className="gh-muted gh-current-others">
            Also in progress:{" "}
            {work.others.map((o, i) => (
              <span key={o.number}>
                {i > 0 && ", "}#{o.number} ({o.session.name})
              </span>
            ))}
          </span>
        )}
      </div>
      <div className="gh-current-actions">
        <button className="primary" onClick={() => useApp.getState().activate(session.id)}>
          Show the session
        </button>
        {pull && feedback && (
          <button onClick={() => sendTo(session, feedbackFor(pull, repo))} title="Writes them into the session’s prompt, for you to send">
            {feedbackLabel(pull)}
          </button>
        )}
        <button onClick={() => browse(issue?.url ?? `${repo.url}/issues/${number}`)}>
          <ExternalLink size={13} />
          Open on GitHub
        </button>
      </div>
    </section>
  );
}

/** The first page: the issue in progress, the other open issues, the README beside them. */
/** "Dec 17 → Dec 23", from an issue's own dates. */
function issueDates(issue: Pick<GhIssue, "start" | "end">): string | null {
  const day = (d: string) => parseDay(d).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  if (!issue.start && !issue.end) return null;
  if (!issue.end) return `from ${day(issue.start!)}`;
  if (!issue.start) return `due ${day(issue.end)}`;
  return `${day(issue.start)} → ${day(issue.end)}`;
}

/** A `YYYY-MM-DD` day, local. */
function parseDay(day: string): Date {
  const [y, m, d] = day.slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d);
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** An open issue's row: its title, labels and dates; its session or Start a session. */
function IssueRow({
  issue,
  milestone,
  links,
  project,
  repo,
  unassigned = false,
}: {
  issue: GhIssue;
  milestone: boolean;
  links: SessionLinks;
  project: string;
  repo: GhRepo;
  /** Marked as nobody's. */
  unassigned?: boolean;
}) {
  const open = useContext(OpenItem);
  const session = links.forIssue(issue.number);
  return (
    <div className="gh-row">
      <CircleDot size={16} className="gh-icon open" />
      <span className="gh-row-main">
        <button className="gh-row-title link" onClick={() => open({ kind: "issue", number: issue.number })}>
          {issue.title} <span className="gh-muted">#{issue.number}</span>
        </button>
        <IssueMeta issue={issue} milestone={milestone} />
      </span>
      {unassigned && (
        <span className="gh-unassigned" title="Nobody is assigned to this issue">
          <TriangleAlert size={12} />
          <span className="gh-unassigned-text">Not assigned</span>
        </span>
      )}
      {session ? (
        <SessionChip info={session} />
      ) : (
        <StartOnIssue issue={issue} repo={repo} project={project} className="gh-start" />
      )}
    </div>
  );
}

const FOCUS_TITLE: Record<Focus, string> = {
  "now-mine": "In progress, assigned to you",
  "now-nobody": "In progress, assigned to nobody",
  now: "In progress",
  mine: "Assigned to you",
  nobody: "Assigned to nobody",
  open: "Open issues",
};

/** Why these, when they are not the first choice; `dated`: issues here have dates at all. */
function focusWhy(focus: Focus, dated: boolean): string | null {
  const notNow = dated ? "Nothing is in progress today (between its start and target dates)" : "Issues here have no start and target dates";
  switch (focus) {
    case "now-mine":
      return null;
    case "now-nobody":
      return "Nothing in progress is assigned to you, and nobody is on these: take one, or assign it on GitHub.";
    case "now":
      return "Nothing in progress is assigned to you or left to nobody: what the others are on.";
    case "mine":
      return `${notNow}: what is yours, the soonest due first.`;
    case "nobody":
      return `${notNow}, and nothing is assigned to you: nobody is on these.`;
    case "open":
      return `${notNow}, and every issue has someone on it: all of them.`;
  }
}

/** The first page: the issue in progress, what is current (see `focusIssues`), the README. */
function Overview({
  issues,
  total,
  repo,
  links,
  project,
  onAll,
}: {
  issues: GhIssue[];
  total: number;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  /** Shows the Issues page. */
  onAll: () => void;
}) {
  const work = useCurrentWork(project, links, issues);
  const rest = work ? issues.filter((i) => i.number !== work.number) : issues;
  const focus = focusIssues(rest, repo.viewer, today());
  const warn = focus?.focus === "now-nobody" || focus?.focus === "nobody";
  const why = focus && focusWhy(focus.focus, issues.some((i) => i.start || i.end));
  const milestones = rest.some((i) => i.milestone !== null);
  return (
    <div className="gh-split gh-overview">
      <div className="gh-list">
        {work && <CurrentIssue work={work} repo={repo} />}
        {focus ? (
          <>
            <h2 className="gh-overview-title">
              {FOCUS_TITLE[focus.focus]} <span className="gh-muted">{focus.issues.length}</span>
            </h2>
            {why &&
              (warn ? (
                <p className="gh-focus-why warn">
                  <TriangleAlert size={14} />
                  {why}
                </p>
              ) : (
                <p className="gh-focus-why">{why}</p>
              ))}
            {focus.issues.map((issue) => (
              <IssueRow
                key={issue.number}
                issue={issue}
                milestone={milestones}
                links={links}
                project={project}
                repo={repo}
                unassigned={issue.assignees.length === 0}
              />
            ))}
            {total > focus.issues.length && (
              <button className="gh-more" onClick={onAll}>
                All {total} open issues
              </button>
            )}
          </>
        ) : (
          !work && <Empty title="No open issues" text="Issues show here, and a session can start from one in a click." />
        )}
      </div>
      <Readme project={project} repo={repo} />
    </div>
  );
}

/** Every open issue, in the project's order, under their milestone. */
function Issues({
  issues,
  total,
  repo,
  links,
  project,
}: {
  issues: GhIssue[];
  total: number;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
}) {
  const [filter, setFilter] = useState<string>("open");
  if (issues.length === 0)
    return <Empty title="No open issues" text="Issues show here, and a session can start from one in a click." />;
  // The most used labels as filters.
  const used = new Map<string, number>();
  for (const i of issues) for (const l of i.labels) used.set(l.name, (used.get(l.name) ?? 0) + 1);
  const labels = [...used].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const now = today();
  const current = (i: GhIssue) => inProgress(i, now);
  const shown = issues.filter((i) =>
    filter === "open"
      ? true
      : filter === "mine"
        ? i.assignees.includes(repo.viewer)
        : filter === "now"
          ? current(i)
          : filter === "nobody"
            ? i.assignees.length === 0
            : i.labels.some((l) => l.name === filter),
  );
  // In the project's order, under their milestone (when the project uses them).
  const groups = byMilestone(shown);
  const milestones = issues.some((i) => i.milestone !== null);
  const filters = [
    { id: "open", label: "Open", n: total },
    { id: "mine", label: "Assigned to me", n: issues.filter((i) => i.assignees.includes(repo.viewer)).length },
    ...(issues.some((i) => i.start || i.end) ? [{ id: "now", label: "In progress", n: issues.filter(current).length }] : []),
    { id: "nobody", label: "Not assigned", n: issues.filter((i) => i.assignees.length === 0).length },
    ...labels.map(([name, n]) => ({ id: name, label: name, n })),
  ];
  return (
    <div className="gh-list wide">
      <Filters items={filters} value={filter} onChange={setFilter}>
        <span>A session gets its own worktree and branch.</span>
      </Filters>
      {groups.map((group) => (
        <div key={group.title ?? ""} className="gh-group">
          {milestones && (
            <h3 className="gh-group-head">
              {group.title ?? "No milestone"}
              <span className="gh-muted">
                {[
                  group.due && `due ${new Date(group.due).toLocaleDateString(undefined, { day: "numeric", month: "long" })}`,
                  `${group.issues.length} open`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </h3>
          )}
          {group.issues.map((issue) => (
            <IssueRow key={issue.number} issue={issue} milestone={!milestones} links={links} project={project} repo={repo} />
          ))}
        </div>
      ))}
      {shown.length === 0 && <div className="gh-empty small">None here.</div>}
      {total > issues.length && (
        <button className="gh-more" onClick={() => browse(`${repo.url}/issues`)}>
          {total - issues.length} more on GitHub
        </button>
      )}
    </div>
  );
}

// ---- README ---------------------------------------------------------------

type ReadmeFile = { path: string; root: string; text: string } | null;

/** READMEs read, by project (null: none). */
const readmes = new Map<string, ReadmeFile>();

/** The README of the project's local checkout, beside the issues. */
function Readme({ project, repo }: { project: string; repo: GhRepo }) {
  const [readme, setReadme] = useState<ReadmeFile | undefined>(() => readmes.get(project));
  useEffect(() => {
    let current = true;
    (async () => {
      const root = (await repoInfo(project))?.root ?? project;
      const name = (await listDir(root)).entries.find((e) => !e.dir && /^readme(\.(md|markdown|txt))?$/i.test(e.name))?.name;
      if (!name) return null;
      const path = `${root}/${name}`;
      const { text } = await readFile(path);
      return text === null ? null : { path, root, text };
    })()
      .then((file) => {
        readmes.set(project, file);
        if (current) setReadme(file);
      })
      .catch(() => current && setReadme(null));
    return () => {
      current = false;
    };
  }, [project]);
  if (readme === undefined) return <ReadmeSkeleton />;
  if (readme === null) return null;
  const open = IS_DESKTOP
    ? (file: string) => openFile(file.startsWith("/") ? file : `${readme.root}/${file.replace(/^\.\//, "").replace(/#.*$/, "")}`).catch((e) => showToast(errorText(e)))
    : null;
  return (
    <aside className="gh-readme" aria-label="README">
      <div className="gh-readme-head">
        <BookOpen size={14} />
        <span>{baseName(readme.path)}</span>
        <span className="m-spacer" />
        <button className="icon-button small" title="Open on GitHub" aria-label="Open the README on GitHub" onClick={() => browse(`${repo.url}#readme`)}>
          <ExternalLink size={13} />
        </button>
      </div>
      <MarkdownFiles.Provider value={open}>
        <Markdown text={plainMarkdown(readme.text)} />
      </MarkdownFiles.Provider>
    </aside>
  );
}

// ---- roadmap --------------------------------------------------------------

const COLUMN_COLOR: Record<string, string> = {
  GRAY: "var(--muted)",
  BLUE: "var(--accent)",
  GREEN: "var(--idle)",
  YELLOW: "var(--waiting)",
  ORANGE: "var(--waiting)",
  RED: "var(--danger)",
  PINK: "var(--danger)",
  PURPLE: "#bb9af7",
};

/** The roadmap's board as columns or as a timeline ("calendar", what it was), by project (kept across restarts). */
const boardView = kept("pastre.githubBoardView", ["board", "calendar"] as const);

function Roadmap({
  data,
  repo,
  links,
  project,
  phone,
}: {
  data: Extract<GhPageData, { page: "roadmap" }>;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  phone: boolean;
}) {
  const [view, setView] = useState(() => boardView.get(project) ?? "board");
  const chooseView = (v: "board" | "calendar") => {
    boardView.set(project, v);
    setView(v);
  };
  const [which, setWhich] = useState(0);
  const [onlyMine, setOnlyMine] = useState(false);
  const openLink = useOpenLink(repo);
  const board = data.projects[Math.min(which, data.projects.length - 1)];
  const isMine = (item: GhItem) => item.assignees?.includes(repo.viewer) ?? false;
  const mine = board?.columns.reduce((n, c) => n + c.items.filter(isMine).length, 0) ?? 0;
  // Pull requests read on their page give their branch, so their session.
  const pulls = cache.get(`${project}|pulls`)?.data;
  const branches = new Map(pulls?.page === "pulls" ? pulls.pulls.map((p) => [p.number, pullBranch(p)]) : []);
  const sessionOf = (kind: string, n: number | null) => {
    if (n === null) return undefined;
    if (kind === "issue") return links.forIssue(n);
    const branch = branches.get(n);
    return branch ? links.byBranch.get(branch) : undefined;
  };
  if (data.milestones.length === 0 && data.projects.length === 0) {
    return (
      <>
        <Empty
          title="No roadmap yet"
          text="Milestones and GitHub projects linked to this repository show here: progress per milestone, and the project's board by status."
        >
          <div className="gh-empty-actions">
            <button className="small-button" onClick={() => browse(`${repo.url}/milestones/new`)}>
              New milestone
            </button>
            <button className="small-button" onClick={() => browse(`${repo.url}/projects`)}>
              GitHub projects
            </button>
          </div>
        </Empty>
        {data.projects_error && <div className="gh-error">{data.projects_error}</div>}
      </>
    );
  }
  return (
    <div className="gh-roadmap">
      {data.milestones.length > 0 && (
        <div className="gh-milestones">
          {data.milestones.map((m) => {
            const all = m.open + m.closed;
            return (
              <button key={m.url} className="gh-milestone" onClick={() => browse(m.url)}>
                <span className="gh-milestone-head">
                  <strong>{m.title}</strong>
                  <span className="gh-muted">
                    {m.due_on
                      ? `due ${new Date(m.due_on).toLocaleDateString(undefined, { day: "numeric", month: "long" })}`
                      : "no due date"}
                  </span>
                </span>
                <span className="gh-bar">
                  <span style={{ width: `${all ? (100 * m.closed) / all : 0}%` }} />
                </span>
                <span className="gh-muted">
                  {m.closed} of {all} closed
                </span>
              </button>
            );
          })}
        </div>
      )}
      {data.projects_error && <div className="gh-error">{data.projects_error}</div>}
      {board && (
        <>
          <div className="gh-board-head">
            <h2>{board.title}</h2>
            {data.projects.length > 1 &&
              data.projects.map((p, i) => (
                <button key={p.url} className={`gh-chip filter${p === board ? " on" : ""}`} onClick={() => setWhich(i)}>
                  {p.title}
                </button>
              ))}
            {mine > 0 && (
              <button
                className={`gh-chip filter mine${onlyMine ? " on" : ""}`}
                onClick={() => setOnlyMine(!onlyMine)}
                title={onlyMine ? "Show every card" : "Show only the cards assigned to you"}
              >
                <Avatar login={repo.viewer} url={board.avatars?.[repo.viewer]} size={16} />
                Assigned to me · {mine}
              </button>
            )}
            <span className="gh-board-tools">
              <span className="gh-segmented" role="group" aria-label="Show the board as">
                <button className={view === "board" ? "on" : ""} aria-pressed={view === "board"} onClick={() => chooseView("board")}>
                  <Columns3 size={14} />
                  Board
                </button>
                <button
                  className={view === "calendar" ? "on" : ""}
                  aria-pressed={view === "calendar"}
                  onClick={() => chooseView("calendar")}
                >
                  <ChartGantt size={14} />
                  Timeline
                </button>
              </span>
              <button className="small-button" onClick={() => browse(board.url)}>
                <ExternalLink size={13} />
                Open the board
              </button>
            </span>
          </div>
          {view === "calendar" ? (
            <GitHubTimeline
              board={board}
              milestones={data.milestones}
              colors={(column) => {
                const c = board.columns.find((x) => x.name === column)?.color;
                return COLUMN_COLOR[c ?? "GRAY"] ?? "var(--muted)";
              }}
              viewer={repo.viewer}
              onlyMine={onlyMine}
              phone={phone}
              onOpen={(item) => item.url && openLink(item.url, item.kind === "pull" ? "pull" : "issue", item.number)}
            />
          ) : (
            <div className="gh-columns">
              {board.columns.map((c) => {
                const items = onlyMine ? c.items.filter(isMine) : c.items;
                return (
                  <div key={c.name} className="gh-column">
                    <div className="gh-column-head">
                      <span className="gh-dot" style={{ background: COLUMN_COLOR[c.color ?? "GRAY"] ?? "var(--muted)" }} />
                      <strong>{c.name}</strong>
                      <span className="gh-muted">{items.length}</span>
                    </div>
                    {items.slice(0, 30).map((item, i) => {
                      const session = sessionOf(item.kind, item.number);
                      const me = isMine(item);
                      const others = (item.assignees ?? []).filter((a) => a !== repo.viewer);
                      return (
                        <div
                          key={i}
                          className={`gh-card${item.url ? " link" : ""}`}
                          onClick={() => item.url && openLink(item.url, item.kind === "pull" ? "pull" : "issue", item.number)}
                        >
                          <span className="gh-muted">
                            {item.kind === "draft" ? "Draft" : `${item.kind === "pull" ? "PR " : ""}#${item.number}`}
                            {item.state && item.state !== "OPEN" && ` · ${item.state.toLowerCase()}`}
                          </span>
                          <span>{item.title}</span>
                          {session && <SessionChip info={session} />}
                          {!me && others.length > 0 && (
                            <span className="gh-card-people">
                              <Faces logins={others} faces={board.avatars} />
                              <span className="gh-muted">{others.join(", ")}</span>
                            </span>
                          )}
                          {me && (
                            <span className="gh-card-you">
                              <Avatar login={repo.viewer} url={board.avatars?.[repo.viewer]} size={18} />
                              Assigned to you
                              {others.length > 0 && (
                                <span className="gh-card-also" title={`Also ${others.join(", ")}`}>
                                  <Faces logins={others} faces={board.avatars} />
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                      );
                    })}
                    {items.length > 30 && <span className="gh-muted">and {items.length - 30} more</span>}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** People's pictures overlapping, as GitHub's boards show assignees. */
function Faces({ logins, faces, size = 18 }: { logins: string[]; faces?: Record<string, string>; size?: number }) {
  return (
    <span className="gh-faces">
      {logins.map((login) => (
        <Avatar key={login} login={login} url={faces?.[login]} size={size} />
      ))}
    </span>
  );
}

// ---- actions & releases ---------------------------------------------------

function runState(status: string, conclusion: string | null): { icon: ReactNode; kind: string; word: string } {
  if (status !== "completed") return { icon: <LoaderCircle size={15} className="spin" />, kind: "pending", word: "running" };
  if (conclusion === "success") return { icon: <CircleCheck size={15} />, kind: "passed", word: "" };
  if (conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure")
    return { icon: <CircleX size={15} />, kind: "failed", word: "failed" };
  return { icon: <CircleDot size={15} />, kind: "muted", word: (conclusion ?? status).replace("_", " ") };
}

/** Runs listed before "more". */
const RUNS_SHOWN = 8;
/** Jobs of a run shown before "more", in this order when there are more. */
const JOBS_SHOWN = 12;
const JOB_ORDER = ["failed", "pending", "passed", "skipped"];
/** A run still going is read again this often. */
const RUN_MS = 30_000;
/** Narrower, the run chosen opens under its line rather than beside the list. */
const BESIDE_PX = 760;

/** The workflow runs, the one chosen read beside them; what is not released yet, and the releases. */
function Actions({
  data,
  repo,
  links,
  project,
  onChanged,
}: {
  data: Extract<GhPageData, { page: "actions" }>;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  onChanged: () => void;
}) {
  const { runs, releases, unreleased } = data;
  const [filter, setFilter] = useState("all");
  const [chosen, setChosen] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = box.current!;
    // Hidden under an item opened over the page, it has no width: kept as it was.
    const measure = () => el.offsetWidth > 0 && setNarrow(el.offsetWidth < BESIDE_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const failed = (r: GhRun) => runState(r.status, r.conclusion).kind === "failed";
  const workflows = [...new Set(runs.map((r) => r.workflow))];
  const filters = [
    { id: "all", label: "All", n: runs.length },
    { id: "failed", label: "Failed", n: runs.filter(failed).length },
    ...(workflows.length > 1
      ? workflows.slice(0, 6).map((w) => ({ id: `w:${w}`, label: w, n: runs.filter((r) => r.workflow === w).length }))
      : []),
  ];
  const matching = runs.filter((r) => filter === "all" || (filter === "failed" ? failed(r) : filter === `w:${r.workflow}`));
  const shown = all ? matching : matching.slice(0, RUNS_SHOWN);
  const open = matching.find((r) => r.id === chosen) ?? (narrow ? undefined : matching[0]);
  const detail = open && (
    <RunDetail key={open.id} run={open} repo={repo} session={links.byBranch.get(open.branch ?? "")} project={project} onChanged={onChanged} />
  );
  const list = (
    <section className="gh-runs" aria-label="Workflow runs">
      <h2>Workflow runs</h2>
      {runs.length === 0 && <div className="gh-empty small">No workflow has run yet.</div>}
      {runs.length > 0 && <Filters items={filters} value={filter} onChange={setFilter} />}
      {runs.length > 0 && matching.length === 0 && <div className="gh-empty small">None here.</div>}
      {shown.map((r) => {
        const state = runState(r.status, r.conclusion);
        const on = r.id === open?.id;
        return (
          <div key={r.id}>
            <button
              className={`gh-run-row${on ? " on" : ""}`}
              aria-expanded={on}
              onClick={() => setChosen(narrow && on ? null : r.id)}
            >
              <span className={`gh-run ${state.kind}`}>{state.icon}</span>
              <span className="gh-row-main">
                <span className="gh-row-title one-line">{r.title || r.workflow}</span>
                <RunFacts run={r} />
              </span>
              <span className="gh-muted gh-when">{when(r.started_at)}</span>
            </button>
            {narrow && on && detail}
          </div>
        );
      })}
      {matching.length > shown.length && (
        <button className="gh-more" onClick={() => setAll(true)}>
          {matching.length - shown.length} more
        </button>
      )}
    </section>
  );
  const next = unreleased && unreleased.commits.length > 0 && <Unreleased since={unreleased} />;
  const published = <Releases releases={releases} />;
  return (
    <div className={`gh-actions${narrow ? " narrow" : ""}`} ref={box}>
      {narrow ? (
        <>
          {list}
          {next}
          {published}
        </>
      ) : (
        <>
          <div className="gh-actions-column">
            {list}
            {published}
          </div>
          <div className="gh-actions-column">
            {detail}
            {next}
          </div>
        </>
      )}
    </div>
  );
}

/** Its workflow, branch, time and how it went, in a line. */
function RunFacts({ run }: { run: GhRun }) {
  const state = runState(run.status, run.conclusion);
  const facts = [run.workflow, run.branch, run.duration_secs !== null && duration(run.duration_secs * 1000)];
  return (
    <span className="gh-run-facts">
      {facts.filter(Boolean).join(" · ")}
      {state.word && (
        <>
          {" · "}
          <span className={`gh-run-word ${state.kind}`}>{state.word}</span>
        </>
      )}
    </span>
  );
}

/** Jobs read, by `project|run`, and the logs of failed ones by job (a job run again is another). */
const jobsCache = new Map<string, GhJob[]>();
const logCache = new Map<number, string>();

/** What a session needs to hear of a run that failed. */
function runFeedback(run: GhRun, repo: GhRepo, failed: GhJob[]): string {
  const lines = [`The workflow run “${run.workflow}” failed on ${run.branch ?? "this repository"} of ${repo.name} (${run.title}): ${run.url}`];
  for (const job of failed) {
    lines.push("", `Job ${job.name}${job.title ? `, at “${job.title}”` : ""}:`);
    const log = logCache.get(job.id);
    if (log) lines.push("```", log, "```");
  }
  lines.push("", `The whole log: gh run view ${run.id} --log-failed`);
  return lines.join("\n");
}

/** A workflow run, read here: its jobs, what the failed ones say, and what can be done about it. */
function RunDetail({
  run,
  repo,
  session,
  project,
  onChanged,
}: {
  run: GhRun;
  repo: GhRepo;
  /** The session working on its branch. */
  session?: SessionInfo;
  project: string;
  onChanged: () => void;
}) {
  const key = `${project}|${run.id}`;
  const [jobs, setJobs] = useState<GhJob[] | undefined>(() => jobsCache.get(key));
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [all, setAll] = useState(false);
  const openItem = useContext(OpenItem);
  const watched = useProjectGitHub(project);
  const state = runState(run.status, run.conclusion);
  const reading = useRef(false);
  const load = useCallback(() => {
    // A big run takes a while to read: one reading at a time.
    if (reading.current) return;
    reading.current = true;
    githubRun(project, run.id)
      .then((read) => {
        jobsCache.set(key, read);
        setJobs(read);
        setError(null);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => (reading.current = false));
  }, [key, project, run.id]);
  // Read again when the page says it moved, and regularly while it runs.
  useEffect(load, [load, run.status, run.conclusion]);
  const going = run.status !== "completed" || (jobs?.some((j) => j.state === "pending") ?? false);
  useEffect(() => {
    if (!going) return;
    const timer = window.setInterval(() => document.visibilityState === "visible" && load(), RUN_MS);
    return () => window.clearInterval(timer);
  }, [going, load]);
  // Its jobs and its line in the list disagree on whether it ended: the list is read again.
  const ended = jobs !== undefined && jobs.length > 0 && jobs.every((j) => j.state !== "pending");
  const changed = useRef(onChanged);
  changed.current = onChanged;
  useEffect(() => {
    if (jobs?.length && ended === (run.status !== "completed")) changed.current();
  }, [jobs, ended, run.status]);

  const failed = jobs?.filter((j) => j.state === "failed") ?? [];
  // GitHub does not name a fork's pull request: the one of that branch (a fork's may be called like the default one).
  const byBranch = run.branch !== repo.default_branch ? watched.pulls?.find((p) => p.branch === run.branch) : undefined;
  const pull = run.pull ?? byBranch?.number;
  // Of many jobs, those to look at first; a few are in GitHub's order.
  const shown =
    !jobs || all || jobs.length <= JOBS_SHOWN + 2
      ? (jobs ?? [])
      : [...jobs].sort((a, b) => JOB_ORDER.indexOf(a.state) - JOB_ORDER.indexOf(b.state)).slice(0, JOBS_SHOWN);
  const rerun = () => {
    setAsking(true);
    githubRerun(project, run.id)
      .then(() => {
        // Shown running at once, GitHub takes a moment to say so.
        setJobs((before) =>
          before?.map((j) => (j.state === "failed" ? { ...j, state: "pending", title: null, started_at: null, completed_at: null } : j)),
        );
      })
      .catch((e) => showToast(errorText(e)))
      .finally(() => setAsking(false));
  };
  return (
    <section className="gh-run-detail" aria-label={run.title || run.workflow}>
      <header>
        <h2>
          <span className={`gh-run ${state.kind}`}>{state.icon}</span>
          {run.title || run.workflow}
        </h2>
        <RunFacts run={run} />
      </header>
      {error && <div className="gh-error">{error}</div>}
      {!jobs && !error && <Bone width="100%" height={56} />}
      {jobs && jobs.length > 0 && (
        <div className="gh-steps">
          {shown.map((j) => (
            <Step key={j.id} step={{ ...j, runs: 1 }} />
          ))}
        </div>
      )}
      {jobs && jobs.length > shown.length && (
        <button className="gh-more" onClick={() => setAll(true)}>
          {jobs.length - shown.length} more jobs
        </button>
      )}
      {jobs?.length === 0 && (
        <div className="gh-muted">
          {state.kind === "failed" ? "No job ran: GitHub could not start this workflow. Its file may have an error." : "No job yet."}
        </div>
      )}
      {failed.slice(0, 3).map((j) => (
        <JobLog key={j.id} job={j} project={project} />
      ))}
      {failed.length > 3 && <div className="gh-muted">{failed.length - 3} more failed jobs: their logs are on GitHub.</div>}
      <div className="gh-act-row">
        {failed.length > 0 && !going && (
          <button className="primary" onClick={rerun} disabled={asking}>
            <RotateCcw size={13} className={asking ? "spin" : undefined} />
            Re-run failed jobs
          </button>
        )}
        {failed.length > 0 && session && (
          <button
            onClick={() => sendTo(session, runFeedback(run, repo, failed.slice(0, 3)))}
            title="Writes what failed into its prompt, for you to send"
          >
            Send to “{session.name}”
          </button>
        )}
        {pull !== undefined && pull !== null && <button onClick={() => openItem({ kind: "pull", number: pull })}>Open #{pull}</button>}
        <button onClick={() => browse(run.url)}>
          <ExternalLink size={13} />
          Open on GitHub
        </button>
      </div>
    </section>
  );
}

/** What the log of a failed job says, at its end. */
function JobLog({ job, project }: { job: GhJob; project: string }) {
  const [log, setLog] = useState(() => logCache.get(job.id));
  const [error, setError] = useState<string | null>(null);
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (logCache.has(job.id)) return;
    let gone = false;
    githubJobLog(project, job.id)
      .then((read) => {
        logCache.set(job.id, read);
        if (!gone) setLog(read);
      })
      .catch((e) => !gone && setError(errorText(e)));
    return () => void (gone = true);
  }, [job.id, project]);
  // The error is at the end.
  useLayoutEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [log]);
  return (
    <div className="gh-job-log">
      <div>
        <strong>{job.name}</strong>
        {job.title && <span className="gh-muted"> · {job.title}</span>}
      </div>
      {log ? (
        <pre ref={pre} tabIndex={0}>
          {log}
        </pre>
      ) : error || log === "" ? (
        <div className="gh-muted">{error ?? "GitHub has no log for this job."}</div>
      ) : (
        <Bone width="100%" height={80} />
      )}
    </div>
  );
}

/** The commits of the default branch since the last release. */
function Unreleased({ since }: { since: GhUnreleased }) {
  const { commits, more, tag, branch } = since;
  return (
    <section className="gh-since" aria-label={`Since ${tag}`}>
      <h2>
        Since {tag}
        <span className="gh-muted">
          {" "}
          · {commits.length}
          {more ? "+" : ""} commit{commits.length > 1 ? "s" : ""} on {branch}
        </span>
      </h2>
      {commits.map((c) => (
        <div key={c.hash} className="gh-since-commit">
          <code>{c.hash}</code>
          <span title={c.subject}>{c.subject}</span>
          {c.unpushed && <span className="gh-unpushed">not pushed</span>}
        </div>
      ))}
    </section>
  );
}

/** The releases, each with its notes; the latest open. */
function Releases({ releases }: { releases: GhRelease[] }) {
  const [open, setOpen] = useState<string | null>(() => (releases.find((r) => r.latest) ?? releases[0])?.tag ?? null);
  return (
    <section className="gh-runs" aria-label="Releases">
      <h2>Releases</h2>
      {releases.length === 0 && <div className="gh-empty small">No release yet.</div>}
      {releases.map((r) => {
        const on = open === r.tag;
        return (
          <div key={r.tag}>
            <button className="gh-run-row" aria-expanded={on} onClick={() => setOpen(on ? null : r.tag)}>
              <ChevronRight size={14} className={`gh-fold${on ? " open" : ""}`} />
              <span className="gh-row-main">
                <span className="gh-row-title one-line">{r.name}</span>
              </span>
              {r.latest && <span className="gh-chip good">Latest</span>}
              {r.draft && <span className="gh-chip muted">Draft</span>}
              {r.prerelease && <span className="gh-chip warn">Pre-release</span>}
              <span className="gh-muted gh-when">{r.published_at ? when(r.published_at) : ""}</span>
            </button>
            {on && (
              <div className="gh-release-notes">
                {r.notes?.trim() ? <Markdown text={plainMarkdown(r.notes)} /> : <span className="gh-muted">No notes.</span>}
                <button className="link" onClick={() => browse(r.url)}>
                  {r.tag} on GitHub
                </button>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

// ---- shared ---------------------------------------------------------------

function Filters<T extends string>({
  items,
  value,
  onChange,
  children,
}: {
  items: { id: T; label: string; n: number }[];
  value: T;
  onChange: (v: T) => void;
  children?: ReactNode;
}) {
  return (
    <div className="gh-filters">
      {items.map((f) => (
        <button key={f.id} className={`gh-chip filter${value === f.id ? " on" : ""}`} onClick={() => onChange(f.id)}>
          {f.label} {f.n}
        </button>
      ))}
      {children && <span className="gh-hint">{children}</span>}
    </div>
  );
}

// ---- skeletons: the page's shape while it is read the first time ----------

/** One grey bar (a line of text, a chip, a button). */
function Bone({ width, height = 12, round = false }: { width: number | string; height?: number; round?: boolean }) {
  return <span className={`gh-bone${round ? " round" : ""}`} style={{ width, height }} />;
}

function RowSkeleton({ action = false }: { action?: boolean }) {
  return (
    <div className="gh-row gh-skeleton-row">
      <Bone width={16} height={16} round />
      <span className="gh-row-main">
        <Bone width="58%" height={14} />
        <span className="gh-row-meta">
          <Bone width={48} height={16} round />
          <Bone width={180} />
        </span>
      </span>
      {action && <Bone width={124} height={28} />}
    </div>
  );
}

function Rows({ n, action }: { n: number; action?: boolean }) {
  return (
    <>
      {Array.from({ length: n }, (_, i) => (
        <RowSkeleton key={i} action={action} />
      ))}
    </>
  );
}

function ReadmeSkeleton() {
  return (
    <aside className="gh-readme gh-skeleton" aria-hidden="true">
      <div className="gh-readme-head">
        <Bone width={90} />
      </div>
      <div className="gh-skeleton-lines">
        <Bone width="40%" height={18} />
        <Bone width="95%" />
        <Bone width="88%" />
        <Bone width="60%" />
        <Bone width="35%" height={16} />
        <Bone width="100%" height={64} />
        <Bone width="92%" />
        <Bone width="70%" />
      </div>
    </aside>
  );
}

/** The shape of `page`, in grey, until its first answer. */
function PageSkeleton({ page }: { page: View }) {
  const filters = (
    <div className="gh-filters">
      <Bone width={70} height={26} round />
      <Bone width={130} height={26} round />
      <Bone width={110} height={26} round />
    </div>
  );
  let body: ReactNode;
  if (page === "issues") {
    body = (
      <div className="gh-list wide">
        {filters}
        <Rows n={6} action />
      </div>
    );
  } else if (page === "overview") {
    body = (
      <div className="gh-split gh-overview">
        <div className="gh-list">
          {filters}
          <Rows n={5} action />
        </div>
        <ReadmeSkeleton />
      </div>
    );
  } else if (page === "pulls") {
    body = (
      <div className="gh-list wide">
        <section className="gh-current gh-pull">
          <div className="gh-current-main gh-skeleton-lines">
            <Bone width={110} height={10} />
            <Bone width="60%" height={18} />
            <Bone width="45%" />
            <Bone width="100%" height={40} />
            <Bone width="100%" height={56} />
          </div>
          <div className="gh-current-actions">
            <Bone width="100%" height={30} />
            <Bone width="100%" height={30} />
            <Bone width="100%" height={30} />
          </div>
        </section>
        {filters}
        <Rows n={3} />
      </div>
    );
  } else if (page === "roadmap") {
    body = (
      <div className="gh-roadmap">
        <div className="gh-milestones">
          {[0, 1].map((i) => (
            <div key={i} className="gh-milestone gh-skeleton-lines">
              <Bone width="50%" height={14} />
              <Bone width="100%" height={6} />
              <Bone width="35%" />
            </div>
          ))}
        </div>
        <div className="gh-columns">
          {[3, 2, 2, 1].map((n, i) => (
            <div key={i} className="gh-column">
              <Bone width="45%" height={14} />
              {Array.from({ length: n }, (_, j) => (
                <div key={j} className="gh-card gh-skeleton-lines">
                  <Bone width={40} height={10} />
                  <Bone width="90%" />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  } else {
    body = (
      <div className="gh-split">
        <div className="gh-list">
          <Bone width={130} height={14} />
          {filters}
          <Rows n={5} />
        </div>
        <div className="gh-list">
          <Bone width="100%" height={220} />
        </div>
      </div>
    );
  }
  return (
    <div className="gh-skeleton" role="status" aria-label="Reading GitHub">
      {body}
    </div>
  );
}

function Empty({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <div className="gh-empty">
      <strong>{title}</strong>
      <span>{text}</span>
      {children}
    </div>
  );
}

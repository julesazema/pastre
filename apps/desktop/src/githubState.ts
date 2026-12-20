// What the sidebar knows of each project's GitHub repository: its open pull requests,
// read now and then, so a project's GitHub button can light up when something needs
// the user and a session can show the state of its branch's pull request.

import { useEffect, useState } from "react";
import { create } from "zustand";
import { github, repoInfo } from "./daemon";
import { assignedTo } from "./githubOrder";
import { pullBranch } from "./githubPrompts";
import type { GhIssue, GhPull, GhRepo, RepoInfo, SessionInfo } from "./protocol";
import { useApp } from "./store";

interface ProjectGitHub {
  /** The repository around the project (null: none). */
  repo?: RepoInfo | null;
  pulls?: GhPull[];
  /** How many are open (more than `pulls` holds when there are many). */
  total?: number;
  /** Who `gh` is signed in as. */
  viewer?: string;
  /** When the pull requests were read. */
  at?: number;
  /** The open issues, read for Home and by the GitHub view. */
  issues?: { repo: GhRepo; list: GhIssue[]; at: number };
}

export const useGitHub = create<{ projects: Record<string, ProjectGitHub> }>(() => ({ projects: {} }));

/** Read this often while the window is in view. */
const EVERY_MS = 3 * 60_000;

function update(project: string, part: Partial<ProjectGitHub>) {
  useGitHub.setState((s) => ({ projects: { ...s.projects, [project]: { ...s.projects[project], ...part } } }));
}

/** Pull requests read elsewhere (the GitHub view): kept here too. */
export function recordPulls(project: string, pulls: GhPull[], viewer: string, total: number) {
  update(project, { pulls, total, viewer, at: Date.now() });
}

/** Issues read elsewhere (the GitHub view): kept here too. */
export function recordIssues(project: string, list: GhIssue[], repo: GhRepo) {
  update(project, { issues: { repo, list, at: Date.now() } });
}

/** The issues assigned to the user in each of `folders`' projects (several folders may be one project). */
export function useAssignedIssues(folders: string[]): { project: string; repo: GhRepo; issues: GhIssue[] }[] {
  const key = [...folders].sort().join("\n");
  const epoch = useApp((s) => s.epoch);
  const projects = useGitHub((s) => s.projects);
  const [roots, setRoots] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    const read = async () => {
      if (document.visibilityState !== "visible") return;
      const repos = await Promise.all(key.split("\n").filter(Boolean).map((f) => repoInfo(f).catch(() => null)));
      const found = [...new Set(repos.flatMap((r) => (r && isGitHub(r.web_url) ? [r.root] : [])))];
      if (!current) return;
      setRoots(found);
      for (const root of found) {
        if (Date.now() - (useGitHub.getState().projects[root]?.issues?.at ?? 0) < 60_000) continue;
        github(root, "issues")
          .then(({ repo, data }) => data.page === "issues" && recordIssues(root, data.issues, repo))
          .catch(() => {}); // gh missing or signed out: the GitHub view says so
      }
    };
    void read();
    const timer = window.setInterval(read, EVERY_MS);
    window.addEventListener("focus", read);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [key, epoch]);
  return roots.flatMap((project) => {
    const read = projects[project]?.issues;
    const issues = read ? assignedTo(read.list, read.repo.viewer) : [];
    return read && issues.length > 0 ? [{ project, repo: read.repo, issues }] : [];
  });
}

/** Pull requests read in Pastre: when, by `project#number` (kept across restarts). */
const SEEN_KEY = "pastre.pullsSeen";
/** Forgotten after this long. */
const SEEN_FOR_MS = 90 * 24 * 3600_000;

function loadSeen(): Record<string, number> {
  try {
    const all = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, number>;
    return Object.fromEntries(Object.entries(all).filter(([, at]) => typeof at === "number" && Date.now() - at < SEEN_FOR_MS));
  } catch {
    return {};
  }
}

export const useSeenPulls = create<Record<string, number>>(() => loadSeen());

/** Pull request `number` read now: its GitHub notification no longer counts as unread here. */
export function markPullRead(project: string, number: number) {
  useSeenPulls.setState({ [`${project}#${number}`]: Date.now() });
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(useSeenPulls.getState()));
  } catch {
    // Storage full or off: read for this run only.
  }
}

/** It has an unread GitHub notification that came after it was last read in Pastre. */
export function isUnread(project: string, pull: GhPull, seen: Record<string, number>): boolean {
  if (!pull.unread_since) return false;
  const read = seen[`${project}#${pull.number}`];
  return read === undefined || read < Date.parse(pull.unread_since);
}

export function isGitHub(url: string | null | undefined): url is string {
  return !!url && /^https:\/\/github\.com\//.test(url);
}

/** Watchers per project: one reader however many rows watch it. */
const watchers = new Map<string, { count: number; stop: () => void }>();

function watch(project: string): () => void {
  const found = watchers.get(project);
  if (found) {
    found.count++;
  } else {
    let stopped = false;
    let timer = 0;
    const readPulls = () => {
      const p = useGitHub.getState().projects[project];
      if (stopped || !isGitHub(p?.repo?.web_url) || document.visibilityState !== "visible") return;
      github(project, "pulls")
        .then(({ repo, data }) => data.page === "pulls" && recordPulls(project, data.pulls, repo.viewer, data.total))
        .catch(() => {}); // gh missing or signed out: the GitHub view says so
    };
    const readRepo = () =>
      repoInfo(project)
        .then((repo) => {
          update(project, { repo });
          const at = useGitHub.getState().projects[project]?.at ?? 0;
          if (Date.now() - at > 60_000) readPulls();
        })
        .catch(() => update(project, { repo: null }));
    void readRepo();
    timer = window.setInterval(readPulls, EVERY_MS);
    const onFocus = () => {
      if (Date.now() - (useGitHub.getState().projects[project]?.at ?? 0) > 60_000) readPulls();
    };
    window.addEventListener("focus", onFocus);
    // A daemon that comes back may know more (or have restarted on another version).
    const unsubscribe = useApp.subscribe((s, prev) => {
      if (s.epoch !== prev.epoch) void readRepo();
    });
    watchers.set(project, {
      count: 1,
      stop: () => {
        stopped = true;
        window.clearInterval(timer);
        window.removeEventListener("focus", onFocus);
        unsubscribe();
      },
    });
  }
  return () => {
    const w = watchers.get(project);
    if (!w) return;
    if (--w.count === 0) {
      w.stop();
      watchers.delete(project);
    }
  };
}

/** The project's repository and pull requests, kept up to date while in use. */
export function useProjectGitHub(project: string): ProjectGitHub {
  useEffect(() => watch(project), [project]);
  return useGitHub((s) => s.projects[project]) ?? {};
}

/** The branch a session works on: its worktree's, else the main checkout's. */
export function sessionBranch(info: SessionInfo, repo: RepoInfo | null | undefined): string | null {
  return info.worktree?.branch ?? repo?.head ?? null;
}

/** The open pull request of a session's branch, or the one it reviews. */
export function pullOf(info: SessionInfo, p: ProjectGitHub): GhPull | undefined {
  const from = info.worktree?.pull;
  if (from) return p.pulls?.find((pull) => pull.number === from.number);
  const branch = sessionBranch(info, p.repo);
  return branch ? p.pulls?.find((pull) => pullBranch(pull) === branch) : undefined;
}

/** Something on GitHub waits for the user: a review asked of them, or one of
 *  their pull requests (or a session's) failing its checks or sent back. */
export function needsAttention(p: ProjectGitHub, sessionBranches: Set<string>): GhPull[] {
  return (p.pulls ?? []).filter((pull) => {
    if (pull.draft) return false;
    if (pull.review_requested) return true;
    const mine = pull.author === p.viewer || sessionBranches.has(pullBranch(pull));
    return mine && (pull.checks === "failing" || pull.review === "changes_requested");
  });
}

/** A pull request's state in a few words, and its color. */
export function pullState(pull: GhPull): { text: string; kind: "bad" | "warn" | "good" | "pending" | "muted" } {
  if (pull.checks === "failing") {
    const n = pull.failed_checks.length;
    return { text: `${n} check${n > 1 ? "s" : ""} failing`, kind: "bad" };
  }
  if (pull.review === "changes_requested") return { text: "changes requested", kind: "warn" };
  if (pull.checks === "pending") return { text: "checks running", kind: "pending" };
  if (pull.review === "approved") return { text: "approved", kind: "good" };
  if (pull.checks === "passing") return { text: "checks pass", kind: "good" };
  return { text: pull.draft ? "draft" : "open", kind: "muted" };
}

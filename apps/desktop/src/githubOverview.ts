// What the GitHub view's first page lists, in the order to act: what needs the user, what is
// under way, the issues assigned to them, those nobody is on. Each piece of work shows once: an
// issue whose pull request is open is that pull request, a session is what it works on.

import { pullBranch } from "./githubPrompts.ts";
import { assignedTo, byDue, inProgress } from "./githubOrder.ts";
import type { GhIssue, GhMilestone, GhPull, GhRun, SessionInfo } from "./protocol";

export type Tone = "warn" | "bad" | "accent" | "good" | "muted";

/** What its button does: show its session, write it the failures and comments, start a session
 *  (to go on, to review, on an issue), or open the pull request to merge it. */
export type Todo = "show" | "send" | "work" | "review" | "start" | "merge";

export interface Entry {
  key: string;
  /** None: a session on neither an issue nor a pull request. */
  number?: number;
  title: string;
  pull?: GhPull;
  issue?: GhIssue;
  session?: SessionInfo;
  /** Why it is here; none: what its session is doing. */
  why?: { text: string; tone: Tone };
  todo: Todo;
}

export interface Work {
  needs: Entry[];
  doing: Entry[];
  mine: Entry[];
  free: Entry[];
}

/** A session's branch for issue `n`: `issue-<n>-…`. */
const ISSUE_BRANCH = /^issue-(\d+)(?:-|$)/;

function issueOf(branch: string | null | undefined): number | null {
  const m = ISSUE_BRANCH.exec(branch ?? "");
  return m ? Number(m[1]) : null;
}

const busy = (s: SessionInfo | undefined) => s?.status === "working" || s?.status === "starting";
const asks = (s: SessionInfo | undefined) => s?.status === "waiting" || !!s?.attention;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What is wrong with a pull request ("1 check failing · 3 open comments"); null: nothing. */
function trouble(pull: GhPull): { text: string; tone: Tone } | null {
  const failing = pull.checks === "failing";
  const parts = [
    failing && `${plural(Math.max(1, pull.failed_checks.length), "check")} failing`,
    pull.review === "changes_requested" && "changes requested",
    pull.open_threads.length > 0 && plural(pull.open_threads.length, "open comment"),
  ].filter((p) => p !== false);
  return parts.length ? { text: parts.join(" · "), tone: failing ? "bad" : "warn" } : null;
}

function pullWhy(pull: GhPull): { text: string; tone: Tone } {
  const checks = { passing: "checks pass", failing: "checks failing", pending: "checks running", none: null }[pull.checks];
  const review = pull.draft ? "draft" : pull.review === "approved" ? "approved" : pull.review === "required" ? "waiting for a review" : "no review yet";
  const text = [review, checks].filter(Boolean).join(" · ");
  return { text: text.charAt(0).toUpperCase() + text.slice(1), tone: "muted" };
}

/** `sessions`: the project's, the last used first. `head`: the main checkout's branch. */
export function overviewOf(
  { issues, pulls, sessions, head, viewer, today }:
  { issues: GhIssue[]; pulls: GhPull[]; sessions: SessionInfo[]; head: string | null; viewer: string; today: string },
): Work {
  // The most pressing first: each with its rank.
  const needs: [number, Entry][] = [];
  const doing: [number, Entry][] = [];
  const placed = new Set<string>();
  const branchOf = (s: SessionInfo) => s.worktree?.branch ?? head;
  const add = (entry: Entry) => {
    const s = entry.session;
    if (s && entry.todo === "show" && asks(s)) needs.push([s.status === "waiting" ? 0 : 1, entry]);
    else doing.push([busy(s) ? 0 : s ? 1 : 2, entry]);
  };

  for (const pull of pulls) {
    const worker = sessions.find((s) => !s.worktree?.pull?.review && branchOf(s) === pullBranch(pull));
    const reviewer = sessions.find((s) => s.worktree?.pull?.review && s.worktree.pull.number === pull.number);
    const own = pull.author === viewer || !!worker;
    // Someone else's, and nothing is asked: in the Pull requests page only.
    if (!own && !reviewer && !pull.review_requested) continue;
    for (const s of [worker, reviewer]) if (s) placed.add(s.id);
    const base = { key: `p${pull.number}`, number: pull.number, title: pull.title, pull };
    // What its sessions want comes first: they know more than GitHub does.
    const active = [worker, reviewer].find(asks) ?? [worker, reviewer].find(busy);
    if (active) {
      add({ ...base, session: active, todo: "show" });
      continue;
    }
    const session = worker ?? reviewer;
    const wrong = own && !pull.draft ? trouble(pull) : null;
    if (wrong) {
      const send = pull.failed_checks.length > 0 || pull.open_threads.length > 0;
      needs.push([2, { ...base, session, why: wrong, todo: worker ? (send ? "send" : "show") : "work" }]);
    } else if (pull.review_requested) {
      const why = { text: `${pull.author} asks for your review`, tone: "accent" as const };
      needs.push([3, { ...base, session, why, todo: reviewer ? "show" : "review" }]);
    } else if (own && !pull.draft && pull.review === "approved" && pull.checks !== "pending") {
      const why = { text: pull.checks === "passing" ? "Approved · checks pass" : "Approved", tone: "good" as const };
      needs.push([4, { ...base, session, why, todo: "merge" }]);
    } else {
      // Nobody has to approve it, as far as GitHub knows.
      const ready = own && !pull.draft && pull.review === "none" && pull.checks === "passing";
      add({ ...base, session, why: pullWhy(pull), todo: ready ? "merge" : session ? "show" : "work" });
    }
  }

  // Issues a pull request or a session is on.
  const taken = new Set(pulls.map((p) => issueOf(p.branch)));
  for (const session of sessions) {
    if (placed.has(session.id)) continue;
    const number = session.worktree?.pull ? null : issueOf(branchOf(session));
    const issue = number === null ? undefined : issues.find((i) => i.number === number);
    if (issue && taken.has(issue.number)) continue; // a second session on it
    if (issue) taken.add(issue.number);
    add({ key: issue ? `i${issue.number}` : session.id, number: issue?.number, title: issue?.title ?? session.name, issue, session, todo: "show" });
  }

  const left = issues.filter((i) => !taken.has(i.number));
  const toStart = (issue: GhIssue): Entry => ({ key: `i${issue.number}`, number: issue.number, title: issue.title, issue, todo: "start" });
  const free = left.filter((i) => i.assignees.length === 0);
  const now = (i: GhIssue) => Number(inProgress(i, today));
  const sorted = (list: [number, Entry][]) => list.sort((a, b) => a[0] - b[0]).map(([, e]) => e);
  return {
    needs: sorted(needs),
    doing: sorted(doing),
    mine: assignedTo(left, viewer).map(toStart),
    free: free.sort((a, b) => now(b) - now(a) || byDue(a, b)).map(toStart),
  };
}

/** How the default branch stands: the last run of each of its workflows. Null: none was read. */
export function branchState(runs: GhRun[], branch: string | null): { state: "passes" | "fails" | "running"; run: GhRun } | null {
  const last = new Map<string, GhRun>();
  for (const run of runs) {
    if (run.branch !== branch || ["skipped", "cancelled", "neutral"].includes(run.conclusion ?? "")) continue;
    const other = last.get(run.workflow);
    if (!other || Date.parse(run.started_at) > Date.parse(other.started_at)) last.set(run.workflow, run);
  }
  const all = [...last.values()].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  const failed = all.find((r) => r.status === "completed" && r.conclusion !== "success");
  if (failed) return { state: "fails", run: failed };
  const running = all.find((r) => r.status !== "completed");
  if (running) return { state: "running", run: running };
  return all[0] ? { state: "passes", run: all[0] } : null;
}

/** The milestone under way: the one due soonest that still has open issues. */
export function currentMilestone(milestones: GhMilestone[]): GhMilestone | null {
  const due = milestones.filter((m) => m.due_on && m.open > 0).sort((a, b) => Date.parse(a.due_on!) - Date.parse(b.due_on!));
  return due[0] ?? null;
}

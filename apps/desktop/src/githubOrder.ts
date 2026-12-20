// Open issues in the project's order: by milestone, the one due soonest first, then
// milestones without a due date (in the order they were made), then issues without
// one; oldest issue first within each.

import type { GhIssue } from "./protocol";

export interface MilestoneGroup {
  /** Null: issues without a milestone. */
  title: string | null;
  due: string | null;
  issues: GhIssue[];
}

export function byMilestone(issues: GhIssue[]): MilestoneGroup[] {
  const groups = new Map<string, MilestoneGroup & { number: number }>();
  for (const issue of issues) {
    const key = issue.milestone ?? "";
    let group = groups.get(key);
    if (!group) {
      group = {
        title: issue.milestone,
        due: issue.milestone_due_on ?? null,
        number: issue.milestone_number ?? Number.MAX_SAFE_INTEGER,
        issues: [],
      };
      groups.set(key, group);
    }
    group.issues.push(issue);
  }
  const rank = (g: MilestoneGroup) => (g.title === null ? 2 : g.due === null ? 1 : 0);
  return [...groups.values()]
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (a.due && b.due ? Date.parse(a.due) - Date.parse(b.due) : 0) ||
        a.number - b.number,
    )
    .map(({ title, due, issues }) => ({ title, due, issues: [...issues].sort((a, b) => a.number - b.number) }));
}

// ---- what the overview puts forward ---------------------------------------

/** Why the overview shows the issues it shows: the first of these that has any. */
export type Focus =
  | "now-mine" // in progress (today between its start and target dates), assigned to you
  | "now-nobody" // in progress, assigned to nobody
  | "now" // in progress, assigned to others
  | "mine" // assigned to you, whatever their dates
  | "nobody" // assigned to nobody
  | "open"; // every open issue

/** In progress on `today` (`YYYY-MM-DD`): within its dates (one of them at least). */
export function inProgress(issue: Pick<GhIssue, "start" | "end">, today: string): boolean {
  const start = issue.start?.slice(0, 10);
  const end = issue.end?.slice(0, 10);
  if (!start && !end) return false;
  return (!start || start <= today) && (!end || today <= end);
}

/** The target date soonest first (none last), then the oldest. */
export function byDue(a: GhIssue, b: GhIssue): number {
  const due = (i: GhIssue) => i.end?.slice(0, 10) ?? "9999";
  return due(a).localeCompare(due(b)) || a.number - b.number;
}

/** The issues assigned to `viewer`, the soonest due first. */
export function assignedTo(issues: GhIssue[], viewer: string): GhIssue[] {
  return issues.filter((i) => i.assignees.includes(viewer)).sort(byDue);
}

/** The issues the overview puts forward, the soonest due first, and why those. */
export function focusIssues(
  issues: GhIssue[],
  viewer: string,
  today: string,
): { focus: Focus; issues: GhIssue[] } | null {
  const mine = (i: GhIssue) => i.assignees.includes(viewer);
  const nobody = (i: GhIssue) => i.assignees.length === 0;
  const now = issues.filter((i) => inProgress(i, today));
  const tiers: [Focus, GhIssue[]][] = [
    ["now-mine", now.filter(mine)],
    ["now-nobody", now.filter(nobody)],
    ["now", now],
    ["mine", issues.filter(mine)],
    ["nobody", issues.filter(nobody)],
    ["open", issues],
  ];
  const found = tiers.find(([, list]) => list.length > 0);
  if (!found) return null;
  return { focus: found[0], issues: [...found[1]].sort(byDue) };
}

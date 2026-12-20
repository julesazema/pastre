import assert from "node:assert/strict";
import { test } from "node:test";
import { branchState, currentMilestone, overviewOf, type Entry } from "./githubOverview.ts";
import type { GhIssue, GhPull, GhRun, SessionInfo } from "./protocol";

const pull = (number: number, branch: string, o: Partial<GhPull> = {}) =>
  ({ number, title: `P${number}`, author: "me", branch, draft: false, checks: "passing", review: "none", review_requested: false, failed_checks: [], open_threads: [], ...o }) as GhPull;
const issue = (number: number, assignees: string[] = [], end: string | null = null) =>
  ({ number, title: `I${number}`, assignees, start: null, end }) as GhIssue;
const session = (id: string, branch: string | null, o: Partial<SessionInfo> = {}, review?: number) =>
  ({
    id, name: id, status: "idle", attention: false,
    worktree: branch && { path: "", branch, pull: review ? { number: review, review: true, head: "" } : null },
    ...o,
  }) as SessionInfo;
const of = (pulls: GhPull[], issues: GhIssue[] = [], sessions: SessionInfo[] = []) => {
  const w = overviewOf({ pulls, issues, sessions, head: "main", viewer: "me", today: "2026-12-20" });
  const short = (l: Entry[]) => l.map((e) => `${e.key}:${e.todo}`);
  return { needs: short(w.needs), doing: short(w.doing), mine: short(w.mine), free: short(w.free), all: w };
};
const check = { name: "test", conclusion: "FAILURE", url: null, title: null };

test("what needs the user, the most pressing first", () => {
  const w = of(
    [
      pull(1, "a", { review: "approved" }),
      pull(2, "b", { author: "sam", review_requested: true }),
      pull(3, "c", { checks: "failing", failed_checks: [check] }),
      pull(4, "d", { checks: "failing", failed_checks: [check] }),
      pull(5, "e"),
      pull(6, "f", { author: "sam" }),
      pull(7, "g", { draft: true, checks: "failing", failed_checks: [check] }),
      pull(8, "h", { review: "changes_requested" }),
    ],
    [],
    [session("s4", "d"), session("s5", "e", { status: "waiting" })],
  );
  assert.deepEqual(w.needs, ["p5:show", "p3:work", "p4:send", "p8:work", "p2:review", "p1:merge"]);
  assert.deepEqual(w.doing, ["p7:work"], "a draft fails in peace, someone else's is not listed");
  assert.deepEqual(w.all.needs[2].why, { text: "1 check failing", tone: "bad" });
});

test("a session at work keeps its pull request out of what needs the user", () => {
  const failing = { checks: "failing" as const, failed_checks: [check] };
  assert.deepEqual(of([pull(3, "c", failing)], [], [session("s", "c", { status: "working" })]).doing, ["p3:show"]);
  assert.deepEqual(of([pull(3, "c", failing)], [], [session("s", "c", { attention: true })]).needs, ["p3:show"], "done: its answer first");
  const asked = pull(2, "b", { author: "sam", review_requested: true });
  assert.deepEqual(of([asked], [], [session("r", "review-2", { status: "working" }, 2)]).doing, ["p2:show"]);
  assert.deepEqual(of([asked], [], [session("r", "review-2", {}, 2)]).needs, ["p2:show"], "still asked");
  assert.deepEqual(of([pull(5, "e")]).doing, ["p5:merge"], "nobody has to approve it");
});

test("each piece of work shows once", () => {
  const w = of(
    [pull(9, "issue-20-x")],
    [issue(20, ["me"]), issue(21, ["me"]), issue(22, ["me"], "2026-12-30"), issue(23, ["me"], "2026-12-21"), issue(24), issue(25, ["sam"])],
    [session("a", "issue-20-x"), session("b", "issue-21-y"), session("c", null, { status: "working" }), session("d", "issue-21-y"), session("e", "review-8", {}, 8)],
  );
  assert.deepEqual(w.doing, ["c:show", "p9:merge", "i21:show", "e:show"]);
  assert.deepEqual(w.mine, ["i23:start", "i22:start"]);
  assert.deepEqual(w.free, ["i24:start"]);
});

test("the default branch: the last run of each workflow", () => {
  const run = (id: number, workflow: string, conclusion: string | null, branch = "main") =>
    ({ id, workflow, branch, conclusion, status: conclusion ? "completed" : "in_progress", started_at: `2026-12-19T10:0${id}:00Z` }) as GhRun;
  assert.equal(branchState([run(1, "CI", "success", "other")], "main"), null);
  assert.equal(branchState([run(2, "CI", "success"), run(1, "CI", "failure")], "main")?.state, "passes");
  assert.equal(branchState([run(3, "Docs", "success"), run(2, "CI", "failure"), run(4, "CI", "cancelled")], "main")?.run.id, 2);
  assert.equal(branchState([run(3, "CI", null), run(2, "CI", "failure")], "main")?.state, "running");
});

test("the milestone under way", () => {
  const m = (title: string, due_on: string | null, open = 1) => ({ title, url: "", due_on, open, closed: 0 });
  assert.equal(currentMilestone([m("later", null), m("b", "2027-02-01"), m("a", "2027-01-01"), m("done", "2026-01-01", 0)])?.title, "a");
  assert.equal(currentMilestone([m("later", null)]), null);
});

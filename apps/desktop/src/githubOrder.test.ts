// Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignedTo, byMilestone, inProgress } from "./githubOrder.ts";
import type { GhIssue } from "./protocol.ts";

function issue(number: number, milestone: string | null, due: string | null = null, n: number | null = null): GhIssue {
  return {
    number,
    title: `#${number}`,
    url: "",
    body: "",
    author: "a",
    created_at: "",
    updated_at: "",
    comments: 0,
    labels: [],
    milestone,
    milestone_due_on: due,
    milestone_number: n,
    assignees: [],
  };
}

test("issues by milestone: due soonest first, then undated, then none; oldest first within", () => {
  const groups = byMilestone([
    issue(9, null),
    issue(8, "Later", null, 4),
    issue(7, "1.5", "2027-03-01T00:00:00Z", 3),
    issue(3, "1.4", "2027-01-15T00:00:00Z", 2),
    issue(5, "Someday", null, 1),
    issue(1, "1.4", "2027-01-15T00:00:00Z", 2),
    issue(2, null),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.issues.map((i) => i.number)]),
    [
      ["1.4", [1, 3]],
      ["1.5", [7]],
      ["Someday", [5]],
      ["Later", [8]],
      [null, [2, 9]],
    ],
  );
});

test("in progress: today within its dates, one of them at least", () => {
  const today = "2026-12-18";
  assert.equal(inProgress({ start: "2026-12-17", end: "2026-12-23" }, today), true);
  assert.equal(inProgress({ start: "2026-12-18", end: "2026-12-18" }, today), true);
  assert.equal(inProgress({ start: "2026-12-19", end: "2026-12-23" }, today), false);
  assert.equal(inProgress({ start: "2026-12-01", end: "2026-12-17" }, today), false);
  assert.equal(inProgress({ start: "2026-12-01T00:00:00Z", end: null }, today), true);
  assert.equal(inProgress({ start: null, end: "2026-12-20" }, today), true);
  assert.equal(inProgress({ start: null, end: null }, today), false);
});

test("assigned to someone: the soonest due first, then the oldest", () => {
  const at = (number: number, assignees: string[], end: string | null) => ({ ...issue(number, null), assignees, end }) as GhIssue;
  const list = [at(4, ["ann"], "2026-12-20"), at(5, ["me"], null), at(3, ["me"], null), at(1, ["me"], "2026-12-24"), at(2, ["me", "ann"], "2026-12-19")];
  assert.deepEqual(
    assignedTo(list, "me").map((i) => i.number),
    [2, 1, 3, 5],
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { pullBranch, reviewAgainPrompt, reviewPrompt, workPrompt } from "./githubPrompts.ts";

const repo = { name: "acme/app" };
const pull = {
  number: 7,
  title: "Fix it",
  url: "https://github.com/acme/app/pull/7",
  body: "<!-- say why -->\nIt was broken.",
  branch: "fix",
  base: "main",
  fork: false,
  mergeable: "MERGEABLE",
  checks: [],
  threads: [],
} as Parameters<typeof workPrompt>[0];

test("work on a pull request: its description, what failed and what is still discussed", () => {
  const text = workPrompt(
    {
      ...pull,
      mergeable: "CONFLICTING",
      checks: [
        { name: "test", state: "failed", url: "https://x/1", title: "2 failed" },
        { name: "lint", state: "passed", url: null, title: null },
      ],
      threads: [
        { path: "a.ts", line: 3, resolved: false, outdated: false, comments: [{ author: "sam", at: "", body: "Why\nthis?" }, { author: "me", at: "", body: "Speed." }] },
        { path: "b.ts", line: 1, resolved: true, outdated: false, comments: [{ author: "sam", at: "", body: "Done" }] },
      ],
    },
    repo,
  );
  assert.match(text, /^Work on pull request #7 of acme\/app: Fix it\n/);
  assert.match(text, /Its branch `fix` is checked out here/);
  assert.match(text, /Its description:\n\nIt was broken\.\n/);
  assert.ok(!text.includes("say why") && !text.includes("lint") && !text.includes("b.ts"));
  assert.match(text, /conflicts with `main`/);
  assert.match(text, /- test: 2 failed \(https:\/\/x\/1\)/);
  assert.match(text, /- a\.ts:3 sam: Why this\? \/ me: Speed\./);
});

test("a fork's branch may be called like one of ours: it gets its own name", () => {
  const fork = { ...pull, branch: "main", fork: true };
  assert.equal(pullBranch(fork), "pr-7");
  assert.equal(pullBranch(pull), "fix");
  assert.match(workPrompt(fork, repo), /on `pr-7`.*Do not push without asking me/);
  assert.match(reviewPrompt(fork, repo), /do not run its code/);
});

test("a review writes nothing, and says what is discussed already", () => {
  const text = reviewPrompt({ ...pull, body: "", threads: [{ path: "a.ts", line: 3, resolved: false, outdated: false, comments: [] }] }, repo);
  assert.ok(!text.includes("description") && !text.includes("fork"));
  assert.match(text, /1 review comment is open on it already .* do not repeat it\./);
  assert.match(text, /Change no file and post nothing on GitHub/);
  assert.match(reviewAgainPrompt(7, "a".repeat(40), "b".repeat(40)), /git log -p a{10}\.\.b{10}/);
});

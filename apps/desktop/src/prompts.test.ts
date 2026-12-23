// Run with `npm test`. The screens are claude 2.1.356's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readPrompt, withQuestion } from "./prompts.ts";

const RULE = "─".repeat(60);
const screen = (text: string) => ["❯ 1. an older line", "● Some answer", RULE, ...text.split("\n")];

const ONE = `  Ask · Database

  Which database should the project use, now that several
  computers share it?
  ❯ 1. SQLite (Recommended)
       One file, nothing to install. Enough
       for a single computer.
    2. PostgreSQL
       A server to run.
    3. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel`;

const SEVERAL = `  Ask  Database ✔   Checks ✔   Submit

  Which checks should run before a release?
    1. [✔] Unit tests
           Fast, on each push.
  ❯ 2. [ ] Type check
           tsc without output.
    3. [ ] Type something else
       Next

  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel`;

test("a question: what it asks, each choice and what it means", () => {
  const p = readPrompt(screen(ONE))!;
  assert.equal(p.question, "Which database should the project use, now that several computers share it?");
  assert.deepEqual(
    p.choices.map((c) => [c.key, c.label, c.description, c.checked, c.selected, c.own]),
    [
      ["1", "SQLite (Recommended)", "One file, nothing to install. Enough for a single computer.", null, true, false],
      ["2", "PostgreSQL", "A server to run.", null, false, false],
      ["3", "Type something else", "", null, false, true],
    ],
  );
  assert.equal(p.next, null);
});

test("several answers: what is ticked, and the row that goes on", () => {
  const p = readPrompt(screen(SEVERAL))!;
  assert.equal(p.question, "Which checks should run before a release?");
  assert.deepEqual(p.choices.map((c) => [c.label, c.checked]), [["Unit tests", true], ["Type check", false], ["Type something else", false]]);
  assert.deepEqual(p.next, { label: "Next", selected: false });
  const there = readPrompt(screen(SEVERAL.replace("❯ 2.", "  2.").replace("     Next", "❯    Next")))!;
  assert.deepEqual(there.next, { label: "Next", selected: true });
});

test("the answers to confirm keep their lines", () => {
  const p = readPrompt(screen(`  Ask  Database ✔   Checks ✔   Submit

  Database:  PostgreSQL
  Checks:    Unit tests, Type check
           
  ❯ 1. Submit answers
    2. Cancel

  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel`))!;
  assert.equal(p.question, "Database:  PostgreSQL\nChecks:    Unit tests, Type check");
  assert.deepEqual(p.choices.map((c) => c.label), ["Submit answers", "Cancel"]);
});

test("a permission prompt: its choices alone", () => {
  const p = readPrompt([RULE, " Bash command", "   rm -r build", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel"])!;
  assert.deepEqual([p.question, p.next], [null, null]);
  assert.deepEqual(p.choices.map((c) => [c.key, c.label, c.description]), [["1", "Yes", ""], ["2", "No", ""]]);
  assert.equal(readPrompt(["Nothing to choose"]), null);
  assert.equal(readPrompt(["❯ 1. Yes", "  2. No", "later"], 2), null, "scrolled off the screen");
});

test("claude's own words replace the wrapped ones", () => {
  const p = readPrompt(screen(ONE.replace("PostgreSQL\n       A server", "PostgreSQL, a\n       database server")))!;
  const asked = [
    { question: "Another one?", header: "", options: [{ label: "x", description: "y" }] },
    {
      question: "Which database should the project use, now that several computers share it?",
      header: "Database",
      options: [
        { label: "SQLite (Recommended)", description: "One file." },
        { label: "PostgreSQL, a database server", description: "To run." },
      ],
    },
  ];
  const q = withQuestion(p, asked);
  assert.deepEqual([q.choices[1].label, q.choices[1].description, q.choices[1].key], ["PostgreSQL, a database server", "To run.", "2"]);
  assert.equal(q.choices[2].own, true);
  assert.equal(withQuestion(p, asked.slice(0, 1)), p);
});

// Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeFile, markdownFile, parseBlocks, plainMarkdown } from "./markdown.ts";

test("splits an answer into blocks", () => {
  const text = [
    "## Plan",
    "",
    "First a paragraph",
    "on two lines.",
    "",
    "1. one",
    "2. two",
    "   continued",
    "- a",
    "- b",
    "",
    "```rust",
    "fn main() {}",
    "",
    "```",
    "> quoted",
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |",
    "---",
    "End.",
  ].join("\n");
  assert.deepEqual(parseBlocks(text), [
    { kind: "heading", level: 2, text: "Plan" },
    { kind: "para", text: "First a paragraph\non two lines." },
    { kind: "list", ordered: true, items: [{ text: "one" }, { text: "two\ncontinued" }] },
    { kind: "list", ordered: false, items: [{ text: "a" }, { text: "b" }] },
    { kind: "code", lang: "rust", text: "fn main() {}\n" },
    { kind: "quote", text: "quoted" },
    { kind: "table", text: "| A | B |\n| 1 | 2 |" },
    { kind: "rule" },
    { kind: "para", text: "End." },
  ]);
});

test("an unclosed code block runs to the end", () => {
  assert.deepEqual(parseBlocks("```\nstill writing"), [{ kind: "code", lang: "", text: "still writing" }]);
});

test("file names in the text are recognized, other code is not", () => {
  for (const yes of ["src/app.ts", "crates/daemon/src/hub.rs:42", "./run", "~/notes/todo", "/etc/hosts", "Cargo.toml", "a.test.ts:3:9"]) {
    assert.ok(looksLikeFile(yes), yes);
  }
  for (const no of ["useApp.getState", "v0.1.5", "src/", "https://x.dev/a.ts", "npm test", "a/b c", "x", "1.5", "C:"]) {
    assert.ok(!looksLikeFile(no), no);
  }
});

test("GitHub's Markdown without its HTML, code left as it is", () => {
  const text = "<h1>Title</h1>\n<!-- `template` -->\n![pic](a.png) `GET ?after=<cursor>` <b>bold</b>\n\n```ts\nconst a: Vec<u8> = <T>x; <!-- kept -->\n```\n<br>end";
  assert.equal(
    plainMarkdown(text),
    "Title\n\n `GET ?after=<cursor>` bold\n\n```ts\nconst a: Vec<u8> = <T>x; <!-- kept -->\n```\nend",
  );
});

test("a file's front matter is shown as code, a rule at the top is not", () => {
  assert.equal(markdownFile("---\r\nname: a\r\nb: <x>\r\n---\r\n# T\r\n"), "```yaml\nname: a\nb: <x>\n```\n\n# T");
  assert.equal(markdownFile("---\nSome text\n---\nmore"), "---\nSome text\n---\nmore");
  assert.equal(markdownFile("# T\n\n---\na: b\n---"), "# T\n\n---\na: b\n---");
});

test("tasks, done or not, nested ones too", () => {
  const text = "- [x] Tests\n- [ ] Docs\n  on two lines\n  - [X] README\n\t- [ ] Site\n- not a [x] task\n- [link](a)";
  assert.deepEqual(parseBlocks(text), [
    {
      kind: "list",
      ordered: false,
      items: [
        { text: "Tests", done: true },
        {
          text: "Docs\non two lines",
          done: false,
          sub: [{ kind: "list", ordered: false, items: [{ text: "README", done: true, sub: [{ kind: "list", ordered: false, items: [{ text: "Site", done: false }] }] }] }],
        },
        { text: "not a [x] task" },
        { text: "[link](a)" },
      ],
    },
  ]);
});

test("a list indented under a text is read (and ends)", () => {
  assert.deepEqual(parseBlocks("Do:\n  - a\n  - b\nend"), [
    { kind: "para", text: "Do:" },
    { kind: "list", ordered: false, items: [{ text: "a" }, { text: "b" }] },
    { kind: "para", text: "end" },
  ]);
});

test("blank lines do not cut a list, nor the code in it", () => {
  assert.deepEqual(parseBlocks("1. one\n\n   ```sh\n   a\n\n     b\n   ```\n\n2. two\n\nend"), [
    {
      kind: "list",
      ordered: true,
      items: [{ text: "one", sub: [{ kind: "code", lang: "sh", text: "a\n\n  b" }] }, { text: "two" }],
    },
    { kind: "para", text: "end" },
  ]);
});

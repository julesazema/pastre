import assert from "node:assert/strict";
import { test } from "node:test";
import { chatRows, mergeChanges, pendingTool, queuedMessages, stepText, took, tokens, turnStart, type Results, type Tool } from "./chatRows.ts";
import type { ChatItem } from "./protocol.ts";
import { commandTyped, matching, opensInTerminal } from "./slashCommands.ts";

const at = (s: number) => new Date(Date.UTC(2026, 11, 27, 10, 0, s)).toISOString();
let n = 0;
const user = (text: string, s = 0): ChatItem => ({ id: `u${n++}`, at: at(s), kind: "user", text, images: 0 });
const says = (text: string, s = 0): ChatItem => ({ id: `a${n++}`, at: at(s), kind: "assistant", text });
const tool = (name: string, arg: string, s = 0, title?: string): Tool => ({
  id: `t${n}`, at: at(s), kind: "tool", tool_id: `t${n++}`, name, summary: arg ? `${name}: ${arg}` : name, detail: null, diff: false, title,
});
const results = (...of: [Tool, number, { path: string; added: number; removed: number }[]?][]): Results =>
  new Map(of.map(([t, s, changes]) => [t.tool_id, { id: `r${t.id}`, at: at(s), kind: "tool_result", tool_id: t.tool_id, text: "", error: false, changes }]));

test("tools in a row are one block, said in words", () => {
  const [r1, r2, b, e] = [tool("Read", "src/a.ts", 1), tool("Read", "src/b.ts", 2), tool("Bash", "npm test", 3, "Run the tests"), tool("Edit", "src/a.ts", 9)];
  const res = results([r1, 1], [r2, 2], [b, 8], [e, 10, [{ path: "src/a.ts", added: 3, removed: 1 }]]);
  const rows = chatRows([user("go", 0), r1, r2, b, e, says("done", 12)], res, false);
  assert.deepEqual(rows.map((r) => r.kind), ["turn", "item", "work", "item", "summary"]);
  const work = rows[2];
  assert(work.kind === "work");
  assert.deepEqual(work.steps.map((s) => s.text), ["Read 2 files", "Run the tests", "Edit a.ts"]);
  assert.deepEqual([work.count, work.ms, work.live], [4, 9000, false]);
  const end = rows[4];
  assert(end.kind === "summary");
  assert.deepEqual(end.summary, { ms: 12000, files: [{ path: "src/a.ts", added: 3, removed: 1 }], stopped: false });
});

test("the block claude is on is live; a turn with one block has no summary", () => {
  const b = tool("Bash", "ls", 1);
  const items = [user("go"), says("Let me look"), b];
  const last = chatRows(items, new Map(), true).at(-1);
  assert(last?.kind === "work" && last.live);
  assert.equal(pendingTool(items, new Map())?.id, b.id);
  assert.equal(pendingTool(items, results([b, 2])), null);
  const over = chatRows([...items, says("Here")], results([b, 2]), false);
  assert.deepEqual(over.map((r) => r.kind), ["turn", "item", "item", "work", "item"]);
  assert(chatRows([...items, says("Here")], results([b, 2]), true).every((r) => r.kind !== "work" || !r.live));
});

test("messages wait until claude reads them", () => {
  const q = (text: string): ChatItem => ({ id: `q${n++}`, at: null, kind: "queued", text });
  const un = (text: string | null): ChatItem => ({ id: `q${n++}`, at: null, kind: "unqueued", text });
  const texts = (items: ChatItem[]) => queuedMessages(items).map((m) => m.text);
  assert.deepEqual(texts([q("a"), q("b"), un("a")]), ["b"]);
  assert.deepEqual(texts([q("a"), user("a")]), []);
  assert.deepEqual(texts([q("a"), q("b"), un(null), q("c")]), ["c"]);
  assert.deepEqual(chatRows([q("a")], new Map(), true), []);
});

test("a message read in the middle of a turn does not end it", () => {
  const [a, b] = [tool("Bash", "a", 1), tool("Bash", "b", 20)];
  const un: ChatItem = { id: "un", at: at(19), kind: "unqueued", text: "and that" };
  const items = [user("go", 0), says("ok", 1), a, un, user("and that", 19), b];
  const res = results([a, 18], [b, 30]);
  assert.deepEqual(chatRows(items, res, true).map((r) => r.kind), ["turn", "item", "item", "work", "item", "work"]);
  assert.equal(turnStart(items), at(0));
  const end = chatRows(items, res, false).at(-1);
  assert(end?.kind === "summary" && end.summary.ms === 30_000);
});

test("words and numbers", () => {
  assert.equal(stepText(tool("mcp__claude_ai_Gmail__search_threads", "")), "Gmail: search threads");
  assert.equal(stepText(tool("WebFetch", "https://a.b/c")), "Read a.b/c");
  assert.deepEqual([took(45_000), took(185_000), took(4_320_000)], ["45 s", "3 min 05", "1 h 12"]);
  assert.deepEqual([tokens(850), tokens(142_400), tokens(1_200_000)], ["850", "142k", "1.2M"]);
  assert.deepEqual(mergeChanges([{ path: "a", added: 1, removed: 0 }, { path: "a", added: null, removed: null }]), [{ path: "a", added: 1, removed: 0 }]);
});

test("slash commands", () => {
  assert.deepEqual([commandTyped("/co"), commandTyped("/"), commandTyped("/co x"), commandTyped("a /co"), commandTyped("/home/x")], ["co", "", null, null, null]);
  const more = [{ name: "git:clean", description: "" }, { name: "init", description: "mine" }];
  assert.equal(matching("cl", more)[0].name, "clear");
  assert(matching("cl", more).some((c) => c.name === "git:clean"));
  assert.deepEqual(matching("init", more), [{ name: "init", description: "mine" }]);
  assert.deepEqual([opensInTerminal("/model"), opensInTerminal("/model opus"), opensInTerminal("/compact")], [true, false, false]);
});

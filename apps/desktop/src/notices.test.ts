// Run with `npm test`. The same cases as crates/protocol/src/notice.rs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { needingYou, noticeFor } from "./notices.ts";
import type { SessionInfo } from "./protocol.ts";

const state = (status: SessionInfo["status"], attention: boolean, exit_code: number | null = null) => ({
  status,
  attention,
  exit_code,
  detail: null,
});
const kind = (prev: ReturnType<typeof state> | undefined, next: ReturnType<typeof state>) => noticeFor(prev, next)?.kind;

test("a first sight never notifies", () => {
  assert.equal(kind(undefined, state("waiting", true)), undefined);
});

test("turn ends and prompts notify once", () => {
  assert.equal(kind(state("working", false), state("idle", true)), "finished");
  assert.equal(kind(state("idle", true), state("idle", true)), undefined);
  assert.equal(kind(state("working", false), state("waiting", true)), "waiting");
  assert.equal(kind(state("waiting", true), state("waiting", true)), undefined);
  assert.equal(kind(state("working", false), state("idle", false)), undefined);
});

test("only real failures notify on exit", () => {
  const from = state("idle", false);
  assert.equal(kind(from, state("exited", false, 1)), "crashed");
  assert.equal(kind(from, state("exited", false, 0)), undefined);
  assert.equal(kind(from, state("exited", false, 129)), undefined);
});

test("the tray lists waiting sessions first", () => {
  const s = (id: string, status: SessionInfo["status"], attention: boolean) => ({ id, name: id, status, attention });
  const list = needingYou([s("b", "idle", true), s("c", "waiting", false), s("a", "working", false)]);
  assert.deepEqual(list, [
    { id: "c", label: "c — waiting for you" },
    { id: "b", label: "b — finished" },
  ]);
});

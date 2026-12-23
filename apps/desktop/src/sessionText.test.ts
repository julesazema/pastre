// Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { askedQuestion, stateFor, stateLine, stateText } from "./sessionText.ts";
import type { SessionInfo } from "./protocol.ts";

const now = 10_000_000_000;
const session = (o: Partial<SessionInfo>) => ({ status: "idle", attention: false, status_changed_at_ms: now - 125_000, ...o }) as SessionInfo;

test("what a session does, and for how long", () => {
  const working = session({ status: "working", activity: "Edit: a.ts", turn_started_ms: now - 82_000 });
  assert.deepEqual([stateText(working), stateFor(working, now)], ["Edit: a.ts", "1m 22s"]);
  assert.equal(stateLine(working, now), "Edit: a.ts · 1m 22s");
  const asks = session({ agent: "claude", status: "waiting", detail: "Claude needs your permission", activity: "AskUserQuestion: Which one?" });
  assert.deepEqual([askedQuestion(asks), stateText(asks)], ["Which one?", "Which one?"]);
  assert.equal(askedQuestion({ ...asks, activity: "Bash: npm test" }), null);
  const idle = session({ last_turn_ms: 192_000 });
  assert.deepEqual([stateText(idle), stateFor(idle, now)], ["Idle", "2m"]);
  assert.equal(stateLine(idle, now), "Idle · last turn 3m 12s");
  assert.equal(stateText(session({ attention: true })), "Finished — your turn");
  assert.equal(stateFor(session({ status: "starting" }), now), "");
  assert.equal(stateFor(session({ status: "exited", status_changed_at_ms: now - 3 * 86_400_000 }), now), "3d");
});

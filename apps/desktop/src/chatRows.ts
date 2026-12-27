// What the conversation view shows, from the entries of the transcript: the tools
// claude ran in a row become one block of steps, each said in words; a turn starts
// with your message and ends with what it took.

import type { ChatItem } from "./protocol";

export type Tool = Extract<ChatItem, { kind: "tool" }>;
export type Result = Extract<ChatItem, { kind: "tool_result" }>;
export type Results = Map<string, Result>;

/** A file changed, and by how many lines (none known: null). */
export interface Changed {
  path: string;
  added: number | null;
  removed: number | null;
}

export type StepKind = "read" | "edit" | "run" | "search" | "web" | "agent" | "other";

/** One line of a block: a tool, or files read one after the other. */
export interface Step {
  id: string;
  kind: StepKind;
  text: string;
  tools: Tool[];
}

export interface TurnSummary {
  ms: number | null;
  files: Changed[];
  /** You interrupted it. */
  stopped: boolean;
}

export type Row =
  | { kind: "item"; item: ChatItem }
  | { kind: "turn"; id: string; at: string | null }
  | { kind: "work"; id: string; steps: Step[]; count: number; ms: number | null; live: boolean }
  | { kind: "summary"; id: string; summary: TurnSummary };

const WRITES = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const KINDS: Record<string, StepKind> = {
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "run",
  Grep: "search",
  Glob: "search",
  ToolSearch: "search",
  WebSearch: "web",
  WebFetch: "web",
  Task: "agent",
  Agent: "agent",
};

/** What a tool was given, as its summary says (`Edit: src/a.ts`). */
export const argument = (tool: Tool) => (tool.summary.startsWith(`${tool.name}: `) ? tool.summary.slice(tool.name.length + 2) : "");
const base = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/** A tool call in words: `Edit store.ts`, or what claude says the command is for. */
export function stepText(tool: Tool): string {
  if (tool.title) return tool.title;
  const arg = argument(tool);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool.name);
  if (mcp) {
    const words = (s: string) => s.replace(/^(claude_ai|plugin)_/, "").replace(/[_-]+/g, " ").trim();
    return `${words(mcp[1])}: ${words(mcp[2])}`;
  }
  if (!arg) return tool.name;
  switch (tool.name) {
    case "Bash":
      return arg;
    case "Read":
      return `Read ${base(arg)}`;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `Edit ${base(arg)}`;
    case "Write":
      return `Write ${base(arg)}`;
    case "Grep":
      return `Search “${arg}”`;
    case "Glob":
      return `Find ${arg}`;
    case "WebSearch":
      return `Search the web: ${arg}`;
    case "WebFetch":
      return `Read ${arg.replace(/^https?:\/\//, "")}`;
    default:
      return `${tool.name}: ${arg}`;
  }
}

function steps(tools: Tool[]): Step[] {
  const out: Step[] = [];
  for (const t of tools) {
    const last = out[out.length - 1];
    if (t.name === "Read" && last?.tools[0].name === "Read") {
      last.tools.push(t);
      last.text = `Read ${last.tools.length} files`;
    } else out.push({ id: t.id, kind: KINDS[t.name] ?? "other", text: stepText(t), tools: [t] });
  }
  return out;
}

/** The files a tool changed: what its result says, else (an older daemon) its argument. */
export function changedBy(tool: Tool, result: Result | undefined): Changed[] {
  if (!result || result.error) return [];
  if (result.changes?.length) return result.changes;
  const path = WRITES.has(tool.name) ? argument(tool) : "";
  return path ? [{ path, added: null, removed: null }] : [];
}

const sum = (a: number | null, b: number | null) => (a === null || b === null ? (a ?? b) : a + b);

/** The same files, each once, with all its lines. */
export function mergeChanges(changes: Changed[]): Changed[] {
  const by = new Map<string, Changed>();
  for (const c of changes) {
    const old = by.get(c.path);
    by.set(c.path, old ? { ...old, added: sum(old.added, c.added), removed: sum(old.removed, c.removed) } : { ...c });
  }
  return [...by.values()];
}

export function between(from: string | null | undefined, to: string | null | undefined): number | null {
  const ms = from && to ? Date.parse(to) - Date.parse(from) : NaN;
  return ms >= 0 ? ms : null;
}

/** Your messages claude read in the middle of a turn, which goes on: out of the queue just before. */
function midTurn(items: ChatItem[]): Set<string> {
  const found = new Set<string>();
  let taken: string | null = null;
  for (const i of items) {
    if (i.kind === "unqueued") taken = i.text;
    else if (i.kind === "user") {
      if (taken !== null && taken === i.text) found.add(i.id);
      taken = null;
    }
  }
  return found;
}

const later = (a: string | null, b: string | null | undefined) => (a && b && Date.parse(b) < Date.parse(a) ? a : (b ?? a));

/** `ongoing`: claude has not finished its turn. */
export function chatRows(items: ChatItem[], results: Results, ongoing: boolean): Row[] {
  const out: Row[] = [];
  const meanwhile = midTurn(items);
  let run: Tool[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const last = run[run.length - 1];
    const ms = between(run[0].at, results.get(last.tool_id)?.at ?? last.at);
    out.push({ kind: "work", id: run[0].id, steps: steps(run), count: run.length, ms, live: false });
    run = [];
  };
  let turn: { first: string | null; last: string | null; blocks: number; changes: Changed[]; answered: boolean; stopped: boolean } | null = null;
  const endTurn = (id: string) => {
    flush();
    const files = turn ? mergeChanges(turn.changes) : [];
    // One block alone already says how long it took.
    if (turn?.answered && (turn.blocks > 1 || files.length > 0)) {
      out.push({ kind: "summary", id: `end-${id}`, summary: { ms: between(turn.first, turn.last), files, stopped: turn.stopped } });
    }
    turn = null;
  };
  for (const item of items) {
    if (item.kind === "tool_result" || item.kind === "queued" || item.kind === "unqueued") continue;
    if (item.kind === "user" && !(turn && meanwhile.has(item.id))) {
      endTurn(item.id);
      out.push({ kind: "turn", id: `turn-${item.id}`, at: item.at ?? null });
    }
    turn ??= { first: item.at ?? null, last: null, blocks: 0, changes: [], answered: false, stopped: false };
    turn.last = later(turn.last, item.at);
    if (item.kind === "tool" && !item.questions?.length) {
      if (run.length === 0) turn.blocks++;
      run.push(item);
      turn.last = later(turn.last, results.get(item.tool_id)?.at);
      turn.changes.push(...changedBy(item, results.get(item.tool_id)));
      continue;
    }
    if (item.kind === "assistant") turn.answered = true;
    turn.stopped = item.kind === "notice" && item.text === "Interrupted";
    flush();
    out.push({ kind: "item", item });
  }
  if (!ongoing) {
    endTurn("last");
    return out;
  }
  flush();
  const last = out[out.length - 1];
  if (last?.kind === "work") last.live = true;
  return out;
}

/** When the turn claude is on started. */
export function turnStart(items: ChatItem[]): string | null {
  const meanwhile = midTurn(items);
  const start = [...items].reverse().find((i) => i.kind === "user" && !meanwhile.has(i.id));
  return start?.at ?? null;
}

/** Your messages claude has not read yet. */
export function queuedMessages(items: ChatItem[]): { id: string; text: string }[] {
  let waiting: { id: string; text: string }[] = [];
  const drop = (text: string) => {
    const at = waiting.findIndex((w) => w.text === text);
    if (at >= 0) waiting.splice(at, 1);
  };
  for (const i of items) {
    if (i.kind === "queued") waiting.push({ id: i.id, text: i.text });
    else if (i.kind === "unqueued") {
      if (i.text == null) waiting = [];
      else drop(i.text);
    } else if (i.kind === "user") drop(i.text);
  }
  return waiting;
}

/** The tool claude is on, or asks permission for: the first of the last ones without a result. */
export function pendingTool(items: ChatItem[], results: Results): Tool | null {
  let found: Tool | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "user" || item.kind === "assistant") break;
    if (item.kind === "tool" && !results.has(item.tool_id)) found = item;
  }
  return found;
}

/** You stopped claude, and nothing came after: it may still be said to work for a while. */
export function interrupted(items: ChatItem[]): boolean {
  const last = items[items.length - 1];
  return last?.kind === "notice" && last.text === "Interrupted";
}

/** `45 s`, `4 min 05`, `1 h 12`. */
export function took(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const two = (n: number) => String(n).padStart(2, "0");
  if (s < 3600) return `${Math.floor(s / 60)} min ${two(s % 60)}`;
  const min = Math.round(s / 60);
  return `${Math.floor(min / 60)} h ${two(min % 60)}`;
}

/** `142k`, `1.2M`. */
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  return n < 999_500 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`;
}

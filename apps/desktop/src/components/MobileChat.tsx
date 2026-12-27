// A claude session as a conversation (the phone's, and ChatPane on a computer): what you asked, what claude
// answered, and the tools it used (opened with a tap). Each turn starts with
// when you asked and ends with what it took. Read from claude's transcript; the
// input bar below still types into the session.

import { ArrowDown, Check, ChevronDown, ChevronRight, Image as ImageIcon, LoaderCircle, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { transcript } from "../daemon";
import type { ChatItem, ChatQuestion, SessionId } from "../protocol";
import { useApp } from "../store";
import { relativeTo } from "../terminals";
import { Markdown, MarkdownFiles } from "./Markdown";
import { DiffLines } from "./MobileFiles";

type Tool = Extract<ChatItem, { kind: "tool" }>;
type Result = Extract<ChatItem, { kind: "tool_result" }>;

/** What a turn took: steps, the files it changed, how long. */
interface TurnSummary {
  steps: number;
  files: string[];
  ms: number | null;
}

/**
 * What the view shows: tools run in a row are grouped; a turn (your message and
 * what follows) starts with when you sent it and ends with what it took.
 */
type Row =
  | { kind: "item"; item: ChatItem }
  | { kind: "tools"; id: string; tools: Tool[] }
  | { kind: "turn"; id: string; at: string | null }
  | { kind: "summary"; id: string; summary: TurnSummary };

/** Consecutive tools of the same turn, shown as one row past this many. */
const GROUP_FROM = 3;
/** Tools that change a file; their summary is `Edit: <path>`. */
const WRITES = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

function rows(items: ChatItem[], results: Map<string, Result>, ongoing: boolean): Row[] {
  const out: Row[] = [];
  let run: Tool[] = [];
  const flush = () => {
    if (run.length >= GROUP_FROM) out.push({ kind: "tools", id: run[0].id, tools: run });
    else for (const t of run) out.push({ kind: "item", item: t });
    run = [];
  };
  // The turn being read: from its first item to its last.
  let turn: { first: string | null; last: string | null; steps: number; files: string[]; answered: boolean } | null =
    null;
  const endTurn = (id: string) => {
    flush();
    if (turn && turn.steps > 0 && turn.answered) {
      const ms = turn.first && turn.last ? Date.parse(turn.last) - Date.parse(turn.first) : NaN;
      out.push({ kind: "summary", id: `end-${id}`, summary: { steps: turn.steps, files: turn.files, ms: ms >= 0 ? ms : null } });
    }
    turn = null;
  };
  for (const item of items) {
    if (item.kind === "tool_result") continue;
    if (item.kind === "user") {
      endTurn(item.id);
      out.push({ kind: "turn", id: `turn-${item.id}`, at: item.at ?? null });
    }
    turn ??= { first: item.at ?? null, last: null, steps: 0, files: [], answered: false };
    turn.last = item.at ?? turn.last;
    if (item.kind === "tool") {
      turn.steps++;
      const path = item.summary.slice(item.name.length + 2);
      if (WRITES.has(item.name) && path && !results.get(item.tool_id)?.error && !turn.files.includes(path)) {
        turn.files.push(path);
      }
      if (item.questions?.length) {
        // Never folded away with the other steps.
        flush();
        out.push({ kind: "item", item });
      } else run.push(item);
      continue;
    }
    if (item.kind === "assistant") turn.answered = true;
    flush();
    out.push({ kind: "item", item });
  }
  // The last turn is over once the agent stops.
  if (ongoing) flush();
  else endTurn("last");
  return out;
}

/** `14:32`, `Yesterday 14:32`, `Mon 14:32` or `3 Dec 14:32`. */
function when(at: string): string | null {
  const t = new Date(at);
  if (Number.isNaN(t.getTime())) return null;
  const time = t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date()) - day(t)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${t.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return `${t.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

/** `45 s`, `4 min`, `1 h 12`. */
function took(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
}

/** Follows the conversation: all of it on open, then what claude adds. */
function useTranscript(id: SessionId, shown: boolean) {
  const status = useApp((s) => s.sessions[id]?.status);
  const conversationId = useApp((s) => s.sessions[id]?.agent_session_id ?? null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [earlier, setEarlier] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cursor = useRef<{ conversation: string | null; next: number | null }>({ conversation: null, next: null });

  useEffect(() => {
    if (!shown) return;
    let stopped = false;
    let timer: number | undefined;
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        const c = cursor.current;
        const chunk = await transcript(id, c.conversation === conversationId ? c.next : null);
        if (stopped) return;
        const fresh = chunk.reset || chunk.conversation !== c.conversation;
        cursor.current = { conversation: chunk.conversation, next: chunk.next };
        if (fresh) {
          setItems(chunk.items);
          setEarlier(chunk.earlier);
        } else if (chunk.items.length > 0) {
          setItems((old) => {
            const seen = new Set(old.map((i) => i.id));
            return [...old, ...chunk.items.filter((i) => !seen.has(i.id))];
          });
        }
        setError(null);
        setLoaded(true);
      } catch (e) {
        if (!stopped) setError(String(e).replace(/^Error: /, ""));
      } finally {
        busy = false;
      }
    };
    const busyNow = status === "working" || status === "starting" || status === "waiting";
    const loop = () => {
      void poll().finally(() => {
        if (!stopped && document.visibilityState === "visible") timer = window.setTimeout(loop, busyNow ? 1200 : 4000);
      });
    };
    loop();
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        window.clearTimeout(timer);
        loop();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // A status change polls at once (a turn ended, the agent asks something).
  }, [id, status, conversationId, shown]);

  return { items, earlier, loaded, error };
}

interface Props {
  id: SessionId;
  /** Opens a file named in the conversation (relative to the session's folder, maybe with `:line`). */
  onOpenFile: (path: string) => void;
  /** The questions claude waits an answer to (none: empty). */
  onAsked: (questions: ChatQuestion[]) => void;
  /** In a tab that is not on screen: false, and nothing is read. */
  shown?: boolean;
}

const NONE: ChatQuestion[] = [];

export function MobileChat({ id, onOpenFile, onAsked, shown = true }: Props) {
  const info = useApp((s) => s.sessions[id]);
  const { items, earlier, loaded, error } = useTranscript(id, shown);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const height = useRef(0);
  const [showDown, setShowDown] = useState(false);

  const results = useMemo(() => {
    const map = new Map<string, Result>();
    for (const i of items) if (i.kind === "tool_result") map.set(i.tool_id, i);
    return map;
  }, [items]);
  const asked = useMemo(() => {
    const last = [...items].reverse().find((i) => i.kind === "tool" && i.questions?.length);
    return last?.kind === "tool" && !results.has(last.tool_id) ? last.questions! : NONE;
  }, [items, results]);
  useEffect(() => onAsked(asked), [asked, onAsked]);
  const working = info?.status === "working" || info?.status === "starting";
  const list = useMemo(() => rows(items, results, working), [items, results, working]);

  // Stay at the bottom while it is followed; leave it where it is when read higher up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [list, info?.status]);

  // Also when the room for it changes: a question below it, the keyboard, the phone turned.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      height.current = el.clientHeight;
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const el = scroller.current;
    // Moved by the change of its size, not by a finger: the observer sees to it.
    if (!el || el.clientHeight !== height.current) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setShowDown(!atBottom.current);
  };

  return (
    <MarkdownFiles.Provider value={onOpenFile}>
    <div className="m-chat-wrap">
      <div className="m-chat" ref={scroller} onScroll={onScroll}>
        {earlier && <p className="m-chat-notice">Earlier messages are not shown here.</p>}
        {!loaded && !error && <p className="m-empty">Reading the conversation…</p>}
        {error && <p className="m-empty">{error}</p>}
        {loaded && items.length === 0 && !error && (
          <p className="m-empty">No messages yet. Write to Claude below.</p>
        )}
        {list.map((row) => {
          switch (row.kind) {
            case "tools":
              return <ToolGroup key={row.id} tools={row.tools} results={results} />;
            case "turn": {
              const time = row.at && when(row.at);
              return (
                <div key={row.id} className="m-turn">
                  {time && <span>{time}</span>}
                </div>
              );
            }
            case "summary":
              return <Summary key={row.id} summary={row.summary} cwd={info?.cwd ?? ""} onOpenFile={onOpenFile} />;
            default:
              return <Entry key={row.item.id} item={row.item} results={results} />;
          }
        })}
        {working && (
          <div className="m-chat-working">
            <LoaderCircle size={14} className="spin" /> {info?.activity ?? "Working…"}
          </div>
        )}
      </div>
      {showDown && (
        <button
          className="m-to-bottom"
          aria-label="Latest messages"
          onClick={() => {
            const el = scroller.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          <ArrowDown size={18} />
        </button>
      )}
    </div>
    </MarkdownFiles.Provider>
  );
}

/** Files listed at the end of a turn before "+ n more". */
const FILES_SHOWN = 4;

/** A changed file as listed: from the session's folder, else its folder and name. */
function shortFile(cwd: string, path: string): string {
  const rel = path.startsWith("/") ? relativeTo(cwd, path) : path;
  if (rel && !rel.startsWith("..")) return rel;
  return path.split("/").filter(Boolean).slice(-2).join("/");
}

/** The end of a turn: how many steps, how long, the files changed (each opens). */
function Summary({ summary, cwd, onOpenFile }: { summary: TurnSummary; cwd: string; onOpenFile: (path: string) => void }) {
  const { steps, files, ms } = summary;
  const [all, setAll] = useState(false);
  const shown = all || files.length <= FILES_SHOWN + 1 ? files : files.slice(0, FILES_SHOWN);
  const parts = [steps === 1 ? "1 step" : `${steps} steps`, ms !== null && ms >= 1000 ? took(ms) : null];
  return (
    <div className="m-summary">
      <span className="m-summary-line">
        <Check size={13} /> {parts.filter(Boolean).join(" · ")}
        {files.length > 0 && ` · ${files.length === 1 ? "1 file changed" : `${files.length} files changed`}`}
      </span>
      {files.length > 0 && (
        <span className="m-summary-files">
          {shown.map((f) => (
            <button key={f} type="button" className="md-file" title={f} onClick={() => onOpenFile(f)}>
              <code>{shortFile(cwd, f)}</code>
            </button>
          ))}
          {shown.length < files.length && (
            <button type="button" className="m-summary-more" onClick={() => setAll(true)}>
              + {files.length - shown.length} more
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function Entry({ item, results }: { item: ChatItem; results: Map<string, Result> }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="m-msg user">
          {item.images > 0 && (
            <span className="m-msg-images">
              <ImageIcon size={13} /> {item.images === 1 ? "1 picture" : `${item.images} pictures`}
            </span>
          )}
          {item.text && <div className="m-msg-text">{item.text.replace(/^(\[Image #\d+\]\s*)+/, "")}</div>}
        </div>
      );
    case "assistant":
      return (
        <div className="m-msg assistant">
          <Markdown text={item.text} />
        </div>
      );
    case "tool":
      if (item.questions?.length) return <Questions questions={item.questions} result={results.get(item.tool_id)} />;
      return <ToolRow tool={item} result={results.get(item.tool_id)} />;
    case "notice":
      return <p className="m-chat-notice">{item.text}</p>;
    default:
      return null;
  }
}

/** What claude asked, and what was answered; a tap shows the choices there were. */
function Questions({ questions, result }: { questions: ChatQuestion[]; result?: Result }) {
  const [open, setOpen] = useState(false);
  return (
    <button className="m-asked" aria-expanded={open} onClick={() => setOpen(!open)}>
      {questions.map((q) => {
        const answer = result?.answers?.[q.question];
        return (
          <span key={q.question} className="m-asked-one">
            {q.header && <span className="m-asked-head">{q.header}</span>}
            <span className="m-asked-text">{q.question}</span>
            {open &&
              q.options.map((o) => (
                <span key={o.label} className="m-asked-option">
                  <span className="strong">{o.label}</span>
                  {o.description && <span className="muted"> · {o.description}</span>}
                </span>
              ))}
            <span className={`m-asked-answer${answer ? "" : " none"}`}>
              {answer ? <Check size={14} /> : null}
              {answer ?? (result ? "Not answered" : "Waiting for your answer")}
            </span>
          </span>
        );
      })}
    </button>
  );
}

function ToolState({ result }: { result?: Result }) {
  if (!result) return <LoaderCircle size={13} className="spin muted" />;
  return result.error ? <X size={13} className="m-tool-err" /> : <Check size={13} className="m-tool-ok" />;
}

function ToolRow({ tool, result }: { tool: Tool; result?: Result }) {
  const [open, setOpen] = useState(false);
  const hasMore = Boolean(tool.detail || result?.text);
  return (
    <div className={`m-tool${open ? " open" : ""}`}>
      <button className="m-tool-head" onClick={() => hasMore && setOpen(!open)} disabled={!hasMore}>
        <ToolState result={result} />
        <span className="m-tool-summary">{tool.summary}</span>
        {hasMore && (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
      </button>
      {open && (
        <div className="m-tool-body">
          {tool.detail &&
            (tool.diff ? (
              <DiffLines text={tool.detail.replace(/^([-+]) /gm, "$1")} />
            ) : (
              <pre className="m-tool-detail">{tool.detail}</pre>
            ))}
          {result?.text && <pre className={`m-tool-result${result.error ? " error" : ""}`}>{result.text}</pre>}
        </div>
      )}
    </div>
  );
}

function ToolGroup({ tools, results }: { tools: Tool[]; results: Map<string, Result> }) {
  const [open, setOpen] = useState(false);
  const last = tools[tools.length - 1];
  const failed = tools.filter((t) => results.get(t.tool_id)?.error).length;
  if (open) {
    return (
      <div className="m-tool-group open">
        <button className="m-tool-group-head" onClick={() => setOpen(false)}>
          <ChevronDown size={14} /> {tools.length} steps
        </button>
        {tools.map((t) => (
          <ToolRow key={t.id} tool={t} result={results.get(t.tool_id)} />
        ))}
      </div>
    );
  }
  return (
    <div className="m-tool-group">
      <button className="m-tool-head" onClick={() => setOpen(true)}>
        <ToolState result={results.get(last.tool_id)} />
        <span className="m-tool-summary">
          <span className="m-tool-count">{tools.length} steps</span>
          {failed > 0 && <span className="m-tool-err"> · {failed} failed</span>} · {last.summary}
        </span>
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

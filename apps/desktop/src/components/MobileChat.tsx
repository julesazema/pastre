// A claude session as a conversation (the phone's, and ChatPane on a computer): what you asked, what claude
// answered, and the steps it took in between, said in words (chatRows.ts), each opened with a tap.
// Read from claude's transcript; the message bar below still types into the session.

import {
  ArrowDown, Bot, Check, ChevronDown, ChevronRight, ChevronUp, CircleHelp, FileText, Globe, Image as ImageIcon, LoaderCircle, Pencil,
  Search, SquareTerminal, Wrench, X, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  argument, between, changedBy, chatRows, interrupted, mergeChanges, pendingTool, queuedMessages, stepText, took, turnStart,
  type Changed, type Result, type Results, type Row, type Step, type StepKind, type Tool, type TurnSummary,
} from "../chatRows";
import { earlierTranscript, transcript } from "../daemon";
import { useNow } from "../format";
import type { ChatContext, ChatItem, ChatQuestion, SessionId } from "../protocol";
import { useApp } from "../store";
import { relativeTo } from "../terminals";
import { Markdown, MarkdownFiles } from "./Markdown";
import { DiffLines } from "./MobileFiles";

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

const FULL_KEY = "pastre.fullAt";

/** The size at which claude last compacted a conversation for lack of room, by model:
 *  claude writes no limit, so one conversation tells for the next ones. */
function rememberFull(context: ChatContext): ChatContext {
  let known: Record<string, number> = {};
  try {
    known = JSON.parse(localStorage.getItem(FULL_KEY) ?? "{}") ?? {};
  } catch {
    // Unreadable: learned again.
  }
  const before = known[context.model] ?? null;
  const full = Math.max(before ?? 0, context.full_at ?? 0) || null;
  if (context.model && full && full !== before) localStorage.setItem(FULL_KEY, JSON.stringify({ ...known, [context.model]: full }));
  return { ...context, full_at: full };
}

/** Follows the conversation: its end on open, then what claude adds; its older parts when asked. */
function useTranscript(id: SessionId, shown: boolean) {
  const status = useApp((s) => s.sessions[id]?.status);
  const conversationId = useApp((s) => s.sessions[id]?.agent_session_id ?? null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [context, setContext] = useState<ChatContext | null>(null);
  /** Where what is shown starts, while there is more before it (null from an older daemon). */
  const [earlier, setEarlier] = useState<{ start: number | null } | null>(null);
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
          setEarlier(chunk.earlier ? { start: chunk.start ?? null } : null);
        } else if (chunk.items.length > 0) {
          setItems((old) => {
            const seen = new Set(old.map((i) => i.id));
            return [...old, ...chunk.items.filter((i) => !seen.has(i.id))];
          });
        }
        const said = chunk.context;
        if (said) setContext((old) => rememberFull({ ...said, model: said.model || (old?.model ?? "") }));
        else if (fresh) setContext(null);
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

  const start = earlier?.start ?? null;
  const loadEarlier = useCallback(async (onAdd: () => void) => {
    if (start === null) return;
    const { conversation } = cursor.current;
    const chunk = await earlierTranscript(id, start);
    // Another conversation started meanwhile.
    if (cursor.current.conversation !== conversation || chunk.conversation !== conversation) return;
    onAdd();
    setItems((old) => {
      const seen = new Set(old.map((i) => i.id));
      return [...chunk.items.filter((i) => !seen.has(i.id)), ...old];
    });
    setEarlier(chunk.earlier ? { start: chunk.start ?? null } : null);
  }, [id, start]);

  return { items, context, earlier, loadEarlier, loaded, error };
}

/** What the message bar needs of the conversation. */
export interface ChatState {
  /** The questions claude waits an answer to (none: empty). */
  asked: ChatQuestion[];
  /** The tool it is on, or asks permission for. */
  pending: Tool | null;
  context: ChatContext | null;
  /** Its turn was interrupted. */
  stopped: boolean;
}

export const NO_CHAT: ChatState = { asked: [], pending: null, context: null, stopped: false };

interface Props {
  id: SessionId;
  /** Opens a file named in the conversation (relative to the session's folder, maybe with `:line`). */
  onOpenFile: (path: string) => void;
  onState: (state: ChatState) => void;
  /** In a tab that is not on screen: false, and nothing is read. */
  shown?: boolean;
}

const NONE: ChatQuestion[] = [];

/** Your last message, read by claude or not. */
function lastMine(items: ChatItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === "user" || items[i].kind === "queued") return items[i].id;
  return null;
}

export function MobileChat({ id, onOpenFile, onState, shown = true }: Props) {
  const info = useApp((s) => s.sessions[id]);
  const { items, context, earlier, loadEarlier, loaded, error } = useTranscript(id, shown);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const height = useRef(0);
  const [showDown, setShowDown] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  /** The distance to the end to keep once the older messages are above. */
  const fromEnd = useRef<number | null>(null);

  const results = useMemo(() => {
    const map: Results = new Map();
    for (const i of items) if (i.kind === "tool_result") map.set(i.tool_id, i);
    return map;
  }, [items]);
  const asked = useMemo(() => {
    const last = [...items].reverse().find((i) => i.kind === "tool" && i.questions?.length);
    return last?.kind === "tool" && !results.has(last.tool_id) ? last.questions! : NONE;
  }, [items, results]);
  const pending = useMemo(() => pendingTool(items, results), [items, results]);
  const stopped = interrupted(items);
  useEffect(() => onState({ asked, pending, context, stopped }), [asked, pending, context, stopped, onState]);
  const status = info?.status;
  const waiting = status === "waiting";
  const working = (status === "working" && !stopped) || status === "starting";
  const ongoing = working || waiting;
  const list = useMemo(() => chatRows(items, results, ongoing), [items, results, ongoing]);
  const queued = useMemo(() => (ongoing ? queuedMessages(items) : []), [items, ongoing]);
  const since = useMemo(() => turnStart(items), [items]);
  const last = list[list.length - 1];

  // What you send is shown, wherever you were reading.
  const mine = useMemo(() => lastMine(items), [items]);
  const mineBefore = useRef(mine);
  if (mine !== mineBefore.current) {
    mineBefore.current = mine;
    atBottom.current = true;
  }

  // Stay at the bottom while it is followed; leave it where it is when read higher up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (fromEnd.current !== null) {
      el.scrollTop = el.scrollHeight - fromEnd.current;
      fromEnd.current = null;
    } else if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [list, queued, status]);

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

  const showEarlier = async () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      await loadEarlier(() => {
        const el = scroller.current;
        if (el) fromEnd.current = el.scrollHeight - el.scrollTop;
        atBottom.current = false;
      });
    } catch (e) {
      useApp.setState({ toast: String(e).replace(/^Error: /, "") });
    } finally {
      setLoadingEarlier(false);
    }
  };

  return (
    <MarkdownFiles.Provider value={onOpenFile}>
    <div className="m-chat-wrap">
      <div className="m-chat" ref={scroller} onScroll={onScroll}>
        {earlier?.start === null && <p className="m-chat-notice">Earlier messages are not shown here.</p>}
        {earlier && earlier.start !== null && (
          <button className="m-earlier" disabled={loadingEarlier} onClick={() => void showEarlier()}>
            {loadingEarlier && <LoaderCircle size={14} className="spin" />} Show earlier messages
          </button>
        )}
        {!loaded && !error && <p className="m-empty">Reading the conversation…</p>}
        {error && <p className="m-empty">{error}</p>}
        {loaded && items.length === 0 && !error && (
          <p className="m-empty">No messages yet. Write to Claude below.</p>
        )}
        {list.map((row) => {
          switch (row.kind) {
            case "work":
              return row.live ? (
                <LiveWork key={row.id} row={row} results={results} since={since} waiting={waiting} onOpenFile={onOpenFile} />
              ) : (
                <Work key={row.id} row={row} results={results} onOpenFile={onOpenFile} />
              );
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
        {working && !(last?.kind === "work" && last.live) && (
          <div className="m-work-head alone">
            <LoaderCircle size={15} className="spin" />
            <span className="m-work-now">{items.length > 0 ? "Thinking…" : "Starting…"}</span>
            {items.length > 0 && <Elapsed since={since} />}
          </div>
        )}
        {queued.map((m) => (
          <div key={m.id} className="m-queued">
            <div className="m-msg user">
              <div className="m-msg-text">{m.text}</div>
            </div>
            <span>Waiting: Claude reads it after this step</span>
          </div>
        ))}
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
const FILES_SHOWN = 5;

/** A changed file as listed: from the session's folder, else its folder and name. */
function shortFile(cwd: string, path: string): string {
  const rel = path.startsWith("/") ? relativeTo(cwd, path) : path;
  if (rel && !rel.startsWith("..")) return rel;
  return path.split("/").filter(Boolean).slice(-2).join("/");
}

/** `+12 −3`; nothing when it isn't known. */
export function Lines({ of }: { of: Pick<Changed, "added" | "removed"> }) {
  if (of.added === null && of.removed === null) return null;
  return (
    <span className="m-lines">
      {(of.added ?? 0) > 0 && <span className="add">+{of.added}</span>}
      {(of.removed ?? 0) > 0 && <span className="del">−{of.removed}</span>}
    </span>
  );
}

function total(files: Changed[]): Pick<Changed, "added" | "removed"> {
  const known = files.filter((f) => f.added !== null);
  if (known.length === 0) return { added: null, removed: null };
  return { added: known.reduce((n, f) => n + (f.added ?? 0), 0), removed: known.reduce((n, f) => n + (f.removed ?? 0), 0) };
}

/** The end of a turn: how long it took, and the files changed (each opens). */
function Summary({ summary, cwd, onOpenFile }: { summary: TurnSummary; cwd: string; onOpenFile: (path: string) => void }) {
  const { files, ms, stopped } = summary;
  const long = ms !== null && ms >= 1000 ? took(ms) : null;
  const [all, setAll] = useState(false);
  const shown = all || files.length <= FILES_SHOWN + 1 ? files : files.slice(0, FILES_SHOWN);
  return (
    <div className="m-summary">
      <span className="m-summary-line">
        {!stopped && <Check size={14} />}
        {stopped ? (long ? `Stopped after ${long}` : "Stopped") : long ? `Done in ${long}` : "Done"}
        {files.length > 0 && ` · ${files.length === 1 ? "1 file changed" : `${files.length} files changed`}`}
        {files.length > 1 && <Lines of={total(files)} />}
      </span>
      {files.length > 0 && (
        <div className="m-summary-files">
          {shown.map((f) => (
            <button key={f.path} type="button" title={f.path} onClick={() => onOpenFile(f.path)}>
              <Pencil size={13} />
              <span className="m-file-path">
                <bdi>{shortFile(cwd, f.path)}</bdi>
              </span>
              <Lines of={f} />
            </button>
          ))}
          {shown.length < files.length && (
            <button type="button" className="m-summary-more" onClick={() => setAll(true)}>
              {files.length - shown.length} more
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Entry({ item, results }: { item: ChatItem; results: Results }) {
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
      return item.questions?.length ? <Questions questions={item.questions} result={results.get(item.tool_id)} /> : null;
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

const STEP_ICONS: Record<StepKind, LucideIcon> = {
  read: FileText,
  edit: Pencil,
  run: SquareTerminal,
  search: Search,
  web: Globe,
  agent: Bot,
  other: Wrench,
};

type WorkRow = Extract<Row, { kind: "work" }>;
interface WorkProps {
  row: WorkRow;
  results: Results;
  onOpenFile: (path: string) => void;
}

/** Steps done: one line, all of them when opened. */
function Work({ row, results, onOpenFile }: WorkProps) {
  const [open, setOpen] = useState(false);
  const failed = row.steps.flatMap((s) => s.tools).filter((t) => results.get(t.tool_id)?.error).length;
  const only = row.steps.length === 1 ? row.steps[0] : null;
  if (only) {
    return (
      <div className="m-work done">
        <StepRow step={only} results={results} onOpenFile={onOpenFile} />
      </div>
    );
  }
  return (
    <div className={`m-work done${open ? " open" : ""}`}>
      <button className="m-work-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Check size={14} className="m-tool-ok" />
        <span>
          {row.count} steps
          {row.ms !== null && row.ms >= 1000 && ` · ${took(row.ms)}`}
          {failed > 0 && ` · ${failed} failed`}
        </span>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {open && (
        <div className="m-steps">
          {row.steps.map((s) => (
            <StepRow key={s.id} step={s} results={results} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Steps done shown under the one claude is on. */
const LATEST = 3;

/** What claude is doing: the step it is on, and the last ones. */
function LiveWork({ row, results, since, waiting, onOpenFile }: WorkProps & { since: string | null; waiting: boolean }) {
  const [all, setAll] = useState(false);
  const running = row.steps.flatMap((s) => s.tools).filter((t) => !results.has(t.tool_id));
  const done = row.steps.filter((s) => s.tools.every((t) => results.has(t.tool_id)));
  const shown = all ? done : done.slice(-LATEST);
  const hidden = done.length - Math.min(done.length, LATEST);
  const now = waiting ? "Waiting for your answer" : running.length > 0 ? stepText(running[0]) : "Thinking…";
  return (
    <div className="m-work live">
      <div className="m-work-head">
        {waiting ? <CircleHelp size={16} className="m-work-waits" /> : <LoaderCircle size={16} className="spin" />}
        <span className="m-work-now">
          {now}
          {!waiting && running.length > 1 && <span className="muted"> and {running.length - 1} more</span>}
        </span>
        <Elapsed since={since} />
      </div>
      {shown.length > 0 && (
        <div className="m-steps">
          {shown.map((s) => (
            <StepRow key={s.id} step={s} results={results} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
      {hidden > 0 && (
        <button className="m-work-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Hide earlier steps" : hidden === 1 ? "1 earlier step" : `${hidden} earlier steps`}
          {all ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      )}
    </div>
  );
}

/** Since the message claude answers. */
function Elapsed({ since }: { since: string | null }) {
  const now = useNow(1000);
  const ms = between(since, new Date(now).toISOString());
  return ms === null ? null : <span className="m-elapsed">{took(ms)}</span>;
}

/** A step this long says so. */
const LONG_MS = 5000;

function StepRow({ step, results, onOpenFile }: { step: Step; results: Results; onOpenFile: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const done = step.tools.map((t) => results.get(t.tool_id));
  const failed = done.some((r) => r?.error);
  const changes = mergeChanges(step.tools.flatMap((t) => changedBy(t, results.get(t.tool_id))));
  const ms = step.tools.length === 1 ? between(step.tools[0].at, done[0]?.at) : null;
  const more = step.tools.length > 1 || step.tools.some((t, i) => t.detail || done[i]?.text);
  const Icon = failed ? X : STEP_ICONS[step.kind];
  return (
    <div className={`m-step${open ? " open" : ""}`}>
      <button className="m-step-head" aria-expanded={more ? open : undefined} disabled={!more} onClick={() => setOpen(!open)}>
        <Icon size={15} className={failed ? "m-tool-err" : "muted"} />
        <span className="m-step-text">{step.text}</span>
        {changes.length > 0 ? <Lines of={total(changes)} /> : null}
        {ms !== null && ms >= LONG_MS && <span className="m-elapsed">{took(ms)}</span>}
      </button>
      {open &&
        step.tools.map((t, i) =>
          step.tools.length > 1 ? (
            <button key={t.id} type="button" className="m-step-file" title={argument(t)} onClick={() => onOpenFile(argument(t))}>
              <bdi>{argument(t)}</bdi>
            </button>
          ) : (
            <ToolBody key={t.id} tool={t} result={done[i]} />
          ),
        )}
    </div>
  );
}

/** A tool opened: the command or the change, and what it returned. */
function ToolBody({ tool, result }: { tool: Tool; result?: Result }) {
  return (
    <div className="m-tool-body">
      {tool.detail && <ToolDetail tool={tool} />}
      {result?.text && <pre className={`m-tool-result${result.error ? " error" : ""}`}>{result.text}</pre>}
    </div>
  );
}

export function ToolDetail({ tool }: { tool: Tool }) {
  if (!tool.detail) return null;
  return tool.diff ? (
    <DiffLines text={tool.detail.replace(/^([-+]) /gm, "$1")} />
  ) : (
    <pre className="m-tool-detail">{tool.detail}</pre>
  );
}

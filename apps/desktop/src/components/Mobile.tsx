import type { Terminal } from "@xterm/xterm";
import {
  Bell,
  Bot,
  Check,
  ChevronLeft,
  Keyboard,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  History,
  ImagePlus,
  LoaderCircle,
  MessagesSquare,
  MoreVertical,
  Play,
  Plus,
  RotateCcw,
  Search,
  SendHorizontal,
  Sparkles,
  SquareTerminal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { closeSession, launch, openContextMenu, openPort, restartSession } from "../actions";
import { useDaemon } from "../useDaemon";
import { offerUpdate, useUpdates } from "../updates";
import { copyText } from "../clipboard";
import { recentDirs, request, sendInput, uploadPicture } from "../daemon";
import { baseName, tildePath, useNow } from "../format";
import { phoneView, setLayout, type PhoneView } from "../platform";
import { AGENT_LABEL, profileSpec, type ChatQuestion, type RecentDir, type SessionId, type SessionInfo } from "../protocol";
import { withQuestion, type Prompt, type PromptChoice } from "../prompts";
import { askedQuestion, byProject, needsYou, projectOf, stateLine, stateText, type ProjectGroup } from "../sessionText";
import { useApp, type MenuItem } from "../store";
import { terminals } from "../terminals";
import { asPaste, pictureReference, preparePicture } from "../web/pictures";
import { disablePush, enablePush, pushState, testPush, type PushState } from "../web/push";
import { ConfirmDialog } from "./ConfirmDialog";
import { UpdateDialog } from "./UpdateDialog";
import { Toast } from "./Toast";
import { ContextMenu } from "./ContextMenu";
import { Conversations } from "./Conversations";
import { HistoryDialog } from "./HistoryDialog";
import { MobileChat } from "./MobileChat";
import { FileView, MobileFiles, resolveFile, useBackLayer } from "./MobileFiles";
import { MobileGitHub } from "./MobileGitHub";
import { isGitHub, needsAttention, pullState, sessionBranch, useProjectGitHub } from "../githubState";
import { GitHubMark } from "./GitHubMark";
import { MobileTerminal, READABLE_FONT, promptOn, terminalText } from "./MobileTerminal";
import { Settings } from "./Settings";
import { StatusDot } from "./StatusDot";
import "./Mobile.css";

const FIT_KEY = "pastre.mobileFit";

/** The phone layout: the sessions, then one session full screen with an input bar. */
export function MobileApp() {
  useDaemon();
  useUpdates();
  useViewportHeight();
  const session = useApp((s) => (!s.home && s.active && s.sessions[s.active] ? s.active : null));
  const settingsOpen = useApp((s) => s.settingsOpen);
  const conversationsOpen = useApp((s) => s.conversationsOpen);
  const historyFor = useApp((s) => s.historyFor);
  /** The new session sheet: `true` for any folder, a path for that project's. */
  const [starting, setStarting] = useState<boolean | string>(false);
  // The project whose GitHub view is over the list: still there when a session opened from it closes.
  const [github, setGitHub] = useState<string | null>(null);

  // Opens on the list, whatever the desktop layout last showed in this browser.
  useEffect(() => useApp.setState({ home: true }), []);

  // The phone's back button leaves a session for the list.
  useEffect(() => {
    if (!session) return;
    history.pushState({ pastreSession: session }, "");
    // Leaving one of the session's layers (files…) keeps the session.
    const onPop = () => {
      if (!(history.state as { pastreSession?: string } | null)?.pastreSession) useApp.setState({ home: true });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [session]);

  return (
    <>
      {session ? (
        <SessionScreen key={session} id={session} />
      ) : (
        <ListScreen onNew={(project) => setStarting(project ?? true)} onGitHub={setGitHub} />
      )}
      {!session && github && <MobileGitHub project={github} onClose={() => setGitHub(null)} />}
      {starting && (
        <NewSession folder={typeof starting === "string" ? starting : undefined} onClose={() => setStarting(false)} />
      )}
      {settingsOpen && <Settings />}
      {conversationsOpen && <Conversations />}
      {historyFor && <HistoryDialog session={historyFor} />}
      <Toast />
      <ContextMenu />
      <ConfirmDialog />
      <UpdateDialog sheet />
    </>
  );
}

/**
 * Keeps the app over the part of the screen that is visible. When the keyboard
 * opens, iOS shrinks the visible area and also shifts it down the page to bring
 * the field into view (again as you type): the app follows both (`--m-vtop`,
 * `--m-vh`), else it would end up above the visible area, its input bar off the
 * top of the screen. The status bar is opaque (index.html), so without the
 * keyboard the visible area is the whole screen.
 */
function useViewportHeight() {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    // The tallest the visible area has been at this width (portrait, landscape): the
    // screen without keyboard. iOS may shrink the window with the keyboard too.
    const tallest = new Map<number, number>();
    const set = () => {
      const zoom = vv?.scale ?? 1;
      const height = (vv?.height ?? window.innerHeight) * zoom;
      const full = Math.max(height, tallest.get(window.innerWidth) ?? 0);
      tallest.set(window.innerWidth, full);
      const field = document.activeElement;
      const typing = field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type !== "file");
      root.toggleAttribute("data-keyboard", typing && height < full - 120);
      // Zoomed in, the app keeps its size: the offset is where one looks, not where it goes.
      const zoomed = zoom > 1.01 && !typing;
      root.style.setProperty("--m-vh", `${Math.round(zoomed ? height : (vv?.height ?? window.innerHeight))}px`);
      root.style.setProperty("--m-vtop", `${zoomed ? 0 : Math.max(0, Math.round(vv?.offsetTop ?? 0))}px`);
      // Keyboard closed: nothing should stay scrolled.
      if ((vv?.offsetTop ?? 0) <= 0 && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0);
    };
    // Turned: iOS says so before it is done, and may leave the page scrolled, what is
    // drawn then being away from where taps land. Measured again until it has settled.
    let settling: number[] = [];
    const turned = () => {
      settling.forEach(window.clearTimeout);
      settling = [0, 150, 400, 800].map((ms) =>
        window.setTimeout(() => {
          if (!root.hasAttribute("data-keyboard")) window.scrollTo(0, 0);
          set();
        }, ms),
      );
    };
    set();
    window.addEventListener("orientationchange", turned);
    vv?.addEventListener("resize", set);
    vv?.addEventListener("scroll", set);
    window.addEventListener("resize", set);
    window.addEventListener("focusout", set);
    window.addEventListener("focusin", set);
    return () => {
      settling.forEach(window.clearTimeout);
      window.removeEventListener("orientationchange", turned);
      vv?.removeEventListener("resize", set);
      vv?.removeEventListener("scroll", set);
      window.removeEventListener("resize", set);
      window.removeEventListener("focusout", set);
      window.removeEventListener("focusin", set);
      root.style.removeProperty("--m-vh");
      root.style.removeProperty("--m-vtop");
      root.removeAttribute("data-keyboard");
    };
  }, []);
}

function back() {
  if ((history.state as { pastreSession?: string } | null)?.pastreSession) history.back();
  else useApp.setState({ home: true });
}

function ConnectionDot() {
  const connection = useApp((s) => s.connection);
  const label =
    connection === "connected" ? "Connected" : connection === "connecting" ? "Connecting…" : "Reconnecting…";
  return <span className={`m-conn ${connection}`} title={label} aria-label={label} />;
}

/** Notifications on this device: where they stand, and the menu entry that changes it. */
const NUDGE_KEY = "pastre.notificationsNudge";

/** Notifications on this device: their state, and what turning them on or off does. */
function usePush() {
  const [state, setState] = useState<PushState | null>(null);
  useEffect(() => {
    pushState()
      .then(setState)
      .catch(() => setState("unsupported"));
  }, []);
  // Long enough to read an error from the push service.
  const toast = (text: string) => useApp.setState({ toast: { text, action: { label: "OK", run: () => {} } } });
  const failed = (e: unknown) => toast(String(e).replace(/^Error: /, ""));
  const test = () =>
    testPush()
      .then(() => useApp.setState({ toast: "Test notification sent: it should show up in a few seconds" }))
      .catch(failed);
  const turnOn = () => {
    if (state === "install-first") {
      useApp.setState({
        confirm: {
          title: "Add Pastre to your Home Screen",
          body: "On iPhone, only apps on the Home Screen get notifications.\nTap Share, then “Add to Home Screen”, open Pastre from there and turn notifications on.",
          confirmLabel: "OK",
          onConfirm: () => {},
        },
      });
    } else if (state === "denied") {
      toast(
        IOS
          ? "Notifications are off for Pastre: turn them on in the iPhone's Settings → Notifications → Pastre."
          : "Notifications are blocked for this site: allow them in the browser's settings.",
      );
    } else {
      enablePush()
        .then(() => {
          setState("on");
          localStorage.setItem(NUDGE_KEY, "done");
          return test();
        })
        .catch((e) => {
          failed(e);
          pushState().then(setState).catch(() => {});
        });
    }
  };
  const turnOff = () =>
    disablePush()
      .then(() => (setState("off"), useApp.setState({ toast: "Notifications off on this device" })))
      .catch(failed);
  return { state, turnOn, turnOff, test };
}

const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent);

function notificationItems(push: ReturnType<typeof usePush>): MenuItem[] {
  if (push.state === null || push.state === "unsupported") return [];
  if (push.state !== "on") return [{ label: "Turn on notifications", run: push.turnOn }];
  return [
    { label: "Send a test notification", run: push.test },
    { label: "Turn off notifications", run: push.turnOff },
  ];
}

/** On the list, until notifications are on (or the user says no): what they bring, and the button. */
function NotificationsNudge({ push }: { push: ReturnType<typeof usePush> }) {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(NUDGE_KEY) !== null);
  if (dismissed || push.state === null || push.state === "on" || push.state === "unsupported") return null;
  return (
    <div className="m-nudge">
      <Bell size={18} />
      <span className="m-nudge-text">
        <span className="strong">Get notified</span>
        <span className="muted small">when a session needs you, even with the app closed</span>
      </span>
      <button className="primary" onClick={push.turnOn}>
        Turn on
      </button>
      <button
        className="m-icon"
        aria-label="Not now"
        onClick={() => {
          localStorage.setItem(NUDGE_KEY, "dismissed");
          setDismissed(true);
        }}
      >
        <X size={16} />
      </button>
    </div>
  );
}

/** A new version on the computer: what's new, and installing it from here. */
function UpdateCard() {
  const update = useApp((s) => s.update);
  const release = update?.available;
  if (!update || !release || update.kind === "dev") return null;
  const phase = update.phase;
  const text =
    phase.phase === "downloading"
      ? `Downloading… ${phase.percent}%`
      : phase.phase === "installing"
        ? "Installing…"
        : phase.phase === "installed"
          ? "Installed: restarting…"
          : phase.phase === "failed"
            ? "The update failed"
            : "See what's new and install it";
  return (
    <button className="m-nudge m-update" onClick={offerUpdate}>
      <Download size={18} />
      <span className="m-nudge-text">
        <span className="strong">Pastre {release.version}</span>
        <span className="muted small">{text}</span>
      </span>
    </button>
  );
}

type Filter = "all" | "needs" | "working";

/** The order of the list: what needs you first, then what works, then the rest; recent first. */
function rank(info: SessionInfo): number {
  if (info.status === "waiting") return 0;
  if (info.attention) return 1;
  return ({ working: 2, starting: 3, idle: 4, exited: 5 } as const)[info.status] ?? 4;
}

/** A project's GitHub view, from its heading; marked when a pull request needs you. Absent when it is not on GitHub. */
function GitHubButton({ group, onOpen }: { group: ProjectGroup; onOpen: () => void }) {
  const gh = useProjectGitHub(group.path);
  if (!isGitHub(gh.repo?.web_url)) return null;
  const waiting = needsAttention(gh, new Set(group.sessions.flatMap((s) => sessionBranch(s, gh.repo) ?? [])));
  const why = waiting.map((p) => `#${p.number} ${p.review_requested ? "asks for your review" : pullState(p).text}`);
  return (
    <button className="m-icon" aria-label={[`GitHub: ${baseName(group.path)}`, ...why].join(", ")} onClick={onOpen}>
      <GitHubMark size={17} />
      {waiting.length > 0 && <span className="m-badge" />}
    </button>
  );
}

function ListScreen({ onNew, onGitHub }: { onNew: (project?: string) => void; onGitHub: (project: string) => void }) {
  const push = usePush();
  const sessions = useApp((s) => s.sessions);
  const tabs = useApp((s) => s.tabs);
  const connection = useApp((s) => s.connection);
  const projectOrder = useApp((s) => s.projectOrder);
  const now = useNow(1000);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const projects = byProject(tabs, sessions, projectOrder);
  const all = projects
    .flatMap((g) => g.sessions)
    .sort((a, b) => rank(a) - rank(b) || b.status_changed_at_ms - a.status_changed_at_ms);
  const needs = all.filter(needsYou).length;
  const working = all.filter((i) => i.status === "working").length;
  const words = query.trim().toLowerCase();
  const shown = all.filter(
    (i) =>
      (filter === "all" || (filter === "needs" ? needsYou(i) : i.status === "working")) &&
      (!words ||
        [i.name, baseName(projectOf(i)), i.last_prompt, i.last_reply, i.detail].some((t) => t?.toLowerCase().includes(words))),
  );

  // By project, the one with the session that needs you most first; each with all its sessions
  // (for its GitHub view), and those shown.
  const groups = new Map<string, { group: ProjectGroup; shown: SessionInfo[] }>();
  for (const info of shown) {
    const path = projectOf(info);
    const group = projects.find((g) => g.path === path) ?? { path, sessions: [info] };
    if (!groups.has(path)) groups.set(path, { group, shown: [] });
    groups.get(path)!.shown.push(info);
  }

  const menu = (e: React.MouseEvent) =>
    openContextMenu(e, [
      ...notificationItems(push),
      { label: "Open a conversation…", run: () => useApp.setState({ conversationsOpen: true }) },
      { label: "Settings", run: () => useApp.setState({ settingsOpen: true }) },
      { label: "Desktop layout", run: () => setLayout("desktop") },
    ]);
  const chip = (value: Filter, label: string, count?: number) => (
    <button className={`m-chip ${value}${filter === value ? " on" : ""}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>
      {label}
      {count ? <span className="m-chip-count">{count}</span> : null}
    </button>
  );

  return (
    <div className="m-app">
      <header className="m-home-head">
        <h1>Sessions</h1>
        <ConnectionDot />
        <span className="m-spacer" />
        <button className="m-icon" aria-label="Menu" onClick={menu}>
          <MoreVertical size={20} />
        </button>
      </header>
      {all.length > 0 && (
        <div className="m-home-tools">
          <label className="m-search">
            <Search size={16} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search sessions"
              aria-label="Search sessions"
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="m-chips">
            {chip("all", "All")}
            {chip("needs", "Needs you", needs)}
            {chip("working", "Working", working)}
          </div>
        </div>
      )}
      <main className="m-list">
        <UpdateCard />
        <NotificationsNudge push={push} />
        {connection !== "connected" && all.length === 0 && <p className="m-empty">Connecting to your computer…</p>}
        {connection === "connected" && all.length === 0 && (
          <p className="m-empty">No sessions running. Start one with the button below.</p>
        )}
        {all.length > 0 && shown.length === 0 && (
          <p className="m-empty">{words ? "No session matches." : filter === "needs" ? "Nothing needs you." : "Nothing is working."}</p>
        )}
        {[...groups.values()].map(({ group, shown }) => (
          <section key={group.path} className="m-project" aria-label={baseName(group.path)}>
            <h2 className="m-project-head">
              <span className="m-project-name">{baseName(group.path)}</span>
              <span className="m-project-count">{shown.length}</span>
              <span className="m-spacer" />
              <GitHubButton group={group} onOpen={() => onGitHub(group.path)} />
              <button
                className="m-icon"
                aria-label={`New session in ${baseName(group.path)}`}
                onClick={() => onNew(group.path)}
              >
                <Plus size={19} />
              </button>
            </h2>
            {shown.map((info) => (
              <SessionRow key={info.id} info={info} now={now} />
            ))}
          </section>
        ))}
      </main>
      <button className="m-fab primary" aria-label="New session" title="New session" onClick={() => onNew()}>
        <Plus size={24} />
      </button>
    </div>
  );
}

const AGENT_ICON = { claude: Sparkles, agy: Bot, custom: SquareTerminal } as const;

/** claude asks to use a tool: answered by its prompt's first choice (Yes) or Esc (No). Its
 *  questions say "permission" too, but there the first choice is an answer like another. */
function asksPermission(info: SessionInfo): boolean {
  return info.agent === "claude" && info.status === "waiting" && askedQuestion(info) === null && /permission/i.test(info.detail ?? "");
}

/** How long since its status changed ("5 min"); for a turn under way, its length ("1:22"). */
function when(info: SessionInfo, now: number): string {
  if (info.status === "working" && info.turn_started_ms) {
    const s = Math.max(0, Math.floor((now - info.turn_started_ms) / 1000));
    const m = Math.floor(s / 60);
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60}` : `${m}:${String(s % 60).padStart(2, "0")}`;
  }
  const min = Math.floor((now - info.status_changed_at_ms) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min} min`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / (24 * 60))} d`;
}

/** The line under its name: what it asks, does, or last said. */
function preview(info: SessionInfo, now: number): React.ReactNode {
  const you = info.last_prompt ? `You: ${info.last_prompt}` : null;
  switch (info.status) {
    case "waiting":
      return (
        <span className="waiting">
          {asksPermission(info) && info.activity ? `Allow ${info.activity}?` : stateText(info)}
        </span>
      );
    case "working":
      return (
        <>
          <span className="working">{info.activity ?? "Thinking…"}</span>
          {you && ` · ${you}`}
        </>
      );
    case "idle":
      return info.last_reply ?? you ?? stateLine(info, now);
    default:
      return stateLine(info, now);
  }
}

function SessionRow({ info, now }: { info: SessionInfo; now: number }) {
  const [answered, setAnswered] = useState<string | null>(null);
  const Icon = AGENT_ICON[info.agent] ?? SquareTerminal;
  const unread = needsYou(info);
  const ports = info.status !== "exited" ? (info.ports ?? []) : [];
  // Answered, until the session moves on.
  const asking = asksPermission(info) && answered !== info.detail;
  const answer = (keys: string) => {
    setAnswered(info.detail);
    send(info.id, keys);
  };
  return (
    <div className={`m-row ${info.status}${unread ? " unread" : ""}`}>
      <button className="m-row-open" onClick={() => useApp.getState().activate(info.id)}>
        <span className={`m-avatar ${info.agent} ${info.status}`}>
          <Icon size={20} />
        </span>
        <span className="m-row-main">
          <span className="m-row-top">
            <span className="m-row-name">{info.name}</span>
            {ports.map((port) => (
              <span key={port} className="m-tag port">
                :{port}
              </span>
            ))}
            <span className="m-row-time">{when(info, now)}</span>
          </span>
          <span className="m-row-bottom">
            <span className="m-row-preview">{preview(info, now)}</span>
            {unread && <span className="m-badge" aria-label="Needs you" />}
          </span>
        </span>
      </button>
      {asking && (
        <div className="m-row-actions">
          <button className="allow" onClick={() => answer("1")}>
            Allow
          </button>
          <button onClick={() => answer("\x1b")}>Deny</button>
        </div>
      )}
    </div>
  );
}

/** Keys a phone keyboard lacks, as the terminal sends them. */
const CHAT_KEYS_KEY = "pastre.chatKeys";

const KEYS: { label: string; title: string; data: string | ((t?: Terminal) => string) }[] = [
  { label: "Esc", title: "Escape", data: "\x1b" },
  { label: "Tab", title: "Tab", data: "\t" },
  { label: "⇧Tab", title: "Shift+Tab (claude: change mode)", data: "\x1b[Z" },
  { label: "↑", title: "Up", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOA" : "\x1b[A") },
  { label: "↓", title: "Down", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOB" : "\x1b[B") },
  { label: "←", title: "Left", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOD" : "\x1b[D") },
  { label: "→", title: "Right", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOC" : "\x1b[C") },
  { label: "^C", title: "Ctrl+C", data: "\x03" },
  { label: "⏎", title: "Enter", data: "\r" },
];

function send(id: SessionId, data: string) {
  sendInput(id, data).catch((e) => useApp.setState({ toast: String(e) }));
}

/** Types a message into a session, then Enter. The computer does it, each part
 *  apart: sent from here, the network could bring text and Enter together, and the
 *  agent would take Enter as part of a paste (the message then waits, unsent). */
async function typeAndEnter(id: SessionId, text: string, pastes: string[]) {
  const reply = await request({ method: "submit", params: { session: id, text, pastes } });
  if (reply.kind !== "error") return;
  if (!reply.message.includes("does not support")) throw new Error(reply.message);
  // An older daemon: from here, apart as well as can be.
  if (text) {
    await sendInput(id, text);
    await wait(40);
  }
  for (const paste of pastes) {
    await sendInput(id, paste);
    await wait(350);
  }
  await sendInput(id, "\r");
}

const DOWN = "\x1b[B";

/** Moves claude's cursor down its prompt until `there`; false if it never gets there. */
async function moveTo(id: SessionId, there: (p: Prompt) => boolean): Promise<boolean> {
  const look = () => {
    const t = terminals.get(id);
    return t ? promptOn(t) : null;
  };
  const cursor = (p: Prompt | null) => p && (p.next?.selected ? "next" : p.choices.find((c) => c.selected)?.key);
  for (let step = 0; step < 12; step++) {
    const prompt = look();
    if (!prompt) return false;
    if (there(prompt)) return true;
    await sendInput(id, DOWN);
    // Until the terminal shows it moved.
    for (let ms = 0; ms < 2000 && cursor(look()) === cursor(prompt); ms += 40) await wait(40);
  }
  return false;
}

/** Until claude, just started, takes what is written to it. */
async function agentUp(id: SessionId) {
  const starting = () => useApp.getState().sessions[id]?.status === "starting";
  if (!starting()) return;
  for (let ms = 0; ms < 30_000 && starting(); ms += 200) await wait(200);
  if (starting()) throw new Error("The agent is not ready yet: look at its terminal");
  await wait(400); // it draws its prompt right after it says so
}

/** A picture chosen for the next message: sent to the computer at once. */
interface Picture {
  key: number;
  url: string;
  status: "sending" | "ready" | "error";
  path?: string;
  error?: string;
}

let pictureKey = 0;
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

function SessionScreen({ id }: { id: SessionId }) {
  const info = useApp((s) => s.sessions[id]);
  const now = useNow(1000);
  // Kept with the session: a prompt written for it is still there after a look elsewhere.
  const text = useApp((s) => s.drafts[id] ?? "");
  const setText = (next: string | ((old: string) => string)) =>
    useApp.setState(({ drafts }) => ({ drafts: { ...drafts, [id]: typeof next === "string" ? next : next(drafts[id] ?? "") } }));
  const [fitWidth, setFitWidth] = useState(() => localStorage.getItem(FIT_KEY) !== "0");
  const [view, setView] = useState<PhoneView>(() => (info?.agent === "claude" ? phoneView() : "terminal"));
  const [screenPrompt, setPrompt] = useState<Prompt | null>(null);
  const [asked, setAsked] = useState<ChatQuestion[]>([]);
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [layer, setLayer] = useState<"files" | "text" | "github" | { file: string } | null>(null);
  const project = info ? projectOf(info) : "";
  const onGitHub = isGitHub(useProjectGitHub(project).repo?.web_url);
  // The keys row, in the conversation view: folded unless asked for (more room for messages).
  const [chatKeys, setChatKeys] = useState(() => localStorage.getItem(CHAT_KEYS_KEY) === "1");
  const [sending, setSending] = useState(false);
  const [opening, setOpening] = useState<number | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const waiting = info?.status === "waiting";

  // The choices on screen may already be there when the session starts waiting.
  useEffect(() => {
    const t = terminals.get(id);
    setPrompt(waiting && t ? promptOn(t) : null);
  }, [id, waiting]);

  // The message bar grows with what is written, up to its max-height.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "";
    if (el.scrollHeight > el.clientHeight) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text]);

  // Pictures not sent are let go with the screen.
  const picturesRef = useRef(pictures);
  picturesRef.current = pictures;
  useEffect(() => () => picturesRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  if (!info) return null;
  const exited = info.status === "exited";
  const chat = view === "chat" && info.agent === "claude";
  const toast = (message: string) => useApp.setState({ toast: message });
  const prompt = screenPrompt && withQuestion(screenPrompt, asked);
  const own = prompt?.choices.find((c) => c.own);

  const choose = (c: PromptChoice) => {
    // An answer of one's own is written in the message bar; sending it picks this choice.
    if (c.own) input.current?.focus();
    else send(id, c.key);
  };

  /** Ends a question with several answers: to the next one, or done. */
  const goOn = async () => {
    if (sending) return;
    setSending(true);
    try {
      if (await moveTo(id, (p) => p.next?.selected ?? false)) await sendInput(id, "\r");
    } catch (e) {
      toast(String(e).replace(/^Error: /, ""));
    } finally {
      setSending(false);
    }
  };

  const addPictures = (files: File[]) => {
    for (const file of files) {
      if (!file.type.startsWith("image/")) {
        toast("Only pictures can be sent");
        continue;
      }
      const key = ++pictureKey;
      const update = (change: Partial<Picture>) =>
        setPictures((ps) => ps.map((p) => (p.key === key ? { ...p, ...change } : p)));
      setPictures((ps) => [...ps, { key, url: URL.createObjectURL(file), status: "sending" }]);
      preparePicture(file, file.name || "picture")
        .then(({ name, data }) => uploadPicture(name, data))
        .then((path) => update({ status: "ready", path }))
        .catch((e) => update({ status: "error", error: String(e).replace(/^Error: /, "") }));
    }
  };

  const removePicture = (key: number) =>
    setPictures((ps) => {
      const gone = ps.find((p) => p.key === key);
      if (gone) URL.revokeObjectURL(gone.url);
      return ps.filter((p) => p.key !== key);
    });

  const uploading = pictures.some((p) => p.status === "sending");

  const submit = async () => {
    if (uploading || sending) return;
    const ready = pictures.filter((p) => p.status === "ready" && p.path);
    const message = text;
    // Each picture as a paste of its path (claude shows it as [Image #1]).
    const bracketed = terminals.get(id)?.modes.bracketedPasteMode ?? false;
    const pastes = ready.map((p) => asPaste(pictureReference(info, p.path!), bracketed));
    setText("");
    setSending(true);
    try {
      const typed = ready.length > 0 && message && !message.endsWith(" ") ? `${message} ` : message;
      if (message && own && !own.selected) {
        // Answering in one's own words: on that choice first, else a digit would pick another.
        if (own.checked === null) {
          await sendInput(id, own.key);
          await wait(150);
        } else await moveTo(id, (p) => p.choices.some((c) => c.own && c.selected));
      }
      if (message.includes("\n")) {
        // Several lines, as a paste: typed, each line's end would send it.
        await agentUp(id);
        await typeAndEnter(id, "", [asPaste(typed, terminals.get(id)?.modes.bracketedPasteMode ?? true), ...pastes]);
      } else await typeAndEnter(id, typed, pastes);
      if (ready.length > 0) {
        pictures.forEach((p) => URL.revokeObjectURL(p.url));
        setPictures([]);
      }
    } catch (e) {
      setText(message);
      toast(String(e).replace(/^Error: /, ""));
    } finally {
      setSending(false);
    }
  };

  const toggleFit = () => {
    localStorage.setItem(FIT_KEY, fitWidth ? "0" : "1");
    setFitWidth(!fitWidth);
  };

  const switchView = () => {
    const next: PhoneView = chat ? "terminal" : "chat";
    setView(next);
  };

  const fitToScreen = () => {
    const el = document.querySelector(".m-term");
    const t = terminals.get(id);
    if (!el || !t) return;
    const cell = (t.element?.querySelector(".xterm-screen")?.clientWidth ?? 0) / t.cols;
    const ratio = cell / (t.options.fontSize ?? READABLE_FONT) || 0.6;
    const cols = Math.max(30, Math.floor((el.clientWidth - 8) / (READABLE_FONT * ratio)));
    const rows = Math.max(10, Math.floor(el.clientHeight / (READABLE_FONT * 1.15 * 1.02)));
    request({ method: "resize", params: { session: id, cols, rows } }).catch((e) => toast(String(e)));
  };

  const menu = (e: React.MouseEvent) =>
    openContextMenu(e, [
      { label: "Files and changes", run: () => setLayer("files") },
      ...(onGitHub ? [{ label: "GitHub", hint: "pull requests, issues, runs", run: () => setLayer("github") }] : []),
      ...(chat
        ? []
        : [
            { label: "Select text", hint: "to copy it", run: () => setLayer("text") },
            { label: "Fit the session to this screen", hint: "the computer gets it back on focus", run: fitToScreen },
          ]),
      { label: "Activity", run: () => useApp.setState({ historyFor: id }) },
      exited
        ? { label: "Close", run: () => closeSession(id) }
        : { label: "Stop the session…", run: () => closeSession(id) },
    ]);

  return (
    <div className="m-app m-session">
      <header className="m-header">
        <button className="m-icon" aria-label="Back" onClick={back}>
          <ChevronLeft size={22} />
        </button>
        <div className="m-head-text">
          <span className="m-head-name">
            <StatusDot status={info.status} attention={info.attention} /> {info.name}
          </span>
          <span className={`m-head-state ${info.status}`}>{stateLine(info, now)}</span>
        </div>
        {info.agent === "claude" && (
          <button
            className="m-icon"
            aria-label={chat ? "Show the terminal" : "Show the conversation"}
            title={chat ? "Show the terminal" : "Show the conversation"}
            onClick={switchView}
          >
            {chat ? <SquareTerminal size={19} /> : <MessagesSquare size={19} />}
          </button>
        )}
        {!chat && (
          <button
            className="m-icon"
            aria-label={fitWidth ? "Larger text" : "Whole width"}
            title={fitWidth ? "Larger text (scrolls sideways)" : "Show the whole width"}
            onClick={toggleFit}
          >
            {fitWidth ? <ZoomIn size={19} /> : <ZoomOut size={19} />}
          </button>
        )}
        <button className="m-icon" aria-label="Menu" onClick={menu}>
          <MoreVertical size={20} />
        </button>
      </header>

      {exited && (
        <div className="m-exited">
          <span>{stateLine(info, now)}</span>
          <button onClick={() => restartSession(id)}>
            <RotateCcw size={14} /> Restart
          </button>
          <button onClick={() => closeSession(id)}>
            <X size={14} /> Close
          </button>
        </div>
      )}

      {!exited && (info.ports ?? []).length > 0 && (
        <div className="m-ports">
          <Globe size={14} />
          {(info.ports ?? []).map((port) => (
            <button
              key={port}
              title={`Open localhost:${port} in the browser`}
              disabled={opening === port}
              onClick={() => (setOpening(port), void openPort(port).finally(() => setOpening(null)))}
            >
              localhost:{port}
              {opening === port ? <LoaderCircle size={12} className="spin" /> : <ExternalLink size={12} />}
            </button>
          ))}
        </div>
      )}

      {chat && <MobileChat id={id} onAsked={setAsked} onOpenFile={(path) => setLayer({ file: resolveFile(info.cwd, path) })} />}
      <MobileTerminal
        id={id}
        fitWidth={fitWidth}
        hidden={chat}
        onScreen={(t) => setPrompt(useApp.getState().sessions[id]?.status === "waiting" ? promptOn(t) : null)}
      />

      {!exited && (
        <div className="m-controls">
          {waiting && chat && info.detail && !prompt && <div className="m-waiting">{info.detail}</div>}
          {waiting && prompt && (
            <div className="m-choices">
              {prompt.question && <p className="m-question">{prompt.question}</p>}
              {prompt.choices.map((c) => (
                <button
                  key={c.key}
                  aria-pressed={c.checked ?? undefined}
                  className={c.checked ? "checked" : undefined}
                  onClick={() => choose(c)}
                >
                  <span className="m-choice-key">{c.checked ? <Check size={14} /> : c.key}</span>
                  <span className="m-choice-text">
                    {c.label}
                    {c.description && <span className="m-choice-about">{c.description}</span>}
                  </span>
                </button>
              ))}
              {prompt.next && (
                <button className="primary m-choice-next" disabled={sending} onClick={() => void goOn()}>
                  {prompt.next.label}
                </button>
              )}
            </div>
          )}
          {(!chat || chatKeys) && (
          <div className="m-keys">
            {KEYS.map((k) => (
              <button
                key={k.label}
                title={k.title}
                aria-label={k.title}
                // Keep the on-screen keyboard open while tapping keys.
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => send(id, typeof k.data === "string" ? k.data : k.data(terminals.get(id)))}
              >
                {k.label}
              </button>
            ))}
          </div>
          )}
          {pictures.length > 0 && (
            <div className="m-pictures">
              {pictures.map((p) => (
                <div key={p.key} className={`m-picture ${p.status}`} title={p.error}>
                  <img src={p.url} alt="" />
                  {p.status === "sending" && <LoaderCircle size={18} className="spin" />}
                  {p.status === "error" && <span className="m-picture-error">Not sent</span>}
                  <button aria-label="Remove the picture" onClick={() => removePicture(p.key)}>
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <form
            className="m-input"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <button
              type="button"
              className="m-attach"
              aria-label="Add a picture"
              title="Add a picture"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => picker.current?.click()}
            >
              <ImagePlus size={19} />
            </button>
            {chat && (
              <button
                type="button"
                className={`m-attach${chatKeys ? " on" : ""}`}
                aria-label={chatKeys ? "Hide the keys" : "Show the keys (Esc, Tab, arrows…)"}
                aria-pressed={chatKeys}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  localStorage.setItem(CHAT_KEYS_KEY, chatKeys ? "0" : "1");
                  setChatKeys(!chatKeys);
                }}
              >
                <Keyboard size={19} />
              </button>
            )}
            <input
              ref={picker}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                addPictures([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
            <textarea
              ref={input}
              rows={1}
              value={text}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                void submit();
              }}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => {
                const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
                if (files.length > 0) {
                  e.preventDefault();
                  addPictures(files);
                }
              }}
              placeholder={own ? "Your own answer" : info.agent === "custom" ? "Command" : `Message ${AGENT_LABEL[info.agent]}`}
              enterKeyHint="send"
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
            />
            <button
              className="primary"
              type="submit"
              aria-label="Send"
              disabled={uploading || sending}
              title={uploading ? "Sending the pictures…" : undefined}
              onPointerDown={(e) => e.preventDefault()}
            >
              <SendHorizontal size={18} />
            </button>
          </form>
        </div>
      )}

      {layer === "files" && (
        <MobileFiles
          info={info}
          onClose={() => setLayer(null)}
          onMention={(mention) => setText((t) => (t && !t.endsWith(" ") ? `${t} ` : t) + mention)}
        />
      )}
      {layer === "text" && <SelectText id={id} onClose={() => setLayer(null)} />}
      {layer === "github" && <MobileGitHub project={project} onClose={() => setLayer(null)} />}
      {typeof layer === "object" && layer !== null && (
        <FileView
          info={info}
          path={layer.file}
          changed={(info.touched_files ?? []).includes(layer.file)}
          onClose={() => setLayer(null)}
        />
      )}
    </div>
  );
}

/** The terminal's text in a plain page, where the phone's own selection works. */
function SelectText({ id, onClose }: { id: SessionId; onClose: () => void }) {
  const close = useBackLayer("text", onClose);
  const [text] = useState(() => {
    const t = terminals.get(id);
    return t ? terminalText(t) : "";
  });
  const page = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const el = page.current?.parentElement;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  const copyAll = () =>
    copyText(text)
      .then(() => useApp.setState({ toast: "Copied" }))
      .catch((e) => useApp.setState({ toast: String(e) }));
  return (
    <div className="m-app m-layer">
      <header className="m-header">
        <button className="m-icon" aria-label="Back" onClick={close}>
          <ChevronLeft size={22} />
        </button>
        <div className="m-head-text">
          <span className="m-head-name">Select text</span>
          <span className="m-head-state">Touch and hold to select</span>
        </div>
        <button className="m-icon" aria-label="Copy all" title="Copy all" onClick={copyAll}>
          <Copy size={18} />
        </button>
      </header>
      <main className="m-code-scroll">
        <pre className="m-select-text" ref={page}>
          {text}
        </pre>
      </main>
    </div>
  );
}

/** Start a session: a recent folder (or `folder`, from a project's heading) and an agent. */
function NewSession({ folder, onClose }: { folder?: string; onClose: () => void }) {
  const profiles = useApp((s) => s.profiles);
  const [recent, setRecent] = useState<RecentDir[] | null>(
    folder ? [{ path: folder, last_used_ms: 0, uses: 0 }] : null,
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (folder) return;
    recentDirs()
      .then(setRecent)
      .catch(() => setRecent([]));
  }, [folder]);

  const start = (profile: (typeof profiles)[number], cwd: string) => {
    setBusy(true);
    launch(profileSpec(profile, cwd))
      .then(onClose)
      .catch((e) => {
        useApp.setState({ toast: `Could not start: ${String(e).replace(/^Error: /, "")}` });
        setBusy(false);
      });
  };

  return (
    <div className="m-sheet-backdrop" onClick={onClose}>
      <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
        <header className="m-sheet-head">
          <span className="m-title">{folder ? `New session in ${baseName(folder)}` : "New session"}</span>
          <span className="m-spacer" />
          <button className="m-icon" aria-label="Close" onClick={onClose}>
            <X size={20} />
          </button>
        </header>
        <div className="m-sheet-body">
          {recent === null && <p className="m-empty">Looking for your folders…</p>}
          {recent?.length === 0 && (
            <p className="m-empty">Folders you start sessions in on the computer show up here.</p>
          )}
          {recent?.slice(0, 12).map((d) => (
            <div className="m-folder" key={d.path}>
              <div className="m-folder-name">
                <FolderOpen size={14} /> <span className="strong">{baseName(d.path)}</span>
                <span className="muted small">{tildePath(d.path)}</span>
              </div>
              <div className="m-folder-actions">
                {profiles.slice(0, 4).map((p) => (
                  <button key={p.name} disabled={busy} onClick={() => start(p, d.path)}>
                    <Play size={12} /> {p.name}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {!folder && (
            <button
              className="m-sheet-link"
              onClick={() => {
                onClose();
                useApp.setState({ conversationsOpen: true });
              }}
            >
              <History size={15} /> Resume a conversation…
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

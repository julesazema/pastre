import {
  Bell,
  Bot,
  ChevronLeft,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Gauge,
  Globe,
  History,
  LoaderCircle,
  MessagesSquare,
  MoreVertical,
  Play,
  Plus,
  RotateCcw,
  Search,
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
import { recentDirs, request } from "../daemon";
import { baseName, tildePath, useNow } from "../format";
import { phoneView, setLayout, type PhoneView } from "../platform";
import { profileSpec, type RecentDir, type SessionId, type SessionInfo } from "../protocol";
import { withQuestion, type Prompt } from "../prompts";
import { askedQuestion, byProject, needsYou, projectOf, stateLine, stateText, type ProjectGroup } from "../sessionText";
import { useApp, type MenuItem } from "../store";
import { terminals } from "../terminals";
import { disablePush, enablePush, pushState, testPush, type PushState } from "../web/push";
import { ConfirmDialog } from "./ConfirmDialog";
import { UpdateDialog } from "./UpdateDialog";
import { Toast } from "./Toast";
import { ContextMenu } from "./ContextMenu";
import { Conversations } from "./Conversations";
import { HistoryDialog } from "./HistoryDialog";
import { addToDraft, MessageBar, send } from "./MessageBar";
import { MobileChat, NO_CHAT, type ChatState } from "./MobileChat";
import { FileView, MobileFiles, resolveFile, useBackLayer } from "./MobileFiles";
import { MobileGitHub } from "./MobileGitHub";
import { isGitHub, needsAttention, pullState, sessionBranch, useProjectGitHub } from "../githubState";
import { GitHubMark } from "./GitHubMark";
import { MobileTerminal, READABLE_FONT, modeOn, promptOn, terminalText } from "./MobileTerminal";
import { Settings } from "./Settings";
import { UsageSheet } from "./UsagePanel";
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
  const [usage, setUsage] = useState(false);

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
        <ListScreen onNew={(project) => setStarting(project ?? true)} onGitHub={setGitHub} onUsage={() => setUsage(true)} />
      )}
      {!session && github && <MobileGitHub project={github} onClose={() => setGitHub(null)} />}
      {!session && usage && <UsageSheet onClose={() => setUsage(false)} />}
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

interface ListProps {
  onNew: (project?: string) => void;
  onGitHub: (project: string) => void;
  onUsage: () => void;
}

function ListScreen({ onNew, onGitHub, onUsage }: ListProps) {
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
        <button className="m-icon" aria-label="Usage" onClick={onUsage}>
          <Gauge size={20} />
        </button>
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

function SessionScreen({ id }: { id: SessionId }) {
  const info = useApp((s) => s.sessions[id]);
  const now = useNow(1000);
  const [fitWidth, setFitWidth] = useState(() => localStorage.getItem(FIT_KEY) !== "0");
  const [view, setView] = useState<PhoneView>(() => (info?.agent === "claude" ? phoneView() : "terminal"));
  const [screenPrompt, setPrompt] = useState<Prompt | null>(null);
  const [mode, setMode] = useState<string | null>(null);
  const [said, setSaid] = useState<ChatState>(NO_CHAT);
  const { asked } = said;
  const [layer, setLayer] = useState<"files" | "text" | "github" | "usage" | { file: string } | null>(null);
  const project = info ? projectOf(info) : "";
  const onGitHub = isGitHub(useProjectGitHub(project).repo?.web_url);
  const [opening, setOpening] = useState<number | null>(null);
  // A question is in the conversation seconds before claude says that it waits.
  const waiting = info?.status === "waiting" || (view === "chat" && asked.length > 0);

  // The choices on screen may already be there when the session starts waiting.
  useEffect(() => {
    const t = terminals.get(id);
    setPrompt(waiting && t ? promptOn(t) : null);
  }, [id, waiting]);

  if (!info) return null;
  const exited = info.status === "exited";
  const chat = view === "chat" && info.agent === "claude";
  const toast = (message: string) => useApp.setState({ toast: message });
  const prompt = screenPrompt && withQuestion(screenPrompt, asked);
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
      { label: "Usage", run: () => setLayer("usage") },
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

      {chat && <MobileChat id={id} onState={setSaid} onOpenFile={(path) => setLayer({ file: resolveFile(info.cwd, path) })} />}
      <MobileTerminal
        id={id}
        fitWidth={fitWidth}
        hidden={chat}
        onScreen={(t) => {
          setPrompt(waiting ? promptOn(t) : null);
          // A prompt hides it.
          setMode((old) => modeOn(t) ?? (waiting ? old : null));
        }}
      />

      {!exited && (
        <MessageBar
          info={info}
          chat={chat}
          prompt={prompt}
          mode={info.agent === "claude" ? mode : null}
          state={chat ? said : undefined}
          onTerminal={() => setView("terminal")}
        />
      )}

      {layer === "files" && (
        <MobileFiles
          info={info}
          onClose={() => setLayer(null)}
          onMention={(mention) => addToDraft(id, mention)}
        />
      )}
      {layer === "usage" && <UsageSheet onClose={() => setLayer(null)} />}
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

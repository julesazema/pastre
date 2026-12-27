// Talks to pastred: through the Tauri bridge in the desktop app, over
// remote access (WebSocket) in a browser.

import { Channel, invoke } from "@tauri-apps/api/core";
import { DESKTOP_ONLY, IS_DESKTOP, SHELL } from "./platform";
import { connectRemote, remoteInput, remoteRequest } from "./web/remote";
import type {
  AgentUsage,
  AgentKind,
  AppSettings,
  Conversation,
  DirEntry,
  FileChange,
  HistoryEvent,
  BridgeEvent,
  LaunchSpec,
  Profile,
  RecentDir,
  RemoteAction,
  RemoteStatus,
  RepoInfo,
  Reply,
  Request,
  SessionId,
  SessionInfo,
  SessionFolder,
  GhAction,
  GhAvatar,
  GhDates,
  GhFile,
  GhIssueDetail,
  GhJob,
  GhPageData,
  GhPullDetail,
  GhRepo,
  GitHubPage,
  ShellSetting,
  UpdateAction,
  UpdateState,
  WorktreeAction,
  WorktreeInfo,
} from "./protocol";

export interface OutputSink {
  data(bytes: Uint8Array): void;
  /** The daemon is about to replay the scrollback: clear the terminal. */
  reset(): void;
}

const sinks = new Map<SessionId, OutputSink>();
const listeners = new Set<(e: BridgeEvent) => void>();

function uuidFromBytes(b: Uint8Array): string {
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function toBytes(msg: unknown): Uint8Array | null {
  if (msg instanceof ArrayBuffer) return new Uint8Array(msg);
  if (msg instanceof Uint8Array) return msg;
  if (Array.isArray(msg)) return Uint8Array.from(msg as number[]);
  return null;
}

function emitEvent(event: BridgeEvent) {
  if (event.kind === "output_reset") sinks.get(event.session)?.reset();
  listeners.forEach((l) => l(event));
}

/** Called when the browser's device is not (or no longer) paired. */
let onUnpaired = () => {};
export function setUnpairedHandler(handler: () => void) {
  onUnpaired = handler;
}

export async function connectBridge(): Promise<void> {
  if (!IS_DESKTOP) {
    connectRemote({
      event: emitEvent,
      output: (session, bytes) => sinks.get(session)?.data(bytes),
      unpaired: () => onUnpaired(),
    });
    return;
  }
  const channel = new Channel<unknown>();
  channel.onmessage = (msg) => {
    const bytes = toBytes(msg);
    if (bytes) {
      if (bytes.length < 16) return;
      sinks.get(uuidFromBytes(bytes.subarray(0, 16)))?.data(bytes.subarray(16));
      return;
    }
    emitEvent(msg as BridgeEvent);
  };
  await invoke("subscribe", { channel });
}

export function onBridgeEvent(listener: (e: BridgeEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** One sink per session: the terminal showing it. */
export function setOutputSink(id: SessionId, sink: OutputSink): () => void {
  sinks.set(id, sink);
  return () => {
    if (sinks.get(id) === sink) sinks.delete(id);
  };
}

export function request(req: Request): Promise<Reply> {
  return IS_DESKTOP ? invoke<Reply>("daemon_request", { request: req }) : remoteRequest(req);
}

export function sendInput(session: SessionId, data: string): Promise<void> {
  return IS_DESKTOP ? invoke("send_input", { session, data }) : remoteInput(session, data);
}

export async function listSessions(): Promise<SessionInfo[]> {
  const reply = await request({ method: "list_sessions" });
  return reply.kind === "sessions" ? reply.sessions : [];
}

export async function createSession(spec: LaunchSpec): Promise<SessionInfo> {
  const reply = await request({ method: "create", params: { spec } });
  if (reply.kind !== "session") throw new Error("unexpected reply to create");
  return reply.session;
}

export async function listProfiles(): Promise<Profile[]> {
  const reply = await request({ method: "list_profiles" });
  return reply.kind === "profiles" ? reply.profiles : [];
}

/** Saves all profiles; returns them as the daemon stored them (normalized). */
export async function saveProfiles(profiles: Profile[]): Promise<Profile[]> {
  const reply = await request({ method: "save_profiles", params: { profiles } });
  if (reply.kind !== "profiles") throw new Error("unexpected reply to save_profiles");
  return reply.profiles;
}

/** Each installed agent's tokens and plan limits. Throws with a daemon too old to know. */
/** Remote access: runs `action` (`status` changes nothing), then says where it stands. */
export async function remoteAccess(action: RemoteAction): Promise<RemoteStatus> {
  const reply = await request({ method: "remote", params: action });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "remote") throw new Error("unexpected reply");
  return reply.remote;
}

/** Pastre's updates: runs `action` (`status` changes nothing), then says where they stand. */
export async function updates(action: UpdateAction): Promise<UpdateState> {
  const reply = await request({ method: "update", params: action });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "update") throw new Error("unexpected reply");
  return reply.state;
}

/** A page of the GitHub view of the repository around `path`. */
export async function github(path: string, page: GitHubPage): Promise<{ repo: GhRepo; data: GhPageData }> {
  const reply = await request({ method: "github", params: { path, page } });
  if (reply.kind !== "github") throw new Error("this pastred is too old for the GitHub view: restart it");
  return { repo: reply.repo, data: reply.data };
}

/** Pull request `number` of the repository around `path`, read whole. */
export async function githubPull(path: string, number: number): Promise<GhPullDetail> {
  const reply = await request({ method: "github_pull", params: { path, number } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "github_pull") throw new Error("this pastred is too old to show a pull request: restart it");
  return reply.pull;
}

/** The files pull request `number` changes (`more`: it changes others still). */
export async function githubDiff(path: string, number: number): Promise<{ files: GhFile[]; more: boolean }> {
  const reply = await request({ method: "github_diff", params: { path, number } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "github_diff") throw new Error("this pastred is too old to show changes: restart it");
  return { files: reply.files, more: reply.more };
}

/** Issue `number` of the repository around `path`, read whole. */
export async function githubIssue(path: string, number: number): Promise<GhIssueDetail> {
  const reply = await request({ method: "github_issue", params: { path, number } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "github_issue") throw new Error("this pastred is too old to show an issue: restart it");
  return reply.issue;
}

/** Comments, reviews or merges issue or pull request `number`. */
export async function githubAct(path: string, number: number, action: GhAction): Promise<void> {
  const reply = await request({ method: "github_act", params: { path, number, action } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "ok") throw new Error("this pastred is too old to act on GitHub: restart it");
}

/** Sets (or clears) a board card's dates on GitHub. */
export async function githubSetDates(dates: GhDates): Promise<void> {
  const reply = await request({ method: "github_set_dates", params: { dates } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "ok") throw new Error("this pastred is too old to plan cards: restart it");
}

/** Runs the failed jobs of a workflow run again. */
export async function githubRerun(path: string, runId: number): Promise<void> {
  const reply = await request({ method: "github_rerun", params: { path, run_id: runId } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "ok") throw new Error("this pastred is too old to run checks again: restart it");
}

/** The jobs of a workflow run. */
export async function githubRun(path: string, runId: number): Promise<GhJob[]> {
  const reply = await request({ method: "github_run", params: { path, run_id: runId } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "github_run") throw new Error("this pastred is too old to show a run: restart it");
  return reply.jobs;
}

/** What the log of a failed job says around its error; empty when GitHub has none. */
export async function githubJobLog(path: string, jobId: number): Promise<string> {
  const reply = await request({ method: "github_job_log", params: { path, job_id: jobId } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "github_job_log") throw new Error("this pastred is too old to show a log: restart it");
  return reply.log;
}

/** GitHub users' pictures as `data:` URLs by login (the daemon keeps them on disk); none from an older daemon. */
export async function githubAvatars(avatars: GhAvatar[]): Promise<Record<string, string>> {
  const reply = await request({ method: "github_avatars", params: { avatars } });
  return reply.kind === "github_avatars" ? reply.images : {};
}

/** The folders the agent keeps for `session` (claude: scratchpad, temporary files, memory); none from an older daemon. */
export async function sessionFolders(session: SessionId): Promise<SessionFolder[]> {
  const reply = await request({ method: "session_folders", params: { session } });
  return reply.kind === "folders" ? reply.folders : [];
}

export async function usage(): Promise<AgentUsage[]> {
  const reply = await request({ method: "usage" });
  if (reply.kind === "error") throw new Error(reply.message);
  return reply.kind === "usage" ? reply.agents : [];
}

export async function recentDirs(): Promise<RecentDir[]> {
  const reply = await request({ method: "recent_dirs" });
  return reply.kind === "dirs" ? reply.dirs : [];
}

/** Stops the running daemon and its sessions; the bridge then starts the current one. */
export function restartDaemon(): Promise<void> {
  return IS_DESKTOP ? invoke("restart_daemon") : Promise.reject(new Error(DESKTOP_ONLY));
}

let visible: SessionId[] = [];

/** The sessions on screen, as last set. */
export function visibleNow(): SessionId[] {
  return visible;
}

/** Sessions on screen: no notifications for them while the window has focus. */
export function setVisibleSessions(sessions: SessionId[]): Promise<void> {
  visible = sessions;
  return IS_DESKTOP ? invoke("set_visible_sessions", { sessions }) : Promise.resolve();
}

/** How the window is drawn (src-tauri/src/rendering.rs); a browser draws as it likes. */
export interface Rendering {
  software: boolean;
  /** Why without the graphics card: Settings say so, or the last run crashed. */
  why: "setting" | "crash" | null;
}

const ON_THE_CARD: Rendering = { software: false, why: null };
let drawn: Rendering | null = IS_DESKTOP ? null : ON_THE_CARD;
const asked: Promise<Rendering> = IS_DESKTOP
  ? invoke<Rendering>("rendering").catch(() => ON_THE_CARD).then((r) => (drawn = r))
  : Promise.resolve(ON_THE_CARD);

export function rendering(): Promise<Rendering> {
  return asked;
}

/** The same once known (asked at startup, so before any terminal): null before. */
export function renderingNow(): Rendering | null {
  return drawn;
}

/** Quits and starts again (Settings take effect, an update is opened). */
export function restartApp(): Promise<void> {
  return invoke("restart_app");
}

/** Over remote access, the few app settings that apply there are kept on that device. */
const WEB_SETTINGS_KEY = "pastre.webSettings";
const WEB_DEFAULTS: AppSettings = {
  notifications: SHELL !== null,
  notify_waiting: SHELL !== null,
  notify_finished: SHELL !== null,
  notify_crashed: SHELL !== null,
  close_to_tray: SHELL !== null,
  tray_hint_shown: true,
  editor: "",
  usage_hidden: [],
  gpu: true,
};

export async function getSettings(): Promise<AppSettings> {
  if (IS_DESKTOP) return invoke<AppSettings>("get_settings");
  try {
    return { ...WEB_DEFAULTS, ...JSON.parse(localStorage.getItem(WEB_SETTINGS_KEY) ?? "{}") };
  } catch {
    return WEB_DEFAULTS;
  }
}

export async function setSettings(settings: AppSettings): Promise<AppSettings> {
  if (IS_DESKTOP) return invoke<AppSettings>("set_settings", { settings });
  localStorage.setItem(WEB_SETTINGS_KEY, JSON.stringify(settings));
  if (SHELL) await invoke("shell_close_to_tray", { enabled: settings.close_to_tray });
  return settings;
}

/** Queries (enable = null), installs or removes the agy status hook. */
export async function agyHooks(enable: boolean | null): Promise<{ installed: boolean; path: string }> {
  const reply = await request({ method: "agy_hooks", params: { enable } });
  if (reply.kind !== "integration") throw new Error("unexpected reply to agy_hooks");
  return { installed: reply.installed, path: reply.path };
}

/** Queries (set = null) or chooses the shell of shell sessions ("" for the login shell). */
export async function shellSetting(set: string | null): Promise<ShellSetting> {
  const reply = await request({ method: "shell", params: { set } });
  if (reply.kind !== "shell") throw new Error("unexpected reply to shell");
  return { chosen: reply.chosen, login: reply.login, available: reply.available };
}

/** The git repository around `path`, or null. */
export async function repoInfo(path: string): Promise<RepoInfo | null> {
  const reply = await request({ method: "repo_info", params: { path } });
  if (reply.kind !== "repo") throw new Error("unexpected reply to repo_info");
  return reply.repo;
}

export async function listWorktrees(): Promise<WorktreeInfo[]> {
  const reply = await request({ method: "list_worktrees" });
  if (reply.kind !== "worktrees") throw new Error("unexpected reply to list_worktrees");
  return reply.worktrees;
}

export async function worktreeAction(
  path: string,
  action: WorktreeAction,
): Promise<{ worktree: WorktreeInfo | null; message: string }> {
  const reply = await request({ method: "worktree", params: { path, ...action } });
  if (reply.kind !== "worktree") throw new Error("unexpected reply to worktree");
  return { worktree: reply.worktree, message: reply.message };
}

export async function sessionHistory(session: SessionId): Promise<HistoryEvent[]> {
  const reply = await request({ method: "history", params: { session } });
  if (reply.kind !== "history") throw new Error("unexpected reply to history");
  return reply.events;
}

export async function listConversations(
  opts: { agent?: AgentKind | null; cwd?: string | null; limit?: number } = {},
): Promise<Conversation[]> {
  const reply = await request({ method: "list_conversations", params: opts });
  if (reply.kind !== "conversations") throw new Error("unexpected reply to list_conversations");
  return reply.conversations;
}

/** A folder's entries, folders first. */
export async function listDir(path: string): Promise<{ entries: DirEntry[]; truncated: boolean }> {
  const reply = await request({ method: "list_dir", params: { path } });
  if (reply.kind !== "dir") throw new Error("unexpected reply to list_dir");
  return { entries: reply.entries, truncated: reply.truncated };
}

/** Uncommitted changes of the repository containing `path` (root null outside one). */
export async function gitChanges(path: string): Promise<{ root: string | null; changes: FileChange[] }> {
  const reply = await request({ method: "git_changes", params: { path } });
  if (reply.kind !== "git_changes") throw new Error("unexpected reply to git_changes");
  return { root: reply.root, changes: reply.changes };
}

/** Opens a file with the editor setting, else the desktop's default app. */
export function openFile(path: string): Promise<void> {
  return IS_DESKTOP ? invoke("open_file", { path }) : Promise.reject(new Error(DESKTOP_ONLY));
}

/** Shows a file selected in the file manager. */
export function revealFile(path: string): Promise<void> {
  return IS_DESKTOP ? invoke("reveal_file", { path }) : Promise.reject(new Error(DESKTOP_ONLY));
}

/** Shows a folder in the file manager. */
export function openUrl(url: string): Promise<void> {
  if (SHELL) return invoke("shell_open_url", { url });
  if (!IS_DESKTOP) {
    window.open(url, "_blank", "noopener");
    return Promise.resolve();
  }
  return invoke("open_url", { url });
}

export function openFolder(path: string): Promise<void> {
  return IS_DESKTOP ? invoke("open_folder", { path }) : Promise.reject(new Error(DESKTOP_ONLY));
}

/** Saves a picture (base64) on the computer, for an agent to read; returns its path. */
export async function uploadPicture(name: string, data: string): Promise<string> {
  const reply = await request({ method: "upload", params: { name, data } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "uploaded") throw new Error("unexpected reply to upload");
  return reply.path;
}

/** Where to open what a session serves on `port`: localhost here; from a phone, a
 *  private address on the tailnet, valid once. */
export async function previewUrl(port: number): Promise<string> {
  const reply = await request({ method: "preview", params: { port } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "preview") throw new Error("unexpected reply to preview");
  return reply.url;
}

/** A file's text (null when it isn't text). */
export async function readFile(path: string): Promise<{ text: string | null; size: number; truncated: boolean }> {
  const reply = await request({ method: "read_file", params: { path } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "file") throw new Error("unexpected reply to read_file");
  return { text: reply.text, size: reply.size, truncated: reply.truncated };
}

/** A picture file, as a blob (to show with an object URL). */
export async function readPicture(path: string): Promise<{ blob: Blob; size: number }> {
  const reply = await request({ method: "read_picture", params: { path } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "picture") throw new Error("unexpected reply to read_picture");
  const bytes = Uint8Array.from(atob(reply.data), (c) => c.charCodeAt(0));
  return { blob: new Blob([bytes], { type: reply.mime }), size: reply.size };
}

/** A PDF file's bytes, asked part by part. `onProgress` gets how much is here (0 to 1);
 *  aborting `signal` stops asking. */
export async function readPdf(path: string, signal: AbortSignal, onProgress: (done: number) => void): Promise<Uint8Array> {
  let bytes: Uint8Array | null = null;
  let from = 0;
  do {
    const reply = await request({ method: "read_pdf", params: { path, from } });
    signal.throwIfAborted();
    if (reply.kind === "error") throw new Error(reply.message);
    if (reply.kind !== "pdf") throw new Error("unexpected reply to read_pdf");
    const part = Uint8Array.from(atob(reply.data), (c) => c.charCodeAt(0));
    bytes ??= new Uint8Array(reply.size);
    // Written again meanwhile (an agent building it): parts of two files don't make one.
    if (reply.size !== bytes.length || part.length === 0 || from + part.length > bytes.length)
      throw new Error("the file changed while it was being read: open it again");
    bytes.set(part, from);
    from += part.length;
    onProgress(from / bytes.length);
  } while (from < bytes.length);
  return bytes;
}

/** Where this device's player streams a video from (only in a browser, over remote access). */
export async function openVideo(path: string): Promise<{ url: string; size: number }> {
  const reply = await request({ method: "open_video", params: { path } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "video") throw new Error("unexpected reply to open_video");
  return { url: reply.url, size: reply.size };
}

/** A file's uncommitted changes, as a unified diff ("" when unchanged). */
export async function gitDiff(path: string): Promise<{ diff: string; truncated: boolean }> {
  const reply = await request({ method: "git_diff", params: { path } });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "diff") throw new Error("unexpected reply to git_diff");
  return { diff: reply.diff, truncated: reply.truncated };
}

export type TranscriptChunk = Extract<Reply, { kind: "transcript" }>;

/** A claude session's conversation: its latest part, or what follows `from`. */
export function transcript(session: SessionId, from: number | null): Promise<TranscriptChunk> {
  return chunk({ session, from });
}

/** The part of a conversation that ends where an earlier one started. */
export function earlierTranscript(session: SessionId, before: number): Promise<TranscriptChunk> {
  return chunk({ session, before });
}

async function chunk(params: { session: SessionId; from?: number | null; before?: number }): Promise<TranscriptChunk> {
  const reply = await request({ method: "transcript", params });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "transcript") throw new Error("unexpected reply to transcript");
  return reply;
}

/** The commands of the user, the project and the plugins (an older daemon: none). */
export async function agentCommands(session: SessionId): Promise<{ name: string; description: string }[]> {
  const reply = await request({ method: "agent_commands", params: { session } });
  return reply.kind === "agent_commands" ? reply.commands : [];
}

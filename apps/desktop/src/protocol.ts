// Mirrors crates/protocol/src/messages.rs (serde JSON shapes).

export type SessionId = string;
export type AgentKind = "claude" | "agy" | "custom";
export type SessionStatus = "starting" | "working" | "waiting" | "idle" | "exited";

export interface LaunchSpec {
  agent: AgentKind;
  cwd: string;
  name?: string | null;
  command?: string[];
  args?: string[];
  env?: Record<string, string>;
  resume?: string | null;
  profile?: string | null;
  /** Start in a new git worktree (cleared in recorded specs). */
  worktree?: WorktreeSpec | null;
  cols?: number;
  rows?: number;
}

export interface WorktreeSpec {
  branch: string;
  base?: string | null;
  /** Read from GitHub first; a worktree that has the branch already is used again. */
  from?: WorktreeFrom | null;
}

/** `base`: a branch from the base as it is on GitHub. `pull`: a pull request, to work on it.
 *  `review`: a copy of one, to read it. */
export type WorktreeFrom =
  | { kind: "base" }
  | { kind: "pull"; number: number; fork: boolean }
  | { kind: "review"; number: number };

/** The pull request a worktree was made from; `head`: its last commit when it was read. */
export interface WorktreePull {
  number: number;
  review: boolean;
  head: string;
}

export interface RepoInfo {
  /** Main working tree. */
  root: string;
  /** Checkout containing the folder. */
  toplevel: string;
  head: string | null;
  /** Most recently committed first. */
  branches: string[];
  /** The remote's web page (origin, else the first remote), if it is on a web host. */
  web_url?: string | null;
}

export interface WorktreeInfo {
  path: string;
  repo: string;
  branch: string;
  base: string;
  created_at_ms: number;
  exists: boolean;
  changes: number;
  ahead: number;
  behind: number;
  /** Commits that are nowhere else, not even on a remote (absent from an older daemon). */
  unsaved?: number | null;
  pull?: WorktreePull | null;
  /** Running sessions inside. */
  sessions: SessionId[];
  error: string | null;
}

export type WorktreeAction =
  | { action: "merge"; commit_message?: string | null; delete?: boolean }
  | { action: "delete"; force?: boolean }
  | { action: "forget" }
  | { action: "refresh" };

export interface SessionInfo {
  id: SessionId;
  name: string;
  agent: AgentKind;
  cwd: string;
  argv: string[];
  pid: number | null;
  status: SessionStatus;
  attention: boolean;
  detail: string | null;
  exit_code: number | null;
  agent_session_id: string | null;
  created_at_ms: number;
  status_changed_at_ms: number;
  cols: number;
  rows: number;
  spec: LaunchSpec;
  /** The Pastre worktree it runs in. */
  worktree: { path: string; branch: string; pull?: WorktreePull | null } | null;
  /** Git repository main folder, else the session's folder. */
  project: string | null;
  /** What the agent is doing, e.g. "Bash: npm test". */
  activity: string | null;
  last_prompt: string | null;
  turn_started_ms: number | null;
  last_turn_ms: number | null;
  /** Was running when the daemon stopped (restart, reboot): brought back exited, to resume. */
  interrupted?: boolean;
  /** Files the agent wrote (from its hooks), most recent first. */
  touched_files?: string[];
  /** The exited session this one restarted: shown in its place. */
  restarted_from?: SessionId | null;
  /** The start of the agent's last answer, as plain text. */
  last_reply?: string | null;
  /** TCP ports its programs listen on (a dev server…), to open them. */
  ports?: number[];
}

/** One entry of a folder listing. */
export interface DirEntry {
  name: string;
  dir: boolean;
  /** Matched by .gitignore. */
  ignored: boolean;
}

/** A file with uncommitted changes; `status` is git's two-letter code (" M", "??"…). */
export interface FileChange {
  path: string;
  status: string;
}

export type HistoryKind = "start" | "prompt" | "tool" | "waiting" | "done" | "exit";

export interface HistoryEvent {
  at_ms: number;
  kind: HistoryKind;
  text: string;
}

/** An agent conversation found on this computer. */
export interface Conversation {
  agent: AgentKind;
  id: string;
  cwd: string;
  title: string;
  last_active_ms: number;
  branch: string | null;
  /** Probably still open somewhere else. */
  recently_active: boolean;
  /** The Pastre session running it. */
  open_in: SessionId | null;
}

export interface Profile {
  name: string;
  agent: AgentKind;
  model?: string | null;
  args?: string[];
  command?: string[];
  env?: Record<string, string>;
}

export interface RecentDir {
  path: string;
  last_used_ms: number;
  uses: number;
}

/** Must match PROTOCOL_VERSION in crates/protocol/src/messages.rs (checked by a Rust test). */
export const PROTOCOL_VERSION = 5;

// ---- GitHub view (crates/protocol/src/github.rs) ----

export type GitHubPage = "pulls" | "issues" | "roadmap" | "actions";

export interface GhRepo {
  /** `owner/name`. */
  name: string;
  url: string;
  visibility: string;
  default_branch: string | null;
  /** Who `gh` is signed in as. */
  viewer: string;
}

export type GhPageData =
  | { page: "pulls"; pulls: GhPull[]; total: number }
  | { page: "issues"; issues: GhIssue[]; total: number }
  | { page: "roadmap"; milestones: GhMilestone[]; projects: GhProject[]; projects_error: string | null }
  | { page: "actions"; runs: GhRun[]; releases: GhRelease[]; unreleased: GhUnreleased | null };

export interface GhPull {
  number: number;
  title: string;
  url: string;
  author: string;
  /** Avatar addresses by login (absent from an older daemon). */
  avatars?: Record<string, string>;
  draft: boolean;
  branch: string;
  base: string;
  /** Its branch is in another repository (absent from an older daemon). */
  fork?: boolean;
  updated_at: string;
  additions: number;
  deletions: number;
  changed_files: number;
  comments: number;
  checks: "passing" | "failing" | "pending" | "none";
  failed_checks: GhCheck[];
  pending_checks: number;
  passed_checks: number;
  review: "approved" | "changes_requested" | "required" | "none";
  review_requested: boolean;
  reviews: { login: string; state: string }[];
  open_threads: GhThread[];
  /** When its unread GitHub notification last moved (none: nothing unread, or an older daemon). */
  unread_since?: string | null;
}

export interface GhCheck {
  name: string;
  conclusion: string;
  url: string | null;
  title: string | null;
}

/** A check on a pull request's own page. */
export interface GhCheckRow {
  name: string;
  state: "passed" | "failed" | "pending" | "skipped";
  url: string | null;
  title: string | null;
  /** The GitHub Actions workflow it is a job of (none: another service, or an older daemon). */
  workflow?: string | null;
  /** Its workflow run, whose failed jobs can be run again. */
  run_id?: number | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface GhThread {
  path: string;
  line: number | null;
  author: string;
  body: string;
}

/** One pull request read whole: what its GitHub page shows. */
export interface GhPullDetail {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  author: string;
  created_at: string;
  body: string;
  branch: string;
  base: string;
  /** Its branch is in another repository (absent from an older daemon). */
  fork?: boolean;
  /** The commit at its tip (absent from an older daemon): its changes are read again when it moves. */
  head?: string;
  commits: number;
  additions: number;
  deletions: number;
  changed_files: number;
  labels: { name: string; color: string }[];
  assignees: string[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  review: GhPull["review"];
  reviews: { login: string; state: string }[];
  review_requests: string[];
  checks: GhCheckRow[];
  /** Comments, reviews and commits, oldest first. */
  timeline: GhEvent[];
  more_events: number;
  threads: GhReviewThread[];
  /** Written by the signed-in user, who may not review it (these two absent from an older daemon). */
  mine?: boolean;
  /** How it can be merged (null: the signed-in user may not). */
  merge?: GhMerge | null;
  /** Avatar addresses by login, for everyone it names (absent from an older daemon). */
  avatars?: Record<string, string>;
}

export interface GhAvatar {
  login: string;
  url: string;
}

export type GhEvent =
  | { kind: "comment"; author: string; at: string; body: string; url: string | null }
  | { kind: "review"; author: string; at: string; body: string; state: string; url: string | null }
  | { kind: "commit"; author: string; at: string; hash: string; subject: string }
  | { kind: "reference"; author: string; at: string; pull: boolean; number: number; title: string; url: string; state: string }
  | { kind: "state"; author: string; at: string; state: string };

/** One issue read whole: what its GitHub page shows. */
export interface GhIssueDetail {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  state_reason: string | null;
  author: string;
  created_at: string;
  body: string;
  labels: { name: string; color: string }[];
  assignees: string[];
  milestone: string | null;
  /** Pull requests that close it once merged. */
  pulls: GhItem[];
  timeline: GhEvent[];
  more_events: number;
  avatars: Record<string, string>;
}

/** A file a pull request changes. */
export interface GhFile {
  path: string;
  /** Its path before, when renamed or copied. */
  from: string | null;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  /** Its hunks (none: a binary file, a plain rename, too many changes). */
  patch: string | null;
}

export type GhMergeMethod = "merge" | "squash" | "rebase";

export interface GhMerge {
  /** The ways the repository allows, the user's usual one first. */
  methods: GhMergeMethod[];
  /** GitHub's word on it: CLEAN, UNSTABLE, BLOCKED, BEHIND, DIRTY, DRAFT, HAS_HOOKS, UNKNOWN. */
  state: string;
  deletes_branch: boolean;
}

/** Something done on an issue or a pull request, as the signed-in user. */
export type GhAction =
  | { do: "comment"; body: string }
  | { do: "reply"; thread: string; body: string }
  | { do: "resolve"; thread: string; resolved: boolean }
  | { do: "review"; verdict: "approve" | "request_changes"; body: string }
  /** Refused when the branch is no longer at `head`. */
  | { do: "merge"; method: GhMergeMethod; head: string };

export interface GhReviewThread {
  /** Its GitHub id, and what the signed-in user may do (absent from an older daemon). */
  id?: string;
  can_reply?: boolean;
  can_resolve?: boolean;
  path: string;
  line: number | null;
  /** `line` is in the file as it was (absent from an older daemon). */
  old_side?: boolean;
  resolved: boolean;
  outdated: boolean;
  comments: { author: string; at: string; body: string }[];
}

export interface GhIssue {
  number: number;
  title: string;
  url: string;
  body: string;
  author: string;
  created_at: string;
  updated_at: string;
  comments: number;
  labels: { name: string; color: string }[];
  milestone: string | null;
  /** The milestone's due date and number (absent from an older daemon). */
  milestone_due_on?: string | null;
  milestone_number?: number | null;
  assignees: string[];
  /** Its own start and target dates (an organization's issue fields), `YYYY-MM-DD`. */
  start?: string | null;
  end?: string | null;
}

export interface GhMilestone {
  title: string;
  url: string;
  due_on: string | null;
  open: number;
  closed: number;
}

export interface GhProject {
  title: string;
  url: string;
  columns: { name: string; color: string | null; items: GhItem[] }[];
  /** Avatar addresses of the people its cards are assigned to (absent from an older daemon). */
  avatars?: Record<string, string>;
  /** Its id and the date fields cards are planned with (absent from an older daemon). */
  id?: string | null;
  start_field?: { id: string; name: string } | null;
  end_field?: { id: string; name: string } | null;
  /** The date fields of the repository's issues themselves (an organization's), when it has some. */
  issue_start_field?: { id: string; name: string } | null;
  issue_end_field?: { id: string; name: string } | null;
}

export interface GhItem {
  kind: "issue" | "pull" | "draft";
  number: number | null;
  title: string;
  url: string | null;
  state: string | null;
  /** Logins (absent from an older daemon). */
  assignees?: string[];
  /** On a board: its id there, the issue's own id, its milestone, its start and target dates
   * (`YYYY-MM-DD`: the issue's own when it has them, else the board's), its iteration. */
  id?: string | null;
  issue_id?: string | null;
  milestone?: string | null;
  start?: string | null;
  end?: string | null;
  iteration?: { title: string; start: string; duration: number } | null;
}

/** New dates for a board's card: null clears one. With `issue`, the fields are the issue's own. */
export interface GhDates {
  issue?: string | null;
  project: string;
  item: string;
  start_field: string | null;
  start: string | null;
  end_field: string | null;
  end: string | null;
}

export interface GhRun {
  id: number;
  workflow: string;
  title: string;
  branch: string | null;
  event: string;
  status: string;
  conclusion: string | null;
  url: string;
  started_at: string;
  duration_secs: number | null;
  /** The pull request it checks, when GitHub says so. */
  pull?: number | null;
}

/** A job of a workflow run; `title`: the step that failed, or the one running. */
export interface GhJob extends GhCheckRow {
  id: number;
}

export interface GhRelease {
  name: string;
  tag: string;
  url: string;
  latest: boolean;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  /** In Markdown (absent from an older daemon). */
  notes?: string;
}

export interface GhUnreleased {
  tag: string;
  branch: string;
  commits: { hash: string; subject: string; unpushed: boolean }[];
  more: boolean;
}

/** A folder the agent keeps for a session besides its own (claude's scratchpad…). */
export interface SessionFolder {
  label: string;
  /** What it holds, in a few words. */
  hint: string;
  path: string;
}

/** How this copy of Pastre was installed, which decides how it is updated. */
export type InstallKind = "appimage" | "deb" | "aur" | "dev";

export interface Release {
  version: string;
  /** What's new: a headline, then Markdown bullets (releaseNotes.ts). */
  notes: string;
  /** When it was published (RFC 3339). */
  date?: string | null;
}

export type UpdatePhase =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "downloading"; percent: number }
  /** Downloaded and its signature checked: installs in seconds. */
  | { phase: "ready" }
  | { phase: "installing" }
  /** Installed: the app and the daemon restart into it. */
  | { phase: "installed" }
  | { phase: "failed"; message: string };

/** Pastre's updates, which the daemon runs (crates/daemon/src/updates.rs). */
export interface UpdateState {
  current: string;
  kind: InstallKind | null;
  available: Release | null;
  phase: UpdatePhase;
  /** Look for new versions when the app opens, then every hour. */
  check: boolean;
  /** Download them in the background, install at the app's next launch. */
  auto: boolean;
  /** The last version an update installed, for "What's new". */
  last_installed: Release | null;
}

export type UpdateAction =
  | { action: "status" }
  | { action: "check" }
  | { action: "install" }
  | { action: "settings"; check?: boolean; auto?: boolean };

export type Request =
  | { method: "list_sessions" }
  | { method: "create"; params: { spec: LaunchSpec } }
  | { method: "attach"; params: { session: SessionId; cols: number; rows: number; redraw?: boolean } }
  | { method: "detach"; params: { session: SessionId } }
  | { method: "resize"; params: { session: SessionId; cols: number; rows: number } }
  | { method: "kill"; params: { session: SessionId } }
  | { method: "restart"; params: { session: SessionId } }
  | { method: "running"; params: { session: SessionId } }
  | { method: "push_test" }
  | { method: "preview"; params: { port: number } }
  | { method: "submit"; params: { session: SessionId; text: string; pastes: string[] } }
  | { method: "remove"; params: { session: SessionId } }
  | { method: "rename"; params: { session: SessionId; name: string } }
  | { method: "ack"; params: { session: SessionId } }
  | { method: "list_profiles" }
  | { method: "save_profiles"; params: { profiles: Profile[] } }
  | { method: "recent_dirs" }
  | { method: "agy_hooks"; params: { enable: boolean | null } }
  | { method: "repo_info"; params: { path: string } }
  | { method: "list_worktrees" }
  | { method: "history"; params: { session: SessionId } }
  | { method: "list_conversations"; params: { agent?: AgentKind | null; cwd?: string | null; limit?: number } }
  | { method: "worktree"; params: { path: string } & WorktreeAction }
  | { method: "list_dir"; params: { path: string } }
  | { method: "git_changes"; params: { path: string } }
  | { method: "usage" }
  | { method: "shell"; params: { set: string | null } }
  | { method: "remote"; params: RemoteAction }
  | { method: "update"; params: UpdateAction }
  | { method: "session_folders"; params: { session: SessionId } }
  | { method: "github"; params: { path: string; page: GitHubPage } }
  | { method: "github_pull"; params: { path: string; number: number } }
  | { method: "github_diff"; params: { path: string; number: number } }
  | { method: "github_issue"; params: { path: string; number: number } }
  | { method: "github_act"; params: { path: string; number: number; action: GhAction } }
  | { method: "github_avatars"; params: { avatars: GhAvatar[] } }
  | { method: "github_set_dates"; params: { dates: GhDates } }
  | { method: "github_run"; params: { path: string; run_id: number } }
  | { method: "github_job_log"; params: { path: string; job_id: number } }
  | { method: "github_rerun"; params: { path: string; run_id: number } }
  | { method: "push_key" }
  | { method: "push_subscribe"; params: { subscription: string | null } }
  | { method: "upload"; params: { name: string; data: string } }
  | { method: "read_file"; params: { path: string } }
  | { method: "read_picture"; params: { path: string } }
  | { method: "read_pdf"; params: { path: string; from: number } }
  | { method: "open_video"; params: { path: string } }
  | { method: "git_diff"; params: { path: string } }
  | { method: "transcript"; params: { session: SessionId; from?: number | null; before?: number | null } }
  | { method: "agent_commands"; params: { session: SessionId } };

/** A question claude asks with its AskUserQuestion tool. */
export interface ChatQuestion {
  question: string;
  header: string;
  options: { label: string; description: string }[];
}

/** A file a tool changed (from the session's folder when inside it). */
export interface ChatChange {
  path: string;
  added: number;
  removed: number;
}

/** How full a conversation is; `full_at`: its size when claude last compacted it for lack of room. */
export interface ChatContext {
  model: string;
  tokens: number;
  full_at: number | null;
}

/** One entry of a conversation (see `Request::Transcript`). */
export type ChatBody =
  | { kind: "user"; text: string; images: number }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; tool_id: string; name: string; summary: string; detail: string | null; diff: boolean; title?: string; questions?: ChatQuestion[] }
  | { kind: "tool_result"; tool_id: string; text: string; error: boolean; answers?: Record<string, string>; changes?: ChatChange[] }
  | { kind: "queued"; text: string }
  | { kind: "unqueued"; text: string | null }
  | { kind: "notice"; text: string };

export type ChatItem = { id: string; at: string | null } & ChatBody;

/** Remote access (phone, other computers): a change, or just `status`. */
export type RemoteAction =
  | { action: "status" }
  | { action: "enable"; port?: number | null }
  | { action: "disable" }
  | { action: "pair" }
  | { action: "revoke"; device: string }
  | { action: "publish" }
  | { action: "unpublish" };

export interface RemoteDevice {
  id: string;
  name: string;
  paired_ms: number;
  last_seen_ms: number | null;
  /** Connections open right now. */
  connections: number;
  /** It gets notifications. */
  push: boolean;
}

export interface TailscaleInfo {
  installed: boolean;
  running: boolean;
  dns_name: string | null;
  /** HTTPS certificates on for the tailnet (needed to publish). */
  https: boolean;
  /** Where `tailscale serve` publishes remote access. */
  url: string | null;
  error: string | null;
}

export interface RemoteStatus {
  enabled: boolean;
  port: number;
  error: string | null;
  devices: RemoteDevice[];
  pairing: { code: string; expires_ms: number } | null;
  tailscale: TailscaleInfo;
}

export type Reply =
  | { kind: "ok" }
  | { kind: "update"; state: UpdateState }
  | { kind: "folders"; folders: SessionFolder[] }
  | { kind: "github"; repo: GhRepo; data: GhPageData }
  | { kind: "github_pull"; pull: GhPullDetail }
  | { kind: "github_diff"; files: GhFile[]; more: boolean }
  | { kind: "github_run"; jobs: GhJob[] }
  | { kind: "github_job_log"; log: string }
  | { kind: "github_issue"; issue: GhIssueDetail }
  | { kind: "github_avatars"; images: Record<string, string> }
  | { kind: "sessions"; sessions: SessionInfo[] }
  | { kind: "session"; session: SessionInfo }
  | { kind: "profiles"; profiles: Profile[] }
  | { kind: "dirs"; dirs: RecentDir[] }
  | { kind: "integration"; installed: boolean; path: string }
  | { kind: "repo"; repo: RepoInfo | null }
  | { kind: "worktrees"; worktrees: WorktreeInfo[] }
  | { kind: "history"; events: HistoryEvent[] }
  | { kind: "conversations"; conversations: Conversation[] }
  | { kind: "worktree"; worktree: WorktreeInfo | null; message: string }
  | { kind: "dir"; entries: DirEntry[]; truncated: boolean }
  | { kind: "git_changes"; root: string | null; changes: FileChange[] }
  | { kind: "usage"; agents: AgentUsage[] }
  | { kind: "shell"; chosen: string | null; login: string; available: string[] }
  | { kind: "remote"; remote: RemoteStatus }
  | { kind: "push_key"; key: string }
  | { kind: "uploaded"; path: string }
  | { kind: "running"; program: string | null; cwd: string | null }
  | { kind: "preview"; url: string }
  | { kind: "file"; text: string | null; size: number; truncated: boolean }
  | { kind: "diff"; diff: string; truncated: boolean }
  | { kind: "picture"; mime: string; data: string; size: number }
  | { kind: "pdf"; data: string; size: number }
  | { kind: "video"; url: string; size: number }
  | { kind: "agent_commands"; commands: { name: string; description: string }[] }
  | {
      kind: "transcript";
      conversation: string | null;
      items: ChatItem[];
      next: number;
      reset: boolean;
      earlier: boolean;
      /** Pass it as `before` for the older ones (an older daemon has neither). */
      start?: number;
      context?: ChatContext | null;
    }
  | { kind: "error"; message: string };

export type DaemonEvent =
  | { kind: "session_updated"; session: SessionInfo }
  | { kind: "session_removed"; id: SessionId }
  | { kind: "sessions"; sessions: SessionInfo[] }
  | { kind: "output_reset"; session: SessionId }
  | { kind: "update"; state: UpdateState };

/** Messages added by the desktop bridge (src-tauri/src/bridge.rs). */
export type BridgeEvent =
  | DaemonEvent
  | { kind: "daemon_connected"; version: string; app_version?: string }
  | { kind: "daemon_disconnected" }
  | { kind: "daemon_error"; message: string }
  | { kind: "daemon_outdated"; message: string }
  /** Notification or tray click: show this session. */
  | { kind: "activate_session"; id: SessionId };

/** Desktop-app preferences (src-tauri/src/settings.rs). */
export interface AppSettings {
  notifications: boolean;
  notify_waiting: boolean;
  notify_finished: boolean;
  notify_crashed: boolean;
  close_to_tray: boolean;
  tray_hint_shown: boolean;
  /** Opens files from the files panel, e.g. "code -g"; `{file}` marks the path. Empty: default app. */
  editor: string;
  /** Agents whose usage is not shown in the sidebar (all shown by default). */
  usage_hidden: AgentKind[];
  /** The window is drawn with the graphics card, else by the processor (from the next start). */
  gpu: boolean;
}

/** The shell that shell sessions start: `chosen`, else `login` (the login shell). */
export interface ShellSetting {
  chosen: string | null;
  login: string;
  /** The shells installed here (`/etc/shells`). */
  available: string[];
}

/** Same result as `Profile::launch_spec` in crates/protocol. */
export function profileSpec(p: Profile, cwd: string, extraArgs: string[] = []): LaunchSpec {
  const spec: LaunchSpec = { agent: p.agent, cwd, profile: p.name, env: { ...(p.env ?? {}) }, args: [] };
  if (p.agent === "custom") spec.command = [...(p.command ?? [])];
  else if (p.model?.trim()) spec.args!.push("--model", p.model.trim());
  spec.args!.push(...(p.args ?? []), ...extraArgs);
  return spec;
}

export const AGENT_LABEL: Record<AgentKind, string> = {
  claude: "Claude",
  agy: "agy",
  custom: "Shell",
};

/** Tokens of one agent over a period (crates/protocol TokenCounts). */
export interface TokenCounts {
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
}

export interface LimitWindow {
  used_percent: number;
  resets_at_ms: number | null;
}

export interface PlanLimits {
  five_hour: LimitWindow | null;
  seven_day: LimitWindow | null;
  /** False: the agent's own cached copy, possibly old. */
  live: boolean;
}

export interface AgentUsage {
  agent: AgentKind;
  today: TokenCounts;
  week: TokenCounts;
  limits: PlanLimits | null;
  note: string | null;
}

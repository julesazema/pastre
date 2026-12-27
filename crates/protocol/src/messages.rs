use serde::{Deserialize, Serialize};
use crate::github::{GhAction, GhAvatar, GhDates, GhFile, GhIssueDetail, GhJob, GhPageData, GhPullDetail, GhRepo, GitHubPage};
use std::{collections::BTreeMap, fmt, path::PathBuf, str::FromStr};
use uuid::Uuid;

/// Bump on any incompatible change to messages or framing.
pub const PROTOCOL_VERSION: u32 = 5;

pub type SessionId = Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Claude,
    Agy,
    /// Any other command (defaults to the user's shell).
    Custom,
}

impl AgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Agy => "agy",
            Self::Custom => "custom",
        }
    }
}

impl fmt::Display for AgentKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AgentKind {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "claude" => Ok(Self::Claude),
            "agy" => Ok(Self::Agy),
            "custom" | "shell" => Ok(Self::Custom),
            other => Err(format!("unknown agent '{other}' (expected claude, agy or shell)")),
        }
    }
}

/// Everything needed to start a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LaunchSpec {
    pub agent: AgentKind,
    #[serde(default)]
    pub name: Option<String>,
    pub cwd: PathBuf,
    /// Custom agent only: full argv. Empty means the user's `$SHELL`.
    #[serde(default)]
    pub command: Vec<String>,
    /// Extra arguments appended to the agent's command line.
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Agent conversation to resume (claude `--resume`, agy `--conversation`).
    #[serde(default)]
    pub resume: Option<String>,
    /// Profile this spec was built from (informational).
    #[serde(default)]
    pub profile: Option<String>,
    /// Start in a new git worktree of the repository containing `cwd`. Recorded
    /// specs have this cleared and `cwd` pointing into the worktree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeSpec>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
}

fn default_cols() -> u16 {
    120
}
fn default_rows() -> u16 {
    40
}

impl LaunchSpec {
    pub fn new(agent: AgentKind, cwd: impl Into<PathBuf>) -> Self {
        Self {
            agent,
            name: None,
            cwd: cwd.into(),
            command: Vec::new(),
            args: Vec::new(),
            env: BTreeMap::new(),
            resume: None,
            profile: None,
            worktree: None,
            cols: default_cols(),
            rows: default_rows(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeSpec {
    /// Branch to check out; created from `base` unless it already exists.
    pub branch: String,
    /// Starting point of a new branch. Default: the branch checked out at `cwd`.
    #[serde(default)]
    pub base: Option<String>,
    /// Read from GitHub first. A worktree that has the branch already is used again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<WorktreeFrom>,
}

/// What a new worktree takes from GitHub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorktreeFrom {
    /// The branch starts from `base` as it is there.
    Base,
    /// Pull request `number`, to work on: its own branch. `fork`: the branch is another
    /// repository's, `WorktreeSpec::branch` is a local one that holds it.
    Pull { number: u32, fork: bool },
    /// Pull request `number`, to read: a local branch holds a copy of it.
    Review { number: u32 },
}

/// The pull request a worktree was made from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreePull {
    pub number: u32,
    /// Only to read it: the branch is a copy.
    pub review: bool,
    /// Its last commit when it was read.
    pub head: String,
}

/// The git repository around a folder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RepoInfo {
    /// Main working tree of the repository.
    pub root: PathBuf,
    /// Working tree (checkout) containing the folder.
    pub toplevel: PathBuf,
    /// Branch checked out there, if any.
    pub head: Option<String>,
    /// Local branches, most recently committed first.
    pub branches: Vec<String>,
    /// The remote's web page (`origin`, else the first remote), when its URL
    /// names a web host: `git@github.com:me/app.git` → `https://github.com/me/app`.
    #[serde(default)]
    pub web_url: Option<String>,
}

/// A worktree Pastre created, with its current state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorktreeInfo {
    pub path: PathBuf,
    /// Main working tree of its repository.
    pub repo: PathBuf,
    pub branch: String,
    /// Branch it was created from, the default merge target.
    pub base: String,
    pub created_at_ms: u64,
    /// The folder still exists.
    pub exists: bool,
    /// Uncommitted changes (modified, staged and untracked files).
    pub changes: u32,
    /// Commits on `branch` that `base` doesn't have.
    pub ahead: u32,
    /// Commits on `base` that `branch` doesn't have.
    pub behind: u32,
    /// Commits that are nowhere else: not in `base`, nor on a remote.
    #[serde(default)]
    pub unsaved: Option<u32>,
    #[serde(default)]
    pub pull: Option<WorktreePull>,
    /// Running sessions inside the worktree.
    pub sessions: Vec<SessionId>,
    /// Why the counts above could not be read.
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum WorktreeAction {
    /// Merge the branch into its base. With `commit_message`, uncommitted changes are
    /// committed first; with `delete`, the worktree and branch are removed afterwards.
    Merge {
        #[serde(default)]
        commit_message: Option<String>,
        #[serde(default)]
        delete: bool,
    },
    /// Remove the worktree and its branch. Without `force`, refused when work would be lost.
    Delete {
        #[serde(default)]
        force: bool,
    },
    /// Stop tracking it; nothing on disk changes.
    Forget,
    /// Brings a pull request under review to its last commit (also under a running session).
    Refresh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    /// Process started, agent not ready yet.
    Starting,
    /// Agent is producing output / running a turn.
    Working,
    /// Agent is blocked on the user (permission prompt, question).
    Waiting,
    /// Agent is at its prompt.
    Idle,
    Exited,
}

impl SessionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Idle => "idle",
            Self::Exited => "exited",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: SessionId,
    pub name: String,
    pub agent: AgentKind,
    pub cwd: PathBuf,
    pub argv: Vec<String>,
    pub pid: Option<u32>,
    pub status: SessionStatus,
    /// Something happened the user has not looked at yet (turn finished, prompt waiting).
    pub attention: bool,
    /// Human-readable detail for the status, e.g. the permission prompt text.
    pub detail: Option<String>,
    pub exit_code: Option<i32>,
    /// The agent's own conversation id, used to resume it later.
    pub agent_session_id: Option<String>,
    pub created_at_ms: u64,
    pub status_changed_at_ms: u64,
    pub cols: u16,
    pub rows: u16,
    /// How the session was launched, to restart or resume it identically.
    pub spec: LaunchSpec,
    /// The Pastre worktree the session runs in.
    #[serde(default)]
    pub worktree: Option<SessionWorktree>,
    /// Project the session belongs to: its git repository's main folder, else its folder.
    #[serde(default)]
    pub project: Option<PathBuf>,
    /// What the agent is doing right now, e.g. `Bash: npm test` (from hooks).
    #[serde(default)]
    pub activity: Option<String>,
    /// The user's latest prompt (first line, shortened).
    #[serde(default)]
    pub last_prompt: Option<String>,
    /// When the current turn started.
    #[serde(default)]
    pub turn_started_ms: Option<u64>,
    /// How long the last finished turn took.
    #[serde(default)]
    pub last_turn_ms: Option<u64>,
    /// Was still running when the daemon stopped (restart, reboot): brought back
    /// exited, to be resumed.
    #[serde(default)]
    pub interrupted: bool,
    /// Files the agent wrote (from its hooks), most recent first, at most `TOUCHED_MAX`.
    #[serde(default)]
    pub touched_files: Vec<PathBuf>,
    /// The exited session this one restarted (`Request::Restart`): clients show it
    /// in that session's place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restarted_from: Option<SessionId>,
    /// The start of the agent's last answer, as plain text (claude: from its transcript).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reply: Option<String>,
    /// TCP ports the session's programs listen on (a dev server…), to preview them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<u16>,
}

/// Files kept in `SessionInfo::touched_files`.
pub const TOUCHED_MAX: usize = 200;

/// One entry of a folder listing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DirEntry {
    pub name: String,
    /// A folder (or a link to one).
    pub dir: bool,
    /// Matched by `.gitignore` (shown dimmed, never listed unless opened).
    #[serde(default)]
    pub ignored: bool,
}

/// A file with uncommitted changes, from `git status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileChange {
    pub path: PathBuf,
    /// git's two-letter code (index, worktree): ` M`, `A `, `??`, `D `, `R `…
    pub status: String,
}

/// One line of a session's activity log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryEvent {
    pub at_ms: u64,
    pub kind: HistoryKind,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryKind {
    Start,
    Prompt,
    Tool,
    Waiting,
    Done,
    Exit,
}

/// An agent conversation found on this computer, that a session can resume.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Conversation {
    pub agent: AgentKind,
    /// Id to resume (claude `--resume`, agy `--conversation`).
    pub id: String,
    /// Folder it ran in.
    pub cwd: PathBuf,
    /// The agent's title for it, else the first prompt.
    pub title: String,
    pub last_active_ms: u64,
    /// Git branch it was on, when known.
    pub branch: Option<String>,
    /// Written to in the last two minutes: probably still open somewhere.
    pub recently_active: bool,
    /// The Pastre session already running it.
    pub open_in: Option<SessionId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionWorktree {
    pub path: PathBuf,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull: Option<WorktreePull>,
}

/// A saved way to start an agent. Stored by the daemon in `profiles.toml`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Profile {
    pub name: String,
    pub agent: AgentKind,
    /// Passed as `--model` (claude and agy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// Custom agent only: the command to run (empty: the user's shell).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub command: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

impl Profile {
    pub fn new(name: impl Into<String>, agent: AgentKind) -> Self {
        Self { name: name.into(), agent, model: None, args: Vec::new(), command: Vec::new(), env: BTreeMap::new() }
    }

    /// Built-in profiles, used until the user saves their own.
    pub fn defaults() -> Vec<Profile> {
        vec![
            Profile::new("Claude", AgentKind::Claude),
            Profile::new("agy", AgentKind::Agy),
            Profile::new("Shell", AgentKind::Custom),
        ]
    }

    /// The launch spec for this profile in `cwd`; `extra_args` are appended.
    pub fn launch_spec(&self, cwd: impl Into<PathBuf>, extra_args: &[String]) -> LaunchSpec {
        let mut spec = LaunchSpec::new(self.agent, cwd);
        spec.profile = Some(self.name.clone());
        spec.env = self.env.clone();
        if self.agent == AgentKind::Custom {
            spec.command = self.command.clone();
        } else if let Some(model) = self.model.as_deref().filter(|m| !m.trim().is_empty()) {
            spec.args.extend(["--model".to_string(), model.trim().to_string()]);
        }
        spec.args.extend(self.args.iter().cloned());
        spec.args.extend(extra_args.iter().cloned());
        spec
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecentDir {
    pub path: PathBuf,
    pub last_used_ms: u64,
    pub uses: u32,
}

/// A folder the agent keeps for a session besides its own (claude's scratchpad…).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionFolder {
    pub label: String,
    /// What it holds, in a few words.
    pub hint: String,
    pub path: PathBuf,
}

/// How this copy of Pastre was installed, which decides how it is updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallKind {
    Appimage,
    Deb,
    /// Arch: the pastre-bin package (made from the .deb).
    Aur,
    /// A development build: never updated.
    Dev,
}

/// What the desktop app tells the daemon about itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Installation {
    pub kind: InstallKind,
    /// The AppImage file, which an update replaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appimage: Option<PathBuf>,
    pub app_version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Release {
    pub version: String,
    /// What's new, as the release notes say it: a headline, then Markdown bullets
    /// (`- **Title**: what it does`), then `### Fixed`… (see releaseNotes.ts).
    #[serde(default)]
    pub notes: String,
    /// When it was published (RFC 3339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Downloading { percent: u8 },
    /// `available` is downloaded and its signature checked: it installs in seconds.
    Ready,
    Installing,
    /// Installed: the app and the daemon restart into it.
    Installed,
    Failed { message: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateState {
    /// The installed version (the app's, else the daemon's).
    pub current: String,
    /// Unknown until a desktop app said how it was installed.
    #[serde(default)]
    pub kind: Option<InstallKind>,
    /// A newer release, if any.
    #[serde(default)]
    pub available: Option<Release>,
    pub phase: UpdatePhase,
    /// Look for new versions (when the app opens, then every hour).
    pub check: bool,
    /// Download them in the background and install at the app's next launch.
    pub auto: bool,
    /// The last version installed by an update, for "What's new".
    #[serde(default)]
    pub last_installed: Option<Release>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum UpdateAction {
    Status,
    /// Look for a new version now.
    Check,
    /// Install the available version now (downloading it first if needed).
    Install,
    Settings {
        #[serde(default)]
        check: Option<bool>,
        #[serde(default)]
        auto: Option<bool>,
    },
    /// The desktop app, on connecting: how it was installed.
    Installation { installation: Installation },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
pub enum Request {
    ListSessions,
    Create {
        spec: LaunchSpec,
    },
    /// Start streaming a session's output to this client. The daemon replies,
    /// then sends an `output_reset` event, the scrollback replay, and live output.
    Attach {
        session: SessionId,
        cols: u16,
        rows: u16,
        /// Nudge the program to repaint (resize bounce) after the replay.
        #[serde(default)]
        redraw: bool,
    },
    Detach {
        session: SessionId,
    },
    Resize {
        session: SessionId,
        cols: u16,
        rows: u16,
    },
    Kill {
        session: SessionId,
    },
    /// Start an exited session again (resuming its agent's conversation) and
    /// forget it; the new session has `restarted_from` set. Done once: when several
    /// clients ask, the others get an error.
    Restart {
        session: SessionId,
    },
    /// What runs in a session besides its own process (for a shell: whether it
    /// sits at its prompt), and its process's current folder.
    Running {
        session: SessionId,
    },
    /// Type a message into a session and press Enter: `text`, then each of
    /// `pastes` (already wrapped as pastes), then Enter, each apart so that the
    /// agent doesn't read them as one paste (Enter would then land in the
    /// message instead of sending it). Answers once Enter is sent.
    Submit {
        session: SessionId,
        text: String,
        #[serde(default)]
        pastes: Vec<String>,
    },
    /// Forget an exited session.
    Remove {
        session: SessionId,
    },
    Rename {
        session: SessionId,
        name: String,
    },
    /// The user has seen the session: clear its attention flag.
    Ack {
        session: SessionId,
    },
    /// Agent hook relay (sent by `pastre hook`).
    Hook {
        session: SessionId,
        agent: AgentKind,
        event: String,
        #[serde(default)]
        payload: serde_json::Value,
    },
    ListProfiles,
    /// Replaces all profiles.
    SaveProfiles {
        profiles: Vec<Profile>,
    },
    /// Folders sessions were started in, most recent first.
    RecentDirs,
    /// Stop the daemon. Its sessions are hung up.
    Shutdown,
    /// A page of the GitHub view of the repository around `path` (through `gh`).
    #[serde(rename = "github")]
    GitHub {
        path: PathBuf,
        page: GitHubPage,
    },
    /// Pull request `number` of the repository around `path`, read whole.
    #[serde(rename = "github_pull")]
    GitHubPull {
        path: PathBuf,
        number: u32,
    },
    /// The files pull request `number` changes, with their changes.
    #[serde(rename = "github_diff")]
    GitHubDiff {
        path: PathBuf,
        number: u32,
    },
    /// Issue `number` of the repository around `path`, read whole.
    #[serde(rename = "github_issue")]
    GitHubIssue {
        path: PathBuf,
        number: u32,
    },
    /// Comments, reviews or merges issue or pull request `number`.
    #[serde(rename = "github_act")]
    GitHubAct {
        path: PathBuf,
        number: u32,
        action: GhAction,
    },
    /// Sets (or clears) the dates of a card of a GitHub project board.
    #[serde(rename = "github_set_dates")]
    GitHubSetDates {
        dates: GhDates,
    },
    /// The jobs of a workflow run.
    #[serde(rename = "github_run")]
    GitHubRun {
        path: PathBuf,
        run_id: u64,
    },
    /// Where the log of a failed job says what went wrong.
    #[serde(rename = "github_job_log")]
    GitHubJobLog {
        path: PathBuf,
        job_id: u64,
    },
    /// Runs the failed jobs of a workflow run again.
    #[serde(rename = "github_rerun")]
    GitHubRerun {
        path: PathBuf,
        run_id: u64,
    },
    /// GitHub users' pictures, downloaded once and kept on disk.
    #[serde(rename = "github_avatars")]
    GitHubAvatars {
        avatars: Vec<GhAvatar>,
    },
    /// The folders the agent keeps for `session` besides its own (claude: its
    /// scratchpad, the conversation's temporary files, the project's memory).
    SessionFolders {
        session: SessionId,
    },
    /// Pastre's own updates (the daemon checks, downloads and installs them).
    Update {
        #[serde(flatten)]
        action: UpdateAction,
    },
    /// Query (`enable: None`), install or remove the Pastre hook in agy's global
    /// hooks file, which gives agy sessions precise status.
    AgyHooks {
        #[serde(default)]
        enable: Option<bool>,
    },
    /// The git repository containing `path` (`repo: None` if there is none).
    RepoInfo {
        path: PathBuf,
    },
    /// Worktrees created by Pastre, with their state.
    ListWorktrees,
    /// A session's activity log, oldest first.
    History {
        session: SessionId,
    },
    /// Agent conversations on this computer, most recent first.
    ListConversations {
        #[serde(default)]
        agent: Option<AgentKind>,
        /// Only those started in this folder or below.
        #[serde(default)]
        cwd: Option<PathBuf>,
        #[serde(default)]
        limit: Option<usize>,
    },
    /// Merge, delete or forget a worktree (by path).
    Worktree {
        path: PathBuf,
        #[serde(flatten)]
        action: WorktreeAction,
    },
    /// A folder's entries (without `.git`), folders first.
    ListDir {
        path: PathBuf,
    },
    /// Uncommitted changes of the git repository containing `path`.
    GitChanges {
        path: PathBuf,
    },
    /// Tokens used by each agent installed here, and Claude's plan limits.
    Usage,
    /// Query (`set: None`) or choose the shell that shell sessions start
    /// (`set: Some("")`: the login shell).
    Shell {
        #[serde(default)]
        set: Option<String>,
    },
    /// Remote access (phone, other computers): its state, or a change to it.
    /// Only from this computer's own clients, never over remote access itself.
    Remote {
        #[serde(flatten)]
        action: RemoteAction,
    },
    /// The daemon's web push key (VAPID, public), for `PushManager.subscribe`.
    PushKey,
    /// From a paired device: where to send its notifications (a browser
    /// `PushSubscription` as JSON), or none to stop them.
    PushSubscribe {
        #[serde(default)]
        subscription: Option<String>,
    },
    /// From a paired device: send it a test notification now. Answers once the
    /// push service took it, or with the push service's error.
    PushTest,
    /// An address where this client can open what a session serves on `port`
    /// (listed in `SessionInfo::ports`): `localhost` here, a private HTTPS
    /// address on the tailnet from a paired device.
    Preview {
        port: u16,
    },
    /// Keep a picture sent from a device (a phone's photo), so an agent can read it.
    /// `data` is base64; replies with where it was saved.
    Upload {
        #[serde(default)]
        name: String,
        data: String,
    },
    /// A file's text, for reading it on a phone (at most `FILE_READ_MAX` bytes).
    ReadFile {
        path: PathBuf,
    },
    /// A picture file (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF, SVG), to show it on a
    /// phone: at most `PICTURE_READ_MAX` bytes.
    ReadPicture {
        path: PathBuf,
    },
    /// A PDF file, to show it on a phone: `PDF_PART` bytes at most from `from` on.
    /// Asked again from where the last part ended, until `size` is reached (at most
    /// `PDF_READ_MAX`): terminal output still gets through in between.
    ReadPdf {
        path: PathBuf,
        #[serde(default)]
        from: u64,
    },
    /// A video file, to play it on a phone (only from a paired device): replies with
    /// an address the browser streams it from, part by part, whatever its size.
    OpenVideo {
        path: PathBuf,
    },
    /// The uncommitted changes of one file as a unified diff (against `HEAD`;
    /// an untracked file shows whole).
    GitDiff {
        path: PathBuf,
    },
    /// A claude session's conversation, from claude's transcript. `from: None`
    /// reads its latest part; `from: Some(next)` continues after an earlier reply;
    /// `before: Some(start)` reads the part that ends where an earlier reply started.
    Transcript {
        session: SessionId,
        #[serde(default)]
        from: Option<u64>,
        #[serde(default)]
        before: Option<u64>,
    },
    /// The slash commands a claude session knows besides claude's own: the user's,
    /// the project's and the plugins' commands and skills.
    AgentCommands {
        session: SessionId,
    },
}

/// The most a `ReadFile` reply carries.
pub const FILE_READ_MAX: u64 = 1024 * 1024;
/// The largest picture `ReadPicture` sends (its base64 fits in one frame).
pub const PICTURE_READ_MAX: u64 = 10 * 1024 * 1024;
/// The most one `ReadPdf` reply carries.
pub const PDF_PART: u64 = 1024 * 1024;
/// The largest PDF `ReadPdf` sends.
pub const PDF_READ_MAX: u64 = 50 * 1024 * 1024;

/// One entry of a conversation, as `Request::Transcript` sends it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatItem {
    /// Stable across reads (claude's message id and the part's index).
    pub id: String,
    /// When it was written (RFC 3339), if the transcript says.
    #[serde(default)]
    pub at: Option<String>,
    #[serde(flatten)]
    pub body: ChatBody,
}

/// A question claude asks with its AskUserQuestion tool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatQuestion {
    pub question: String,
    #[serde(default)]
    pub header: String,
    #[serde(default)]
    pub options: Vec<ChatOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

/// A file a tool changed (`path`: from the session's folder when inside it).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatChange {
    pub path: String,
    pub added: u32,
    pub removed: u32,
}

/// How full the conversation is, as of the agent's last answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatContext {
    #[serde(default)]
    pub model: String,
    pub tokens: u64,
    /// How many there were when claude last compacted it because it was full.
    #[serde(default)]
    pub full_at: Option<u64>,
}

/// A slash command (`name` without its `/`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct AgentCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatBody {
    /// What the user typed; `images` pictures came with it.
    User {
        text: String,
        #[serde(default)]
        images: u32,
    },
    /// The agent's answer (Markdown).
    Assistant { text: String },
    /// A tool the agent used. `summary`: `Bash: npm test`; `detail`: the command,
    /// or the change as `-`/`+` lines when `diff` is set.
    Tool {
        tool_id: String,
        name: String,
        summary: String,
        #[serde(default)]
        detail: Option<String>,
        #[serde(default)]
        diff: bool,
        /// What it is for, in the agent's words (Bash's description).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// What it asks the user, for AskUserQuestion.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        questions: Vec<ChatQuestion>,
    },
    /// What a tool returned (cut when long).
    ToolResult {
        tool_id: String,
        text: String,
        #[serde(default)]
        error: bool,
        /// The user's answers, by question.
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        answers: BTreeMap<String, String>,
        /// The files it changed.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        changes: Vec<ChatChange>,
    },
    /// Written while the agent works: it reads it later (then a `User` entry comes).
    Queued { text: String },
    /// No longer waiting: read by the agent, or taken back (`None`: all of them).
    Unqueued { text: Option<String> },
    /// Something that happened to the conversation (interrupted, compacted…).
    Notice { text: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum RemoteAction {
    Status,
    /// Listen for remote clients, on `127.0.0.1` (Tailscale publishes it on the
    /// tailnet). `port: None` keeps the last one, or the default.
    Enable {
        #[serde(default)]
        port: Option<u16>,
    },
    Disable,
    /// A one-time code for a new device (replaces any earlier one).
    Pair,
    /// Forget a device: its token stops working and its connections close.
    Revoke { device: String },
    /// Have Tailscale publish remote access on the tailnet (`tailscale serve`, HTTPS).
    Publish,
    /// Stop publishing it (other `tailscale serve` settings are kept).
    Unpublish,
}

/// Remote access, as the desktop app shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RemoteStatus {
    pub enabled: bool,
    /// The port it listens on (or will, once enabled).
    pub port: u16,
    /// Why it is not listening although enabled (port taken…).
    #[serde(default)]
    pub error: Option<String>,
    pub devices: Vec<RemoteDevice>,
    /// The current pairing code, until it is used or expires.
    #[serde(default)]
    pub pairing: Option<PairingCode>,
    #[serde(default)]
    pub tailscale: TailscaleInfo,
}

/// Tailscale on this computer, as remote access needs it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TailscaleInfo {
    pub installed: bool,
    /// Connected to its tailnet.
    pub running: bool,
    /// This computer's name on the tailnet (`laptop.tail1234.ts.net`).
    #[serde(default)]
    pub dns_name: Option<String>,
    /// HTTPS certificates are on for the tailnet (needed by `tailscale serve`).
    pub https: bool,
    /// Where `tailscale serve` publishes remote access, once it does.
    #[serde(default)]
    pub url: Option<String>,
    /// Why publishing failed, the last time.
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RemoteDevice {
    pub id: String,
    pub name: String,
    pub paired_ms: u64,
    #[serde(default)]
    pub last_seen_ms: Option<u64>,
    /// Connections open right now.
    #[serde(default)]
    pub connections: u32,
    /// It gets notifications (web push).
    #[serde(default)]
    pub push: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PairingCode {
    pub code: String,
    pub expires_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMsg {
    Hello { protocol: u32, client: String },
    Request { id: u64, request: Request },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Reply {
    Ok,
    Update { state: UpdateState },
    Folders { folders: Vec<SessionFolder> },
    #[serde(rename = "github")]
    GitHub { repo: GhRepo, data: GhPageData },
    #[serde(rename = "github_pull")]
    GitHubPull { pull: GhPullDetail },
    /// `more`: the pull request changes more files than these.
    #[serde(rename = "github_diff")]
    GitHubDiff { files: Vec<GhFile>, more: bool },
    #[serde(rename = "github_run")]
    GitHubRun { jobs: Vec<GhJob> },
    /// Its last lines up to the error; empty when GitHub has no log (it keeps them 90 days).
    #[serde(rename = "github_job_log")]
    GitHubJobLog { log: String },
    #[serde(rename = "github_issue")]
    GitHubIssue { issue: GhIssueDetail },
    /// `data:` URLs by login; none for a picture that could not be read.
    #[serde(rename = "github_avatars")]
    GitHubAvatars { images: std::collections::BTreeMap<String, String> },
    Sessions { sessions: Vec<SessionInfo> },
    Session { session: SessionInfo },
    Profiles { profiles: Vec<Profile> },
    Dirs { dirs: Vec<RecentDir> },
    Integration { installed: bool, path: PathBuf },
    Repo { repo: Option<RepoInfo> },
    Worktrees { worktrees: Vec<WorktreeInfo> },
    History { events: Vec<HistoryEvent> },
    Conversations { conversations: Vec<Conversation> },
    /// Result of a worktree action: its new state, `None` once deleted or forgotten.
    Worktree { worktree: Option<WorktreeInfo>, message: String },
    /// `truncated`: the folder has more entries than were sent.
    Dir { entries: Vec<DirEntry>, truncated: bool },
    /// `root: None` outside a git repository.
    GitChanges { root: Option<PathBuf>, changes: Vec<FileChange> },
    Usage { agents: Vec<AgentUsage> },
    /// `chosen: None`: shell sessions start `login`, the login shell.
    /// `available`: the shells installed here (`/etc/shells`).
    Shell { chosen: Option<String>, login: String, available: Vec<String> },
    Remote { remote: RemoteStatus },
    /// Base64url, uncompressed P-256 point.
    PushKey { key: String },
    Uploaded { path: PathBuf },
    /// `program`: the name of what runs besides the session's own process, if anything.
    Running { program: Option<String>, cwd: Option<PathBuf> },
    /// Open `url` in a browser (from a device: valid once, for a couple of minutes).
    Preview { url: String },
    /// `text: None`: not text (binary). `truncated`: only the first `FILE_READ_MAX` bytes.
    File { text: Option<String>, size: u64, truncated: bool },
    Diff { diff: String, truncated: bool },
    /// `data`: the file's bytes in base64; `mime`: `image/png`…
    Picture { mime: String, data: String, size: u64 },
    /// `data`: this part's bytes in base64; `size`: the whole file's.
    Pdf { data: String, size: u64 },
    /// `url`: a path on the server the device is connected to, for that device's
    /// player; it stops working some hours after its last use.
    Video { url: String, size: u64 },
    /// `reset`: replace what you have (first read, or the transcript changed);
    /// else `items` follow the earlier ones. `next`: pass it as `from` to continue.
    /// `earlier`: older entries were left out. `conversation`: claude's id, `None`
    /// until claude has written its transcript. `start`: pass it as `before` for the
    /// older ones. `context`: `None` when this part doesn't say.
    Transcript {
        conversation: Option<String>,
        items: Vec<ChatItem>,
        next: u64,
        reset: bool,
        earlier: bool,
        #[serde(default)]
        start: u64,
        #[serde(default)]
        context: Option<ChatContext>,
    },
    AgentCommands { commands: Vec<AgentCommand> },
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    /// A session was created or changed (upsert).
    SessionUpdated { session: SessionInfo },
    SessionRemoved { id: SessionId },
    /// Full session list; replaces the client's view (sent after the client fell behind).
    Sessions { sessions: Vec<SessionInfo> },
    /// Clear the terminal for this session: a full replay follows.
    OutputReset { session: SessionId },
    /// Pastre's update state changed.
    Update { state: UpdateState },
    /// An event this client is too old to know.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    Welcome { protocol: u32, daemon_version: String },
    Response { id: u64, result: Reply },
    Event { event: Event },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn web_client_speaks_this_protocol_version() {
        // The browser client (remote access) says hello with its own copy of the version.
        let ts = include_str!("../../../apps/desktop/src/protocol.ts");
        assert!(
            ts.contains(&format!("export const PROTOCOL_VERSION = {PROTOCOL_VERSION};")),
            "update PROTOCOL_VERSION in apps/desktop/src/protocol.ts"
        );
    }

    #[test]
    fn request_wire_shape_is_stable() {
        let id = Uuid::nil();
        let msg = ClientMsg::Request { id: 7, request: Request::Kill { session: id } };
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            json!({"type":"request","id":7,"request":{"method":"kill","params":{"session":id}}})
        );
        let list = ClientMsg::Request { id: 1, request: Request::ListSessions };
        assert_eq!(
            serde_json::to_value(&list).unwrap(),
            json!({"type":"request","id":1,"request":{"method":"list_sessions"}})
        );
    }

    #[test]
    fn worktree_request_shape() {
        let req = Request::Worktree {
            path: "/w".into(),
            action: WorktreeAction::Merge { commit_message: None, delete: true },
        };
        let value = serde_json::to_value(&req).unwrap();
        assert_eq!(
            value,
            json!({"method":"worktree","params":{"path":"/w","action":"merge","commit_message":null,"delete":true}})
        );
        assert_eq!(serde_json::from_value::<Request>(value).unwrap(), req);
        let forget: Request =
            serde_json::from_value(json!({"method":"worktree","params":{"path":"/w","action":"forget"}})).unwrap();
        assert_eq!(forget, Request::Worktree { path: "/w".into(), action: WorktreeAction::Forget });
    }

    #[test]
    fn launch_spec_defaults() {
        let spec: LaunchSpec = serde_json::from_value(json!({"agent":"agy","cwd":"/tmp"})).unwrap();
        assert_eq!(spec, LaunchSpec::new(AgentKind::Agy, "/tmp"));
    }

    #[test]
    fn profile_builds_launch_spec() {
        let mut p = Profile::new("Opus plan", AgentKind::Claude);
        p.model = Some("opus".into());
        p.args = vec!["--permission-mode".into(), "plan".into()];
        p.env.insert("FOO".into(), "1".into());
        let spec = p.launch_spec("/w", &["--verbose".into()]);
        assert_eq!(spec.args, ["--model", "opus", "--permission-mode", "plan", "--verbose"]);
        assert_eq!(spec.env["FOO"], "1");
        assert_eq!(spec.profile.as_deref(), Some("Opus plan"));

        let mut shell = Profile::new("htop", AgentKind::Custom);
        shell.command = vec!["htop".into()];
        shell.model = Some("ignored".into());
        let spec = shell.launch_spec("/w", &[]);
        assert_eq!(spec.command, ["htop"]);
        assert!(spec.args.is_empty());
    }

    #[test]
    fn agent_kind_parses_shell_alias() {
        assert_eq!("shell".parse::<AgentKind>().unwrap(), AgentKind::Custom);
        assert!("nope".parse::<AgentKind>().is_err());
    }
}

/// Tokens of one agent over a period, as its own logs count them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenCounts {
    /// Input not read from the prompt cache.
    pub input: u64,
    pub output: u64,
    /// Input written to the prompt cache.
    pub cache_write: u64,
    /// Input read from the prompt cache.
    pub cache_read: u64,
}

impl TokenCounts {
    pub fn total(&self) -> u64 {
        self.input + self.output + self.cache_write + self.cache_read
    }

    pub fn add(&mut self, other: &TokenCounts) {
        self.input += other.input;
        self.output += other.output;
        self.cache_write += other.cache_write;
        self.cache_read += other.cache_read;
    }
}

/// One of a subscription's usage windows (Claude: 5 hours, 7 days).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LimitWindow {
    /// 0 to 100.
    pub used_percent: f64,
    pub resets_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanLimits {
    pub five_hour: Option<LimitWindow>,
    pub seven_day: Option<LimitWindow>,
    /// Fresh from the provider; false: the agent's own cached copy (it may be old).
    pub live: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentUsage {
    pub agent: AgentKind,
    /// Since local midnight.
    pub today: TokenCounts,
    /// The last 7 × 24 hours.
    pub week: TokenCounts,
    #[serde(default)]
    pub limits: Option<PlanLimits>,
    /// Why something is missing (e.g. limits unavailable).
    #[serde(default)]
    pub note: Option<String>,
}

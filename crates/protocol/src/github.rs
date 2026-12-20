//! A project's GitHub repository, as the GitHub view shows it (`Request::GitHub`).
//! The daemon asks GitHub through the user's `gh` command, signed in already.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A page of the GitHub view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitHubPage {
    Pulls,
    Issues,
    Roadmap,
    Actions,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhRepo {
    /// `owner/name`.
    pub name: String,
    pub url: String,
    /// `PUBLIC`, `PRIVATE` or `INTERNAL`.
    pub visibility: String,
    pub default_branch: Option<String>,
    /// Who `gh` is signed in as.
    pub viewer: String,
}

/// One page's content.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "page", rename_all = "snake_case")]
pub enum GhPageData {
    Pulls {
        pulls: Vec<GhPull>,
        /// Open pull requests, when there are more than listed.
        total: u32,
    },
    Issues {
        issues: Vec<GhIssue>,
        total: u32,
    },
    Roadmap {
        milestones: Vec<GhMilestone>,
        /// The repository's open GitHub projects, most recently updated first.
        projects: Vec<GhProject>,
        /// Why projects could not be read (`gh` lacks the `read:project` scope…).
        projects_error: Option<String>,
    },
    Actions {
        runs: Vec<GhRun>,
        releases: Vec<GhRelease>,
        /// Commits on the local default branch since the latest release's tag.
        unreleased: Option<GhUnreleased>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GhChecks {
    Passing,
    Failing,
    Pending,
    /// No checks ran.
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GhReview {
    Approved,
    ChangesRequested,
    Required,
    /// No review rule and no review yet.
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhPull {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub author: String,
    /// Avatar addresses by login (the author's, the reviewers'): `Request::GitHubAvatars` fetches them.
    #[serde(default)]
    pub avatars: BTreeMap<String, String>,
    pub draft: bool,
    /// Its branch, and the one it goes into.
    pub branch: String,
    pub base: String,
    /// Its branch is in another repository.
    #[serde(default)]
    pub fork: bool,
    pub updated_at: String,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files: u32,
    pub comments: u32,
    pub checks: GhChecks,
    /// Checks that failed (or errored, timed out…).
    pub failed_checks: Vec<GhCheck>,
    pub pending_checks: u32,
    pub passed_checks: u32,
    pub review: GhReview,
    /// The signed-in user is asked to review it.
    pub review_requested: bool,
    /// Who reviewed, with their latest verdict (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`).
    pub reviews: Vec<GhReviewer>,
    /// Review comments not marked resolved, the first comment of each thread.
    pub open_threads: Vec<GhThread>,
    /// When its unread GitHub notification last moved (none: nothing unread, or an older daemon).
    #[serde(default)]
    pub unread_since: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhCheck {
    pub name: String,
    /// `FAILURE`, `TIMED_OUT`, `ERROR`…
    pub conclusion: String,
    pub url: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhReviewer {
    pub login: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhThread {
    pub path: String,
    pub line: Option<u32>,
    pub author: String,
    pub body: String,
}

/// One pull request read whole (`Request::GitHubPull`): what its GitHub page shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhPullDetail {
    pub number: u32,
    pub title: String,
    pub url: String,
    /// OPEN, CLOSED or MERGED.
    pub state: String,
    pub draft: bool,
    pub author: String,
    pub created_at: String,
    /// Markdown, cut past a few thousand characters.
    pub body: String,
    pub branch: String,
    pub base: String,
    /// Its branch is in another repository.
    #[serde(default)]
    pub fork: bool,
    /// The commit at its tip (empty from an older daemon): its changes are read again when it moves.
    #[serde(default)]
    pub head: String,
    pub commits: u32,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files: u32,
    pub labels: Vec<GhLabel>,
    pub assignees: Vec<String>,
    /// MERGEABLE, CONFLICTING or UNKNOWN.
    pub mergeable: String,
    pub review: GhReview,
    pub reviews: Vec<GhReviewer>,
    pub review_requests: Vec<String>,
    /// Every check of the last commit.
    pub checks: Vec<GhCheckRow>,
    /// Comments, reviews and commits, oldest first.
    pub timeline: Vec<GhEvent>,
    /// Events past the ones read.
    pub more_events: u32,
    /// Review comments on lines, by thread (resolved ones too).
    pub threads: Vec<GhReviewThread>,
    /// Written by the signed-in user, who may not review it.
    #[serde(default)]
    pub mine: bool,
    /// How it can be merged (none: the signed-in user may not, or an older daemon).
    #[serde(default)]
    pub merge: Option<GhMerge>,
    /// Avatar addresses by login, for everyone it names.
    #[serde(default)]
    pub avatars: BTreeMap<String, String>,
}

/// A GitHub user's picture to show (`Request::GitHubAvatars`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhAvatar {
    pub login: String,
    /// On avatars.githubusercontent.com: the daemon fetches nothing else.
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhCheckRow {
    pub name: String,
    /// passed, failed, pending or skipped.
    pub state: String,
    pub url: Option<String>,
    pub title: Option<String>,
    /// The GitHub Actions workflow it is a job of (none: another service, or an older daemon).
    #[serde(default)]
    pub workflow: Option<String>,
    /// The workflow run it is part of: `Request::GitHubRerun` runs its failed jobs again.
    #[serde(default)]
    pub run_id: Option<u64>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub completed_at: Option<String>,
}

/// An entry of a pull request's conversation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GhEvent {
    Comment { author: String, at: String, body: String, url: Option<String> },
    /// `state`: APPROVED, CHANGES_REQUESTED, COMMENTED or DISMISSED.
    Review { author: String, at: String, body: String, state: String, url: Option<String> },
    Commit { author: String, at: String, hash: String, subject: String },
    /// Another issue or pull request named this one.
    Reference { author: String, at: String, pull: bool, number: u32, title: String, url: String, state: String },
    /// Closed (`closed`, `closed as not planned`) or `reopened`.
    State { author: String, at: String, state: String },
}

/// One issue read whole (`Request::GitHubIssue`): what its GitHub page shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhIssueDetail {
    pub number: u32,
    pub title: String,
    pub url: String,
    /// OPEN or CLOSED.
    pub state: String,
    /// COMPLETED, NOT_PLANNED, REOPENED.
    pub state_reason: Option<String>,
    pub author: String,
    pub created_at: String,
    /// Markdown, cut past a few thousand characters.
    pub body: String,
    pub labels: Vec<GhLabel>,
    pub assignees: Vec<String>,
    pub milestone: Option<String>,
    /// Pull requests that close it once merged.
    pub pulls: Vec<GhItem>,
    /// Comments, mentions elsewhere, closings, oldest first.
    pub timeline: Vec<GhEvent>,
    pub more_events: u32,
    /// Avatar addresses by login, for everyone it names.
    pub avatars: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhReviewThread {
    /// Its GitHub id, to answer it (empty from an older daemon).
    #[serde(default)]
    pub id: String,
    /// What the signed-in user may do: answer it, mark it resolved (or open again).
    #[serde(default)]
    pub can_reply: bool,
    #[serde(default)]
    pub can_resolve: bool,
    pub path: String,
    pub line: Option<u32>,
    /// `line` is in the file as it was (on a removed line), not as it becomes.
    #[serde(default)]
    pub old_side: bool,
    pub resolved: bool,
    pub outdated: bool,
    pub comments: Vec<GhComment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhMerge {
    /// The ways the repository allows, the user's usual one first.
    pub methods: Vec<GhMergeMethod>,
    /// GitHub's word on it: `CLEAN`, `UNSTABLE` (checks failing), `BLOCKED` (a rule not met), `BEHIND`,
    /// `DIRTY` (conflicts), `DRAFT`, `HAS_HOOKS`, `UNKNOWN`.
    pub state: String,
    /// GitHub deletes the branch once merged.
    pub deletes_branch: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GhMergeMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GhVerdict {
    Approve,
    RequestChanges,
}

/// Something done on an issue or a pull request (`Request::GitHubAct`), as the signed-in user.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum GhAction {
    Comment { body: String },
    /// Answers a thread of comments on the code (`GhReviewThread::id`).
    Reply { thread: String, body: String },
    Resolve { thread: String, resolved: bool },
    Review { verdict: GhVerdict, body: String },
    /// Merges the pull request as it was read: refused when its branch is no longer at `head`.
    Merge { method: GhMergeMethod, head: String },
}

/// A file a pull request changes (`Request::GitHubDiff`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhFile {
    pub path: String,
    /// Its path before, when renamed or copied.
    pub from: Option<String>,
    /// `added`, `removed`, `modified`, `renamed`, `copied`, `changed`.
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    /// Its hunks (`@@ …`), without git's headers. None: GitHub sent none (a binary file, a change
    /// too large, a plain rename), or the pull request's other files took all the room.
    pub patch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhComment {
    pub author: String,
    pub at: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhIssue {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub body: String,
    pub author: String,
    pub created_at: String,
    pub updated_at: String,
    pub comments: u32,
    pub labels: Vec<GhLabel>,
    pub milestone: Option<String>,
    /// The milestone's due date and number, to put issues in the project's order.
    #[serde(default)]
    pub milestone_due_on: Option<String>,
    #[serde(default)]
    pub milestone_number: Option<u32>,
    pub assignees: Vec<String>,
    /// Its own start and target dates (an organization's issue fields), `YYYY-MM-DD`.
    #[serde(default)]
    pub start: Option<String>,
    #[serde(default)]
    pub end: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhLabel {
    pub name: String,
    /// Hex, without `#`.
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhMilestone {
    pub title: String,
    pub url: String,
    pub due_on: Option<String>,
    pub open: u32,
    pub closed: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhProject {
    pub title: String,
    pub url: String,
    /// By its Status field's options, in their order; items without a status last.
    pub columns: Vec<GhColumn>,
    /// Avatar addresses of the people its cards are assigned to, by login.
    #[serde(default)]
    pub avatars: BTreeMap<String, String>,
    /// Its id, and the date fields cards are planned with (`Start date`, `Target date`).
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub start_field: Option<GhField>,
    #[serde(default)]
    pub end_field: Option<GhField>,
    /// The date fields of the repository's issues themselves (an organization's), when it has some.
    #[serde(default)]
    pub issue_start_field: Option<GhField>,
    #[serde(default)]
    pub issue_end_field: Option<GhField>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhColumn {
    pub name: String,
    /// GitHub's color name (`GREEN`, `YELLOW`…), if any.
    pub color: Option<String>,
    pub items: Vec<GhItem>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GhItem {
    /// `issue`, `pull` or `draft`.
    pub kind: String,
    pub number: Option<u32>,
    pub title: String,
    pub url: Option<String>,
    /// `OPEN`, `CLOSED`, `MERGED`.
    pub state: Option<String>,
    /// Logins (absent from an older daemon).
    #[serde(default)]
    pub assignees: Vec<String>,
    /// Its id on the board (to change its dates); none outside a board.
    #[serde(default)]
    pub id: Option<String>,
    /// The id of the issue itself, whose own date fields it is planned with when it has them.
    #[serde(default)]
    pub issue_id: Option<String>,
    /// Its milestone's title.
    #[serde(default)]
    pub milestone: Option<String>,
    /// Its start and target dates (`YYYY-MM-DD`): the issue's own when it has them, else the board's.
    #[serde(default)]
    pub start: Option<String>,
    #[serde(default)]
    pub end: Option<String>,
    /// Its iteration (a sprint), when the board has them.
    #[serde(default)]
    pub iteration: Option<GhIteration>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhIteration {
    pub title: String,
    /// `YYYY-MM-DD`.
    pub start: String,
    /// In days.
    pub duration: u32,
}

/// A board's date field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhField {
    pub id: String,
    pub name: String,
}

/// New dates for a card of a board (`Request::GitHubSetDates`): none clears one. With `issue`,
/// the fields are the issue's own (an organization's `Start date`, `Target date`), else the board's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhDates {
    #[serde(default)]
    pub issue: Option<String>,
    pub project: String,
    pub item: String,
    pub start_field: Option<String>,
    pub start: Option<String>,
    pub end_field: Option<String>,
    pub end: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhRun {
    pub id: u64,
    pub workflow: String,
    pub title: String,
    /// The branch or tag it ran on.
    pub branch: Option<String>,
    pub event: String,
    /// `queued`, `in_progress`, `completed`…
    pub status: String,
    /// When completed: `success`, `failure`, `cancelled`, `skipped`…
    pub conclusion: Option<String>,
    pub url: String,
    pub started_at: String,
    pub duration_secs: Option<u64>,
    /// The pull request it checks, when GitHub says so (not from a fork).
    #[serde(default)]
    pub pull: Option<u32>,
}

/// A job of a workflow run (`Request::GitHubRun`), shown as a pull request's checks are.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhJob {
    /// For its log (`Request::GitHubJobLog`).
    pub id: u64,
    /// `title`: the step that failed, or the one running.
    #[serde(flatten)]
    pub check: GhCheckRow,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhRelease {
    pub name: String,
    pub tag: String,
    pub url: String,
    pub latest: bool,
    pub draft: bool,
    pub prerelease: bool,
    pub published_at: Option<String>,
    /// In Markdown (empty from an older daemon).
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhUnreleased {
    /// The tag compared with.
    pub tag: String,
    pub branch: String,
    /// Newest first, at most 30.
    pub commits: Vec<GhCommit>,
    /// More commits than listed.
    pub more: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GhCommit {
    pub hash: String,
    pub subject: String,
    /// Not on the remote's branch yet.
    pub unpushed: bool,
}

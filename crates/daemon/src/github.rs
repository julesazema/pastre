//! The GitHub view of a project: its pull requests, issues, roadmap (milestones,
//! GitHub projects), workflow runs and releases. Asked through the user's `gh`
//! command, which is signed in already: Pastre keeps no token of its own.

use crate::worktrees;
use anyhow::{anyhow, bail, Context, Result};
use pastre_protocol::*;
use serde::{de::DeserializeOwned, Deserialize};
use std::collections::BTreeMap;
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(30);

pub fn page(path: &Path, page: GitHubPage) -> Result<(GhRepo, GhPageData)> {
    let repo = worktrees::repo_info(path)?.ok_or_else(|| anyhow!("{} is not in a git repository", path.display()))?;
    let url = repo.web_url.as_deref().unwrap_or_default();
    let (owner, name) = slug(url).ok_or_else(|| anyhow!("this project's repository is not on GitHub"))?;
    let vars = [("owner", owner), ("name", name)];
    match page {
        GitHubPage::Pulls => {
            // The user's unread notifications, read alongside: none when gh may not read them.
            let inbox = format!("repos/{owner}/{name}/notifications?per_page=100");
            let inbox = std::thread::spawn(move || gh::<Vec<Notification>>(&["api", &inbox]));
            let data: Data<PullsRepo> = graphql(PULLS, &vars)?;
            let unread = inbox.join().ok().and_then(Result::ok).map(unread_pulls).unwrap_or_default();
            let viewer = data.viewer.login.clone();
            let pulls = data.repository.pull_requests.nodes.into_iter().map(|p| {
                let mut pull = p.into_pull(&viewer);
                pull.unread_since = unread.get(&pull.number).cloned();
                pull
            });
            let pulls = pulls.collect();
            let total = data.repository.pull_requests.total_count;
            Ok((data.repository.repo.into_repo(viewer), GhPageData::Pulls { pulls, total }))
        }
        GitHubPage::Issues => {
            let data: Data<IssuesRepo> = with_issue_fields(ISSUES, ISSUES_PLAIN, &vars)?;
            let fields = issue_date_fields(data.repository.issue_fields);
            let issues = data.repository.issues.nodes.into_iter().map(|i| i.into_issue(&fields)).collect();
            let total = data.repository.issues.total_count;
            Ok((data.repository.repo.into_repo(data.viewer.login), GhPageData::Issues { issues, total }))
        }
        GitHubPage::Roadmap => {
            let data: Data<MilestonesRepo> = graphql(MILESTONES, &vars)?;
            let milestones = data.repository.milestones.nodes.into_iter().map(Milestone::into_milestone).collect();
            // Projects need the `read:project` scope, which `gh auth login` does not ask for.
            let (projects, projects_error) = match with_issue_fields::<Data<ProjectsRepo>>(PROJECTS, PROJECTS_PLAIN, &vars) {
                Ok(p) => {
                    let repo = p.repository;
                    let issue_fields = issue_date_fields(repo.issue_fields);
                    let projects =
                        repo.projects_v2.nodes.into_iter().filter(|p| !p.closed).map(|p| p.into_project(&issue_fields));
                    (projects.collect(), None)
                }
                Err(e) if format!("{e:#}").contains("read:project") => (
                    Vec::new(),
                    Some("Pastre may not read GitHub projects yet: run gh auth refresh -s read:project in a terminal.".into()),
                ),
                Err(e) => (Vec::new(), Some(format!("{e:#}"))),
            };
            let repo = data.repository.repo.into_repo(data.viewer.login);
            Ok((repo, GhPageData::Roadmap { milestones, projects, projects_error }))
        }
        GitHubPage::Actions => {
            let runs_path = format!("repos/{owner}/{name}/actions/runs?per_page=20");
            let runs = std::thread::spawn(move || gh::<Runs>(&["api", &runs_path]));
            let data: Data<ReleasesRepo> = graphql(RELEASES, &vars)?;
            let runs = runs.join().map_err(|_| anyhow!("reading the workflow runs failed"))??;
            let releases: Vec<GhRelease> = data.repository.releases.nodes.into_iter().map(Release::into_release).collect();
            let default = data.repository.repo.default_branch_ref.as_ref().map(|b| b.name.clone());
            let tag = releases.iter().find(|r| r.latest).or(releases.first()).map(|r| r.tag.clone());
            let unreleased = match (tag, default) {
                (Some(tag), Some(branch)) => unreleased(&repo.root, &tag, &branch),
                _ => None,
            };
            let runs = runs.workflow_runs.into_iter().map(|r| r.into_run(&format!("{owner}/{name}"))).collect();
            Ok((data.repository.repo.into_repo(data.viewer.login), GhPageData::Actions { runs, releases, unreleased }))
        }
    }
}

/// `owner` and `name` of the GitHub repository around `path`.
fn repository(path: &Path) -> Result<(String, String)> {
    let repo = worktrees::repo_info(path)?.ok_or_else(|| anyhow!("{} is not in a git repository", path.display()))?;
    let (owner, name) = repo
        .web_url
        .as_deref()
        .and_then(slug)
        .ok_or_else(|| anyhow!("this project's repository is not on GitHub"))?;
    Ok((owner.into(), name.into()))
}

/// Runs the failed jobs of workflow run `id` again (and those that depend on them).
pub fn rerun(path: &Path, id: u64) -> Result<()> {
    let (owner, name) = repository(path)?;
    let path = format!("repos/{owner}/{name}/actions/runs/{id}/rerun-failed-jobs");
    gh::<serde::de::IgnoredAny>(&["api", "-X", "POST", &path]).map(|_| ())
}

/// The jobs of workflow run `id` (of its last attempt), in GitHub's order.
pub fn jobs(path: &Path, id: u64) -> Result<Vec<GhJob>> {
    let (owner, name) = repository(path)?;
    let page = |n: usize| -> Result<Jobs> {
        gh(&["api", &format!("repos/{owner}/{name}/actions/runs/{id}/jobs?per_page={JOBS_PAGE}&page={n}")])
    };
    let mut read = page(1)?;
    let pages = read.total_count.div_ceil(JOBS_PAGE).min(JOBS_PAGES);
    let others: Vec<Result<Jobs>> = std::thread::scope(|scope| {
        let page = &page;
        let reading: Vec<_> = (2..=pages).map(|n| scope.spawn(move || page(n))).collect();
        reading.into_iter().map(|r| r.join().unwrap_or_else(|_| Err(anyhow!("reading the run's jobs")))).collect()
    });
    for other in others {
        read.jobs.extend(other?.jobs);
    }
    Ok(read.jobs.into_iter().map(|j| j.into_job(id)).collect())
}

/// Jobs asked at once: GitHub fails on a page of 100 when the run is a big one.
const JOBS_PAGE: usize = 30;
const JOBS_PAGES: usize = 10;

/// What the log of job `id` says around its error; empty when GitHub has none.
pub fn job_log(path: &Path, id: u64) -> Result<String> {
    let (owner, name) = repository(path)?;
    match gh_output(&["api", &format!("repos/{owner}/{name}/actions/jobs/{id}/logs")]) {
        Ok(log) => Ok(failure(&String::from_utf8_lossy(&log))),
        Err(e) if ["HTTP 404", "HTTP 410"].iter().any(|gone| e.to_string().contains(gone)) => Ok(String::new()),
        Err(e) => Err(e),
    }
}

/// Lines of a log kept, and characters of each.
const LOG_LINES: usize = 60;
const LOG_WIDTH: usize = 400;

/// The end of the step that failed, from a whole job's log: its last lines up to its last error.
/// A log without an error (a job cut short) gives its end.
fn failure(log: &str) -> String {
    let lines: Vec<String> = log.trim_start_matches('\u{feff}').lines().map(log_line).collect();
    let is_error = |l: &String| l.starts_with("##[error]");
    let first = lines.iter().position(is_error).unwrap_or(lines.len());
    // What follows the step: the next one, or the cleaning up.
    let after = lines[first..].iter().position(|l| l.starts_with("##[group]Run ") || l == "Post job cleanup.");
    let step = &lines[..after.map_or(lines.len(), |n| first + n)];
    let end = step.iter().rposition(is_error).map_or(step.len(), |n| n + 1);
    // Its command and settings come first, in a group of their own.
    let start = step[..first]
        .iter()
        .rposition(|l| l.starts_with("##[group]Run "))
        .map_or(0, |run| step[run..first].iter().position(|l| l == "##[endgroup]").map_or(run, |n| run + n + 1));
    let mut kept: Vec<String> = step[start.min(end)..end]
        .iter()
        .filter(|l| *l != "##[endgroup]")
        .map(|l| match l.strip_prefix("##[").and_then(|l| l.split_once(']')) {
            Some((_, text)) => text.to_string(),
            None => l.clone(),
        })
        .map(|l| shorten(l, LOG_WIDTH))
        .collect();
    kept.dedup_by(|a, b| a.trim().is_empty() && b.trim().is_empty());
    kept[kept.len().saturating_sub(LOG_LINES)..].join("\n").trim_matches('\n').to_string()
}

/// A line of a log without the time GitHub puts before it, nor its colors.
fn log_line(line: &str) -> String {
    let text = match line.split_once(' ') {
        Some((time, text)) if time.len() > 20 && time.ends_with('Z') && time.as_bytes()[10] == b'T' => text,
        _ => line,
    };
    let mut plain = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // ESC [ … letter; any other sequence is two characters long.
            if chars.next() == Some('[') {
                chars.by_ref().find(|c| ('@'..='~').contains(c));
            }
        } else if c == '\t' || !c.is_control() {
            plain.push(c);
        }
    }
    plain
}

/// Pull request `number` of the repository around `path`, as its GitHub page shows it.
pub fn pull(path: &Path, number: u32) -> Result<GhPullDetail> {
    let (owner, name) = repository(path)?;
    let number = number.to_string();
    let data: PullData = graphql(PULL, &[("owner", &owner), ("name", &name), ("number", &number)])?;
    data.repository.into_detail().ok_or_else(|| anyhow!("pull request #{number} was not found"))
}

/// Files read of a pull request, in pages of 100.
const FILE_PAGES: u32 = 3;
/// The changes sent in all: the files past it come without theirs.
const MAX_PATCHES: usize = 4 * 1024 * 1024;

/// The files pull request `number` changes, and whether there are more than those read.
pub fn diff(path: &Path, number: u32) -> Result<(Vec<GhFile>, bool)> {
    let (owner, name) = repository(path)?;
    let mut files = Vec::new();
    let mut more = false;
    for page in 1..=FILE_PAGES {
        let read: Vec<PullFile> = gh(&["api", &format!("repos/{owner}/{name}/pulls/{number}/files?per_page=100&page={page}")])?;
        more = read.len() == 100;
        files.extend(read.into_iter().map(PullFile::into_file));
        if !more {
            break;
        }
    }
    cap_patches(&mut files, MAX_PATCHES);
    Ok((files, more))
}

/// Keeps patches while they fit in `room` bytes, the small ones after a huge one included.
fn cap_patches(files: &mut [GhFile], mut room: usize) {
    for file in files {
        let size = file.patch.as_ref().map_or(0, String::len);
        if size > room {
            file.patch = None;
        } else {
            room -= size;
        }
    }
}

/// Issue `number` of the repository around `path`, as its GitHub page shows it.
pub fn issue(path: &Path, number: u32) -> Result<GhIssueDetail> {
    let (owner, name) = repository(path)?;
    let number = number.to_string();
    let data: IssueData = graphql(ISSUE, &[("owner", &owner), ("name", &name), ("number", &number)])?;
    data.repository.issue.ok_or_else(|| anyhow!("issue #{number} was not found")).map(FullIssue::into_detail)
}

const REPLY: &str = "mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $thread, body: $body}) { comment { id } } }";
const RESOLVE: &str = "mutation($thread: ID!) { resolveReviewThread(input: {threadId: $thread}) { thread { id } } }";
const UNRESOLVE: &str = "mutation($thread: ID!) { unresolveReviewThread(input: {threadId: $thread}) { thread { id } } }";

/// Comments, reviews or merges issue or pull request `number`, as the signed-in user.
pub fn act(path: &Path, number: u32, action: &GhAction) -> Result<()> {
    let (owner, name) = repository(path)?;
    let needs_text = match action {
        GhAction::Comment { body } | GhAction::Reply { body, .. } => Some(body),
        GhAction::Review { verdict: GhVerdict::RequestChanges, body } => Some(body),
        _ => None,
    };
    if needs_text.is_some_and(|body| body.trim().is_empty()) {
        bail!("there is nothing to send: write something first");
    }
    // `-f` sends text as it is (no `@file`, no number).
    let rest = |method: &str, what: &str, fields: &[String]| {
        let url = format!("repos/{owner}/{name}/{what}");
        let mut args = vec!["api", "-X", method, &url];
        for f in fields {
            args.extend(["-f", f]);
        }
        gh::<serde::de::IgnoredAny>(&args).map(|_| ())
    };
    match action {
        GhAction::Comment { body } => rest("POST", &format!("issues/{number}/comments"), &[format!("body={body}")]),
        GhAction::Reply { thread, body } => {
            graphql::<serde_json::Value>(REPLY, &[("thread", thread), ("body", body)]).map(|_| ())
        }
        GhAction::Resolve { thread, resolved } => {
            graphql::<serde_json::Value>(if *resolved { RESOLVE } else { UNRESOLVE }, &[("thread", thread)]).map(|_| ())
        }
        GhAction::Review { verdict, body } => {
            let event = match verdict {
                GhVerdict::Approve => "APPROVE",
                GhVerdict::RequestChanges => "REQUEST_CHANGES",
            };
            rest("POST", &format!("pulls/{number}/reviews"), &[format!("event={event}"), format!("body={body}")])
        }
        GhAction::Merge { method, head } => {
            // Without it GitHub would merge whatever the branch holds by now.
            if head.is_empty() {
                bail!("the pull request must be read again before merging it");
            }
            let method = match method {
                GhMergeMethod::Merge => "merge",
                GhMergeMethod::Squash => "squash",
                GhMergeMethod::Rebase => "rebase",
            };
            rest("PUT", &format!("pulls/{number}/merge"), &[format!("sha={head}"), format!("merge_method={method}")])
        }
    }
}

const SET_DATE: &str = "mutation($project: ID!, $item: ID!, $field: ID!, $date: Date!) {
  updateProjectV2ItemFieldValue(input: {projectId: $project, itemId: $item, fieldId: $field, value: {date: $date}}) {
    projectV2Item { id } } }";

const CLEAR_FIELD: &str = "mutation($project: ID!, $item: ID!, $field: ID!) {
  clearProjectV2ItemFieldValue(input: {projectId: $project, itemId: $item, fieldId: $field}) { projectV2Item { id } } }";

/// Sets (or clears) a card's start and target dates on GitHub: the issue's own fields, else the board's.
pub fn set_dates(d: &GhDates) -> Result<()> {
    if let Some(issue) = &d.issue {
        return set_issue_dates(issue, d);
    }
    for (field, date) in [(&d.start_field, &d.start), (&d.end_field, &d.end)] {
        let Some(field) = field else { continue };
        let ids = [("project", d.project.as_str()), ("item", d.item.as_str()), ("field", field.as_str())];
        match date {
            Some(date) => {
                check_date(date)?;
                let mut vars = ids.to_vec();
                vars.push(("date", date));
                graphql::<serde_json::Value>(SET_DATE, &vars).map_err(scope_hint)?;
            }
            None => {
                graphql::<serde_json::Value>(CLEAR_FIELD, &ids).map_err(scope_hint)?;
            }
        }
    }
    Ok(())
}

/// An issue's own date fields, both in one mutation. Its list of fields goes written into the
/// query (`gh` sends no list variables): ids and dates are checked to hold nothing else.
fn set_issue_dates(issue: &str, d: &GhDates) -> Result<()> {
    let id_ok = |id: &str| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    let mut fields = Vec::new();
    for (field, date) in [(&d.start_field, &d.start), (&d.end_field, &d.end)] {
        let Some(field) = field else { continue };
        if !id_ok(field) {
            bail!("{field} is not a GitHub field id");
        }
        fields.push(match date {
            Some(date) => {
                check_date(date)?;
                format!("{{fieldId: \"{field}\", dateValue: \"{date}\"}}")
            }
            None => format!("{{fieldId: \"{field}\", delete: true}}"),
        });
    }
    if fields.is_empty() {
        return Ok(());
    }
    let query = format!(
        "mutation($issue: ID!) {{ setIssueFieldValue(input: {{issueId: $issue, issueFields: [{}]}}) {{ clientMutationId }} }}",
        fields.join(", ")
    );
    graphql::<serde_json::Value>(&query, &[("issue", issue)])?;
    Ok(())
}

fn check_date(date: &str) -> Result<()> {
    let ok = date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    if !ok {
        bail!("{date} is not a date (YYYY-MM-DD)");
    }
    Ok(())
}

/// Changing a board needs the `project` scope, which `gh auth login` does not ask for.
fn scope_hint(e: anyhow::Error) -> anyhow::Error {
    let text = format!("{e:#}");
    if text.contains("project") && (text.contains("scope") || text.contains("permission")) {
        anyhow!("Pastre may not change GitHub projects yet: run gh auth refresh -s project in a terminal ({text})")
    } else {
        e
    }
}

/// `owner` and `name` of a github.com page URL.
fn slug(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("https://github.com/").or_else(|| url.strip_prefix("http://github.com/"))?;
    let (owner, name) = rest.trim_end_matches('/').split_once('/')?;
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    (ok(owner) && ok(name)).then_some((owner, name))
}

/// Commits on the local `branch` since `tag` (none when the tag is not here: not fetched).
fn unreleased(root: &Path, tag: &str, branch: &str) -> Option<GhUnreleased> {
    const MAX: usize = 30;
    let range = format!("{tag}..{branch}");
    let log = worktrees::run(root, &["log", "--format=%h%x09%s", "-n", &(MAX + 1).to_string(), &range]).ok()?;
    // Commits the remote's branch lacks (no upstream: none counted).
    let unpushed: Vec<String> = worktrees::run(root, &["rev-list", "--abbrev-commit", &format!("{branch}@{{upstream}}..{branch}")])
        .map(|out| out.lines().map(str::to_owned).collect())
        .unwrap_or_default();
    let mut commits: Vec<GhCommit> = log
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(hash, subject)| GhCommit {
            unpushed: unpushed.iter().any(|u| u.starts_with(hash) || hash.starts_with(u.as_str())),
            hash: hash.into(),
            subject: subject.into(),
        })
        .collect();
    let more = commits.len() > MAX;
    commits.truncate(MAX);
    Some(GhUnreleased { tag: tag.into(), branch: branch.into(), commits, more })
}

// ---- gh -----------------------------------------------------------------

/// The `gh` program (tests point `PASTRE_GH` at a stand-in).
pub(crate) fn program() -> PathBuf {
    std::env::var_os("PASTRE_GH").map(PathBuf::from).unwrap_or_else(|| "gh".into())
}

fn graphql<T: DeserializeOwned>(query: &str, vars: &[(&str, &str)]) -> Result<T> {
    let mut args = vec!["api".to_string(), "graphql".into(), "-f".into(), format!("query={query}")];
    for (k, v) in vars {
        // The number typed (`-F`), the rest as strings as they are (`-f`: no `@file`, no `true`, "42" a text).
        args.push(if *k == "number" { "-F" } else { "-f" }.into());
        args.push(format!("{k}={v}"));
    }
    let reply: GraphQl<T> = gh(&args.iter().map(String::as_str).collect::<Vec<_>>())?;
    match (reply.data, reply.errors) {
        (Some(data), None) => Ok(data),
        (_, Some(errors)) => bail!("{}", errors.into_iter().map(|e| e.message).collect::<Vec<_>>().join("; ")),
        (None, None) => bail!("GitHub sent nothing back"),
    }
}

/// Runs `gh` and reads its JSON output.
fn gh<T: DeserializeOwned>(args: &[&str]) -> Result<T> {
    serde_json::from_slice(&gh_output(args)?).context("reading GitHub's answer")
}

/// Runs `gh`, with a clear word when it is missing or signed out.
fn gh_output(args: &[&str]) -> Result<Vec<u8>> {
    let mut child = Command::new(program())
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => {
                anyhow!("the GitHub view needs the gh command: install it (cli.github.com), then run gh auth login")
            }
            _ => anyhow!("running gh: {e}"),
        })?;
    // Read both pipes while it runs (a big reply would fill one and stall it).
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out = std::thread::spawn(move || {
        let mut buf = Vec::new();
        stdout.read_to_end(&mut buf).map(|_| buf)
    });
    let err = std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stderr.read_to_string(&mut buf);
        buf
    });
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if start.elapsed() > TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            bail!("GitHub did not answer within {} s", TIMEOUT.as_secs());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let stdout = out.join().map_err(|_| anyhow!("reading gh's output"))?.context("reading gh's output")?;
    let stderr = err.join().unwrap_or_default();
    if !status.success() {
        // GraphQL errors come back as JSON with a failing status: keep their message.
        if let Ok(GraphQl::<serde_json::Value> { errors: Some(errors), .. }) = serde_json::from_slice(&stdout) {
            bail!("{}", errors.into_iter().map(|e| e.message).collect::<Vec<_>>().join("; "));
        }
        let message = stderr.trim().trim_start_matches("gh: ");
        if message.contains("gh auth login") || message.contains("not logged") {
            bail!("gh is not signed in to GitHub: run gh auth login in a terminal");
        }
        bail!("gh: {}", if message.is_empty() { "failed" } else { message });
    }
    Ok(stdout)
}

// ---- GitHub's answers ---------------------------------------------------

#[derive(Deserialize)]
struct GraphQl<T> {
    data: Option<T>,
    errors: Option<Vec<GqlError>>,
}

#[derive(Deserialize)]
struct GqlError {
    message: String,
}

#[derive(Deserialize)]
struct Data<R> {
    viewer: Login,
    repository: R,
}

#[derive(Deserialize, Clone, Default)]
struct Login {
    login: String,
    #[serde(rename = "avatarUrl", default)]
    avatar_url: Option<String>,
}

/// Avatar addresses by login, gathered from the people a reply names.
#[derive(Default)]
struct Faces(BTreeMap<String, String>);

impl Faces {
    fn see(&mut self, l: Option<&Login>) {
        if let Some(Login { login, avatar_url: Some(url) }) = l {
            self.0.entry(login.clone()).or_insert_with(|| url.clone());
        }
    }
}

/// An author: none for a deleted account.
fn login(l: Option<Login>) -> String {
    l.map(|l| l.login).unwrap_or_else(|| "ghost".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Count {
    total_count: u32,
}

#[derive(Deserialize)]
struct Nodes<T> {
    nodes: Vec<T>,
}

impl<T> Default for Nodes<T> {
    fn default() -> Self {
        Nodes { nodes: Vec::new() }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page<T> {
    total_count: u32,
    nodes: Vec<T>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepoFields {
    name_with_owner: String,
    url: String,
    visibility: String,
    default_branch_ref: Option<Name>,
}

#[derive(Deserialize)]
struct Name {
    name: String,
}

impl RepoFields {
    fn into_repo(self, viewer: String) -> GhRepo {
        GhRepo {
            name: self.name_with_owner,
            url: self.url,
            visibility: self.visibility,
            default_branch: self.default_branch_ref.map(|b| b.name),
            viewer,
        }
    }
}

macro_rules! query {
    ($body:expr) => {
        concat!(
            "query($owner: String!, $name: String!) { viewer { login } repository(owner: $owner, name: $name) { ",
            "nameWithOwner url visibility defaultBranchRef { name } ",
            $body,
            " } }"
        )
    };
}

const PULLS: &str = query!(
    "pullRequests(states: OPEN, first: 30, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes {
      number title url isDraft isCrossRepository headRefName baseRefName updatedAt additions deletions changedFiles
      author { login avatarUrl(size: 64) } reviewDecision comments { totalCount }
      reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
      latestReviews(first: 20) { nodes { state author { login avatarUrl(size: 64) } } }
      reviewThreads(first: 30) { nodes { isResolved path line comments(first: 1) { nodes { author { login } body } } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 50) { nodes {
        __typename
        ... on CheckRun { name status conclusion detailsUrl title }
        ... on StatusContext { context state targetUrl description }
      } } } } } }
    } }"
);

/// The open issues, with their own dates (`$repo` and `$issue`, as in `projects!`).
macro_rules! issues {
    ($repo:literal, $issue:literal) => {
        query!(concat!(
            $repo,
            "issues(states: OPEN, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes {
      number title url body createdAt updatedAt author { login } comments { totalCount }
      labels(first: 10) { nodes { name color } } milestone { title number dueOn } assignees(first: 5) { nodes { login } } ",
            $issue,
            " } }"
        ))
    };
}

const ISSUES: &str = issues!(
    "issueFields(first: 25) { nodes { __typename ... on IssueFieldDate { id name } } } ",
    "issueFieldValues(first: 10) { nodes { __typename
            ... on IssueFieldDateValue { value field { ... on IssueFieldDate { name } } } } }"
);

const ISSUES_PLAIN: &str = issues!("", "");

const MILESTONES: &str = query!(
    "milestones(states: OPEN, first: 20, orderBy: {field: DUE_DATE, direction: ASC}) { nodes {
      title url dueOn open: issues(states: OPEN) { totalCount } closed: issues(states: CLOSED) { totalCount }
    } }"
);

/// The board query, with the issues' own fields (`$repo` and `$issue`: GitHub's issue fields,
/// left out where GitHub does not know them).
macro_rules! projects {
    ($repo:literal, $issue:literal) => {
        query!(concat!(
            $repo,
            "projectsV2(first: 5, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {
      id title url closed
      field(name: \"Status\") { ... on ProjectV2SingleSelectField { options { name color } } }
      fields(first: 30) { nodes { ... on ProjectV2Field { id name dataType } } }
      items(first: 100) { nodes {
        id isArchived
        fieldValueByName(name: \"Status\") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
        fieldValues(first: 20) { nodes { __typename
          ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { name } } }
          ... on ProjectV2ItemFieldIterationValue { title startDate duration }
        } }
        content { __typename
          ... on Issue { id number title url state milestone { title } assignees(first: 5) { nodes { login avatarUrl(size: 64) } } ",
            $issue,
            " }
          ... on PullRequest { number title url state milestone { title } assignees(first: 5) { nodes { login avatarUrl(size: 64) } } }
          ... on DraftIssue { title assignees(first: 5) { nodes { login avatarUrl(size: 64) } } }
        }
      } }
    } }"
        ))
    };
}

const PROJECTS: &str = projects!(
    "issueFields(first: 25) { nodes { __typename ... on IssueFieldDate { id name } } } ",
    "issueFieldValues(first: 10) { nodes { __typename
            ... on IssueFieldDateValue { value field { ... on IssueFieldDate { name } } } } }"
);

const PROJECTS_PLAIN: &str = projects!("", "");

const RELEASES: &str = query!(
    "releases(first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes {
      name tagName url isLatest isDraft isPrerelease publishedAt description
    } }"
);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullsRepo {
    #[serde(flatten)]
    repo: RepoFields,
    pull_requests: Page<Pull>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pull {
    number: u32,
    title: String,
    url: String,
    is_draft: bool,
    #[serde(default)]
    is_cross_repository: bool,
    head_ref_name: String,
    base_ref_name: String,
    updated_at: String,
    additions: u32,
    deletions: u32,
    changed_files: u32,
    author: Option<Login>,
    review_decision: Option<String>,
    comments: Count,
    review_requests: Nodes<ReviewRequest>,
    latest_reviews: Nodes<Review>,
    review_threads: Nodes<Thread>,
    commits: Nodes<CommitNode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewRequest {
    requested_reviewer: Option<Login>,
}

#[derive(Deserialize)]
struct Review {
    state: String,
    author: Option<Login>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Thread {
    is_resolved: bool,
    path: String,
    line: Option<u32>,
    comments: Nodes<ThreadComment>,
}

#[derive(Deserialize)]
struct ThreadComment {
    author: Option<Login>,
    body: String,
}

#[derive(Deserialize)]
struct CommitNode {
    commit: Commit,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Commit {
    status_check_rollup: Option<Rollup>,
}

#[derive(Deserialize)]
struct Rollup {
    contexts: Nodes<CheckContext>,
}

/// A check run (GitHub Actions…) or a commit status (older CI services).
#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum CheckContext {
    CheckRun {
        name: String,
        status: String,
        conclusion: Option<String>,
        #[serde(rename = "detailsUrl")]
        details_url: Option<String>,
        title: Option<String>,
        // Asked for on a pull request's own page only.
        #[serde(rename = "startedAt")]
        started_at: Option<String>,
        #[serde(rename = "completedAt")]
        completed_at: Option<String>,
        #[serde(rename = "checkSuite")]
        suite: Option<CheckSuite>,
    },
    StatusContext {
        context: String,
        state: String,
        #[serde(rename = "targetUrl")]
        target_url: Option<String>,
        description: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckSuite {
    /// None for a check that is not GitHub Actions'.
    workflow_run: Option<CheckWorkflowRun>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckWorkflowRun {
    database_id: Option<u64>,
    workflow: CheckWorkflow,
}

#[derive(Deserialize)]
struct CheckWorkflow {
    name: String,
}

enum Outcome {
    Passed,
    Failed(GhCheck),
    Pending,
    /// Skipped, neutral, cancelled by a newer run…: counted neither way.
    Neither,
}

impl CheckContext {
    fn outcome(self) -> Outcome {
        match self {
            CheckContext::CheckRun { name, status, conclusion, details_url, title, .. } => {
                if status != "COMPLETED" {
                    return Outcome::Pending;
                }
                match conclusion.as_deref() {
                    Some("SUCCESS") => Outcome::Passed,
                    Some("FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED") => Outcome::Failed(GhCheck {
                        name,
                        conclusion: conclusion.unwrap_or_default(),
                        url: details_url,
                        title,
                    }),
                    _ => Outcome::Neither,
                }
            }
            CheckContext::StatusContext { context, state, target_url, description } => match state.as_str() {
                "SUCCESS" => Outcome::Passed,
                "PENDING" | "EXPECTED" => Outcome::Pending,
                _ => Outcome::Failed(GhCheck { name: context, conclusion: state, url: target_url, title: description }),
            },
        }
    }
}

impl Pull {
    fn into_pull(self, viewer: &str) -> GhPull {
        let contexts = self.commits.nodes.into_iter().next().and_then(|c| c.commit.status_check_rollup);
        let (mut failed, mut pending, mut passed) = (Vec::new(), 0, 0);
        for c in contexts.map(|r| r.contexts.nodes).unwrap_or_default() {
            match c.outcome() {
                Outcome::Passed => passed += 1,
                Outcome::Failed(check) => failed.push(check),
                Outcome::Pending => pending += 1,
                Outcome::Neither => {}
            }
        }
        let checks = if !failed.is_empty() {
            GhChecks::Failing
        } else if pending > 0 {
            GhChecks::Pending
        } else if passed > 0 {
            GhChecks::Passing
        } else {
            GhChecks::None
        };
        let review = match self.review_decision.as_deref() {
            Some("APPROVED") => GhReview::Approved,
            Some("CHANGES_REQUESTED") => GhReview::ChangesRequested,
            Some("REVIEW_REQUIRED") => GhReview::Required,
            _ => GhReview::None,
        };
        let review_requested =
            self.review_requests.nodes.iter().any(|r| r.requested_reviewer.as_ref().is_some_and(|u| u.login == viewer));
        let mut faces = Faces::default();
        faces.see(self.author.as_ref());
        for r in &self.latest_reviews.nodes {
            faces.see(r.author.as_ref());
        }
        let reviews = self
            .latest_reviews
            .nodes
            .into_iter()
            .map(|r| GhReviewer { login: login(r.author), state: r.state })
            .collect();
        let open_threads = self
            .review_threads
            .nodes
            .into_iter()
            .filter(|t| !t.is_resolved)
            .filter_map(|t| {
                let first = t.comments.nodes.into_iter().next()?;
                Some(GhThread { path: t.path, line: t.line, author: login(first.author), body: first.body })
            })
            .collect();
        GhPull {
            number: self.number,
            title: self.title,
            url: self.url,
            author: login(self.author),
            avatars: faces.0,
            draft: self.is_draft,
            branch: self.head_ref_name,
            base: self.base_ref_name,
            fork: self.is_cross_repository,
            updated_at: self.updated_at,
            additions: self.additions,
            deletions: self.deletions,
            changed_files: self.changed_files,
            comments: self.comments.total_count,
            checks,
            pending_checks: pending,
            passed_checks: passed,
            failed_checks: failed,
            review,
            review_requested,
            reviews,
            open_threads,
            unread_since: None,
        }
    }
}

const PULL: &str = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  viewerPermission viewerDefaultMergeMethod mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed deleteBranchOnMerge
  pullRequest(number: $number) {
    number title url state isDraft isCrossRepository viewerDidAuthor mergeStateStatus body createdAt author { login avatarUrl(size: 64) } headRefName baseRefName headRefOid
    additions deletions changedFiles mergeable reviewDecision
    allCommits: commits { totalCount }
    labels(first: 20) { nodes { name color } } assignees(first: 10) { nodes { login avatarUrl(size: 64) } }
    reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login avatarUrl(size: 64) } ... on Team { login: name } } } }
    latestReviews(first: 20) { nodes { state author { login avatarUrl(size: 64) } } }
    reviewThreads(first: 50) { nodes { id viewerCanReply viewerCanResolve viewerCanUnresolve isResolved isOutdated path line diffSide
      comments(first: 50) { nodes { author { login avatarUrl(size: 64) } body createdAt } } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion detailsUrl title startedAt completedAt
        checkSuite { workflowRun { databaseId workflow { name } } } }
      ... on StatusContext { context state targetUrl description }
    } } } } } }
    timelineItems(first: 100, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT]) { filteredCount nodes {
      __typename
      ... on IssueComment { author { login avatarUrl(size: 64) } body createdAt url }
      ... on PullRequestReview { author { login avatarUrl(size: 64) } body state submittedAt createdAt url }
      ... on PullRequestCommit { commit { abbreviatedOid messageHeadline committedDate author { name user { login avatarUrl(size: 64) } } } }
    } }
  }
} }";

#[derive(Deserialize)]
struct PullData {
    repository: PullRepo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullRepo {
    /// None when not signed in with a right on it.
    viewer_permission: Option<String>,
    viewer_default_merge_method: String,
    merge_commit_allowed: bool,
    squash_merge_allowed: bool,
    rebase_merge_allowed: bool,
    delete_branch_on_merge: bool,
    pull_request: Option<FullPull>,
}

impl PullRepo {
    fn into_detail(self) -> Option<GhPullDetail> {
        let may = matches!(self.viewer_permission.as_deref(), Some("ADMIN" | "MAINTAIN" | "WRITE"));
        let mut methods: Vec<GhMergeMethod> = [
            (self.merge_commit_allowed, GhMergeMethod::Merge),
            (self.squash_merge_allowed, GhMergeMethod::Squash),
            (self.rebase_merge_allowed, GhMergeMethod::Rebase),
        ]
        .into_iter()
        .filter_map(|(allowed, m)| allowed.then_some(m))
        .collect();
        let usual = match self.viewer_default_merge_method.as_str() {
            "SQUASH" => GhMergeMethod::Squash,
            "REBASE" => GhMergeMethod::Rebase,
            _ => GhMergeMethod::Merge,
        };
        methods.sort_by_key(|m| *m != usual);
        let pull = self.pull_request?;
        let state = pull.merge_state_status.clone();
        let mut detail = pull.into_detail();
        if may && detail.state == "OPEN" {
            detail.merge = Some(GhMerge { methods, state, deletes_branch: self.delete_branch_on_merge });
        }
        Some(detail)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FullPull {
    number: u32,
    title: String,
    url: String,
    state: String,
    is_draft: bool,
    #[serde(default)]
    is_cross_repository: bool,
    viewer_did_author: bool,
    merge_state_status: String,
    body: String,
    created_at: String,
    author: Option<Login>,
    head_ref_name: String,
    base_ref_name: String,
    head_ref_oid: String,
    additions: u32,
    deletions: u32,
    changed_files: u32,
    mergeable: String,
    review_decision: Option<String>,
    all_commits: Count,
    labels: Nodes<Label>,
    assignees: Nodes<Login>,
    review_requests: Nodes<ReviewRequest>,
    latest_reviews: Nodes<Review>,
    review_threads: Nodes<FullThread>,
    commits: Nodes<CommitNode>,
    timeline_items: Timeline,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Timeline {
    filtered_count: u32,
    nodes: Vec<TimelineItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FullThread {
    id: String,
    viewer_can_reply: bool,
    viewer_can_resolve: bool,
    viewer_can_unresolve: bool,
    is_resolved: bool,
    is_outdated: bool,
    path: String,
    line: Option<u32>,
    diff_side: String,
    comments: Nodes<DatedComment>,
}

/// A file of a pull request (REST).
#[derive(Deserialize)]
struct PullFile {
    filename: String,
    previous_filename: Option<String>,
    status: String,
    additions: u32,
    deletions: u32,
    patch: Option<String>,
}

impl PullFile {
    fn into_file(self) -> GhFile {
        GhFile {
            path: self.filename,
            from: self.previous_filename,
            status: self.status,
            additions: self.additions,
            deletions: self.deletions,
            patch: self.patch,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DatedComment {
    author: Option<Login>,
    body: String,
    created_at: String,
}

#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum TimelineItem {
    IssueComment {
        author: Option<Login>,
        body: String,
        #[serde(rename = "createdAt")]
        created_at: String,
        url: Option<String>,
    },
    PullRequestReview {
        author: Option<Login>,
        body: String,
        state: String,
        #[serde(rename = "submittedAt")]
        submitted_at: Option<String>,
        #[serde(rename = "createdAt")]
        created_at: String,
        url: Option<String>,
    },
    PullRequestCommit {
        commit: TimelineCommit,
    },
    /// Kinds not asked for.
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimelineCommit {
    abbreviated_oid: String,
    message_headline: String,
    committed_date: String,
    author: Option<CommitAuthor>,
}

#[derive(Deserialize)]
struct CommitAuthor {
    name: Option<String>,
    user: Option<Login>,
}

/// A comment's length kept for the conversation.
const COMMENT_MAX: usize = 6000;

impl CheckContext {
    /// Its line in a pull request's checks.
    fn row(self) -> GhCheckRow {
        match self {
            CheckContext::CheckRun { name, status, conclusion, details_url, title, started_at, completed_at, suite } => {
                let state = match (status.as_str(), conclusion.as_deref()) {
                    (s, _) if s != "COMPLETED" => "pending",
                    (_, Some("SUCCESS")) => "passed",
                    (_, Some("FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED")) => "failed",
                    _ => "skipped",
                };
                let run = suite.and_then(|s| s.workflow_run);
                let run_id = run.as_ref().and_then(|r| r.database_id);
                let workflow = run.map(|r| r.workflow.name);
                let state = state.into();
                GhCheckRow { name, state, url: details_url, title, workflow, run_id, started_at, completed_at }
            }
            CheckContext::StatusContext { context, state, target_url, description } => {
                let state = match state.as_str() {
                    "SUCCESS" => "passed",
                    "PENDING" | "EXPECTED" => "pending",
                    _ => "failed",
                };
                GhCheckRow {
                    name: context,
                    state: state.into(),
                    url: target_url,
                    title: description,
                    workflow: None,
                    run_id: None,
                    started_at: None,
                    completed_at: None,
                }
            }
        }
    }
}

impl FullPull {
    fn into_detail(self) -> GhPullDetail {
        let mut faces = Faces::default();
        faces.see(self.author.as_ref());
        self.assignees.nodes.iter().for_each(|l| faces.see(Some(l)));
        self.review_requests.nodes.iter().for_each(|r| faces.see(r.requested_reviewer.as_ref()));
        self.latest_reviews.nodes.iter().for_each(|r| faces.see(r.author.as_ref()));
        for t in &self.review_threads.nodes {
            t.comments.nodes.iter().for_each(|c| faces.see(c.author.as_ref()));
        }
        for item in &self.timeline_items.nodes {
            match item {
                TimelineItem::IssueComment { author, .. } | TimelineItem::PullRequestReview { author, .. } => {
                    faces.see(author.as_ref())
                }
                TimelineItem::PullRequestCommit { commit } => faces.see(commit.author.as_ref().and_then(|a| a.user.as_ref())),
                TimelineItem::Other => {}
            }
        }
        let review = match self.review_decision.as_deref() {
            Some("APPROVED") => GhReview::Approved,
            Some("CHANGES_REQUESTED") => GhReview::ChangesRequested,
            Some("REVIEW_REQUIRED") => GhReview::Required,
            _ => GhReview::None,
        };
        let contexts = self.commits.nodes.into_iter().next().and_then(|c| c.commit.status_check_rollup);
        let mut checks: Vec<GhCheckRow> =
            contexts.map(|r| r.contexts.nodes).unwrap_or_default().into_iter().map(CheckContext::row).collect();
        // Failed first, then running, passed, skipped.
        let rank = |s: &str| ["failed", "pending", "passed", "skipped"].iter().position(|x| *x == s).unwrap_or(4);
        checks.sort_by_key(|c| rank(&c.state));
        let read = self.timeline_items.nodes.len() as u32;
        let timeline = self
            .timeline_items
            .nodes
            .into_iter()
            .filter_map(|item| match item {
                TimelineItem::IssueComment { author, body, created_at, url } => {
                    Some(GhEvent::Comment { author: login(author), at: created_at, body: shorten(body, COMMENT_MAX), url })
                }
                // A review with no word of its own, only line comments: those show in the threads.
                TimelineItem::PullRequestReview { body, state, .. } if body.trim().is_empty() && state == "COMMENTED" => None,
                TimelineItem::PullRequestReview { author, body, state, submitted_at, created_at, url } => Some(GhEvent::Review {
                    author: login(author),
                    at: submitted_at.unwrap_or(created_at),
                    body: shorten(body, COMMENT_MAX),
                    state,
                    url,
                }),
                TimelineItem::PullRequestCommit { commit } => Some(GhEvent::Commit {
                    author: commit
                        .author
                        .and_then(|a| a.user.map(|u| u.login).or(a.name))
                        .unwrap_or_else(|| "someone".into()),
                    at: commit.committed_date,
                    hash: commit.abbreviated_oid,
                    subject: commit.message_headline,
                }),
                TimelineItem::Other => None,
            })
            .collect();
        GhPullDetail {
            number: self.number,
            title: self.title,
            url: self.url,
            state: self.state,
            draft: self.is_draft,
            author: login(self.author),
            created_at: self.created_at,
            body: shorten(self.body, COMMENT_MAX),
            branch: self.head_ref_name,
            base: self.base_ref_name,
            fork: self.is_cross_repository,
            head: self.head_ref_oid,
            commits: self.all_commits.total_count,
            additions: self.additions,
            deletions: self.deletions,
            changed_files: self.changed_files,
            labels: self.labels.nodes.into_iter().map(|l| GhLabel { name: l.name, color: l.color }).collect(),
            assignees: self.assignees.nodes.into_iter().map(|a| a.login).collect(),
            mergeable: self.mergeable,
            review,
            reviews: self
                .latest_reviews
                .nodes
                .into_iter()
                .map(|r| GhReviewer { login: login(r.author), state: r.state })
                .collect(),
            review_requests: self
                .review_requests
                .nodes
                .into_iter()
                .filter_map(|r| r.requested_reviewer.map(|u| u.login))
                .collect(),
            checks,
            timeline,
            more_events: self.timeline_items.filtered_count.saturating_sub(read),
            threads: self
                .review_threads
                .nodes
                .into_iter()
                .map(|t| GhReviewThread {
                    id: t.id,
                    can_reply: t.viewer_can_reply,
                    can_resolve: if t.is_resolved { t.viewer_can_unresolve } else { t.viewer_can_resolve },
                    path: t.path,
                    line: t.line,
                    old_side: t.diff_side == "LEFT",
                    resolved: t.is_resolved,
                    outdated: t.is_outdated,
                    comments: t
                        .comments
                        .nodes
                        .into_iter()
                        .map(|c| GhComment { author: login(c.author), at: c.created_at, body: shorten(c.body, COMMENT_MAX) })
                        .collect(),
                })
                .collect(),
            mine: self.viewer_did_author,
            merge: None,
            avatars: faces.0,
        }
    }
}

const ISSUE: &str = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  issue(number: $number) {
    number title url state stateReason body createdAt author { login avatarUrl(size: 64) }
    labels(first: 20) { nodes { name color } } assignees(first: 10) { nodes { login avatarUrl(size: 64) } }
    milestone { title }
    closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { number title url state } }
    timelineItems(first: 100, itemTypes: [ISSUE_COMMENT, CROSS_REFERENCED_EVENT, CLOSED_EVENT, REOPENED_EVENT]) {
      filteredCount nodes {
        __typename
        ... on IssueComment { author { login avatarUrl(size: 64) } body createdAt url }
        ... on CrossReferencedEvent { actor { login avatarUrl(size: 64) } createdAt source { __typename
          ... on Issue { number title url state }
          ... on PullRequest { number title url state }
        } }
        ... on ClosedEvent { actor { login avatarUrl(size: 64) } createdAt stateReason }
        ... on ReopenedEvent { actor { login avatarUrl(size: 64) } createdAt }
      }
    }
  }
} }";

#[derive(Deserialize)]
struct IssueData {
    repository: IssueRepo,
}

#[derive(Deserialize)]
struct IssueRepo {
    issue: Option<FullIssue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FullIssue {
    number: u32,
    title: String,
    url: String,
    state: String,
    state_reason: Option<String>,
    body: String,
    created_at: String,
    author: Option<Login>,
    labels: Nodes<Label>,
    assignees: Nodes<Login>,
    milestone: Option<MilestoneTitle>,
    closed_by_pull_requests_references: Nodes<Referenced>,
    timeline_items: IssueTimeline,
}

#[derive(Deserialize)]
struct MilestoneTitle {
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssueTimeline {
    filtered_count: u32,
    nodes: Vec<IssueEvent>,
}

/// An issue or pull request another one names.
#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum Source {
    Issue { number: u32, title: String, url: String, state: String },
    PullRequest { number: u32, title: String, url: String, state: String },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct Referenced {
    number: u32,
    title: String,
    url: String,
    state: String,
}

#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum IssueEvent {
    IssueComment {
        author: Option<Login>,
        body: String,
        #[serde(rename = "createdAt")]
        created_at: String,
        url: Option<String>,
    },
    CrossReferencedEvent {
        actor: Option<Login>,
        #[serde(rename = "createdAt")]
        created_at: String,
        source: Source,
    },
    ClosedEvent {
        actor: Option<Login>,
        #[serde(rename = "createdAt")]
        created_at: String,
        #[serde(rename = "stateReason")]
        state_reason: Option<String>,
    },
    ReopenedEvent {
        actor: Option<Login>,
        #[serde(rename = "createdAt")]
        created_at: String,
    },
    #[serde(other)]
    Other,
}

impl FullIssue {
    fn into_detail(self) -> GhIssueDetail {
        let mut faces = Faces::default();
        faces.see(self.author.as_ref());
        let read = self.timeline_items.nodes.len() as u32;
        let timeline = self
            .timeline_items
            .nodes
            .into_iter()
            .filter_map(|event| match event {
                IssueEvent::IssueComment { author, body, created_at, url } => {
                    faces.see(author.as_ref());
                    Some(GhEvent::Comment { author: login(author), at: created_at, body: shorten(body, COMMENT_MAX), url })
                }
                IssueEvent::CrossReferencedEvent { actor, created_at, source } => {
                    let (pull, number, title, url, state) = match source {
                        Source::Issue { number, title, url, state } => (false, number, title, url, state),
                        Source::PullRequest { number, title, url, state } => (true, number, title, url, state),
                        Source::Other => return None,
                    };
                    faces.see(actor.as_ref());
                    Some(GhEvent::Reference { author: login(actor), at: created_at, pull, number, title, url, state })
                }
                IssueEvent::ClosedEvent { actor, created_at, state_reason } => {
                    faces.see(actor.as_ref());
                    let state = if state_reason.as_deref() == Some("NOT_PLANNED") { "closed as not planned" } else { "closed" };
                    Some(GhEvent::State { author: login(actor), at: created_at, state: state.into() })
                }
                IssueEvent::ReopenedEvent { actor, created_at } => {
                    faces.see(actor.as_ref());
                    Some(GhEvent::State { author: login(actor), at: created_at, state: "reopened".into() })
                }
                IssueEvent::Other => None,
            })
            .collect();
        GhIssueDetail {
            number: self.number,
            title: self.title,
            url: self.url,
            state: self.state,
            state_reason: self.state_reason,
            author: login(self.author),
            created_at: self.created_at,
            body: shorten(self.body, COMMENT_MAX),
            labels: self.labels.nodes.into_iter().map(|l| GhLabel { name: l.name, color: l.color }).collect(),
            assignees: logins(self.assignees, &mut faces),
            milestone: self.milestone.map(|m| m.title),
            pulls: self
                .closed_by_pull_requests_references
                .nodes
                .into_iter()
                .map(|p| GhItem {
                    kind: "pull".into(),
                    number: Some(p.number),
                    title: p.title,
                    url: Some(p.url),
                    state: Some(p.state),
                    ..Default::default()
                })
                .collect(),
            timeline,
            more_events: self.timeline_items.filtered_count.saturating_sub(read),
            avatars: faces.0,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssuesRepo {
    #[serde(flatten)]
    repo: RepoFields,
    issues: Page<Issue>,
    #[serde(default)]
    issue_fields: Nodes<IssueFieldDef>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Issue {
    number: u32,
    title: String,
    url: String,
    body: String,
    created_at: String,
    updated_at: String,
    author: Option<Login>,
    comments: Count,
    labels: Nodes<Label>,
    milestone: Option<IssueMilestone>,
    assignees: Nodes<Login>,
    #[serde(default)]
    issue_field_values: Nodes<IssueFieldValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssueMilestone {
    title: String,
    number: u32,
    due_on: Option<String>,
}

/// Issue bodies past this are cut (the page links to the whole issue).
const BODY_MAX: usize = 4000;

fn shorten(mut text: String, max: usize) -> String {
    if text.len() > max {
        let mut end = max;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push('…');
    }
    text
}

#[derive(Deserialize)]
struct Label {
    name: String,
    color: String,
}

impl Issue {
    fn into_issue(self, fields: &(Option<GhField>, Option<GhField>)) -> GhIssue {
        let (start, end) = own_dates(self.issue_field_values, fields);
        GhIssue {
            start,
            end,
            number: self.number,
            title: self.title,
            url: self.url,
            body: shorten(self.body, BODY_MAX),
            author: login(self.author),
            created_at: self.created_at,
            updated_at: self.updated_at,
            comments: self.comments.total_count,
            labels: self.labels.nodes.into_iter().map(|l| GhLabel { name: l.name, color: l.color }).collect(),
            milestone_due_on: self.milestone.as_ref().and_then(|m| m.due_on.clone()),
            milestone_number: self.milestone.as_ref().map(|m| m.number),
            milestone: self.milestone.map(|m| m.title),
            assignees: self.assignees.nodes.into_iter().map(|a| a.login).collect(),
        }
    }
}

#[derive(Deserialize)]
struct MilestonesRepo {
    #[serde(flatten)]
    repo: RepoFields,
    milestones: Nodes<Milestone>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Milestone {
    title: String,
    url: String,
    due_on: Option<String>,
    open: Count,
    closed: Count,
}

impl Milestone {
    fn into_milestone(self) -> GhMilestone {
        GhMilestone {
            title: self.title,
            url: self.url,
            due_on: self.due_on,
            open: self.open.total_count,
            closed: self.closed.total_count,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectsRepo {
    projects_v2: Nodes<Project>,
    #[serde(default)]
    issue_fields: Nodes<IssueFieldDef>,
}

#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum IssueFieldDef {
    IssueFieldDate {
        id: String,
        name: String,
    },
    #[serde(other)]
    Other,
}

/// Reads with `full`, or with `plain` where GitHub does not know issue fields (a public preview).
fn with_issue_fields<T: DeserializeOwned>(full: &str, plain: &str, vars: &[(&str, &str)]) -> Result<T> {
    graphql(full, vars).or_else(|e| {
        let text = format!("{e:#}");
        if text.contains("issueField") || text.contains("IssueField") {
            graphql(plain, vars)
        } else {
            Err(e)
        }
    })
}

/// The start and target date fields among a repository's issue fields.
fn issue_date_fields(defs: Nodes<IssueFieldDef>) -> (Option<GhField>, Option<GhField>) {
    let fields: Vec<BoardField> = defs
        .nodes
        .into_iter()
        .filter_map(|f| match f {
            IssueFieldDef::IssueFieldDate { id, name } => {
                Some(BoardField { id: Some(id), name: Some(name), data_type: Some("DATE".into()) })
            }
            IssueFieldDef::Other => None,
        })
        .collect();
    date_fields(&fields)
}

/// An issue's own start and target dates, by the names of `fields`.
fn own_dates(values: Nodes<IssueFieldValue>, fields: &(Option<GhField>, Option<GhField>)) -> (Option<String>, Option<String>) {
    let named = |field: &Option<GhField>, name: &str| field.as_ref().is_some_and(|f| f.name == name);
    let (mut start, mut end) = (None, None);
    for value in values.nodes {
        if let IssueFieldValue::IssueFieldDateValue { value: Some(date), field: Some(FieldName { name: Some(name) }) } = value {
            let date = date.get(..10).unwrap_or(&date).to_string();
            if named(&fields.0, &name) {
                start = Some(date);
            } else if named(&fields.1, &name) {
                end = Some(date);
            }
        }
    }
    (start, end)
}

#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum IssueFieldValue {
    IssueFieldDateValue {
        value: Option<String>,
        field: Option<FieldName>,
    },
    #[serde(other)]
    Other,
}


#[derive(Deserialize)]
struct Project {
    #[serde(default)]
    id: Option<String>,
    title: String,
    url: String,
    closed: bool,
    field: Option<StatusField>,
    #[serde(default)]
    fields: Nodes<BoardField>,
    items: Nodes<ProjectItem>,
}

/// A board field: only plain ones (dates, text, numbers) carry `id`, `name` and `dataType` here.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoardField {
    id: Option<String>,
    name: Option<String>,
    data_type: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum FieldValue {
    ProjectV2ItemFieldDateValue {
        date: Option<String>,
        field: Option<FieldName>,
    },
    ProjectV2ItemFieldIterationValue {
        title: String,
        #[serde(rename = "startDate")]
        start_date: String,
        duration: u32,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct FieldName {
    name: Option<String>,
}

/// The board's date fields cards are planned with: a start (`Start date`) and an
/// end (`Target date`, else `End date`, `Due date`, `Deadline`); a lone date field is the end.
fn date_fields(fields: &[BoardField]) -> (Option<GhField>, Option<GhField>) {
    let dates: Vec<GhField> = fields
        .iter()
        .filter(|f| f.data_type.as_deref() == Some("DATE"))
        .filter_map(|f| Some(GhField { id: f.id.clone()?, name: f.name.clone()? }))
        .collect();
    let named = |words: &[&str]| {
        words.iter().find_map(|w| dates.iter().find(|f| f.name.to_lowercase().contains(w))).cloned()
    };
    let start = named(&["start", "begin"]);
    let end = named(&["target", "end", "due", "deadline", "finish"])
        .or_else(|| dates.iter().find(|f| Some(&f.id) != start.as_ref().map(|s| &s.id)).cloned());
    (start, end)
}

#[derive(Deserialize)]
struct StatusField {
    #[serde(default)]
    options: Vec<StatusOption>,
}

#[derive(Deserialize)]
struct StatusOption {
    name: String,
    color: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectItem {
    #[serde(default)]
    id: Option<String>,
    is_archived: bool,
    field_value_by_name: Option<StatusValue>,
    #[serde(default)]
    field_values: Nodes<FieldValue>,
    content: Option<ItemContent>,
}

#[derive(Deserialize)]
struct StatusValue {
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "__typename")]
enum ItemContent {
    #[serde(rename_all = "camelCase")]
    Issue {
        #[serde(default)]
        id: Option<String>,
        number: u32,
        title: String,
        url: String,
        state: String,
        #[serde(default)]
        milestone: Option<MilestoneTitle>,
        #[serde(default)]
        assignees: Nodes<Login>,
        #[serde(default)]
        issue_field_values: Nodes<IssueFieldValue>,
    },
    PullRequest {
        number: u32,
        title: String,
        url: String,
        state: String,
        #[serde(default)]
        milestone: Option<MilestoneTitle>,
        #[serde(default)]
        assignees: Nodes<Login>,
    },
    DraftIssue {
        title: String,
        #[serde(default)]
        assignees: Nodes<Login>,
    },
    #[serde(other)]
    Other,
}

const NO_STATUS: &str = "No status";

/// The logins, their avatars noted in `faces`.
fn logins(nodes: Nodes<Login>, faces: &mut Faces) -> Vec<String> {
    nodes.nodes.iter().for_each(|l| faces.see(Some(l)));
    nodes.nodes.into_iter().map(|l| l.login).collect()
}

impl Project {
    /// The board, its cards' dates the issue's own (`issue_fields`, start and end) when it has them.
    fn into_project(self, issue_fields: &(Option<GhField>, Option<GhField>)) -> GhProject {
        let mut columns: Vec<GhColumn> = self
            .field
            .map(|f| f.options)
            .unwrap_or_default()
            .into_iter()
            .map(|o| GhColumn { name: o.name, color: o.color, items: Vec::new() })
            .collect();
        let mut faces = Faces::default();
        let (start_field, end_field) = date_fields(&self.fields.nodes);
        let named = |field: &Option<GhField>, name: &str| field.as_ref().is_some_and(|f| f.name == name);
        for item in self.items.nodes.into_iter().filter(|i| !i.is_archived) {
            let (mut start, mut end, mut iteration) = (None, None, None);
            for value in item.field_values.nodes {
                match value {
                    FieldValue::ProjectV2ItemFieldDateValue { date: Some(date), field: Some(FieldName { name: Some(name) }) } => {
                        if named(&start_field, &name) {
                            start = Some(date);
                        } else if named(&end_field, &name) {
                            end = Some(date);
                        }
                    }
                    FieldValue::ProjectV2ItemFieldIterationValue { title, start_date, duration } => {
                        iteration = Some(GhIteration { title, start: start_date, duration });
                    }
                    _ => {}
                }
            }
            let mut card = match item.content {
                Some(ItemContent::Issue { id, number, title, url, state, milestone, assignees, issue_field_values }) => {
                    // The issue's own dates rule over the board's.
                    let (own_start, own_end) = own_dates(issue_field_values, issue_fields);
                    if own_start.is_some() || own_end.is_some() {
                        (start, end) = (own_start, own_end);
                    }
                    GhItem {
                        kind: "issue".into(),
                        number: Some(number),
                        title,
                        url: Some(url),
                        state: Some(state),
                        assignees: logins(assignees, &mut faces),
                        issue_id: id,
                        milestone: milestone.map(|m| m.title),
                        ..Default::default()
                    }
                }
                Some(ItemContent::PullRequest { number, title, url, state, milestone, assignees }) => GhItem {
                    kind: "pull".into(),
                    number: Some(number),
                    title,
                    url: Some(url),
                    state: Some(state),
                    assignees: logins(assignees, &mut faces),
                    milestone: milestone.map(|m| m.title),
                    ..Default::default()
                },
                Some(ItemContent::DraftIssue { title, assignees }) => GhItem {
                    kind: "draft".into(),
                    title,
                    assignees: logins(assignees, &mut faces),
                    ..Default::default()
                },
                Some(ItemContent::Other) | None => continue,
            };
            (card.id, card.start, card.end, card.iteration) = (item.id, start, end, iteration);
            let status = item.field_value_by_name.and_then(|v| v.name).unwrap_or_else(|| NO_STATUS.into());
            match columns.iter_mut().find(|c| c.name == status) {
                Some(column) => column.items.push(card),
                None => columns.push(GhColumn { name: status, color: None, items: vec![card] }),
            }
        }
        // "No status" last.
        columns.sort_by_key(|c| c.name == NO_STATUS);
        GhProject {
            title: self.title,
            url: self.url,
            columns,
            avatars: faces.0,
            id: self.id,
            start_field,
            end_field,
            issue_start_field: issue_fields.0.clone(),
            issue_end_field: issue_fields.1.clone(),
        }
    }
}

#[derive(Deserialize)]
struct ReleasesRepo {
    #[serde(flatten)]
    repo: RepoFields,
    releases: Nodes<Release>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    name: Option<String>,
    tag_name: String,
    url: String,
    is_latest: bool,
    is_draft: bool,
    is_prerelease: bool,
    published_at: Option<String>,
    description: Option<String>,
}

impl Release {
    fn into_release(self) -> GhRelease {
        GhRelease {
            name: self.name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| self.tag_name.clone()),
            tag: self.tag_name,
            url: self.url,
            latest: self.is_latest,
            draft: self.is_draft,
            prerelease: self.is_prerelease,
            published_at: self.published_at,
            notes: shorten(self.description.unwrap_or_default(), COMMENT_MAX),
        }
    }
}

/// A thread of the user's GitHub inbox (`GET /repos/…/notifications`: unread ones only).
#[derive(Deserialize)]
struct Notification {
    updated_at: String,
    subject: NotificationSubject,
}

#[derive(Deserialize)]
struct NotificationSubject {
    #[serde(rename = "type")]
    kind: String,
    url: Option<String>,
}

/// The pull requests with unread notifications, by number: when each last moved.
fn unread_pulls(inbox: Vec<Notification>) -> BTreeMap<u32, String> {
    let mut unread = BTreeMap::new();
    for n in inbox.into_iter().filter(|n| n.subject.kind == "PullRequest") {
        let number = n.subject.url.as_deref().and_then(|u| u.rsplit_once("/pulls/")).and_then(|(_, n)| n.parse().ok());
        let Some(number) = number else { continue };
        let at: &mut String = unread.entry(number).or_default();
        if n.updated_at > *at {
            *at = n.updated_at;
        }
    }
    unread
}

#[derive(Deserialize)]
struct Runs {
    workflow_runs: Vec<Run>,
}

#[derive(Deserialize)]
struct Run {
    id: u64,
    name: Option<String>,
    display_title: Option<String>,
    head_branch: Option<String>,
    event: String,
    status: Option<String>,
    conclusion: Option<String>,
    html_url: String,
    created_at: String,
    run_started_at: Option<String>,
    updated_at: Option<String>,
    #[serde(default)]
    pull_requests: Vec<RunPull>,
}

#[derive(Deserialize)]
struct RunPull {
    number: u32,
    base: RunPullBase,
}

#[derive(Deserialize)]
struct RunPullBase {
    repo: RunPullRepo,
}

#[derive(Deserialize)]
struct RunPullRepo {
    /// `https://api.github.com/repos/owner/name`
    url: String,
}

#[derive(Deserialize)]
struct Jobs {
    total_count: usize,
    jobs: Vec<Job>,
}

#[derive(Deserialize)]
struct Job {
    id: u64,
    name: String,
    status: String,
    conclusion: Option<String>,
    html_url: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
    #[serde(default)]
    steps: Vec<JobStep>,
}

#[derive(Deserialize)]
struct JobStep {
    name: String,
    status: String,
    conclusion: Option<String>,
}

impl Job {
    fn into_job(self, run_id: u64) -> GhJob {
        let state = job_state(&self.status, self.conclusion.as_deref());
        let step = self.steps.iter().find(|s| match state {
            "failed" => job_state(&s.status, s.conclusion.as_deref()) == "failed",
            _ => s.status == "in_progress",
        });
        let check = GhCheckRow {
            title: step.map(|s| s.name.clone()),
            name: self.name,
            state: state.into(),
            url: self.html_url,
            workflow: None,
            run_id: Some(run_id),
            // GitHub gives a job still waiting the time it was queued.
            started_at: self.started_at.filter(|_| !matches!(self.status.as_str(), "queued" | "waiting" | "pending")),
            completed_at: self.completed_at,
        };
        GhJob { id: self.id, check }
    }
}

/// `GhCheckRow::state`, from the words GitHub's REST answers use.
fn job_state(status: &str, conclusion: Option<&str>) -> &'static str {
    match (status, conclusion) {
        (s, _) if s != "completed" => "pending",
        (_, Some("success")) => "passed",
        (_, Some("failure" | "timed_out" | "startup_failure" | "action_required")) => "failed",
        _ => "skipped",
    }
}

impl Run {
    /// `repo`: `owner/name`. GitHub also lists pull requests between forks, which are not its own.
    fn into_run(self, repo: &str) -> GhRun {
        let own = |p: &&RunPull| p.base.repo.url.to_lowercase().ends_with(&format!("/repos/{}", repo.to_lowercase()));
        let started = self.run_started_at.unwrap_or(self.created_at);
        let status = self.status.unwrap_or_else(|| "completed".into());
        let duration_secs = match (status.as_str(), &self.updated_at) {
            ("completed", Some(end)) => seconds_between(&started, end),
            _ => None,
        };
        GhRun {
            id: self.id,
            workflow: self.name.unwrap_or_default(),
            title: self.display_title.unwrap_or_default(),
            branch: self.head_branch,
            event: self.event,
            status,
            conclusion: self.conclusion,
            url: self.html_url,
            started_at: started,
            duration_secs,
            pull: self.pull_requests.iter().find(own).map(|p| p.number),
        }
    }
}

/// Seconds between two `YYYY-MM-DDTHH:MM:SSZ` times (GitHub's format).
fn seconds_between(from: &str, to: &str) -> Option<u64> {
    let (a, b) = (epoch(from)?, epoch(to)?);
    (b >= a).then(|| (b - a) as u64)
}

fn epoch(t: &str) -> Option<i64> {
    let t = t.strip_suffix('Z')?;
    let (date, time) = t.split_once('T')?;
    let mut d = date.split('-').map(|x| x.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let mut h = time.split(':').map(|x| x.parse::<i64>().ok());
    let (hh, mm, ss) = (h.next()??, h.next()??, h.next()??);
    // Days since 1970-01-01 (Howard Hinnant's days_from_civil).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + hh * 3600 + mm * 60 + ss)
}

#[cfg(test)]
mod tests {

    #[test]
    fn an_issue_keeps_its_own_dates() {
        let issue: Issue = serde_json::from_value(json!({
            "number": 4, "title": "t", "url": "u", "body": "", "createdAt": "c", "updatedAt": "u",
            "author": {"login": "ann"}, "comments": {"totalCount": 0}, "labels": {"nodes": []},
            "milestone": null, "assignees": {"nodes": []},
            "issueFieldValues": {"nodes": [
                {"__typename": "IssueFieldDateValue", "value": "2027-01-11T00:00:00Z", "field": {"name": "Start date"}},
                {"__typename": "IssueFieldDateValue", "value": "2027-01-15", "field": {"name": "Target date"}}
            ]}
        }))
        .unwrap();
        let defs: Nodes<IssueFieldDef> = serde_json::from_value(json!({"nodes": [
            {"__typename": "IssueFieldSingleSelect"},
            {"__typename": "IssueFieldDate", "id": "A", "name": "Start date"},
            {"__typename": "IssueFieldDate", "id": "B", "name": "Target date"}
        ]}))
        .unwrap();
        let issue = issue.into_issue(&issue_date_fields(defs));
        assert_eq!((issue.start.as_deref(), issue.end.as_deref()), (Some("2027-01-11"), Some("2027-01-15")));
    }

    #[test]
    fn reads_the_cards_dates() {
        let project: Project = serde_json::from_value(json!({
            "id": "PVT_1", "title": "Plan", "url": "u", "closed": false,
            "field": {"options": [{"name": "Todo", "color": "GRAY"}]},
            "fields": {"nodes": [
                {"id": "F_status"},
                {"id": "F_target", "name": "Target date", "dataType": "DATE"},
                {"id": "F_start", "name": "Start date", "dataType": "DATE"},
                {"id": "F_note", "name": "Note", "dataType": "TEXT"}
            ]},
            "items": {"nodes": [
                {"id": "I_1", "isArchived": false, "fieldValueByName": {"name": "Todo"},
                 "fieldValues": {"nodes": [
                    {"__typename": "ProjectV2ItemFieldDateValue", "date": "2027-01-04", "field": {"name": "Start date"}},
                    {"__typename": "ProjectV2ItemFieldDateValue", "date": "2027-01-08", "field": {"name": "Target date"}},
                    {"__typename": "ProjectV2ItemFieldIterationValue", "title": "Sprint 3", "startDate": "2027-01-04", "duration": 14},
                    {"__typename": "ProjectV2ItemFieldTextValue"}
                 ]},
                 "content": {"__typename": "Issue", "number": 1, "title": "a", "url": "u1", "state": "OPEN"}},
                {"id": "I_2", "isArchived": false, "fieldValueByName": {"name": "Todo"},
                 "content": {"__typename": "DraftIssue", "title": "idea"}},
                {"id": "I_3", "isArchived": false, "fieldValueByName": {"name": "Todo"},
                 "fieldValues": {"nodes": [
                    {"__typename": "ProjectV2ItemFieldDateValue", "date": "2027-02-01", "field": {"name": "Start date"}}
                 ]},
                 "content": {"__typename": "Issue", "id": "ISSUE_3", "number": 3, "title": "c", "url": "u3",
                    "state": "OPEN", "milestone": {"title": "M2"},
                    "issueFieldValues": {"nodes": [
                        {"__typename": "IssueFieldDateValue", "value": "2027-01-11", "field": {"name": "Start"}},
                        {"__typename": "IssueFieldDateValue", "value": "2027-01-15", "field": {"name": "Target"}},
                        {"__typename": "IssueFieldSingleSelectValue"}
                    ]}}}
            ]}
        }))
        .unwrap();
        let issue_fields = (
            Some(GhField { id: "IF_s".into(), name: "Start".into() }),
            Some(GhField { id: "IF_t".into(), name: "Target".into() }),
        );
        let p = project.into_project(&issue_fields);
        assert_eq!(p.id.as_deref(), Some("PVT_1"));
        assert_eq!(p.start_field.as_ref().map(|f| f.id.as_str()), Some("F_start"));
        assert_eq!(p.end_field.as_ref().map(|f| f.id.as_str()), Some("F_target"));
        let a = &p.columns[0].items[0];
        assert_eq!((a.id.as_deref(), a.start.as_deref(), a.end.as_deref()), (Some("I_1"), Some("2027-01-04"), Some("2027-01-08")));
        assert_eq!(a.iteration.as_ref().map(|i| (i.title.as_str(), i.duration)), Some(("Sprint 3", 14)));
        let b = &p.columns[0].items[1];
        assert_eq!((b.start.as_ref(), b.end.as_ref()), (None, None));
        // An issue's own dates rule over the board's.
        let c = &p.columns[0].items[2];
        assert_eq!((c.start.as_deref(), c.end.as_deref()), (Some("2027-01-11"), Some("2027-01-15")));
        assert_eq!((c.issue_id.as_deref(), c.milestone.as_deref()), (Some("ISSUE_3"), Some("M2")));
        assert_eq!(p.issue_end_field.as_ref().map(|f| f.id.as_str()), Some("IF_t"));
        // A board with one date field plans with it as the end.
        let one = [BoardField { id: Some("F".into()), name: Some("Due".into()), data_type: Some("DATE".into()) }];
        let (start, end) = date_fields(&one);
        assert_eq!((start, end.map(|f| f.id)), (None, Some("F".into())));
    }

    #[test]
    fn an_issue_read_whole() {
        let json = r#"{"data":{"repository":{"issue":{
          "number":4,"title":"Slow","url":"https://github.com/o/n/issues/4","state":"OPEN","stateReason":"REOPENED",
          "body":"It is slow.","createdAt":"2026-12-01T10:00:00Z","author":{"login":"ana","avatarUrl":"https://avatars.githubusercontent.com/u/1"},
          "labels":{"nodes":[{"name":"bug","color":"d73a4a"}]},"assignees":{"nodes":[{"login":"bo","avatarUrl":"https://avatars.githubusercontent.com/u/2"}]},
          "milestone":{"title":"1.4"},
          "closedByPullRequestsReferences":{"nodes":[{"number":7,"title":"Faster","url":"u7","state":"OPEN"}]},
          "timelineItems":{"filteredCount":6,"nodes":[
            {"__typename":"IssueComment","author":null,"body":"Same here","createdAt":"2026-12-02T10:00:00Z","url":null},
            {"__typename":"CrossReferencedEvent","actor":{"login":"bo"},"createdAt":"2026-12-03T10:00:00Z",
              "source":{"__typename":"PullRequest","number":7,"title":"Faster","url":"u7","state":"OPEN"}},
            {"__typename":"CrossReferencedEvent","actor":{"login":"bo"},"createdAt":"2026-12-03T10:00:00Z","source":{"__typename":"Discussion"}},
            {"__typename":"ClosedEvent","actor":{"login":"ana"},"createdAt":"2026-12-04T10:00:00Z","stateReason":"COMPLETED"},
            {"__typename":"ReopenedEvent","actor":{"login":"ana"},"createdAt":"2026-12-05T10:00:00Z"}
          ]}
        }}}}"#;
        let reply: GraphQl<IssueData> = serde_json::from_str(json).unwrap();
        let issue = reply.data.unwrap().repository.issue.unwrap().into_detail();
        assert_eq!(issue.milestone.as_deref(), Some("1.4"));
        assert_eq!(issue.pulls[0].number, Some(7));
        assert_eq!(issue.assignees, ["bo"]);
        // The mention from a discussion is left out; one event past the ones read.
        assert_eq!(issue.timeline.len(), 4);
        assert_eq!(issue.more_events, 1);
        assert!(matches!(&issue.timeline[0], GhEvent::Comment { author, .. } if author == "ghost"));
        assert!(matches!(&issue.timeline[1], GhEvent::Reference { pull: true, number: 7, .. }));
        assert!(matches!(&issue.timeline[2], GhEvent::State { state, .. } if state == "closed"));
        assert!(matches!(&issue.timeline[3], GhEvent::State { state, .. } if state == "reopened"));
        assert_eq!(issue.avatars.keys().collect::<Vec<_>>(), ["ana", "bo"]);
    }

    #[test]
    fn a_pull_request_read_whole() {
        let json = r#"{"data":{"repository":{
          "viewerPermission":"WRITE","viewerDefaultMergeMethod":"SQUASH","mergeCommitAllowed":true,"squashMergeAllowed":true,
          "rebaseMergeAllowed":false,"deleteBranchOnMerge":true,"pullRequest":{
          "viewerDidAuthor":true,"mergeStateStatus":"DIRTY","number":7,"title":"Faster","url":"https://github.com/o/n/pull/7","state":"OPEN","isDraft":false,
          "body":"Makes it **fast**.","createdAt":"2026-12-01T10:00:00Z","author":{"login":"ana"},
          "headRefName":"fast","baseRefName":"main","headRefOid":"abc1234def","additions":10,"deletions":2,"changedFiles":1,
          "mergeable":"CONFLICTING","reviewDecision":"CHANGES_REQUESTED","allCommits":{"totalCount":3},
          "labels":{"nodes":[{"name":"perf","color":"ff0000"}]},"assignees":{"nodes":[{"login":"ana"}]},
          "reviewRequests":{"nodes":[{"requestedReviewer":{"login":"bo"}},{"requestedReviewer":null}]},
          "latestReviews":{"nodes":[{"state":"CHANGES_REQUESTED","author":{"login":"cy"}}]},
          "reviewThreads":{"nodes":[{"id":"T1","viewerCanReply":true,"viewerCanResolve":false,"viewerCanUnresolve":true,"isResolved":true,"isOutdated":false,"path":"a.rs","line":4,"diffSide":"LEFT",
            "comments":{"nodes":[{"author":{"login":"cy"},"body":"Why?","createdAt":"2026-12-02T10:00:00Z"},
                                 {"author":{"login":"ana"},"body":"Speed.","createdAt":"2026-12-02T11:00:00Z"}]}}]},
          "commits":{"nodes":[{"commit":{"statusCheckRollup":{"contexts":{"nodes":[
            {"__typename":"CheckRun","name":"lint","status":"COMPLETED","conclusion":"SUCCESS","detailsUrl":null,"title":null},
            {"__typename":"CheckRun","name":"docs","status":"COMPLETED","conclusion":"SKIPPED","detailsUrl":null,"title":null},
            {"__typename":"CheckRun","name":"test","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"u","title":"1 failed",
              "startedAt":"2026-12-01T09:00:00Z","completedAt":"2026-12-01T09:02:00Z",
              "checkSuite":{"workflowRun":{"databaseId":42,"workflow":{"name":"CI"}}}}
          ]}}}}]},
          "timelineItems":{"filteredCount":5,"nodes":[
            {"__typename":"PullRequestCommit","commit":{"abbreviatedOid":"abc1234","messageHeadline":"Cache it",
              "committedDate":"2026-12-01T09:00:00Z","author":{"name":"Ana B","user":null}}},
            {"__typename":"PullRequestReview","author":{"login":"cy"},"body":"","state":"COMMENTED",
              "submittedAt":"2026-12-02T10:00:00Z","createdAt":"2026-12-02T10:00:00Z","url":null},
            {"__typename":"PullRequestReview","author":{"login":"cy"},"body":"Not yet.","state":"CHANGES_REQUESTED",
              "submittedAt":"2026-12-02T12:00:00Z","createdAt":"2026-12-02T12:00:00Z","url":null},
            {"__typename":"IssueComment","author":null,"body":"Ping","createdAt":"2026-12-03T10:00:00Z","url":null}
          ]}
        }}}}"#;
        let reply: GraphQl<PullData> = serde_json::from_str(json).unwrap();
        let pull = reply.data.unwrap().repository.into_detail().unwrap();
        assert_eq!(pull.review, GhReview::ChangesRequested);
        assert_eq!(pull.review_requests, ["bo"]);
        assert_eq!(pull.commits, 3);
        // Failed checks first.
        assert_eq!(pull.checks.iter().map(|c| c.state.as_str()).collect::<Vec<_>>(), ["failed", "passed", "skipped"]);
        assert_eq!(pull.checks[0].workflow.as_deref(), Some("CI"));
        assert_eq!(pull.checks[0].completed_at.as_deref(), Some("2026-12-01T09:02:00Z"));
        assert_eq!(pull.checks[0].run_id, Some(42));
        assert_eq!(pull.checks[1].workflow, None);
        // The empty review that only carried line comments is left out; one event past the ones read.
        assert_eq!(pull.timeline.len(), 3);
        assert_eq!(pull.more_events, 1);
        assert!(matches!(&pull.timeline[0], GhEvent::Commit { author, hash, .. } if author == "Ana B" && hash == "abc1234"));
        assert!(matches!(&pull.timeline[1], GhEvent::Review { state, .. } if state == "CHANGES_REQUESTED"));
        assert_eq!(pull.threads[0].comments.len(), 2);
        assert!(pull.threads[0].resolved && pull.threads[0].old_side);
        assert_eq!(pull.head, "abc1234def");
        // Resolved: what counts is the right to open it again.
        assert!(pull.threads[0].can_reply && pull.threads[0].can_resolve);
        // The user's usual way to merge first, the ones the repository allows only.
        let merge = pull.merge.unwrap();
        assert_eq!(merge.methods, [GhMergeMethod::Squash, GhMergeMethod::Merge]);
        assert!(pull.mine && merge.deletes_branch && merge.state == "DIRTY");
    }

    #[test]
    fn a_huge_change_leaves_room_for_the_others() {
        let file = |patch: Option<&str>| GhFile {
            path: "a".into(),
            from: None,
            status: "modified".into(),
            additions: 1,
            deletions: 0,
            patch: patch.map(Into::into),
        };
        let mut files = [file(Some("1234")), file(Some("123456789")), file(None), file(Some("123456"))];
        cap_patches(&mut files, 10);
        assert_eq!(files.map(|f| f.patch.is_some()), [true, false, false, true]);
    }
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_github_page_urls() {
        assert_eq!(slug("https://github.com/julesazema/pastre"), Some(("julesazema", "pastre")));
        assert_eq!(slug("https://github.com/a/b.js/"), Some(("a", "b.js")));
        assert_eq!(slug("https://gitlab.com/a/b"), None);
        assert_eq!(slug("https://github.com/a"), None);
        assert_eq!(slug("https://github.com/a/b/c"), None);
    }

    #[test]
    fn counts_run_durations() {
        assert_eq!(seconds_between("2026-12-17T13:49:46Z", "2026-12-17T14:02:48Z"), Some(782));
        assert_eq!(seconds_between("2026-12-31T23:59:59Z", "2027-01-01T00:00:01Z"), Some(2));
        assert_eq!(epoch("1970-01-01T00:00:00Z"), Some(0));
    }

    #[test]
    fn finds_the_unread_pull_requests() {
        let inbox: Vec<Notification> = serde_json::from_value(json!([
            {"updated_at": "2026-12-17T10:29:03Z", "subject": {"type": "PullRequest", "url": "https://api.github.com/repos/o/n/pulls/190"}},
            {"updated_at": "2026-12-17T13:05:22Z", "subject": {"type": "Issue", "url": "https://api.github.com/repos/o/n/issues/189"}},
            {"updated_at": "2026-12-15T14:53:28Z", "subject": {"type": "CheckSuite", "url": null}}
        ]))
        .unwrap();
        assert_eq!(unread_pulls(inbox), BTreeMap::from([(190, "2026-12-17T10:29:03Z".to_string())]));
    }

    #[test]
    fn sums_up_a_pull_request() {
        let pull: Pull = serde_json::from_value(json!({
            "number": 23, "title": "Swipe", "url": "https://github.com/o/n/pull/23", "isDraft": false,
            "headRefName": "swipe", "baseRefName": "main", "updatedAt": "2026-12-17T14:00:00Z",
            "additions": 3, "deletions": 1, "changedFiles": 2, "author": null,
            "reviewDecision": "CHANGES_REQUESTED", "comments": {"totalCount": 4},
            "reviewRequests": {"nodes": [{"requestedReviewer": null}, {"requestedReviewer": {"login": "me"}}]},
            "latestReviews": {"nodes": [{"state": "CHANGES_REQUESTED", "author": {"login": "ann"}}]},
            "reviewThreads": {"nodes": [
                {"isResolved": true, "path": "a.rs", "line": 1, "comments": {"nodes": [{"author": {"login": "ann"}, "body": "old"}]}},
                {"isResolved": false, "path": "b.rs", "line": 9, "comments": {"nodes": [{"author": {"login": "ann"}, "body": "why?"}]}}
            ]},
            "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": "FAILURE", "contexts": {"nodes": [
                {"__typename": "CheckRun", "name": "test", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://x/1", "title": "1 failed"},
                {"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": null, "title": null},
                {"__typename": "CheckRun", "name": "label", "status": "COMPLETED", "conclusion": "SKIPPED", "detailsUrl": null, "title": null},
                {"__typename": "CheckRun", "name": "e2e", "status": "IN_PROGRESS", "conclusion": null, "detailsUrl": null, "title": null},
                {"__typename": "StatusContext", "context": "ci/old", "state": "SUCCESS", "targetUrl": null, "description": null}
            ]}}}}]}
        }))
        .unwrap();
        let p = pull.into_pull("me");
        assert_eq!(p.author, "ghost");
        assert_eq!(p.checks, GhChecks::Failing);
        assert_eq!((p.passed_checks, p.pending_checks), (2, 1));
        assert_eq!(p.failed_checks[0].name, "test");
        assert_eq!(p.review, GhReview::ChangesRequested);
        assert!(p.review_requested);
        assert_eq!(p.open_threads, [GhThread { path: "b.rs".into(), line: Some(9), author: "ann".into(), body: "why?".into() }]);
    }

    #[test]
    fn lays_a_project_out_by_status() {
        let project: Project = serde_json::from_value(json!({
            "title": "Roadmap", "url": "https://github.com/users/o/projects/1", "closed": false,
            "field": {"options": [{"name": "Todo", "color": "GREEN"}, {"name": "Done", "color": "PURPLE"}]},
            "items": {"nodes": [
                {"isArchived": false, "fieldValueByName": {"name": "Done"}, "content": {"__typename": "Issue", "number": 1, "title": "a", "url": "u1", "state": "CLOSED"}},
                {"isArchived": false, "fieldValueByName": null, "content": {"__typename": "DraftIssue", "title": "idea"}},
                {"isArchived": true, "fieldValueByName": {"name": "Todo"}, "content": {"__typename": "Issue", "number": 2, "title": "old", "url": "u2", "state": "OPEN"}},
                {"isArchived": false, "fieldValueByName": {"name": "Todo"}, "content": {"__typename": "PullRequest", "number": 3, "title": "b", "url": "u3", "state": "OPEN",
                  "assignees": {"nodes": [{"login": "me", "avatarUrl": "https://avatars.githubusercontent.com/u/9"}, {"login": "ann"}]}}},
                {"isArchived": false, "fieldValueByName": {"name": "Todo"}, "content": null}
            ]}
        }))
        .unwrap();
        let p = project.into_project(&(None, None));
        let names: Vec<_> = p.columns.iter().map(|c| (c.name.as_str(), c.items.len())).collect();
        assert_eq!(names, [("Todo", 1), ("Done", 1), ("No status", 1)]);
        assert_eq!(p.columns[0].items[0].kind, "pull");
        assert_eq!(p.columns[0].items[0].assignees, ["me", "ann"]);
        assert!(p.columns[1].items[0].assignees.is_empty());
        // Only the people whose picture GitHub gave.
        assert_eq!(p.avatars.keys().collect::<Vec<_>>(), ["me"]);
    }

    #[test]
    fn a_failed_job_s_log_says_what_went_wrong() {
        let at = |l: &str| format!("2026-12-17T13:41:49.5000303Z {l}\r\n");
        let log: String = ["##[group]Run actions/checkout", "##[endgroup]", "fetched", "##[group]Run npm test", "npm test", "shell: bash",
            "##[endgroup]", "\u{1b}[1m\u{1b}[31mFAIL\u{1b}[0m auth.test.ts", "##[group]Details", "expected 200", "##[endgroup]",
            "##[error]Process completed with exit code 1.", "Post job cleanup.", "##[error]later"].iter().map(|l| at(l)).collect();
        let log = format!("\u{feff}{log}");
        assert_eq!(failure(&log), "FAIL auth.test.ts\nDetails\nexpected 200\nProcess completed with exit code 1.");
        // A long step: its end.
        let long = (0..500).map(|n| at(&format!("line {n}"))).collect::<String>() + &at("##[error]bad");
        let kept = failure(&long);
        assert_eq!((kept.lines().count(), kept.lines().last()), (LOG_LINES, Some("bad")));
        // No error in it, nothing at all, a line without a time.
        assert_eq!((failure(&at("cut short")), failure(""), failure("##[error]é")), ("cut short".into(), String::new(), "é".into()));
    }
}

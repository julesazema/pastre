//! Git worktrees per session: create one for a new session, then merge, delete or
//! keep it when the work is done.
//!
//! Worktrees go next to the repository, in `<repo>.worktrees/<branch>`. Pastre
//! records the ones it creates in `worktrees.json` (state dir), because they outlive
//! sessions. Every git call runs non-interactively; nothing destructive happens to
//! uncommitted or unmerged work without an explicit `force`.

use crate::{fsutil::write_atomic, now_ms, Config};
use pastre_protocol::{RepoInfo, SessionId, WorktreeAction, WorktreeFrom, WorktreeInfo, WorktreePull, WorktreeSpec};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

/// What `worktrees.json` keeps per worktree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub path: PathBuf,
    pub repo: PathBuf,
    pub branch: String,
    pub base: String,
    /// Pastre created the branch (so deleting the worktree deletes it too).
    pub created_branch: bool,
    pub created_at_ms: u64,
    /// The pull request it was made from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull: Option<WorktreePull>,
}

fn registry_path(cfg: &Config) -> PathBuf {
    cfg.state_dir.join("worktrees.json")
}

pub fn load(cfg: &Config) -> Vec<Record> {
    std::fs::read(registry_path(cfg)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn store(cfg: &Config, records: &[Record]) -> Result<()> {
    write_atomic(&registry_path(cfg), &serde_json::to_vec_pretty(records)?)
}

/// The recorded worktree containing `dir`.
pub fn containing(cfg: &Config, dir: &Path) -> Option<Record> {
    load(cfg).into_iter().find(|r| dir.starts_with(&r.path))
}

// ---- git ----------------------------------------------------------------

pub(crate) fn git(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).stdin(Stdio::null());
    // Never prompt, never open an editor, parseable output; ignore any repository
    // the daemon itself might have been started in.
    for var in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"] {
        cmd.env_remove(var);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_EDITOR", "true").env("LC_ALL", "C");
    cmd
}

/// Runs git and returns trimmed stdout, or an error with git's own message.
pub(crate) fn run(dir: &Path, args: &[&str]) -> Result<String> {
    let out = git(dir).args(args).output().context("running git (is it installed?)")?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let message = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
        bail!("git {}: {}", args.first().unwrap_or(&""), message)
    }
}

fn ok(dir: &Path, args: &[&str]) -> bool {
    git(dir).args(args).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

fn current_branch(dir: &Path) -> Option<String> {
    run(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().filter(|b| !b.is_empty())
}

fn branch_exists(dir: &Path, branch: &str) -> bool {
    ok(dir, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")])
}

pub fn repo_info(path: &Path) -> Result<Option<RepoInfo>> {
    ensure!(path.is_dir(), "{} is not a folder", path.display());
    let Ok(out) = run(path, &["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"]) else {
        return Ok(None); // not in a repository (or a bare one)
    };
    let mut lines = out.lines();
    let (Some(toplevel), Some(common)) = (lines.next(), lines.next()) else { return Ok(None) };
    let toplevel = PathBuf::from(toplevel);
    let common = PathBuf::from(common);
    let root = if common.file_name().is_some_and(|n| n == ".git") {
        common.parent().map(Path::to_path_buf).unwrap_or_else(|| toplevel.clone())
    } else {
        toplevel.clone()
    };
    let branches = run(path, &["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"])?
        .lines()
        .map(str::to_owned)
        .collect();
    Ok(Some(RepoInfo { root, head: current_branch(path), toplevel, branches, web_url: remote_web_url(path) }))
}

/// The web page of the repository's `origin` remote (else its first remote).
fn remote_web_url(dir: &Path) -> Option<String> {
    web_url(&run(dir, &["remote", "get-url", &main_remote(dir)?]).ok()?)
}

fn main_remote(dir: &Path) -> Option<String> {
    let remotes = run(dir, &["remote"]).ok()?;
    remotes.lines().find(|r| *r == "origin").or_else(|| remotes.lines().next()).map(str::to_owned)
}

/// A remote URL as a web page: https, ssh, git and scp-like (`git@host:path`)
/// URLs on a host with a domain name. None for local paths and ssh host aliases.
pub fn web_url(remote: &str) -> Option<String> {
    let remote = remote.trim();
    let (host, path) = if let Some((scheme, rest)) = remote.split_once("://") {
        if !["https", "http", "ssh", "git", "git+ssh", "ssh+git"].contains(&scheme) {
            return None;
        }
        let (authority, path) = rest.split_once('/')?;
        let host = authority.rsplit('@').next()?; // drop user[:password]@
        let host = if scheme.starts_with("http") { host } else { host.split(':').next()? }; // drop an ssh port
        (if scheme == "http" { format!("http://{host}") } else { format!("https://{host}") }, path)
    } else {
        // scp-like: [user@]host:path (a ':' before any '/').
        let (authority, path) = remote.split_once(':')?;
        if authority.contains('/') {
            return None;
        }
        (format!("https://{}", authority.rsplit('@').next()?), path)
    };
    let name = host.split("://").nth(1)?;
    if !name.contains('.') || name.starts_with('.') || name.ends_with('.') {
        return None;
    }
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path).trim_end_matches('/');
    if path.is_empty() || path.split('/').any(|part| part.is_empty() || part == "..") {
        return None;
    }
    Some(format!("{host}/{path}"))
}

/// Main folder of the git repository containing `dir` (also from a linked worktree).
pub fn project_root(dir: &Path) -> Option<PathBuf> {
    let out = run(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).ok()?;
    let common = PathBuf::from(out.lines().next()?);
    if common.file_name().is_some_and(|n| n == ".git") {
        common.parent().map(Path::to_path_buf)
    } else {
        run(dir, &["rev-parse", "--show-toplevel"]).ok().map(PathBuf::from)
    }
}

fn validate_branch(dir: &Path, branch: &str) -> Result<()> {
    ensure!(!branch.trim().is_empty(), "branch name is empty");
    ensure!(!branch.starts_with('-'), "branch name can't start with '-'");
    ensure!(ok(dir, &["check-ref-format", "--branch", branch]), "'{branch}' is not a valid branch name");
    Ok(())
}

/// `feature/x` → `feature-x`: one folder per branch.
fn folder_name(branch: &str) -> String {
    branch.chars().map(|c| if c == '/' || c.is_whitespace() { '-' } else { c }).collect()
}

// ---- from GitHub --------------------------------------------------------

/// Where a pull request's last commit is kept.
fn pull_ref(number: u32) -> String {
    format!("refs/pastre/pull/{number}")
}

/// Fetches `refspecs` from the repository's GitHub page, signed in as `gh` is: an ssh
/// remote may need a key only the user's terminal has.
fn fetch_refs(dir: &Path, web_url: &str, refspecs: &[String]) -> Result<()> {
    let helper = format!("credential.https://github.com.helper=!'{}' auth git-credential", crate::github::program().display());
    let out = git(dir)
        .args(["-c", &helper, "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=30"])
        .args(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", &format!("{web_url}.git")])
        .args(refspecs)
        .output()
        .context("running git (is it installed?)")?;
    ensure!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(())
}

/// Reads from GitHub what `create` then starts from. Takes as long as the network: done first,
/// without holding the worktrees.
pub fn fetch(cwd: &Path, spec: &WorktreeSpec) -> Result<()> {
    let Some(from) = &spec.from else { return Ok(()) };
    let repo = repo_info(cwd)?.ok_or_else(|| anyhow!("{} is not inside a git repository", cwd.display()))?;
    let url = repo.web_url.filter(|u| u.starts_with("https://github.com/"));
    let remote = main_remote(cwd);
    let (Some(url), Some(remote)) = (url, remote) else { bail!("this project's repository is not on GitHub") };
    let tracked = |branch: &str| format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
    let base = spec.base.as_deref().map(str::trim).filter(|b| !b.is_empty()).map(tracked);
    let (number, head) = match from {
        WorktreeFrom::Base => {
            if let Some(base) = base {
                if let Err(e) = fetch_refs(cwd, &url, &[base]) {
                    tracing::warn!("starting from the local base, GitHub could not be read: {e:#}");
                }
            }
            return Ok(());
        }
        WorktreeFrom::Pull { number, fork: false } => (number, tracked(spec.branch.trim())),
        WorktreeFrom::Pull { number, .. } | WorktreeFrom::Review { number } => (number, pull_head(*number)),
    };
    let refspecs: Vec<String> = [Some(head), base].into_iter().flatten().collect();
    fetch_refs(cwd, &url, &refspecs).with_context(|| format!("could not get pull request #{number} from GitHub"))
}

fn pull_head(number: u32) -> String {
    format!("+refs/pull/{number}/head:{}", pull_ref(number))
}

/// Reads again the pull request under review in the worktree at `path`.
pub fn fetch_review(cfg: &Config, path: &Path) -> Result<()> {
    let pull = load(cfg).into_iter().find(|r| r.path == path).and_then(|r| r.pull).filter(|p| p.review);
    let number = pull.ok_or_else(|| anyhow!("{} holds no pull request under review", path.display()))?.number;
    let url = repo_info(path)?.and_then(|r| r.web_url).ok_or_else(|| anyhow!("this project's repository is not on GitHub"))?;
    fetch_refs(path, &url, &[pull_head(number)]).with_context(|| format!("could not get pull request #{number} from GitHub"))
}

/// Puts the copy at `path` on the pull request's last commit, keeping files changed there.
fn refresh(path: &Path, number: u32) -> Result<String> {
    run(path, &["reset", "--quiet", "--keep", &pull_ref(number)])
        .with_context(|| format!("the review folder {} has changes in the way", path.display()))?;
    run(path, &["rev-parse", "HEAD"])
}

/// A worktree for a new session.
pub struct Made {
    /// The folder to start in: the same subfolder of the repository as the one asked for.
    pub start: PathBuf,
    /// None: the branch was checked out already, its folder is used.
    pub created: Option<Record>,
}

/// Creates the worktree for a new session started in `cwd`.
pub fn create(cfg: &Config, cwd: &Path, spec: &WorktreeSpec) -> Result<Made> {
    let repo = repo_info(cwd)?.ok_or_else(|| anyhow!("{} is not inside a git repository", cwd.display()))?;
    let branch = spec.branch.trim();
    validate_branch(cwd, branch)?;
    let base = match spec.base.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => b.to_string(),
        None => repo.head.clone().ok_or_else(|| anyhow!("the folder is on a detached HEAD; choose a base branch"))?,
    };
    let prefix = run(cwd, &["rev-parse", "--show-prefix"])?;
    let start_in = |path: &Path| {
        let sub = path.join(&prefix);
        if !prefix.is_empty() && sub.is_dir() { sub } else { path.to_path_buf() }
    };

    // Where a new branch starts, and the branch it follows on GitHub.
    let exists = |rev: &str| ok(cwd, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")]);
    let on_remote = |b: &str| main_remote(cwd).map(|r| format!("refs/remotes/{r}/{b}")).filter(|r| exists(r));
    let (start_point, upstream) = match &spec.from {
        None => (base.clone(), None),
        Some(WorktreeFrom::Base) => {
            // As on GitHub, unless the local one has commits of its own.
            let remote = on_remote(&base).filter(|r| !exists(&base) || ok(cwd, &["merge-base", "--is-ancestor", &base, r]));
            (remote.unwrap_or_else(|| base.clone()), None)
        }
        Some(WorktreeFrom::Pull { number, fork: false }) => {
            let head = on_remote(branch).ok_or_else(|| anyhow!("the branch of pull request #{number} was not read"))?;
            (head.clone(), Some(head))
        }
        Some(WorktreeFrom::Pull { number, .. } | WorktreeFrom::Review { number }) => (pull_ref(*number), None),
    };
    let base = if exists(&base) { base } else { on_remote(&base).unwrap_or(base) };
    // Brought to where the pull request is. Work of one's own on its branch stays as it is.
    let pull_at = |path: &Path| -> Result<Option<WorktreePull>> {
        Ok(match &spec.from {
            Some(WorktreeFrom::Pull { number, .. }) => {
                let _ = run(path, &["merge", "--quiet", "--ff-only", &start_point]);
                Some(WorktreePull { number: *number, review: false, head: run(path, &["rev-parse", &start_point])? })
            }
            Some(WorktreeFrom::Review { number }) => {
                Some(WorktreePull { number: *number, review: true, head: refresh(path, *number)? })
            }
            _ => None,
        })
    };

    if spec.from.is_some() {
        match checkout_of(cwd, branch)? {
            Some(path) if path.is_dir() => {
                let path = path.canonicalize().unwrap_or(path);
                let pull = pull_at(&path)?;
                let mut records = load(cfg);
                match records.iter_mut().find(|r| r.path == path) {
                    Some(r) => r.pull = pull.or(r.pull.take()),
                    None if path == repo.root => {}
                    // Made by hand: known from now on, so that its session shows its branch.
                    None => records.push(Record {
                        path: path.clone(),
                        repo: repo.root,
                        branch: branch.to_string(),
                        base,
                        created_branch: false,
                        created_at_ms: now_ms(),
                        pull,
                    }),
                }
                store(cfg, &records)?;
                return Ok(Made { start: start_in(&path), created: None });
            }
            // Its folder was deleted by hand.
            Some(_) => drop(run(cwd, &["worktree", "prune"])?),
            None => {}
        }
    }

    let parent = repo.root.parent().ok_or_else(|| anyhow!("repository at the filesystem root"))?;
    let repo_name = repo.root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "repo".into());
    let container = parent.join(format!("{repo_name}.worktrees"));
    let mut path = container.join(folder_name(branch));
    for n in 2.. {
        if !path.exists() {
            break;
        }
        path = container.join(format!("{}-{n}", folder_name(branch)));
    }
    std::fs::create_dir_all(&container).with_context(|| format!("creating {}", container.display()))?;

    let path_str = path.to_string_lossy().into_owned();
    let created_branch = !branch_exists(cwd, branch);
    if created_branch {
        ensure!(exists(&start_point), "base '{start_point}' not found");
        let mut args = vec!["worktree", "add"];
        if spec.from.is_some() {
            args.push("--no-track"); // a plain `git push` would otherwise aim at the base
        }
        args.extend(["-b", branch, &path_str, &start_point]);
        run(cwd, &args)?;
        if let Some(upstream) = upstream.as_deref().and_then(|u| u.strip_prefix("refs/remotes/")) {
            let _ = run(cwd, &["branch", "--quiet", "--set-upstream-to", upstream, branch]);
        }
    } else {
        run(cwd, &["worktree", "add", &path_str, branch])?;
    }
    let pull = pull_at(&path)?;
    let record = Record {
        path: path.canonicalize().unwrap_or(path.clone()),
        repo: repo.root,
        branch: branch.to_string(),
        base,
        created_branch,
        created_at_ms: now_ms(),
        pull,
    };
    let mut records = load(cfg);
    records.retain(|r| r.path != record.path);
    records.push(record.clone());
    store(cfg, &records)?;

    Ok(Made { start: start_in(&record.path), created: Some(record) })
}

/// Commits of `branch` found nowhere else: not in the base, on a remote or in a pull request read.
fn unsaved(r: &Record, branch: &str) -> Result<u32> {
    let count = run(&r.path, &["rev-list", "--count", branch, "--not", &r.base, "--remotes", "--glob=refs/pastre/*"])?;
    Ok(count.trim().parse().unwrap_or(0))
}

fn counts(r: &Record) -> Result<(u32, u32, u32)> {
    let changes = run(&r.path, &["status", "--porcelain"])?.lines().count() as u32;
    let branch = current_branch(&r.path).unwrap_or_else(|| r.branch.clone());
    let lr = run(&r.path, &["rev-list", "--left-right", "--count", &format!("{}...{}", r.base, branch)])
        .with_context(|| format!("comparing with '{}'", r.base))?;
    let mut it = lr.split_whitespace().map(|n| n.parse::<u32>().unwrap_or(0));
    let (behind, ahead) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    Ok((changes, ahead, behind))
}

pub fn status(r: &Record, sessions: Vec<SessionId>) -> WorktreeInfo {
    let exists = r.path.join(".git").exists();
    let (counts, error) = if exists {
        match counts(r) {
            Ok(c) => (c, None),
            Err(e) => ((0, 0, 0), Some(format!("{e:#}"))),
        }
    } else {
        ((0, 0, 0), Some("the folder no longer exists".into()))
    };
    WorktreeInfo {
        path: r.path.clone(),
        repo: r.repo.clone(),
        branch: current_branch(&r.path).unwrap_or_else(|| r.branch.clone()),
        base: r.base.clone(),
        created_at_ms: r.created_at_ms,
        exists,
        changes: counts.0,
        ahead: counts.1,
        behind: counts.2,
        unsaved: exists.then(|| unsaved(r, "HEAD").ok()).flatten(),
        pull: r.pull.clone(),
        sessions,
        error,
    }
}

/// Where `branch` is checked out, if anywhere.
fn checkout_of(repo: &Path, branch: &str) -> Result<Option<PathBuf>> {
    let list = run(repo, &["worktree", "list", "--porcelain"])?;
    let mut path = None;
    for line in list.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            path = Some(PathBuf::from(p));
        } else if line.strip_prefix("branch refs/heads/") == Some(branch) {
            return Ok(path);
        }
    }
    Ok(None)
}

fn merge(r: &Record, commit_message: Option<&str>) -> Result<String> {
    let (changes, ahead, _) = counts(r)?;
    if changes > 0 {
        let message = commit_message
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .ok_or_else(|| anyhow!("{changes} uncommitted change(s) in the worktree: commit them first"))?;
        run(&r.path, &["add", "--all"])?;
        run(&r.path, &["commit", "--quiet", "-m", message])?;
    }
    let branch = current_branch(&r.path).unwrap_or_else(|| r.branch.clone());
    if ahead == 0 && changes == 0 {
        return Ok(format!("nothing to merge: '{}' has no commits that '{}' lacks", branch, r.base));
    }
    match checkout_of(&r.repo, &r.base)? {
        Some(target) => {
            let dirty = run(&target, &["status", "--porcelain", "--untracked-files=no"])?;
            ensure!(
                dirty.is_empty(),
                "'{}' is checked out in {} with uncommitted changes; commit or stash them first",
                r.base,
                target.display()
            );
            if let Err(e) = run(&target, &["merge", "--no-edit", &branch]) {
                let _ = run(&target, &["merge", "--abort"]);
                bail!("merge failed and was undone; merge by hand in {} ({e:#})", target.display());
            }
            Ok(format!("merged '{branch}' into '{}' in {}", r.base, target.display()))
        }
        None => {
            // Not checked out anywhere: only a fast-forward is possible.
            ensure!(
                ok(&r.repo, &["merge-base", "--is-ancestor", &r.base, &branch]),
                "'{}' isn't checked out anywhere and has diverged: check it out to merge",
                r.base
            );
            let sha = run(&r.path, &["rev-parse", &branch])?;
            let old = run(&r.repo, &["rev-parse", &r.base])?;
            run(&r.repo, &["update-ref", &format!("refs/heads/{}", r.base), &sha, &old])?;
            Ok(format!("fast-forwarded '{}' to '{branch}'", r.base))
        }
    }
}

fn delete(r: &Record, force: bool) -> Result<String> {
    let mut lost = Vec::new();
    if r.path.join(".git").exists() {
        let (changes, ahead, _) = counts(r).unwrap_or((0, 0, 0));
        if changes > 0 {
            lost.push(format!("{changes} uncommitted change(s)"));
        }
        let commits = if ahead > 0 { unsaved(r, "HEAD").unwrap_or(ahead) } else { 0 };
        if commits > 0 && r.created_branch {
            lost.push(format!("{commits} commit(s) not in '{}'", r.base));
        }
        ensure!(force || lost.is_empty(), "the worktree has {}; delete anyway to lose them", lost.join(" and "));
        let path = r.path.to_string_lossy();
        let mut args = vec!["worktree", "remove"];
        if force {
            args.extend(["--force", "--force"]); // twice: also when locked
        }
        args.push(&path);
        run(&r.repo, &args)?;
    }
    let _ = run(&r.repo, &["worktree", "prune"]);
    if let Some(container) = r.path.parent() {
        let _ = std::fs::remove_dir(container); // only succeeds when empty
    }
    if r.created_branch && branch_exists(&r.repo, &r.branch) {
        // Unmerged commits were checked above (or the user forced it).
        run(&r.repo, &["branch", "-D", &r.branch])?;
        if let Some(pull) = &r.pull {
            let _ = run(&r.repo, &["update-ref", "-d", &pull_ref(pull.number)]);
        }
        Ok(format!("deleted the worktree and branch '{}'", r.branch))
    } else {
        Ok("deleted the worktree".into())
    }
}

/// Applies `action` to the recorded worktree at `path`. `live` lists the running
/// sessions inside it; merging or deleting under a running agent is refused.
pub fn act(cfg: &Config, path: &Path, action: &WorktreeAction, live: &[SessionId]) -> Result<(Option<Record>, String)> {
    let mut records = load(cfg);
    let i = records
        .iter()
        .position(|r| r.path == path)
        .ok_or_else(|| anyhow!("{} is not a worktree created by Pastre", path.display()))?;
    let mut r = records[i].clone();
    if !matches!(action, WorktreeAction::Forget | WorktreeAction::Refresh) {
        ensure!(live.is_empty(), "{} session(s) still running in this worktree: stop them first", live.len());
    }
    let (keep, message) = match action {
        WorktreeAction::Forget => (false, "Pastre no longer tracks this worktree; it was left on disk".to_string()),
        WorktreeAction::Delete { force } => (false, delete(&r, *force)?),
        WorktreeAction::Refresh => {
            let pull = r.pull.as_mut().filter(|p| p.review).ok_or_else(|| anyhow!("no pull request under review here"))?;
            pull.head = refresh(&r.path, pull.number)?;
            records[i] = r.clone();
            store(cfg, &records)?;
            (true, "the review folder has the pull request's last commits".to_string())
        }
        WorktreeAction::Merge { commit_message, delete: then_delete } => {
            let merged = merge(&r, commit_message.as_deref())?;
            if *then_delete {
                (false, format!("{merged}; {}", delete(&r, false)?))
            } else {
                (true, merged)
            }
        }
    };
    if !keep {
        records.remove(i);
        store(cfg, &records)?;
    }
    Ok((keep.then_some(r), message))
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn sh(dir: &Path, script: &str) {
        let out = Command::new("sh").arg("-c").arg(script).current_dir(dir).env("LC_ALL", "C").output().unwrap();
        assert!(out.status.success(), "{script}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A repository `proj` on `main` with one commit, inside a temp dir.
    fn repo() -> (tempfile::TempDir, Config, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        std::fs::create_dir_all(root.join("src/deep")).unwrap();
        sh(
            &root,
            "git init -q -b main && git config user.name T && git config user.email t@example.com \
             && git config commit.gpgsign false && echo one > a.txt && echo x > src/deep/f.txt \
             && git add -A && git commit -qm init",
        );
        let cfg = Config::in_dir(&dir.path().join("hub"), "/bin/true".into());
        (dir, cfg, root.canonicalize().unwrap())
    }

    fn spec(branch: &str) -> WorktreeSpec {
        WorktreeSpec { branch: branch.into(), base: None, from: None }
    }

    fn create(cfg: &Config, cwd: &Path, spec: &WorktreeSpec) -> Result<(Record, PathBuf)> {
        super::create(cfg, cwd, spec).map(|m| (m.created.unwrap(), m.start))
    }

    #[test]
    fn remote_urls_become_web_pages() {
        let gh = Some("https://github.com/me/app".to_string());
        for url in [
            "git@github.com:me/app.git",
            "git@github.com:me/app",
            "github.com:me/app.git/",
            "ssh://git@github.com/me/app.git",
            "ssh://git@github.com:22/me/app.git",
            "git+ssh://git@github.com/me/app.git",
            "git://github.com/me/app.git",
            "https://github.com/me/app.git",
            "https://me:token@github.com/me/app",
            " https://github.com/me/app/ ",
        ] {
            assert_eq!(web_url(url), gh, "{url}");
        }
        assert_eq!(web_url("git@gitlab.com:group/sub/app.git").as_deref(), Some("https://gitlab.com/group/sub/app"));
        assert_eq!(web_url("https://git.example.org:8443/a/b.git").as_deref(), Some("https://git.example.org:8443/a/b"));
        assert_eq!(web_url("http://intranet.example/a/b").as_deref(), Some("http://intranet.example/a/b"));
        for url in [
            "/srv/git/app.git",
            "../app.git",
            "file:///srv/git/app.git",
            "gh:me/app.git",
            "work-github:me/app",
            "https://github.com/",
            "git@github.com:",
            "ftp://example.com/a",
            "C:/repos/app",
        ] {
            assert_eq!(web_url(url), None, "{url}");
        }
    }

    #[test]
    fn repo_info_reads_the_remote_page() {
        let (_dir, _cfg, root) = repo();
        assert_eq!(repo_info(&root).unwrap().unwrap().web_url, None);
        sh(&root, "git remote add upstream git@codeberg.org:them/proj.git");
        assert_eq!(repo_info(&root).unwrap().unwrap().web_url.as_deref(), Some("https://codeberg.org/them/proj"));
        sh(&root, "git remote add origin git@github.com:me/proj.git");
        assert_eq!(repo_info(&root.join("src")).unwrap().unwrap().web_url.as_deref(), Some("https://github.com/me/proj"));
    }

    #[test]
    fn repo_info_finds_root_from_a_worktree() {
        let (dir, cfg, root) = repo();
        assert_eq!(repo_info(dir.path()).unwrap(), None);
        let info = repo_info(&root.join("src")).unwrap().unwrap();
        assert_eq!((info.root.clone(), info.head.as_deref()), (root.clone(), Some("main")));
        let (r, _) = create(&cfg, &root, &spec("feat/x")).unwrap();
        let from_wt = repo_info(&r.path).unwrap().unwrap();
        assert_eq!(from_wt.root, root);
        assert_eq!(from_wt.toplevel, r.path);
        assert_eq!(from_wt.head.as_deref(), Some("feat/x"));
        assert!(from_wt.branches.contains(&"main".to_string()));
    }

    #[test]
    fn create_places_worktree_next_to_repo_and_keeps_subfolder() {
        let (_dir, cfg, root) = repo();
        let (r, start) = create(&cfg, &root.join("src/deep"), &spec("feat/login")).unwrap();
        assert_eq!(r.path, root.parent().unwrap().join("proj.worktrees/feat-login"));
        assert_eq!(start, r.path.join("src/deep"));
        assert_eq!((r.base.as_str(), r.created_branch), ("main", true));
        assert_eq!(containing(&cfg, &start).unwrap().path, r.path);
        // Same branch name again: git refuses (already checked out), nothing recorded.
        assert!(create(&cfg, &root, &spec("feat/login")).is_err());
        assert_eq!(load(&cfg).len(), 1);
        assert!(create(&cfg, &root, &spec("bad..name")).is_err());
    }

    #[test]
    fn merge_commits_leftovers_then_delete_cleans_up() {
        let (_dir, cfg, root) = repo();
        let (r, _) = create(&cfg, &root, &spec("work")).unwrap();
        sh(&r.path, "echo two >> a.txt && echo new > b.txt");
        let st = status(&r, vec![]);
        assert_eq!((st.changes, st.ahead, st.error.clone()), (2, 0, None));

        let merge = |msg: Option<&str>, delete| WorktreeAction::Merge { commit_message: msg.map(Into::into), delete };
        let err = act(&cfg, &r.path, &merge(None, true), &[]).unwrap_err().to_string();
        assert!(err.contains("uncommitted"), "{err}");
        assert!(act(&cfg, &r.path, &merge(Some("x"), true), &[uuid::Uuid::nil()]).is_err(), "live session");

        let (kept, message) = act(&cfg, &r.path, &merge(Some("agent work"), true), &[]).unwrap();
        assert!(kept.is_none(), "{message}");
        assert_eq!(std::fs::read_to_string(root.join("b.txt")).unwrap(), "new\n");
        assert!(!r.path.exists());
        assert!(!branch_exists(&root, "work"));
        assert!(load(&cfg).is_empty());
        assert!(!r.path.parent().unwrap().exists(), "empty proj.worktrees removed");
    }

    #[test]
    fn delete_refuses_to_lose_work_unless_forced() {
        let (_dir, cfg, root) = repo();
        let (r, _) = create(&cfg, &root, &spec("wip")).unwrap();
        sh(&r.path, "echo y > c.txt && git add -A && git commit -qm wip");
        let err = act(&cfg, &r.path, &WorktreeAction::Delete { force: false }, &[]).unwrap_err().to_string();
        assert!(err.contains("1 commit(s) not in 'main'"), "{err}");
        assert!(r.path.exists());
        act(&cfg, &r.path, &WorktreeAction::Delete { force: true }, &[]).unwrap();
        assert!(!r.path.exists() && !branch_exists(&root, "wip"));
    }

    #[test]
    fn conflicting_merge_is_undone_and_dirty_target_refused() {
        let (_dir, cfg, root) = repo();
        let (r, _) = create(&cfg, &root, &spec("clash")).unwrap();
        sh(&r.path, "echo theirs > a.txt && git commit -qam theirs");
        sh(&root, "echo ours > a.txt && git commit -qam ours");
        let merge = WorktreeAction::Merge { commit_message: None, delete: true };
        let err = act(&cfg, &r.path, &merge, &[]).unwrap_err().to_string();
        assert!(err.contains("merge failed and was undone"), "{err}");
        assert!(run(&root, &["status", "--porcelain"]).unwrap().is_empty(), "main checkout left clean");
        assert!(r.path.exists() && load(&cfg).len() == 1, "worktree kept");

        sh(&root, "echo local > a.txt");
        let err = act(&cfg, &r.path, &merge, &[]).unwrap_err().to_string();
        assert!(err.contains("uncommitted changes"), "{err}");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "local\n");
    }

    #[test]
    fn base_not_checked_out_is_fast_forwarded() {
        let (_dir, cfg, root) = repo();
        sh(&root, "git branch develop && git checkout -q -b other");
        let (r, _) = create(&cfg, &root, &WorktreeSpec { base: Some("develop".into()), ..spec("topic") }).unwrap();
        sh(&r.path, "echo t > t.txt && git add -A && git commit -qm topic");
        let (kept, message) =
            act(&cfg, &r.path, &WorktreeAction::Merge { commit_message: None, delete: false }, &[]).unwrap();
        assert!(message.contains("fast-forwarded"), "{message}");
        assert_eq!(kept.unwrap().path, r.path);
        assert_eq!(run(&root, &["rev-parse", "develop"]).unwrap(), run(&root, &["rev-parse", "topic"]).unwrap());
        act(&cfg, &r.path, &WorktreeAction::Forget, &[]).unwrap();
        assert!(load(&cfg).is_empty() && r.path.exists());
    }

    /// `repo()` with a GitHub remote that is a folder: pull request 7 (branch `fix`), then one commit on `main`.
    fn on_github() -> (tempfile::TempDir, Config, PathBuf, PathBuf) {
        let (dir, cfg, root) = repo();
        let hub = dir.path().join("github.git");
        let hub_url = hub.display();
        sh(
            &root,
            &format!(
                "git clone -q --bare . {hub_url} && git config url.{hub_url}.insteadOf https://github.com/me/proj.git \
                 && git remote add origin git@github.com:me/proj.git && git clone -q {hub_url} ../other && cd ../other \
                 && git config user.name O && git config user.email o@example.com && git config commit.gpgsign false \
                 && git checkout -q -b fix && echo fixed > a.txt && git commit -qam fix \
                 && git push -q origin fix fix:refs/pull/7/head \
                 && git checkout -q main && echo later > later.txt && git add -A && git commit -qm later && git push -q origin main",
            ),
        );
        let other = dir.path().join("other").canonicalize().unwrap();
        (dir, cfg, root, other)
    }

    fn start(cfg: &Config, root: &Path, branch: &str, from: WorktreeFrom) -> Result<Made> {
        let spec = WorktreeSpec { branch: branch.into(), base: Some("main".into()), from: Some(from) };
        fetch(root, &spec)?;
        super::create(cfg, root, &spec)
    }

    #[test]
    fn a_new_branch_starts_from_github_s_base() {
        let (dir, cfg, root, _) = on_github();
        let made = start(&cfg, &root, "issue-1", WorktreeFrom::Base).unwrap();
        assert!(made.start.join("later.txt").exists(), "main as on GitHub, not as it was here");
        assert!(!root.join("later.txt").exists(), "the main checkout does not move");
        assert_eq!(made.created.unwrap().base, "main");
        // Again: its folder is there already.
        let again = start(&cfg, &root, "issue-1", WorktreeFrom::Base).unwrap();
        assert!(again.created.is_none() && again.start == made.start && load(&cfg).len() == 1);
        // Commits of one's own on the base, or no network: from the local base.
        sh(&root, "echo mine > mine.txt && git add -A && git commit -qm mine");
        assert!(start(&cfg, &root, "issue-2", WorktreeFrom::Base).unwrap().start.join("mine.txt").exists());
        std::fs::remove_dir_all(dir.path().join("github.git")).unwrap();
        assert!(start(&cfg, &root, "issue-3", WorktreeFrom::Base).is_ok());
        let err = start(&cfg, &root, "review-7", WorktreeFrom::Review { number: 7 }).err().unwrap();
        assert!(format!("{err:#}").contains("could not get pull request #7"), "{err:#}");
    }

    #[test]
    fn a_pull_request_to_work_on_has_its_branch_up_to_date() {
        let (_dir, cfg, root, other) = on_github();
        // An older copy of its branch is here.
        sh(&root, "git branch fix");
        let from = WorktreeFrom::Pull { number: 7, fork: false };
        let made = start(&cfg, &root, "fix", from.clone()).unwrap();
        let read = |p: &Path| std::fs::read_to_string(p.join("a.txt")).unwrap();
        assert_eq!(read(&made.start), "fixed\n");
        let r = made.created.unwrap();
        assert!(!r.created_branch && r.pull.as_ref().is_some_and(|p| p.number == 7 && !p.review));
        // It moves, the folder is still there: brought up to date.
        sh(&other, "git checkout -q fix && echo better > a.txt && git commit -qam better && git push -q origin fix");
        let again = start(&cfg, &root, "fix", from.clone()).unwrap();
        assert!(again.created.is_none() && read(&again.start) == "better\n");
        // Work not pushed: nothing is thrown away.
        sh(&r.path, "git config user.name T && echo mine > a.txt && git commit -qam mine");
        assert_eq!(read(&start(&cfg, &root, "fix", from).unwrap().start), "mine\n");
        assert_eq!(status(&r, vec![]).unsaved, Some(1));

        // From a fork, on a branch of its own; one here for the first time follows GitHub's.
        let fork = start(&cfg, &root, "pr-7", WorktreeFrom::Pull { number: 7, fork: true }).unwrap();
        assert_eq!(read(&fork.start), "fixed\n");
        act(&cfg, &r.path, &WorktreeAction::Delete { force: true }, &[]).unwrap();
        sh(&root, "git branch -D fix");
        let made = start(&cfg, &root, "fix", WorktreeFrom::Pull { number: 7, fork: false }).unwrap();
        assert_eq!(run(&made.start, &["rev-parse", "--abbrev-ref", "@{u}"]).unwrap(), "origin/fix");
        assert_eq!(status(&made.created.unwrap(), vec![]).unsaved, Some(0), "its commits are on GitHub");
    }

    #[test]
    fn a_review_reads_a_copy_then_the_new_commits() {
        let (_dir, cfg, root, other) = on_github();
        let made = start(&cfg, &root, "review-7", WorktreeFrom::Review { number: 7 }).unwrap();
        let r = made.created.unwrap();
        let head = r.pull.clone().unwrap().head;
        assert_eq!(head, run(&other, &["rev-parse", "fix"]).unwrap());
        assert!(run(&r.path, &["rev-parse", "--abbrev-ref", "@{u}"]).is_err(), "a push has nowhere to go");
        // Rewritten since, while the session runs.
        sh(&other, "git checkout -q fix && echo again > a.txt && git commit -qa --amend -m again && git push -qf origin fix:refs/pull/7/head");
        fetch_review(&cfg, &r.path).unwrap();
        let (kept, _) = act(&cfg, &r.path, &WorktreeAction::Refresh, &[uuid::Uuid::nil()]).unwrap();
        assert_ne!(kept.unwrap().pull.unwrap().head, head);
        assert_eq!(std::fs::read_to_string(r.path.join("a.txt")).unwrap(), "again\n");
        // Nothing of it is only here: deleted without a word.
        act(&cfg, &r.path, &WorktreeAction::Delete { force: false }, &[]).unwrap();
        assert!(!branch_exists(&root, "review-7") && run(&root, &["for-each-ref", "refs/pastre"]).unwrap().is_empty());
    }
}

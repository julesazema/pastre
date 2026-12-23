//! Agent conversations already on this computer, to resume them in a session.
//!
//! - claude keeps one transcript per conversation in
//!   `~/.claude/projects/<folder>/<id>.jsonl` (JSON lines: messages with `cwd`,
//!   `gitBranch`, and `ai-title` / `custom-title` lines). Transcripts can reach
//!   100 MB, so only their first and last chunks are read.
//! - agy logs every prompt in `~/.gemini/antigravity-cli/history.jsonl` with its
//!   `conversationId` and `workspace`; conversations live in `conversations/<id>.db`.
//!
//! Read-only: nothing here writes to the agents' files.

use crate::Config;
use pastre_protocol::{activity::{one_line, without_paste_tags}, AgentKind, Conversation};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Bytes read from each end of a transcript.
const CHUNK: u64 = 512 * 1024;
const RECENT: Duration = Duration::from_secs(120);
const TITLE_MAX: usize = 120;

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn recently(t: SystemTime) -> bool {
    SystemTime::now().duration_since(t).is_ok_and(|age| age < RECENT)
}

/// Complete JSON lines from `start` (a partial first line is skipped unless at 0).
fn read_lines(file: &mut File, start: u64, len: u64) -> Vec<Value> {
    let mut buf = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err() || file.take(len).read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    lines.iter().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// The text a user typed, or None for tool results, commands and other wrappers.
fn user_text(line: &Value) -> Option<String> {
    if line.get("type")?.as_str()? != "user" || line.get("isMeta").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let content = line.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let text = without_paste_tags(&text);
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.starts_with('<') || trimmed.starts_with("Caveat:") {
        return None;
    }
    Some(trimmed.to_string())
}

fn claude_transcript(path: &Path) -> Option<Conversation> {
    let id = path.file_stem()?.to_str()?.to_string();
    let mut file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let modified = meta.modified().ok()?;
    let size = meta.len();

    let head = read_lines(&mut file, 0, CHUNK);
    let tail = if size > CHUNK { read_lines(&mut file, size - CHUNK, CHUNK) } else { Vec::new() };
    let all = || head.iter().chain(tail.iter());

    let cwd = all().find_map(|l| l.get("cwd").and_then(Value::as_str)).map(PathBuf::from)?;
    let branch = all()
        .filter_map(|l| l.get("gitBranch").and_then(Value::as_str))
        .filter(|b| !b.is_empty() && *b != "HEAD")
        .last()
        .map(str::to_owned);
    let custom = all().filter_map(|l| l.get("customTitle").and_then(Value::as_str)).last();
    let generated = all().filter_map(|l| l.get("aiTitle").and_then(Value::as_str)).last();
    let first_prompt = head.iter().find_map(user_text);
    let title = custom.map(str::to_owned).or(generated.map(str::to_owned)).or(first_prompt)?;

    Some(Conversation {
        agent: AgentKind::Claude,
        id,
        cwd,
        title: one_line(&title, TITLE_MAX),
        last_active_ms: ms(modified),
        branch,
        recently_active: recently(modified),
        open_in: None,
    })
}

fn claude(dir: &Path) -> Vec<(SystemTime, PathBuf)> {
    let Ok(projects) = std::fs::read_dir(dir.join("projects")) else { return Vec::new() };
    let mut files = Vec::new();
    for project in projects.flatten() {
        let Ok(entries) = std::fs::read_dir(project.path()) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "jsonl") {
                if let Ok(modified) = entry.metadata().and_then(|m| m.modified()) {
                    files.push((modified, path));
                }
            }
        }
    }
    files
}

fn agy(dir: &Path) -> Vec<Conversation> {
    let Ok(text) = std::fs::read_to_string(dir.join("history.jsonl")) else { return Vec::new() };
    struct Acc {
        cwd: PathBuf,
        title: Option<String>,
        last: u64,
    }
    let mut by_id: HashMap<String, Acc> = HashMap::new();
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(id) = v.get("conversationId").and_then(Value::as_str) else { continue };
        let at = v.get("timestamp").and_then(Value::as_u64).unwrap_or(0);
        let workspace = v.get("workspace").and_then(Value::as_str).unwrap_or("");
        let workspace = workspace.strip_prefix("file://").unwrap_or(workspace);
        let prompt = v
            .get("display")
            .and_then(Value::as_str)
            .filter(|_| v.get("type").and_then(Value::as_str) != Some("slash_command"))
            .filter(|d| !d.trim().is_empty() && !d.trim_start().starts_with('/'));
        let acc = by_id.entry(id.to_string()).or_insert(Acc { cwd: workspace.into(), title: None, last: 0 });
        if acc.title.is_none() {
            acc.title = prompt.map(str::to_owned);
        }
        acc.last = acc.last.max(at);
    }
    by_id
        .into_iter()
        .filter_map(|(id, acc)| {
            // Only conversations agy still has.
            let db = dir.join("conversations").join(format!("{id}.db"));
            let modified = db.metadata().and_then(|m| m.modified()).ok()?;
            Some(Conversation {
                agent: AgentKind::Agy,
                cwd: acc.cwd,
                title: one_line(acc.title.as_deref().unwrap_or("(no prompt)"), TITLE_MAX),
                last_active_ms: acc.last.max(ms(modified)),
                branch: None,
                recently_active: recently(modified),
                open_in: None,
                id,
            })
        })
        .collect()
}

/// Conversations of `agent` (all agents if None) started in `under` or below, most
/// recent first.
/// claude has a transcript for conversation `id`: it writes one only once the
/// first message is sent, and `claude --resume` fails without it.
pub fn claude_has(cfg: &Config, id: &str) -> bool {
    if id.is_empty() || id.contains(['/', '\\']) || id.starts_with('.') {
        return false;
    }
    let Ok(projects) = std::fs::read_dir(cfg.claude_dir.join("projects")) else { return false };
    let file = format!("{id}.jsonl");
    projects.flatten().any(|p| p.path().join(&file).is_file())
}

pub fn list(cfg: &Config, agent: Option<AgentKind>, under: Option<&Path>, limit: usize) -> Vec<Conversation> {
    let wanted = |kind: AgentKind| agent.is_none_or(|a| a == kind);
    let inside = |c: &Conversation| under.is_none_or(|u| c.cwd.starts_with(u));
    let mut found: Vec<Conversation> = Vec::new();

    if wanted(AgentKind::Claude) {
        let mut files = claude(&cfg.claude_dir);
        files.sort_by(|a, b| b.0.cmp(&a.0));
        let mut kept = 0;
        for (_, path) in files {
            if kept == limit {
                break;
            }
            if let Some(c) = claude_transcript(&path).filter(|c| inside(c)) {
                found.push(c);
                kept += 1;
            }
        }
    }
    if wanted(AgentKind::Agy) {
        found.extend(agy(&cfg.agy_dir).into_iter().filter(|c| inside(c)));
    }
    found.sort_by(|a, b| b.last_active_ms.cmp(&a.last_active_ms));
    found.truncate(limit);
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg(dir: &Path) -> Config {
        Config::in_dir(dir, "/bin/true".into())
    }

    fn write_lines(path: &Path, lines: &[Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn finds_claude_transcripts_with_titles_and_filters() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = cfg(dir.path());
        let projects = cfg.claude_dir.join("projects");
        write_lines(
            &projects.join("-p-one/11111111-aaaa.jsonl"),
            &[
                json!({"type": "user", "cwd": "/p/one", "gitBranch": "main", "message": {"content": "<command-name>/clear</command-name>"}}),
                json!({"type": "user", "cwd": "/p/one", "message": {"content": [{"type": "text", "text": "Fix the login bug\nplease"}]}}),
                json!({"type": "ai-title", "aiTitle": "Old title"}),
                json!({"type": "ai-title", "aiTitle": "Login bug fix"}),
            ],
        );
        write_lines(
            &projects.join("-p-two/22222222-bbbb.jsonl"),
            &[json!({"type": "user", "cwd": "/p/two", "message": {"content": "Add tests"}})],
        );
        write_lines(&projects.join("-p-two/33333333-empty.jsonl"), &[json!({"type": "mode", "mode": "x"})]);
        // Subagent transcripts in subfolders are not conversations of their own.
        write_lines(&projects.join("-p-two/22222222-bbbb/sub.jsonl"), &[json!({"cwd": "/p/two", "aiTitle": "sub"})]);

        let all = list(&cfg, None, None, 10);
        let titles: Vec<_> = all.iter().map(|c| (c.id.as_str(), c.title.as_str())).collect();
        assert_eq!(all.len(), 2, "{titles:?}");
        let one = all.iter().find(|c| c.id == "11111111-aaaa").unwrap();
        assert_eq!((one.title.as_str(), one.branch.as_deref()), ("Login bug fix", Some("main")));
        assert!(one.recently_active);
        let two = all.iter().find(|c| c.id == "22222222-bbbb").unwrap();
        assert_eq!(two.title, "Add tests");

        let only = list(&cfg, Some(AgentKind::Claude), Some(Path::new("/p/two")), 10);
        assert_eq!(only.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["22222222-bbbb"]);
        assert!(list(&cfg, Some(AgentKind::Agy), None, 10).is_empty());
        assert_eq!(list(&cfg, None, None, 1).len(), 1);
    }

    #[test]
    fn reads_only_the_ends_of_big_transcripts() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = cfg(dir.path());
        let path = cfg.claude_dir.join("projects/-big/big-id.jsonl");
        let filler = json!({"type": "assistant", "message": {"content": "x".repeat(1000)}});
        let mut lines = vec![json!({"type": "user", "cwd": "/big", "message": {"content": "First prompt"}})];
        lines.extend(std::iter::repeat_n(filler, 3000)); // ~3 MB
        lines.push(json!({"type": "custom-title", "customTitle": "Named by me"}));
        write_lines(&path, &lines);
        let c = list(&cfg, None, None, 10).pop().unwrap();
        assert_eq!((c.title.as_str(), c.cwd.to_str()), ("Named by me", Some("/big")));
    }

    #[test]
    fn finds_agy_conversations_from_history() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = cfg(dir.path());
        write_lines(
            &cfg.agy_dir.join("history.jsonl"),
            &[
                json!({"display": "no conversation yet", "timestamp": 1, "workspace": "/w"}),
                json!({"display": "/model", "timestamp": 2, "workspace": "/w", "conversationId": "c1", "type": "slash_command"}),
                json!({"display": "Refactor the parser", "timestamp": 3, "workspace": "/w", "conversationId": "c1"}),
                json!({"display": "and add docs", "timestamp": 4, "workspace": "/w", "conversationId": "c1"}),
                json!({"display": "gone", "timestamp": 5, "workspace": "/w", "conversationId": "deleted"}),
            ],
        );
        std::fs::create_dir_all(cfg.agy_dir.join("conversations")).unwrap();
        std::fs::write(cfg.agy_dir.join("conversations/c1.db"), "").unwrap();
        let all = list(&cfg, Some(AgentKind::Agy), None, 10);
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].id.as_str(), all[0].title.as_str()), ("c1", "Refactor the parser"));
        assert_eq!(all[0].cwd, PathBuf::from("/w"));
    }
}

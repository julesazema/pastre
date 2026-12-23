//! A claude conversation, read from its transcript (`~/.claude/projects/<folder>/<id>.jsonl`)
//! for the phone's conversation view: what the user typed, claude's answers, the
//! tools it used and what they returned. Read-only.
//!
//! Transcripts grow by whole JSON lines and can reach 100 MB, so a first read takes
//! only the end, and later reads continue from a byte offset.

use crate::Config;
use pastre_protocol::{activity::{summarize_tool, without_paste_tags}, ChatBody, ChatItem, ChatQuestion};
use anyhow::Result;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

/// Bytes read from the end on a first read, doubled until there is enough to show.
const TAIL: u64 = 1024 * 1024;
const TAIL_MAX: u64 = 32 * 1024 * 1024;
/// Entries shown (tool results aside) a first read looks for.
const ENOUGH: usize = 200;
/// Bytes read at most by one continuing read.
const STEP: u64 = 4 * 1024 * 1024;
/// The longest line a continuing read takes.
const LINE_MAX: u64 = 32 * 1024 * 1024;
/// Characters kept of a tool's result.
const RESULT_MAX: usize = 4000;
/// Characters kept of a tool's input.
const DETAIL_MAX: usize = 4000;
/// Lines kept of each side of an edit.
const DIFF_LINES: usize = 120;

pub struct Chunk {
    pub items: Vec<ChatItem>,
    pub next: u64,
    pub reset: bool,
    pub earlier: bool,
}

/// Characters kept of the last answer, for a session's preview.
const REPLY_MAX: usize = 200;

/// The start of claude's last answer in its transcript, as plain text.
pub fn last_reply(path: &Path) -> Option<String> {
    let chunk = read(path, None, None).ok()?;
    let text = chunk.items.iter().rev().find_map(|i| match &i.body {
        ChatBody::Assistant { text } => Some(plain(text)),
        _ => None,
    })?;
    (!text.is_empty()).then_some(text)
}

/// Markdown as one line of plain text (code blocks and tables left out), at most `REPLY_MAX` characters.
fn plain(markdown: &str) -> String {
    let mut out = String::new();
    let mut code = false;
    for line in markdown.lines().map(str::trim) {
        if line.starts_with("```") {
            code = !code;
            continue;
        }
        let line = line.trim_start_matches(['#', '>']).trim_start();
        let line = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")).unwrap_or(line);
        if code || line.is_empty() || line.starts_with('|') {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&line.replace("**", "").replace('`', ""));
        if out.chars().count() > REPLY_MAX {
            break;
        }
    }
    if out.chars().count() > REPLY_MAX {
        out = out.chars().take(REPLY_MAX).collect::<String>().trim_end().to_string() + "…";
    }
    out
}

/// claude's transcript of conversation `id`, if it has written one.
pub fn find(cfg: &Config, id: &str) -> Option<PathBuf> {
    if id.is_empty() || id.contains(['/', '\\']) || id.starts_with('.') {
        return None;
    }
    let file = format!("{id}.jsonl");
    std::fs::read_dir(cfg.claude_dir.join("projects"))
        .ok()?
        .flatten()
        .map(|p| p.path().join(&file))
        .find(|p| p.is_file())
}

/// Reads `path` from `from` (continuing) or its last part (`None`, or `from` past
/// the end: the transcript was replaced).
pub fn read(path: &Path, from: Option<u64>, cwd: Option<&str>) -> Result<Chunk> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    if let Some(off) = from.filter(|off| *off <= size) {
        let left = size - off;
        let mut step = STEP;
        loop {
            let (items, end) = read_range(&mut file, off, left.min(step), false, cwd)?;
            // A line longer than that (pictures pasted in a message): more of it at once.
            if end > 0 || step >= left {
                return Ok(Chunk { items, next: off + end, reset: false, earlier: false });
            }
            if step >= LINE_MAX {
                // Left out: the next read starts inside it, and what is left of it isn't JSON.
                return Ok(Chunk { items, next: off + step, reset: false, earlier: false });
            }
            step *= 2;
        }
    }
    // From the end, further back until there is enough to show.
    let mut tail = TAIL;
    loop {
        let start = size.saturating_sub(tail);
        let (items, end) = read_range(&mut file, start, size - start, start > 0, cwd)?;
        let visible = items.iter().filter(|i| !matches!(i.body, ChatBody::ToolResult { .. })).count();
        if visible >= ENOUGH || start == 0 || tail >= TAIL_MAX {
            return Ok(Chunk { items, next: start + end, reset: true, earlier: start > 0 });
        }
        tail *= 2;
    }
}

/// The entries of the whole lines in `len` bytes from `start` (`partial`: skip the
/// first, cut line). Returns where the last whole line ends, from `start`.
fn read_range(file: &mut File, start: u64, len: u64, partial: bool, cwd: Option<&str>) -> Result<(Vec<ChatItem>, u64)> {
    let mut buf = Vec::with_capacity(len as usize);
    file.seek(SeekFrom::Start(start))?;
    file.by_ref().take(len).read_to_end(&mut buf)?;
    let skip = if partial { buf.iter().position(|b| *b == b'\n').map_or(buf.len(), |i| i + 1) } else { 0 };
    // Only whole lines: the last one may still be being written.
    let end = buf.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1).max(skip);
    let mut items = Vec::new();
    for line in buf[skip..end].split(|b| *b == b'\n') {
        if shown(line) {
            if let Ok(v) = serde_json::from_slice::<Value>(line) {
                items.extend(entry(&v, cwd));
            }
        }
    }
    Ok((items, end as u64))
}

/// Whether a line may hold something to show, judged without parsing it: claude
/// also logs large lines (whole API requests) that start with their type.
fn shown(line: &[u8]) -> bool {
    const TYPE: &[u8] = b"{\"type\":\"";
    if !line.starts_with(TYPE) {
        return !line.is_empty();
    }
    let rest = &line[TYPE.len()..];
    [&b"user\""[..], b"assistant\"", b"system\""].iter().any(|t| rest.starts_with(t))
}

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push_str("\n…");
    out
}

/// The text of a tool result's content (a string, or parts).
fn content_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|p| match p.get("type").and_then(Value::as_str) {
                Some("text") => p.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                Some("image") => "[image]".into(),
                _ => String::new(),
            })
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// `-`/`+` lines for an edit.
fn edit_lines(out: &mut String, old: &str, new: &str) {
    for line in old.lines().take(DIFF_LINES) {
        out.push_str("- ");
        out.push_str(line);
        out.push('\n');
    }
    if old.lines().count() > DIFF_LINES {
        out.push_str("  …\n");
    }
    for line in new.lines().take(DIFF_LINES) {
        out.push_str("+ ");
        out.push_str(line);
        out.push('\n');
    }
    if new.lines().count() > DIFF_LINES {
        out.push_str("  …\n");
    }
}

/// What a tool call shows when opened: the command, the change, or its input.
fn tool_detail(name: &str, input: &Value) -> (Option<String>, bool) {
    let get = |k: &str| input.get(k).and_then(Value::as_str);
    match name {
        "Bash" => (get("command").map(|c| cut(c, DETAIL_MAX)), false),
        "Edit" => {
            let mut out = String::new();
            edit_lines(&mut out, get("old_string").unwrap_or(""), get("new_string").unwrap_or(""));
            (Some(out), true)
        }
        "MultiEdit" => {
            let mut out = String::new();
            for (i, edit) in input.get("edits").and_then(Value::as_array).into_iter().flatten().enumerate() {
                if i > 0 {
                    out.push_str("  ⋯\n");
                }
                let s = |k: &str| edit.get(k).and_then(Value::as_str).unwrap_or("");
                edit_lines(&mut out, s("old_string"), s("new_string"));
            }
            (Some(out), true)
        }
        "Write" => {
            let mut out = String::new();
            edit_lines(&mut out, "", get("content").unwrap_or(""));
            (Some(out), true)
        }
        "Read" | "Glob" | "Grep" | "LS" | "WebFetch" | "WebSearch" => (None, false),
        "AskUserQuestion" if !questions(name, input).is_empty() => (None, false),
        "TodoWrite" => {
            let todos = input.get("todos").and_then(Value::as_array).into_iter().flatten();
            let lines: Vec<String> = todos
                .map(|t| {
                    let mark = match t.get("status").and_then(Value::as_str) {
                        Some("completed") => "✓",
                        Some("in_progress") => "▸",
                        _ => "○",
                    };
                    format!("{mark} {}", t.get("content").and_then(Value::as_str).unwrap_or(""))
                })
                .collect();
            (Some(lines.join("\n")), false)
        }
        _ => {
            let text = get("prompt")
                .or(get("description"))
                .map(str::to_owned)
                .unwrap_or_else(|| serde_json::to_string_pretty(input).unwrap_or_default());
            (Some(cut(&text, DETAIL_MAX)), false)
        }
    }
}

/// What an AskUserQuestion call asks; empty for any other tool.
fn questions(name: &str, input: &Value) -> Vec<ChatQuestion> {
    if name != "AskUserQuestion" {
        return Vec::new();
    }
    input.get("questions").and_then(|q| serde_json::from_value(q.clone()).ok()).unwrap_or_default()
}

/// The answers to an AskUserQuestion call, from its result's line.
fn answers(line: &Value) -> BTreeMap<String, String> {
    let answers = line.pointer("/toolUseResult/answers").and_then(Value::as_object);
    answers.into_iter().flatten().filter_map(|(q, a)| Some((q.clone(), a.as_str()?.to_string()))).collect()
}

/// The user's own words, or None for wrappers claude adds (reminders, command output).
fn typed_text(text: &str) -> Option<String> {
    let t = text.trim();
    if t.is_empty() || t.starts_with("Caveat:") {
        return None;
    }
    if let Some(rest) = t.strip_prefix("<command-name>") {
        // A slash command: `/model` and its arguments.
        let name = rest.split("</command-name>").next().unwrap_or("").trim();
        let args = t
            .split("<command-args>")
            .nth(1)
            .and_then(|a| a.split("</command-args>").next())
            .unwrap_or("")
            .trim();
        return Some(if args.is_empty() { name.to_string() } else { format!("{name} {args}") });
    }
    let t = without_paste_tags(t);
    let t = t.trim();
    if t.is_empty() || t.starts_with('<') {
        return None;
    }
    Some(t.to_string())
}

const INTERRUPTED: &str = "[Request interrupted by user";

/// The chat items of one transcript line.
fn entry(v: &Value, cwd: Option<&str>) -> Vec<ChatItem> {
    let mut out = Vec::new();
    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
        return out;
    }
    let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
    let uuid = v.get("uuid").and_then(Value::as_str).unwrap_or("");
    let at = v.get("timestamp").and_then(Value::as_str).map(str::to_owned);
    let mut push = |i: usize, body: ChatBody| out.push(ChatItem { id: format!("{uuid}:{i}"), at: at.clone(), body });

    match kind {
        "user" => {
            // The summary of a compaction (its boundary already says so), or claude's own additions.
            if v.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
                || v.get("isMeta").and_then(Value::as_bool) == Some(true) {
                return out;
            }
            let Some(content) = v.get("message").and_then(|m| m.get("content")) else { return out };
            let mut texts = Vec::new();
            let mut images = 0;
            match content {
                Value::String(s) => texts.push(s.clone()),
                Value::Array(parts) => {
                    for (i, p) in parts.iter().enumerate() {
                        match p.get("type").and_then(Value::as_str) {
                            Some("text") => texts.push(p.get("text").and_then(Value::as_str).unwrap_or("").to_string()),
                            Some("image") => images += 1,
                            Some("tool_result") => push(
                                i,
                                ChatBody::ToolResult {
                                    tool_id: p.get("tool_use_id").and_then(Value::as_str).unwrap_or("").into(),
                                    text: cut(content_text(p.get("content").unwrap_or(&Value::Null)).trim(), RESULT_MAX),
                                    error: p.get("is_error").and_then(Value::as_bool) == Some(true),
                                    answers: answers(v),
                                },
                            ),
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
            let joined = texts.join("\n");
            if joined.trim_start().starts_with(INTERRUPTED) {
                push(1000, ChatBody::Notice { text: "Interrupted".into() });
                return out;
            }
            let typed: Vec<String> = texts.iter().filter_map(|t| typed_text(t)).collect();
            if !typed.is_empty() || images > 0 {
                push(1000, ChatBody::User { text: typed.join("\n"), images });
            }
        }
        "assistant" => {
            let Some(parts) = v.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else {
                return out;
            };
            for (i, p) in parts.iter().enumerate() {
                match p.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let text = p.get("text").and_then(Value::as_str).unwrap_or("").trim();
                        if !text.is_empty() && text != "(no content)" {
                            push(i, ChatBody::Assistant { text: text.to_string() });
                        }
                    }
                    Some("tool_use") => {
                        let name = p.get("name").and_then(Value::as_str).unwrap_or("tool");
                        let input = p.get("input").unwrap_or(&Value::Null);
                        let (detail, diff) = tool_detail(name, input);
                        push(
                            i,
                            ChatBody::Tool {
                                tool_id: p.get("id").and_then(Value::as_str).unwrap_or("").into(),
                                name: name.into(),
                                summary: summarize_tool(name, input, cwd),
                                detail,
                                diff,
                                questions: questions(name, input),
                            },
                        );
                    }
                    _ => {}
                }
            }
        }
        "system" if v.get("subtype").and_then(Value::as_str) == Some("compact_boundary") => {
            push(0, ChatBody::Notice { text: "Conversation compacted".into() });
        }
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_answer_as_one_plain_line() {
        let md = "## Done\n\nThe **login token** now lasts `24h`:\n\n```rust\nlet ttl = 24;\n```\n\n| a | b |\n|---|---|\n- fixed `auth.rs`\n";
        assert_eq!(plain(md), "Done The login token now lasts 24h: fixed auth.rs");
        let long = "word ".repeat(100);
        let cut = plain(&long);
        assert!(cut.ends_with('…') && cut.chars().count() <= REPLY_MAX + 1, "{cut}");
    }
    use serde_json::json;

    fn write(path: &Path, lines: &[Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(path, text).unwrap();
    }

    fn bodies(items: &[ChatItem]) -> Vec<&ChatBody> {
        items.iter().map(|i| &i.body).collect()
    }

    #[test]
    fn turns_a_transcript_into_a_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.jsonl");
        write(
            &path,
            &[
                json!({"type": "user", "isMeta": true, "uuid": "m", "message": {"content": "<system-reminder>x</system-reminder>"}}),
                json!({"type": "user", "uuid": "c", "message": {"content": "<command-name>/model</command-name>\n<command-args>opus</command-args>"}}),
                json!({"type": "user", "uuid": "u1", "timestamp": "2026-12-15T10:00:00Z", "message": {"content": [
                    {"type": "image", "source": {"type": "base64", "data": "AAAA"}},
                    {"type": "text", "text": "[Image #1] Why is this button grey?"},
                    {"type": "text", "text": "<system-reminder>ignore</system-reminder>"}
                ]}}),
                json!({"type": "assistant", "uuid": "a1", "message": {"content": [
                    {"type": "thinking", "thinking": "hmm"},
                    {"type": "text", "text": "Let me look."},
                    {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "npm test"}},
                    {"type": "tool_use", "id": "t2", "name": "Edit", "input": {"file_path": "/w/src/a.ts", "old_string": "grey", "new_string": "blue"}}
                ]}}),
                json!({"type": "user", "uuid": "r1", "message": {"content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": "13 passed", "is_error": false},
                    {"type": "tool_result", "tool_use_id": "t2", "content": [{"type": "text", "text": "No match"}], "is_error": true}
                ]}}),
                json!({"type": "assistant", "isSidechain": true, "uuid": "s", "message": {"content": [{"type": "text", "text": "subagent"}]}}),
                json!({"type": "user", "uuid": "i", "message": {"content": [{"type": "text", "text": "[Request interrupted by user]"}]}}),
                json!({"type": "api-request-blob", "message": {"content": [{"type": "text", "text": "not shown"}]}}),
            ],
        );
        let read = read(&path, None, Some("/w")).unwrap();
        assert!(read.reset && !read.earlier);
        assert_eq!(read.next, std::fs::metadata(&path).unwrap().len());
        assert_eq!(
            bodies(&read.items),
            [
                &ChatBody::User { text: "/model opus".into(), images: 0 },
                &ChatBody::User { text: "[Image #1] Why is this button grey?".into(), images: 1 },
                &ChatBody::Assistant { text: "Let me look.".into() },
                &ChatBody::Tool {
                    tool_id: "t1".into(),
                    name: "Bash".into(),
                    summary: "Bash: npm test".into(),
                    detail: Some("npm test".into()),
                    diff: false,
                    questions: vec![]
                },
                &ChatBody::Tool {
                    tool_id: "t2".into(),
                    name: "Edit".into(),
                    summary: "Edit: src/a.ts".into(),
                    detail: Some("- grey\n+ blue\n".into()),
                    diff: true,
                    questions: vec![]
                },
                &ChatBody::ToolResult { tool_id: "t1".into(), text: "13 passed".into(), error: false, answers: BTreeMap::new() },
                &ChatBody::ToolResult { tool_id: "t2".into(), text: "No match".into(), error: true, answers: BTreeMap::new() },
                &ChatBody::Notice { text: "Interrupted".into() },
            ]
        );
        assert_eq!(read.items[1].at.as_deref(), Some("2026-12-15T10:00:00Z"));
        assert_eq!(read.items[1].id, "u1:1000");
    }

    #[test]
    fn shows_a_pasted_message() {
        let pasted = json!({"type": "user", "uuid": "p", "message": {"content": "\n\n<pasted_content id=\"f6\">\nReview it\nplease\n</pasted_content id=\"f6\">"}});
        assert_eq!(entry(&pasted, None)[0].body, ChatBody::User { text: "Review it\nplease".into(), images: 0 });
    }

    #[test]
    fn questions_come_with_their_options_and_answers() {
        let asks = json!({"type": "assistant", "uuid": "a", "message": {"content": [
            {"type": "tool_use", "id": "t", "name": "AskUserQuestion", "input": {"questions": [{
                "question": "Which database?", "header": "Database", "multiSelect": false,
                "options": [{"label": "SQLite", "description": "One file."}, {"label": "PostgreSQL"}]
            }]}}
        ]}});
        let items = entry(&asks, None);
        let ChatBody::Tool { summary, detail, questions, .. } = &items[0].body else { panic!("{items:?}") };
        assert_eq!((summary.as_str(), detail), ("AskUserQuestion: Which database?", &None));
        assert_eq!((questions[0].question.as_str(), questions[0].header.as_str()), ("Which database?", "Database"));
        assert_eq!(questions[0].options[0].description, "One file.");
        assert_eq!(questions[0].options[1].label, "PostgreSQL");

        let result = |more: Value| {
            let mut line = json!({"type": "user", "uuid": "r", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "t", "content": "answered"}
            ]}});
            line["toolUseResult"] = more;
            let ChatBody::ToolResult { answers, .. } = entry(&line, None).remove(0).body else { panic!() };
            answers
        };
        assert_eq!(result(json!({"answers": {"Which database?": "SQLite"}}))["Which database?"], "SQLite");
        assert!(result(json!("User rejected tool use")).is_empty());
    }

    #[test]
    fn continues_past_a_line_longer_than_a_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.jsonl");
        let line = |id: &str, text: &str, picture: usize| {
            json!({"type": "user", "uuid": id, "message": {"content": [
                {"type": "image", "source": {"type": "base64", "data": "A".repeat(picture)}},
                {"type": "text", "text": text}
            ]}})
        };
        let texts = |from: u64| {
            let (mut next, mut texts) = (from, Vec::new());
            for _ in 0..20 {
                let chunk = read(&path, Some(next), None).unwrap();
                next = chunk.next;
                texts.extend(chunk.items.into_iter().filter_map(|i| match i.body {
                    ChatBody::User { text, .. } => Some(text),
                    _ => None,
                }));
            }
            assert_eq!(next, std::fs::metadata(&path).unwrap().len());
            texts
        };
        write(&path, &[line("a", "before", 1), line("b", "big", 9 << 20), line("c", "after", 1)]);
        assert_eq!(texts(0), ["before", "big", "after"]);
        // Past what is read at once, a line is left out, and what follows still comes.
        write(&path, &[line("a", "before", 1), line("b", "huge", 40 << 20), line("c", "after", 1)]);
        assert_eq!(texts(0), ["before", "after"]);
    }

    #[test]
    fn continues_from_where_it_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.jsonl");
        let line = |text: &str| json!({"type": "user", "uuid": text, "message": {"content": text}});
        write(&path, &[line("one")]);
        let first = read(&path, None, None).unwrap();
        assert_eq!(first.items.len(), 1);

        // A line still being written is left for the next read.
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        write!(f, "{}\n{}", line("two"), &line("three").to_string()[..10]).unwrap();
        let second = read(&path, Some(first.next), None).unwrap();
        assert!(!second.reset);
        assert_eq!(bodies(&second.items), [&ChatBody::User { text: "two".into(), images: 0 }]);
        writeln!(f, "{}", &line("three").to_string()[10..]).unwrap();
        let third = read(&path, Some(second.next), None).unwrap();
        assert_eq!(bodies(&third.items), [&ChatBody::User { text: "three".into(), images: 0 }]);

        // Past the end (another file now): start over.
        assert!(read(&path, Some(third.next + 100), None).unwrap().reset);
    }

    #[test]
    fn reads_only_the_end_of_a_big_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.jsonl");
        let mut lines: Vec<Value> = (0..4000)
            .map(|i| json!({"type": "assistant", "uuid": format!("a{i}"), "message": {"content": [{"type": "text", "text": "x".repeat(500)}]}}))
            .collect();
        lines.push(json!({"type": "user", "uuid": "last", "message": {"content": "the end"}}));
        write(&path, &lines);
        let read = read(&path, None, None).unwrap();
        assert!(read.earlier && read.reset);
        assert!(read.items.len() < 4000 && read.items.len() >= ENOUGH, "{}", read.items.len());
        assert_eq!(read.items.last().unwrap().body, ChatBody::User { text: "the end".into(), images: 0 });
    }

    #[test]
    fn looks_further_back_past_large_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.jsonl");
        let mut lines = vec![json!({"type": "user", "uuid": "first", "message": {"content": "early question"}})];
        // What claude logs of each API request: large, and not shown.
        lines.extend((0..12).map(|i| json!({"type": "api-request-blob", "hash": i, "body": "y".repeat(300_000)})));
        lines.push(json!({"type": "assistant", "uuid": "a", "message": {"content": [{"type": "text", "text": "late answer"}]}}));
        write(&path, &lines);
        let read = read(&path, None, None).unwrap();
        assert!(!read.earlier);
        assert_eq!(read.items.len(), 2);
        assert_eq!(read.items[0].body, ChatBody::User { text: "early question".into(), images: 0 });
    }

    #[test]
    fn finds_transcripts_by_id() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = Config::in_dir(dir.path(), "/bin/true".into());
        write(&cfg.claude_dir.join("projects/-w/abc.jsonl"), &[]);
        assert_eq!(find(&cfg, "abc"), Some(cfg.claude_dir.join("projects/-w/abc.jsonl")));
        assert_eq!(find(&cfg, "nope"), None);
        assert_eq!(find(&cfg, "../x"), None);
    }
}

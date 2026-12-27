//! The slash commands a claude session knows besides claude's own: Markdown files in
//! `commands/` and skills in `skills/`, of the user, of the project and of plugins.
//! Listed as one types `/` in the conversation view. Read-only.

use pastre_protocol::{activity::one_line, AgentCommand};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
};

/// Bytes read of each file: its header is at the top.
const HEAD: u64 = 8 * 1024;
/// Folders inside `commands/` looked into.
const DEPTH: usize = 3;
/// Commands listed at most.
const MAX: usize = 500;
/// Characters kept of a description.
const ABOUT: usize = 160;

pub fn list(claude_dir: &Path, cwd: &Path) -> Vec<AgentCommand> {
    let mut found = BTreeMap::new();
    for (plugin, path) in plugins(claude_dir) {
        folder(&path, &format!("{plugin}:"), &mut found);
    }
    // The project's, from its root down to the session's folder, then the user's.
    let root = cwd.ancestors().position(|d| d.join(".git").exists()).unwrap_or(0);
    let mut projects: Vec<&Path> = cwd.ancestors().take(root + 1).collect();
    projects.reverse();
    for dir in projects {
        folder(&dir.join(".claude"), "", &mut found);
    }
    folder(claude_dir, "", &mut found);
    found.into_iter().take(MAX).map(|(name, description)| AgentCommand { name, description }).collect()
}

/// The installed plugins: their name and folder.
fn plugins(claude_dir: &Path) -> Vec<(String, PathBuf)> {
    let read = std::fs::read(claude_dir.join("plugins/installed_plugins.json")).ok();
    let Some(v) = read.and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return Vec::new() };
    let plugins = v.get("plugins").and_then(Value::as_object);
    plugins
        .into_iter()
        .flatten()
        .filter_map(|(id, installs)| {
            let path = installs.as_array()?.last()?.get("installPath")?.as_str()?;
            Some((id.split('@').next()?.to_string(), PathBuf::from(path)))
        })
        .collect()
}

fn folder(dir: &Path, prefix: &str, found: &mut BTreeMap<String, String>) {
    commands(&dir.join("commands"), prefix, DEPTH, found);
    for skill in entries(&dir.join("skills")) {
        let Some(name) = skill.file_name().and_then(|n| n.to_str()) else { continue };
        add(&skill.join("SKILL.md"), format!("{prefix}{name}"), found);
    }
}

/// `commands/a.md` is `/a`, `commands/b/a.md` is `/b:a`.
fn commands(dir: &Path, prefix: &str, depth: usize, found: &mut BTreeMap<String, String>) {
    for path in entries(dir) {
        if path.is_dir() {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()).filter(|_| depth > 0) {
                commands(&path, &format!("{prefix}{name}:"), depth - 1, found);
            }
        } else if path.extension().is_some_and(|e| e == "md") {
            if let Some(name) = path.file_stem().and_then(|n| n.to_str()) {
                add(&path, format!("{prefix}{name}"), found);
            }
        }
    }
}

fn entries(dir: &Path) -> Vec<PathBuf> {
    let hidden = |p: &PathBuf| p.file_name().is_some_and(|n| n.as_encoded_bytes().starts_with(b"."));
    std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| !hidden(p)).collect()
}

fn add(path: &Path, name: String, found: &mut BTreeMap<String, String>) {
    let Ok(file) = std::fs::File::open(path) else { return };
    let mut head = Vec::new();
    if file.take(HEAD).read_to_end(&mut head).is_err() {
        return;
    }
    let head = String::from_utf8_lossy(&head);
    if header(&head, "user-invocable").as_deref() != Some("false") {
        let about = header(&head, "description").unwrap_or_default();
        found.insert(name, one_line(&about, ABOUT));
    }
}

/// A value of the header between `---` lines, as one line.
fn header(text: &str, key: &str) -> Option<String> {
    let mut lines = text.strip_prefix("---")?.lines().skip(1).take_while(|l| l.trim_end() != "---").peekable();
    while let Some(line) = lines.next() {
        let Some(value) = line.strip_prefix(key).and_then(|r| r.strip_prefix(':')) else { continue };
        let mut value = value.trim().to_string();
        if matches!(value.as_str(), "" | ">" | ">-" | "|" | "|-") {
            value.clear();
        }
        // The rest of it, indented on the next lines.
        while let Some(more) = lines.next_if(|l| l.starts_with([' ', '\t'])) {
            if !value.is_empty() {
                value.push(' ');
            }
            value.push_str(more.trim());
        }
        let quoted = ['"', '\''].iter().find_map(|q| value.strip_prefix(*q)?.strip_suffix(*q));
        return Some(quoted.unwrap_or(&value).replace("\\\"", "\"").replace("''", "'"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_the_commands_and_skills_of_the_user_project_and_plugins() {
        let dir = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("claude/commands/ship.md", "---\ndescription: \"Say \\\"done\\\"\"\n---\nShip it");
        write("claude/commands/git/clean.md", "no header");
        write("claude/skills/draw/SKILL.md", "---\nname: draw\ndescription: >\n  Draws\n  things\nlicense: x\n---\n");
        write("claude/skills/inner/SKILL.md", "---\ndescription: x\nuser-invocable: false\n---\n");
        write("claude/skills/empty/README.md", "x");
        write("p/.git/HEAD", "");
        write("p/.claude/commands/ship.md", "---\ndescription: the project's\n---\n");
        write("p/.claude/skills/deploy/SKILL.md", "---\ndescription: Deploys\n---\n");
        write(".claude/commands/above.md", "outside the project");
        write("plug/commands/go.md", "---\ndescription: Goes\n---\n");
        let installed = serde_json::json!({"plugins": {"tool@market": [{"installPath": dir.path().join("plug")}]}});
        write("claude/plugins/installed_plugins.json", &installed.to_string());
        std::fs::create_dir_all(dir.path().join("p/src")).unwrap();

        let list = list(&dir.path().join("claude"), &dir.path().join("p/src"));
        let list: Vec<(&str, &str)> = list.iter().map(|c| (c.name.as_str(), c.description.as_str())).collect();
        assert_eq!(
            list,
            [
                ("deploy", "Deploys"),
                ("draw", "Draws things"),
                ("git:clean", ""),
                ("ship", "Say \"done\""),
                ("tool:go", "Goes"),
            ]
        );
    }
}

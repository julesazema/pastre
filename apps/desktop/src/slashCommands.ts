// The commands offered as one types `/` in a message to claude.

export interface SlashCommand {
  name: string;
  description: string;
}

/** Claude's own, the ones of use in a conversation. */
export const BUILT_IN: SlashCommand[] = [
  { name: "compact", description: "Free up context, keep a summary" },
  { name: "clear", description: "Start over with an empty context" },
  { name: "model", description: "Change the model: opus, sonnet, haiku…" },
  { name: "context", description: "What fills the context" },
  { name: "code-review", description: "Review the current changes" },
  { name: "security-review", description: "Look for security problems in the changes" },
  { name: "init", description: "Write a CLAUDE.md for this project" },
  { name: "resume", description: "Open an earlier conversation" },
  { name: "rewind", description: "Go back to an earlier message" },
  { name: "permissions", description: "What Claude may do without asking" },
  { name: "config", description: "Claude Code's settings" },
];

/** Without arguments, these open a screen in the terminal. */
const IN_TERMINAL = new Set([
  "model", "context", "resume", "rewind", "permissions", "config", "memory", "mcp", "agents", "hooks", "plugin", "usage",
  "status", "theme", "help", "skills", "login", "export", "effort", "stats", "ide", "tasks", "diff",
]);

export const opensInTerminal = (message: string) => {
  const m = /^\/(\S+)\s*$/.exec(message);
  return m !== null && IN_TERMINAL.has(m[1]);
};

/** What is typed of a command's name; null when the text is not one being typed. */
export function commandTyped(text: string): string | null {
  return /^\/([^\s/]*)$/.exec(text)?.[1] ?? null;
}

/** The commands matching what is typed, those that start with it first. */
export function matching(typed: string, more: SlashCommand[]): SlashCommand[] {
  const own = new Set(more.map((c) => c.name));
  const all = [...BUILT_IN.filter((c) => !own.has(c.name)), ...more];
  const q = typed.toLowerCase();
  const rank = (c: SlashCommand) => {
    const name = c.name.toLowerCase();
    if (name.startsWith(q)) return 0;
    if (name.split(/[:_-]/).some((part) => part.startsWith(q))) return 1;
    return name.includes(q) ? 2 : 3;
  };
  return all
    .map((c) => ({ c, r: rank(c) }))
    .filter(({ r }) => r < 3)
    .sort((a, b) => a.r - b.r)
    .map(({ c }) => c);
}

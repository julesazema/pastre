// The block structure of the Markdown agents write (see components/Markdown.tsx).

export type Block =
  | { kind: "code"; lang: string; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: ListItem[] }
  | { kind: "quote"; text: string }
  | { kind: "table"; text: string }
  | { kind: "rule" }
  | { kind: "para"; text: string };

export interface ListItem {
  text: string;
  /** A task (`- [ ]`, `- [x]`): whether it is done. */
  done?: boolean;
  /** What is nested in it: a list, code… */
  sub?: Block[];
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

/** How far a line is indented, a tab counting for four. */
function indent(line: string): number {
  return /^\s*/.exec(line)![0].replace(/\t/g, "    ").length;
}

/** `line` without its first `width` columns of indentation. */
function dedent(line: string, width: number): string {
  let at = 0;
  let w = 0;
  for (; w < width && /[ \t]/.test(line[at] ?? ""); at++) w += line[at] === "\t" ? 4 : 1;
  // A tab cut in two leaves its other columns.
  return " ".repeat(Math.max(0, w - width)) + line.slice(at);
}

/** A list item: its first line, then the lines indented under it (its text going on, then what is nested). */
function listItem(first: string, under: string[]): ListItem {
  const nested = under.findIndex((l) => !l.trim() || ITEM.test(l) || /^\s*(```|~~~|>|\|)/.test(l));
  const rest = nested < 0 ? [] : under.slice(nested);
  const task = /^\[([ xX])\]\s+(.*)$/.exec(first);
  const text = [task ? task[2] : first, ...under.slice(0, nested < 0 ? undefined : nested).map((l) => l.trim())].join("\n");
  const item: ListItem = { text };
  if (task) item.done = task[1] !== " ";
  if (rest.length > 0) {
    const width = Math.min(...rest.filter((l) => l.trim()).map(indent));
    item.sub = parseBlocks(rest.map((l) => dedent(l, width)).join("\n"));
  }
  return item;
}

export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)/.exec(line);
    if (fence) {
      const close = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(close)) body.push(lines[i++]);
      i++; // the closing fence (or the end)
      blocks.push({ kind: "code", lang: fence[2], text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }
    if (/^\s*\|/.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++].trim());
      blocks.push({ kind: "table", text: rows.filter((r) => !/^\|[\s:|-]+\|$/.test(r)).join("\n") });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push({ kind: "quote", text: quoted.join("\n") });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const base = indent(line);
      const items: ListItem[] = [];
      // The next line with something on it: blank lines do not end a list that goes on.
      const next = (from: number) => {
        while (from < lines.length && !lines[from].trim()) from++;
        return from;
      };
      for (let at = i; at < lines.length; at = next(i)) {
        const m = ITEM.exec(lines[at]);
        if (!m || /\d/.test(m[2]) !== ordered || indent(lines[at]) > base + 1) break;
        const under: string[] = [];
        i = at + 1;
        for (let to = next(i); to < lines.length && indent(lines[to]) >= base + 2; to = next(i)) {
          under.push(...lines.slice(i, to + 1));
          i = to + 1;
        }
        items.push(listItem(m[3], under));
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|~~~|#{1,6}\s|>|\|)/.test(lines[i]) &&
      !ITEM.test(lines[i])
    ) {
      para.push(lines[i++]);
    }
    if (para.length === 0) para.push(lines[i++]);
    blocks.push({ kind: "para", text: para.join("\n") });
  }
  return blocks;
}

const FILE_EXTENSIONS =
  "ts|tsx|js|jsx|mjs|cjs|json|jsonl|rs|toml|md|mdx|css|scss|html|py|go|java|kt|swift|c|h|cc|cpp|hpp|cs|rb|php|sh|bash|zsh|fish|yml|yaml|lock|txt|sql|vue|svelte|xml|svg|png|jpe?g|gif|webp|ini|cfg|conf|env|gradle|proto|graphql|dart|lua|zig|ex|exs|nix";
const NAMED_FILE = new RegExp(`^[\\w@-][\\w@.-]*\\.(?:${FILE_EXTENSIONS})$`, "i");

/**
 * Whether `text` (inline code, a link) names a file: a path with a folder
 * (`src/app.ts`, `./run`, `~/notes/a`), or a name with a known extension
 * (`Cargo.toml`), maybe followed by `:line`. Not `useApp.getState`, `v0.1.5`,
 * a folder (`src/`) or a URL.
 */
export function looksLikeFile(text: string): boolean {
  const path = text.replace(/:\d+(?::\d+)?$/, "");
  if (!path || path.length > 200 || /^[a-z][a-z0-9+.-]*:/i.test(path)) return false;
  if (path.includes("/")) return /^[~\w@.\/-]+$/.test(path) && !path.endsWith("/") && /[\w@-]$/.test(path);
  return NAMED_FILE.test(path);
}

/** A Markdown file, ready to show: its front matter (settings between `---` at the very top) as
 * a code block, and without what is not shown (`plainMarkdown`). */
export function markdownFile(text: string): string {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const front = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  // A rule at the top is no front matter: that has `name: value` first.
  if (!front || !/^\s*(#.*\n\s*)*[\w-]+:/.test(front[1])) return plainMarkdown(src);
  return `\`\`\`yaml\n${front[1]}\n\`\`\`\n\n${plainMarkdown(src.slice(front[0].length))}`.trim();
}

/** GitHub's Markdown without what is not shown here: comments, pictures, HTML tags (their text
 * stays). Code is left as it is: `Vec<u8>` is no tag. */
export function plainMarkdown(text: string): string {
  return text
    .replace(
      // Code, then: comments, linked badges, pictures, tags.
      /(^[ \t]*```[\s\S]*?(?:^[ \t]*```|$(?![\s\S]))|`[^`\n]+`)|<!--[\s\S]*?-->|\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)|!\[[^\]]*\]\([^)]*\)|<\/?[a-zA-Z][^>]*>/gm,
      (_, code?: string) => code ?? "",
    )
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

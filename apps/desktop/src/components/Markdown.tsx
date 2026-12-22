// The Markdown agents write, rendered as React elements (never as HTML): code
// blocks (with a copy button), headings, lists, quotes, tables, inline code,
// bold, italics and links. File names in inline code or links open the file
// when the view says how (`MarkdownFiles`).

import { Check, Copy } from "lucide-react";
import { createContext, Fragment, useContext, useState, type ReactNode } from "react";
import { looksLikeFile, parseBlocks, type Block } from "../markdown";

/** Opens a file named in the text (as written: relative or absolute, maybe with `:line`). */
export const MarkdownFiles = createContext<((path: string) => void) | null>(null);

function FileLink({ path, children }: { path: string; children: ReactNode }) {
  const open = useContext(MarkdownFiles);
  if (!open) return <>{children}</>;
  return (
    <button type="button" className="md-file" onClick={() => open(path)}>
      {children}
    </button>
  );
}

/** A link's text, with its inline code (files named there are not links of their own). */
function label(text: string): ReactNode[] {
  return text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

/** Inline code, bold, italics and links. */
export function inline(text: string, key = ""): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let n = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}${n++}`;
    if (m[1] !== undefined)
      out.push(
        looksLikeFile(m[1]) ? (
          <FileLink key={k} path={m[1]}>
            <code>{m[1]}</code>
          </FileLink>
        ) : (
          <code key={k}>{m[1]}</code>
        ),
      );
    else if (m[2] !== undefined || m[3] !== undefined) out.push(<strong key={k}>{inline(m[2] ?? m[3], k)}</strong>);
    else if (m[4] !== undefined) out.push(<em key={k}>{inline(m[4], k)}</em>);
    else if (/^https?:\/\//.test(m[6]))
      out.push(
        <a key={k} href={m[6]} target="_blank" rel="noreferrer noopener">
          {label(m[5])}
        </a>,
      );
    else if (looksLikeFile(m[6]))
      out.push(
        <FileLink key={k} path={m[6]}>
          {label(m[5])}
        </FileLink>,
      );
    else out.push(<Fragment key={k}>{label(m[5])}</Fragment>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <Blocks blocks={parseBlocks(text)} />
    </div>
  );
}

function Blocks({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case "code":
            return <CodeBlock key={i} lang={b.lang} text={b.text} />;
          case "table":
            return <Table key={i} text={b.text} />;
          case "heading":
            return (
              <p key={i} className={`md-h md-h${Math.min(b.level, 3)}`}>
                {inline(b.text)}
              </p>
            );
          case "rule":
            return <hr key={i} />;
          case "quote":
            return (
              <blockquote key={i} className="md-quote">
                {inline(b.text)}
              </blockquote>
            );
          case "list": {
            const items = b.items.map((it, j) => (
              <li key={j} className={it.done === undefined ? undefined : "md-task"}>
                {it.done !== undefined && <TaskBox done={it.done} />}
                {inline(it.text, `${j}-`)}
                {it.sub && <Blocks blocks={it.sub} />}
              </li>
            ));
            return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
          }
          default:
            return <p key={i}>{inline(b.text)}</p>;
        }
      })}
    </>
  );
}

/** A task's box, ticked or not (read only). */
function TaskBox({ done }: { done: boolean }) {
  return (
    <span className={`md-box${done ? " done" : ""}`} role="checkbox" aria-checked={done} aria-disabled="true" aria-label={done ? "Done" : "To do"}>
      {done && <Check size={11} strokeWidth={3.5} />}
    </span>
  );
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span>{lang || "code"}</span>
        <button type="button" onClick={copy} aria-label="Copy the code">
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="md-code">{text}</pre>
    </div>
  );
}

/** A table's rows (the separator row already dropped), its first one the header. */
function Table({ text }: { text: string }) {
  const rows = text.split("\n").map((row) =>
    row
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim()),
  );
  const [head, ...body] = rows;
  return (
    <div className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {head.map((cell, j) => (
              <th key={j}>{inline(cell, `h${j}-`)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, r) => (
            <tr key={r}>
              {row.map((cell, j) => (
                // Short cells (a size, a status) stay on one line; long ones wrap.
                <td key={j} className={cell.length <= 14 ? "short" : undefined}>
                  {inline(cell, `${r}-${j}-`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

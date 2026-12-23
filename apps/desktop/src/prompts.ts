// The prompts claude draws at the bottom of its terminal, read from the lines on
// screen: permission prompts, and the questions it asks (AskUserQuestion). The phone
// shows them as buttons, which press the keys the prompt expects.

import type { ChatQuestion } from "./protocol";

export interface PromptChoice {
  /** The key that picks it (or ticks it). */
  key: string;
  label: string;
  /** Under a question's choice: what it means. */
  description: string;
  /** Ticked or not, where several can be; else null. */
  checked: boolean | null;
  /** Where the cursor is. */
  selected: boolean;
  /** "Type something else": an answer of one's own. */
  own: boolean;
}

export interface Prompt {
  choices: PromptChoice[];
  /** What claude asks (or the answers to confirm); null for other prompts, such as permissions. */
  question: string | null;
  /** The row that ends a question with several answers ("Next", "Submit"). */
  next: { label: string; selected: boolean } | null;
}

const CHOICE = /^\s*(?:([❯>›▸→])\s*)?(\d)[.)]\s+(.+?)\s*$/;
const RULE = /^\s*[─━]{10,}\s*$/;
const FOOTER = /\b(esc to cancel|enter to (select|submit|confirm))\b/i;
/** Lines looked at above the first choice for the start of a question. */
const ABOVE = 60;

/** The prompt in `lines`, whose choices are at `from` or below (the screen, after its history). */
export function readPrompt(lines: string[], from = 0): Prompt | null {
  const text = (y: number) => (lines[y] ?? "").replace(/[│┃║|]/g, " ");
  // From the bottom: the last list of choices shown.
  let found: { y: number; key: string; label: string; selected: boolean }[] = [];
  for (let y = lines.length - 1; y >= from; y--) {
    const m = CHOICE.exec(text(y));
    if (!m) {
      if (found[0]?.key === "1") break;
      continue;
    }
    if (found.length > 0 && Number(m[2]) !== Number(found[0].key) - 1) {
      if (found[0].key === "1") break;
      found = [];
    }
    found.unshift({ y, key: m[2], label: m[3].replace(/\s{2,}.*$/, ""), selected: Boolean(m[1]) });
  }
  if (found.length < 2 || found[0].key !== "1") return null;

  // A question starts below a rule, with "Ask" and the tabs of its questions.
  const first = found[0].y;
  let top = first - 1;
  while (top >= 0 && first - top < ABOVE && !RULE.test(lines[top])) top--;
  const above = lines.slice(top + 1, first).map((l) => l.trim()).filter(Boolean);
  const asks = top >= 0 && RULE.test(lines[top]) && /^Ask\b/.test(above[0] ?? "");
  if (!asks) {
    const choices = found.map(({ key, label, selected }) => ({ key, label, selected, description: "", checked: null, own: false }));
    return { choices, question: null, next: null };
  }

  let next: Prompt["next"] = null;
  const choices = found.map(({ y, key, label, selected }, i): PromptChoice => {
    const box = /^\[(.)\]\s*(.*)$/.exec(label);
    const under: string[] = [];
    for (let l = y + 1; l < (found[i + 1]?.y ?? lines.length); l++) {
      const line = lines[l].trim();
      const row = i === found.length - 1 ? /^(❯\s*)?(Next|Submit)$/.exec(line) : null;
      if (row) next = { label: row[2], selected: Boolean(row[1]) };
      if (row || !line || FOOTER.test(line)) break;
      under.push(line);
    }
    const name = box ? box[2] : label;
    return {
      key,
      label: name,
      description: under.join(" "),
      checked: box ? box[1] !== " " : null,
      selected,
      own: /^type something/i.test(name),
    };
  });
  // The answers to confirm keep their lines; a question is one sentence, wrapped.
  const confirms = choices[0].label === "Submit answers";
  return { choices, question: above.slice(1).join(confirms ? "\n" : " ") || null, next };
}

const squeeze = (text: string) => text.replace(/\s+/g, "");

/** `prompt` with the words of the question it shows as claude wrote them, not as the terminal wrapped them. */
export function withQuestion(prompt: Prompt, asked: ChatQuestion[]): Prompt {
  const shown = prompt.question && squeeze(prompt.question);
  const question = shown && asked.find((q) => squeeze(q.question) === shown);
  if (!question) return prompt;
  const choices = prompt.choices.map((c, i) => (question.options[i] ? { ...c, ...question.options[i], own: false } : c));
  return { ...prompt, question: question.question, choices };
}

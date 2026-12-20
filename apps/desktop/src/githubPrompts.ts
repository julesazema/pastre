// What a session started from an issue or a pull request finds written in its prompt, for the
// user to send.

import type { GhPullDetail, GhRepo } from "./protocol";

type PullText = Pick<
  GhPullDetail,
  "number" | "title" | "url" | "body" | "branch" | "base" | "fork" | "mergeable" | "checks" | "threads"
>;

/** The local branch of a pull request's work: its own, or one named after it when a fork holds it. */
export function pullBranch(pull: { number: number; branch: string; fork?: boolean }): string {
  return pull.fork ? `pr-${pull.number}` : pull.branch;
}

export function reviewBranch(number: number): string {
  return `review-${number}`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The description without the template's hidden comments; empty when there is none. */
function description(body: string): string[] {
  const text = body.replace(/<!--[\s\S]*?-->/g, "").replace(/\n{3,}/g, "\n\n").trim();
  return text ? ["", "Its description:", "", text] : [];
}

/** To go on with a pull request: what it is, and what is left to fix. */
export function workPrompt(pull: PullText, repo: Pick<GhRepo, "name">): string {
  const branch = pullBranch(pull);
  const lines = [
    `Work on pull request #${pull.number} of ${repo.name}: ${pull.title}`,
    pull.url,
    "",
    pull.fork
      ? `It comes from a fork, where its branch is \`${pull.branch}\`; its code is checked out here on \`${branch}\` and goes into \`${pull.base}\`. Do not push without asking me.`
      : `Its branch \`${branch}\` is checked out here; it goes into \`${pull.base}\`.`,
    ...description(pull.body),
  ];
  if (pull.mergeable === "CONFLICTING") lines.push("", `It conflicts with \`${pull.base}\`.`);
  const failed = pull.checks.filter((c) => c.state === "failed");
  if (failed.length) {
    lines.push("", "Failed checks:");
    for (const c of failed) lines.push(`- ${c.name}${c.title ? `: ${c.title}` : ""}${c.url ? ` (${c.url})` : ""}`);
    lines.push("Their logs: gh run view <run id> --log-failed (the run id is in the link).");
  }
  const open = pull.threads.filter((t) => !t.resolved && t.comments.length > 0);
  if (open.length) {
    lines.push("", "Open review comments:");
    for (const t of open) {
      const said = t.comments.map((c) => `${c.author}: ${oneLine(c.body)}`).join(" / ");
      lines.push(`- ${t.path}${t.line ? `:${t.line}` : ""} ${said}`);
    }
  }
  return lines.join("\n");
}

/** To review a pull request: the problems, told here and nowhere else. */
export function reviewPrompt(pull: PullText, repo: Pick<GhRepo, "name">): string {
  const open = pull.threads.filter((t) => !t.resolved).length;
  return [
    `Review pull request #${pull.number} of ${repo.name}: ${pull.title}`,
    pull.url,
    "",
    `A copy of its code is checked out here, to read around the change. It goes into \`${pull.base}\`; the change itself: gh pr diff ${pull.number}`,
    ...(pull.fork ? ["It comes from a fork: do not run its code without asking me."] : []),
    ...description(pull.body),
    "",
    "Look for real problems: bugs, cases left out, security, what breaks for who uses it, missing tests. Check each one in the code before telling me.",
    "For each: the file and line, what goes wrong and when, and how sure you are. The most serious first. Leave out matters of taste, and say so if you find nothing.",
    ...(open > 0
      ? [`${open} review comment${open > 1 ? "s are" : " is"} open on it already (gh pr view ${pull.number} --comments shows the discussion): do not repeat ${open > 1 ? "them" : "it"}.`]
      : []),
    "Change no file and post nothing on GitHub: I decide what to send.",
  ].join("\n");
}

/** The pull request moved since it was reviewed: what is new. */
export function reviewAgainPrompt(number: number, before: string, now: string): string {
  return [
    `Pull request #${number} has new commits since you reviewed it, and the code here is now up to date.`,
    `You had read ${before.slice(0, 10)}, it is at ${now.slice(0, 10)}: git log -p ${before.slice(0, 10)}..${now.slice(0, 10)}`,
    "Say which of your remarks are settled, which still hold, and what is new. Same rules: change no file, post nothing on GitHub.",
  ].join("\n");
}

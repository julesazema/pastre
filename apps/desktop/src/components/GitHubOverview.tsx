// The GitHub view's first page: what to do, in order, each line with why it is here and its one
// button; beside it, how the project stands.

import { useContext, useMemo, type ReactNode } from "react";
import { ArrowLeft, CircleCheck, CircleDot, GitPullRequest, SquareTerminal } from "lucide-react";
import { useNow } from "../format";
import { branchState, currentMilestone, overviewOf, type Entry } from "../githubOverview";
import type { GhIssue, GhPull, GhRepo } from "../protocol";
import { stateLine } from "../sessionText";
import { useApp } from "../store";
import {
  feedbackFor,
  feedbackLabel,
  issueDates,
  OpenItem,
  Readme,
  runState,
  sendTo,
  SessionChip,
  StartOnIssue,
  StartOnPull,
  today,
  useOtherPage,
  useReadme,
  when,
  type SessionLinks,
  type View,
} from "./GitHubView";

/** Issues nobody is on, listed here: the first ones only. */
const FREE_SHOWN = 4;

export function Overview({ issues, total, pulls, pullsTotal, repo, links, project, onPage, reading, onReadme, onBack }: {
  issues: GhIssue[];
  total: number;
  /** Undefined: not read yet. */
  pulls: GhPull[] | undefined;
  pullsTotal: number;
  repo: GhRepo;
  links: SessionLinks;
  project: string;
  onPage: (page: View) => void;
  /** The README is read in place of the page. */
  reading: boolean;
  onReadme: () => void;
  onBack: () => void;
}) {
  const last = useApp((s) => s.lastInProject[project]);
  const day = today();
  const work = useMemo(() => {
    const sessions = [...links.all].sort((a, b) => Number(b.id === last) - Number(a.id === last));
    return overviewOf({ issues, pulls: pulls ?? [], sessions, head: links.head, viewer: repo.viewer, today: day });
  }, [issues, pulls, links, last, repo.viewer, day]);
  const readme = useReadme(project);
  if (reading && readme)
    return (
      <div className="gh-readme-page">
        <div className="gh-pr-nav">
          <button className="gh-back-button" onClick={onBack}>
            <ArrowLeft size={14} />
            Overview
          </button>
        </div>
        <Readme readme={readme} repo={repo} />
      </div>
    );
  const group = (title: string, entries: Entry[], first: boolean, shown = entries.length) =>
    entries.length > 0 && (
      <section className="gh-work">
        <h2>
          {title} <span className="gh-muted">{entries.length}</span>
        </h2>
        <div className="gh-work-rows">
          {entries.slice(0, shown).map((e) => (
            <WorkRow key={e.key} entry={e} first={first} repo={repo} project={project} />
          ))}
        </div>
      </section>
    );
  return (
    <div className="gh-split gh-overview">
      <div className="gh-list">
        {group("Needs you", work.needs, true)}
        {pulls && work.needs.length === 0 && (
          <div className="gh-clear">
            <CircleCheck size={16} />
            <strong>Nothing needs you</strong>
          </div>
        )}
        {group("In progress", work.doing, false)}
        {group("Assigned to you", work.mine, true)}
        {group("Nobody is on these", work.free, false, FREE_SHOWN)}
        <div className="gh-links">
          {total > 0 && (
            <button className="gh-more" onClick={() => onPage("issues")}>
              {total === 1 ? "The open issue" : `All ${total} open issues`}
            </button>
          )}
          {pullsTotal > 0 && (
            <button className="gh-more" onClick={() => onPage("pulls")}>
              {pullsTotal === 1 ? "The open pull request" : `All ${pullsTotal} open pull requests`}
            </button>
          )}
        </div>
      </div>
      <Facts repo={repo} project={project} onPage={onPage} onReadme={readme ? onReadme : undefined} />
    </div>
  );
}

/** `first`: its button stands out. */
function WorkRow({ entry, first, repo, project }: { entry: Entry; first: boolean; repo: GhRepo; project: string }) {
  const { number, title, pull, issue, session, why, todo } = entry;
  const open = useContext(OpenItem);
  const look = first ? "gh-start" : "gh-start quiet";
  const show = () => session && useApp.getState().activate(session.id);
  const button = (label: string, run: () => void, hint?: string) => (
    <button className={look} title={hint} onClick={run}>
      {label}
    </button>
  );
  let action: ReactNode;
  if (todo === "start" && issue) action = <StartOnIssue issue={issue} repo={repo} project={project} className={look} />;
  else if ((todo === "work" || todo === "review") && pull)
    action = (
      <StartOnPull
        number={pull.number}
        mine={todo === "work"}
        work={todo === "work"}
        review={todo === "review"}
        repo={repo}
        project={project}
        className={[look, look]}
      />
    );
  else if (todo === "merge" && pull) action = button("Merge…", () => open({ kind: "pull", number: pull.number }), "Opens the pull request, where it is merged");
  else if (todo === "send" && pull && session)
    action = button(feedbackLabel(pull), () => sendTo(session, feedbackFor(pull, repo)), "Writes them into the session’s prompt, for you to send");
  else action = button("Show the session", show);
  const Icon = pull ? GitPullRequest : issue ? CircleDot : SquareTerminal;
  return (
    <div className="gh-work-row">
      <Icon size={16} className={`gh-icon ${number === undefined || pull?.draft ? "muted" : "open"}`} />
      <span className="gh-row-main">
        <button className="gh-row-title link" onClick={() => (number === undefined ? show() : open({ kind: pull ? "pull" : "issue", number }))}>
          {title}
          {number !== undefined && <span className="gh-muted"> #{number}</span>}
        </button>
        <span className="gh-work-why">
          {why ? <span className={why.tone}>{why.text}</span> : session ? <Doing entry={entry} /> : issue && <IssueFacts issue={issue} />}
          {session && number !== undefined && <SessionChip info={session} />}
          {session && number === undefined && session.worktree && <span>{session.worktree.branch}</span>}
        </span>
      </span>
      {action}
    </div>
  );
}

/** What its session is doing. */
function Doing({ entry }: { entry: Entry }) {
  const session = entry.session!;
  const now = useNow(1000);
  const tone = session.status === "waiting" ? "warn" : session.status === "working" || session.attention ? "accent" : "muted";
  return <span className={tone}>{stateLine(session, now)}</span>;
}

function IssueFacts({ issue }: { issue: GhIssue }) {
  const late = !!issue.end && issue.end.slice(0, 10) < today();
  const rest = [issue.milestone, ...issue.labels.slice(0, 3).map((l) => l.name)].filter(Boolean).join(" · ");
  const dates = issueDates(issue);
  return (
    <>
      {dates && <span className={late ? "warn" : undefined}>{late ? `${dates}, late` : dates}</span>}
      <span>{rest || (dates ? "" : `opened ${when(issue.created_at)}`)}</span>
    </>
  );
}

/** How the project stands: its default branch, its milestone, its last release. Each leads to its page. */
function Facts({ repo, project, onPage, onReadme }: { repo: GhRepo; project: string; onPage: (page: View) => void; onReadme?: () => void }) {
  const actions = useOtherPage(project, "actions");
  const milestone = currentMilestone(useOtherPage(project, "roadmap")?.milestones ?? []);
  const main = branchState(actions?.runs ?? [], repo.default_branch);
  const release = actions?.releases.find((r) => r.latest) ?? actions?.releases.find((r) => !r.draft && !r.prerelease);
  const since = actions?.unreleased?.tag === release?.tag ? actions?.unreleased : null;
  const days = milestone ? Math.ceil((Date.parse(milestone.due_on!) - Date.now()) / 86_400_000) : 0;
  const all = milestone ? milestone.open + milestone.closed : 0;
  return (
    <aside className="gh-facts" aria-label="The project">
      {main && (
        <button className="gh-fact" onClick={() => onPage("actions")} title="See the runs">
          <strong>
            <span className={`gh-run ${runState(main.run.status, main.run.conclusion).kind}`}>{runState(main.run.status, main.run.conclusion).icon}</span>
            {repo.default_branch} {main.state === "running" ? "is being checked" : main.state}
          </strong>
          <span className="gh-muted">
            {main.run.workflow} · {when(main.run.started_at)}
          </span>
        </button>
      )}
      {milestone && (
        <button className="gh-fact" onClick={() => onPage("roadmap")} title="See the roadmap">
          <strong>
            {milestone.title} · {milestone.closed} of {all} done
          </strong>
          <span className={days < 0 ? "gh-muted gh-late" : "gh-muted"}>
            {days < 0 ? `${-days} day${days === -1 ? "" : "s"} late` : days === 0 ? "due today" : days === 1 ? "due tomorrow" : `due in ${days} days`}
          </span>
          <span className="gh-fact-bar">
            <span style={{ width: `${(100 * milestone.closed) / all}%` }} />
          </span>
        </button>
      )}
      {release && (
        <button className="gh-fact" onClick={() => onPage("actions")} title="See the releases">
          <strong>{release.tag}</strong>
          <span className="gh-muted">
            {[
              release.published_at && `released ${when(release.published_at)}`,
              since && since.commits.length > 0 && `${since.commits.length}${since.more ? "+" : ""} commit${since.commits.length === 1 ? "" : "s"} since`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </button>
      )}
      {onReadme && (
        <button className="gh-more" onClick={onReadme}>
          Read the README
        </button>
      )}
    </aside>
  );
}

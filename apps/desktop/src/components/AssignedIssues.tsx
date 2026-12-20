import { CircleDot } from "lucide-react";
import { openGitHub } from "../actions";
import { baseName } from "../format";
import { useAssignedIssues } from "../githubState";
import type { GhIssue, GhRepo } from "../protocol";
import { SessionChip, StartOnIssue, useSessionLinks } from "./GitHubView";

/** Shown per project, the rest in its GitHub view. */
const SHOWN = 6;

/** On Home: the GitHub issues assigned to the user in these folders' projects, each a click from a session. */
export function AssignedIssues({ folders }: { folders: string[] }) {
  const projects = useAssignedIssues(folders);
  if (projects.length === 0) return null;
  return (
    <section>
      <h2>Issues assigned to you</h2>
      <div className="list">
        {projects.map((p) => (
          <ProjectIssues key={p.project} {...p} />
        ))}
      </div>
    </section>
  );
}

function ProjectIssues({ project, repo, issues }: { project: string; repo: GhRepo; issues: GhIssue[] }) {
  const links = useSessionLinks(project);
  return (
    <>
      {issues.slice(0, SHOWN).map((issue) => {
        const session = links.forIssue(issue.number);
        return (
          <div className="list-row" key={issue.number}>
            <CircleDot size={15} className="gh-icon open" />
            <button className="list-main link-text" title="Read it" onClick={() => openGitHub(project, issue.number)}>
              <span className="strong">{issue.title}</span>
              <span className="muted small">
                {" "}
                #{issue.number} · {baseName(project)}
                {issue.milestone ? ` · ${issue.milestone}` : ""}
              </span>
            </button>
            {session ? <SessionChip info={session} /> : <StartOnIssue issue={issue} repo={repo} project={project} className="gh-start" />}
          </div>
        );
      })}
      {issues.length > SHOWN && (
        <button className="gh-more" onClick={() => openGitHub(project)}>
          {issues.length - SHOWN} more in {baseName(project)}
        </button>
      )}
    </>
  );
}

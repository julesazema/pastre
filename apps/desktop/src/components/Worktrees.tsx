import { useCallback, useEffect, useRef, useState } from "react";
import { listWorktrees, worktreeAction } from "../daemon";
import type { WorktreeInfo } from "../protocol";
import { useApp } from "../store";
import { Modal } from "./Modal";

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "2 uncommitted changes · 3 commits not in main" */
export function worktreeSummary(w: WorktreeInfo): string {
  if (w.error) return w.error;
  const parts: string[] = [];
  if (w.pull) {
    parts.push(w.pull.review ? `a copy of pull request #${w.pull.number}` : `pull request #${w.pull.number}`);
    if (w.changes) parts.push(plural(w.changes, "uncommitted change"));
    if (w.unsaved) parts.push(`${plural(w.unsaved, "commit")} not on GitHub`);
    return parts.join(" · ");
  }
  if (w.changes) parts.push(plural(w.changes, "uncommitted change"));
  if (w.ahead) parts.push(`${plural(w.ahead, "commit")} not in ${w.base}`);
  if (w.behind) parts.push(`${w.behind} behind ${w.base}`);
  return parts.length ? parts.join(" · ") : `nothing new compared to ${w.base}`;
}

/** What closing a worktree's last session leads to: keep, merge or delete it. */
export function WorktreeDialog({ path }: { path: string }) {
  const closing = useApp((s) => s.closing);
  const sessions = useApp((s) => s.sessions);
  const [wt, setWt] = useState<WorktreeInfo | null | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [deleteAfter, setDeleteAfter] = useState(true);
  const [confirmLoss, setConfirmLoss] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  // Next queued worktree, if several were left by closing a tab.
  const close = useCallback(() => useApp.setState((s) => ({ worktreeQueue: s.worktreeQueue.slice(1) })), []);

  const load = useCallback(async () => {
    try {
      const found = (await listWorktrees()).find((w) => w.path === path) ?? null;
      setWt(found);
      if (found) setMessage((m) => m || `Work from ${found.branch}`);
      return found;
    } catch (e) {
      setError(String(e));
      return null;
    }
  }, [path]);

  // Sessions being stopped take a moment to exit: refresh until they're gone.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (let i = 0; i < 20 && !cancelled; i++) {
        const found = await load();
        const { closing, sessions } = useApp.getState();
        const stopping = (id: string) => closing.includes(id) || !sessions[id] || sessions[id].status === "exited";
        if (!found || !found.sessions.some(stopping)) break;
        await new Promise((r) => setTimeout(r, 400));
      }
    })();
    keepButton.current?.focus();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const run = async (action: Parameters<typeof worktreeAction>[1]) => {
    setBusy(true);
    setError(null);
    try {
      const r = await worktreeAction(path, action);
      setResult(r.message);
      setWt(r.worktree);
    } catch (e) {
      setError(String(e).replace(/^Error: /, ""));
      await load();
    }
    setBusy(false);
  };

  const title = wt ? `Worktree ⎇ ${wt.branch}` : "Worktree";
  if (result) {
    return (
      <Modal title={title} onClose={close}>
        <p className="confirm-body">{result}.</p>
        <div className="modal-actions">
          <button className="primary" autoFocus onClick={close}>
            Done
          </button>
        </div>
      </Modal>
    );
  }
  if (wt === null) {
    return (
      <Modal title={title} onClose={close}>
        <p className="confirm-body">This worktree is no longer tracked by Pastre.</p>
        {error && <div className="form-error">{error}</div>}
        <div className="modal-actions">
          <button className="primary" autoFocus onClick={close}>
            Close
          </button>
        </div>
      </Modal>
    );
  }

  const running = wt
    ? wt.sessions.filter((id) => !closing.includes(id) && sessions[id] && sessions[id].status !== "exited").length
    : 0;
  const stopping = wt ? wt.sessions.length - running : 0;
  const blocked = !wt || wt.sessions.length > 0 || busy;
  // A pull request is merged on GitHub.
  const nothingToMerge = !wt || !!wt.pull || (wt.changes === 0 && wt.ahead === 0);
  const unsaved = wt ? (wt.unsaved ?? wt.ahead) : 0;
  const loss = wt ? [wt.changes && plural(wt.changes, "change"), unsaved && plural(unsaved, "commit")].filter(Boolean) : [];

  return (
    <Modal title={title} onClose={close}>
      {!wt ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="worktree-dialog">
          <div className="worktree-path" title={wt.path}>
            {wt.path}
          </div>
          <div className={wt.error ? "form-error" : "worktree-summary"}>{worktreeSummary(wt)}</div>
          {running > 0 && (
            <div className="form-error">{plural(running, "session")} still running here: stop them to merge or delete.</div>
          )}
          {stopping > 0 && running === 0 && <div className="muted small">Waiting for the session to stop…</div>}

          {!nothingToMerge && !wt.error && (
            <div className="worktree-merge">
              {wt.changes > 0 && (
                <label className="field">
                  <span>Commit the uncommitted changes as</span>
                  <input value={message} onChange={(e) => setMessage(e.target.value)} spellCheck={false} />
                </label>
              )}
              <label className="toggle">
                <input type="checkbox" checked={deleteAfter} onChange={(e) => setDeleteAfter(e.target.checked)} />
                <span>Delete the worktree and branch after merging</span>
              </label>
            </div>
          )}
        </div>
      )}
      {error && <div className="form-error">{error}</div>}
      <div className="modal-actions">
        <button ref={keepButton} onClick={close} title="Leave it as it is (Worktrees… in the palette to come back)">
          Keep
        </button>
        <button
          className="danger"
          disabled={blocked}
          onClick={() => {
            if (loss.length && !confirmLoss) setConfirmLoss(true);
            else run({ action: "delete", force: loss.length > 0 });
          }}
        >
          {confirmLoss ? `Delete — lose ${loss.join(" and ")}` : "Delete"}
        </button>
        {!nothingToMerge && (
          <button
            className="primary"
            disabled={blocked || !!wt?.error || (wt!.changes > 0 && !message.trim())}
            onClick={() =>
              run({ action: "merge", commit_message: wt!.changes > 0 ? message.trim() : null, delete: deleteAfter })
            }
          >
            Merge into {wt?.base}
          </button>
        )}
      </div>
    </Modal>
  );
}

/** All worktrees Pastre created, with their state. */
export function Worktrees() {
  const dialog = useApp((s) => s.worktreeQueue[0] ?? null);
  const sessions = useApp((s) => s.sessions);
  const [list, setList] = useState<WorktreeInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => useApp.setState({ worktreesOpen: false });

  const refresh = useCallback(() => {
    listWorktrees()
      .then((l) => {
        setList(l);
        setError(null);
      })
      .catch((e) => setError(String(e)));
  }, []);
  // Again after the keep/merge/delete dialog closes.
  useEffect(() => {
    if (!dialog) refresh();
  }, [dialog, refresh]);

  const forget = async (path: string) => {
    try {
      await worktreeAction(path, { action: "forget" });
    } catch (e) {
      setError(String(e));
    }
    refresh();
  };

  return (
    <Modal title="Worktrees" onClose={close} wide>
      {list === null && !error && <p className="muted">Loading…</p>}
      {list?.length === 0 && (
        <p className="muted">
          No worktrees yet. In the new-session dialog, tick “New git worktree” to give an agent its own checkout and
          branch.
        </p>
      )}
      <div className="worktree-list">
        {list?.map((w) => {
          const tab = w.sessions.find((id) => sessions[id]);
          return (
            <div className="worktree-row" key={w.path}>
              <div className="worktree-info">
                <div>
                  <span className="worktree-branch">⎇ {w.branch}</span>
                  <span className="muted small"> from {w.base}</span>
                  {w.sessions.length > 0 && <span className="worktree-running">● {plural(w.sessions.length, "session")}</span>}
                </div>
                <div className="worktree-path" title={w.path}>
                  {w.path}
                </div>
                <div className={w.error ? "form-error small" : "worktree-summary small"}>{worktreeSummary(w)}</div>
              </div>
              <div className="worktree-actions">
                {tab ? (
                  <button
                    onClick={() => {
                      useApp.setState({ worktreesOpen: false });
                      useApp.getState().activate(tab);
                    }}
                  >
                    Go to session
                  </button>
                ) : (
                  w.exists && (
                    <button onClick={() => useApp.setState({ worktreesOpen: false, launcherOpen: true, launcherPreset: { cwd: w.path } })}>
                      New session here
                    </button>
                  )
                )}
                {w.exists && (
                  <button disabled={w.sessions.length > 0} onClick={() => useApp.setState({ worktreeQueue: [w.path] })}>
                    {w.pull ? "Delete…" : "Merge / delete…"}
                  </button>
                )}
                {!w.exists && <button onClick={() => forget(w.path)}>Forget</button>}
              </div>
            </div>
          );
        })}
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="modal-actions">
        <button onClick={refresh}>Refresh</button>
        <button className="primary" onClick={close}>
          Close
        </button>
      </div>
    </Modal>
  );
}

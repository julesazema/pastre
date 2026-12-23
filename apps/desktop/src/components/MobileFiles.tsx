// A session's files on the phone: the changes (the agent's first), the folder,
// and one file at a time, as its diff or its text. Read-only.

import {
  AtSign,
  ChevronLeft,
  ChevronRight,
  CornerLeftUp,
  File,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { gitChanges, gitDiff, listDir, openVideo, readFile, readPicture, sessionFolders } from "../daemon";
import { baseName, tildePath } from "../format";
import type { DirEntry, SessionFolder, SessionInfo } from "../protocol";
import { mentionFor, relativeTo } from "../terminals";
import { markdownFile } from "../markdown";
import { badge } from "./FilesPanel";
import { Markdown, MarkdownFiles } from "./Markdown";
import { PdfBody } from "./MobilePdf";

function errorText(e: unknown): string {
  return String(e).replace(/^Error: /, "");
}

function parent(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

/** Files shown as pictures (by name; the daemon checks the content). */
export function isPicture(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(path);
}

/** Files shown as PDF pages (by name; the daemon checks the content). */
function isPdf(path: string): boolean {
  return /\.pdf$/i.test(path);
}

/** Files played as videos (by name; the daemon checks the content). */
function isVideo(path: string): boolean {
  return /\.(mp4|m4v|mov|webm|mkv|ogv|3gp)$/i.test(path);
}

/** Files that can be read laid out, besides as their text. */
function isMarkdown(path: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(path);
}

function FileIcon({ path }: { path: string }) {
  const Icon = isPicture(path) ? FileImage : isPdf(path) ? FileText : isVideo(path) ? FileVideo : isMarkdown(path) ? FileText : File;
  return <Icon size={15} className="muted" />;
}

function join(dir: string, name: string): string {
  return dir.endsWith("/") ? dir + name : `${dir}/${name}`;
}

/**
 * While mounted, the phone's back button calls `onClose` (the layer has a history
 * entry of its own). Returns the way to close it from a button, the same way.
 */
export function useBackLayer(name: string, onClose: () => void): () => void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const key = `pastreLayer:${name}`;
  useEffect(() => {
    // Back on its own entry (a session opened over it was left): no second one.
    if (!(history.state as Record<string, unknown> | null)?.[key])
      history.pushState({ ...(history.state ?? {}), [key]: true }, "");
    const onPop = () => {
      if (!(history.state as Record<string, unknown> | null)?.[key]) closeRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [key]);
  return useCallback(() => {
    if ((history.state as Record<string, unknown> | null)?.[key]) history.back();
    else closeRef.current();
  }, [key]);
}

/** Closes the layer `name` from elsewhere, as the back button would. */
export function leaveLayer(name: string) {
  if ((history.state as Record<string, unknown> | null)?.[`pastreLayer:${name}`]) history.back();
}

type Tab = "changes" | "folder" | "claude";

interface Props {
  info: SessionInfo;
  onClose: () => void;
  /** Puts text (a file's @mention) in the input bar. */
  onMention?: (text: string) => void;
}

export function MobileFiles({ info, onClose, onMention }: Props) {
  const close = useBackLayer("files", onClose);
  const [tab, setTab] = useState<Tab>("changes");
  const [changes, setChanges] = useState<Map<string, string> | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);
  const [dir, setDir] = useState(info.cwd);
  const [listing, setListing] = useState<{ entries: DirEntry[]; truncated: boolean } | { error: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [folders, setFolders] = useState<SessionFolder[]>([]);

  const refresh = useCallback(() => {
    gitChanges(info.cwd)
      .then((r) => {
        setChanges(new Map(r.changes.map((c) => [c.path, c.status])));
        setGitError(r.root ? null : "This folder is not in a git repository.");
      })
      .catch((e) => {
        setChanges(new Map());
        setGitError(errorText(e));
      });
  }, [info.cwd]);
  useEffect(refresh, [refresh]);

  // The folders claude keeps for the conversation (scratchpad…): a tab of their own.
  useEffect(() => {
    if (info.agent !== "claude") return;
    sessionFolders(info.id)
      .then(setFolders)
      .catch(() => setFolders([]));
  }, [info.id, info.agent, reload]);

  useEffect(() => {
    setListing(null);
    listDir(dir)
      .then(setListing)
      .catch((e) => setListing({ error: errorText(e) }));
  }, [dir, reload]);

  const touched = info.touched_files ?? [];
  const written = new Set(touched);
  const other = changes ? [...changes.keys()].filter((p) => !written.has(p)).sort() : [];
  const where = (path: string) => {
    const rel = relativeTo(info.cwd, parent(path));
    return rel === "." ? "" : (rel ?? parent(path));
  };

  const row = (path: string) => {
    const b = badge(changes?.get(path));
    return (
      <button key={path} className="m-file" onClick={() => setOpen(path)}>
        <FileIcon path={path} />
        <span className="m-file-text">
          <span className={`m-file-name${b?.kind === "deleted" ? " deleted" : ""}`}>{baseName(path)}</span>
          {where(path) && <span className="m-file-dir">{where(path)}</span>}
        </span>
        {b && <span className={`file-badge ${b.kind}`} title={b.title}>{b.letter}</span>}
      </button>
    );
  };

  return (
    <div className="m-app m-layer">
      <header className="m-header">
        <button className="m-icon" aria-label="Back" onClick={close}>
          <ChevronLeft size={22} />
        </button>
        <div className="m-head-text">
          <span className="m-head-name">Files</span>
          <span className="m-head-state">{info.name}</span>
        </div>
        <button className="m-icon" aria-label="Refresh" onClick={() => (refresh(), setReload((n) => n + 1))}>
          <RefreshCw size={18} />
        </button>
      </header>
      <div className="m-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "changes"} className={tab === "changes" ? "on" : ""} onClick={() => setTab("changes")}>
          Changes{changes && changes.size > 0 ? ` (${changes.size})` : ""}
        </button>
        <button role="tab" aria-selected={tab === "folder"} className={tab === "folder" ? "on" : ""} onClick={() => setTab("folder")}>
          Folder
        </button>
        {folders.length > 0 && (
          <button role="tab" aria-selected={tab === "claude"} className={tab === "claude" ? "on" : ""} onClick={() => setTab("claude")}>
            Claude
          </button>
        )}
      </div>
      <main className="m-list">
        {tab === "changes" && (
          <>
            {changes === null && <p className="m-empty">Looking for changes…</p>}
            {touched.length > 0 && (
              <section>
                <h2 className="m-section-title">Written by the agent</h2>
                {touched.map(row)}
              </section>
            )}
            {other.length > 0 && (
              <section>
                <h2 className="m-section-title">{touched.length > 0 ? "Other uncommitted changes" : "Uncommitted changes"}</h2>
                {other.map(row)}
              </section>
            )}
            {changes !== null && touched.length === 0 && other.length === 0 && !gitError && (
              <p className="m-empty">No uncommitted changes.</p>
            )}
            {gitError && <p className="m-empty">{gitError}</p>}
          </>
        )}
        {tab === "folder" && (
          <>
            <div className="m-crumb">
              <span className="m-crumb-path">
                {relativeTo(info.cwd, dir) === "." ? baseName(dir) : (relativeTo(info.cwd, dir) ?? tildePath(dir))}
              </span>
              {dir !== "/" && (
                <button className="m-icon" aria-label="Up one folder" onClick={() => setDir(parent(dir))}>
                  <CornerLeftUp size={17} />
                </button>
              )}
            </div>
            {listing === null && <p className="m-empty">Reading the folder…</p>}
            {listing && "error" in listing && <p className="m-empty">{listing.error}</p>}
            {listing &&
              "entries" in listing &&
              listing.entries.map((e) => {
                const path = join(dir, e.name);
                const b = e.dir ? null : badge(changes?.get(path));
                return (
                  <button
                    key={e.name}
                    className={`m-file${e.ignored ? " ignored" : ""}`}
                    onClick={() => (e.dir ? setDir(path) : setOpen(path))}
                  >
                    {e.dir ? <Folder size={15} className="m-folder-icon" /> : <FileIcon path={path} />}
                    <span className="m-file-text">
                      <span className="m-file-name">{e.name}</span>
                    </span>
                    {b && <span className={`file-badge ${b.kind}`}>{b.letter}</span>}
                    {e.dir && <ChevronRight size={15} className="muted" />}
                  </button>
                );
              })}
            {listing && "entries" in listing && listing.truncated && (
              <p className="m-empty">Only the first entries are shown.</p>
            )}
          </>
        )}
        {tab === "claude" &&
          folders.map((folder) => (
            <button
              key={folder.path}
              className="m-file"
              onClick={() => {
                setDir(folder.path);
                setTab("folder");
              }}
            >
              <Folder size={15} className="m-folder-icon" />
              <span className="m-file-text">
                <span className="m-file-name">{folder.label}</span>
                <span className="m-file-dir">{folder.hint}</span>
              </span>
              <ChevronRight size={15} className="muted" />
            </button>
          ))}
      </main>
      {open && (
        <FileView
          info={info}
          path={open}
          changed={changes?.has(open) ?? false}
          onClose={() => setOpen(null)}
          onMention={
            onMention && info.status !== "exited"
              ? (text) => {
                  onMention(text);
                  // Both layers: back to the session.
                  history.go(-2);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** A file named in a conversation (`src/a.ts:42`, relative to `cwd`), as a path to open. */
export function resolveFile(cwd: string, named: string): string {
  const path = named.replace(/:\d+(?::\d+)?$/, "").replace(/^\.\//, "");
  if (path.startsWith("/")) return path;
  return join(cwd, path);
}

/** `named` in the Markdown file `from`, as a path: beside that file, as links go, else from
 *  the session's folder, as agents and READMEs name files. */
async function findNamed(from: string, cwd: string, named: string): Promise<string> {
  const [beside, inSession] = [parent(from), cwd].map((dir) => {
    const parts: string[] = [];
    for (const part of resolveFile(dir, named).split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return `/${parts.join("/")}`;
  });
  if (beside === inSession) return beside;
  const there = await listDir(parent(beside)).then(
    ({ entries }) => entries.some((e) => e.name === baseName(beside)),
    () => false,
  );
  return there ? beside : inSession;
}

export function FileView({
  info,
  path,
  changed,
  depth = 0,
  onClose,
  onMention,
}: {
  info: SessionInfo;
  path: string;
  /** Opened from a link in another file: how many are under it. */
  depth?: number;
  changed: boolean;
  onClose: () => void;
  onMention?: (text: string) => void;
}) {
  const close = useBackLayer(depth ? `file${depth}` : "file", onClose);
  const picture = isPicture(path);
  const pdf = isPdf(path);
  const video = isVideo(path);
  const markdown = isMarkdown(path);
  // Their diff says only that their bytes changed: the picture, the pages or the video come first.
  const [mode, setMode] = useState<"diff" | "read" | "text">(
    changed && !picture && !pdf && !video ? "diff" : markdown ? "read" : "text",
  );
  /** A file named in this one, opened over it. */
  const [linked, setLinked] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ diff: string; truncated: boolean } | { error: string } | null>(null);
  const [file, setFile] = useState<{ text: string | null; size: number; truncated: boolean } | { error: string } | null>(
    null,
  );

  useEffect(() => {
    if (mode === "diff" && diff === null) {
      gitDiff(path)
        .then(setDiff)
        .catch((e) => setDiff({ error: errorText(e) }));
    }
    if (mode !== "diff" && file === null && !picture && !pdf && !video) {
      readFile(path)
        .then(setFile)
        .catch((e) => setFile({ error: errorText(e) }));
    }
  }, [mode, path, diff, file, picture, pdf, video]);

  const rel = relativeTo(info.cwd, path) ?? path;

  return (
    <div className="m-app m-layer">
      <header className="m-header">
        <button className="m-icon" aria-label="Back" onClick={close}>
          <ChevronLeft size={22} />
        </button>
        <div className="m-head-text">
          <span className="m-head-name">{baseName(path)}</span>
          <span className="m-head-state">{rel}</span>
        </div>
        {onMention && (
          <button className="m-icon" aria-label="Mention in the prompt" title="Mention in the prompt" onClick={() => onMention(mentionFor(info, path))}>
            <AtSign size={18} />
          </button>
        )}
      </header>
      <div className="m-tabs" role="tablist">
        <button role="tab" aria-selected={mode === "diff"} className={mode === "diff" ? "on" : ""} onClick={() => setMode("diff")}>
          Changes
        </button>
        {markdown && (
          <button role="tab" aria-selected={mode === "read"} className={mode === "read" ? "on" : ""} onClick={() => setMode("read")}>
            Read
          </button>
        )}
        <button role="tab" aria-selected={mode === "text"} className={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>
          {picture ? "Picture" : pdf ? "PDF" : video ? "Video" : markdown ? "Source" : "File"}
        </button>
      </div>
      <main className="m-code-scroll">
        {mode === "diff" && <DiffBody diff={diff} />}
        {mode === "read" && (
          <MarkdownBody file={file} onOpenFile={(named) => findNamed(path, info.cwd, named).then(setLinked)} />
        )}
        {mode === "text" &&
          (picture ? (
            <PictureBody path={path} />
          ) : pdf ? (
            <PdfBody path={path} />
          ) : video ? (
            <VideoBody path={path} />
          ) : (
            <TextBody file={file} />
          ))}
      </main>
      {linked && (
        <FileView
          info={info}
          path={linked}
          depth={depth + 1}
          changed={(info.touched_files ?? []).includes(linked)}
          onClose={() => setLinked(null)}
        />
      )}
    </div>
  );
}

function DiffBody({ diff }: { diff: { diff: string; truncated: boolean } | { error: string } | null }) {
  if (diff === null) return <p className="m-empty">Reading the changes…</p>;
  if ("error" in diff) return <p className="m-empty">{diff.error}</p>;
  if (!diff.diff) return <p className="m-empty">No uncommitted changes in this file.</p>;
  if (!diff.diff.includes("\n@@") && /^Binary files /m.test(diff.diff)) {
    return <p className="m-empty">Not a text file: it changed, but its changes can't be shown line by line.</p>;
  }
  return (
    <>
      <DiffLines text={diff.diff} />
      {diff.truncated && <p className="m-empty">The diff is too long: only its beginning is shown.</p>}
    </>
  );
}

/** A unified diff, line by line, with git's headers left out. */
export function DiffLines({ text }: { text: string }) {
  const lines = text.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((l) => l.startsWith("@@"));
  return (
    <div className="m-code">
      {(start < 0 ? lines : lines.slice(start)).map((line, i) => {
        const kind = line.startsWith("@@")
          ? "hunk"
          : line.startsWith("+")
            ? "add"
            : line.startsWith("-")
              ? "del"
              : line.startsWith("\\")
                ? "meta"
                : "";
        return (
          <div key={i} className={`m-code-line ${kind}`}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

const LINES_SHOWN = 6000;

function TextBody({ file }: { file: { text: string | null; size: number; truncated: boolean } | { error: string } | null }) {
  if (file === null) return <p className="m-empty">Reading the file…</p>;
  if ("error" in file) return <p className="m-empty">{file.error}</p>;
  if (file.text === null) return <p className="m-empty">Not a text file ({Math.ceil(file.size / 1024)} KB).</p>;
  const lines = file.text.replace(/\n$/, "").split("\n");
  return (
    <>
      <div className="m-code numbered">
        {lines.slice(0, LINES_SHOWN).map((line, i) => (
          <div key={i} className="m-code-line">
            <span className="m-code-num">{i + 1}</span>
            <span className="m-code-text">{line || " "}</span>
          </div>
        ))}
      </div>
      {(file.truncated || lines.length > LINES_SHOWN) && (
        <p className="m-empty">The file is long: only its beginning is shown.</p>
      )}
    </>
  );
}

/** A Markdown file laid out. The files it names open over it. */
function MarkdownBody({ file, onOpenFile }: {
  file: { text: string | null; size: number; truncated: boolean } | { error: string } | null;
  onOpenFile: (named: string) => void;
}) {
  if (file === null || "error" in file || file.text === null) return <TextBody file={file} />;
  const lines = file.text.split("\n");
  const cut = lines.length > LINES_SHOWN;
  const text = markdownFile(cut ? lines.slice(0, LINES_SHOWN).join("\n") : file.text);
  if (!text) return <p className="m-empty">Nothing to read in this file.</p>;
  return (
    <div className="m-doc">
      <MarkdownFiles.Provider value={onOpenFile}>
        <Markdown text={text} />
      </MarkdownFiles.Provider>
      {(file.truncated || cut) && <p className="m-empty">The file is long: only its beginning is shown.</p>}
    </div>
  );
}

function fileSize(size: number): string {
  return size < 1024 * 1024 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** A video in the phone's own player, streamed as it plays. */
function VideoBody({ path }: { path: string }) {
  const [state, setState] = useState<{ url: string; src: string; size: number } | { error: string } | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [tries, setTries] = useState(0);
  /** Where it was, to go on from there after a lost connection. */
  const at = useRef(0);

  useEffect(() => {
    let stopped = false;
    setState(null);
    openVideo(path)
      // iOS shows no picture before playing unless asked for a moment of the video. Set once:
      // a new address would start the player over.
      .then(({ url, size }) => !stopped && setState({ url, size, src: `${url}#t=${Math.max(0.001, at.current)}` }))
      .catch((e) => !stopped && setState({ error: errorText(e) }));
    return () => {
      stopped = true;
    };
  }, [path, tries]);

  /** The player says little of what went wrong: ask whether the file still comes. */
  const failed = async (url: string) => {
    const comes = await fetch(url, { method: "HEAD" }).then((r) => r.ok, () => false);
    setState((now) =>
      now && "url" in now && now.url === url
        ? { error: comes ? "This device can't play this video's format." : "The video stopped coming from the computer." }
        : now,
    );
  };

  if (state === null) return <p className="m-empty">Opening the video…</p>;
  if ("error" in state)
    return (
      <div className="m-empty">
        <p>{state.error}</p>
        <button onClick={() => setTries(tries + 1)}>Try again</button>
      </div>
    );
  return (
    <div className="m-video-view">
      <video
        src={state.src}
        controls
        playsInline
        preload="metadata"
        onLoadedMetadata={(e) => setNatural({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight })}
        onTimeUpdate={(e) => (at.current = e.currentTarget.currentTime)}
        onError={() => failed(state.url)}
      />
      <p className="m-picture-info">
        {natural && natural.w > 0 && `${natural.w} × ${natural.h} · `}
        {fileSize(state.size)}
      </p>
    </div>
  );
}

/** A picture, fitted to the screen; a tap shows it at its own size (scrolling). */
function PictureBody({ path }: { path: string }) {
  const [state, setState] = useState<{ url: string; size: number } | { error: string } | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    let url: string | null = null;
    let stopped = false;
    readPicture(path)
      .then(({ blob, size }) => {
        if (stopped) return;
        url = URL.createObjectURL(blob);
        setState({ url, size });
      })
      .catch((e) => !stopped && setState({ error: errorText(e) }));
    return () => {
      stopped = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);

  if (state === null) return <p className="m-empty">Reading the picture…</p>;
  if ("error" in state) return <p className="m-empty">{state.error}</p>;
  return (
    <div className={`m-picture-view${zoomed ? " zoomed" : ""}`}>
      <img
        src={state.url}
        alt={baseName(path)}
        onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        onClick={() => setZoomed(!zoomed)}
      />
      <p className="m-picture-info">
        {natural && `${natural.w} × ${natural.h} · `}
        {fileSize(state.size)}
        {" · "}
        {zoomed ? "tap to fit" : "tap for full size"}
      </p>
    </div>
  );
}

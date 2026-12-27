import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { FolderOpen, ListTree, Maximize2, MessagesSquare, Minimize2, SquareTerminal, X } from "lucide-react";
import {
  canDropOnPane,
  closeSession,
  dropOnPane,
  endDrag,
  openContextMenu,
  portItems,
  revealFolder,
  sideAt,
  startDrag,
  startRename,
  toggleChat,
  toggleZoom,
} from "../actions";
import { useNow } from "../format";
import { stateLine } from "../sessionText";
import { dividers, leaves, rects, setRatio, type Divider, type Rect, type Side, type Tab } from "../layout";
import type { SessionInfo } from "../protocol";
import { IS_DESKTOP } from "../platform";
import { activeTab, showsChat, useApp } from "../store";
import { ChatPane } from "./ChatPane";
import { ExitedBanner } from "./Placeholders";
import { StatusDot } from "./StatusDot";
import { RenameInput } from "./TabBar";
import { TerminalPane } from "./TerminalPane";
import { FILE_DRAG } from "./FilesPanel";
import { sendPictures } from "../web/sendPictures";
import { mentionFor, pasteInto } from "../terminals";

/** Half the gap between panes, in px. */
const GAP = 2;
const EPS = 1e-6;
const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 };

function paneStyle(r: Rect): CSSProperties {
  const left = r.x > EPS ? GAP : 0;
  const right = r.x + r.w < 1 - EPS ? GAP : 0;
  const top = r.y > EPS ? GAP : 0;
  const bottom = r.y + r.h < 1 - EPS ? GAP : 0;
  return {
    left: `calc(${r.x * 100}% + ${left}px)`,
    top: `calc(${r.y * 100}% + ${top}px)`,
    width: `calc(${r.w * 100}% - ${left + right}px)`,
    height: `calc(${r.h * 100}% - ${top + bottom}px)`,
  };
}

/**
 * Every session's terminal, positioned by its tab's layout. Panes are rendered flat,
 * in creation order, so a layout change never moves a terminal in the DOM (which
 * would cost it its focus and, for WebGL, possibly its canvas).
 */
export function Workspace({ hidden }: { hidden: boolean }) {
  const sessions = useApp((s) => s.sessions);
  const tabs = useApp((s) => s.tabs);
  const active = useApp((s) => s.active);
  const shownTab = useApp(activeTab);
  // Under the home page every pane is hidden (but stays mounted).
  const current = hidden ? undefined : shownTab;

  const placed = useMemo(() => {
    const where = new Map<string, { tab: Tab; rect: Rect | undefined; multi: boolean }>();
    for (const tab of tabs) {
      const ids = leaves(tab.root);
      const layout = tab.zoomed ? new Map([[tab.focus, FULL]]) : rects(tab.root);
      for (const id of ids) where.set(id, { tab, rect: layout.get(id), multi: ids.length > 1 && !tab.zoomed });
    }
    return where;
  }, [tabs]);

  const ordered = useMemo(
    () => Object.values(sessions).sort((a, b) => a.created_at_ms - b.created_at_ms),
    [sessions],
  );

  return (
    <main className="workspace" style={hidden ? { visibility: "hidden" } : undefined}>
      {ordered.map((info) => {
        const p = placed.get(info.id);
        if (!p) return null;
        const visible = p.tab === current && p.rect !== undefined;
        return (
          <Pane
            key={info.id}
            info={info}
            rect={p.rect ?? FULL}
            visible={visible}
            multi={p.multi}
            focused={info.id === active}
            zoomed={!!p.tab.zoomed}
          />
        );
      })}
      {current && !current.zoomed && dividers(current.root).map((d) => <DividerHandle key={d.path.join("")} tab={current} divider={d} />)}
    </main>
  );
}

function Pane({
  info,
  rect,
  visible,
  multi,
  focused,
  zoomed,
}: {
  info: SessionInfo;
  rect: Rect;
  visible: boolean;
  multi: boolean;
  focused: boolean;
  zoomed: boolean;
}) {
  const renaming = useApp((s) => s.renaming?.id === info.id && s.renaming.in === "tabs");
  const dragging = useApp((s) => s.dragging);
  const chat = useApp((s) => showsChat(s, info));
  // Where a dragged tab or pane would go, while it hovers this pane.
  const [drop, setDrop] = useState<Side | null>(null);
  useEffect(() => {
    if (!dragging) setDrop(null);
  }, [dragging]);
  const now = useNow(multi || zoomed ? 1000 : 60_000);
  const classes = ["pane", multi && "multi", focused && "focused", info.attention && "attention", zoomed && "zoomed"]
    .filter(Boolean)
    .join(" ");
  const take = () => {
    if (useApp.getState().active !== info.id) useApp.getState().activate(info.id);
  };
  return (
    <div
      className={classes}
      style={{ ...paneStyle(rect), display: visible ? "flex" : "none" }}
      onFocus={take}
      onMouseDown={take}
    >
      {(multi || zoomed) && (
        <div
          className="pane-header"
          draggable={multi && !renaming}
          onDragStart={(e) => startDrag(e, { kind: "pane", id: info.id })}
          onDragEnd={endDrag}
          onDoubleClick={() => startRename(info.id)}
          onContextMenu={(e) =>
            openContextMenu(e, [
              { label: "Rename", hint: "F2", run: () => startRename(info.id) },
              ...portItems(info),
              { label: "Close", run: () => closeSession(info.id) },
            ])
          }
        >
          <StatusDot status={info.status} attention={info.attention} />
          {renaming ? (
            <RenameInput info={info} className="pane-rename" />
          ) : (
            <span className="pane-name" title={info.cwd}>
              {info.name}
            </span>
          )}
          {info.worktree && <span className="tab-branch">⎇ {info.worktree.branch}</span>}
          <span className={`pane-detail ${info.status}`}>{stateLine(info, now)}</span>
          <span className="tabbar-spacer" />
          {IS_DESKTOP && (
            <button className="pane-button" title="Open folder in file manager" onClick={() => revealFolder(info.cwd)}>
              <FolderOpen size={13} />
            </button>
          )}
          {info.agent === "claude" && (
            <button
              className="pane-button"
              title={`Show the ${chat ? "terminal" : "conversation"} (Ctrl+Shift+M)`}
              onClick={() => toggleChat(info.id)}
            >
              {chat ? <SquareTerminal size={13} /> : <MessagesSquare size={13} />}
            </button>
          )}
          <button className="pane-button" title="Activity" onClick={() => useApp.setState({ historyFor: info.id })}>
            <ListTree size={13} />
          </button>
          <button className="pane-button" title={zoomed ? "Show all panes (Ctrl+Shift+Z)" : "Zoom (Ctrl+Shift+Z)"} onClick={() => toggleZoom()}>
            {zoomed ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button className="pane-button" title="Close pane (Ctrl+Shift+W)" onClick={() => closeSession(info.id)}>
            <X size={14} />
          </button>
        </div>
      )}
      <div
        className="pane-body"
        // A file dragged from the files panel: mention it in this session's prompt.
        // A tab or a pane: split this pane, on the side nearest the pointer.
        onDragOver={(e) => {
          if (dragging) {
            if (!canDropOnPane(dragging, info.id)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            const side = sideAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
            if (side !== drop) setDrop(side);
            return;
          }
          const files = !IS_DESKTOP && e.dataTransfer.types.includes("Files");
          if (info.status !== "exited" && (files || e.dataTransfer.types.includes(FILE_DRAG))) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
          }
        }}
        // WebKit also reports leaving for the terminal's own elements: only clear once the pointer is out.
        onDragLeave={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const out = e.clientX <= box.left || e.clientX >= box.right || e.clientY <= box.top || e.clientY >= box.bottom;
          if (out) setDrop(null);
        }}
        onDrop={(e) => {
          if (dragging) {
            e.preventDefault();
            if (drop) dropOnPane(dragging, info.id, drop);
            endDrag();
            return;
          }
          // From another computer: its pictures are sent, as when pasted.
          if (!IS_DESKTOP && e.dataTransfer.files.length) {
            e.preventDefault();
            take();
            if (info.status !== "exited") void sendPictures(info.id, [...e.dataTransfer.files]);
            return;
          }
          const path = e.dataTransfer.getData(FILE_DRAG);
          if (!path) return;
          e.preventDefault();
          take();
          pasteInto(info.id, mentionFor(info, path));
        }}
      >
        <TerminalPane id={info.id} visible={visible} covered={chat} />
        {chat && <ChatPane info={info} visible={visible} />}
        {info.status === "exited" && <ExitedBanner info={info} />}
        {drop && <div className={`pane-drop ${drop}`} />}
      </div>
    </div>
  );
}

/** Drag to resize the split; double-click to even it out. */
function DividerHandle({ tab, divider }: { tab: Tab; divider: Divider }) {
  const { rect, dir, ratio, path } = divider;
  const row = dir === "row";
  const style: CSSProperties = row
    ? { left: `${(rect.x + rect.w * ratio) * 100}%`, top: `${rect.y * 100}%`, height: `${rect.h * 100}%` }
    : { top: `${(rect.y + rect.h * ratio) * 100}%`, left: `${rect.x * 100}%`, width: `${rect.w * 100}%` };

  const update = (value: number) =>
    useApp.setState((s) => ({
      tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, root: setRatio(t.root, path, value) } : t)),
    }));

  return (
    <div
      className={`divider ${row ? "row" : "column"}`}
      style={style}
      onDoubleClick={() => update(0.5)}
      onPointerDown={(e) => {
        e.preventDefault();
        const handle = e.currentTarget;
        const area = handle.parentElement!.getBoundingClientRect();
        handle.setPointerCapture(e.pointerId);
        handle.classList.add("dragging");
        const move = (ev: PointerEvent) => {
          const fraction = row ? (ev.clientX - area.left) / area.width : (ev.clientY - area.top) / area.height;
          update(row ? (fraction - rect.x) / rect.w : (fraction - rect.y) / rect.h);
        };
        const up = () => {
          handle.classList.remove("dragging");
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", up);
          handle.removeEventListener("pointercancel", up);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
      }}
    />
  );
}

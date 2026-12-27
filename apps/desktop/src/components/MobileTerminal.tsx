import { ArrowDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { request, setOutputSink } from "../daemon";
import type { SessionId } from "../protocol";
import { readPrompt, type Prompt } from "../prompts";
import { useApp } from "../store";
import { terminals } from "../terminals";
import { themeById } from "../themes";

const FONT = '"JetBrains Mono", "Fira Code", "DejaVu Sans Mono", "Menlo", "Noto Sans Mono", monospace';
const LINE_HEIGHT = 1.15;
/** "Readable": a fixed size, the terminal then scrolls sideways. */
export const READABLE_FONT = 12;

/** Width of one cell for a 1px font, measured once. */
let cellRatio: number | null = null;
function cellWidthPerPx(): number {
  if (cellRatio === null) {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return 0.6;
    ctx.font = `100px ${FONT}`;
    cellRatio = ctx.measureText("W".repeat(10)).width / 1000 || 0.6;
  }
  return cellRatio;
}

interface Props {
  id: SessionId;
  /** Fit the session's width to the screen (else READABLE_FONT, scrolling sideways). */
  fitWidth: boolean;
  /** The visible lines changed (for the quick answers). */
  onScreen?: (t: Terminal) => void;
  /** Kept running but not shown (the conversation view reads its prompts). */
  hidden?: boolean;
}

/**
 * A session's terminal on a phone. It keeps the session's own size (the desktop's),
 * so watching from the phone never rewraps the desktop's view; the font is scaled
 * to show its whole width. Keys come from the input bar, not from xterm's keyboard.
 */
export function MobileTerminal({ id, fitWidth, onScreen, hidden = false }: Props) {
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const epoch = useApp((s) => s.epoch);
  const cols = useApp((s) => s.sessions[id]?.cols ?? 80);
  const rows = useApp((s) => s.sessions[id]?.rows ?? 24);
  const theme = useApp((s) => s.theme);
  const screenCb = useRef(onScreen);
  screenCb.current = onScreen;
  const [scrolledUp, setScrolledUp] = useState(false);

  useEffect(() => {
    const info = useApp.getState().sessions[id];
    const t = new Terminal({
      fontFamily: FONT,
      fontSize: READABLE_FONT,
      lineHeight: LINE_HEIGHT,
      cols: info?.cols ?? 80,
      rows: info?.rows ?? 24,
      scrollback: 5000,
      cursorBlink: false,
      disableStdin: true, // typed from the input bar
      allowProposedApi: true,
      theme: themeById(useApp.getState().theme).terminal,
    });
    t.loadAddon(new Unicode11Addon());
    t.unicode.activeVersion = "11";
    t.open(host.current!);
    // No on-screen keyboard when the terminal is tapped: the input bar types.
    t.textarea?.setAttribute("inputmode", "none");
    t.textarea?.setAttribute("tabindex", "-1");

    let timer: number | undefined;
    const buffer = () => t.buffer.active;
    const updateScrolled = () => setScrolledUp(buffer().viewportY < buffer().baseY);
    const parsed = t.onWriteParsed(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => screenCb.current?.(t), 120);
      updateScrolled();
    });
    const scrolled = t.onScroll(updateScrolled);
    const stopTouch = followTouch(outer.current!, t, updateScrolled);
    const unsink = setOutputSink(id, { data: (bytes) => t.write(bytes), reset: () => t.reset() });
    term.current = t;
    terminals.set(id, t);
    return () => {
      window.clearTimeout(timer);
      parsed.dispose();
      scrolled.dispose();
      stopTouch();
      terminals.delete(id);
      unsink();
      request({ method: "detach", params: { session: id } }).catch(() => {});
      t.dispose();
      term.current = null;
    };
  }, [id]);

  // Attach at the session's own size (attaching resizes to the size given).
  useEffect(() => {
    const t = term.current;
    if (!t || epoch === 0) return;
    const info = useApp.getState().sessions[id];
    if (info) t.resize(info.cols, info.rows);
    request({ method: "attach", params: { session: id, cols: t.cols, rows: t.rows, redraw: true } }).catch((e) =>
      t.write(`\r\n\x1b[31m[Pastre] cannot attach: ${e}\x1b[0m\r\n`),
    );
  }, [id, epoch]);

  // Follow the session's size, whoever changed it, and fit the font to the width.
  useEffect(() => {
    const t = term.current;
    const el = outer.current;
    if (!t || !el) return;
    if (t.cols !== cols || t.rows !== rows) t.resize(cols, rows);
    const fit = () => {
      const width = el.clientWidth - 8;
      if (width <= 0) return;
      const size = fitWidth ? Math.max(3, Math.min(16, width / (cols * cellWidthPerPx()))) : READABLE_FONT;
      if (Math.abs((t.options.fontSize ?? 0) - size) > 0.05) t.options.fontSize = Math.floor(size * 10) / 10;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [cols, rows, fitWidth]);

  useEffect(() => {
    if (term.current) term.current.options.theme = themeById(theme).terminal;
  }, [theme]);

  return (
    <div className={`m-term-wrap${hidden ? " hidden" : ""}`} aria-hidden={hidden || undefined}>
      <div className={`m-term${fitWidth ? " fit" : ""}`} ref={outer}>
        <div className="m-term-host" ref={host} />
      </div>
      {scrolledUp && !hidden && (
        <button
          className="m-to-bottom"
          aria-label="Back to the latest output"
          onClick={() => {
            term.current?.scrollToBottom();
            setScrolledUp(false);
          }}
        >
          <ArrowDown size={18} />
        </button>
      )}
    </div>
  );
}

/**
 * Scrolls the terminal's history with a finger (xterm only follows the mouse
 * wheel), with momentum when the finger lets go. A gesture that starts sideways
 * is left to the browser, which scrolls the wide terminal horizontally.
 */
function followTouch(el: HTMLElement, t: Terminal, onScrolled: () => void): () => void {
  let lastY = 0;
  let lastX = 0;
  let axis: "x" | "y" | null = null;
  let carry = 0; // pixels not yet scrolled (less than a line)
  let velocity = 0; // px per ms, positive: finger going down
  let lastTime = 0;
  let frame = 0;

  const rowHeight = () => {
    const screen = t.element?.querySelector(".xterm-screen");
    return Math.max(4, (screen?.clientHeight ?? 0) / t.rows || 14);
  };
  // One continuous page: the history, then the screen, of which the box may show
  // only part (larger text). Going up, the box scrolls first, then the history;
  // going down, the history first, then the box.
  const scrollBy = (px: number) => {
    if (px > 0 && el.scrollTop > 0) {
      const take = Math.min(px, el.scrollTop);
      el.scrollTop -= take;
      px -= take;
    }
    const buffer = t.buffer.active;
    if (px < 0 && buffer.viewportY >= buffer.baseY) {
      el.scrollTop -= px;
      carry = 0;
      return;
    }
    if (px === 0) return;
    carry += px;
    const lines = Math.trunc(carry / rowHeight());
    if (lines !== 0) {
      carry -= lines * rowHeight();
      // Finger down shows earlier lines.
      t.scrollLines(-lines);
      onScrolled();
    }
  };

  const start = (e: TouchEvent) => {
    cancelAnimationFrame(frame);
    if (e.touches.length !== 1) return;
    lastY = e.touches[0].clientY;
    lastX = e.touches[0].clientX;
    lastTime = e.timeStamp;
    axis = null;
    carry = 0;
    velocity = 0;
  };
  const move = (e: TouchEvent) => {
    if (e.touches.length !== 1) return;
    const { clientX, clientY } = e.touches[0];
    const dy = clientY - lastY;
    const dx = clientX - lastX;
    if (axis === null) {
      if (Math.abs(dy) < 4 && Math.abs(dx) < 4) return;
      axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
    }
    if (axis !== "y") return;
    e.preventDefault();
    const dt = Math.max(1, e.timeStamp - lastTime);
    velocity = 0.8 * (dy / dt) + 0.2 * velocity;
    lastY = clientY;
    lastX = clientX;
    lastTime = e.timeStamp;
    scrollBy(dy);
  };
  const end = () => {
    if (axis !== "y" || Math.abs(velocity) < 0.15) return;
    let prev = performance.now();
    const step = (now: number) => {
      const dt = now - prev;
      prev = now;
      scrollBy(velocity * dt);
      velocity *= Math.pow(0.995, dt);
      if (Math.abs(velocity) > 0.05) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };

  el.addEventListener("touchstart", start, { passive: true });
  el.addEventListener("touchmove", move, { passive: false });
  el.addEventListener("touchend", end, { passive: true });
  return () => {
    cancelAnimationFrame(frame);
    el.removeEventListener("touchstart", start);
    el.removeEventListener("touchmove", move);
    el.removeEventListener("touchend", end);
  };
}

/** The terminal's whole text (history and screen), lines unwrapped, for selecting it. */
export function terminalText(t: Terminal): string {
  const buffer = t.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.join("\n");
}

/** The prompt on screen (see prompts.ts), with enough of the history for a long question. */
export function promptOn(t: Terminal): Prompt | null {
  const buffer = t.buffer.active;
  const start = Math.max(0, buffer.baseY - 60);
  const lines: string[] = [];
  for (let y = start; y < buffer.baseY + t.rows; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
  return readPrompt(lines, buffer.baseY - start);
}

/** Claude's mode as written under its prompt ("plan mode on"); null in the usual one. */
export function modeOn(t: Terminal): string | null {
  const buffer = t.buffer.active;
  for (let y = buffer.baseY + t.rows - 1; y >= Math.max(buffer.baseY, buffer.baseY + t.rows - 6); y--) {
    const line = buffer.getLine(y)?.translateToString(true) ?? "";
    const mode = /^\W*([a-z][a-z ]* on)(?= *(?:$|\(|·))/i.exec(line);
    if (mode) return mode[1];
  }
  return null;
}

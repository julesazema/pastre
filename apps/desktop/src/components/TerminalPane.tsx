import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { copyText, pasteText } from "../clipboard";
import { IS_DESKTOP } from "../platform";
import { rendering, renderingNow, request, sendInput, setOutputSink } from "../daemon";
import type { SessionId } from "../protocol";
import { useApp } from "../store";
import { terminals } from "../terminals";
import { themeById } from "../themes";

interface Props {
  id: SessionId;
  visible: boolean;
}

export function TerminalPane({ id, visible }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const epoch = useApp((s) => s.epoch);

  // Create the terminal once per session.
  useEffect(() => {
    const t = new Terminal({
      fontFamily: '"JetBrains Mono", "Fira Code", "DejaVu Sans Mono", "Noto Sans Mono", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000, // 20000 lines cost ~25 MB more a terminal, hidden tabs included
      allowProposedApi: true,
      theme: themeById(useApp.getState().theme).terminal,
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.loadAddon(new Unicode11Addon());
    t.unicode.activeVersion = "11";
    t.open(host.current!);
    let gone = false;
    const onTheCard = () => {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose()); // falls back to the DOM renderer
        t.loadAddon(webgl);
      } catch {
        // No WebGL here: the DOM renderer is used.
      }
    };
    // Drawn in software, WebGL would go through the CPU too, at twice the DOM renderer's cost.
    const drawn = renderingNow();
    if (drawn === null) void rendering().then((r) => !r.software && !gone && onTheCard());
    else if (!drawn.software) onTheCard();

    // Accented keys under IBus (WebKitGTK): every key, even "é", goes through an input
    // method composition. xterm.js sends the text its hidden textarea gained since the
    // composition started, but that textarea keeps every character typed so far and
    // the start offset doesn't line up, so "é" came out as "é", "éé", "éééé"… Keeping
    // the textarea empty makes each composition send exactly what it produced.
    const textarea = t.textarea;
    const clearTextarea = () => {
      if (textarea) textarea.value = "";
    };
    // Capture phase on the host: runs before xterm records the start offset.
    const onCompositionStart = () => clearTextarea();
    // Queued after xterm's own zero-delay read of the composed text.
    const onCompositionEnd = () => window.setTimeout(clearTextarea, 0);
    const onInput = (e: Event) => {
      if (!(e as InputEvent).isComposing) window.setTimeout(clearTextarea, 0);
    };
    host.current!.addEventListener("compositionstart", onCompositionStart, true);
    textarea?.addEventListener("compositionend", onCompositionEnd);
    textarea?.addEventListener("input", onInput);

    // Terminal-style copy/paste; plain Ctrl+C/Ctrl+V go to the program.
    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey) return true;
      if (e.code === "KeyC") {
        e.preventDefault();
        const selection = t.getSelection();
        if (selection) copyText(selection).catch(() => {});
        return false;
      }
      if (e.code === "KeyV") {
        // The web view pastes on these keys too, and xterm takes that paste: one of the two only.
        // A browser keeps its own, which needs no permission to read the clipboard.
        if (!IS_DESKTOP) return false;
        e.preventDefault();
        pasteText()
          .then((text) => text && t.paste(text))
          .catch(() => {});
        return false;
      }
      return true;
    });

    const input = t.onData((data) => {
      sendInput(id, data).catch(() => {});
    });
    const unsink = setOutputSink(id, {
      data: (bytes) => t.write(bytes),
      reset: () => t.reset(),
    });
    term.current = t;
    fit.current = f;
    terminals.set(id, t);

    const hostEl = host.current!;
    return () => {
      gone = true;
      hostEl.removeEventListener("compositionstart", onCompositionStart, true);
      textarea?.removeEventListener("compositionend", onCompositionEnd);
      textarea?.removeEventListener("input", onInput);
      terminals.delete(id);
      unsink();
      input.dispose();
      request({ method: "detach", params: { session: id } }).catch(() => {});
      t.dispose();
      term.current = null;
      fit.current = null;
    };
  }, [id]);

  // Attach (again after every daemon reconnection). Hidden panes keep the session's
  // current size so they don't shrink the PTY; they are fitted when shown.
  useEffect(() => {
    const t = term.current;
    if (!t || epoch === 0) return;
    const info = useApp.getState().sessions[id];
    if (visible) {
      fit.current?.fit();
    } else if (info) {
      t.resize(info.cols, info.rows);
    }
    request({ method: "attach", params: { session: id, cols: t.cols, rows: t.rows, redraw: true } }).catch(
      (e) => t.write(`\r\n\x1b[31m[Pastre] cannot attach: ${e}\x1b[0m\r\n`),
    );
    // Deliberately not re-run on visibility changes: attach once per connection.
  }, [id, epoch]);

  // Follow the color theme.
  const theme = useApp((s) => s.theme);
  useEffect(() => {
    if (term.current) term.current.options.theme = themeById(theme).terminal;
  }, [theme]);

  // Follow the container size while visible.
  useEffect(() => {
    const t = term.current;
    const el = host.current;
    if (!visible || !t || !el) return;
    let timer: number | undefined;
    const refit = () => {
      const before = `${t.cols}x${t.rows}`;
      fit.current?.fit();
      if (`${t.cols}x${t.rows}` === before) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        request({ method: "resize", params: { session: id, cols: t.cols, rows: t.rows } }).catch(() => {});
      }, 60);
    };
    const observer = new ResizeObserver(refit);
    observer.observe(el);
    refit();
    // A phone may have fitted the session to its screen: take it back on focus.
    const reclaim = () => {
      const info = useApp.getState().sessions[id];
      if (info && (info.cols !== t.cols || info.rows !== t.rows)) {
        request({ method: "resize", params: { session: id, cols: t.cols, rows: t.rows } }).catch(() => {});
      }
    };
    window.addEventListener("focus", reclaim);
    // Make sure the PTY matches this view even if another client resized it.
    request({ method: "resize", params: { session: id, cols: t.cols, rows: t.rows } }).catch(() => {});
    // Several panes become visible together: only the focused one takes the keyboard.
    if (useApp.getState().active === id) t.focus();
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", reclaim);
      window.clearTimeout(timer);
    };
  }, [id, visible]);

  return <div className="terminal-host" ref={host} style={{ display: visible ? "block" : "none" }} />;
}

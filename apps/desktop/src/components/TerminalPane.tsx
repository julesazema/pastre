import { useEffect, useRef, type CSSProperties } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { copyText, pasteText } from "../clipboard";
import { IS_DESKTOP } from "../platform";
import { rendering, renderingNow, request, sendInput, setOutputSink } from "../daemon";
import type { SessionId } from "../protocol";
import { useApp } from "../store";
import { focusTerminal, terminals } from "../terminals";
import { themeById } from "../themes";
import { pastedPictures, sendPictures } from "../web/sendPictures";

/** A terminal's hold on the card, given back a while after it is hidden. */
interface Card {
  release: () => void;
  timer?: number;
}

/** Hidden terminals keep the card this long, the last few only: for tabs gone back and forth between. */
const KEEP_CARD_MS = 10_000;
const KEEP_CARDS = 3;
const keeping = new Set<Card>();

function keepAWhile(card: Card) {
  keeping.add(card);
  card.timer = window.setTimeout(() => giveBack(card), KEEP_CARD_MS);
  for (const oldest of keeping) {
    if (keeping.size <= KEEP_CARDS) break;
    giveBack(oldest);
  }
}

function giveBack(card: Card) {
  window.clearTimeout(card.timer);
  keeping.delete(card);
  card.release();
}

/** Draws `t` with WebGL; returns what gives the card back (xterm's DOM renderer takes over). */
function onTheCard(t: Terminal): () => void {
  const webgl = new WebglAddon();
  try {
    t.loadAddon(webgl);
  } catch {
    webgl.dispose();
    return () => {}; // no WebGL here: the DOM renderer stays
  }
  const canvases = [...(t.element?.querySelectorAll<HTMLCanvasElement>(".xterm-screen canvas") ?? [])];
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    webgl.dispose();
    // Now, not when the canvas is collected: WebKit allows 16 or so, and takes the oldest back.
    for (const c of canvases) c.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  };
  webgl.onContextLoss(release);
  return release;
}

interface Props {
  id: SessionId;
  visible: boolean;
  /** Under the conversation view: keeps running, at its size, unseen. */
  covered?: boolean;
}

export function TerminalPane({ id, visible, covered = false }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const card = useRef<Card | null>(null);
  const epoch = useApp((s) => s.epoch);

  // Create the terminal once per session.
  useEffect(() => {
    const t = new Terminal({
      fontFamily: '"JetBrains Mono", "Fira Code", "DejaVu Sans Mono", "Noto Sans Mono", "Cascadia Mono", Consolas, monospace',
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
      // From another computer, an agent's own Ctrl+V would read the clipboard of the one it
      // runs on: let the browser paste its own (text, or a picture: `onPaste`).
      if (!IS_DESKTOP && e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
        const agent = useApp.getState().sessions[id]?.agent;
        return !agent || agent === "custom";
      }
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

    // Pictures go to the computer first; its agent gets their path. Before xterm, which takes text only.
    const onPaste = (e: ClipboardEvent) => {
      const pictures = pastedPictures(e.clipboardData);
      if (IS_DESKTOP || !pictures.length) return;
      e.preventDefault();
      e.stopPropagation();
      void sendPictures(id, pictures);
    };
    host.current!.addEventListener("paste", onPaste, true);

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
      hostEl.removeEventListener("compositionstart", onCompositionStart, true);
      hostEl.removeEventListener("paste", onPaste, true);
      textarea?.removeEventListener("compositionend", onCompositionEnd);
      textarea?.removeEventListener("input", onInput);
      terminals.delete(id);
      unsink();
      input.dispose();
      request({ method: "detach", params: { session: id } }).catch(() => {});
      if (card.current) giveBack(card.current);
      t.dispose();
      term.current = null;
      fit.current = null;
    };
  }, [id]);

  // Only a terminal on screen is drawn with the card: a hidden one gives it back after a
  // while. Drawn in software, WebGL would go through the CPU too, at twice the DOM renderer's cost.
  useEffect(() => {
    if (!visible) return;
    let gone = false;
    const take = (software: boolean) => {
      const t = term.current;
      if (software || gone || !t) return;
      const kept = card.current;
      if (kept) {
        window.clearTimeout(kept.timer);
        keeping.delete(kept);
        return;
      }
      const release = onTheCard(t);
      card.current = {
        release: () => {
          release();
          card.current = null;
        },
      };
    };
    const drawn = renderingNow();
    if (drawn) take(drawn.software);
    else void rendering().then((r) => take(r.software));
    return () => {
      gone = true;
      if (card.current) keepAWhile(card.current);
    };
  }, [id, visible]);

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
    if (useApp.getState().active === id) focusTerminal(id);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", reclaim);
      window.clearTimeout(timer);
    };
  }, [id, visible]);

  const style: CSSProperties = { display: visible ? "block" : "none", visibility: covered ? "hidden" : undefined };
  return <div className="terminal-host" ref={host} style={style} />;
}

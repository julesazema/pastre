// A PDF on the phone: its pages one under the other, as wide as the screen. Two fingers
// zoom (a double tap too); only the pages near the screen are drawn.

import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { readPdf } from "../daemon";

const MAX_ZOOM = 5;
const DOUBLE_TAP_ZOOM = 2.5;
/** Pixels drawn for one page at most: iOS gives a page's canvases little memory. */
const MAX_PIXELS = 8_000_000;

interface Pdf {
  doc: PDFDocumentProxy;
  /** Each page's width / height. */
  ratios: number[];
}

export function PdfBody({ path }: { path: string }) {
  const [state, setState] = useState<Pdf | { error: string } | { progress: number }>({ progress: 0 });

  useEffect(() => {
    const stop = new AbortController();
    let close = () => {};
    setState({ progress: 0 });
    (async () => {
      const [{ openPdf }, bytes] = await Promise.all([
        import("../web/pdf"),
        readPdf(path, stop.signal, (progress) => setState({ progress })),
      ]);
      stop.signal.throwIfAborted();
      const pdf = await openPdf(bytes);
      close = pdf.close;
      if (stop.signal.aborted) return close();
      // Every page's shape first, so that nothing moves while scrolling.
      const ratios = await Promise.all(
        Array.from({ length: pdf.doc.numPages }, async (_, i) => {
          const { width, height } = (await pdf.doc.getPage(i + 1)).getViewport({ scale: 1 });
          return width / height;
        }),
      );
      if (!stop.signal.aborted) setState({ doc: pdf.doc, ratios });
    })().catch((e) => {
      if (!stop.signal.aborted) setState({ error: String(e).replace(/^\w*Error: /, "") });
    });
    return () => {
      stop.abort();
      close();
    };
  }, [path]);

  if ("error" in state) return <p className="m-empty">{state.error}</p>;
  if ("progress" in state) {
    const percent = Math.round(state.progress * 100);
    return <p className="m-empty">Reading the PDF…{percent > 0 && percent < 100 ? ` ${percent}%` : ""}</p>;
  }
  return <Pages pdf={state} />;
}

function Pages({ pdf }: { pdf: Pdf }) {
  const view = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [current, setCurrent] = useState(1);
  /** The pages' width on screen, once a gesture or a rotation is over: they are drawn for it. */
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = view.current!;
    const box = el.parentElement!;
    setScroller(box);
    let zoom = 1;

    /** Zooms, keeping what is at (x, y) on screen in its place. */
    const zoomAt = (to: number, x: number, y: number) => {
      const next = Math.min(MAX_ZOOM, Math.max(1, to));
      const { left, top } = box.getBoundingClientRect();
      const grown = next / zoom;
      const scrollLeft = (box.scrollLeft + x - left) * grown - (x - left);
      const scrollTop = (box.scrollTop + y - top) * grown - (y - top);
      zoom = next;
      // Every length in the view follows --zoom, so positions grow with it exactly.
      el.style.setProperty("--zoom", String(zoom));
      box.scrollLeft = scrollLeft;
      box.scrollTop = scrollTop;
    };
    const settle = () => setWidth(el.clientWidth);

    let pinch: { distance: number; x: number; y: number } | null = null;
    const fingers = (e: TouchEvent) => {
      const [a, b] = [e.touches[0], e.touches[1]];
      return {
        distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
        x: (a.clientX + b.clientX) / 2,
        y: (a.clientY + b.clientY) / 2,
      };
    };
    const onStart = (e: TouchEvent) => {
      pinch = e.touches.length === 2 ? fingers(e) : null;
    };
    const onMove = (e: TouchEvent) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault(); // not the browser's own zoom, nor its scrolling
      const now = fingers(e);
      // Two fingers moving together scroll.
      box.scrollLeft += pinch.x - now.x;
      box.scrollTop += pinch.y - now.y;
      zoomAt(zoom * (now.distance / pinch.distance), now.x, now.y);
      pinch = now;
    };
    const onEnd = (e: TouchEvent) => {
      if (!pinch || e.touches.length >= 2) return;
      pinch = null;
      lastTap = null;
      settle();
    };

    let lastTap: { at: number; x: number; y: number } | null = null;
    const onClick = (e: MouseEvent) => {
      const tap = { at: e.timeStamp, x: e.clientX, y: e.clientY };
      if (lastTap && tap.at - lastTap.at < 350 && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < 30) {
        lastTap = null;
        zoomAt(zoom > 1.05 ? 1 : DOUBLE_TAP_ZOOM, tap.x, tap.y);
        settle();
      } else lastTap = tap;
    };

    /** How far down the document the screen's top is (0 to 1). */
    let place = 0;
    const onScroll = () => {
      place = box.scrollTop / el.offsetHeight;
      const { left, top, width, height } = box.getBoundingClientRect();
      const page = document.elementFromPoint(left + width / 2, top + height / 2)?.closest<HTMLElement>("[data-page]");
      if (page) setCurrent(Number(page.dataset.page));
    };

    // Turning the phone keeps the place in the document.
    const resized = new ResizeObserver(() => {
      box.scrollTop = place * el.offsetHeight;
      settle();
    });
    resized.observe(box);
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    el.addEventListener("click", onClick);
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      resized.disconnect();
      box.removeEventListener("scroll", onScroll);
    };
  }, []);

  return (
    <>
      <div ref={view} className="m-pdf">
        {scroller &&
          pdf.ratios.map((ratio, i) => (
            <Page key={i} doc={pdf.doc} number={i + 1} ratio={ratio} width={width} scroller={scroller} />
          ))}
      </div>
      {pdf.ratios.length > 1 && (
        <div className="m-pdf-count">
          <span>
            {current} / {pdf.ratios.length}
          </span>
        </div>
      )}
    </>
  );
}

function Page({ doc, number, ratio, width, scroller }: {
  doc: PDFDocumentProxy;
  number: number;
  ratio: number;
  width: number;
  scroller: HTMLElement;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const seen = new IntersectionObserver((entries) => setNear(entries[entries.length - 1].isIntersecting), {
      root: scroller,
      rootMargin: "75% 0px",
    });
    seen.observe(host.current!);
    return () => seen.disconnect();
  }, [scroller]);

  // Away from the screen: its canvas goes (emptied, as iOS is slow to take the memory back).
  useEffect(() => {
    if (!near) return;
    const el = host.current!;
    return () => {
      for (const canvas of el.querySelectorAll("canvas")) canvas.width = canvas.height = 0;
      el.replaceChildren();
    };
  }, [near]);

  useEffect(() => {
    if (!near || width === 0) return;
    const el = host.current!;
    let stopped = false;
    let cancel = () => {};
    const canvas = document.createElement("canvas");
    (async () => {
      const page = await doc.getPage(number);
      if (stopped) return;
      const natural = page.getViewport({ scale: 1 });
      const wanted = (el.clientWidth * window.devicePixelRatio) / natural.width;
      const most = Math.sqrt(MAX_PIXELS / (natural.width * natural.height));
      const viewport = page.getViewport({ scale: Math.min(wanted, most) });
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const task = page.render({ canvas, viewport });
      cancel = () => task.cancel();
      await task.promise;
      if (stopped) return;
      // Until now the last drawing stayed, stretched.
      const old = el.querySelector("canvas");
      el.replaceChildren(canvas);
      if (old) old.width = old.height = 0;
      setFailed(false);
    })().catch(() => {
      if (!stopped) setFailed(true);
    });
    return () => {
      stopped = true;
      cancel();
      if (!canvas.isConnected) canvas.width = canvas.height = 0;
    };
  }, [doc, number, near, width]);

  return (
    <div className="m-pdf-page" data-page={number} style={{ aspectRatio: ratio }}>
      <div ref={host} />
      {failed && <p>Page {number} can't be shown.</p>}
    </div>
  );
}

// pdf.js, loaded the first time a PDF is opened (`import("../web/pdf")`): phone browsers
// don't show a PDF inside a page (iOS only its first page, Android nothing).
// The "legacy" build is the one for browsers that aren't the latest.

import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerSrc from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

/** The folder of pdf.js's own files (vite.config.ts). */
declare const __PDFJS_URL__: string;

GlobalWorkerOptions.workerSrc = workerSrc;

/** Opens a PDF. `close` frees it, with its worker. */
export async function openPdf(data: Uint8Array): Promise<{ doc: PDFDocumentProxy; close: () => void }> {
  const files = new URL(__PDFJS_URL__, location.href).href;
  const task = getDocument({
    data,
    cMapUrl: `${files}cmaps/`,
    standardFontDataUrl: `${files}standard_fonts/`,
    wasmUrl: `${files}wasm/`,
    iccUrl: `${files}iccs/`,
  });
  const close = () => void task.destroy();
  try {
    return { doc: await task.promise, close };
  } catch (e) {
    close();
    const name = (e as Error).name;
    if (name === "PasswordException") throw new Error("This PDF is protected by a password: it can't be shown here.");
    if (name === "InvalidPDFException") throw new Error("This PDF is damaged: it can't be shown.");
    throw e;
  }
}

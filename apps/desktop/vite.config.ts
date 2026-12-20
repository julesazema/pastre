/// <reference types="node" />
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const PDFJS = join(import.meta.dirname, "node_modules/pdfjs-dist");
/** Where the UI finds pdf.js's own files (under `assets/`: cached for good, hence the version). */
const PDFJS_URL = `assets/pdfjs-${JSON.parse(readFileSync(join(PDFJS, "package.json"), "utf8")).version}/`;

/** The files pdf.js loads by name while reading a PDF: the standard fonts, the CJK character
 *  maps, the image decoders and the colour profile. `quickjs` runs a form's scripts: left out. */
function pdfjsFiles(): Plugin {
  const files = ["standard_fonts", "cmaps", "wasm", "iccs"].flatMap((dir) =>
    readdirSync(join(PDFJS, dir))
      .filter((name) => !name.startsWith("quickjs"))
      .map((name) => `${dir}/${name}`),
  );
  return {
    name: "pdfjs-files",
    config: () => ({ define: { __PDFJS_URL__: JSON.stringify(`/${PDFJS_URL}`) } }),
    generateBundle() {
      for (const file of files) {
        this.emitFile({ type: "asset", fileName: PDFJS_URL + file, source: readFileSync(join(PDFJS, file)) });
      }
    },
    configureServer(server) {
      server.middlewares.use(`/${PDFJS_URL}`, (req, res, next) => {
        const file = (req.url ?? "").replace(/^\//, "").replace(/\?.*$/, "");
        if (!files.includes(file)) return next();
        if (file.endsWith(".js")) res.setHeader("content-type", "text/javascript");
        createReadStream(join(PDFJS, file)).pipe(res);
      });
    },
  };
}

// Tauri expects a fixed dev port and leaves the terminal output alone.
export default defineConfig({
  plugins: [react(), pdfjsFiles()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: { target: "safari16", outDir: "dist", chunkSizeWarningLimit: 2000 },
});

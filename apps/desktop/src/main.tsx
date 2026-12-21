import "./legacy";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { App } from "./App";
import { useApp } from "./store";
import { applyTheme } from "./themes";
import { startPulse } from "./pulse";

applyTheme(useApp.getState().theme);
startPulse();

// No StrictMode: its double-mounted effects would detach and re-attach every
// terminal, and the two requests can race in the bridge.
createRoot(document.getElementById("root")!).render(<App />);

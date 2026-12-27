import { useEffect, useState } from "react";

// Where the UI runs: in the desktop app (Tauri), or over remote access, in a browser
// or in the Windows app (apps/remote), a window on this same page.

declare global {
  interface Window {
    __PASTRE_SHELL__?: { version: string; device: string };
  }
}

/** The Windows app around this page, if any: a browser with notifications and a tray (web/shell.ts). */
export const SHELL = (typeof window !== "undefined" && window.__PASTRE_SHELL__) || null;

/** True in the desktop app, on the computer itself (and the design preview, which fakes it). */
export const IS_DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && !SHELL;

/** Said when a desktop-only action is asked for in a browser. */
export const DESKTOP_ONLY = "Only in Pastre on the computer itself.";

/** `pastre.uiLayout`: "mobile" or "desktop" forces one; otherwise narrow browsers get the mobile one. */
export const LAYOUT_KEY = "pastre.uiLayout";
/** A narrow window, or a phone whichever way it is held: on its side it is wider than that, but its
 *  screen is not (iOS always gives the upright width; Android turns both). Same rule in Mobile.css. */
const NARROW = "(max-width: 760px), (max-device-width: 760px), (pointer: coarse) and (max-device-height: 500px)";

function mobileNow(): boolean {
  const forced = localStorage.getItem(LAYOUT_KEY);
  if (IS_DESKTOP || SHELL || forced === "desktop") return false;
  if (forced === "mobile") return true;
  return window.matchMedia(NARROW).matches;
}

/** Whether the phone layout is the one shown now. */
export const isMobileLayout = mobileNow;

/** Whether to show the phone layout; follows rotations and window resizes. */
export function useMobileLayout(): boolean {
  const [mobile, setMobile] = useState(mobileNow);
  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const update = () => setMobile(mobileNow());
    query.addEventListener("change", update);
    window.addEventListener(LAYOUT_CHANGED, update);
    return () => {
      query.removeEventListener("change", update);
      window.removeEventListener(LAYOUT_CHANGED, update);
    };
  }, []);
  return mobile;
}

const LAYOUT_CHANGED = "pastre-layout";

/** Switches between the phone and the desktop layout in this browser. */
export function setLayout(layout: "mobile" | "desktop" | null) {
  if (layout) localStorage.setItem(LAYOUT_KEY, layout);
  else localStorage.removeItem(LAYOUT_KEY);
  window.dispatchEvent(new Event(LAYOUT_CHANGED));
}

/** How claude sessions open on this device: their terminal, or the conversation. */
export type PhoneView = "terminal" | "chat";
const PHONE_VIEW_KEY = "pastre.phoneView";

export function phoneView(): PhoneView {
  return localStorage.getItem(PHONE_VIEW_KEY) === "chat" ? "chat" : "terminal";
}

export function setPhoneView(view: PhoneView) {
  localStorage.setItem(PHONE_VIEW_KEY, view);
}

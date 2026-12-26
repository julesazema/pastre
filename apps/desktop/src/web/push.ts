// Notifications on a paired device (web push): the service worker (public/sw.js)
// shows what the daemon pushes when a session needs you.

import { request } from "../daemon";
import { IS_DESKTOP, SHELL } from "../platform";
import { useApp } from "../store";

export type PushState =
  | "on"
  | "off"
  /** iOS: only apps added to the Home Screen get notifications. */
  | "install-first"
  | "denied"
  | "unsupported";

let registration: Promise<ServiceWorkerRegistration | null> | null = null;

/** Registers the service worker (once, in browsers): makes the app installable and receives pushes. */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!registration) {
    registration =
      IS_DESKTOP || !("serviceWorker" in navigator)
        ? Promise.resolve(null)
        : navigator.serviceWorker.register("/sw.js").catch((e) => {
            console.warn("service worker:", e);
            return null;
          });
  }
  return registration;
}

function standalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent);

export async function pushState(): Promise<PushState> {
  if (IS_DESKTOP || SHELL) return "unsupported";
  if (!("PushManager" in window) || !("Notification" in window)) {
    return IOS && !standalone() ? "install-first" : "unsupported";
  }
  if (Notification.permission === "denied") return "denied";
  const reg = await registerServiceWorker();
  if (!reg) return "unsupported";
  const sub = await reg.pushManager.getSubscription();
  return sub && Notification.permission === "granted" ? "on" : "off";
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** The service worker once active: Safari subscribes only with an active one. */
async function activeWorker(): Promise<ServiceWorkerRegistration> {
  const reg = await registerServiceWorker();
  if (!reg) throw new Error("This browser cannot receive notifications.");
  if (reg.active) return reg;
  const ready = navigator.serviceWorker.ready;
  const late = new Promise<never>((_, reject) =>
    window.setTimeout(() => reject(new Error("The notification service did not start: reopen the app and try again.")), 10_000),
  );
  return Promise.race([ready, late]);
}

/** Asks for permission, subscribes, and gives the daemon the subscription. */
export async function enablePush(): Promise<void> {
  // First, while the tap still counts as one (Safari asks only then).
  const permission = Notification.requestPermission();
  if ((await permission) !== "granted") throw new Error("Notifications were not allowed.");
  const reg = await activeWorker();
  const reply = await request({ method: "push_key" });
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== "push_key") throw new Error("unexpected reply");
  let sub = await reg.pushManager.getSubscription();
  // Subscribed for another daemon key (remote access set up again): start over.
  const key = keyBytes(reply.key);
  const current = sub?.options.applicationServerKey;
  if (sub && current && !sameBytes(new Uint8Array(current), key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const done = await request({ method: "push_subscribe", params: { subscription: JSON.stringify(sub.toJSON()) } });
  if (done.kind === "error") throw new Error(done.message);
}

/** Has the daemon send this device a notification now; the push service's error if it fails. */
export async function testPush(): Promise<void> {
  const reply = await request({ method: "push_test" });
  if (reply.kind === "error") {
    throw new Error(
      reply.message.includes("does not support")
        ? "Update Pastre on the computer to send a test notification."
        : `The notification could not be sent: ${reply.message}`,
    );
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export async function disablePush(): Promise<void> {
  const reg = await registerServiceWorker();
  const sub = await reg?.pushManager.getSubscription();
  await sub?.unsubscribe();
  const done = await request({ method: "push_subscribe", params: { subscription: null } });
  if (done.kind === "error") throw new Error(done.message);
}

/**
 * Opens the session a notification is about: from the link it opened
 * (`#session=<id>`), or from the service worker when the app was already open.
 * An update's notification opens the update dialog (`#update`).
 */
export function followNotifications(): () => void {
  const open = (id: string) => {
    if (useApp.getState().sessions[id]) {
      useApp.getState().activate(id);
      return;
    }
    // Not known yet (still connecting): when it shows up. Unsubscribed first,
    // and activated after the change being reported, which activating would re-enter.
    const off = useApp.subscribe((s) => {
      if (!s.sessions[id]) return;
      off();
      queueMicrotask(() => useApp.getState().activate(id));
    });
    window.setTimeout(off, 15_000);
  };
  const fromHash = /(?:^|[#&])session=([0-9a-f-]{36})/.exec(location.hash);
  if (fromHash) {
    history.replaceState(null, "", location.pathname);
    open(fromHash[1]);
  }
  // A new version: its notes and the install button, once the daemon said.
  const openUpdate = () => {
    if (useApp.getState().update?.available) return useApp.setState({ updateDialog: "offer" });
    const off = useApp.subscribe((s) => {
      if (!s.update?.available) return;
      off();
      useApp.setState({ updateDialog: "offer" });
    });
    window.setTimeout(off, 15_000);
  };
  if (/(?:^|[#&])update(?:$|&)/.test(location.hash)) {
    history.replaceState(null, "", location.pathname);
    openUpdate();
  }
  const onMessage = (e: MessageEvent) => {
    const data = e.data as { openSession?: unknown; openUpdate?: unknown } | null;
    if (typeof data?.openSession === "string") open(data.openSession);
    if (data?.openUpdate) openUpdate();
  };
  navigator.serviceWorker?.addEventListener("message", onMessage);
  return () => navigator.serviceWorker?.removeEventListener("message", onMessage);
}

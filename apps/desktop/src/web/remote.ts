// In a browser (phone, other computer): talks to pastred over remote access,
// a WebSocket served by the daemon itself (crates/daemon/src/remote.rs).
// Each binary message is one protocol frame, as on the Unix socket:
// [u8 kind][16-byte session id, for terminal bytes][payload].

import { SHELL } from "../platform";
import { PROTOCOL_VERSION, type BridgeEvent, type Reply, type Request, type SessionId } from "../protocol";

const TOKEN_KEY = "pastre.remoteToken";
const KIND_JSON = 0;
const KIND_OUTPUT = 1;
const KIND_INPUT = 2;
/** Close codes from the daemon: the token is unknown, or was revoked. */
const UNPAIRED = new Set([4401, 4403]);

export function remoteToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

/** Trades a pairing code (shown by Pastre on the computer) for this device's token. */
export async function pairDevice(code: string, name: string): Promise<void> {
  const res = await fetch("/api/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.token !== "string") {
    throw new Error(body.error ?? `Pairing failed (${res.status})`);
  }
  localStorage.setItem(TOKEN_KEY, body.token);
}

/** A name for this device in the computer's list, e.g. "iPhone · Safari". */
export function guessDeviceName(): string {
  if (SHELL) return `${SHELL.device} · Pastre`;
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "Device";
  const browser = /Firefox\//.test(ua)
    ? "Firefox"
    : /Edg\//.test(ua)
      ? "Edge"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  return browser ? `${device} · ${browser}` : device;
}

function uuidBytes(id: string): Uint8Array {
  const hex = id.replace(/-/g, "");
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

function uuidFromBytes(b: Uint8Array): string {
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function jsonFrame(msg: unknown): Uint8Array<ArrayBuffer> {
  const json = encoder.encode(JSON.stringify(msg));
  const frame = new Uint8Array(1 + json.length);
  frame[0] = KIND_JSON;
  frame.set(json, 1);
  return frame;
}

export interface RemoteHandlers {
  event(e: BridgeEvent): void;
  output(session: SessionId, bytes: Uint8Array): void;
  /** The daemon no longer knows this device: pair it again. */
  unpaired(): void;
}

type Pending = { resolve: (r: Reply) => void; reject: (e: Error) => void };

let socket: WebSocket | null = null;
let ready = false;
let nextId = 1;
const pending = new Map<number, Pending>();

function failPending(reason: string) {
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
}

/** Connects, and reconnects after any drop, until the device is unpaired. */
export function connectRemote(h: RemoteHandlers) {
  let backoff = 250;
  const open = () => {
    const token = remoteToken();
    if (!token) {
      h.unpaired();
      return;
    }
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    ws.binaryType = "arraybuffer";
    socket = ws;
    let authed = false;
    ws.onopen = () => ws.send(JSON.stringify({ token }));
    ws.onmessage = (m) => {
      if (typeof m.data === "string") {
        // The answer to the token, then the protocol starts with our hello.
        authed = true;
        ws.send(jsonFrame({ type: "hello", protocol: PROTOCOL_VERSION, client: "web" }));
        return;
      }
      const bytes = new Uint8Array(m.data as ArrayBuffer);
      if (bytes[0] === KIND_OUTPUT) {
        if (bytes.length >= 17) h.output(uuidFromBytes(bytes.subarray(1, 17)), bytes.subarray(17));
        return;
      }
      if (bytes[0] !== KIND_JSON) return;
      const msg = JSON.parse(decoder.decode(bytes.subarray(1)));
      if (msg.type === "welcome") {
        ready = true;
        backoff = 250;
        h.event({ kind: "daemon_connected", version: msg.daemon_version });
      } else if (msg.type === "response") {
        if (msg.id === 0 && msg.result?.kind === "error") {
          // Refused at hello: another protocol version.
          h.event({ kind: "daemon_outdated", message: msg.result.message });
          return;
        }
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p?.resolve(msg.result as Reply);
      } else if (msg.type === "event") {
        h.event(msg.event as BridgeEvent);
      }
    };
    ws.onclose = (e) => {
      const wasReady = ready;
      ready = false;
      socket = null;
      failPending("connection to Pastre lost");
      if (UNPAIRED.has(e.code)) {
        localStorage.removeItem(TOKEN_KEY);
        h.unpaired();
        return;
      }
      if (wasReady || authed) h.event({ kind: "daemon_disconnected" });
      else h.event({ kind: "daemon_error", message: "Cannot reach Pastre on this computer." });
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 5000);
    };
  };
  open();
}

export function remoteRequest(request: Request): Promise<Reply> {
  if (!socket || !ready) return Promise.reject(new Error("not connected to Pastre"));
  const id = nextId++;
  const ws = socket;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(jsonFrame({ type: "request", id, request }));
  });
}

export function remoteInput(session: SessionId, data: string): Promise<void> {
  if (!socket || !ready) return Promise.reject(new Error("not connected to Pastre"));
  const payload = encoder.encode(data);
  const frame = new Uint8Array(17 + payload.length);
  frame[0] = KIND_INPUT;
  frame.set(uuidBytes(session), 1);
  frame.set(payload, 17);
  socket.send(frame);
  return Promise.resolve();
}

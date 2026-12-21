import { Copy, ExternalLink, RefreshCw, Smartphone, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { renderSVG } from "uqr";
import { copyText } from "../clipboard";
import { openUrl, remoteAccess } from "../daemon";
import { ago, every, useNow } from "../format";
import type { RemoteAction, RemoteStatus } from "../protocol";
import { useApp } from "../store";
import { CheckRow, Group, ItemText } from "./SettingsParts";

const REFRESH_MS = 4000;
const TAILSCALE_DOWNLOAD = "https://tailscale.com/download";
const TAILSCALE_DNS = "https://login.tailscale.com/admin/dns";

function showToast(text: string) {
  useApp.setState({ toast: text });
}

/** Settings → Remote access: reach your sessions from a phone or another computer, through Tailscale. */
export function RemoteAccess() {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<RemoteAction["action"] | null>(null);
  const now = useNow(1000);

  const run = useCallback(async (action: RemoteAction) => {
    if (action.action !== "status") setBusy(action.action);
    try {
      setStatus(await remoteAccess(action));
      setError(null);
    } catch (e) {
      setError(String(e).replace(/^Error: /, ""));
    }
    setBusy(null);
  }, []);

  // Kept fresh while shown: devices connect, codes get used.
  useEffect(() => {
    void run({ action: "status" });
    return every(REFRESH_MS, () => void run({ action: "status" }));
  }, [run]);

  if (!status) return error ? <div className="form-error">{error}</div> : null;
  const ts = status.tailscale;

  return (
    <>
      <Group
        title="Remote access"
        note={
          <>
            Your sessions in a browser on your phone or another computer, through{" "}
            <a href={TAILSCALE_DOWNLOAD} onClick={(e) => (e.preventDefault(), void openUrl(TAILSCALE_DOWNLOAD))}>
              Tailscale
            </a>
            : only your own devices reach it, encrypted, and only the ones you pair get in. Also from the command
            line: <code>pastre remote</code>.
          </>
        }
      >
        <CheckRow
          label="Allow access from other devices"
          hint={
            status.enabled
              ? status.error
                ? `Not listening: ${status.error}`
                : `Listening on this computer only (port ${status.port}); Tailscale carries it to your devices.`
              : "Off: nothing listens."
          }
          checked={status.enabled}
          disabled={busy !== null}
          onChange={(on) => void run(on ? { action: "enable" } : { action: "disable" })}
        />
      </Group>

      {status.enabled && (
        <Group title="Tailscale">
          <TailscaleRow status={status} busy={busy} run={run} />
          {ts.error && (
            <div className="settings-item">
              <div className="form-error">{ts.error}</div>
            </div>
          )}
        </Group>
      )}

      {status.enabled && <Devices status={status} now={now} busy={busy} run={run} />}
      {error && <div className="form-error">{error}</div>}
    </>
  );
}

type RowProps = {
  status: RemoteStatus;
  busy: RemoteAction["action"] | null;
  run: (action: RemoteAction) => Promise<void>;
};

function TailscaleRow({ status, busy, run }: RowProps) {
  const ts = status.tailscale;
  const refresh = (
    <button className="small-button" disabled={busy !== null} onClick={() => void run({ action: "status" })}>
      <RefreshCw size={12} /> Check again
    </button>
  );
  if (!ts.installed)
    return (
      <div className="settings-item">
        <ItemText
          label="Tailscale isn't installed"
          hint="Install it on this computer and on your phone, signed in to the same account."
        />
        <button className="small-button" onClick={() => void openUrl(TAILSCALE_DOWNLOAD)}>
          <ExternalLink size={12} /> Download
        </button>
        {refresh}
      </div>
    );
  if (!ts.running)
    return (
      <div className="settings-item">
        <ItemText
          label="Tailscale isn't connected"
          hint={
            <>
              Connect it (<code>tailscale up</code>, or its tray icon).
            </>
          }
        />
        {refresh}
      </div>
    );
  if (ts.url)
    return (
      <div className="settings-item">
        <ItemText
          label={<span className="remote-url">{ts.url}</span>}
          hint="Published on your tailnet: open it on any of your devices."
        />
        <button className="small-button" title="Copy the address" onClick={() => void copyAddress(ts.url!)}>
          <Copy size={12} />
        </button>
        <button className="small-button" disabled={busy !== null} onClick={() => void run({ action: "unpublish" })}>
          {busy === "unpublish" ? "Stopping…" : "Stop publishing"}
        </button>
      </div>
    );
  if (!ts.https)
    return (
      <div className="settings-item">
        <ItemText
          label="Turn on HTTPS for your tailnet"
          hint="In Tailscale's admin console, DNS → HTTPS Certificates: browsers need it for a secure address."
        />
        <button className="small-button" onClick={() => void openUrl(TAILSCALE_DNS)}>
          <ExternalLink size={12} /> Admin console
        </button>
        {refresh}
      </div>
    );
  return (
    <div className="settings-item">
      <ItemText
        label={`Connected as ${ts.dns_name ?? "this computer"}`}
        hint="Publish remote access on your tailnet, at an HTTPS address with a real certificate (tailscale serve)."
      />
      <button className="primary small-button" disabled={busy !== null} onClick={() => void run({ action: "publish" })}>
        {busy === "publish" ? "Publishing…" : "Publish"}
      </button>
    </div>
  );
}

async function copyAddress(url: string) {
  try {
    await copyText(url);
    showToast("Address copied");
  } catch (e) {
    showToast(String(e));
  }
}

function Devices({ status, now, busy, run }: RowProps & { now: number }) {
  const url = status.tailscale.url;
  const pairing = status.pairing && status.pairing.expires_ms > now ? status.pairing : null;
  const link = pairing && url ? `${url}/#pair=${pairing.code}` : null;
  const qr = useMemo(() => (link ? renderSVG(link, { border: 2 }) : null), [link]);

  const revoke = (id: string, name: string) =>
    useApp.setState({
      confirm: {
        title: `Revoke “${name}”?`,
        body: "It is disconnected now and must be paired again to come back.",
        confirmLabel: "Revoke",
        onConfirm: () => void run({ action: "revoke", device: id }),
      },
    });

  return (
    <Group title="Devices">
      {pairing ? (
        <div className="settings-item remote-pairing">
          {qr && <div className="remote-qr" dangerouslySetInnerHTML={{ __html: qr }} />}
          <div className="remote-pairing-text">
            <span className="remote-code">{pairing.code}</span>
            <span className="settings-item-hint">
              {link
                ? "Scan it with the phone's camera, or open the address above and type the code."
                : "Open this computer's address on the device and type the code."}{" "}
              Works once, for {Math.max(0, Math.ceil((pairing.expires_ms - now) / 60000))} min.
            </span>
          </div>
        </div>
      ) : (
        <div className="settings-item">
          <ItemText label="Pair a device" hint="Shows a code (and a QR code) to give a new device access." />
          <button className="small-button" disabled={busy !== null} onClick={() => void run({ action: "pair" })}>
            <Smartphone size={12} /> Pair a device
          </button>
        </div>
      )}
      {status.devices.map((d) => (
        <div className="settings-item" key={d.id}>
          <ItemText
            label={
              <>
                <span className={`remote-dot${d.connections > 0 ? " on" : ""}`} /> {d.name}
              </>
            }
            hint={
              [
                d.connections > 0
                  ? "Connected now"
                  : d.last_seen_ms
                    ? `Last seen ${ago(d.last_seen_ms, now)}`
                    : `Paired ${ago(d.paired_ms, now)}, not used yet`,
                d.push && "notifications on",
              ]
                .filter(Boolean)
                .join(" · ")
            }
          />
          <button className="small-button" title="Revoke its access" onClick={() => revoke(d.id, d.name)}>
            <Trash2 size={12} /> Revoke
          </button>
        </div>
      ))}
    </Group>
  );
}

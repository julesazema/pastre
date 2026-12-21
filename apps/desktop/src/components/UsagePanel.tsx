// Bottom of the sidebar: tokens used by each installed agent, and Claude's plan limits.
// Which agents appear is set in Settings → Usage.
import { useEffect } from "react";
import { getSettings, usage } from "../daemon";
import { every, useNow } from "../format";
import { AGENT_LABEL, type AgentUsage, type LimitWindow, type TokenCounts } from "../protocol";
import { useApp } from "../store";
import "./UsagePanel.css";

const REFRESH_MS = 60_000;

/** 1234 → "1.2k", 5_600_000 → "5.6M". */
export function shortCount(n: number): string {
  if (n < 1_000) return String(n);
  const [value, unit] = n < 1e6 ? [n / 1e3, "k"] : n < 1e9 ? [n / 1e6, "M"] : [n / 1e9, "B"];
  return `${value < 10 ? value.toFixed(1) : Math.round(value)}${unit}`;
}

/** Tokens the agent processed: cache reads are left out (cheap, and they would dwarf the rest). */
function processed(t: TokenCounts): number {
  return t.input + t.output + t.cache_write;
}

function breakdown(label: string, t: TokenCounts): string {
  return `${label}: ${shortCount(processed(t))} tokens
  input ${shortCount(t.input)} · output ${shortCount(t.output)} · cache write ${shortCount(t.cache_write)}
  (+ ${shortCount(t.cache_read)} read from cache, not counted)`;
}

function resetsIn(at: number | null, now: number): string {
  if (at === null) return "";
  const mins = Math.max(0, Math.round((at - now) / 60_000));
  if (mins < 60) return `${mins} min`;
  if (mins < 24 * 60) return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}`;
  return new Date(at).toLocaleDateString(undefined, { weekday: "short" });
}

/** Agents hidden in Settings → Usage, loaded once. */
function useUsageHidden() {
  const hidden = useApp((s) => s.usageHidden);
  useEffect(() => {
    if (hidden === null) {
      getSettings()
        .then((s) => useApp.setState({ usageHidden: s.usage_hidden ?? [] }))
        .catch(() => useApp.setState({ usageHidden: [] }));
    }
  }, [hidden]);
  return hidden;
}

/** Keeps `usage` in the store fresh: now, every minute, on focus and on reconnection. */
function useUsageRefresh() {
  const epoch = useApp((s) => s.epoch);
  useEffect(() => {
    let live = true;
    const load = () =>
      usage()
        .then((agents) => live && useApp.setState({ usage: agents, usageError: null }))
        .catch((e) => live && useApp.setState({ usage: [], usageError: String(e) }));
    load();
    const stop = every(REFRESH_MS, load);
    window.addEventListener("focus", load);
    return () => {
      live = false;
      stop();
      window.removeEventListener("focus", load);
    };
  }, [epoch]);
}

/** Shown while the sidebar's gauge button is on (the default). */
export function UsagePanel() {
  const hidden = useUsageHidden();
  const open = useApp((s) => s.usageOpen);
  const agents = useApp((s) => s.usage);
  const error = useApp((s) => s.usageError);
  useUsageRefresh();
  if (!open || hidden === null) return null;
  if (error) {
    return (
      <div className="usage">
        <span className="usage-loading" title={error}>
          {error.includes("unknown variant") ? "Restart the daemon to see usage (it predates it)." : "Usage unavailable."}
        </span>
      </div>
    );
  }
  if (agents === null) {
    return (
      <div className="usage">
        <span className="usage-loading">Counting tokens…</span>
      </div>
    );
  }
  const shown = agents.filter((a) => !hidden.includes(a.agent));
  if (shown.length === 0) return null;
  return (
    <div className="usage">
      {shown.map((a) => (
        <AgentBlock key={a.agent} usage={a} />
      ))}
    </div>
  );
}

function AgentBlock({ usage: u }: { usage: AgentUsage }) {
  const now = useNow(30_000);
  const limits = u.limits;
  return (
    <div className="usage-agent" title={u.note ?? undefined}>
      <div className="usage-head">
        <span className="usage-name">{AGENT_LABEL[u.agent]}</span>
        <span className="usage-tokens">
          <span title={breakdown("Today", u.today)}>{shortCount(processed(u.today))}</span>
          <span className="usage-sep">today ·</span>
          <span title={breakdown("Last 7 days", u.week)}>{shortCount(processed(u.week))}</span>
          <span className="usage-sep">7 d</span>
        </span>
      </div>
      {limits?.five_hour && <LimitRow label="5 h" w={limits.five_hour} now={now} stale={!limits.live} />}
      {limits?.seven_day && <LimitRow label="Week" w={limits.seven_day} now={now} stale={!limits.live} />}
    </div>
  );
}

function LimitRow({ label, w, now, stale }: { label: string; w: LimitWindow; now: number; stale: boolean }) {
  const pct = Math.round(w.used_percent);
  const level = pct >= 90 ? "high" : pct >= 70 ? "mid" : "low";
  const resets = resetsIn(w.resets_at_ms, now);
  const when = w.resets_at_ms ? new Date(w.resets_at_ms).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" }) : null;
  const title = `${label} limit: ${w.used_percent.toFixed(1)}% used${when ? `, resets ${when}` : ""}${stale ? " (as of claude's last check)" : ""}`;
  return (
    <div className={`usage-limit${stale ? " stale" : ""}`} title={title}>
      <span className="usage-label">{label}</span>
      <span className="usage-bar">
        <span className={`usage-fill ${level}`} style={{ width: `${Math.max(pct, 1)}%` }} />
      </span>
      <span className="usage-pct">{pct}%</span>
      <span className="usage-reset">{resets}</span>
    </div>
  );
}

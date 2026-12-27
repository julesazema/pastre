import {
  AppWindow,
  Bell,
  Gauge,
  MessagesSquare,
  Palette,
  Plug,
  RefreshCw,
  Smartphone,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { agyHooks, getSettings, renderingNow, restartApp, setSettings, shellSetting, usage } from "../daemon";
import { AGENT_LABEL, type AgentKind, type AppSettings, type ShellSetting, type UpdateState } from "../protocol";
import { IS_DESKTOP, SHELL, phoneView, setPhoneView, type PhoneView } from "../platform";
import { useApp } from "../store";
import { checkForUpdate, offerUpdate, updateSettings } from "../updates";
import { Modal } from "./Modal";
import { RemoteAccess } from "./RemoteAccess";
import { CheckRow, Group, ItemText } from "./SettingsParts";
import { ThemePicker } from "./ThemePicker";

const ALL_SECTIONS = [
  { id: "appearance", name: "Appearance", icon: Palette },
  { id: "phone", name: "Sessions", icon: MessagesSquare },
  { id: "notifications", name: "Notifications", icon: Bell },
  { id: "files", name: IS_DESKTOP ? "Files & shell" : "Shell", icon: SquareTerminal },
  { id: "window", name: "Window", icon: AppWindow },
  { id: "usage", name: "Usage", icon: Gauge },
  { id: "remote", name: "Remote access", icon: Smartphone },
  { id: "updates", name: "Updates", icon: RefreshCw },
  { id: "agy", name: "agy", icon: Plug },
] as const satisfies readonly { id: string; name: string; icon: LucideIcon }[];
type SectionId = (typeof ALL_SECTIONS)[number]["id"];
/** Over remote access, only what applies there: the rest is about the desktop app. */
const REMOTE_SECTIONS: SectionId[] = SHELL
  ? ["appearance", "phone", "notifications", "files", "window", "usage", "updates"]
  : ["appearance", "phone", "files", "usage", "updates"];
const SECTIONS = ALL_SECTIONS.filter((x) => IS_DESKTOP || REMOTE_SECTIONS.includes(x.id));

// Reopening Settings shows the section last looked at.
let lastSection: SectionId = "appearance";

/** On this device: Claude sessions as a terminal or a conversation. */
function PhoneViewPicker() {
  const [view, setView] = useState<PhoneView>(phoneView);
  const choose = (v: PhoneView) => {
    setPhoneView(v);
    useApp.setState({ openAs: v });
    setView(v);
  };
  return (
    <Group
      title="Claude sessions open as"
      note="On this device only. The button above a session switches between the two at any time; other agents always show their terminal."
    >
      <div className="settings-item stacked">
        <div className="segmented" role="radiogroup" aria-label="Claude sessions open as">
          {(
            [
              ["chat", "Conversation"],
              ["terminal", "Terminal"],
            ] as const
          ).map(([v, label]) => (
            <button key={v} type="button" role="radio" aria-checked={view === v} className={view === v ? "selected" : ""} onClick={() => choose(v)}>
              {label}
            </button>
          ))}
        </div>
        <ItemText
          label={view === "chat" ? "Conversation" : "Terminal"}
          hint={
            view === "chat"
              ? "Your messages and Claude's answers, laid out for reading; click a tool it used to see what it did."
              : "The session's own screen, with everything Claude Code shows."
          }
        />
      </div>
    </Group>
  );
}

/** The shell of shell sessions, kept by the daemon (so `pastre new shell` uses it too). */
function ShellPicker() {
  const [shell, setShell] = useState<ShellSetting | null>(null);
  // Typing a path of one's own ("Other…"), before it is applied.
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    shellSetting(null)
      .then((s) => {
        setShell(s);
        if (s.chosen && !s.available.includes(s.chosen)) setDraft(s.chosen);
      })
      .catch((e) => setError(String(e)));
  }, []);

  const choose = async (value: string) => {
    setError(null);
    try {
      setShell(await shellSetting(value));
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  };

  if (!shell)
    return error ? (
      <div className="settings-item">
        <div className="form-error">{error}</div>
      </div>
    ) : null;
  const selected = draft !== null ? "other" : (shell.chosen ?? "");
  const applyDraft = () => {
    const value = draft?.trim() ?? "";
    if (!value) setDraft(null);
    else if (value !== shell.chosen) choose(value);
  };

  return (
    <div className="settings-item stacked">
      <ItemText
        label="Shell sessions start"
        hint={
          <>
            For new shell sessions and profiles with no command, in the app and with <code>pastre new shell</code>. Agents
            are not affected.
          </>
        }
      />
      <select
        value={selected}
        aria-label="Shell sessions start"
        onChange={(e) => {
          const value = e.target.value;
          if (value === "other") {
            setDraft(shell.chosen ?? "");
          } else {
            setDraft(null);
            choose(value);
          }
        }}
      >
        <option value="">Your login shell ({shell.login})</option>
        {shell.available.map((path) => (
          <option key={path} value={path}>
            {path}
          </option>
        ))}
        <option value="other">Other…</option>
      </select>
      {draft !== null && (
        <input
          value={draft}
          placeholder="A path, or a command found in PATH"
          spellCheck={false}
          autoFocus={!shell.chosen}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={applyDraft}
          onKeyDown={(e) => e.key === "Enter" && applyDraft()}
        />
      )}
      {error && <div className="form-error">{error}</div>}
    </div>
  );
}

export function Settings() {
  const [settings, setLocal] = useState<AppSettings | null>(null);
  const [agy, setAgy] = useState<{ installed: boolean; path: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState<AgentKind[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<string | null>(null);
  const [section, setSection] = useState<SectionId>(
    SECTIONS.some((x) => x.id === lastSection) ? lastSection : "appearance",
  );
  const close = () => useApp.setState({ settingsOpen: false });

  const update = useApp((s) => s.update);
  const checkNow = async () => {
    setChecking(true);
    setChecked(null);
    try {
      await checkForUpdate();
      // The check runs in the daemon: its result comes as an event.
      const done = await new Promise<UpdateState | null>((resolve) => {
        const timer = window.setTimeout(() => (off(), resolve(useApp.getState().update)), 30_000);
        const off = useApp.subscribe((s) => {
          if (!s.update || s.update.phase.phase === "checking") return;
          window.clearTimeout(timer);
          off();
          resolve(s.update);
        });
      });
      if (done?.available) {
        close();
        offerUpdate();
      } else if (done?.phase.phase === "failed") {
        setChecked(`Could not check: ${done.phase.message}`);
      } else {
        setChecked(`Pastre ${done?.current ?? ""} is up to date.`);
      }
    } catch (e) {
      setChecked(`Could not check: ${e}`);
    }
    setChecking(false);
  };

  useEffect(() => {
    getSettings()
      .then(setLocal)
      .catch((e) => setError(String(e)));
    if (IS_DESKTOP)
      agyHooks(null)
        .then(setAgy)
        .catch((e) => setError(String(e)));
    usage()
      .then((agents) => setInstalled(agents.map((a) => a.agent)))
      .catch(() => setInstalled([]));
  }, []);

  // Settings apply immediately.
  const change = (patch: Partial<AppSettings>) => {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setLocal(next);
    setSettings(next).catch((e) => setError(String(e)));
  };

  const toggleAgy = async (enable: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setAgy(await agyHooks(enable));
    } catch (e) {
      setError(String(e));
    }
    setBusy(false);
  };

  const show = (id: SectionId) => {
    lastSection = id;
    setSection(id);
  };
  const current = SECTIONS.find((x) => x.id === section)!;

  const pane = (): ReactNode => {
    if (!settings) return null;
    switch (section) {
      case "appearance":
        return (
          <div className="settings-group">
            <div className="settings-group-title">Theme</div>
            <ThemePicker />
          </div>
        );
      case "phone":
        return <PhoneViewPicker />;
      case "notifications":
        return (
          <Group note="Not shown for the tab you are looking at. Click a notification to open its session.">
            <CheckRow
              label="Show desktop notifications"
              checked={settings.notifications}
              onChange={(v) => change({ notifications: v })}
            />
            <CheckRow
              nested
              label="When an agent waits for you"
              hint="permission prompts, questions"
              checked={settings.notify_waiting}
              disabled={!settings.notifications}
              onChange={(v) => change({ notify_waiting: v })}
            />
            <CheckRow
              nested
              label="When an agent finishes its turn"
              checked={settings.notify_finished}
              disabled={!settings.notifications}
              onChange={(v) => change({ notify_finished: v })}
            />
            <CheckRow
              nested
              label="When a session exits with an error"
              checked={settings.notify_crashed}
              disabled={!settings.notifications}
              onChange={(v) => change({ notify_crashed: v })}
            />
          </Group>
        );
      case "files":
        return (
          <>
            {IS_DESKTOP && (
              <Group title="Files">
                <div className="settings-item stacked">
                  <ItemText
                    label="Open files with"
                    hint={
                      <>
                        A command such as <code>code -g</code> or <code>gnome-text-editor</code>; the file's path is
                        added at the end, or where you write <code>{"{file}"}</code>.
                      </>
                    }
                  />
                  <input
                    value={settings.editor}
                    aria-label="Open files with"
                    placeholder="The default app for each file"
                    spellCheck={false}
                    onChange={(e) => change({ editor: e.target.value })}
                  />
                </div>
              </Group>
            )}
            <Group title="Shell">
              <ShellPicker />
            </Group>
          </>
        );
      case "window": {
        const drawn = renderingNow();
        return (
          <>
            <Group>
              <CheckRow
                label="Closing the window keeps Pastre in the tray"
                hint="sessions always keep running in the daemon either way"
                checked={settings.close_to_tray}
                onChange={(v) => change({ close_to_tray: v })}
              />
            </Group>
            {SHELL && (
              <Group
                title="This app"
                note="The interface comes from the computer, so it follows its version. The tray menu connects to another computer."
              >
                <div className="settings-item">
                  <ItemText label={`Pastre ${SHELL.version} on ${SHELL.device}`} hint={`connected to ${location.host}`} />
                </div>
              </Group>
            )}
            {IS_DESKTOP && (
              <Group
                title="Drawing"
                note={
                  <>
                    Turn it off if Pastre stops while another program fills the graphics card, such as a local AI model:
                    the window is then drawn by the processor. After a crash, Pastre starts once without the card on its
                    own.
                  </>
                }
              >
                <CheckRow
                  label="Draw with the graphics card"
                  hint="applies when Pastre starts again"
                  checked={settings.gpu}
                  onChange={(v) => change({ gpu: v })}
                />
                {drawn && drawn.software === settings.gpu && (
                  <div className="settings-item">
                    <ItemText
                      label={
                        drawn.software
                          ? drawn.why === "crash"
                            ? "Drawn without the card since the last crash"
                            : "Drawn without the card until Pastre restarts"
                          : "Drawn with the card until Pastre restarts"
                      }
                    />
                    <button onClick={() => restartApp().catch((e) => setError(String(e)))}>Restart now</button>
                  </div>
                )}
              </Group>
            )}
          </>
        );
      }
      case "usage":
        return (
          <Group
            title="Agents shown in the sidebar"
            note={
              <>
                Tokens counted from each agent's own logs (today and the last 7 days), and Claude's plan limits (the
                same as <code>/usage</code>, read with the account claude is signed in with). The gauge button at the
                bottom of the sidebar shows or hides them.
              </>
            }
          >
            {installed === null ? null : installed.length === 0 ? (
              <div className="settings-item muted">No agent found (claude, agy).</div>
            ) : (
              installed.map((agent) => (
                <CheckRow
                  key={agent}
                  label={AGENT_LABEL[agent]}
                  checked={!settings.usage_hidden.includes(agent)}
                  onChange={(v) => {
                    const usage_hidden = v
                      ? settings.usage_hidden.filter((a) => a !== agent)
                      : [...settings.usage_hidden, agent];
                    change({ usage_hidden });
                    useApp.setState({ usageHidden: usage_hidden });
                  }}
                />
              ))
            )}
          </Group>
        );
      case "updates":
        return (
          <Group>
            {!update ? (
              <p className="muted small">The running pastred is too old to update Pastre: restart it.</p>
            ) : (
              <>
                <CheckRow
                  label="Check for new versions"
                  hint="when Pastre opens and every hour, from the GitHub releases"
                  checked={update.check}
                  onChange={(check) => updateSettings({ check })}
                />
                <CheckRow
                  label="Download updates automatically"
                  hint="installed when Pastre next starts; a phone with notifications on hears about them"
                  checked={update.auto}
                  disabled={!update.check}
                  nested
                  onChange={(auto) => updateSettings({ auto })}
                />
              </>
            )}
            {update?.last_installed && (
              <div className="settings-item">
                <ItemText label={`What's new in ${update.last_installed.version}`} />
                <button onClick={() => (close(), useApp.setState({ updateDialog: "whats-new" }))}>Show</button>
              </div>
            )}
            <div className="settings-item">
              <ItemText label={checked ?? "Look for a new version right away"} />
              <button disabled={checking || !update} onClick={checkNow}>
                {checking ? "Checking…" : "Check now"}
              </button>
            </div>
          </Group>
        );
      case "remote":
        return <RemoteAccess />;
      case "agy":
        return (
          <Group
            title="Status hook"
            note={
              <>
                Without a hook, agy's status is guessed from its output. The hook reports turns precisely and lets
                Pastre resume agy conversations. agy only reads hooks from a global file, so this adds an
                <code> pastre </code> entry to <code>{agy?.path ?? "~/.gemini/config/hooks.json"}</code> (your other
                hooks are kept, and the file is backed up first). It does nothing in agy sessions not started by
                Pastre.
              </>
            }
          >
            {agy && (
              <div className="settings-item">
                <ItemText label={agy.installed ? "Hook installed" : "Hook not installed"} />
                <button disabled={busy} onClick={() => toggleAgy(!agy.installed)}>
                  {agy.installed ? "Remove hook" : "Install hook"}
                </button>
              </div>
            )}
          </Group>
        );
    }
  };

  return (
    <Modal title="Settings" onClose={close} wide className="settings-modal">
      <div className="settings">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTIONS.map(({ id, name, icon: Icon }) => (
            <button
              key={id}
              className={id === section ? "selected" : undefined}
              aria-current={id === section ? "page" : undefined}
              onClick={() => show(id)}
            >
              <Icon size={15} />
              {name}
            </button>
          ))}
        </nav>
        <div className="settings-pane">
          <h3>{current.name}</h3>
          {pane()}
          {error && <div className="form-error">{error}</div>}
        </div>
      </div>
      <div className="modal-actions">
        <button className="primary" onClick={close}>
          Done
        </button>
      </div>
    </Modal>
  );
}

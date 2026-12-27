// Where a message to a session is written: what claude asks and its choices, the
// keys a phone lacks, pictures, the text, claude's mode, how full its context is. Under the phone's session, and under the
// conversation view on a computer (`desk`), where the keyboard also answers prompts.

import type { Terminal } from "@xterm/xterm";
import { ArrowUp, Check, ImagePlus, LoaderCircle, Plus, Square, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { openContextMenu } from "../actions";
import { argument, stepText, tokens, type Tool } from "../chatRows";
import { agentCommands, request, sendInput, uploadPicture } from "../daemon";
import type { Prompt, PromptChoice } from "../prompts";
import { AGENT_LABEL, type ChatContext, type SessionId, type SessionInfo } from "../protocol";
import { commandTyped, matching, opensInTerminal, type SlashCommand } from "../slashCommands";
import { useApp } from "../store";
import { messageBars, terminals } from "../terminals";
import { asPaste, pictureReference, preparePicture } from "../web/pictures";
import { ToolDetail, type ChatState } from "./MobileChat";
import { promptOn } from "./MobileTerminal";
import "./Mobile.css";

const CHAT_KEYS_KEY = "pastre.chatKeys";

/** Keys a phone keyboard lacks, as the terminal sends them. */
const KEYS: { label: string; title: string; data: string | ((t?: Terminal) => string) }[] = [
  { label: "Esc", title: "Escape", data: "\x1b" },
  { label: "Tab", title: "Tab", data: "\t" },
  { label: "⇧Tab", title: "Shift+Tab (claude: change mode)", data: "\x1b[Z" },
  { label: "↑", title: "Up", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOA" : "\x1b[A") },
  { label: "↓", title: "Down", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOB" : "\x1b[B") },
  { label: "←", title: "Left", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOD" : "\x1b[D") },
  { label: "→", title: "Right", data: (t) => (t?.modes.applicationCursorKeysMode ? "\x1bOC" : "\x1b[C") },
  { label: "^C", title: "Ctrl+C", data: "\x03" },
  { label: "⏎", title: "Enter", data: "\r" },
];

export function send(id: SessionId, data: string) {
  sendInput(id, data).catch((e) => useApp.setState({ toast: String(e) }));
}

/** Types a message into a session, then Enter. The computer does it, each part
 *  apart: sent from here, the network could bring text and Enter together, and the
 *  agent would take Enter as part of a paste (the message then waits, unsent). */
async function typeAndEnter(id: SessionId, text: string, pastes: string[]) {
  const reply = await request({ method: "submit", params: { session: id, text, pastes } });
  if (reply.kind !== "error") return;
  if (!reply.message.includes("does not support")) throw new Error(reply.message);
  // An older daemon: from here, apart as well as can be.
  if (text) {
    await sendInput(id, text);
    await wait(40);
  }
  for (const paste of pastes) {
    await sendInput(id, paste);
    await wait(350);
  }
  await sendInput(id, "\r");
}

const DOWN = "\x1b[B";

/** Moves claude's cursor down its prompt until `there`; false if it never gets there. */
async function moveTo(id: SessionId, there: (p: Prompt) => boolean): Promise<boolean> {
  const look = () => {
    const t = terminals.get(id);
    return t ? promptOn(t) : null;
  };
  const cursor = (p: Prompt | null) => p && (p.next?.selected ? "next" : p.choices.find((c) => c.selected)?.key);
  for (let step = 0; step < 12; step++) {
    const prompt = look();
    if (!prompt) return false;
    if (there(prompt)) return true;
    await sendInput(id, DOWN);
    // Until the terminal shows it moved.
    for (let ms = 0; ms < 2000 && cursor(look()) === cursor(prompt); ms += 40) await wait(40);
  }
  return false;
}

/** Until claude, just started, takes what is written to it. */
async function agentUp(id: SessionId) {
  const starting = () => useApp.getState().sessions[id]?.status === "starting";
  if (!starting()) return;
  for (let ms = 0; ms < 30_000 && starting(); ms += 200) await wait(200);
  if (starting()) throw new Error("The agent is not ready yet: look at its terminal");
  await wait(400); // it draws its prompt right after it says so
}

/** A picture chosen for the next message: sent to the computer at once. */
interface Picture {
  key: number;
  url: string;
  status: "sending" | "ready" | "error";
  path?: string;
  error?: string;
}

let pictureKey = 0;
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Writes `text` after what is already written to a session. */
export function addToDraft(id: SessionId, text: string) {
  useApp.setState(({ drafts }) => {
    const old = drafts[id] ?? "";
    return { drafts: { ...drafts, [id]: (old && !/\s$/.test(old) ? `${old} ` : old) + text } };
  });
}

interface Props {
  info: SessionInfo;
  /** Under the conversation, not the terminal. */
  chat: boolean;
  /** The prompt on the session's screen, while it waits. */
  prompt: Prompt | null;
  /** On a computer: its keyboard has every key. */
  desk?: boolean;
  /** Claude's (`plan mode on`…). */
  mode?: string | null;
  /** What the conversation says, when it is shown. */
  state?: ChatState;
  /** Shows the session's terminal, where some commands open. */
  onTerminal?: () => void;
}

/** What claude asks permission for, said as a question's title. */
function permissionTitle(tool: Tool): string {
  switch (tool.name) {
    case "Bash":
      return "Claude wants to run a command";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return `Claude wants to change ${argument(tool) || "a file"}`;
    case "Read":
      return `Claude wants to read ${argument(tool) || "a file"}`;
    case "WebFetch":
      return "Claude wants to read a page";
    case "WebSearch":
      return "Claude wants to search the web";
    case "ExitPlanMode":
      return "Claude has a plan";
    default:
      return "Claude wants to use a tool";
  }
}

/** How full the context is: a part of it when claude's limit is known, else its size. */
function ContextUse({ context }: { context: ChatContext }) {
  const { tokens: used, full_at: full } = context;
  if (used === 0) return null;
  const part = full ? Math.min(100, Math.round((used / full) * 100)) : null;
  const about = full
    ? `Context: ${tokens(used)} tokens. Claude compacted at about ${tokens(full)} the last time it was full.`
    : `Context: ${tokens(used)} tokens`;
  return (
    <button
      type="button"
      className={`m-context${part !== null && part >= 80 ? " high" : ""}`}
      title={about}
      aria-label={about}
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => useApp.setState({ toast: about })}
    >
      {part !== null && (
        <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="7.5" pathLength="100" />
          <circle cx="10" cy="10" r="7.5" pathLength="100" strokeDasharray={`${part} 100`} transform="rotate(-90 10 10)" />
        </svg>
      )}
      {part !== null ? `${part}%` : tokens(used)}
    </button>
  );
}

/** `plan mode on` as `Plan mode`. */
const modeName = (mode: string) => {
  const name = mode.replace(/ on$/i, "");
  return name.charAt(0).toUpperCase() + name.slice(1);
};

export function MessageBar({ info, chat, prompt, desk = false, mode = null, state, onTerminal }: Props) {
  const id = info.id;
  // Kept with the session: a prompt written for it is still there after a look elsewhere.
  const text = useApp((s) => s.drafts[id] ?? "");
  const setText = (next: string) => useApp.setState(({ drafts }) => ({ drafts: { ...drafts, [id]: next } }));
  const [pictures, setPictures] = useState<Picture[]>([]);
  // The keys row, in the conversation view: folded unless asked for (more room for messages).
  const [chatKeys, setChatKeys] = useState(() => localStorage.getItem(CHAT_KEYS_KEY) === "1");
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const waiting = info.status === "waiting";
  const toast = (message: string) => useApp.setState({ toast: message });

  // The message bar grows with what is written, up to its max-height.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "";
    if (el.scrollHeight > el.clientHeight) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text]);

  // Pictures not sent are let go with the screen.
  const picturesRef = useRef(pictures);
  picturesRef.current = pictures;
  useEffect(() => () => picturesRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  const own = prompt?.choices.find((c) => c.own);
  // A permission: the tool it is for, unless an agent of claude's asks (the conversation doesn't say what).
  const permission = prompt && !prompt.question;
  const pending = state?.pending;
  const wanted = permission && pending && pending.name !== "Agent" && pending.name !== "Task" ? pending : null;

  // Typing `/`: the commands there are.
  const typed = info.agent === "claude" && !prompt ? commandTyped(text) : null;
  const [more, setMore] = useState<SlashCommand[] | null>(null);
  const [picked, setPicked] = useState(0);
  const [closedAt, setClosedAt] = useState<string | null>(null);
  const typing = typed !== null;
  useEffect(() => {
    if (!typing) return setClosedAt(null);
    let gone = false;
    agentCommands(id).then((c) => !gone && setMore(c), () => {});
    return () => void (gone = true);
  }, [id, typing]);
  useEffect(() => setPicked(0), [typed]);
  const commands = typed !== null && closedAt === null ? matching(typed, more ?? []) : [];
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    menu.current?.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }, [picked, typed]);
  const take = (c: SlashCommand) => {
    setText(`/${c.name} `);
    input.current?.focus();
  };

  const choose = (c: PromptChoice) => {
    // An answer of one's own is written in the message bar; sending it picks this choice.
    if (c.own) input.current?.focus();
    else send(id, c.key);
  };

  /** Ends a question with several answers: to the next one, or done. */
  const goOn = async () => {
    if (sending) return;
    setSending(true);
    try {
      if (await moveTo(id, (p) => p.next?.selected ?? false)) await sendInput(id, "\r");
    } catch (e) {
      toast(String(e).replace(/^Error: /, ""));
    } finally {
      setSending(false);
    }
  };

  const addPictures = (files: File[]) => {
    for (const file of files) {
      if (!file.type.startsWith("image/")) {
        toast("Only pictures can be sent");
        continue;
      }
      const key = ++pictureKey;
      const update = (change: Partial<Picture>) =>
        setPictures((ps) => ps.map((p) => (p.key === key ? { ...p, ...change } : p)));
      setPictures((ps) => [...ps, { key, url: URL.createObjectURL(file), status: "sending" }]);
      preparePicture(file, file.name || "picture")
        .then(({ name, data }) => uploadPicture(name, data))
        .then((path) => update({ status: "ready", path }))
        .catch((e) => update({ status: "error", error: String(e).replace(/^Error: /, "") }));
    }
  };

  const removePicture = (key: number) =>
    setPictures((ps) => {
      const gone = ps.find((p) => p.key === key);
      if (gone) URL.revokeObjectURL(gone.url);
      return ps.filter((p) => p.key !== key);
    });

  const uploading = pictures.some((p) => p.status === "sending");

  const submit = async () => {
    if (uploading || sending) return;
    if (prompt && !own && text.trim()) {
      // Enter would take the choice the cursor is on, whatever was written.
      const choice = prompt.choices.find((c) => c.key === text.trim());
      if (choice) {
        setText("");
        return choose(choice);
      }
      if (prompt.question) return toast("Pick one of the choices first");
    }
    const ready = pictures.filter((p) => p.status === "ready" && p.path);
    const message = text;
    // Each picture as a paste of its path (claude shows it as [Image #1]).
    const bracketed = terminals.get(id)?.modes.bracketedPasteMode ?? false;
    const pastes = ready.map((p) => asPaste(pictureReference(info, p.path!), bracketed));
    setText("");
    setSending(true);
    try {
      if (message.trim() && prompt && !own) {
        // Something else instead: refused first, then told.
        await sendInput(id, "\x1b");
        const asks = () => {
          const t = terminals.get(id);
          return t !== undefined && promptOn(t) !== null;
        };
        for (let ms = 0; ms < 4000 && asks(); ms += 100) await wait(100);
        if (asks()) throw new Error("Claude still waits for one of the choices");
        await wait(300);
      }
      const typed = ready.length > 0 && message && !message.endsWith(" ") ? `${message} ` : message;
      if (message && own && !own.selected) {
        // Answering in one's own words: on that choice first, else a digit would pick another.
        if (own.checked === null) {
          await sendInput(id, own.key);
          await wait(150);
        } else await moveTo(id, (p) => p.choices.some((c) => c.own && c.selected));
      }
      if (message.includes("\n")) {
        // Several lines, as a paste: typed, each line's end would send it.
        await agentUp(id);
        await typeAndEnter(id, "", [asPaste(typed, terminals.get(id)?.modes.bracketedPasteMode ?? true), ...pastes]);
      } else await typeAndEnter(id, typed, pastes);
      if (ready.length > 0) {
        pictures.forEach((p) => URL.revokeObjectURL(p.url));
        setPictures([]);
      }
      if (chat && info.agent === "claude" && opensInTerminal(message)) onTerminal?.();
    } catch (e) {
      setText(message);
      toast(String(e).replace(/^Error: /, ""));
    } finally {
      setSending(false);
    }
  };

  // What is meant for the session's terminal comes here while this covers it.
  const adding = useRef(addPictures);
  adding.current = addPictures;
  useEffect(() => {
    if (!desk) return;
    const bar = {
      focus: () => input.current?.focus(),
      insert: (more: string) => addToDraft(id, more),
      addPictures: (files: File[]) => adding.current(files),
    };
    messageBars.set(id, bar);
    return () => {
      if (messageBars.get(id) === bar) messageBars.delete(id);
    };
  }, [id, desk]);

  /** Keys that move in the list of commands: true when `e` was one. */
  const menuKey = (e: KeyboardEvent): boolean => {
    if (commands.length === 0 || e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return false;
    const at = Math.min(picked, commands.length - 1);
    if (e.key === "ArrowDown") setPicked((at + 1) % commands.length);
    else if (e.key === "ArrowUp") setPicked((at + commands.length - 1) % commands.length);
    else if (e.key === "Escape") setClosedAt(text);
    else if (e.key === "Tab") take(commands[at]);
    // Written in full: Enter sends it.
    else if (e.key === "Enter" && commands[at].name !== typed) take(commands[at]);
    else return false;
    return true;
  };

  const showKeys = (on: boolean) => {
    localStorage.setItem(CHAT_KEYS_KEY, on ? "1" : "0");
    setChatKeys(on);
  };
  const plus = (e: MouseEvent) =>
    openContextMenu(e, [
      { label: "Add a picture", run: () => picker.current?.click() },
      ...(info.agent === "claude" && !text
        ? [{ label: "Commands", hint: "/", run: () => (setText("/"), window.setTimeout(() => input.current?.focus(), 0)) }]
        : []),
      ...(chat && !desk ? [{ label: chatKeys ? "Hide the keys" : "Show the keys", hint: "Esc, Tab, arrows…", run: () => showKeys(!chatKeys) }] : []),
    ]);
  // While claude works with nothing written: the button stops it.
  const stops = info.status === "working" && !state?.stopped && info.agent === "claude" && !text.trim() && pictures.length === 0;

  /** Keys that go to claude rather than to the text: true when `e` was one. */
  const deskKey = (e: KeyboardEvent): boolean => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey) return false;
    let data: string | null = null;
    if (e.key === "Escape") data = "\x1b";
    else if (e.key === "Tab" && e.shiftKey) data = "\x1b[Z";
    else if (prompt && !text) {
      const arrow = KEYS.find((k) => (e.key === "ArrowUp" && k.label === "↑") || (e.key === "ArrowDown" && k.label === "↓"));
      if (arrow) data = typeof arrow.data === "string" ? arrow.data : arrow.data(terminals.get(id));
      // A digit may start an answer of one's own.
      else if (!own && prompt.choices.some((c) => c.key === e.key)) data = e.key;
    }
    if (data === null) return false;
    send(id, data);
    return true;
  };

  return (
    <div className="m-controls">
      {waiting && chat && info.detail && !prompt && <div className="m-waiting">{info.detail}</div>}
      {prompt && (
        <div className={`m-choices${permission ? " permission" : ""}`} onMouseDown={desk ? (e) => e.preventDefault() : undefined /* the text keeps the keyboard */}>
          {prompt.question && <p className="m-question">{prompt.question}</p>}
          {permission && chat && (
            <div className="m-wanted">
              <p className="m-question">{wanted ? permissionTitle(wanted) : (info.detail ?? "Claude asks")}</p>
              {wanted && (wanted.title || !wanted.detail) && <p className="m-wanted-about">{stepText(wanted)}</p>}
              {wanted && <ToolDetail tool={wanted} />}
            </div>
          )}
          {prompt.choices.map((c) => (
            <button
              key={c.key}
              aria-pressed={c.checked ?? undefined}
              className={[c.checked && "checked", c.selected && "selected"].filter(Boolean).join(" ") || undefined}
              onClick={() => choose(c)}
            >
              <span className="m-choice-key">{c.checked ? <Check size={14} /> : c.key}</span>
              <span className="m-choice-text">
                {c.label}
                {c.description && <span className="m-choice-about">{c.description}</span>}
              </span>
            </button>
          ))}
          {prompt.next && (
            <button className="primary m-choice-next" disabled={sending} onClick={() => void goOn()}>
              {prompt.next.label}
            </button>
          )}
        </div>
      )}
      {!desk && (!chat || chatKeys) && (
      <div className="m-keys">
        {KEYS.map((k) => (
          <button
            key={k.label}
            title={k.title}
            aria-label={k.title}
            // Keep the on-screen keyboard open while tapping keys.
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => send(id, typeof k.data === "string" ? k.data : k.data(terminals.get(id)))}
          >
            {k.label}
          </button>
        ))}
      </div>
      )}
      {pictures.length > 0 && (
        <div className="m-pictures">
          {pictures.map((p) => (
            <div key={p.key} className={`m-picture ${p.status}`} title={p.error}>
              <img src={p.url} alt="" />
              {p.status === "sending" && <LoaderCircle size={18} className="spin" />}
              {p.status === "error" && <span className="m-picture-error">Not sent</span>}
              <button aria-label="Remove the picture" onClick={() => removePicture(p.key)}>
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      {commands.length > 0 && (
        <div className="m-commands" ref={menu} role="listbox" aria-label="Commands">
          {commands.map((c, i) => (
            <button
              key={c.name}
              type="button"
              role="option"
              aria-selected={i === picked}
              className={i === picked ? "selected" : undefined}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => take(c)}
            >
              <span className="strong">/{c.name}</span>
              {c.description && <span className="m-command-about">{c.description}</span>}
            </button>
          ))}
        </div>
      )}
      <form
        className="m-input"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            addPictures([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <textarea
          ref={input}
          rows={1}
          value={text}
          onKeyDown={(e) => {
            if (menuKey(e)) return e.preventDefault();
            if (desk && deskKey(e)) return e.preventDefault();
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void submit();
          }}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (files.length > 0) {
              e.preventDefault();
              addPictures(files);
            }
          }}
          aria-label="Message"
          placeholder={
            own
              ? "Your own answer"
              : permission
                ? "Tell Claude what to do instead"
                : info.agent === "custom"
                  ? "Command"
                  : `Message ${AGENT_LABEL[info.agent]}${desk ? ", or type / for commands" : ""}`
          }
          enterKeyHint="send"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
        />
        <div className="m-tools">
          <button type="button" className="m-plus" aria-label="Add" title="Add" onPointerDown={(e) => e.preventDefault()} onClick={info.agent === "claude" ? plus : () => picker.current?.click()}>
            {info.agent === "claude" ? <Plus size={19} /> : <ImagePlus size={19} />}
          </button>
          {mode && (
            <button
              type="button"
              className="m-mode"
              title={desk ? "Next mode (Shift+Tab)" : "Next mode"}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => send(id, "\x1b[Z")}
            >
              {modeName(mode)}
            </button>
          )}
          <span className="m-tools-gap" />
          {chat && state?.context && <ContextUse context={state.context} />}
          {stops ? (
            <button
              type="button"
              className="m-send stop"
              aria-label="Interrupt Claude"
              title={desk ? "Interrupt Claude (Esc)" : "Interrupt Claude"}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => send(id, "\x1b")}
            >
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button
              className="primary m-send"
              type="submit"
              aria-label="Send"
              disabled={uploading || sending}
              title={uploading ? "Sending the pictures…" : desk ? "Send (Enter; Shift+Enter: new line)" : undefined}
              onPointerDown={(e) => e.preventDefault()}
            >
              <ArrowUp size={19} />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

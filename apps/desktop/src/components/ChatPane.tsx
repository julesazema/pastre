// A claude session as a conversation, on a computer: over its terminal, which keeps
// running underneath (its prompts are read there, and messages are typed there).

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { showToast, toggleChat } from "../actions";
import { openFile } from "../daemon";
import { IS_DESKTOP } from "../platform";
import { withQuestion, type Prompt } from "../prompts";
import type { SessionId, SessionInfo } from "../protocol";
import { overlayOpen, useApp } from "../store";
import { focusTerminal, terminals } from "../terminals";
import { MessageBar } from "./MessageBar";
import { MobileChat, NO_CHAT, type ChatState } from "./MobileChat";
import { FileView, resolveFile } from "./MobileFiles";
import { modeOn, promptOn } from "./MobileTerminal";

/** What the terminal underneath shows: the prompt claude waits on, and its mode. */
function useScreen(id: SessionId, waiting: boolean) {
  const [screen, setScreen] = useState<{ prompt: Prompt | null; mode: string | null }>({ prompt: null, mode: null });
  useEffect(() => {
    const t = terminals.get(id);
    if (!t) return;
    const read = () => setScreen((old) => ({ prompt: waiting ? promptOn(t) : null, mode: modeOn(t) ?? (waiting ? old.mode : null) }));
    read();
    let timer: number | undefined;
    const parsed = t.onWriteParsed(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 120);
    });
    return () => {
      window.clearTimeout(timer);
      parsed.dispose();
    };
  }, [id, waiting]);
  return screen;
}

export function ChatPane({ info, visible }: { info: SessionInfo; visible: boolean }) {
  const { id } = info;
  const [chat, setChat] = useState<ChatState>(NO_CHAT);
  const [file, setFile] = useState<string | null>(null);
  // A question is in the transcript seconds before claude says that it waits.
  const { prompt, mode } = useScreen(id, info.status === "waiting" || chat.asked.length > 0);

  // Shown, or back to the terminal: the keyboard goes to the one on screen.
  useEffect(() => {
    const s = useApp.getState();
    if (visible && s.active === id && !overlayOpen(s)) focusTerminal(id);
  }, [id, visible]);
  useEffect(
    () => () => {
      // Once the terminal is no longer hidden.
      window.setTimeout(() => {
        const s = useApp.getState();
        if (s.active === id && !s.home && !overlayOpen(s)) focusTerminal(id);
      }, 0);
    },
    [id],
  );

  const open = (named: string) => {
    const path = resolveFile(info.cwd, named);
    if (IS_DESKTOP) openFile(path).catch((e) => showToast(String(e).replace(/^Error: /, "")));
    else setFile(path); // the file is on another computer
  };

  return (
    <div className={`desk-chat${info.status === "exited" ? " exited" : ""}`}>
      <MobileChat id={id} shown={visible} onState={setChat} onOpenFile={open} />
      {info.status !== "exited" && (
        <MessageBar
          info={info}
          chat
          desk
          prompt={prompt && withQuestion(prompt, chat.asked)}
          mode={mode}
          state={chat}
          onTerminal={() => toggleChat(id)}
        />
      )}
      {file &&
        createPortal(
          <FileView
            key={file}
            info={info}
            path={file}
            changed={(info.touched_files ?? []).includes(file)}
            onClose={() => setFile(null)}
          />,
          document.body,
        )}
    </div>
  );
}

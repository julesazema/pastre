// Pictures pasted or dropped in a terminal, from another computer than the one its
// session runs on: sent there, then named in the prompt (the phone has its own bar).

import { uploadPicture } from "../daemon";
import type { SessionId } from "../protocol";
import { useApp } from "../store";
import { messageBars, pasteInto } from "../terminals";
import { pictureReference, preparePicture } from "./pictures";

/** The pictures of a paste, when it is not text (an office app puts both: the text wins). */
export function pastedPictures(data: DataTransfer | null): File[] {
  if (!data || data.getData("text/plain")) return [];
  return [...data.files].filter((f) => f.type.startsWith("image/"));
}

export async function sendPictures(id: SessionId, files: File[]) {
  const bar = messageBars.get(id);
  if (bar) return bar.addPictures(files);
  const toast = (text: string) => useApp.setState({ toast: text });
  const pictures = files.filter((f) => f.type.startsWith("image/"));
  if (pictures.length < files.length) toast("Only pictures can be sent to the computer");
  for (const file of pictures) {
    try {
      const { name, data } = await preparePicture(file, file.name || "picture");
      const path = await uploadPicture(name, data);
      const info = useApp.getState().sessions[id];
      if (info) pasteInto(id, pictureReference(info, path));
    } catch (e) {
      toast(`Could not send ${file.name || "the picture"}: ${String(e).replace(/^Error: /, "")}`);
    }
  }
}

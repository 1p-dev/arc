import { useEffect, useRef } from "react";
import { CHAT_DRAFT_OFFERED_EVENT, joinedDraft, type ChatDraftOffered } from "./chat-draft-handoff";

/** What a composer lets the hook do: read and write its text, and say which text box the person is typing in. */
export type OfferedDraftIo = {
  /** The composer's text box when the person is typing in it now, else null. */
  focusedBox: () => HTMLElement | null;
  read: () => string;
  write: (text: string) => void;
};

/**
 * Text offered to a chat's composer from elsewhere in Arc (an app's "Answer in the chat", `chat-draft-handoff.ts`) joins
 * what the person has typed, never sent by itself. While the person is typing in that composer it is not touched: the
 * text and the caret stay as they are, and what was offered waits and joins, all at once, when focus leaves the box.
 * The text is also saved as the chat's draft when it is offered, so a composer that opens later restores it and a
 * waiting offer that is dropped (the composer goes away first) is not lost.
 */
export function useOfferedDraft(sessionKey: string, io: OfferedDraftIo): void {
  const latestIo = useRef(io);
  latestIo.current = io;
  useEffect(() => {
    let waiting: string | null = null;
    const onOffered = (event: Event) => {
      const offered = (event as CustomEvent<ChatDraftOffered>).detail;
      if (!offered || offered.sessionKey !== sessionKey) return;
      if (latestIo.current.focusedBox()) {
        waiting = waiting === null ? offered.text : joinedDraft(waiting, offered.text);
        return;
      }
      latestIo.current.write(joinedDraft(latestIo.current.read(), offered.text));
    };
    const onFocusOut = () => {
      // Focus is still on the box while it is being left; look once it has settled.
      queueMicrotask(() => {
        if (waiting === null || latestIo.current.focusedBox()) return;
        const text = waiting;
        waiting = null;
        latestIo.current.write(joinedDraft(latestIo.current.read(), text));
      });
    };
    window.addEventListener(CHAT_DRAFT_OFFERED_EVENT, onOffered);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      waiting = null;
      window.removeEventListener(CHAT_DRAFT_OFFERED_EVENT, onOffered);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [sessionKey]);
}

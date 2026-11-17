// The Memories page's New: a chat with main that is already making a Memory Space.
//
// A Memory Space is made through a short conversation and the `memory_system_create` tool, which the
// `memory-system` skill drives (it asks what the operator wants to remember, then who reads it, and writes
// the README). So New opens a fresh chat, in the project the page is showing, with that skill pinned and the
// operator's first message already sent, and main answers with its first question. It used to copy a prompt to
// the clipboard and drop the operator on the blank home chat, which read as "does nothing, just returns to
// homepage" (Frank, 17 Nov 2026). The chat is `useMemoriesChat`'s, as Copy to's is.
import { useCallback } from "react";

import { useMemoriesChat } from "@/hooks/useMemoriesChat";

/** The operator's first message in the chat New opens. */
export const NEW_MEMORY_SPACE_PROMPT = "I'd like to create a new Memory Space.";
/** The skill pinned into that chat (runtime/assets/skills/memory-system); a test pins that it ships. */
export const NEW_MEMORY_SPACE_SKILL = "memory-system";

/** Returns `start()`, which opens the chat, and `busy`, which a button disables on (`useMemoriesChat`). */
export function useNewMemorySpace(): { start: () => Promise<void>; busy: boolean } {
  const chat = useMemoriesChat("Could not start the new Memory Space chat.");
  const { start: startChat } = chat;
  const start = useCallback(() => startChat(NEW_MEMORY_SPACE_PROMPT, [NEW_MEMORY_SPACE_SKILL]), [startChat]);
  return { start, busy: chat.busy };
}

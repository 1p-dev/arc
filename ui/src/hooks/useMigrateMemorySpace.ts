// A Memory Space's Copy to <provider>: a chat with main that is already moving the space there.
//
// Moving a space to another provider is agent driven (Frank, 17 Nov 2026: "it should be an agent driven process -
// there needs to be a migration tool"). The `memory-migration` skill runs it with the `memory_accounts` tool: it
// says in plain words what goes and what stays, raises the operator's card, reports the end into the chat and offers
// to use the new space in more projects. So Copy to opens a fresh chat, in the project the page is showing, with
// that skill pinned and the operator's request already sent.
import { useCallback } from "react";

import { useMemoriesChat } from "@/hooks/useMemoriesChat";

/** The skill pinned into that chat (runtime/assets/skill-data/memory-migration); a test pins that it ships. */
export const MIGRATE_MEMORY_SPACE_SKILL = "memory-migration";

/** The operator's first message: the space by its name and slug, so main knows which one, and where it goes. */
export function migrateMemorySpacePrompt(space: { slug: string; name: string }, to: string): string {
  const named = space.name && space.name !== space.slug ? `“${space.name}” (${space.slug})` : `“${space.slug}”`;
  return `I'd like to copy the Memory Space ${named} to ${to}.`;
}

/** Returns `start()`, which opens the chat, and `busy`, which the button disables on (`useMemoriesChat`). */
export function useMigrateMemorySpace(space: { slug: string; name: string }, to: string): {
  start: () => Promise<void>;
  busy: boolean;
} {
  const chat = useMemoriesChat("Could not start the chat to copy this Memory Space.");
  const { start: startChat } = chat;
  const { slug, name } = space;
  const start = useCallback(
    () => startChat(migrateMemorySpacePrompt({ slug, name }, to), [MIGRATE_MEMORY_SPACE_SKILL]),
    [name, slug, startChat, to],
  );
  return { start, busy: chat.busy };
}

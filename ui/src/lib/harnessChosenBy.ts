/**
 * What chose where a chat runs, from its `sessions.list` row (`harnessChosenBy`, beside `sessionTarget`). The runtime
 * leaves it out for a chat that started before it was recorded, an ordinary Arc chat, and a caller that isn't told
 * where the chat runs. The page then gives no reason: it never works one out from the agent's or the rules' settings,
 * which may have changed since.
 */
const HARNESS_CHOSEN_BY = ["you", "rule", "agent-default", "auto", "agent"] as const;

export type HarnessChosenBy = { by: (typeof HARNESS_CHOSEN_BY)[number] };

/** The reason the runtime sent, or null for anything else. */
export function readHarnessChosenBy(value: unknown): HarnessChosenBy | null {
  if (!value || typeof value !== "object") return null;
  const by = HARNESS_CHOSEN_BY.find((known) => known === (value as { by?: unknown }).by);
  return by ? { by } : null;
}

/** The reason in a sentence. A rule isn't named: rules have no names, and it may have been edited or removed since. */
export function harnessChosenBySentence(chosen: HarnessChosenBy): string {
  switch (chosen.by) {
    case "you":
      return "You picked it for this chat.";
    case "rule":
      return "A rule in Advanced Routing chose it.";
    case "agent-default":
    case "auto":
      return "It's this agent's usual place.";
    case "agent":
      return "An agent picked it for this chat.";
  }
}

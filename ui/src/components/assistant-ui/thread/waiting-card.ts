import { getEntryLocators } from "./message-helpers";

type Row = { readonly role: string; readonly metadata?: { readonly custom?: unknown } };
type Wire = Record<string, unknown>;

const record = (value: unknown): Wire | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Wire) : undefined;

/** What one entry says about the cards above it: nothing, that it is such a card itself, or that the chat went on. */
function read(custom: Wire | undefined): "leaves" | "went-on" | { entryId: string | null } {
  if (custom?.modelChange || custom?.thinkingChange) return "leaves";
  const system = record(custom?.system);
  // A summary replaces the messages before it, so none of them waits any more.
  if (!system || system.type === "compaction") return "went-on";
  if (!record(record(record(system.data)?.modelFailure)?.noAnswer)) return "leaves";
  return { entryId: getEntryLocators({ metadata: { custom } })[0]?.entryId ?? null };
}

/**
 * The entry of the no-answer card whose message still waits: nothing was said, answered or summarized below it, and no
 * newer such card stands there. Settings and other notices leave it waiting. It follows the runtime's
 * `chatWentOnAfter` (`gateway/answer-failed/stored-card.ts`), which decides again at the press, and is stricter in one
 * place: a summary that failed or still runs counts here too, since its notice doesn't always say how it ended.
 */
export function findWaitingCard(messages: readonly Row[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { role, metadata } = messages[index]!;
    const custom = record(metadata?.custom);
    // Notices are folded onto the row above them (`foldSystemTimelineEntries`).
    const folded = Array.isArray(custom?.timelineAfter) ? custom.timelineAfter : [];
    const entries = [...(role === "system" ? [custom] : []), ...folded.map((entry) => record(record(entry)?.custom))];
    for (const entry of entries.reverse()) {
      const says = read(entry);
      if (says === "went-on") return null;
      if (says !== "leaves") return says.entryId;
    }
    if (role !== "system") return null;
  }
  return null;
}

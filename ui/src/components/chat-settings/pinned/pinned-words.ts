import { formatBytes } from "@/lib/bytes";
import { relativeTime } from "@/lib/relativeTime";
import type { PinnedBy, PinnedItem } from "./pins-answer";

/**
 * The Pinned items tab's words, kept apart from its components so they are tested on their own. Sizes are in KB,
 * never characters or tokens, as the runtime counts them (operator, 2026-11-10: "kb not chars obvs"). Nothing here
 * uses the bare word "Pin", which in the chat's menu pins a chat to the sidebar
 * (private-repo/1p/plans/session-compaction-strategies/sections/08-the-session-modal.md).
 */

/** A size the runtime counted, in KB to a tenth below a megabyte (`formatBytes`, 1,024 bytes to the KB as the runtime counts). */
export function sizeText(bytes: number): string {
  return formatBytes(bytes);
}

/** A limit, a whole number of KB: "150 KB". */
export function limitText(bytes: number): string {
  return `${Math.round(bytes / 1024)} KB`;
}

/** The total against the limit: "12.4 KB of 150 KB", or the total alone when the runtime gave no limit. */
export function totalText(totalBytes: number, limitBytes: number | null): string {
  return limitBytes === null ? sizeText(totalBytes) : `${sizeText(totalBytes)} of ${limitText(limitBytes)}`;
}

/** Who added an item, from the operator's side. `sessionKey` is the chat the tab is about, whose own agent may have added it. */
export function addedByText(pinnedBy: PinnedBy, sessionKey: string): string {
  if (pinnedBy.by === "you") return "Added by you";
  if (pinnedBy.by === "loaded") return "Loaded by the agent";
  if (pinnedBy.sessionKey.toLowerCase() === sessionKey.trim().toLowerCase()) return "Added by the agent";
  return `Added by ${pinnedBy.label ?? "another chat"}`;
}

/** "Added by you · 2h ago", or without the time when the runtime has none (a skill or tool the agent loaded). */
export function addedText(item: PinnedItem, sessionKey: string): string {
  const when = relativeTime(item.pinnedAt);
  return [addedByText(item.pinnedBy, sessionKey), when].filter(Boolean).join(" · ");
}

const UNREADABLE: Record<string, string> = {
  missing: "it is not in the workspace now",
  refused: "it is a link or a protected file",
  changing: "it was being written as it was read, so try again when nothing is writing it",
  "too-large": "it is too large to read",
  "not-text": "it is not text",
};

/** Why a file could not be read the last time it was weighed: the agent is given a note in its place. */
export function unreadableText(reason: string): string {
  return `Cannot be read: ${UNREADABLE[reason] ?? "the file could not be opened"}. The agent gets a note in its place.`;
}

/** What an item is called in a button's name and a status line: a file by its path, a text by its first words. */
export function itemName(item: PinnedItem): string {
  if (item.kind !== "text") return item.value;
  const words = item.value.replace(/\s+/g, " ").trim();
  return words.length > 40 ? `“${words.slice(0, 40).trimEnd()}…”` : `“${words}”`;
}

/** What the kind is called, for the row's icon and its accessible name. */
export const KIND_LABEL: Record<PinnedItem["kind"], string> = {
  file: "File",
  text: "Text",
  skill: "Skill",
  tool: "Tool",
};

/** What the tab says while the files, texts and skills come to more than the warning size (operator, 2026-11-10). */
export function heavyText(totalBytes: number, warningBytes: number): string {
  return (
    `These come to ${sizeText(totalBytes)}, past ${limitText(warningBytes)}. All of it is given to the model again ` +
    "after every compaction, so it takes that much room in every context window. Shorten, merge or remove some if you can."
  );
}

/** What the tab says when a remove was refused: the item has most likely gone already, and the list is read again. */
export const REMOVE_REFUSED = "It could not be removed: it may have gone already. The list has been read again.";

/** What the tab says when a text is longer than one may be. */
export function textTooLongText(textBytes: number): string {
  return `A text is at most ${limitText(textBytes)}. For anything longer, add a file.`;
}

/** What the tab says after an add. */
export function addedStatus(kind: "file" | "text", alreadyPinned: boolean): string {
  if (alreadyPinned) return kind === "file" ? "That file is already in the list." : "That text is already in the list.";
  return "Added. The agent gets it in full at its next turn, and again after every compaction.";
}

/** What the tab says when an update was refused: the item may have gone already, and the list is read again. */
export const UPDATE_REFUSED = "It could not be updated: it may have gone already. The list has been read again.";

/** What the tab says after toggling the pre-compaction reminder on an item. */
export function triggerUpdatedStatus(item: PinnedItem, remindBeforeCompaction: boolean): string {
  return remindBeforeCompaction
    ? `Pre-compaction reminder turned on for ${itemName(item)}.`
    : `Pre-compaction reminder turned off for ${itemName(item)}.`;
}

/**
 * What the tab says after a remove, by what was removed (runtime: pins-service.ts `removedNote`). The system announces
 * no removal (operator, 2026-11-10), so the tab says the agent is not told: the operator tells it when it should know.
 */
export function removedStatus(item: PinnedItem): string {
  const after =
    item.kind === "skill"
      ? "It leaves the agent's prompt from its next turn."
      : item.kind === "tool"
        ? "The agent's next turn no longer has it."
        : "It is not given again; what the agent has already read stays until the next compaction.";
  return `Removed ${itemName(item)}. ${after} The agent is not told.`;
}

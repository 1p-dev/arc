/**
 * "Compact now": what the gateway's `chat.compact` answered and what the tab
 * says about it (private-repo/1p/plans/session-compaction-strategies/
 * sections/05-outside-a-live-turn.md, "Compact now"). It answers once the
 * request is placed, not when the compaction ends, so the tab keeps "compacting"
 * until the chat's compaction ends (`useCompactNow`).
 *
 * - `started` and `joined`: a compaction is under way (this press started it, or
 *   it joined the one that was), shown until it ends.
 * - `joined_turn`: a turn is running, and the compaction waits for its next safe
 *   point.
 * - `compacted`: it was already done by the time of the answer.
 * - `not_compacted`: nothing was compacted; `benign` says nothing needed doing.
 */
export type CompactAnswer =
  | { kind: "running"; waitingForTurn: boolean }
  | { kind: "done" }
  | { kind: "nothing"; benign: boolean }
  | { kind: "failed" };

export function readCompactAnswer(payload: unknown): CompactAnswer {
  if (!payload || typeof payload !== "object") return { kind: "failed" };
  const answer = payload as { status?: unknown; benign?: unknown };
  switch (answer.status) {
    case "started":
    case "joined":
      return { kind: "running", waitingForTurn: false };
    case "joined_turn":
      return { kind: "running", waitingForTurn: true };
    case "compacted":
      return { kind: "done" };
    case "not_compacted":
      return { kind: "nothing", benign: answer.benign === true };
    default:
      return { kind: "failed" };
  }
}

/** What the compaction in progress is doing, for the line under the button. */
export function progressText(phase: "asking" | "running" | "waiting_for_turn"): string {
  switch (phase) {
    case "asking":
      return "Starting the compaction…";
    case "running":
      return "Compacting this chat. This can take a few minutes.";
    case "waiting_for_turn":
      return "A turn is running, so the chat will compact at its next safe point.";
  }
}

export const NOTHING_TO_COMPACT_TEXT = "There was nothing to compact yet.";
export const COMPACT_FAILED_TEXT = "The chat could not be compacted. Try again in a moment.";

/**
 * "Compact now": what the gateway's `chat.compact` answers, what the chat's own
 * compaction events say, and the words for each (private-repo/1p/plans/
 * session-compaction-strategies/sections/05-outside-a-live-turn.md). The answer
 * says only that a request was placed, never how it ends. How it ends comes from
 * the events, one `chat.compaction.start` when an episode latches (whoever asked)
 * and one `chat.compaction.end` for it, which carries `completed` and, when it
 * made nothing, whether that was benign (`compact-progress.ts` folds them).
 *
 * What the answer can be, and what each means here:
 * - `started`, with the episode: this press latched a new compaction.
 * - `joined`, with the episode: a compaction was already under way and the press
 *   joined it.
 * - `joined_turn`: a turn is running, and the compaction is made at its next safe
 *   point. It has no episode yet; its start event says which one it is.
 * - `not_compacted` with the reason `no_session`: the chat has no transcript yet,
 *   so nothing was latched and no event will follow.
 * Anything else, a refusal included, is a failure to place the request.
 */
export type CompactAnswer =
  | { kind: "running"; episodeId: string | null; waitingForTurn: boolean }
  | { kind: "nothing" }
  | { kind: "failed" };

/** The episode named in an answer or an event, or null when it names none. */
function episodeOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function readCompactAnswer(payload: unknown): CompactAnswer {
  if (!payload || typeof payload !== "object") return { kind: "failed" };
  const answer = payload as { status?: unknown; episodeId?: unknown; reason?: unknown };
  switch (answer.status) {
    case "started":
    case "joined":
      return { kind: "running", episodeId: episodeOf(answer.episodeId), waitingForTurn: false };
    case "joined_turn":
      return { kind: "running", episodeId: null, waitingForTurn: true };
    case "not_compacted":
      return answer.reason === "no_session" ? { kind: "nothing" } : { kind: "failed" };
    default:
      return { kind: "failed" };
  }
}

/** A compaction's end, as the `chat.compaction.end` event carries it. */
export type CompactEnd = {
  episodeId: string | null;
  completed: boolean;
  /** Nothing was compacted and nothing was wrong: there was nothing to compact. */
  benign: boolean;
  reason: string | null;
};

/** `payload` of a `chat.compaction.end` event. A payload that does not say it failed reads as completed. */
export function readCompactEnd(payload: Record<string, unknown> | undefined): CompactEnd {
  const reason = typeof payload?.reason === "string" ? payload.reason : null;
  return {
    episodeId: episodeOf(payload?.episodeId),
    completed: payload?.completed !== false,
    benign: payload?.benign === true || reason === "no_session",
    reason,
  };
}

/** `payload` of a `chat.compaction.start` event: the episode that latched, when it says. */
export function readCompactStart(payload: Record<string, unknown> | undefined): string | null {
  return episodeOf(payload?.episodeId);
}

/** What the compaction in progress is doing, for the line under the button. */
export function progressText(phase: "asking" | "running" | "waiting_for_turn"): string {
  switch (phase) {
    case "asking":
      return "Starting the compaction…";
    case "running":
      return "Compacting this chat. This can take a few minutes.";
    case "waiting_for_turn":
      // A turn is running; the request is served at its next safe point, or by a run queued straight after it.
      return "Compacting at the next step.";
  }
}

export const NOTHING_TO_COMPACT_TEXT = "There was nothing to compact yet.";
export const COMPACT_FAILED_TEXT = "The chat could not be compacted. Try again in a moment.";

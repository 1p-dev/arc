import { isNeedlessCompactionSkip } from "@/lib/compaction-needless";

/**
 * "Compact now": what the gateway's `chat.compact` answers, what the chat's own
 * compaction events say, and the words for each (private-repo/1p/plans/
 * session-compaction-strategies/sections/05-outside-a-live-turn.md). The answer
 * says only that a request was placed, never how it ends. How it ends comes from
 * the events, one `chat.compaction.start` when an episode latches (whoever asked)
 * and one `chat.compaction.end` for it, which carries `completed` and, when it
 * made nothing, whether that was benign (`compact-progress.ts` folds them).
 *
 * What the answer can be, and what each means here (checked against
 * runtime/src/agents/compaction-request.ts and gateway/server-methods/chat-compact.ts):
 * - `started`, with the episode: this press latched a new compaction. Its start
 *   event came first or comes next, and one end follows.
 * - `joined`, with the episode: a compaction was already under way and the press
 *   joined it; the episode's own end ends it. The id is an empty string when the
 *   compaction in flight was latched without one, which reads as no episode known.
 * - `joined_turn`: a turn is running, and the compaction is made at its next safe
 *   point or by a run queued straight after the turn. It has no episode here, and
 *   the start that follows names one `chat.compact` never gave (the seam's or the
 *   queued run's), so the tab takes the next start for this chat as its own.
 * - `not_compacted` with the reason `no_session` (and `benign`): the chat has no
 *   transcript yet, so nothing was latched and no event will follow.
 * Anything else, a refusal included, is a failure to place the request. (The
 * method answers `compacted` or an episode's `not_compacted` only after its
 * `started` has answered, so neither can be the answer to read.)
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

/**
 * `payload` of a `chat.compaction.end` event. A payload that does not say it failed reads as completed.
 *
 * Whether nothing needed compacting is the runtime's `benign`, read first whichever way it says. An end that carries none
 * is told by its reason with the one rule the chat's card uses for "Compaction not needed" (`lib/compaction-needless.ts`,
 * a copy of the runtime's `isNeedlessCompactionSkip`): a refusal ending `declined` with one of those reasons used to read as
 * a failure to try again while the thread said it was not needed (roll 35). An end with no reason says nothing of it.
 */
export function readCompactEnd(payload: Record<string, unknown> | undefined): CompactEnd {
  const reason = typeof payload?.reason === "string" ? payload.reason : null;
  return {
    episodeId: episodeOf(payload?.episodeId),
    completed: payload?.completed !== false,
    benign: typeof payload?.benign === "boolean" ? payload.benign : reason !== null && isNeedlessCompactionSkip(reason),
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

/**
 * What a compaction that ended without being made says, by the reason the end gave.
 *
 * The compactor can refuse with the history intact (the end says `declined`), and
 * some refusals no retry changes for this chat on this model. Those are worded
 * here, and the first three as the chat's own card words them
 * (runtime/src/agents/compaction-status.ts, `skippedCompactionStatusText`), so
 * the notice and the card agree. Every other reason gets the plain "try again":
 * a failure (a provider error, `checkpoint invalid`, `failed`, `cancelled`,
 * `interrupted`, `ended_without_outcome`), a refusal that can pass on a retry
 * (`forced cut not atomic`, `marker preparation failed`, `missing active
 * operation id`), and any reason this does not know. The reasons only idle and the
 * trigger produce need no wording, since a press shows nothing for a compaction it
 * did not start. A raw reason is never shown.
 */
const REFUSAL_TEXT: Readonly<Record<string, string>> = {
  base_prompt_exceeds_model_window:
    "This chat cannot be compacted on this model: the fixed part of the prompt (instructions and tools) is already larger than its context window. Start a new chat or pick a model with a bigger window.",
  newest_turn_exceeds_model_window:
    "This chat could not be compacted: the most recent message and its replies are too large to keep whole for this model. Start a new chat, or remove the large attachment or pasted text from the last message.",
  keep_recent_consumed_history:
    "This chat could not be compacted any further: once the recent part is kept, nothing older is left to compact.",
  summary_request_overflow:
    "This chat could not be compacted: the request to summarise it does not fit the model that does the compacting.",
  "no compaction model resolved":
    "Nothing can compact this chat yet: no compaction model is connected. Connect one, then try again.",
  "no API key for the compaction model":
    "Nothing can compact this chat yet: the compaction model has no API key connected. Connect one, then try again.",
  account_pools_unreadable:
    "This chat could not be compacted: its account pools can't be read. If only one project's chats stop, open that project, choose its pools again under Account pools and save.",
};

export function compactFailedText(reason: string | null): string {
  // Own keys only: a reason is the runtime's text, and `constructor` is not a refusal.
  return reason !== null && Object.prototype.hasOwnProperty.call(REFUSAL_TEXT, reason)
    ? REFUSAL_TEXT[reason]
    : COMPACT_FAILED_TEXT;
}

import type { CompactionSummarySetting } from "../config/compaction-settings.js";

// The size a compaction's summary is asked to be, and the room the cut leaves
// for the reply (private-repo/1p/plans/session-compaction-strategies/sections/04-summary-size.md).
// A share is of the whole window, with no base offset. The room is the summary
// and the thinking before it, never more than the model's output limit, and the
// size asked for comes down with the room, so the model is never asked for more
// than it can write in one reply.

/** Room for the thinking a model does before it writes the summary: as much again as the default summary asks for. */
export const SUMMARY_THINKING_ROOM_TOKENS = 10_000; // secret-scan-ok -- token count

/**
 * The most of the window the reply room may take: half. The call that makes
 * the summary sends the base prompt and the history it replaces in the rest,
 * so a room larger than the window leaves the call no space at all and it
 * declines every time, and a room past half leaves less history to summarise
 * than the summary it asks for. Half holds for a model whose output limit is
 * not known as much as for one whose limit is larger than the window allows.
 */
export const SUMMARY_REPLY_ROOM_WINDOW_SHARE = 0.5;

export type CompactionSummarySize = {
  /** The size the compaction instruction asks for: a target, never a limit. */
  targetTokens: number;
  /** The room the cut leaves for the reply: a ballpark for choosing the cut, never a limit on the call. */
  replyRoomTokens: number;
  /** The size the setting comes to on the window, before the output limit. */
  requestedTokens: number;
  /** Whether the model's output limit brought the size down. */
  cappedByOutputLimit: boolean;
};

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}

export function resolveCompactionSummarySize(params: {
  summary: CompactionSummarySetting;
  /** The window the session's model is given for this turn, after any cap the operator has set. */
  contextWindowTokens: number;
  /** The model's output limit, from its row in the catalogue; undefined where it is not known. */
  maxOutputTokens?: number;
}): CompactionSummarySize {
  const requestedTokens =
    "tokens" in params.summary
      ? params.summary.tokens
      : Math.max(1, Math.floor((Math.max(0, params.contextWindowTokens) * params.summary.percent) / 100));
  const outputLimit = positiveInteger(params.maxOutputTokens);
  const windowRoom = Math.max(2, Math.floor(Math.max(0, params.contextWindowTokens) * SUMMARY_REPLY_ROOM_WINDOW_SHARE));
  const byOutputLimit = outputLimit !== undefined && outputLimit <= windowRoom;
  const roomLimit = byOutputLimit ? outputLimit : windowRoom;
  const replyRoomTokens = Math.min(requestedTokens + SUMMARY_THINKING_ROOM_TOKENS, roomLimit); // secret-scan-ok -- token count
  // A reply smaller than the thinking room keeps half of it for the summary.
  const thinkingTokens = Math.min(SUMMARY_THINKING_ROOM_TOKENS, Math.floor(roomLimit / 2)); // secret-scan-ok -- token count
  const targetTokens = Math.max(1, Math.min(requestedTokens, replyRoomTokens - thinkingTokens));
  return {
    targetTokens,
    replyRoomTokens,
    requestedTokens,
    cappedByOutputLimit: byOutputLimit && targetTokens < requestedTokens,
  };
}

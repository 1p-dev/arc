import { isSidekickStreamLimitError } from "./node-process-stream-call.js";
import { SIDEKICK_STREAM_LIMIT } from "./sidekick-process-stream.js";

/** The turn never began and its message is back in the input queue (`agents/session-input/given-back-turn.ts`). */
export const TURN_GIVEN_BACK = "TURN_GIVEN_BACK";

/**
 * The code of an error that ended a run, when a waiter acts on it. A waiter gets the error's text only
 * (`gateway/agent-wait-result.ts`), so a code it should know is named here and travels beside the text: the
 * session-input queue tries an input once more when its computer had no free process stream, and takes one back whose
 * turn never began (`session-input/service.ts`).
 */
export function runErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === TURN_GIVEN_BACK) {
    return TURN_GIVEN_BACK;
  }
  return isSidekickStreamLimitError(error) ? SIDEKICK_STREAM_LIMIT : undefined;
}

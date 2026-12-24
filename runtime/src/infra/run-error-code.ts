import { isSidekickStreamLimitError } from "./node-process-stream-call.js";
import { SIDEKICK_STREAM_LIMIT } from "./sidekick-process-stream.js";

/**
 * The code of an error that ended a run, when a waiter acts on it. A waiter gets the error's text only
 * (`gateway/agent-wait-result.ts`), so a code it should know is named here and travels beside the text: the
 * session-input queue tries an input once more when its computer had no free process stream (`session-input/service.ts`).
 */
export function runErrorCode(error: unknown): string | undefined {
  return isSidekickStreamLimitError(error) ? SIDEKICK_STREAM_LIMIT : undefined;
}

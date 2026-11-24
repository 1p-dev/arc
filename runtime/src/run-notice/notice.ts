/**
 * The turn a finished run owes the session that started it: a typed system
 * turn into that session's own chat, through the durable session-input queue
 * (`deliverSystemSessionInput`), the way a lock's grant reaches its holder
 * (`locks/notice.ts`). The queue starts a turn when the chat is idle and holds
 * it behind a running one, so the result arrives whether the session's turn
 * was cut short, is still going, or ended long ago.
 *
 * The words are the runtime's, built from the checked fields alone
 * (`payload.ts`); nothing the poster sent is passed on as prose. The key is
 * the endpoint's, so a repeat of the one post a URL takes lands once.
 */

import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { RunResult } from "./payload.js";

export const RUN_RESULT_SYSTEM_ENTRY_TYPE = "run-result" as const;

const VERDICT: Record<RunResult["status"], string> = {
  pass: "passed",
  fail: "failed",
  error: "could not run its command",
  stopped: "was stopped before it finished",
};

/** Pure. The facts of the run, as one sentence. */
function facts(result: RunResult): string {
  const parts = [
    result.check ? `${result.check}` : "the command",
    result.runner ? `on ${result.runner}` : undefined,
    result.sha ? `at ${result.sha}` : undefined,
    result.rc !== undefined ? `exit code ${result.rc}` : undefined,
    result.seconds !== undefined ? `${result.seconds} s` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.join(", ");
}

/** Pure. The delivery for one run's result, from the endpoint that took it. */
export function runResultDelivery(params: {
  endpointId: string;
  sessionKey: string;
  result: RunResult;
}): DeliverSessionInputParams {
  const { result } = params;
  const what = result.check ?? "A run";
  const text =
    `A run you started on another machine has reported back: it ${VERDICT[result.status]} (${facts(result)}).` +
    (result.log ? ` Its log: ${result.log}.` : "") +
    (result.task ? ` Task: ${result.task}.` : "") +
    " This came from the run's own one-use report URL, not from a person. Read the log before you rely on it, then carry on with the work that waited for it.";
  return {
    sessionKey: params.sessionKey,
    idempotencyKey: `run-result:${params.endpointId}`,
    input: {
      kind: "system",
      type: RUN_RESULT_SYSTEM_ENTRY_TYPE,
      text,
      data: {
        source: "run-notice",
        endpointId: params.endpointId,
        ...result,
        uiMessage: `Run ${result.status}: ${what}${result.runner ? ` on ${result.runner}` : ""}`,
      },
    },
  };
}

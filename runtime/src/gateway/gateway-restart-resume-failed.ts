/**
 * What the chat records when the turn a boot resumed after a gateway restart
 * fails before it could carry on.
 *
 * The resume is consumed when it is claimed and never retried, so this row is
 * the whole account of it. Recorded as a generic run failure it read as a
 * model fault, with Switch model buttons that cannot help (roll 55 on mai: a
 * coding harness's resume failed because its backend had not registered yet).
 * It is the restart's own entry instead, `gateway-restart` with `resumeFailed`,
 * which the chat draws as the restart that could not resume, with a retry. A
 * failure with a card of its own (a model walk that ran out, a rate limit, a
 * bill) keeps it, except in a coding harness's chat, where switching the model
 * never helps.
 */

import { isAcpSessionKey } from "../routing/session-key.js";
import { RESTART_RESUME_FAILED_NEUTRAL_TEXT } from "../sessions/owner-failure-redaction.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import type { ClassifiedSystemError } from "./system-entry-classify.js";

/** The failed turn's system entry is a restart's resume, and the failure has no card that serves better. */
export function isFailedRestartResume(params: {
  sessionKey: string;
  systemEntry: Pick<InputSystemEntry, "type"> | undefined;
  classified: ClassifiedSystemError;
}): boolean {
  if (params.systemEntry?.type !== "gateway-restart") {
    return false;
  }
  return (
    isAcpSessionKey(params.sessionKey) ||
    (params.classified.type === "api-error" &&
      !params.classified.data.modelFailure &&
      !params.classified.data.startRefused)
  );
}

/** The restart's entry for a resume that failed: its own data, marked, with the failure. */
export function buildRestartResumeFailedEntry(params: {
  systemEntry: Pick<InputSystemEntry, "data">;
  rawError: string;
  resumeRunId: string;
  includeRawErrorInText?: boolean;
}): ClassifiedSystemError {
  const rawError = params.rawError.trim();
  const includeRawErrorInText = params.includeRawErrorInText !== false;
  return {
    type: "gateway-restart",
    severity: "warn",
    text:
      includeRawErrorInText && rawError
        ? `The gateway restarted while this conversation was mid-response, and the automatic resume failed (${rawError}). ` +
          "Nothing has run since the restart. Do not resume the unfinished work on your own: wait for the next " +
          "message, and before acting on it, check the state of anything the interrupted turn may have left part-way."
        : RESTART_RESUME_FAILED_NEUTRAL_TEXT,
    rollupKey: "gateway-restart",
    data: {
      ...params.systemEntry.data,
      resumeFailed: true,
      resumeRunId: params.resumeRunId,
      ...(rawError ? { rawError } : {}),
    },
  };
}

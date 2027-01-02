/**
 * The turn a finished run owes the session that started it: a typed system
 * turn into that session's own chat, through the durable session-input queue
 * (`deliverSystemSessionInput`), with `steerMode: "interrupt"` so the notice
 * joins a running turn (or cuts through an occupied FIFO queue) instead of
 * sitting behind an open turn, and starts or respawns a turn when the session
 * is idle (T-1201).
 *
 * The words are the runtime's, built from the checked fields alone
 * (`payload.ts`); nothing the poster sent is passed on as prose. The key is
 * the endpoint's, so a repeat of the one post a URL takes lands once.
 *
 * A URL that expires with no result delivered tells its session that too
 * (`runNoticeExpiredDelivery`, sent by `expiry-sweep.ts`), so a session that
 * relied on it is not left asleep. It is the same `run-result` type, marked
 * `status: "expired"` in its data, rather than a type of its own: it is the
 * same work-bearing callback (the agent checks the run and carries on, with the
 * chat's tools) and the same one-per-URL contract, only its outcome differs.
 */

import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";
import type { RunResult } from "./payload.js";

export type RunNoticeProvenanceFields = {
  originRecorded?: boolean;
  origin?: MessageOrigin;
  ownerAuthorityWithheld?: true;
  scheduledJobs?: readonly string[];
  scheduledJobMakers?: ScheduledJobMakers;
};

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
    result.check ?? "the command",
    result.runner ? `on ${result.runner}` : undefined,
    result.sha ? `at ${result.sha}` : undefined,
    result.rc !== undefined ? `exit code ${result.rc}` : undefined,
    result.seconds !== undefined ? `${result.seconds} s` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.join(", ");
}

/** Pure. The delivery for one run's result, from the endpoint that took it. */
export function runResultDelivery(
  params: {
    endpointId: string;
    sessionKey: string;
    result: RunResult;
  } & RunNoticeProvenanceFields,
): DeliverSessionInputParams {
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
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: RUN_RESULT_SYSTEM_ENTRY_TYPE,
      ...(params.origin ? { origin: params.origin } : {}),
      ...(params.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      ...(params.scheduledJobs?.length ? { scheduledJobs: [...params.scheduledJobs] } : {}),
      ...(params.scheduledJobMakers ? { scheduledJobMakers: params.scheduledJobMakers } : {}),
      text,
      data: {
        source: "run-notice",
        endpointId: params.endpointId,
        ...(params.originRecorded ? { originRecorded: true } : {}),
        ...(params.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
        ...result,
        uiMessage: `Run ${result.status}: ${what}${result.runner ? ` on ${result.runner}` : ""}`,
      },
    },
  };
}

/**
 * Pure. The delivery that tells a session its URL expired with no result
 * delivered. Keyed apart from the result's own key, once per endpoint. It
 * carries the endpoint id and the expiry only: never the URL or its name,
 * which is the credential.
 */
export function runNoticeExpiredDelivery(
  params: {
    endpointId: string;
    sessionKey: string;
    expiresAt: number;
    /** A post did reach the URL but was refused (a body outside its shape), so nothing was delivered. */
    refusedPost?: boolean;
  } & RunNoticeProvenanceFields,
): DeliverSessionInputParams {
  const at = new Date(params.expiresAt).toISOString();
  const text =
    `The run you got a one-use notice URL for never reported back before that URL expired (at ${at}).` +
    (params.refusedPost ? " A post did reach it, but it was refused, so no result was delivered." : "") +
    " The run may still be going, may have ended without posting, or may never have started." +
    " Check the run yourself (its log on the machine it ran on, such as a runner or the NAS) before you rely on it, and get a new URL with run_notice for any new run you start." +
    " This notice comes from the runtime, not from the run or a person.";
  return {
    sessionKey: params.sessionKey,
    idempotencyKey: `run-result-expired:${params.endpointId}`,
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: RUN_RESULT_SYSTEM_ENTRY_TYPE,
      ...(params.origin ? { origin: params.origin } : {}),
      ...(params.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      ...(params.scheduledJobs?.length ? { scheduledJobs: [...params.scheduledJobs] } : {}),
      ...(params.scheduledJobMakers ? { scheduledJobMakers: params.scheduledJobMakers } : {}),
      text,
      data: {
        source: "run-notice",
        endpointId: params.endpointId,
        ...(params.originRecorded ? { originRecorded: true } : {}),
        ...(params.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
        status: "expired",
        expiresAt: params.expiresAt,
        uiMessage: "Run notice expired: the run never reported back",
      },
    },
  };
}

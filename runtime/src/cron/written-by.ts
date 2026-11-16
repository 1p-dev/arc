/**
 * Who wrote a scheduled job's words: the one record an agent's choice of a
 * model outside routing may count as the operator's instruction for that
 * job's run (canon/agent-model-choice.ts; Frank, 2026-11-14: jobs the operator
 * wrote count as being told).
 *
 * `writtenBy: "operator"` on the job, set by the gateway from the CALLER of
 * `cron.add` and `cron.update`, never from params (the protocol schema has no
 * such field, so a wire value is refused): an operator connection, which is
 * the owner's own dashboard or CLI (`isOperatorCaller`), and never the
 * runtime's backend client that the cron and timer tools, plugins and a coding
 * harness call through. Any edit by another caller clears it.
 *
 * Not `payload.origin`: that says whose turn a run acts as, and the cron tool
 * stamps `operator` on a job an agent made in the operator's own chat
 * (2026-11-13 ruling, a job acts as whoever created it), beside the same
 * `createdBy` a job the operator made carries. Nor is it inferred for a job made
 * before this stamp existed, or kept by a backup restore: such a job counts
 * once the operator saves its message again.
 */

import type { CronJob, CronJobPatch } from "./types.js";

export const CRON_JOB_WRITTEN_BY_OPERATOR = "operator" as const;
export type CronJobWrittenBy = typeof CRON_JOB_WRITTEN_BY_OPERATOR;

/** Pure. The stamp a new job gets: the operator's when their own connection made it, else none. */
export function writtenByOnCreate(operatorCaller: boolean): CronJobWrittenBy | undefined {
  return operatorCaller ? CRON_JOB_WRITTEN_BY_OPERATOR : undefined;
}

/**
 * Pure. What an edit does to the stamp: another caller's edit clears it, the
 * operator's edit that writes the job's message makes it theirs, and the
 * operator's other edits leave it as it was (`keep`).
 */
export function writtenByAfterEdit(params: {
  operatorCaller: boolean;
  patch: CronJobPatch;
}): { set: CronJobWrittenBy } | "clear" | "keep" {
  if (!params.operatorCaller) {
    return "clear";
  }
  const payload = params.patch.payload;
  return payload?.kind === "agentTurn" && typeof payload.message === "string"
    ? { set: CRON_JOB_WRITTEN_BY_OPERATOR }
    : "keep";
}

/**
 * Pure. The job's own words when the operator wrote them, for its run: an
 * `agentTurn` job's message. Only for a job that runs in a session of its own
 * (`isolated`): a job bound to a chat (`session:<key>`) runs under that chat's
 * session id, which another job bound to the same chat shares, so its words
 * held for the run could be read by the other's.
 */
export function operatorWordsOfJob(job: Pick<CronJob, "writtenBy" | "payload" | "sessionTarget">): string | undefined {
  if (
    job.writtenBy !== CRON_JOB_WRITTEN_BY_OPERATOR ||
    job.payload.kind !== "agentTurn" ||
    job.sessionTarget !== "isolated"
  ) {
    return undefined;
  }
  const text = job.payload.message.trim();
  return text ? text : undefined;
}

/**
 * The refusal a deleted job answers a write with.
 *
 * `persistJobRecord` is an `INSERT ... ON CONFLICT(id) DO UPDATE`, so a save
 * from a snapshot taken before a delete does not fail -- it RE-CREATES the job,
 * workspace links and all, from a copy of a row the operator asked to be gone
 * (private-repo/1p/plans/job-stale-events/PLAN.md, "a second hazard found while reading"). The
 * store therefore has to say no, and a resurrection attempt is the platform
 * deliberately refusing rather than a subsystem failing: it is a
 * {@link PlatformRefusalError} carrying a code, not a bare `Error` and
 * certainly not the TypeError a missing row used to produce further down.
 *
 * The code travels on the error so a tool boundary, an RPC or the orchestrator
 * tick can branch on the condition without matching a sentence.
 */

import { PlatformRefusalError } from "../../agents/tools/tool-refusal.js";

/** The one spelling of this refusal; registered in `PLATFORM_REFUSAL_CODES`. */
export const JOB_DELETED_REFUSAL_CODE = "job_deleted";

export class JobDeletedError extends PlatformRefusalError {
  readonly code = JOB_DELETED_REFUSAL_CODE;
  readonly jobId: string;
  readonly deletedAt: string;

  constructor(jobId: string, deletedAt: string) {
    super(
      `Job ${jobId} was deleted at ${deletedAt} and cannot be written again. ` +
        "Drop the stale snapshot; a deleted job is not resumed, closed or re-saved.",
    );
    this.name = "JobDeletedError";
    this.jobId = jobId;
    this.deletedAt = deletedAt;
  }
}

/**
 * Recognise the refusal by SHAPE, not by class identity: the plugin loader
 * evaluates this module a second time in its own graph, so `instanceof` is
 * false for an error the other copy threw (the same reason
 * `isGatewayDrainingError` reads `name`).
 */
export function isJobDeletedError(error: unknown): error is JobDeletedError {
  if (!error || typeof error !== "object") {
    return false;
  }
  return (error as { code?: unknown }).code === JOB_DELETED_REFUSAL_CODE;
}

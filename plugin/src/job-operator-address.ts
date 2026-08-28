// Where the platform talks to the operator about a job.
//
// `createdBySession` is provenance: the chat a job was born in, written once
// and never moved, which is what the audit trail and the job-visibility
// validation rule depend on. It used to double as the address, so a job picked
// up in a newer chat kept asking its questions in the old one -- and an
// operator answering there in good faith, from an objective that had since been
// superseded, stopped work they no longer had the context for (#525).
//
// The address moves; the provenance does not. `operatorSession` records the
// chat that most recently took operator action on the job (resumed it, answered
// its question), and is set only by those tools -- never by the orchestrator's
// own timer resume, which has no operator behind it.

import type { Job } from "openclaw/plugin-sdk/easy-orchestration";

export type JobOperatorAddress = Pick<Job, "operatorSession" | "createdBySession">;

/**
 * The chat to address about this job: whoever last took operator action on it,
 * falling back to the chat that created it.
 */
export function resolveJobOperatorSession(job: JobOperatorAddress): string | undefined {
  const current = job.operatorSession?.trim();
  if (current) {
    return current;
  }
  const origin = job.createdBySession?.trim();
  return origin ? origin : undefined;
}

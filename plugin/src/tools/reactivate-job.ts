import { saveJob } from "../registry.js";
import { clearOperatorAttention } from "../job-safety.js";
import type { Job } from "../types.js";

/**
 * Re-open a non-active job because new work (a follow-up / revision task or a
 * new run) was just added to it. Beyond flipping the status back to `active`,
 * this clears the stale operator-attention flags (a completed job carries
 * needsOperatorAt etc. which would keep it showing "Needs attention") and resets
 * the resume budget so the orchestrator will actually resume the coordinator onto
 * the new work rather than treating it as a cap-exhausted job. No-op if already
 * active.
 */
export async function reactivateJobIfNeeded(job: Job, now = new Date().toISOString()): Promise<void> {
  if (job.status === "active") return;
  job.status = "active";
  job.orchestrator = { ...clearOperatorAttention(job.orchestrator), resumeAttempts: 0 };
  job.updatedAt = now;
  await saveJob(job);
}

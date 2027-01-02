import type { Job } from "../../orchestration/types.js";
import { saveJob } from "../store/jobs.js";
import { clearOperatorAttention, clearTerminalNotifications } from "./safety.js";

/**
 * Re-open a non-active job because new work (a follow-up / revision task or a
 * new run) was just added to it. Beyond flipping the status back to `active`,
 * this clears the stale operator-attention flags (a completed job carries
 * needsOperatorAt etc. which would keep it showing "Needs attention"), clears the
 * terminal-notification stamps so the new lifecycle can announce its own
 * completion, and resets the resume budget so the orchestrator will actually
 * resume the coordinator onto the new work rather than treating it as a
 * cap-exhausted job. No-op if already active.
 */
export async function reactivateJobIfNeeded(job: Job, now = new Date().toISOString()): Promise<void> {
  if (job.status === "active") {
    return;
  }
  job.status = "active";
  job.orchestrator = {
    ...clearTerminalNotifications(clearOperatorAttention(job.orchestrator)),
    resumeAttempts: 0,
  };
  job.updatedAt = now;
  await saveJob(job, { allowReactivate: true });
}

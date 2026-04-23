import { saveJob } from "../registry.js";
import type { Job } from "../types.js";

export async function reactivateJobIfNeeded(job: Job, now = new Date().toISOString()): Promise<void> {
  if (job.status === "active") return;
  job.status = "active";
  job.updatedAt = now;
  await saveJob(job);
}

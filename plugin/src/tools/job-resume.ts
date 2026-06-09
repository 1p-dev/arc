import { randomUUID } from "node:crypto";

import {
  getJob,
  listMessages,
  saveJob,
  saveMessages,
} from "../registry.js";

const JobResumeInput = {
  type: "object",
  required: ["jobId", "reason"],
  properties: {
    jobId: { type: "string" },
    reason: { type: "string", description: "Why the job should resume." },
  },
} as const;

export function createJobResumeTool() {
  return {
    name: "job_resume",
    label: "Resume Job",
    description:
      "Re-arm a parked active job for coordinator resume by clearing bailed-out/needs-operator flags and setting needsResume. " +
      "Does not resume cancelled, completed, or archived jobs.",
    parameters: JobResumeInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, reason } = params as { jobId: string; reason: string };
      const job = await getJob(jobId);
      if (!job) return json({ status: "error", error: "not_found", message: `Job ${jobId} not found.` });
      if (job.status !== "active") {
        return json({
          status: "error",
          error: "invalid_status",
          message: `Job is ${job.status}; only active parked jobs can be resumed. Cancelled jobs need a new run/job.`,
        });
      }

      const now = new Date().toISOString();
      job.orchestrator = {
        ...job.orchestrator,
        needsResume: true,
        needsResumeReason: reason,
        needsResumeSince: now,
        bailedOutAt: undefined,
        operatorAlertedAt: undefined,
        needsOperatorAt: undefined,
        needsOperatorReason: undefined,
      };
      job.updatedAt = now;
      await saveJob(job);

      const messages = await listMessages(jobId);
      messages.push({
        id: randomUUID(),
        jobId,
        fromAgentId: "orchestrator",
        toAgentId: job.team.coordinator.agentId,
        inputNeeded: false,
        subject: `Resume job: ${job.title}`,
        body: `Job "${job.title}" has been re-armed for coordinator resume.\n\nReason: ${reason}`,
        sentAt: now,
        readBy: [],
      });
      await saveMessages(jobId, messages);

      return json({
        status: "ok",
        resumed: true,
        jobId,
        needsResume: true,
        reason,
      });
    },
  };
}

function json(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

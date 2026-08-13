import { randomUUID } from "node:crypto";

import {
  getJob,
  listMessages,
  saveJob,
  saveMessages,
} from "../registry.js";
import { clearTerminalNotifications } from "../job-safety.js";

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
      "Re-arm a parked job for coordinator resume by clearing bailed-out/needs-operator attention flags and setting needsResume. " +
      "Completed jobs can only be resumed when they carry attention flags; cancelled or archived jobs need a new run/job.",
    parameters: JobResumeInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, reason } = params as { jobId: string; reason: string };
      const job = await getJob(jobId);
      if (!job) return json({ status: "error", error: "not_found", message: `Job ${jobId} not found.` });
      const attentionParked = Boolean(job.orchestrator?.bailedOutAt || job.orchestrator?.needsOperatorAt);
      if (job.orchestrator?.pendingReview) {
        return json({
          status: "error",
          error: "pending_review",
          message:
            `Job ${jobId} is awaiting operator input. Use job_provide_input(jobId, answer) to clear pendingReview and resume with the decision.`,
        });
      }
      if (job.status !== "active" && !(job.status === "completed" && attentionParked)) {
        return json({
          status: "error",
          error: "invalid_status",
          message:
            `Job is ${job.status}; only active jobs or completed jobs with attention flags can be resumed. ` +
            `Cancelled or archived jobs need a new run/job.`,
        });
      }

      const now = new Date().toISOString();
      const cleared = {
        bailedOutAt: job.orchestrator?.bailedOutAt ?? null,
        needsOperatorAt: job.orchestrator?.needsOperatorAt ?? null,
        needsOperatorReason: job.orchestrator?.needsOperatorReason ?? null,
        operatorAlertedAt: job.orchestrator?.operatorAlertedAt ?? null,
      };
      job.orchestrator = {
        // A resumed job starts a fresh lifecycle, so the previous terminal
        // state's notification stamps must not suppress the next callback.
        ...clearTerminalNotifications(job.orchestrator),
        needsResume: true,
        needsResumeReason: reason,
        needsResumeSince: now,
        resumeAttempts: 0,
        bailedOutAt: undefined,
        operatorAlertedAt: undefined,
        operatorBubbleAt: undefined,
        needsOperatorAt: undefined,
        needsOperatorReason: undefined,
      };
      job.status = "active";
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
        jobStatus: job.status,
        cleared,
        reason,
      });
    },
  };
}

function json(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

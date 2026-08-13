import { randomUUID } from "node:crypto";

import {
  appendActivity,
  buildActivity,
  getJob,
  listMessages,
  listRuns,
  listTasks,
  saveJob,
  saveMessages,
  saveRuns,
  saveTasks,
} from "../registry.js";
import { listWorkerRuns, markWorkerTerminal } from "../worker-ledger.js";
import {
  queueJobCancellationTurn,
  type JobCancellationTurnResult,
  type SessionInputDeliver,
} from "../job-completion-turn.js";

type SubagentRunFn = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
}) => Promise<{ runId: string }>;

const JobCancelInput = {
  type: "object",
  required: ["jobId", "reason"],
  properties: {
    jobId: { type: "string" },
    reason: { type: "string", description: "Why the job is being cancelled." },
  },
} as const;

export function createJobCancelTool(
  callerSessionKey?: string,
  subagentRun?: SubagentRunFn,
  cancellationDeliver?: SessionInputDeliver,
) {
  return {
    name: "job_cancel",
    label: "Cancel Job",
    description:
      "Cancel an active job, mark active/planned work as cancelled, record cancellation for known workers, " +
      "and send cooperative stop messages. Use this when the operator says stop/cancel everything. " +
      "Do NOT use job_close for cancellation.",
    parameters: JobCancelInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, reason } = params as { jobId: string; reason: string };
      const job = await getJob(jobId);
      if (!job) return json({ status: "error", error: "not_found", message: `Job ${jobId} not found.` });
      if (job.status !== "active") {
        return json({ status: "error", error: "invalid_status", message: `Job is ${job.status}; only active jobs can be cancelled.` });
      }

      const now = new Date().toISOString();
      const runs = await listRuns(jobId);
      const tasks = await listTasks(jobId);
      const activeRunIds = new Set<string>();
      for (const run of runs) {
        if (run.status === "planned" || run.status === "pending" || run.status === "active") {
          run.status = "cancelled";
          run.summary = `Cancelled: ${reason}`;
          activeRunIds.add(run.id);
        }
      }

      const cancelledTaskIds: string[] = [];
      for (const task of tasks) {
        if (task.status === "pending" || task.status === "planning" || task.status === "approved" || task.status === "claimed") {
          task.status = "cancelled";
          task.completedAt = now;
          task.result = `Cancelled: ${reason}`;
          cancelledTaskIds.push(task.id);
        }
      }

      await saveRuns(jobId, runs);
      await saveTasks(jobId, tasks);
      for (const taskId of cancelledTaskIds) {
        await appendActivity(jobId, buildActivity(jobId, taskId, "cancelled", "orchestrator", reason.slice(0, 120), callerSessionKey));
      }

      const workers = listWorkerRuns({ jobId, includeTerminal: false, limit: 500 });
      const stopMessages: Array<{ workerSessionKey: string; runId?: string; error?: string }> = [];
      for (const worker of workers) {
        markWorkerTerminal({
          workerSessionKey: worker.workerSessionKey,
          status: "cancelled",
          error: reason.slice(0, 500),
        });
        if (!subagentRun) continue;
        try {
          const result = await subagentRun({
            sessionKey: worker.workerSessionKey,
            deliver: false,
            idempotencyKey: `job-cancel:${jobId}:${worker.workerSessionKey}:${Date.now()}`,
            message: [
              "[[oc:job-cancelled]]",
              `Job ${jobId} has been cancelled by ${callerSessionKey ?? "unknown session"}.`,
              `Reason: ${reason}`,
              "Stop work now. Do not call task_complete, task_fail, task_drop, or task_log for cancelled tasks.",
            ].join("\n"),
          });
          stopMessages.push({ workerSessionKey: worker.workerSessionKey, runId: result.runId });
        } catch (err) {
          stopMessages.push({ workerSessionKey: worker.workerSessionKey, error: (err as Error)?.message ?? String(err) });
        }
      }

      job.status = "cancelled";
      job.orchestrator = {
        ...job.orchestrator,
        needsResume: false,
        needsResumeReason: undefined,
        needsResumeSince: undefined,
        bailedOutAt: undefined,
        needsOperatorAt: undefined,
        needsOperatorReason: undefined,
        operatorAlertedAt: undefined,
        operatorBubbleAt: undefined,
        pendingReview: undefined,
        cancellationReason: reason,
      };
      job.updatedAt = now;
      await saveJob(job);

      const messages = await listMessages(jobId);
      messages.push({
        id: randomUUID(),
        jobId,
        fromAgentId: "orchestrator",
        toAgentId: "operator",
        inputNeeded: false,
        subject: `Job cancelled: ${job.title}`,
        body: [
          `Job "${job.title}" has been cancelled.`,
          `Reason: ${reason}`,
          `Runs cancelled: ${activeRunIds.size}`,
          `Tasks cancelled: ${cancelledTaskIds.length}`,
          `Worker stop messages sent/requested: ${stopMessages.length}`,
        ].join("\n\n"),
        sentAt: now,
        readBy: [],
      });
      await saveMessages(jobId, messages);

      let cancellationTurn: JobCancellationTurnResult = "skipped";
      if (cancellationDeliver) {
        try {
          cancellationTurn = await queueJobCancellationTurn({
            job,
            reason,
            deliver: cancellationDeliver,
          });
          // "abandoned" must persist too: the stamp is what stops the 30s
          // orchestrator sweep retrying a callback that can never land.
          if (cancellationTurn === "queued" || cancellationTurn === "abandoned") {
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
          }
        } catch {
          // The durable orchestrator sweep retries any cancellation that was
          // not accepted here. Cancelling the job itself must still succeed.
          cancellationTurn = "retry";
        }
      }

      return json({
        status: "ok",
        cancelled: true,
        jobId,
        runsCancelled: activeRunIds.size,
        tasksCancelled: cancelledTaskIds.length,
        workersCancelled: workers.length,
        killConfirmed: false,
        cancellationTurn,
        stopMessages,
      });
    },
  };
}

function json(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

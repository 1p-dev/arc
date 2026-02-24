import { randomUUID } from "crypto";
import { TaskRetryInput } from "../tool-schemas.js";
import { appendActivity, buildActivity, getJob, listMessages, listTasks, saveMessages, saveTasks } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTaskRetryTool(agentId?: string) {
  return {
    name: "task_retry",
    label: "Retry Task",
    description:
      "Reset a failed or stalled task back to pending so it can be claimed again. Sends an escalation message to the coordinator with the failure context. Preserves the plan if one was approved.",
    parameters: TaskRetryInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, reason } = params as {
        taskId: string;
        jobId: string;
        reason?: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      if (task.status === "done") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: "Cannot retry a completed task." }) }],
        };
      }

      const failureResult = task.result;
      const previousAssignee = task.assignedTo;

      const hadApprovedPlan = task.plan && task.planApprovedBy;
      task.status = hadApprovedPlan ? "approved" : "pending";
      task.assignedTo = undefined;
      task.claimedAt = undefined;
      task.completedAt = undefined;
      task.sessionKey = undefined;
      task.result = undefined;

      await saveTasks(jobId, tasks);
      await appendActivity(
        jobId,
        buildActivity(jobId, taskId, "escalated", agentId ?? "operator", reason ?? "Task escalated for re-evaluation"),
      );

      const job = await getJob(jobId);
      if (job) {
        const msg: MailboxMessage = {
          id: randomUUID(),
          jobId,
          fromAgentId: agentId ?? "operator",
          toAgentId: job.team.coordinator.agentId,
          subject: `Escalated: ${task.title}`,
          body: [
            `Task "${task.title}" (${taskId}) has been escalated for re-evaluation.`,
            reason ? `Reason: ${reason}` : "",
            failureResult ? `Previous result: ${failureResult}` : "",
            previousAssignee ? `Previously assigned to: ${previousAssignee}` : "",
            `The task is now ${task.status} and ready to be re-assigned.`,
          ].filter(Boolean).join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [],
        };

        const messages = await listMessages(jobId);
        messages.push(msg);
        await saveMessages(jobId, messages);
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ retried: true, taskId, newStatus: task.status }) }],
      };
    },
  };
}

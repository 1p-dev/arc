import { randomUUID } from "crypto";
import { TaskRetryInput } from "../tool-schemas.js";
import { listTasks, saveTasks, appendActivity, buildActivity, getTeam, listMessages, saveMessages } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTaskRetryTool(agentId?: string) {
  return {
    name: "task_retry",
    label: "Retry Task",
    description:
      "Reset a failed or stalled task back to pending so it can be claimed again. Sends an escalation message to the coordinator with the failure context. Preserves the plan if one was approved.",
    parameters: TaskRetryInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, reason } = params as {
        taskId: string;
        teamId: string;
        reason?: string;
      };

      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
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

      // Capture failure context before resetting
      const failureResult = task.result;
      const previousAssignee = task.assignedTo;

      // Preserve approved plan -- reset to "approved" so it can be claimed directly
      const hadApprovedPlan = task.plan && task.planApprovedBy;
      task.status = hadApprovedPlan ? "approved" : "pending";
      task.assignedTo = undefined;
      task.claimedAt = undefined;
      task.completedAt = undefined;
      task.sessionKey = undefined;
      task.result = undefined;

      await saveTasks(teamId, tasks);
      await appendActivity(
        teamId,
        buildActivity(teamId, taskId, "escalated", agentId ?? "operator", reason ?? "Task escalated for re-evaluation"),
      );

      // Send escalation message to coordinator
      const team = await getTeam(teamId);
      if (team) {
        const msg: MailboxMessage = {
          id: randomUUID(),
          teamId,
          fromAgentId: agentId ?? "operator",
          toAgentId: team.coordinator.agentId,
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
        const msgs = await listMessages(teamId);
        msgs.push(msg);
        await saveMessages(teamId, msgs);
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ retried: true, taskId, newStatus: task.status }) }],
      };
    },
  };
}

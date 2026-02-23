import { TaskRetryInput } from "../tool-schemas.js";
import { listTasks, saveTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskRetryTool(agentId?: string) {
  return {
    name: "task_retry",
    label: "Retry Task",
    description:
      "Reset a failed or stalled task back to pending so it can be claimed again. Clears the assignment, session link, and completion data. Preserves the plan if one was approved.",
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
        buildActivity(teamId, taskId, "retried", agentId ?? "operator", reason ?? "Task retried"),
      );

      return {
        content: [{ type: "text", text: JSON.stringify({ retried: true, taskId, newStatus: task.status }) }],
      };
    },
  };
}

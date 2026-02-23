import { TaskFailInput } from "../tool-schemas.js";
import { listTasks, saveTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskFailTool() {
  return {
    name: "task_fail",
    label: "Fail Task",
    description: "Mark a task as failed with a reason.",
    parameters: TaskFailInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, reason } = params as {
        taskId: string;
        teamId: string;
        reason: string;
      };

      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      task.status = "failed";
      task.completedAt = new Date().toISOString();
      task.result = reason;
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "failed", task.assignedTo ?? "unknown", reason.slice(0, 120)));

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}

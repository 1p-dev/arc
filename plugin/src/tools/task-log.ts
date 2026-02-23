import { TaskLogInput } from "../tool-schemas.js";
import { listTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskLogTool(agentId?: string) {
  return {
    name: "task_log",
    label: "Log Task Activity",
    description:
      "Add a custom log entry to a task's activity timeline. Use for significant events: decisions made, blockers hit, approaches taken.",
    parameters: TaskLogInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, message } = params as {
        taskId: string;
        teamId: string;
        message: string;
      };

      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      await appendActivity(teamId, buildActivity(teamId, taskId, "log", agentId ?? "unknown", message));

      return {
        content: [{ type: "text", text: JSON.stringify({ logged: true, taskId }) }],
      };
    },
  };
}

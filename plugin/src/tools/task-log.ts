import { TaskLogInput } from "../tool-schemas.js";
import { listTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskLogTool(agentId?: string) {
  return {
    name: "task_log",
    label: "Log Task Activity",
    description: "Add a log entry to a task's activity timeline.",
    parameters: TaskLogInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, message } = params as {
        taskId: string;
        jobId: string;
        message: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      await appendActivity(jobId, buildActivity(jobId, taskId, "log", agentId ?? "unknown", message));

      return {
        content: [{ type: "text", text: JSON.stringify({ logged: true, taskId }) }],
      };
    },
  };
}


import { TaskCompleteInput } from "../tool-schemas.js";
import { listTasks, saveTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskCompleteTool() {
  return {
    name: "task_complete",
    label: "Complete Task",
    description:
      "Mark a claimed task as done. Returns the updated task and a list of tasks that are now unblocked.",
    parameters: TaskCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, result } = params as {
        taskId: string;
        teamId: string;
        result: string;
      };

      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      if (task.status !== "claimed") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is "${task.status}"; only claimed tasks can be completed.` }) }],
        };
      }

      task.status = "done";
      task.completedAt = new Date().toISOString();
      task.result = result;
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "completed", task.assignedTo ?? "unknown", result.slice(0, 120)));

      // Find newly unblocked tasks
      const unblocked = tasks.filter(
        (t) =>
          t.status === "pending" &&
          t.dependsOn.length > 0 &&
          t.dependsOn.every((depId) => {
            const dep = tasks.find((d) => d.id === depId);
            return dep?.status === "done";
          })
      );

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            completed: task,
            unblocked: unblocked.map((t) => ({ id: t.id, title: t.title })),
          }, null, 2),
        }],
      };
    },
  };
}

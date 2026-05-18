import { TaskCompleteInput } from "../tool-schemas.js";
import { getJob, listRuns, listTasks, saveJob, saveTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskCompleteTool() {
  return {
    name: "task_complete",
    label: "Complete Task",
    description:
      "Mark a claimed task as done. Returns the updated task and a list of tasks that are now unblocked.",
    parameters: TaskCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, result } = params as {
        taskId: string;
        jobId: string;
        result: string;
      };

      const tasks = await listTasks(jobId);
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
      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "completed", task.assignedTo ?? "unknown", result.slice(0, 120)));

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

      // Auto-complete job when all tasks are terminal and no runs remain active.
      // "dropped" counts as terminal here -- a coordinator-superseded task
      // shouldn't block the job from closing if every other task is done.
      const allTasksTerminal = tasks.length > 0 && tasks.every((t) => t.status === "done" || t.status === "failed" || t.status === "dropped");
      if (allTasksTerminal) {
        const runs = await listRuns(jobId);
        const allRunsTerminal = runs.length === 0 || runs.every((r) => r.status === "done" || r.status === "failed");
        if (allRunsTerminal) {
          const job = await getJob(jobId);
          if (job && job.status === "active") {
            job.status = "completed";
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
          }
        }
      }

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


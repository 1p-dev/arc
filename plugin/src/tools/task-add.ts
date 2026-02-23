import { randomUUID } from "crypto";
import { TaskAddInput } from "../tool-schemas.js";
import { getTeam, listTasks, saveTasks, appendActivity, buildActivity } from "../registry.js";
import type { Task } from "../types.js";

export function createTaskAddTool(agentId?: string) {
  return {
    name: "task_add",
    label: "Add Task",
    description:
      "Add a task to a team's task list. Optionally specify dependency task IDs that must complete first.",
    parameters: TaskAddInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        teamId: string;
        title: string;
        description: string;
        dependsOn?: string[];
      };

      const team = await getTeam(input.teamId);
      if (!team) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Team ${input.teamId} not found.` }) }],
        };
      }

      const tasks = await listTasks(input.teamId);

      if (input.dependsOn?.length) {
        const taskIds = new Set(tasks.map((t) => t.id));
        const missing = input.dependsOn.filter((id) => !taskIds.has(id));
        if (missing.length) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "invalid_dependency", message: `Unknown task IDs in dependsOn: ${missing.join(", ")}` }) }],
          };
        }
      }

      const task: Task = {
        id: randomUUID(),
        teamId: input.teamId,
        title: input.title,
        description: input.description,
        status: "pending",
        dependsOn: input.dependsOn ?? [],
        createdBy: agentId ?? "unknown",
        createdAt: new Date().toISOString(),
      };

      tasks.push(task);
      await saveTasks(input.teamId, tasks);
      await appendActivity(input.teamId, buildActivity(input.teamId, task.id, "created", agentId ?? "unknown", task.title));

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}

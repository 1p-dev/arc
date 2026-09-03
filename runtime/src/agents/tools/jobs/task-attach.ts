import { randomUUID } from "crypto";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import type { TaskArtifact, TaskArtifactKind } from "../../../orchestration/types.js";
import { TaskAttachInput } from "../registry/tool-schemas.js";

export function createTaskAttachTool(agentId?: string) {
  return {
    name: "task_attach",
    label: "Attach Artifact",
    description: "Attach a structured output to a task (file diff, test result, generated file, reference, or text).",
    parameters: TaskAttachInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, kind, title, content, mimeType } = params as {
        taskId: string;
        jobId: string;
        kind: string;
        title: string;
        content: string;
        mimeType?: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) },
          ],
        };
      }

      const artifact: TaskArtifact = {
        id: randomUUID(),
        kind: kind as TaskArtifactKind,
        title,
        content,
        mimeType,
        createdAt: new Date().toISOString(),
        createdBy: agentId ?? "unknown",
      };

      task.artifacts = task.artifacts ?? [];
      task.artifacts.push(artifact);
      await updateTaskFields(jobId, taskId, { artifacts: task.artifacts });

      return {
        content: [{ type: "text", text: JSON.stringify({ attached: true, artifactId: artifact.id, taskId }) }],
      };
    },
  };
}

import { randomUUID } from "crypto";
import { TaskAddInput } from "../tool-schemas.js";
import { appendActivity, buildActivity, getJob, listRuns, listTasks, saveJob, saveRuns, saveTasks } from "../registry.js";
import type { Run, Task } from "../types.js";

function fallbackRunInstruction(jobTitle: string): string {
  return `Legacy run for ${jobTitle}`;
}

export function createTaskAddTool(agentId?: string) {
  return {
    name: "task_add",
    label: "Add Task",
    description:
      "Add a task to a job run. Optionally specify dependency task IDs that must complete first.",
    parameters: TaskAddInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        runId?: string;
        title: string;
        description: string;
        dependsOn?: string[];
        workspaceIndexes?: number[];
      };

      const job = await getJob(input.jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${input.jobId} not found.` }) }],
        };
      }

      const tasks = await listTasks(input.jobId);
      if (input.dependsOn?.length) {
        const taskIds = new Set(tasks.map((task) => task.id));
        const missing = input.dependsOn.filter((id) => !taskIds.has(id));
        if (missing.length) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "invalid_dependency", message: `Unknown task IDs in dependsOn: ${missing.join(", ")}` }) }],
          };
        }
      }

      if (input.workspaceIndexes?.length) {
        const invalid = input.workspaceIndexes.filter(
          (index) => !Number.isInteger(index) || index < 0 || index >= job.workspaces.length,
        );
        if (invalid.length) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "invalid_workspace_index", message: `Invalid workspace index values: ${invalid.join(", ")}` }) }],
          };
        }
      }

      const runs = await listRuns(input.jobId);
      let run: Run | undefined;

      if (input.runId) {
        run = runs.find((candidate) => candidate.id === input.runId);
        if (!run) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "run_not_found", message: `Run ${input.runId} not found for job ${input.jobId}.` }) }],
          };
        }
      }

      if (!run) {
        const orderedExistingRuns = job.runs
          .map((runId) => runs.find((candidate) => candidate.id === runId))
          .filter((candidate): candidate is Run => Boolean(candidate));

        run = orderedExistingRuns[orderedExistingRuns.length - 1] ?? runs[runs.length - 1];
      }

      if (!run) {
        const now = new Date().toISOString();
        run = {
          id: randomUUID(),
          jobId: input.jobId,
          instruction: fallbackRunInstruction(job.title),
          createdAt: now,
          status: "active",
          tasks: [],
          dependsOn: [],
          plan: undefined,
          summary: undefined,
          order: runs.length,
          coordinatorSessionKey: undefined,
        };
        runs.push(run);
        job.runs.push(run.id);
        job.updatedAt = now;
        await saveRuns(input.jobId, runs);
        await saveJob(job);
      }

      if (run.status === "planned" || run.status === "pending") {
        run.status = "active";
      }

      const task: Task = {
        id: randomUUID(),
        jobId: input.jobId,
        runId: run.id,
        title: input.title,
        description: input.description,
        status: "pending",
        dependsOn: input.dependsOn ?? [],
        createdBy: agentId ?? "unknown",
        createdAt: new Date().toISOString(),
        workspaceIndexes: input.workspaceIndexes?.length ? input.workspaceIndexes : [0],
      };

      tasks.push(task);
      await saveTasks(input.jobId, tasks);

      run.tasks.push(task.id);
      await saveRuns(input.jobId, runs);

      await appendActivity(input.jobId, buildActivity(input.jobId, task.id, "created", agentId ?? "unknown", task.title));

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}

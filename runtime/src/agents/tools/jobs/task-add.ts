import { randomUUID } from "crypto";
import { reactivateJobIfNeeded } from "../../../jobs/model/reactivate.js";
import { authoriseRunMutation, refusedContent } from "../../../jobs/model/task-authorise.js";
import { withJobLock } from "../../../jobs/orchestrator/job-mutex.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { listRuns, insertRun, updateRun, appendJobRunId } from "../../../jobs/store/runs.js";
import { listTasks, insertTask } from "../../../jobs/store/tasks.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type { Run, Task } from "../../../orchestration/types.js";
import { TaskAddInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-add");

function fallbackRunInstruction(jobTitle: string): string {
  return `Legacy run for ${jobTitle}`;
}

export function createTaskAddTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_add",
    label: "Add Task",
    description: "Add a task to a job run. Optionally specify dependency task IDs that must complete first.",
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
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${input.jobId} not found.` }) },
          ],
        };
      }

      // Lock: may create a fallback run + updates run task list
      const result = await withJobLock(input.jobId, async () => {
        const tasks = await listTasks(input.jobId);
        if (input.dependsOn?.length) {
          const taskIds = new Set(tasks.map((task) => task.id));
          const missing = input.dependsOn.filter((id) => !taskIds.has(id));
          if (missing.length) {
            return {
              error: { error: "invalid_dependency", message: `Unknown task IDs in dependsOn: ${missing.join(", ")}` },
            } as const;
          }
        }

        if (input.workspaceIndexes?.length) {
          const invalid = input.workspaceIndexes.filter(
            (index) => !Number.isInteger(index) || index < 0 || index >= job.workspaces.length,
          );
          if (invalid.length) {
            return {
              error: {
                error: "invalid_workspace_index",
                message: `Invalid workspace index values: ${invalid.join(", ")}`,
              },
            } as const;
          }
        }

        const runs = await listRuns(input.jobId);
        let run: Run | undefined;

        if (input.runId) {
          run = runs.find((candidate) => candidate.id === input.runId);
          if (!run) {
            return {
              error: { error: "run_not_found", message: `Run ${input.runId} not found for job ${input.jobId}.` },
            } as const;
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
          await insertRun(run);
          await appendJobRunId(input.jobId, run.id);
        }

        const auth = await authoriseRunMutation(input.jobId, run.id, ctxSessionKey);
        if (!auth.ok) {
          log.warn(
            { evt: "task-mutation-refused", tool: "task_add", job: input.jobId, run: run.id, session: ctxSessionKey },
            auth.reason ?? "cross-lane mutation",
          );
          return { authRefused: auth } as const;
        }

        // Re-open the run for a follow-up / revision task so the job continues in
        // the SAME run instead of forcing a new one. Any non-active, non-cancelled
        // run (planned / pending / done / failed) goes back to active; the
        // orchestrator then resumes the coordinator onto the new task. "cancelled"
        // stays dead (the operator explicitly killed it); "active" is a no-op.
        if (run.status !== "active" && run.status !== "cancelled") {
          await updateRun(run.id, { status: "active" });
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

        // Insert just this new row. The old `tasks.push(task); saveTasks(...)`
        // rewrote the WHOLE array (DELETE all + reinsert), so a task_add racing
        // a worker's concurrent claim could reinsert a stale snapshot and revert
        // that claim (job 005b8509). A single INSERT cannot clobber siblings.
        await insertTask(input.jobId, task);
        await reactivateJobIfNeeded(job, task.createdAt);

        const newTasks = [...run.tasks, task.id];
        await updateRun(run.id, { tasks: newTasks });

        await appendActivity(
          input.jobId,
          buildActivity(input.jobId, task.id, "created", agentId ?? "unknown", task.title),
        );

        return { task } as const;
      });

      if ("authRefused" in result && result.authRefused) {
        return refusedContent(result.authRefused);
      }
      if ("error" in result) {
        return {
          content: [{ type: "text", text: JSON.stringify(result.error) }],
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result.task, null, 2) }],
      };
    },
  };
}

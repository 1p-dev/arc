import { randomUUID } from "crypto";
import { reactivateJobIfNeeded } from "../../../jobs/model/reactivate.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { listRuns, insertRun, appendJobRunId } from "../../../jobs/store/runs.js";
import type { Run } from "../../../orchestration/types.js";
import { RunCreateInput } from "../registry/tool-schemas.js";

export function createRunCreateTool() {
  return {
    name: "run_create",
    label: "Create Planned Run",
    description: "Create a planned run for a job without starting execution. Use run_start to begin the run later.",
    parameters: RunCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, instruction, dependsOn, plan, order } = params as {
        jobId: string;
        instruction: string;
        dependsOn?: string[];
        plan?: string;
        order?: number;
      };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      const runs = await listRuns(jobId);
      const existingRunIds = new Set(runs.map((run) => run.id));
      const requestedDeps = dependsOn ?? [];
      const invalidDeps = requestedDeps.filter((runId) => !existingRunIds.has(runId));
      if (invalidDeps.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "invalid_dependencies",
                message: `Unknown run IDs in dependsOn: ${invalidDeps.join(", ")}`,
              }),
            },
          ],
        };
      }

      const runOrder =
        typeof order === "number" && Number.isFinite(order)
          ? order
          : runs.reduce((max, run) => Math.max(max, run.order ?? 0), -1) + 1;

      const run: Run = {
        id: randomUUID(),
        jobId,
        instruction,
        createdAt: new Date().toISOString(),
        status: "planned",
        tasks: [],
        dependsOn: requestedDeps,
        plan,
        summary: undefined,
        order: runOrder,
        coordinatorSessionKey: undefined,
      };

      // Atomic: INSERT the single row + append run ID to job.
      // No read-modify-write -- safe under concurrent calls.
      await insertRun(run);
      await appendJobRunId(jobId, run.id);
      await reactivateJobIfNeeded(job, run.createdAt);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                runId: run.id,
                status: run.status,
                instruction: run.instruction,
                dependsOn: run.dependsOn,
                order: run.order,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}

import { randomUUID } from "crypto";
import { RunStartInput, COORDINATOR_AGENT_ID } from "../tool-schemas.js";
import { getJob, listRuns, saveJob, updateRun, saveTasks, listTasks, appendActivity, buildActivity, appendJobRunId } from "../registry.js";
import { withJobLock } from "../job-mutex.js";
import type { Run, Task } from "../types.js";

const MIN_SPAWN_DEPTH = 2;

function coordinationSessionKey(coordinatorId: string, jobId: string, runId: string): string {
  return `agent:${coordinatorId}:subagent:job-${jobId}-${runId}`;
}

export function createRunStartTool(maxSpawnDepth?: number) {
  return {
    name: "run_start",
    label: "Start Run",
    description:
      "Start a planned or pending run. Returns the coordinator prompt for sessions_spawn.",
    parameters: RunStartInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, runId, strategy: rawStrategy } = params as {
        jobId: string;
        runId: string;
        strategy?: string;
      };
      const strategy = rawStrategy ?? "captain";

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      if (maxSpawnDepth !== undefined && maxSpawnDepth < MIN_SPAWN_DEPTH) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "config_required",
              message: `Run delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}).`,
            }),
          }],
        };
      }

      // Lock: validates deps + updates run + creates task -- read-modify-write
      const result = await withJobLock(jobId, async () => {
        const runs = await listRuns(jobId);
        const run = runs.find((candidate) => candidate.id === runId);
        if (!run) {
          return {
            error: { error: "not_found", message: `Run ${runId} not found.` },
          } as const;
        }

        if (run.status === "done" || run.status === "failed") {
          return {
            error: {
              error: "invalid_status",
              message: `Run ${runId} is ${run.status} and cannot be started.`,
            },
          } as const;
        }

        const runsById = new Map<string, Run>(runs.map((candidate) => [candidate.id, candidate]));
        const missingDeps = run.dependsOn.filter((depId) => !runsById.has(depId));
        if (missingDeps.length > 0) {
          return {
            error: {
              error: "invalid_dependencies",
              message: `Run ${runId} depends on unknown runs: ${missingDeps.join(", ")}`,
            },
          } as const;
        }

        const unresolvedDeps = run.dependsOn.filter((depId) => runsById.get(depId)?.status !== "done");
        if (unresolvedDeps.length > 0) {
          return {
            error: {
              error: "dependencies_blocked",
              message: `Run ${runId} is blocked by incomplete dependencies.`,
              waitingOn: unresolvedDeps,
            },
          } as const;
        }

        const sessionKey = coordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);

        // Pre-create the Setup & Plan task so it's immediately visible
        const now = new Date().toISOString();
        const existingTasks = await listTasks(jobId);
        const hasSetupTask = existingTasks.some((t) => t.runId === run.id && t.title === "Setup & Plan");
        const newTaskIds = [...run.tasks];

        if (!hasSetupTask) {
          const setupTask: Task = {
            id: randomUUID(),
            jobId,
            runId: run.id,
            title: "Setup & Plan",
            description: "Analyse the job objective, explore the workspace, and produce a phased plan in plan.md at the job's basePath (e.g. jobs/<YYYY>/<Month>/<job-slug>/plan.md). NEVER write plan.md at the workspace root -- that file is shared across jobs and would leak into unrelated coordinators' prompts.",
            status: "pending",
            dependsOn: [],
            createdBy: COORDINATOR_AGENT_ID,
            createdAt: now,
            workspaceIndexes: [0],
          };
          newTaskIds.push(setupTask.id);
          existingTasks.push(setupTask);
          await saveTasks(jobId, existingTasks);
          await appendActivity(jobId, buildActivity(jobId, setupTask.id, "created", COORDINATOR_AGENT_ID, setupTask.title));
        }

        // Atomic update -- no delete-all/re-insert
        await updateRun(run.id, {
          status: "active",
          coordinatorSessionKey: sessionKey,
          tasks: newTaskIds,
        });

        // Reactivate the job if it was completed/archived
        if (job.status !== "active") {
          job.status = "active";
          job.updatedAt = now;
          await saveJob(job);
        }
        await appendJobRunId(jobId, run.id);

        return { run, sessionKey } as const;
      });

      if ("error" in result) {
        return {
          content: [{ type: "text", text: JSON.stringify(result.error) }],
        };
      }

      const { run, sessionKey } = result;

      // The full coordinator protocol is injected server-side via the
      // before_prompt_build hook (appendSystemContext), so we only pass
      // the essentials here to keep the spawn call small.
      const suggestedTask = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${jobId}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy}`,
        `Instruction: ${run.instruction}`,
      ].join("\n");

      // Coordinator benefits from extended thinking for orchestration decisions.
      const suggestedThinking = "medium";

      const summary = [
        `Run ${run.id} ready for job "${job.title}" (${job.id}).`,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  sessionKey: "${sessionKey}"`,
        `  task: <the suggestedTask value below>`,
        `  thinking: "${suggestedThinking}"`,
        `  label: "${job.title}"`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, mode: "run", suggestedTask, suggestedThinking, sessionKey }) },
        ],
      };
    },
  };
}

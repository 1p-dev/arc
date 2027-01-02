import { makeCoordinationSessionKey } from "../../../jobs/model/coordination-context.js";
import { withJobLock } from "../../../jobs/orchestrator/job-mutex.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listRuns, updateRun, appendJobRunId } from "../../../jobs/store/runs.js";
import type { Run } from "../../../orchestration/types.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import { RunStartInput } from "../registry/tool-schemas.js";
import { teammateNextStepLines, teammateNextTool } from "./job-run.js";

const MIN_SPAWN_DEPTH = 2;

export function createRunStartTool(maxSpawnDepth?: number, callerContext: WorkspaceCallerContext = {}) {
  return {
    name: "run_start",
    label: "Start Run",
    description:
      "Start a planned or pending run. Returns the coordinator prompt, and the chat's title and description (the job's own), for teammate(action=start).",
    parameters: RunStartInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        jobId,
        runId,
        strategy: rawStrategy,
      } = params as {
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
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "config_required",
                message: `Run delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}).`,
              }),
            },
          ],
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

        if (run.status === "done" || run.status === "failed" || run.status === "cancelled") {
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

        const sessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);
        const now = new Date().toISOString();

        // Don't pre-create a Setup & Plan task. The coordinator decides
        // on wake whether this job needs a planning phase. See companion
        // change in job_create.ts and the job-coordinator skill's
        // triviality gate (Step 0.5).
        const newTaskIds = [...run.tasks];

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
          await saveJob(job, { allowReactivate: true });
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

      // Only `teammate` starts a chat: named when the caller holds it, else the
      // caller is told to hand the start on (`teammateNextTool`, job-run.ts).
      const nextTool = teammateNextTool("start", callerContext);
      const summary = [
        `Run ${run.id} ready for job "${job.title}" (${job.id}).`,
        "",
        ...teammateNextStepLines("start", job.team.coordinator.agentId, sessionKey, nextTool),
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          {
            type: "text",
            text: JSON.stringify({
              coordinatorAgentId: job.team.coordinator.agentId,
              runId: run.id,
              coordinationSessionKey: sessionKey,
              suggestedTask,
              // The chat's name and description are the job's own, not the
              // task's first line (see StartJobCoordinator).
              suggestedTitle: job.title,
              ...(job.shortDescription ? { suggestedDescription: job.shortDescription } : {}),
              suggestedThinking,
              sessionKey,
              ...(nextTool ? { nextTool } : {}),
              nextAction: "start",
            }),
          },
        ],
      };
    },
  };
}

import { randomUUID } from "crypto";
import { JobRunInput } from "../tool-schemas.js";
import { getJob, listRuns, insertRun, updateRun, appendJobRunId } from "../registry.js";
import { withJobLock } from "../job-mutex.js";
import type { Run } from "../types.js";
import { reactivateJobIfNeeded } from "./reactivate-job.js";

const MIN_SPAWN_DEPTH = 2;

export function createJobRunTool(maxSpawnDepth?: number) {
  return {
    name: "job_run",
    label: "Run Job",
    description:
      "Create a run for a job and return a coordinator prompt to pass to sessions_spawn.",
    parameters: JobRunInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, task, strategy: rawStrategy } = params as {
        jobId: string;
        task: string;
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
              message: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). Without this, the coordinator cannot spawn sub-agents and tasks will not be delegated. Set it in ~/.openclaw/openclaw.json and restart the gateway.`,
            }),
          }],
        };
      }

      // Lock: dedup check + create/reuse is a read-modify-write cycle
      const { run, sessionKey, reused } = await withJobLock(jobId, async () => {
        const runs = await listRuns(jobId);

        // Single-active-run guard: for pipeline-style jobs the common mistake
        // is the parent agent spawning a second run while the first is still
        // coordinating. That duplicates every downstream task and burns
        // tokens. Reuse any non-terminal run regardless of instruction text
        // unless the job explicitly opted in to concurrent runs.
        // (See engram: customer V3 postmortem, 2026-04-19.)
        const allowConcurrent = job.team.config?.allowConcurrentRuns === true;
        const activeRun = allowConcurrent
          ? undefined
          : runs.find((r) => r.status === "active" || r.status === "planned" || r.status === "pending");

        // Narrow dedup fallback: identical instruction within 60s (double-click).
        const recent =
          activeRun ??
          runs.find(
            (r) =>
              r.instruction === task &&
              Date.now() - new Date(r.createdAt).getTime() < 60_000,
          );

        let run: Run;
        let reused = false;
        if (recent) {
          run = recent;
          reused = true;
          const sk = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${run.id}`;
          const needsUpdate =
            run.status === "planned" || run.status === "pending" || run.coordinatorSessionKey !== sk;
          if (needsUpdate) {
            await updateRun(run.id, {
              status: "active",
              coordinatorSessionKey: sk,
            });
            run.status = "active";
            run.coordinatorSessionKey = sk;
          }
        } else {
          run = {
            id: randomUUID(),
            jobId,
            instruction: task,
            createdAt: new Date().toISOString(),
            status: "active",
            tasks: [],
            dependsOn: [],
            plan: undefined,
            summary: undefined,
            order: runs.length,
            coordinatorSessionKey: undefined,
          };

          const sk = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${run.id}`;
          run.coordinatorSessionKey = sk;

          await insertRun(run);
          await appendJobRunId(jobId, run.id);
        }

        await reactivateJobIfNeeded(job, new Date().toISOString());

        const sessionKey = run.coordinatorSessionKey!;
        return { run, sessionKey, reused };
      });

      // Build a short task for sessions_spawn. The coordinator's full protocol
      // and job context are injected server-side via the before_prompt_build
      // hook (appendSystemContext), so we only need to pass the essentials.
      const suggestedTask = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${jobId}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy}`,
        `Instruction: ${task}`,
      ].join("\n");

      // Label includes run id so re-spawn attempts after a coordinator goes silent
      // don't collide with the original session's label. sessions.patch rejects
      // duplicate labels with "label already in use", and the resulting retry
      // storm has melted down tenants (see engram 2026-04-02 and 2026-04-19).
      const label = `${job.title} — ${run.id.slice(0, 8)}`;

      const headline = reused
        ? `Run ${run.id} is already active for job "${job.title}" (${jobId}); reusing it instead of starting a duplicate.`
        : `Run ${run.id} started for job "${job.title}" (${jobId}).`;

      const summary = [
        headline,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  sessionKey: "${sessionKey}"`,
        `  task: <the suggestedTask value below>`,
        `  label: "${label}"`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, mode: "run", suggestedTask, sessionKey, reused }) },
        ],
      };
    },
  };
}

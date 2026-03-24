import { randomUUID } from "crypto";
import { JobRunInput } from "../tool-schemas.js";
import { getJob, listRuns, saveJob, saveRuns } from "../registry.js";
import type { Run } from "../types.js";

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

      const now = new Date().toISOString();
      const runs = await listRuns(jobId);

      // Dedup: if a run with the same instruction was created in the last 60s, reuse it
      const recent = runs.find(
        (r) =>
          r.instruction === task &&
          Date.now() - new Date(r.createdAt).getTime() < 60_000,
      );

      let run: Run;
      let runsChanged = false;
      let jobChanged = false;
      if (recent) {
        run = recent;
        if (run.status === "planned" || run.status === "pending") {
          run.status = "active";
          runsChanged = true;
        }
      } else {
        run = {
          id: randomUUID(),
          jobId,
          instruction: task,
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
        runsChanged = true;

        job.runs.push(run.id);
        job.updatedAt = now;
        jobChanged = true;
      }

      const sessionKey = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${run.id}`;
      if (run.coordinatorSessionKey !== sessionKey) {
        run.coordinatorSessionKey = sessionKey;
        runsChanged = true;
      }
      try {
        if (runsChanged) {
          await saveRuns(jobId, runs);
        }
        if (jobChanged) {
          await saveJob(job);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[job_run] save failed for job ${jobId}:`, msg);
        console.error(`[job_run] run keys:`, Object.entries(run).map(([k, v]) => `${k}=${typeof v}`).join(", "));
        console.error(`[job_run] job keys:`, Object.entries(job).map(([k, v]) => `${k}=${typeof v}`).join(", "));
        throw err;
      }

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

      const summary = [
        `Run ${run.id} started for job "${job.title}" (${jobId}).`,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  sessionKey: "${sessionKey}"`,
        `  task: <the suggestedTask value below>`,
        `  label: "${job.title}"`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, mode: "run", suggestedTask, sessionKey }) },
        ],
      };
    },
  };
}

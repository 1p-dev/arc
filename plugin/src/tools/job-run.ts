import { randomUUID } from "crypto";
import { JobRunInput } from "../tool-schemas.js";
import { getJob, listRuns, saveJob, saveRuns, insertRun, updateRun, appendJobRunId } from "../registry.js";
import { withJobLock } from "../job-mutex.js";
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

      // Lock: dedup check + create/reuse is a read-modify-write cycle
      const { run, sessionKey } = await withJobLock(jobId, async () => {
        const now = new Date().toISOString();
        const runs = await listRuns(jobId);

        // Dedup: if a run with the same instruction was created in the last 60s, reuse it
        const recent = runs.find(
          (r) =>
            r.instruction === task &&
            Date.now() - new Date(r.createdAt).getTime() < 60_000,
        );

        let run: Run;
        if (recent) {
          run = recent;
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
            createdAt: now,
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

        const sessionKey = run.coordinatorSessionKey!;
        return { run, sessionKey };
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

      const summary = [
        `Run ${run.id} started for job "${job.title}" (${jobId}).`,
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
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, mode: "run", suggestedTask, sessionKey }) },
        ],
      };
    },
  };
}

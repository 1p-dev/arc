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
      "Start a NEW run on a job and return a coordinator prompt to pass to sessions_spawn -- use for a fresh, separate batch of work. " +
      "For a FOLLOW-UP or REVISION of work already done on the job, do NOT start a new run: pass `resumeRunId` (the existing run id from job_status) so that run re-opens and its original coordinator continues in the SAME run, workspace and report.",
    parameters: JobRunInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, task, strategy: rawStrategy, resumeRunId } = params as {
        jobId: string;
        task: string;
        strategy?: string;
        resumeRunId?: string;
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
              message: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). Without this, the coordinator cannot spawn sub-agents and tasks will not be delegated. Set it in openclaw.json and restart the gateway.`,
            }),
          }],
        };
      }

      // Lock: dedup check + create/reuse is a read-modify-write cycle
      const lockResult = await withJobLock(jobId, async () => {
        const runs = await listRuns(jobId);

        // Explicit continue: the caller named a run to resume (a follow-up /
        // revision on existing work). Re-open it regardless of status and
        // continue in the SAME run + coordinator, bypassing the new-run /
        // active-run-reuse logic below. The coordinator session key is
        // deterministic per (coordinator, job, run), so reusing it resumes the
        // ORIGINAL coordinator session with its full context rather than
        // spawning a fresh one.
        if (resumeRunId) {
          const target = runs.find((r) => r.id === resumeRunId);
          if (!target) {
            return { error: { error: "run_not_found", message: `Run ${resumeRunId} not found on job ${jobId}.` } } as const;
          }
          const sk =
            target.coordinatorSessionKey ??
            `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${target.id}`;
          if (target.status !== "active" || target.coordinatorSessionKey !== sk) {
            await updateRun(target.id, { status: "active", coordinatorSessionKey: sk });
            target.status = "active";
            target.coordinatorSessionKey = sk;
          }
          await reactivateJobIfNeeded(job, new Date().toISOString());
          return { run: target, sessionKey: sk, reused: true, resumed: true } as const;
        }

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
        return { run, sessionKey, reused, resumed: false };
      });

      if ("error" in lockResult) {
        return { content: [{ type: "text", text: JSON.stringify(lockResult.error) }] };
      }
      const { run, sessionKey, reused, resumed } = lockResult;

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

      const headline = resumed
        ? `Resuming run ${run.id} for job "${job.title}" (${jobId}) -- the follow-up continues in the SAME run + workspace; its original coordinator picks up where it left off.`
        : reused
        ? `Run ${run.id} is already active for job "${job.title}" (${jobId}); reusing it instead of starting a duplicate.`
        : `Run ${run.id} started for job "${job.title}" (${jobId}).`;

      const summary = [
        headline,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  sessionKey: "${sessionKey}"`,
        `  task: <the suggestedTask value below>`,
        `  taskType: "general"`,
        `  label: "${label}"`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, mode: "run", suggestedTask, sessionKey, reused, resumed }) },
        ],
      };
    },
  };
}

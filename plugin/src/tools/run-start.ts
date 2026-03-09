import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { RunStartInput, COORDINATOR_AGENT_ID } from "../tool-schemas.js";
import { getJob, listRuns, saveJob, saveRuns, saveTasks, listTasks, appendActivity, buildActivity } from "../registry.js";
import { buildJobSystemPrompt } from "../job-prompt.js";
import type { Job, Run, Task } from "../types.js";

async function readPlanFromWorkspace(job: Job): Promise<string | null> {
  const ws = job.workspaces?.find((w) => w.provider === "local" && w.uri?.trim());
  if (!ws) return null;
  try {
    return await fs.readFile(path.join(ws.uri, "plan.md"), "utf-8");
  } catch {
    return null;
  }
}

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

      const runs = await listRuns(jobId);
      const run = runs.find((candidate) => candidate.id === runId);
      if (!run) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Run ${runId} not found.` }) }],
        };
      }

      if (run.status === "done" || run.status === "failed") {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "invalid_status",
              message: `Run ${runId} is ${run.status} and cannot be started.`,
            }),
          }],
        };
      }

      const runsById = new Map<string, Run>(runs.map((candidate) => [candidate.id, candidate]));
      const missingDeps = run.dependsOn.filter((depId) => !runsById.has(depId));
      if (missingDeps.length > 0) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "invalid_dependencies",
              message: `Run ${runId} depends on unknown runs: ${missingDeps.join(", ")}`,
            }),
          }],
        };
      }

      const unresolvedDeps = run.dependsOn.filter((depId) => runsById.get(depId)?.status !== "done");
      if (unresolvedDeps.length > 0) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "dependencies_blocked",
              message: `Run ${runId} is blocked by incomplete dependencies.`,
              waitingOn: unresolvedDeps,
            }),
          }],
        };
      }

      run.status = "active";
      const sessionKey = coordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);
      run.coordinatorSessionKey = sessionKey;

      // Pre-create the Setup & Plan task so it's immediately visible
      const now = new Date().toISOString();
      const existingTasks = await listTasks(jobId);
      const hasSetupTask = existingTasks.some((t) => t.runId === run.id && t.title === "Setup & Plan");
      let setupTaskId: string | undefined;

      if (!hasSetupTask) {
        const setupTask: Task = {
          id: randomUUID(),
          jobId,
          runId: run.id,
          title: "Setup & Plan",
          description: "Analyse the job objective, explore the workspace, and produce a phased plan in plan.md at the workspace root.",
          status: "pending",
          dependsOn: [],
          createdBy: COORDINATOR_AGENT_ID,
          createdAt: now,
          workspaceIndexes: [0],
        };
        setupTaskId = setupTask.id;
        run.tasks.push(setupTask.id);
        existingTasks.push(setupTask);
        await saveTasks(jobId, existingTasks);
        await appendActivity(jobId, buildActivity(jobId, setupTask.id, "created", COORDINATOR_AGENT_ID, setupTask.title));
      }

      await saveRuns(jobId, runs);

      // Reactivate the job if it was completed/archived
      if (job.status !== "active") {
        job.status = "active";
      }
      if (!job.runs.includes(run.id)) {
        job.runs.push(run.id);
      }
      job.updatedAt = now;
      await saveJob(job);

      const planText = await readPlanFromWorkspace(job);
      const prompt = await buildJobSystemPrompt(job, run, strategy, planText, setupTaskId);

      const summary = [
        `Run ${run.id} ready for job "${job.title}" (${job.id}).`,
        "",
        "Next step: call sessions_spawn with:",
        `  agentId: "${job.team.coordinator.agentId}"`,
        `  task: <the suggestedTask value below -- pass it verbatim, do not summarise or modify>`,
        `  label: "${job.title}"`,
        "",
        "Do NOT read or discuss the suggestedTask content. It is an opaque prompt for the coordinator agent.",
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, mode: "run", suggestedTask: prompt }) },
        ],
      };
    },
  };
}

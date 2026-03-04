import { JobIdInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, listTasks, saveRuns } from "../registry.js";
import type { Job, Run, Task } from "../types.js";
import { getAllAgentProfiles, getAgentProfile } from "../agent-registry.js";

function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  if (run.status === "planned") return "planned";

  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) return run.status === "active" ? "active" : run.status === "done" ? "done" : run.status === "failed" ? "failed" : "pending";
  if (runTasks.every((task) => task.status === "done")) return "done";
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) return "active";
  if (runTasks.some((task) => task.status === "failed")) return "failed";
  return "pending";
}

function makeCoordinationSessionKey(coordinatorId: string, jobId: string, runId: string): string {
  return `agent:${coordinatorId}:subagent:job-${jobId}-${runId}`;
}

function shouldBackfillRunSession(run: Run): boolean {
  return run.status === "active" || run.status === "done" || run.status === "failed";
}

async function backfillRunSessionKeys(job: Job, runs: Run[]): Promise<void> {
  const coordinatorId = job.team?.coordinator?.agentId?.trim();
  if (!coordinatorId) return;

  let changed = false;
  for (const run of runs) {
    if (run.coordinatorSessionKey?.trim()) continue;
    if (!shouldBackfillRunSession(run)) continue;
    run.coordinatorSessionKey = makeCoordinationSessionKey(coordinatorId, job.id, run.id);
    changed = true;
  }

  if (changed) {
    await saveRuns(job.id, runs);
  }
}

export function createJobStatusTool() {
  return {
    name: "job_status",
    label: "Job Status",
    description: "Get the current status of a job: team, runs, tasks, and recent messages.",
    parameters: JobIdInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId } = params as { jobId: string };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      const tasks = await listTasks(jobId);
      const runs = await listRuns(jobId);
      await backfillRunSessionKeys(job, runs);
      const messages = await listMessages(jobId);

      const tasksByStatus: Record<string, number> = {
        pending: 0,
        planning: 0,
        approved: 0,
        claimed: 0,
        done: 0,
        failed: 0,
      };

      for (const task of tasks) {
        tasksByStatus[task.status] = (tasksByStatus[task.status] ?? 0) + 1;
      }

      const runsById = new Map(runs.map((run) => [run.id, run]));
      const orderedRuns = job.runs
        .map((runId) => runsById.get(runId))
        .filter((run): run is Run => Boolean(run))
        .map((run) => ({ ...run, status: deriveRunStatus(run, tasks) }));

      // Enrich team members with capability data from the registry
      const enrichedMembers = job.team.members.map((m) => {
        const profile = getAgentProfile(m.agentId);
        if (profile && !m.capabilities?.length) {
          return { ...m, capabilities: profile.capabilities };
        }
        return m;
      });
      const enrichedJob = {
        ...job,
        team: { ...job.team, members: enrichedMembers },
      };

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            job: enrichedJob,
            runs: orderedRuns,
            tasks: tasksByStatus,
            taskList: tasks,
            recentMessages: messages.slice(-10),
            availableAgents: getAllAgentProfiles(),
          }, null, 2),
        }],
      };
    },
  };
}

import { JobIdInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, listTasks } from "../registry.js";
import type { Run, Task } from "../types.js";
import { getAllAgentProfiles, getAgentProfile } from "../agent-registry.js";
import {
  ENGAGEMENT_WINDOW_MS,
  lastOperatorMessageMs,
} from "../operator-engagement.js";

function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  if (run.status === "planned") return "planned";

  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) return run.status === "active" ? "active" : run.status === "done" ? "done" : run.status === "failed" ? "failed" : run.status === "cancelled" ? "cancelled" : "pending";
  if (runTasks.every((task) => task.status === "done")) return "done";
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) return "active";
  if (runTasks.some((task) => task.status === "failed")) return "failed";
  if (runTasks.every((task) => task.status === "cancelled")) return "cancelled";
  return "pending";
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

      // Enrich claimed tasks with operator-engagement state so the
      // coordinator can see when the operator is driving a worker
      // directly. While `operatorEngaged` is true the coordinator must
      // NOT call task_fail / task_retry on that task -- the operator
      // owns the conversation until the window expires (~10min of no
      // operator messages). Coordinator skill prose covers this branch.
      const now = Date.now();
      const enrichedTasks = tasks.map((task) => {
        if (task.status !== "claimed" || !task.sessionKey) return task;
        const lastMs = lastOperatorMessageMs(task.sessionKey);
        if (lastMs === null) return task;
        return {
          ...task,
          operatorEngagedAt: new Date(lastMs).toISOString(),
          operatorEngaged: now - lastMs < ENGAGEMENT_WINDOW_MS,
        };
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            job: enrichedJob,
            runs: orderedRuns,
            tasks: tasksByStatus,
            taskList: enrichedTasks,
            recentMessages: messages.slice(-10),
            availableAgents: getAllAgentProfiles(),
          }, null, 2),
        }],
      };
    },
  };
}

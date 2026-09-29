import {
  buildCoordinatorContext,
  buildTaskWorkerContext,
  ensureJobWorkspace,
  ensureJobWorkspaceSelection,
  escapeRegex,
  isActiveJob,
  readPlanFile,
} from "../../jobs/model/coordination-context.js";
import { buildJobSystemPrompt } from "../../jobs/model/prompt.js";
import { listJobs, saveJob } from "../../jobs/store/jobs.js";
import { listRuns, updateRun } from "../../jobs/store/runs.js";
import { listTasks } from "../../jobs/store/tasks.js";
import { buildSandboxStatusLine } from "../../orchestration/sandbox-constraints.js";
/**
 * The job context for orchestration agents: the coordinator's first-turn
 * brief and later-turn status line, the task worker's context and task line.
 * It rides the model-bound message tail, never the cached system block (#631).
 * Split out of builder-hook.ts (plugin-migration chunk 22, the large-file
 * ruling), body verbatim by line range; the closure's captures are the
 * parameters.
 */
import type { Run, Task } from "../../orchestration/types.js";
import { isCoordinatorAgent } from "../tools/registry/tool-schemas.js";

/**
 * The counts a status line shows only when they are not zero: `, 1 cancelled`.
 *
 * A task or run that ended some other way than the line's fixed columns
 * counted nowhere, so after the operator cancelled a job its coordinator read
 * "0 pending, 0 in progress, 0 done, 0 failed" (the 0.3.274 shakedown). Shown
 * only when non-zero, so every other job's line is the bytes it always was.
 */
function nonZeroCounts(items: ReadonlyArray<{ status: string }>, statuses: readonly string[]): string {
  return statuses
    .map((status) => ({ status, count: items.filter((item) => item.status === status).length }))
    .filter(({ count }) => count > 0)
    .map(({ status, count }) => `, ${count} ${status}`)
    .join("");
}

/** Task statuses outside the line's fixed columns. */
const OTHER_ENDED_TASK_STATUSES: readonly Task["status"][] = ["cancelled", "dropped"];
/** Run statuses outside the runs line's fixed columns. */
const OTHER_ENDED_RUN_STATUSES: readonly Run["status"][] = ["failed", "cancelled"];

export async function buildJobContext(params: {
  agentId: string;
  sessionKey: string;
  isFirstTurn: boolean;
  event: { messages?: unknown[] };
}): Promise<{ appendSystemContext: string } | undefined> {
  const { agentId, sessionKey, isFirstTurn, event } = params;
  const jobs = (await listJobs()).filter(isActiveJob);
  if (jobs.length === 0) {
    return undefined;
  }

  // --- Coordinator agent: always gets full job context for any session ---
  if (isCoordinatorAgent(agentId)) {
    const coordinatorJobs = jobs.filter((job) => job.team.coordinator.agentId === agentId);
    if (coordinatorJobs.length === 0) {
      return undefined;
    }

    // Match coordinator session → job by session key.
    // The key always contains the job ID: agent:coordinator:subagent:job-<jobId>-<runId>.
    // This is guaranteed by the explicit sessionKey passed to teammate(action=start)
    // and by the direct agent RPC from the UI. Once matched on first turn, the key
    // is persisted on the job so subsequent turns match by exact equality.
    const matchedJob = coordinatorJobs.find((job) => {
      if (job.team.coordinator.sessionKey && job.team.coordinator.sessionKey === sessionKey) {
        return true;
      }
      const pattern = new RegExp(`^agent:${escapeRegex(agentId)}:subagent:job-${escapeRegex(job.id)}-`);
      return pattern.test(sessionKey);
    });

    // No match → don't inject job context. Avoids cross-job pollution when
    // the coordinator chats in a session for a different job.
    if (!matchedJob) {
      return undefined;
    }

    const job = matchedJob;
    await ensureJobWorkspace(job);

    if (sessionKey && job.team.coordinator.sessionKey !== sessionKey) {
      job.team.coordinator.sessionKey = sessionKey;
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
    }

    const runs = await listRuns(job.id);
    const runPrefix = `agent:${agentId}:subagent:job-${job.id}-`;
    const runIdFromSession = sessionKey?.startsWith(runPrefix) ? sessionKey.slice(runPrefix.length) : undefined;
    const runFromSession = runIdFromSession ? runs.find((r) => r.id === runIdFromSession) : undefined;
    const newestRun = job.runs
      .map((runId) => runs.find((r) => r.id === runId))
      .filter((r): r is Run => Boolean(r))
      .at(-1);

    const runToSync =
      runFromSession ??
      (!runIdFromSession
        ? (() => {
            const activeRuns = runs.filter((run) => run.status === "active");
            return activeRuns.length === 1 ? activeRuns[0] : undefined;
          })()
        : undefined);
    if (sessionKey && runToSync && runToSync.coordinatorSessionKey !== sessionKey) {
      runToSync.coordinatorSessionKey = sessionKey;
      await updateRun(runToSync.id, { coordinatorSessionKey: sessionKey });
    }

    if (runFromSession || newestRun) {
      if (isFirstTurn) {
        const run = runFromSession ?? newestRun!;
        const { workspace } = await ensureJobWorkspaceSelection(job);
        const planText = await readPlanFile(workspace);
        return {
          appendSystemContext: await buildJobSystemPrompt(job, run, "captain", planText),
        };
      }
      const tasks = await listTasks(job.id);
      const pendingCount = tasks.filter((t) => t.status === "pending").length;
      const inProgressCount = tasks.filter((t) => ["planning", "approved", "claimed"].includes(t.status)).length;
      const doneCount = tasks.filter((t) => t.status === "done").length;
      const failedCount = tasks.filter((t) => t.status === "failed").length;
      const plannedRunCount = runs.filter((run) => run.status === "planned").length;
      const pendingRunCount = runs.filter((run) => run.status === "pending").length;
      const activeRunCount = runs.filter((run) => run.status === "active").length;
      const doneRunCount = runs.filter((run) => run.status === "done").length;

      let statusLine = `[Job "${job.title}" status: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done, ${failedCount} failed${nonZeroCounts(tasks, OTHER_ENDED_TASK_STATUSES)} | Job ID: ${job.id}]`;
      if (job.team.config.sandbox?.enabled) {
        statusLine += " " + buildSandboxStatusLine(job.team.config.sandbox);
      }
      if (job.planUpdatedAt || runs.length > 1) {
        statusLine += `\n[Runs: ${plannedRunCount} planned, ${pendingRunCount} pending, ${activeRunCount} active, ${doneRunCount} done${nonZeroCounts(runs, OTHER_ENDED_RUN_STATUSES)}]`;
        if (job.planUpdatedAt) {
          statusLine += `\n[Plan last updated: ${job.planUpdatedAt}. Check plan.md in workspace.]`;
        }
      }
      return { appendSystemContext: statusLine };
    }

    const tasks = await listTasks(job.id);
    if (isFirstTurn) {
      return { appendSystemContext: buildCoordinatorContext(job, tasks, agentId) };
    }
    // Subsequent turns: lightweight status only
    const pendingCount = tasks.filter((t) => t.status === "pending").length;
    const inProgressCount = tasks.filter((t) => ["planning", "approved", "claimed"].includes(t.status)).length;
    const doneCount = tasks.filter((t) => t.status === "done").length;
    return {
      appendSystemContext: `[Job "${job.title}" | Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done${nonZeroCounts(tasks, OTHER_ENDED_TASK_STATUSES)} | Job ID: ${job.id}]`,
    };
  }

  // --- Task worker: agent with an active task in this session ---
  if (sessionKey) {
    // Guard against malformed `team.members` (`registry.rowToJob` normalises
    // it, but Job objects constructed off-DB elsewhere may still slip
    // through). A throw here used to take down the whole hook and silently
    // strip every force-loaded skill from the system prompt -- never again.
    const memberJobs = jobs.filter(
      (job) => Array.isArray(job.team?.members) && job.team.members.some((m) => m?.agentId === agentId),
    );
    for (const job of memberJobs) {
      const tasks = await listTasks(job.id);
      const match = tasks.find(
        (task) =>
          task.assignedTo === agentId &&
          task.sessionKey === sessionKey &&
          ["planning", "approved", "claimed"].includes(task.status),
      );
      if (!match) {
        continue;
      }
      const workerFirstTurn = !event.messages || event.messages.length === 0;
      if (workerFirstTurn) {
        const { workspaces } = await ensureJobWorkspaceSelection(job);
        return { appendSystemContext: await buildTaskWorkerContext(job, match, workspaces) };
      }
      const sandboxLine = job.team.config.sandbox?.enabled ? " " + buildSandboxStatusLine(job.team.config.sandbox) : "";
      return {
        appendSystemContext: `[Task: "${match.title}" (${match.status}) | Job: "${job.title}" | Job ID: ${job.id}]${sandboxLine}`,
      };
    }
  }

  // ⚠️  All job context uses appendSystemContext (native since v2026.3.7,
  // appended to the system prompt). Never use prependContext -- it
  // concatenates into the user's message text and pollutes chat history.
  //
  // The triage nudge for main chat lives in the UI's
  // ChatArtifactWorkspace.tsx transformUserMessage callback.
  return undefined;
}

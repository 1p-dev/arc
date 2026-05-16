import { randomUUID } from "crypto";
import {
  appendActivity,
  buildActivity,
  listActivities,
  listJobs,
  listMessages,
  listRuns,
  listTasks,
  saveJob,
  saveMessages,
  saveTasks,
} from "./registry.js";
import { pollRunningSyncOperations } from "./tools/workspace-sync.js";
import type { Job, Task, TaskResumeNudge } from "./types.js";

const POLL_INTERVAL_MS = 30_000;
const CLAIMED_TIMEOUT_MS = 10 * 60 * 1000;
const PLANNING_TIMEOUT_MS = 10 * 60 * 1000;
const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
const RESUME_COOLDOWN_MS = 90_000;
const MAX_RESUME_ATTEMPTS = 3;
const AGENT = "orchestrator";

interface Logger {
  info: (msg: string) => void;
  error: (msg: string) => void;
}

function canSetNeedsResume(job: Job): boolean {
  if (!job.orchestrator) return true;
  if ((job.orchestrator.resumeAttempts ?? 0) >= MAX_RESUME_ATTEMPTS) return false;
  if (!job.orchestrator.lastResumedAt) return true;
  return Date.now() - new Date(job.orchestrator.lastResumedAt).getTime() > RESUME_COOLDOWN_MS;
}

function setNeedsResume(job: Job, reason: string): void {
  job.orchestrator = {
    ...job.orchestrator,
    needsResume: true,
    needsResumeReason: reason,
    needsResumeSince: job.orchestrator?.needsResumeSince ?? new Date().toISOString(),
  };
}

async function alertOperator(job: Job, message: string): Promise<void> {
  const msgs = await listMessages(job.id);
  msgs.push({
    id: randomUUID(),
    jobId: job.id,
    fromAgentId: AGENT,
    toAgentId: "operator",
    inputNeeded: true,
    subject: `Orchestrator alert: ${job.title}`,
    body: message,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(job.id, msgs);
}

async function resetTask(job: Job, task: Task, tasks: Task[], reason: string): Promise<void> {
  const hadApprovedPlan = task.plan && task.planApprovedBy;
  const wasPlanning = task.status === "planning";

  task.status = hadApprovedPlan && !wasPlanning ? "approved" : "pending";
  task.assignedTo = undefined;
  task.claimedAt = undefined;
  task.completedAt = undefined;
  task.sessionKey = undefined;
  task.result = undefined;
  if (wasPlanning) {
    task.plan = undefined;
    task.planApprovedBy = undefined;
  }
  task.recoveryAttempts = (task.recoveryAttempts ?? 0) + 1;

  await saveTasks(job.id, tasks);
  await appendActivity(job.id, buildActivity(job.id, task.id, "escalated", AGENT, reason));

  // The coordinator reacts to attempt count per the recovery ladder:
  // 1 = retry as-is, 2 = force decomposition, 3+ = escalate to operator.
  const attempt = task.recoveryAttempts;
  const ladder =
    attempt === 1
      ? "1st recovery: retry as-is (likely infrastructure)."
      : attempt === 2
        ? "2nd recovery: FORCE DECOMPOSITION. Do not retry the same-shape task -- split it along natural seams and dispatch smaller sub-tasks, closing this task as superseded."
        : "3rd+ recovery: escalate to operator. Do not spawn another attempt silently.";

  const msgs = await listMessages(job.id);
  msgs.push({
    id: randomUUID(),
    jobId: job.id,
    fromAgentId: AGENT,
    toAgentId: job.team.coordinator.agentId,
    subject: `Auto-recovered: ${task.title} (attempt ${attempt})`,
    body: `${reason}\n\nThe task is now "${task.status}" and ready for re-assignment.\n\nRecovery attempt: ${attempt}. ${ladder}`,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(job.id, msgs);
}

export async function checkJob(job: Job, logger: Logger): Promise<void> {
  // Hard stop: the orchestrator already gave up on this job. Do not poll,
  // do not spawn, do not log "idle coordinator" once per tick (that line
  // alone burned through one instance's quota overnight). Sticky across restarts;
  // an operator must clear `bailedOutAt` to re-arm the loop.
  if (job.orchestrator?.bailedOutAt) return;

  const tasks = await listTasks(job.id);
  const runs = await listRuns(job.id);
  const activities = await listActivities(job.id);
  const now = Date.now();

  // Auto-complete job when all runs are terminal
  if (runs.length > 0 && runs.every((r) => r.status === "done" || r.status === "failed")) {
    job.status = "completed";
    job.updatedAt = new Date().toISOString();
    await saveJob(job);
    logger.info(`orchestrator: job "${job.title}" auto-completed (all runs terminal)`);
    return;
  }

  let needsResume = false;
  let resumeReason = "";

  for (const task of tasks) {
    if (task.status !== "claimed" || !task.claimedAt) continue;
    const age = now - new Date(task.claimedAt).getTime();
    if (age < CLAIMED_TIMEOUT_MS) continue;

    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    if (latest && now - new Date(latest.timestamp).getTime() < RECENT_ACTIVITY_MS) continue;

    const mins = Math.round(age / 60_000);
    const reason = `Task stuck in claimed for ${mins}m (agent likely died)`;
    logger.info(`orchestrator: ${reason} -- "${task.title}" in job "${job.title}"`);
    await resetTask(job, task, tasks, reason);
    needsResume = true;
    resumeReason = reason;
  }

  for (const task of tasks) {
    if (task.status !== "planning") continue;
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    const lastTime = latest ? new Date(latest.timestamp).getTime() : new Date(task.createdAt).getTime();
    if (now - lastTime < PLANNING_TIMEOUT_MS) continue;

    const reason = "Task stuck in planning (no activity for 10m)";
    logger.info(`orchestrator: ${reason} -- "${task.title}" in job "${job.title}"`);
    await resetTask(job, task, tasks, reason);
    needsResume = true;
    resumeReason = reason;
  }

  for (const task of tasks) {
    if (task.status !== "failed") continue;
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const hasEscalation = taskActivities.some(
      (activity) => (activity.kind === "escalated" || activity.kind === "retried") && activity.agent !== task.assignedTo,
    );
    if (hasEscalation) continue;

    logger.info(`orchestrator: unhandled failure -- "${task.title}" in job "${job.title}"`);
    await appendActivity(job.id, buildActivity(job.id, task.id, "escalated", AGENT, "Unhandled failure detected by orchestrator"));

    const msgs = await listMessages(job.id);
    msgs.push({
      id: randomUUID(),
      jobId: job.id,
      fromAgentId: AGENT,
      toAgentId: job.team.coordinator.agentId,
      subject: `Unhandled failure: ${task.title}`,
      body: `Task "${task.title}" (${task.id}) failed but was never escalated.\n\nResult: ${task.result ?? "(none)"}`,
      sentAt: new Date().toISOString(),
      readBy: [],
    });
    await saveMessages(job.id, msgs);
    await alertOperator(job, `Task "${task.title}" in job "${job.title}" failed with no escalation. Result: ${task.result?.slice(0, 200) ?? "(none)"}`);
    needsResume = true;
    resumeReason = `Unhandled failure: "${task.title}"`;
  }

  if (!needsResume) {
    const pendingCount = tasks.filter((task) => ["pending", "approved"].includes(task.status)).length;
    const claimedCount = tasks.filter((task) => task.status === "claimed").length;
    if (pendingCount > 0 && claimedCount === 0) {
      const allRecent = activities.filter((activity) => now - new Date(activity.timestamp).getTime() < IDLE_THRESHOLD_MS);
      if (allRecent.length === 0) {
        needsResume = true;
        resumeReason = `${pendingCount} pending task(s) with no active work`;
        logger.info(`orchestrator: idle coordinator -- ${resumeReason} in job "${job.title}"`);
      }
    }
  }

  if (!needsResume) {
    const pendingRuns = runs.filter((run) => run.status === "pending").length;
    const activeRuns = runs.filter((run) => run.status === "active").length;
    if (pendingRuns > 0 && activeRuns === 0) {
      needsResume = true;
      resumeReason = `${pendingRuns} pending run(s) awaiting coordinator start`;
      logger.info(`orchestrator: run dependency trigger -- ${resumeReason} in job "${job.title}"`);
    }
  }

  // Detect runs that should have been completed: status=active with no
  // in-flight tasks. The coordinator finished the work but never called
  // run_complete (e.g. ended its turn after operator_notify and never
  // returned). Without this, the job stays stuck active forever and the
  // completion-notification path never fires.
  if (!needsResume) {
    for (const run of runs) {
      if (run.status !== "active") continue;
      const runTasks = tasks.filter((task) => task.runId === run.id);
      if (runTasks.length === 0) continue;
      const inFlight = runTasks.filter((task) =>
        ["pending", "approved", "claimed", "planning"].includes(task.status),
      );
      if (inFlight.length > 0) continue;
      needsResume = true;
      resumeReason =
        `Run "${run.instruction}" (${run.id}) has all tasks terminal but is still active. ` +
        `Call run_complete(jobId, runId="${run.id}", summary=...) to finalise it, then job_close if appropriate.`;
      logger.info(`orchestrator: stale active run -- ${resumeReason} in job "${job.title}"`);
      break;
    }
  }

  if (needsResume) {
    if (canSetNeedsResume(job)) {
      setNeedsResume(job, resumeReason);
      await saveJob(job);
    } else if (
      (job.orchestrator?.resumeAttempts ?? 0) >= MAX_RESUME_ATTEMPTS &&
      !job.orchestrator?.needsResume &&
      !job.orchestrator?.operatorAlertedAt
    ) {
      await alertOperator(
        job,
        `Coordinator for job "${job.title}" has failed to resume after ${MAX_RESUME_ATTEMPTS} attempts. Manual intervention required.`,
      );
      const nowIso = new Date().toISOString();
      job.orchestrator = {
        ...job.orchestrator,
        operatorAlertedAt: nowIso,
        // Bail out for good. Without this gate, the orchestrator keeps
        // logging "idle coordinator" every 30s and any reset of
        // resumeAttempts (e.g. a partially successful coordinator run that
        // immediately rate-limits again) would let the alert spam back to
        // life. Bailing here puts the burden on the operator: clear
        // bailedOutAt manually before the loop runs again.
        bailedOutAt: nowIso,
      };
      await saveJob(job);
      logger.info(
        `orchestrator: bailed out on job "${job.title}" after ` +
          `${MAX_RESUME_ATTEMPTS} resume attempts; awaiting operator action`,
      );
    }
  }
}

async function startupRecovery(logger: Logger): Promise<void> {
  logger.info("orchestrator: running startup recovery scan");
  const jobs = await listJobs();
  const nowIso = new Date().toISOString();

  for (const job of jobs) {
    const tasks = await listTasks(job.id);
    const inFlight = tasks.filter((task) => ["claimed", "planning"].includes(task.status));
    if (inFlight.length === 0) continue;

    logger.info(`orchestrator: job "${job.title}" has ${inFlight.length} in-flight task(s) after restart`);

    // Split: tasks with a worker sessionKey get an in-session resume nudge
    // (preserve context, just tell the existing worker to continue).
    // Everything else falls back to the reset+coordinator-resume path.
    const inSession: Task[] = [];
    const toReset: Task[] = [];
    for (const task of inFlight) {
      if (task.status === "claimed" && task.sessionKey) {
        inSession.push(task);
      } else {
        toReset.push(task);
      }
    }

    for (const task of toReset) {
      await resetTask(job, task, tasks, `Recovered after gateway restart (was ${task.status})`);
    }

    const nudges: TaskResumeNudge[] = inSession.map((task) => ({
      taskId: task.id,
      taskTitle: task.title,
      sessionKey: task.sessionKey!,
      reason: "Gateway restart -- worker session still has context",
      queuedAt: nowIso,
    }));

    // Only re-arm coordinator resume if there's work the coordinator must
    // re-pick up (planning tasks, or claimed tasks we couldn't nudge in
    // place). When every in-flight task has its own session resume,
    // coordinator does not need to wake up -- the workers will report
    // back as they finish.
    const needsCoordinatorResume = toReset.length > 0;

    job.orchestrator = {
      ...job.orchestrator,
      ...(needsCoordinatorResume
        ? {
            needsResume: true,
            needsResumeReason: `Gateway restart: ${toReset.length} task(s) need re-assignment`,
            needsResumeSince: nowIso,
            resumeAttempts: 0,
            operatorAlertedAt: undefined,
          }
        : {}),
      taskResumeNudges: [
        ...(job.orchestrator?.taskResumeNudges ?? []),
        ...nudges,
      ],
    };
    await saveJob(job);
  }
}

export function createOrchestrationService() {
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    id: "team-orchestration",

    async start(ctx: { logger: Logger }) {
      await startupRecovery(ctx.logger);

      timer = setInterval(async () => {
        try {
          await pollRunningSyncOperations(ctx.logger);
          const jobs = await listJobs();
          for (const job of jobs) {
            if (job.status !== "active") continue;
            await checkJob(job, ctx.logger);
          }
        } catch (err) {
          ctx.logger.error(`orchestrator poll error: ${err}`);
        }
      }, POLL_INTERVAL_MS);
    },

    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

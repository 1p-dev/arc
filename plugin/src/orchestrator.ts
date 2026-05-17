import { randomUUID } from "crypto";
import type { PluginLogger } from "openclaw/plugin-sdk";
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
import { ensureJobWorkspace, makeCoordinationSessionKey } from "./coordination-context.js";
import { buildJobResumePrompt } from "./job-prompt.js";
import { pollRunningSyncOperations } from "./tools/workspace-sync.js";
import { createTaggedLogger, type TaggedLogger } from "./log.js";
import type { Job, Task, TaskResumeNudge } from "./types.js";

const POLL_INTERVAL_MS = 30_000;
const CLAIMED_TIMEOUT_MS = 10 * 60 * 1000;
const PLANNING_TIMEOUT_MS = 10 * 60 * 1000;
const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
const RESUME_COOLDOWN_MS = 90_000;
const MAX_RESUME_ATTEMPTS = 3;
const AGENT = "orchestrator";

/**
 * Server-side agent dispatcher injected at service construction. Mirrors
 * `api.runtime.subagent.run` so the orchestrator can wake a coordinator
 * without depending on a browser tab polling `job.healthCheck`.
 */
export type SubagentRun = (params: {
  sessionKey: string;
  message: string;
  agentId?: string;
  idempotencyKey?: string;
  deliver?: boolean;
}) => Promise<{ runId: string }>;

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

async function resetTask(job: Job, task: Task, tasks: Task[], reason: string, log: TaggedLogger): Promise<void> {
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

  log.info(
    { evt: "task-reset", job: job.id, task: task.id, attempt: String(attempt), status: task.status },
    reason,
  );
}

/**
 * Wake the coordinator for a job that has `needsResume=true`. Builds the
 * standard resume prompt and dispatches it through the in-process subagent
 * runtime. Returns true if the dispatch attempt completed (regardless of
 * whether the coordinator did anything useful with it); false if dispatch
 * threw -- the caller should keep `needsResume` set so we retry next tick.
 *
 * Sets `lastResumedAt`, bumps `resumeAttempts`, clears `needsResume` and
 * `needsResumeSince` (fix for the bookkeeping bug where `needsResumeSince`
 * stayed pinned to the very first detection forever).
 */
export async function resumeJob(job: Job, subagentRun: SubagentRun, log: TaggedLogger): Promise<boolean> {
  await ensureJobWorkspace(job);

  const reason = job.orchestrator?.needsResumeReason ?? "Unknown";
  const tasks = await listTasks(job.id);
  const pendingTasks = tasks.filter((task) => ["pending", "approved"].includes(task.status));

  // Prefer injecting into the existing coordinator session if there is an
  // active run with a live coordinatorSessionKey. Spawning a new session
  // mid-run loses context and is what the old "label collision" workarounds
  // were patching around.
  const activeRuns = (await listRuns(job.id)).filter((r) => r.status === "active" && r.coordinatorSessionKey);
  const existingSessionKey = activeRuns[0]?.coordinatorSessionKey ?? undefined;

  const resumePrompt = await buildJobResumePrompt(job, pendingTasks, existingSessionKey);

  let targetSessionKey: string;
  let agentId: string | undefined;
  if (existingSessionKey) {
    targetSessionKey = existingSessionKey;
  } else {
    const runIdForResume = pendingTasks[0]?.runId ?? `resume-${randomUUID()}`;
    targetSessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, job.id, runIdForResume);
    agentId = job.team.coordinator.agentId;
  }

  try {
    await subagentRun({
      sessionKey: targetSessionKey,
      message: resumePrompt,
      ...(agentId ? { agentId } : {}),
      idempotencyKey: randomUUID(),
    });
  } catch (err: any) {
    log.error(
      { evt: "resume-dispatch-failed", job: job.id, session: targetSessionKey, error: err?.message ?? String(err) },
      reason,
    );
    return false;
  }

  job.orchestrator = {
    ...job.orchestrator,
    needsResume: false,
    needsResumeReason: undefined,
    needsResumeSince: undefined,
    lastResumedAt: new Date().toISOString(),
    resumeAttempts: (job.orchestrator?.resumeAttempts ?? 0) + 1,
  };
  job.updatedAt = new Date().toISOString();
  await saveJob(job);

  log.info(
    {
      evt: "resume-dispatched",
      job: job.id,
      session: targetSessionKey,
      attempt: String(job.orchestrator.resumeAttempts),
      mode: existingSessionKey ? "inject" : "spawn",
    },
    reason,
  );
  return true;
}

export async function checkJob(job: Job, log: TaggedLogger): Promise<void> {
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
    log.info({ evt: "job-auto-completed", job: job.id }, "all runs terminal");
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
    log.info(
      { evt: "task-stuck-claimed", job: job.id, task: task.id, ageMin: String(mins) },
      reason,
    );
    await resetTask(job, task, tasks, reason, log);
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
    log.info({ evt: "task-stuck-planning", job: job.id, task: task.id }, reason);
    await resetTask(job, task, tasks, reason, log);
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

    log.info({ evt: "task-unhandled-failure", job: job.id, task: task.id });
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
        // Dedup so a multi-minute idle window doesn't dump one line every 30s.
        // `sig` includes the pending count so a transition (4 -> 3) re-emits.
        log.infoDedup(
          { evt: "idle-coordinator", job: job.id, pending: String(pendingCount), sig: String(pendingCount) },
          resumeReason,
        );
      }
    }
  }

  if (!needsResume) {
    const pendingRuns = runs.filter((run) => run.status === "pending").length;
    const activeRuns = runs.filter((run) => run.status === "active").length;
    if (pendingRuns > 0 && activeRuns === 0) {
      needsResume = true;
      resumeReason = `${pendingRuns} pending run(s) awaiting coordinator start`;
      log.infoDedup(
        { evt: "pending-run", job: job.id, pendingRuns: String(pendingRuns), sig: String(pendingRuns) },
        resumeReason,
      );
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
        `Run ${run.id} has all tasks terminal but is still active. ` +
        `Call run_complete(jobId, runId="${run.id}", summary=...) to finalise it, then job_close if appropriate.`;
      log.infoDedup(
        { evt: "stale-active-run", job: job.id, run: run.id, sig: run.id },
        "all tasks terminal; coordinator must call run_complete",
      );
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
      log.warn(
        { evt: "bailed-out", job: job.id, attempts: String(MAX_RESUME_ATTEMPTS) },
        "awaiting operator action",
      );
    }
  }
}

async function startupRecovery(log: TaggedLogger): Promise<void> {
  log.info({ evt: "startup-recovery-scan" });
  const jobs = await listJobs();
  const nowIso = new Date().toISOString();

  for (const job of jobs) {
    const tasks = await listTasks(job.id);
    const inFlight = tasks.filter((task) => ["claimed", "planning"].includes(task.status));
    if (inFlight.length === 0) continue;

    log.info(
      { evt: "startup-inflight-detected", job: job.id, count: String(inFlight.length) },
      "in-flight tasks after restart",
    );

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
      await resetTask(job, task, tasks, `Recovered after gateway restart (was ${task.status})`, log);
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

export interface OrchestrationServiceDeps {
  /** Server-side agent dispatcher; required for autonomous resume. */
  subagentRun?: SubagentRun;
}

export function createOrchestrationService(deps: OrchestrationServiceDeps = {}) {
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    id: "team-orchestration",

    async start(ctx: { logger: PluginLogger }) {
      const log = createTaggedLogger(ctx.logger, "orch");
      await startupRecovery(log);

      timer = setInterval(async () => {
        try {
          await pollRunningSyncOperations(ctx.logger);
          const jobs = await listJobs();
          for (const job of jobs) {
            if (job.status !== "active") continue;
            await checkJob(job, log);

            // Server-side resume: as soon as a check flagged needsResume
            // and the cooldown allows, dispatch the resume in-process.
            // Without this the coordinator sits idle until a browser tab
            // opens and polls job.healthCheck -- which is exactly what
            // wedged job 474d0ec4 for ~25 minutes.
            if (deps.subagentRun && job.orchestrator?.needsResume && canSetNeedsResume(job)) {
              await resumeJob(job, deps.subagentRun, log);
            }
          }
        } catch (err) {
          log.error({ evt: "poll-error", error: String(err) });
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

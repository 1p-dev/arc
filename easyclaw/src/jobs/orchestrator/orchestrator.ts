import { randomUUID } from "crypto";
import { getWorkerRunBySession } from "../store/worker-ledger.js";
import type { PluginLogger } from "../../plugins/types.js";
import { appendActivity, buildActivity, listActivities } from "../store/activities.js";
import { getJob, listJobs, saveJob } from "../store/jobs.js";
import { listMessages, saveMessages } from "../store/mailbox.js";
import { listRuns, updateRun } from "../store/runs.js";
import { listTasks, updateTaskFields } from "../store/tasks.js";
import { ensureJobWorkspace, makeCoordinationSessionKey, transcriptAgeMs } from "../model/coordination-context.js";
import { resolveJobOperatorSession } from "../model/operator-address.js";
import { buildJobResumePrompt } from "../model/prompt.js";
import { classifyTerminal, clearOperatorAttention, resolveMaxResumeAttempts, resumeBudgetExhausted } from "../model/safety.js";
import { pollRunningSyncOperations } from "../../workspaces/sync.js";
import { createTaggedLogger, type TaggedLogger } from "../../logging/tagged-log.js";
import { ENGAGEMENT_WINDOW_MS, isOperatorEngaged, wasSessionInterruptedByOperator } from "../../sessions/operator-engagement.js";
import { queueJobCancellationTurn, queueJobCompletionTurn, type SessionInputDeliver } from "./completion-turn.js";
import { withJobLock } from "./job-mutex.js";
import { chainCapacityHold, providerCapacityHold } from "./provider-capacity.js";
import { hasProgressAfter, hasSupersedingWork, type OrchestratorResumeTrigger, resumeTriggerStillApplies } from "./reconciliation.js";
import { governorCheck, governorHoldsRecovery } from "./resource-governor.js";
import { runDbMaintenance } from "../../infra/db-maintenance/maintenance-pass.js";
import type { Job, Task, TaskResumeNudge } from "../../orchestration/types.js";

const POLL_INTERVAL_MS = 30_000;
// 15 min was the operator-confirmed planner ceiling after job df80a3df:
// the coordinator gave up at 3m 53s but the planner session was still
// streaming three minutes later. The server-side detectors are the
// outer safety net and should never fire before the coordinator's own
// patience window expires.
const CLAIMED_TIMEOUT_MS = 15 * 60 * 1000;
const PLANNING_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Why is this task still claimed? (#502)
 *
 * Exported and pure so the choice can be tested at its inputs rather than by
 * aging a job past the fifteen-minute ceiling -- the branch that matters is
 * the classification, and driving the whole sweep would test the clock.
 *
 * "agent likely died" is a GUESS assembled from liveness signals. The worker
 * ledger holds the answer whenever the ending was actually observed, so it is
 * consulted first: a recorded terminal failure earns its own reason carrying
 * the real error, and only genuine silence keeps the death notice.
 */
export function classifyStuckClaim(params: {
  workerSessionKey?: string | null;
  taskId: string;
  mins: number;
}): { reason: string; classification: "worker-terminal-failure" | "liveness-only" } {
  const run = params.workerSessionKey ? getWorkerRunBySession(params.workerSessionKey) : null;
  // The ledger is keyed by SESSION, and `workerSessionKey` is UNIQUE, so a
  // long-lived worker keeps ONE row across every task it ever runs. A
  // self-claim does not spawn, so nothing re-points that row at the new task
  // (Zendesk 2666: the row still named a task from six days earlier, status
  // `done`). A row that is not about THIS claim is not evidence about it --
  // neither to convict nor to acquit -- so it is ignored rather than read.
  const terminalError =
    run && run.taskId === params.taskId && run.status === "failed" ? (run.error ?? "").trim() : "";
  if (terminalError) {
    return {
      reason: `Task stuck in claimed for ${params.mins}m after its worker ended: ${terminalError.slice(0, 200)}`,
      classification: "worker-terminal-failure",
    };
  }
  return {
    reason: `Task stuck in claimed for ${params.mins}m (agent likely died)`,
    classification: "liveness-only",
  };
}
const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
// A worker whose transcript was written within this window is alive --
// don't reap it as "likely died" even if it hasn't emitted a task_log
// activity entry. Compile workers run long single turns (artifact
// generation, builds) without task-board activity but DO keep writing to
// the transcript via tool calls. Sized to cover the gap between tool
// calls in a long operation; the proof-of-life task_log prompt narrows
// real gaps further. Job cfc7d92a (2026-05-24): a live compile worker
// was reaped at exactly 15m and a duplicate spawned -- this gate stops
// that.
const WORKER_LIVENESS_MS = 5 * 60 * 1000;
const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
const RESUME_COOLDOWN_MS = 90_000;
const MAX_RESUME_ATTEMPTS = 3;
const AGENT = "orchestrator";

/**
 * Grace period before declaring a run "stale active" (all tasks terminal,
 * run still active). The coordinator legitimately needs time to react to
 * the latest task completion -- read the result, plan next batch, call
 * task_add. Firing a resume into that thinking window disrupts the
 * coordinator and was observed causing wrong-agent assignments (job
 * 2bcf587a). Wait at least this long after the latest task completion
 * before flagging the run as stuck.
 */
const STALE_RUN_GRACE_MS = 90_000;
/**
 * Grace period before nudging a coordinator whose active run still has no
 * tasks at all (issue #315). Planning legitimately produces nothing on the
 * task board, so this has to clear the coordinator's own patience window --
 * same 15 minutes as the planner ceiling above -- or the watchdog interrupts
 * the very turn that was about to create the first task.
 */
const TASKLESS_RUN_GRACE_MS = 15 * 60 * 1000;
// A failed-task event wakes the coordinator immediately. Give that live turn
// time to inspect, retry or escalate the failure before the watchdog labels it
// unhandled and queues a second, already-obsolete recovery turn.
const UNHANDLED_FAILURE_GRACE_MS = 90_000;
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
  // Per-job cap (#29): a job may set team.config.maxResumeAttempts, including
  // 0 to forbid auto-resume entirely. resumeBudgetExhausted honours it.
  if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) return false;
  if (!job.orchestrator?.lastResumedAt) return true;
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

function syncJobSnapshot(target: Job, source: Job): void {
  Object.assign(target, source);
}

function resumeLimitAttentionAt(job: Job): string | undefined {
  if (job.orchestrator?.bailedOutAt) return job.orchestrator.bailedOutAt;
  if (
    job.orchestrator?.needsOperatorAt &&
    job.orchestrator.needsOperatorReason?.startsWith("Resume blocked by maxResumeAttempts=")
  ) {
    return job.orchestrator.needsOperatorAt;
  }
  return undefined;
}

async function reconcileResumeAttention(job: Job, log: TaggedLogger): Promise<boolean> {
  const resumeAttentionAt = resumeLimitAttentionAt(job);
  if (!resumeAttentionAt) return true;

  return withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "active") return false;

    const currentAttentionAt = resumeLimitAttentionAt(currentJob);
    if (!currentAttentionAt) {
      syncJobSnapshot(job, currentJob);
      return true;
    }
    if (currentJob.orchestrator?.pendingReview) return false;

    const [tasks, activities] = await Promise.all([
      listTasks(job.id),
      listActivities(job.id),
    ]);
    if (!hasSupersedingWork(currentAttentionAt, tasks, activities)) return false;

    currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
    currentJob.updatedAt = new Date().toISOString();
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.info(
      { evt: "resume-attention-superseded", job: job.id },
      "live work superseded the resume attention alert",
    );
    return true;
  });
}

async function clearCompletedResumeAttention(job: Job, log: TaggedLogger): Promise<boolean> {
  if (job.status !== "completed" || !resumeLimitAttentionAt(job)) return false;

  return withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (
      !currentJob
      || currentJob.status !== "completed"
      || !resumeLimitAttentionAt(currentJob)
    ) {
      if (currentJob) syncJobSnapshot(job, currentJob);
      return false;
    }

    const [runs, tasks] = await Promise.all([
      listRuns(job.id),
      listTasks(job.id),
    ]);
    if (!classifyTerminal(runs, tasks).allClean) return false;

    currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
    currentJob.updatedAt = new Date().toISOString();
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.info(
      { evt: "completed-resume-attention-cleared", job: job.id },
      "cleared stale resume-limit attention from a clean completed job",
    );
    return true;
  });
}

async function clearSupersededResumeRequest(job: Job, log: TaggedLogger): Promise<void> {
  const since = job.orchestrator?.needsResumeSince;
  if (!job.orchestrator?.needsResume || !since) return;

  await withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob?.orchestrator?.needsResume || currentJob.status !== "active") return;
    const currentSince = currentJob.orchestrator.needsResumeSince;
    const [tasks, runs, activities] = await Promise.all([
      listTasks(job.id),
      listRuns(job.id),
      listActivities(job.id),
    ]);
    if (!hasProgressAfter(currentSince, tasks, activities, runs)) return;

    currentJob.orchestrator = {
      ...currentJob.orchestrator,
      needsResume: false,
      needsResumeReason: undefined,
      needsResumeSince: undefined,
    };
    currentJob.updatedAt = new Date().toISOString();
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.info(
      { evt: "resume-request-superseded", job: job.id },
      "new coordinator progress cleared a stale resume request",
    );
  });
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

/**
 * Bubble a "Needs attention" notification into the chat the job is currently
 * talking to (`resolveJobOperatorSession`: whoever last resumed or answered it,
 * else the chat it was created in). Mirrors the `job_request_input`
 * pattern: same `[[e:job-needs-input]]` marker (so the UI's existing
 * JobNeedsInputCard renders it, `SYNTHETIC_USER_MESSAGE_PREFIXES`
 * already includes it, and main's prompt-skill already knows it). Uses
 * `deliver: true` because the attention state is *not* a question the
 * operator is actively waiting for -- main needs to wake up and surface
 * the situation in chat, otherwise the operator only sees the badge by
 * chance.
 *
 * Idempotency: caller is expected to gate on `operatorBubbleAt`.
 * Returns true if the dispatch succeeded; false if it threw or no
 * calling session was recorded (the in-tray alert via `alertOperator`
 * is the fallback for the no-calling-session case).
 */
async function bubbleAttentionToCaller(
  job: Job,
  subagentRun: SubagentRun | undefined,
  opts: { headline: string; reason: string; recommendedActions: string[] },
  log: TaggedLogger,
): Promise<boolean> {
  const callingSession = resolveJobOperatorSession(job);
  if (!subagentRun) {
    log.warn({ evt: "attention-bubble-no-subagent-run", job: job.id }, "subagent runtime not wired");
    return false;
  }
  if (!callingSession) {
    log.warn({ evt: "attention-bubble-no-calling-session", job: job.id }, "no createdBySession recorded");
    return false;
  }
  const body =
    `[[e:job-needs-input]] {"jobId":"${job.id}"}\n\n` +
    `**Job "${job.title}" needs your attention.**\n\n` +
    `${opts.headline}\n\n` +
    `Reason: ${opts.reason}\n\n` +
    opts.recommendedActions.map((a, i) => `${i + 1}. ${a}`).join("\n") +
    `\n\nExplain the situation to the operator in chat and ask them which option to take. ` +
    `Call \`job_status({jobId: "${job.id}"})\` first if you need the full attention payload. ` +
    `Once they decide:\n` +
    `- "retry" -> call \`job_resume({jobId: "${job.id}", reason: "<what was fixed>"})\` to clear the flags and arm a fresh coordinator run.\n` +
    `- "close" -> call \`job_close({jobId: "${job.id}", summary: "..."})\` to mark it done and clear the badge.\n` +
    `- "cancel" -> call \`job_cancel({jobId: "${job.id}", reason: "..."})\` if they want to abandon the work entirely.`;
  // Pass neither `deliver` nor `channel`. The runtime default fires a turn
  // without requiring a channel hint (which is mandatory only when
  // deliver:true is explicit and the install has more than one channel
  // configured -- the first cut of this code tripped on that and lost the
  // bubble entirely with "Channel is required when multiple channels are
  // configured: telegram, email"). See engram/events/2026/05/15.md for
  // the decision tree on deliver/channel pairings.
  try {
    await subagentRun({
      sessionKey: callingSession,
      message: body,
      idempotencyKey: `job-attention:${job.id}:${randomUUID()}`,
    });
    log.info(
      { evt: "attention-bubbled", job: job.id, session: callingSession },
      opts.headline,
    );
    return true;
  } catch (err: any) {
    log.warn(
      { evt: "attention-bubble-failed", job: job.id, session: callingSession },
      err?.message ?? String(err),
    );
    return false;
  }
}

async function pauseForOperatorSteering(
  job: Job,
  sessionKey: string,
  reason: string,
  log: TaggedLogger,
): Promise<void> {
  const nowIso = new Date().toISOString();
  job.orchestrator = {
    ...job.orchestrator,
    needsResume: false,
    needsResumeReason: undefined,
    needsResumeSince: undefined,
    needsOperatorAt: job.orchestrator?.needsOperatorAt ?? nowIso,
    needsOperatorReason: job.orchestrator?.needsOperatorReason ?? reason,
  };
  job.updatedAt = nowIso;
  await saveJob(job);
  log.infoDedup(
    { evt: "operator-steering-pause", job: job.id, session: sessionKey, sig: `${job.id}:${sessionKey}` },
    reason,
  );
}

async function resetTask(job: Job, task: Task, _tasks: Task[], reason: string, log: TaggedLogger): Promise<void> {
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

  // Atomic single-row reset. The old `saveTasks(job.id, tasks)` rewrote the whole
  // array; an orchestrator reset racing a worker's concurrent task_complete could
  // reinsert a stale snapshot and clobber the completion (job 005b8509 class).
  await updateTaskFields(job.id, task.id, {
    status: task.status,
    assignedTo: undefined,
    claimedAt: undefined,
    completedAt: undefined,
    sessionKey: undefined,
    result: undefined,
    ...(wasPlanning ? { plan: undefined, planApprovedBy: undefined } : {}),
    recoveryAttempts: task.recoveryAttempts,
  });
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

  // Name the dispatch route explicitly. A task reset to "approved" keeps its
  // approved plan, and a coordinator recovering a planApproval job otherwise
  // reaches for task_submit_plan -- which correctly refuses an approved task,
  // leaving the recovery with nowhere to go (#371).
  const route = task.status === "approved"
    ? `Its plan is already approved -- do NOT submit another plan. Re-dispatch it directly with task_spawn_worker, or resume the prior worker session and tell it to call task_claim.`
    : `Re-dispatch it with task_spawn_worker, or resume the prior worker session and tell it to call task_claim.`;

  const msgs = await listMessages(job.id);
  msgs.push({
    id: randomUUID(),
    jobId: job.id,
    fromAgentId: AGENT,
    toAgentId: job.team.coordinator.agentId,
    subject: `Auto-recovered: ${task.title} (attempt ${attempt})`,
    body: `${reason}\n\nThe task is now "${task.status}" and ready for re-assignment. ${route}\n\nRecovery attempt: ${attempt}. ${ladder}`,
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
 * Sets `lastResumedAt` and bumps `resumeAttempts`. The resume request remains
 * armed until a later reconciliation sees durable run/task progress. This
 * prevents a terminal-looking planning phase from completing the job in the
 * gap between queueing the coordinator and its first state write (#150).
 */
/**
 * Resume was asked for, but the job has no run it could legitimately resume
 * into: no active run carrying a coordinator session, and no pending or
 * approved task naming a run that exists.
 *
 * Park it in front of the operator rather than dispatching. `needsResume` is
 * cleared deliberately -- the condition is structural, so leaving it armed
 * would re-enter this path every tick and never change the outcome.
 */
async function parkResumeWithNoRunnableRun(
  job: Job,
  subagentRun: SubagentRun,
  log: TaggedLogger,
  runCount: number,
): Promise<boolean> {
  const headline =
    `Job "${job.title}" cannot resume: it has no runnable run left. ` +
    "Its runs and tasks are all in a finished or cancelled state.";
  if (!job.orchestrator?.needsOperatorAt && !job.orchestrator?.operatorAlertedAt) {
    await alertOperator(job, headline);
  }
  let bubbled = false;
  if (!job.orchestrator?.operatorBubbleAt) {
    bubbled = await bubbleAttentionToCaller(
      job,
      subagentRun,
      {
        headline,
        reason:
          job.orchestrator?.needsResumeReason ||
          "Resume found no active run and no pending task to resume into.",
        recommendedActions: [
          "Retry: I'll call job_resume to revive the cancelled runs and tasks, then pick the work back up.",
          "Close: I'll call job_close to accept what finished and clear the badge.",
          "Cancel: I'll call job_cancel to abandon what is left.",
        ],
      },
      log,
    );
  }
  const nowIso = new Date().toISOString();
  await withJobLock(job.id, async () => {
    const latest = await getJob(job.id);
    if (!latest || latest.status !== "active") return;
    latest.orchestrator = {
      ...latest.orchestrator,
      needsResume: false,
      needsResumeReason: undefined,
      needsResumeSince: undefined,
      needsOperatorAt: latest.orchestrator?.needsOperatorAt ?? nowIso,
      needsOperatorReason:
        latest.orchestrator?.needsOperatorReason ??
        "Resume found no runnable run: every run and task is finished or cancelled.",
      operatorAlertedAt: latest.orchestrator?.operatorAlertedAt ?? nowIso,
      operatorBubbleAt: latest.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
    };
    latest.updatedAt = nowIso;
    await saveJob(latest);
    syncJobSnapshot(job, latest);
  });
  log.warn(
    { evt: "resume-no-runnable-run", job: job.id, runs: String(runCount) },
    "resume requested but no active run and no pending task named an existing run",
  );
  return false;
}

export async function resumeJob(job: Job, subagentRun: SubagentRun, log: TaggedLogger): Promise<boolean> {
  const currentJob = await getJob(job.id);
  if (!currentJob) return false;
  syncJobSnapshot(job, currentJob);
  if (job.status !== "active") {
    await clearCompletedResumeAttention(job, log);
    log.info(
      { evt: "resume-skipped-terminal-job", job: job.id, status: job.status },
      "resume request ignored because the job is no longer active",
    );
    return false;
  }

  // Load governor (#138 Phase 3): at shed/halt (enforce mode) hold resumes.
  // Checked here rather than in the tick because job.healthCheck (the UI's
  // 15s poll) calls resumeJob independently. Returning false BEFORE any flag
  // mutation leaves needsResume/needsResumeSince armed and consumes no
  // resume budget -- the next tick after pressure clears retries naturally.
  const governor = await governorCheck("job-resume");
  if (governor && !governor.allow) {
    log.info(
      { evt: "resume-held-by-governor", job: job.id },
      "memory pressure: resume deferred by the load governor",
    );
    return false;
  }

  // Provider capacity: same contract as the governor above. Resuming into a
  // fully rate-limited instance dispatches a coordinator turn that dies on its
  // first model call, and three of those exhaust the budget and bail the job
  // out over a condition that clears by itself. Returning false here leaves
  // needsResume armed and spends no budget, so the tick after the cooldown
  // expires resumes normally.
  //
  // A hold with no retryAt is NOT a wait: every account is unusable for a
  // reason waiting will not fix (disabled, billing, revoked auth). Fall through
  // and let the existing budget-and-escalate path put it in front of the
  // operator, which is the correct outcome for a condition with no clock on it.
  const capacityHold = await providerCapacityHold();
  if (capacityHold && capacityHold.retryAt !== null) {
    const retryAtIso = new Date(capacityHold.retryAt).toISOString();
    log.info(
      {
        evt: "resume-held-by-provider-capacity",
        job: job.id,
        retryAt: retryAtIso,
        waitMin: String(Math.max(1, Math.round((capacityHold.retryAt - Date.now()) / 60_000))),
      },
      "every provider is rate-limited: resume deferred until capacity returns",
    );
    // Surface the wait on the job so job_status reads "waiting until HH:MM"
    // rather than looking idle. Written only on change: the tick revisits every
    // active job every 30 seconds, and an unconditional write would rewrite
    // every held job's record for the length of the outage.
    if (job.orchestrator?.waitingOnProviderUntil !== retryAtIso) {
      await withJobLock(job.id, async () => {
        const latest = await getJob(job.id);
        if (!latest || latest.status !== "active") return;
        latest.orchestrator = { ...latest.orchestrator, waitingOnProviderUntil: retryAtIso };
        latest.updatedAt = new Date().toISOString();
        await saveJob(latest);
        syncJobSnapshot(job, latest);
      });
    }
    return false;
  }

  // Chain-scoped capacity, asked after the cheap question said yes (#505), on
  // EVERY resume including the first. It was once gated on a resume having
  // already been spent, which meant the first dispatch of a recovery cycle --
  // the one a task reset fires, carrying the whole coordinator context -- was
  // the only one never asked (Zendesk 2666). The instance-wide check
  // above is the reported loop: every model in the coordinator's chain cooled
  // down, one free account on an unrelated provider, so it reports available
  // and the next attempt dies on its first model call. This resolves the chain
  // the turn would actually walk and asks canon about each account on it.
  //
  // Two outcomes, both written to the trail so forensics can find them:
  //  - a bounded hold (retryAt set): wait exactly as the instance-wide hold
  //    does, with the same waitingOnProviderUntil so job_status reads the wait;
  //  - no window at all (retryAt null): every account in the chain is unusable
  //    for a reason waiting will not fix. Do NOT wait. Fall through to the
  //    budget-and-escalate path below; "held for ever" must never be the
  //    reading of this event.
  const chainHold = await chainCapacityHold({
    agentId: job.team.coordinator.agentId,
    sessionKey: job.team.coordinator.sessionKey ?? null,
  });
  if (chainHold) {
    const retryAtIso = chainHold.retryAt === null ? null : new Date(chainHold.retryAt).toISOString();
    log.info(
      {
        evt: "resume-held-by-chain-capacity",
        scope: "chain",
        job: job.id,
        chain: chainHold.chain.join(","),
        retryAt: retryAtIso ?? "none",
        ...(retryAtIso
          ? { waitMin: String(Math.max(1, Math.round((chainHold.retryAt! - Date.now()) / 60_000))) }
          : { next: "budget-and-escalate" }),
      },
      retryAtIso
        ? "every account on this job's model chain is unusable: resume deferred until the chain's soonest cooldown expires"
        : "every account on this job's model chain is unusable and none carries a window: not waiting, escalating through the resume budget",
    );
    if (retryAtIso) {
      // Give back the attempt that bought nothing (Zendesk 2666). Reaching here
      // means a dispatch has already gone out and the chain is exhausted again,
      // so that attempt was spent discovering a throttle rather than doing the
      // work. Keyed on `lastResumedAt`, so a long outage refunds it once rather
      // than once per thirty-second tick, and floored at zero. A run that died
      // on the WORK leaves the chain healthy, takes no hold, never reaches this
      // line, and stays charged.
      const spentAt = job.orchestrator?.lastResumedAt;
      const refundDue = !!spentAt && job.orchestrator?.refundedResumeAt !== spentAt;
      if (refundDue || job.orchestrator?.waitingOnProviderUntil !== retryAtIso) {
        await withJobLock(job.id, async () => {
          const latest = await getJob(job.id);
          if (!latest || latest.status !== "active") return;
          const refundHere =
            !!spentAt
            && latest.orchestrator?.refundedResumeAt !== spentAt
            && latest.orchestrator?.lastResumedAt === spentAt;
          const attempts = latest.orchestrator?.resumeAttempts ?? 0;
          const refunded = Math.max(0, attempts - 1);
          latest.orchestrator = {
            ...latest.orchestrator,
            waitingOnProviderUntil: retryAtIso,
            ...(refundHere ? { resumeAttempts: refunded, refundedResumeAt: spentAt } : {}),
          };
          latest.updatedAt = new Date().toISOString();
          await saveJob(latest);
          syncJobSnapshot(job, latest);
          if (refundHere) {
            log.info(
              { evt: "resume-attempt-refunded", job: job.id, attempts: String(refunded), scope: "chain" },
              "the last resume died on provider capacity, not on the work: attempt returned to the budget",
            );
          }
        });
      }
      return false;
    }
  }

  // Authoritative per-job resume cap (#29). Every resume path funnels through
  // here -- the orchestrator timer, the job.healthCheck RPC, and startup
  // recovery -- so enforcing the budget at this chokepoint guarantees a job
  // that set maxResumeAttempts (e.g. 0) is never auto-resumed past its limit,
  // regardless of which caller fired. On refusal: clear needsResume, alert the
  // operator once, and park the job (needsOperatorAt) instead of resuming.
  if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) {
    const cap = resolveMaxResumeAttempts(job, MAX_RESUME_ATTEMPTS);
    const trayMsg =
      cap === 0
        ? `Job "${job.title}" needs to resume but its safety config disables automatic resume (maxResumeAttempts=0). Paused for your action.`
        : `Job "${job.title}" hit its resume limit (${cap}). Paused for your action.`;
    if (!job.orchestrator?.needsOperatorAt && !job.orchestrator?.operatorAlertedAt) {
      await alertOperator(job, trayMsg);
    }
    let bubbled = false;
    if (!job.orchestrator?.operatorBubbleAt) {
      bubbled = await bubbleAttentionToCaller(
        job,
        subagentRun,
        {
          headline: trayMsg,
          reason: job.orchestrator?.needsResumeReason || "Coordinator could not resume.",
          recommendedActions: [
            "Retry: I'll call job_resume once you tell me what was fixed.",
            "Close: I'll call job_close to mark it done and clear the badge.",
            "Cancel: I'll call job_cancel to abandon the work.",
          ],
        },
        log,
      );
    }
    const nowIso = new Date().toISOString();
    const parked = await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest || latest.status !== "active") {
        if (latest) syncJobSnapshot(job, latest);
        return false;
      }
      latest.orchestrator = {
        ...latest.orchestrator,
        needsResume: false,
        needsResumeReason: undefined,
        needsResumeSince: undefined,
        needsOperatorAt: latest.orchestrator?.needsOperatorAt ?? nowIso,
        needsOperatorReason:
          latest.orchestrator?.needsOperatorReason ?? `Resume blocked by maxResumeAttempts=${cap}.`,
        operatorAlertedAt: latest.orchestrator?.operatorAlertedAt ?? nowIso,
        operatorBubbleAt: latest.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
      };
      latest.updatedAt = nowIso;
      await saveJob(latest);
      syncJobSnapshot(job, latest);
      return true;
    });
    if (!parked) {
      log.info(
        { evt: "resume-cap-attention-skipped-terminal-job", job: job.id, status: job.status },
        "resume-limit attention was not stored because the job completed",
      );
      return false;
    }
    log.warn({ evt: "resume-blocked-by-cap", job: job.id, cap: String(cap) }, "per-job resume cap reached");
    return false;
  }

  await ensureJobWorkspace(job);

  const reason = job.orchestrator?.needsResumeReason ?? "Unknown";
  const tasks = await listTasks(job.id);
  const pendingTasks = tasks.filter((task) => ["pending", "approved"].includes(task.status));

  // Prefer injecting into the existing coordinator session if there is an
  // active run with a live coordinatorSessionKey. Spawning a new session
  // mid-run loses context and is what the old "label collision" workarounds
  // were patching around.
  const allRuns = await listRuns(job.id);
  const activeRuns = allRuns.filter((r) => r.status === "active" && r.coordinatorSessionKey);
  // Prefer the active run. Failing that, take the newest run that has a
  // coordinator session at all, so the coordinator resumes WITH its context
  // rather than in a fresh session.
  //
  // "No active run and no pending task" is not the same as "nothing to resume
  // into", which is what an earlier version of this guard assumed and what
  // broke #150: an approved plan whose planning run has already finished has
  // neither, and resuming is exactly what has to happen next so the build can
  // start. A terminal run is still a real run with real history.
  const newestRunWithCoordinator = [...allRuns]
    .filter((r) => r.coordinatorSessionKey)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
  const existingSessionKey =
    activeRuns[0]?.coordinatorSessionKey ?? newestRunWithCoordinator?.coordinatorSessionKey;

  // A resume has to land in a run that EXISTS. This used to fall back to
  // `resume-${randomUUID()}` when there was no active run and no pending task
  // to read a run id from, which spawned a coordinator bound to a run that was
  // never created: nothing to claim, no run to complete, no worker. The job
  // then sat dead forever while resume reported success -- found by the
  // shakedown suite on mai, 2026-08-16, on a job whose run and tasks were
  // cancelled underneath an active job.
  //
  // There is no honest synthetic answer here. Having nothing runnable to resume
  // into is a condition to put in front of the operator, not to paper over.
  // No coordinator session exists yet, so one has to be spawned. The run it is
  // keyed to must be a REAL run: the old `resume-${randomUUID()}` fallback
  // invented one, which produced a coordinator with no run to work in and no
  // task to claim (#386). A pending task names the run it belongs to; failing
  // that the newest run is the honest answer, and #150 depends on it -- an
  // approved plan whose planning run is `done` and carries no coordinator
  // session still has to start its build somewhere real.
  const knownRunIds = new Set(allRuns.map((run) => run.id));
  const resumeRunId = existingSessionKey
    ? undefined
    : (pendingTasks.find((task) => task.runId && knownRunIds.has(task.runId))?.runId ??
      [...allRuns].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )[0]?.id);
  // Only a job with no runs at all has nowhere to go.
  if (!existingSessionKey && !resumeRunId) {
    return await parkResumeWithNoRunnableRun(job, subagentRun, log, allRuns.length);
  }

  const resumePrompt = await buildJobResumePrompt(job, pendingTasks, existingSessionKey, reason);

  let targetSessionKey: string;
  let agentId: string | undefined;
  if (existingSessionKey) {
    targetSessionKey = existingSessionKey;
  } else {
    targetSessionKey = makeCoordinationSessionKey(
      job.team.coordinator.agentId,
      job.id,
      resumeRunId as string,
    );
    agentId = job.team.coordinator.agentId;
  }

  // Claim the attempt BEFORE dispatching (Zendesk 2666). The budget check at
  // the top of this function reads the job handed in, outside any lock, so two
  // health-check passes on the same tick both saw attempts=2 against a cap of
  // 3, both passed, and both injected -- 170ms apart, to attempt 4. Counting
  // after the dispatch cannot prevent that; the second injection has already
  // gone out. So the counter is the reservation: re-read under the lock, refuse
  // if the budget went while we were deciding, and only then dispatch.
  const attemptClaimed = await withJobLock(job.id, async () => {
    const latest = await getJob(job.id);
    if (!latest || latest.status !== "active") {
      if (latest) syncJobSnapshot(job, latest);
      return false;
    }
    if (resumeBudgetExhausted(latest, MAX_RESUME_ATTEMPTS)) return false;
    latest.orchestrator = {
      ...latest.orchestrator,
      resumeAttempts: (latest.orchestrator?.resumeAttempts ?? 0) + 1,
    };
    latest.updatedAt = new Date().toISOString();
    await saveJob(latest);
    syncJobSnapshot(job, latest);
    return true;
  });
  if (!attemptClaimed) {
    log.info(
      { evt: "resume-attempt-not-claimed", job: job.id, session: targetSessionKey },
      "another pass claimed the resume budget first, or the job left active; not dispatching",
    );
    return false;
  }

  try {
    await subagentRun({
      sessionKey: targetSessionKey,
      message: resumePrompt,
      ...(agentId ? { agentId } : {}),
      idempotencyKey: randomUUID(),
    });
  } catch (err: any) {
    // Give the attempt back: before the reservation a dispatch that threw cost
    // nothing, and that stays true.
    await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest) return;
      latest.orchestrator = {
        ...latest.orchestrator,
        resumeAttempts: Math.max(0, (latest.orchestrator?.resumeAttempts ?? 1) - 1),
      };
      latest.updatedAt = new Date().toISOString();
      await saveJob(latest);
      syncJobSnapshot(job, latest);
    });
    log.error(
      { evt: "resume-dispatch-failed", job: job.id, session: targetSessionKey, error: err?.message ?? String(err) },
      reason,
    );
    return false;
  }

  const recorded = await withJobLock(job.id, async () => {
    const latest = await getJob(job.id);
    if (!latest || latest.status !== "active") {
      if (latest) syncJobSnapshot(job, latest);
      return false;
    }
    const resumedAt = new Date().toISOString();
    latest.orchestrator = {
      ...latest.orchestrator,
      lastResumedAt: resumedAt,
      // The attempt was already counted by the reservation above.
      // The chain gate said the recorded cooldowns have expired and the
      // dispatch went out on that answer; it is not a report that the
      // provider was probed.
      waitingOnProviderUntil: undefined,
    };
    latest.updatedAt = resumedAt;
    await saveJob(latest);
    syncJobSnapshot(job, latest);
    return true;
  });
  if (!recorded) {
    log.info(
      { evt: "resume-result-discarded-terminal-job", job: job.id, status: job.status },
      "coordinator resume returned after the job completed; terminal state preserved",
    );
    return false;
  }

  log.info(
    {
      evt: "resume-dispatched",
      job: job.id,
      session: targetSessionKey,
      attempt: String(job.orchestrator?.resumeAttempts ?? 0),
      mode: existingSessionKey ? "inject" : "spawn",
    },
    reason,
  );
  return true;
}

/**
 * Detect runs that went zombie because the coordinator spawn never landed:
 * `run.status === "active"` + a `coordinatorSessionKey` was written + age >
 * grace period + zero tasks ever attached + no session file on disk for the
 * recorded key. That combination is the issue-#69 invariant violation -- the
 * orchestrator pre-allocated the session key, the spawn call silently failed
 * (or no browser tab was open to drive it), and the run has been parked
 * "active with nothing in it" forever.
 *
 * On detection: fail the run with a clear summary, then bubble a
 * `[[e:job-needs-input]]` message back to the job's creating session via
 * subagentRun. That makes the failure visible in the SAME chat the operator
 * is sitting in (not just the job's in-app message tray) and reuses the
 * shared nano-jobs handling for that marker -- the operator can choose
 * to close or recreate, same affordance as any other coordinator escalation.
 * The existing auto-complete branch closes the job naturally on the next
 * tick because the only run is now terminal.
 *
 * Returns true if a zombie run was reaped (caller should skip the rest of
 * the checks for this tick -- the state has changed and we want a fresh
 * read on the next pass).
 */
async function reapZombieRuns(
  job: Job,
  runs: import("../../orchestration/types.js").Run[],
  tasks: Task[],
  subagentRun: SubagentRun | undefined,
  log: TaggedLogger,
): Promise<boolean> {
  const now = Date.now();
  for (const run of runs) {
    if (run.status !== "active") continue;
    if (!run.coordinatorSessionKey) continue;
    const ageMs = now - new Date(run.createdAt).getTime();
    if (ageMs < STALE_RUN_GRACE_MS) continue;
    if (tasks.some((t) => t.runId === run.id)) continue;
    // Final gate: a real (even if briefly idle) coordinator would have a
    // session entry. transcriptAgeMs returns null when the session store
    // has no entry for the key -- i.e. the spawn never produced a session.
    if (transcriptAgeMs(run.coordinatorSessionKey) !== null) continue;

    const ageMin = Math.round(ageMs / 60_000);
    const reason =
      `Coordinator spawn never started (run ${run.id}, age ${ageMin}m, no session, no tasks).`;
    log.warn(
      { evt: "zombie-active-run", job: job.id, run: run.id, ageMin: String(ageMin) },
      reason,
    );
    await updateRun(run.id, {
      status: "failed",
      summary: "Coordinator spawn never started -- run produced no work.",
    });

    // Bubble to the calling session using the same marker + shape
    // job_request_input uses. The caller's nano-jobs prompt already knows how to
    // surface that marker as an actionable card to the operator; reusing
    // it means zero new UI work and identical UX to a healthy coordinator
    // escalation. We do NOT set pendingReview here because pendingReview
    // is for "coordinator alive, waiting on a decision" -- a dead coord
    // can't be resumed, so the next tick's auto-complete is what closes
    // the job; the operator's choice is to either let it close or
    // recreate from chat.
    const callingSession = resolveJobOperatorSession(job);
    if (subagentRun && callingSession) {
      const body =
        `[[e:job-needs-input]] {"jobId":"${job.id}"}\n\n` +
        `**Job "${job.title}" could not start.**\n\n` +
        `${reason}\n\n` +
        `The run has been marked failed and the job will close. Tell the operator and ask:\n` +
        `1. Recreate the job with the same instruction? (call job_create again)\n` +
        `2. Or drop it?\n\n` +
        `Do NOT call job_provide_input for this -- there is no live coordinator to resume.`;
      void subagentRun({
        sessionKey: callingSession,
        message: body,
        deliver: false,
        idempotencyKey: `zombie-run:${run.id}:${randomUUID()}`,
      }).catch((err: any) => {
        log.warn(
          { evt: "zombie-run-bubble-failed", job: job.id, run: run.id, calling: callingSession },
          err?.message ?? String(err),
        );
      });
    } else if (!callingSession) {
      // No calling session recorded -- fall back to the in-job operator
      // alert tray so the failure isn't silent.
      await alertOperator(
        job,
        `Job "${job.title}" could not start: ${reason}. No calling session was recorded, so this notice goes only to the job's message tray.`,
      );
    }
    return true;
  }
  return false;
}

export async function checkJob(
  job: Job,
  log: TaggedLogger,
  subagentRun?: SubagentRun,
): Promise<void> {
  // Hard stop: the orchestrator already gave up on this job. Do not poll,
  // do not spawn, do not log "idle coordinator" once per tick (that line
  // alone burned through one instance's quota overnight). Sticky across restarts;
  // an operator must clear `bailedOutAt` to re-arm the loop.
  if (job.orchestrator?.bailedOutAt) {
    if (!(await reconcileResumeAttention(job, log))) return;
  }

  // Same hard stop for a job that closed dirty (terminal with failed work) and
  // is awaiting operator attention (#29). Don't auto-complete, resume, or spawn.
  if (job.orchestrator?.needsOperatorAt) {
    if (!(await reconcileResumeAttention(job, log))) return;
  }

  // Pending operator input: the coordinator hit a decision only the operator
  // can make and bubbled it to the calling thread via job_request_input. The
  // job is parked AWAITING the operator -- by design. Do nothing: no
  // auto-complete (it is NOT done), no reap, no stale-active resume (that
  // would just re-block on the same unmet dependency). job_provide_input
  // clears pendingReview and arms needsResume when the operator answers.
  if (job.orchestrator?.pendingReview) {
    log.infoDedup(
      { evt: "job-pending-review", job: job.id, sig: job.id },
      "awaiting operator input; orchestrator standing by",
    );
    return;
  }

  // An explicit resume request outranks terminal-looking work. This is the
  // answered-approval hand-off: the planning run may already be done, but the
  // coordinator still has to consume the answer and start the execution phase.
  // Reconcile first so genuine progress can retire a stale request; otherwise
  // leave it armed for the service's resume dispatcher below (#150).
  if (job.orchestrator?.needsResume) {
    await clearSupersededResumeRequest(job, log);
    if (job.orchestrator?.needsResume) return;
  }

  const tasks = await listTasks(job.id);
  const runs = await listRuns(job.id);
  const activities = await listActivities(job.id);
  const now = Date.now();

  // Auto-complete only when terminal AND clean (#29). A job whose runs ended
  // with failures must NOT silently flip to `completed` -- that is the "appeared
  // completed while internal state was dirty" symptom. Park it for the operator.
  {
    const term = classifyTerminal(runs, tasks);
    if (term.allClean) {
      // The snapshots above can race with job_request_input/job_provide_input.
      // Re-read under the same per-job lock those tools use before committing
      // a terminal transition, otherwise a stale whole-row save can erase a
      // newly raised review or an answered review's resume request.
      await withJobLock(job.id, async () => {
        const currentJob = await getJob(job.id);
        if (!currentJob || currentJob.status !== "active") return;
        if (currentJob.orchestrator?.pendingReview || currentJob.orchestrator?.needsResume) {
          syncJobSnapshot(job, currentJob);
          return;
        }

        const [currentRuns, currentTasks] = await Promise.all([
          listRuns(job.id),
          listTasks(job.id),
        ]);
        if (!classifyTerminal(currentRuns, currentTasks).allClean) {
          syncJobSnapshot(job, currentJob);
          return;
        }

        currentJob.status = "completed";
        // Clean completion clears any stale operator-attention flag so the
        // finished job does not keep showing "Needs attention" (dd90e750).
        currentJob.orchestrator = clearOperatorAttention(currentJob.orchestrator);
        currentJob.updatedAt = new Date().toISOString();
        await saveJob(currentJob);
        syncJobSnapshot(job, currentJob);
        log.info({ evt: "job-auto-completed", job: job.id }, "all runs done");
      });
      return;
    }
    if (term.allTerminal && term.hasFailures) {
      const nowIso = new Date().toISOString();
      const reason = "Job finished with failed runs; not marking complete.";
      const trayMsg = `Job "${job.title}" finished but some runs failed. It needs your review before it can be considered done.`;
      // alertOperator currently re-spams the in-job tray on every tick
      // (no idempotency check at this site). Gate at least the chat
      // bubble so main isn't re-prodded every 30s; tray-level dedup is
      // a separate ticket.
      if (!job.orchestrator?.needsOperatorAt) {
        await alertOperator(job, trayMsg);
      }
      let bubbled = false;
      if (!job.orchestrator?.operatorBubbleAt) {
        bubbled = await bubbleAttentionToCaller(
          job,
          subagentRun,
          {
            headline: trayMsg,
            reason,
            recommendedActions: [
              "Retry: I'll call job_resume so the coordinator picks the failed runs back up.",
              "Close: I'll call job_close to accept the partial result and clear the badge.",
              "Cancel: I'll call job_cancel to abandon what's left.",
            ],
          },
          log,
        );
      }
      job.orchestrator = {
        ...job.orchestrator,
        needsOperatorAt: nowIso,
        needsOperatorReason: reason,
        operatorBubbleAt: job.orchestrator?.operatorBubbleAt ?? (bubbled ? nowIso : undefined),
      };
      job.updatedAt = nowIso;
      await saveJob(job);
      log.warn({ evt: "job-dirty-terminal", job: job.id }, reason);
      return;
    }
  }

  // Zombie-run watchdog (issue #69). If a run has been parked active with
  // a coordinator session key but no on-disk session and no tasks past the
  // grace period, fail it and bubble the failure to the creating chat.
  // Returning here lets the next tick see the updated state cleanly.
  if (await reapZombieRuns(job, runs, tasks, subagentRun, log)) return;

  let needsResume = false;
  let resumeReason = "";
  let resumeTrigger: OrchestratorResumeTrigger | null = null;

  for (const task of tasks) {
    if (task.status !== "claimed" || !task.claimedAt) continue;
    const age = now - new Date(task.claimedAt).getTime();
    if (age < CLAIMED_TIMEOUT_MS) continue;

    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    if (latest && now - new Date(latest.timestamp).getTime() < RECENT_ACTIVITY_MS) continue;

    // Worker-liveness gate: a compile/build worker runs long single
    // turns that produce no task-board activity but DO keep writing to
    // the session transcript (every tool call appends). If the
    // transcript was touched within the liveness window, the worker is
    // alive -- skip the reap. This is the deterministic fix for the
    // false "agent likely died" respawn (job cfc7d92a); the proof-of-
    // life task_log prompt in the worker skill narrows the gaps further
    // but the transcript mtime is what actually prevents the duplicate.
    if (task.sessionKey) {
      const tAge = transcriptAgeMs(task.sessionKey);
      if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
        log.infoDedup(
          { evt: "task-worker-alive", job: job.id, task: task.id, sig: task.id, transcriptAgeSec: String(Math.round(tAge / 1000)) },
          "worker transcript fresh; deferring stuck-claimed recovery",
        );
        continue;
      }
    }

    // Operator-engaged gate: if a real user message is fresh in the
    // worker's transcript, the operator is driving this task directly.
    // Skip the auto-recovery -- the operator owns the conversation
    // until they pause for the full engagement window. The orchestrator's
    // max-attempt + operator-alert safety net still triggers if this
    // engagement gate keeps the task pinned past reasonable limits.
    if (task.sessionKey && isOperatorEngaged(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator is steering task "${task.title}" directly; auto-recovery paused.`,
        log,
      );
      return;
    }

    if (task.sessionKey && wasSessionInterruptedByOperator(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator interrupted task "${task.title}"; awaiting further instruction before auto-resume.`,
        log,
      );
      return;
    }

    const mins = Math.round(age / 60_000);
    // #502: "likely died" is a GUESS from liveness signals -- activity
    // recency, transcript mtime, operator engagement. The worker ledger holds
    // the answer when there is one, so consult it before guessing. A worker
    // that ended with a recorded terminal failure is a different animal from
    // a process that vanished: it deserves its own reason on the task, and
    // the coordinator deserves the real error rather than a death notice.
    //
    // With the release path in place this branch should rarely see a
    // terminalised worker at all; it still can when the ending was never
    // observed (gateway restart mid-flight, a hook that never fired), which is
    // exactly when telling the truth matters most.
    const classified = classifyStuckClaim({ workerSessionKey: task.sessionKey, taskId: task.id, mins });
    const reason = classified.reason;
    log.info(
      {
        evt: "task-stuck-claimed",
        job: job.id,
        task: task.id,
        ageMin: String(mins),
        classification: classified.classification,
      },
      reason,
    );
    await resetTask(job, task, tasks, reason, log);
    needsResume = true;
    resumeReason = reason;
    resumeTrigger = { kind: "task-reset", taskId: task.id };
  }

  for (const task of tasks) {
    if (task.status !== "planning") continue;
    const taskActivities = activities.filter((activity) => activity.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    const lastTime = latest ? new Date(latest.timestamp).getTime() : new Date(task.createdAt).getTime();
    if (now - lastTime < PLANNING_TIMEOUT_MS) continue;

    // Worker-liveness gate (same rationale as the claimed loop): a plan
    // agent doing deep discovery writes to its transcript continuously
    // even without task-board activity. Fresh transcript = alive.
    if (task.sessionKey) {
      const tAge = transcriptAgeMs(task.sessionKey);
      if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
        log.infoDedup(
          { evt: "task-worker-alive", job: job.id, task: task.id, sig: task.id, transcriptAgeSec: String(Math.round(tAge / 1000)) },
          "worker transcript fresh; deferring stuck-planning recovery",
        );
        continue;
      }
    }

    // Same engagement gate as for claimed tasks -- a planner the
    // operator is talking to should not be reset under them.
    if (task.sessionKey && isOperatorEngaged(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator is steering planning task "${task.title}" directly; auto-recovery paused.`,
        log,
      );
      return;
    }

    if (task.sessionKey && wasSessionInterruptedByOperator(task.sessionKey)) {
      await pauseForOperatorSteering(
        job,
        task.sessionKey,
        `Operator interrupted planning task "${task.title}"; awaiting further instruction before auto-resume.`,
        log,
      );
      return;
    }

    const reason = "Task stuck in planning (no activity for 10m)";
    log.info({ evt: "task-stuck-planning", job: job.id, task: task.id }, reason);
    await resetTask(job, task, tasks, reason, log);
    needsResume = true;
    resumeReason = reason;
    resumeTrigger = { kind: "task-reset", taskId: task.id };
  }

  for (const task of tasks) {
    if (task.status !== "failed") continue;
    const failedAt = task.completedAt ? new Date(task.completedAt).getTime() : 0;
    if (failedAt > 0 && now - failedAt < UNHANDLED_FAILURE_GRACE_MS) continue;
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
    resumeTrigger = { kind: "unhandled-failure", taskId: task.id };
  }

  if (!needsResume) {
    const pendingCount = tasks.filter((task) => ["pending", "approved"].includes(task.status)).length;
    const claimedCount = tasks.filter((task) => task.status === "claimed").length;
    if (pendingCount > 0 && claimedCount === 0) {
      const allRecent = activities.filter((activity) => now - new Date(activity.timestamp).getTime() < IDLE_THRESHOLD_MS);
      if (allRecent.length === 0) {
        needsResume = true;
        resumeReason = `${pendingCount} pending task(s) with no active work`;
        resumeTrigger = { kind: "idle-tasks" };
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
      resumeTrigger = { kind: "pending-runs" };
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
  //
  // Grace period: skip when the latest task completion is recent, because
  // the coordinator is almost certainly mid-turn planning the next batch
  // -- firing a "call run_complete" message at this point overrides what
  // the coordinator was about to do and causes wrong-agent assignments.
  if (!needsResume) {
    for (const run of runs) {
      if (run.status !== "active") continue;
      const runTasks = tasks.filter((task) => task.runId === run.id);
      if (runTasks.length === 0) continue;
      const inFlight = runTasks.filter((task) =>
        ["pending", "approved", "claimed", "planning"].includes(task.status),
      );
      if (inFlight.length > 0) continue;
      // Find the most recent terminal-task timestamp -- either completedAt
      // on a done/failed task, or claimedAt as a fallback. Include the job's
      // updatedAt because resuming an old terminal run deliberately reopens
      // coordinator work before any task has been retried. Without that
      // timestamp the watchdog immediately replays the run's old completion.
      let latestActivityMs = new Date(job.updatedAt).getTime();
      if (!Number.isFinite(latestActivityMs)) latestActivityMs = 0;
      for (const t of runTasks) {
        const ts = t.completedAt ?? t.claimedAt ?? t.createdAt;
        if (!ts) continue;
        const tsMs = new Date(ts).getTime();
        if (tsMs > latestActivityMs) latestActivityMs = tsMs;
      }
      if (latestActivityMs > 0 && now - latestActivityMs < STALE_RUN_GRACE_MS) continue;
      // The run is finalising: all its tasks are terminal, it is just waiting for
      // the coordinator to call run_complete. If the operator is engaged with /
      // interrupting the coordinator, back off (don't reap or nudge under them) --
      // but do NOT raise a needs-operator attention flag. There is no operator
      // ACTION pending here, and a flag set in this window sticks on the job after
      // it completes, leaving a finished job showing "Needs attention" (job
      // dd90e750). Attention is owned by the orchestrator + operator close/resume;
      // the cleanest fix is to never set the spurious flag. (The in-progress-task
      // steering pauses above still flag, because there the work is NOT done.)
      if (
        run.coordinatorSessionKey &&
        (wasSessionInterruptedByOperator(run.coordinatorSessionKey) ||
          isOperatorEngaged(run.coordinatorSessionKey))
      ) {
        log.infoDedup(
          { evt: "stale-active-operator-engaged", job: job.id, run: run.id, sig: `${job.id}:${run.id}` },
          `Operator engaged with finalising run ${run.id}; deferring auto-resume without flagging.`,
        );
        return;
      }
      needsResume = true;
      // A terminal task board is not a met objective (#272). job_status now
      // reports what the plan still has outstanding, so send the coordinator
      // there rather than asserting the run is finished -- the plan check lives
      // in the tools, and the sweep stays free of per-tick file reads.
      resumeReason =
        `Re-read job_status. Only if run ${run.id} is still listed in runsAwaitingCompletion ` +
        `and has no active or pending tasks, call run_complete(jobId, runId="${run.id}", summary=...) to finalise it. ` +
        "If that entry reports outstanding plan items, the run is NOT finished: create the missing " +
        "work, or tick / strike the items in plan.md, before completing. " +
        "If the response says the job completed, do not call job_close.";
      resumeTrigger = { kind: "stale-active-run", runId: run.id };
      log.infoDedup(
        { evt: "stale-active-run", job: job.id, run: run.id, sig: run.id },
        "all tasks terminal; coordinator must reconcile the plan and complete the run",
      );
      break;
    }
  }

  // Taskless-active-run watchdog (issue #315). A coordinator that planned and
  // then stopped -- because it asked the operator something through a channel
  // that does not park the job, or simply ended its turn -- leaves an active
  // run with zero tasks. Every other watchdog above needs a task to fire on:
  // idle-tasks counts pending tasks, stale-active-run skips a run with none,
  // pending-runs wants a pending run, and the zombie reaper only claims a run
  // whose coordinator never produced a session at all. So this shape sat
  // unattended for eight hours in the report. Nudge the coordinator, and name
  // the escalation route so a genuine blocker parks the job where the operator
  // can see it instead of stalling silently again.
  if (!needsResume) {
    for (const run of runs) {
      if (run.status !== "active") continue;
      if (tasks.some((task) => task.runId === run.id)) continue;
      const ageMs = now - new Date(run.createdAt).getTime();
      if (!Number.isFinite(ageMs)) continue;

      // A transcript written recently means the coordinator is mid-turn.
      // Planning writes to the transcript on every tool call while the task
      // board stays empty, so this is the signal that separates "thinking"
      // from "stopped". A null age is the zombie reaper's case, not ours.
      const tAge = run.coordinatorSessionKey ? transcriptAgeMs(run.coordinatorSessionKey) : null;

      // The grace exists because planning looks exactly like a stall from out
      // here. It does not need serving once the coordinator is KNOWN to have
      // stopped (#568): a run interrupted at its first turn otherwise reads
      // `active` with no tasks and nothing on its trail for fifteen minutes.
      //
      // `tAge <= ageMs` is not belt-and-braces. The coordinator session key
      // carries the run id, so a transcript on it belongs to THIS run and
      // cannot predate it; a reading that says otherwise is not evidence of a
      // stall and must not be treated as one.
      const coordinatorSilent = tAge !== null && tAge >= WORKER_LIVENESS_MS && tAge <= ageMs;
      if (ageMs < TASKLESS_RUN_GRACE_MS && !coordinatorSilent) continue;

      // A job waiting on provider capacity is not a job whose coordinator
      // died. The holds live in `resumeJob`, which runs AFTER this branch has
      // armed `needsResume`, so they cannot stop the watchdog firing -- only
      // refuse to spend it. Without this the operator gets a notice saying the
      // coordinator stopped whilst the job is merely queued.
      const waitingUntil = job.orchestrator?.waitingOnProviderUntil;
      if (waitingUntil) {
        const waitingUntilMs = new Date(waitingUntil).getTime();
        if (Number.isFinite(waitingUntilMs) && waitingUntilMs > now) {
          log.infoDedup(
            { evt: "taskless-run-capacity-hold", job: job.id, run: run.id, sig: run.id },
            `Job is waiting on provider capacity until ${waitingUntil}; deferring taskless-run recovery.`,
          );
          continue;
        }
      }

      if (run.coordinatorSessionKey) {
        if (tAge !== null && tAge < WORKER_LIVENESS_MS) {
          log.infoDedup(
            { evt: "taskless-run-coordinator-alive", job: job.id, run: run.id, sig: run.id },
            "coordinator transcript fresh; deferring taskless-run recovery",
          );
          continue;
        }
        // Same rule as the finalising-run path: back off under a live operator
        // without raising an attention flag, because no operator ACTION is
        // pending -- they are already here.
        if (
          isOperatorEngaged(run.coordinatorSessionKey) ||
          wasSessionInterruptedByOperator(run.coordinatorSessionKey)
        ) {
          log.infoDedup(
            { evt: "taskless-run-operator-engaged", job: job.id, run: run.id, sig: run.id },
            `Operator engaged with coordinator for run ${run.id}; deferring taskless-run recovery.`,
          );
          return;
        }
      }

      const ageMin = Math.round(ageMs / 60_000);
      needsResume = true;
      resumeReason =
        `Run ${run.id} has been active for ${ageMin}m and still has no tasks. ` +
        "Re-read job_status, then do one of two things before your turn ends: " +
        "create the first task with task_add and dispatch it, or -- if you are " +
        "blocked on a decision only the operator can make -- call job_request_input " +
        "so the job parks visibly for review. Asking through any other channel " +
        "leaves the job looking active whilst nothing runs.";
      resumeTrigger = { kind: "taskless-active-run", runId: run.id };

      // Say on the job's own record that this happened (#568). The reason above
      // reaches the coordinator as a resume prompt, which survives nowhere the
      // operator reads: before this, a run interrupted at its first turn left
      // `lastResumedAt` and `resumeAttempts` and a log line, and the trail began
      // with the task created fifteen minutes late and no explanation of the gap.
      //
      // A message rather than an activity, because every activity carries a
      // taskId (`buildActivity`, `TaskActivity.taskId`) and this case is defined
      // by having no task; a run id in that slot would put a row on the trail
      // that belongs to no task. Messages are job-scoped and are the surface the
      // operator already reads for run and job completion.
      //
      // Once per run, not once per tick: `needsResume` is a local initialised to
      // false each pass rather than seeded from the persisted flag, so a job
      // armed but not yet resumed -- held for capacity, or waiting on the
      // dispatch -- re-enters this branch every poll.
      const msgs = await listMessages(job.id);
      const subject = `Auto-resumed: run ${run.id} had no tasks`;
      if (!msgs.some((message) => message.subject === subject)) {
        msgs.push({
          id: randomUUID(),
          jobId: job.id,
          fromAgentId: AGENT,
          toAgentId: job.team.coordinator.agentId,
          subject,
          body: `${resumeReason}\n\nThe orchestrator resumed the coordinator after ${ageMin}m without a first task.`,
          sentAt: new Date().toISOString(),
          readBy: [],
        });
        await saveMessages(job.id, msgs);
      }

      log.infoDedup(
        { evt: "taskless-active-run", job: job.id, run: run.id, ageMin: String(ageMin), sig: run.id },
        "active run has produced no tasks; coordinator must dispatch or escalate",
      );
      break;
    }
  }

  if (!needsResume) {
    await clearSupersededResumeRequest(job, log);
    return;
  }

  if (!resumeTrigger) return;

  await withJobLock(job.id, async () => {
    const currentJob = await getJob(job.id);
    if (!currentJob || currentJob.status !== "active") return;
    const [latestTasks, latestRuns, latestActivities] = await Promise.all([
      listTasks(job.id),
      listRuns(job.id),
      listActivities(job.id),
    ]);
    if (
      !resumeTriggerStillApplies({
        trigger: resumeTrigger,
        tasks: latestTasks,
        runs: latestRuns,
        activities: latestActivities,
        now: Date.now(),
        idleThresholdMs: IDLE_THRESHOLD_MS,
      })
    ) {
      if (
        currentJob.orchestrator?.needsResume &&
        hasProgressAfter(
          currentJob.orchestrator.needsResumeSince,
          latestTasks,
          latestActivities,
          latestRuns,
        )
      ) {
        currentJob.orchestrator = {
          ...currentJob.orchestrator,
          needsResume: false,
          needsResumeReason: undefined,
          needsResumeSince: undefined,
        };
        currentJob.updatedAt = new Date().toISOString();
        await saveJob(currentJob);
      }
      syncJobSnapshot(job, currentJob);
      log.info(
        { evt: "resume-trigger-superseded", job: job.id, trigger: resumeTrigger.kind },
        "latest job state no longer requires coordinator recovery",
      );
      return;
    }

    if (canSetNeedsResume(currentJob)) {
      setNeedsResume(currentJob, resumeReason);
      await saveJob(currentJob);
      syncJobSnapshot(job, currentJob);
      return;
    }

    if (
      !resumeBudgetExhausted(currentJob, MAX_RESUME_ATTEMPTS) ||
      currentJob.orchestrator?.needsResume ||
      currentJob.orchestrator?.operatorAlertedAt
    ) {
      syncJobSnapshot(job, currentJob);
      return;
    }

    const cap = resolveMaxResumeAttempts(currentJob, MAX_RESUME_ATTEMPTS);
    // cap === 0 means the job forbade auto-resume entirely; phrase the alert
    // for that case rather than "failed after 0 attempts".
    const trayMsg =
      cap === 0
        ? `Job "${currentJob.title}" needs to resume coordinator work, but its safety config disables automatic resume (maxResumeAttempts=0). Paused for operator action: ${resumeReason}`
        : `Coordinator for job "${currentJob.title}" has failed to resume after ${cap} attempts. Manual intervention required.`;
    await alertOperator(currentJob, trayMsg);
    const bubbled = await bubbleAttentionToCaller(
      currentJob,
      subagentRun,
      {
        headline: trayMsg,
        reason: resumeReason,
        recommendedActions: [
          "Retry: I'll call job_resume once you tell me what was fixed.",
          "Close: I'll call job_close to mark it done and clear the badge.",
          "Cancel: I'll call job_cancel to abandon the work.",
        ],
      },
      log,
    );
    const nowIso = new Date().toISOString();
    currentJob.orchestrator = {
      ...currentJob.orchestrator,
      needsOperatorAt: nowIso,
      needsOperatorReason: `Resume blocked by maxResumeAttempts=${cap}.`,
      operatorAlertedAt: nowIso,
      operatorBubbleAt: bubbled ? nowIso : undefined,
      // Bail out for good. Without this gate, the orchestrator keeps
      // logging "idle coordinator" every 30s and any reset of
      // resumeAttempts (e.g. a partially successful coordinator run that
      // immediately rate-limits again) would let the alert spam back to
      // life. Bailing here puts the burden on the operator: clear
      // bailedOutAt manually before the loop runs again.
      bailedOutAt: nowIso,
    };
    currentJob.updatedAt = nowIso;
    await saveJob(currentJob);
    syncJobSnapshot(job, currentJob);
    log.warn(
      { evt: "bailed-out", job: currentJob.id, cap: String(cap) },
      "awaiting operator action",
    );
  });
}

async function startupRecovery(log: TaggedLogger): Promise<void> {
  log.info({ evt: "startup-recovery-scan" });
  const jobs = await listJobs();
  const nowIso = new Date().toISOString();

  for (const job of jobs) {
    if (job.status !== "active") {
      await clearCompletedResumeAttention(job, log);
      continue;
    }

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
            needsResumeReason: `Gateway restart: ${toReset.length} task(s) need coordinator recovery`,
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
  /** Durable per-chat FIFO for trusted automatic callbacks. */
  sessionInputDeliver?: SessionInputDeliver;
}

async function deliverCompletedJobTurn(
  job: Job,
  deliver: SessionInputDeliver,
  log: TaggedLogger,
): Promise<void> {
  const runs = await listRuns(job.id);
  const summary = [...runs].reverse().find((run) => run.status === "done")?.summary ??
    "Job completed.";
  try {
    const result = await queueJobCompletionTurn({
      job,
      summary,
      deliver,
      onDuplicate: ({ idempotencyKey, generation, receiptStatus }) =>
        log.warn(
          {
            evt: "job-completion-turn-duplicate",
            job: job.id,
            idempotencyKey,
            generation,
            receiptStatus,
          },
          "queue already knew this callback key while the job looked un-notified; " +
            "legitimate only if a previous attempt enqueued and the stamp never persisted",
        ),
    });
    if (result === "queued") {
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      log.info(
        { evt: "job-completion-turn-queued", job: job.id, session: resolveJobOperatorSession(job) },
        job.title,
      );
    } else if (result === "abandoned") {
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      log.warn(
        {
          evt: "job-completion-turn-abandoned",
          job: job.id,
          session: resolveJobOperatorSession(job),
          reason: job.orchestrator?.notifyAbandonedReason,
        },
        "originating chat no longer exists; abandoning the completion callback (logged once)",
      );
    } else if (result === "retry") {
      log.warn(
        { evt: "job-completion-turn-dropped", job: job.id, session: resolveJobOperatorSession(job) },
        "durable session-input queue dropped the completion callback; retrying next tick",
      );
    }
  } catch (error) {
    log.warn(
      {
        evt: "job-completion-turn-failed",
        job: job.id,
        session: resolveJobOperatorSession(job),
      },
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function deliverCancelledJobTurn(
  job: Job,
  deliver: SessionInputDeliver,
  log: TaggedLogger,
): Promise<void> {
  const runs = await listRuns(job.id);
  const runReason = [...runs]
    .reverse()
    .find((run) => run.status === "cancelled" && run.summary?.trim())
    ?.summary?.replace(/^Cancelled:\s*/i, "")
    .trim();
  const reason =
    job.orchestrator?.cancellationReason?.trim() ||
    runReason ||
    "Cancelled by the operator.";
  try {
    const result = await queueJobCancellationTurn({
      job,
      reason,
      deliver,
      onDuplicate: ({ idempotencyKey, generation, receiptStatus }) =>
        log.warn(
          {
            evt: "job-cancellation-turn-duplicate",
            job: job.id,
            idempotencyKey,
            generation,
            receiptStatus,
          },
          "queue already knew this callback key while the job looked un-notified; " +
            "legitimate only if a previous attempt enqueued and the stamp never persisted",
        ),
    });
    if (result === "queued") {
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      log.info(
        { evt: "job-cancellation-turn-queued", job: job.id, session: resolveJobOperatorSession(job) },
        job.title,
      );
    } else if (result === "abandoned") {
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      log.warn(
        {
          evt: "job-cancellation-turn-abandoned",
          job: job.id,
          session: resolveJobOperatorSession(job),
          reason: job.orchestrator?.notifyAbandonedReason,
        },
        "originating chat no longer exists; abandoning the cancellation callback (logged once)",
      );
    } else if (result === "retry") {
      log.warn(
        { evt: "job-cancellation-turn-dropped", job: job.id, session: resolveJobOperatorSession(job) },
        "durable session-input queue dropped the cancellation callback; retrying next tick",
      );
    }
  } catch (error) {
    log.warn(
      {
        evt: "job-cancellation-turn-failed",
        job: job.id,
        session: resolveJobOperatorSession(job),
      },
      error instanceof Error ? error.message : String(error),
    );
  }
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
          // Throttled (self-limiting to hourly) DB maintenance: prune the
          // domain_events outbox and truncate the WAL. Best-effort, never throws.
          await runDbMaintenance(log);
          await pollRunningSyncOperations(ctx.logger);
          // Resource controls: the memory governor at shed/halt, or the hard
          // low-disk safeguard, hold auto-recovery for the whole tick. A worker
          // stopped by either control looks dead to checkJob's reapers, and
          // resetting it turns a safety pause into claim/rollback churn.
          // Completion deliveries still drain; resumeJob has its own gate.
          const recoveryHeld = await governorHoldsRecovery();
          if (recoveryHeld) {
            log.info(
              { evt: "recovery-held-by-governor" },
              "resource safeguard: skipping job recovery this tick",
            );
          }
          const jobs = await listJobs();
          for (const job of jobs) {
            if (
              job.status === "completed" &&
              resolveJobOperatorSession(job) &&
              !job.orchestrator?.completionNotifiedAt &&
              !job.orchestrator?.completionNotifyAbandonedAt &&
              deps.sessionInputDeliver
            ) {
              await deliverCompletedJobTurn(job, deps.sessionInputDeliver, log);
            }

            if (
              job.status === "cancelled" &&
              resolveJobOperatorSession(job) &&
              !job.orchestrator?.cancellationNotifiedAt &&
              !job.orchestrator?.cancellationNotifyAbandonedAt &&
              deps.sessionInputDeliver
            ) {
              await deliverCancelledJobTurn(job, deps.sessionInputDeliver, log);
            }

            if (job.status !== "active") continue;
            if (recoveryHeld) continue;
            await checkJob(job, log, deps.subagentRun);

            // Server-side resume: as soon as a check flagged needsResume
            // and the cooldown allows, dispatch the resume in-process.
            // Without this the coordinator sits idle until a browser tab
            // opens and polls job.healthCheck -- which is exactly what
            // wedged job 474d0ec4 for ~25 minutes.
            // Route to resumeJob when the cooldown allows OR the budget is
            // exhausted -- in the latter case resumeJob's guard parks the job
            // (alert + needsOperatorAt) instead of resuming, so a cap-hit job
            // doesn't sit in limbo with needsResume stuck on (#29).
            if (
              deps.subagentRun &&
              job.orchestrator?.needsResume &&
              (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS) || canSetNeedsResume(job))
            ) {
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

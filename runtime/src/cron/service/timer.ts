import { isFailoverError, resolveFailoverReasonFromError } from "../../agents/failover-error.js";
import { readOnlyCronJobCheckAsync } from "../../agents/harness-permissions/index.js";
import { isModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { TIMER_CALLBACK_LATE_AFTER_MS } from "../../agents/session-input/timer-callback-lateness.js";
import type { FailoverReason } from "../../canon/reason-policy.js";
import type { CronConfig, CronRetryOn } from "../../config/types.cron.js";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import { runPeriodicTask } from "../../infra/periodic-tasks.js";
import { queueDropped, queueEnqueued, queueFinished, queueStarted } from "../../infra/queue-metrics.js";
import type { SentryRunResult } from "../../infra/sentry-wake.js";
import { resolveSystemEventOriginClass } from "../../infra/system-event-origin.js";
import { withTimeout } from "../../infra/timeout.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../../routing/session-key.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { sanitizeCronFailureAlertError } from "../../sessions/owner-failure-redaction.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { refusedByArcCheck } from "../arc-refusal.js";
import { effectiveCronJobOrigin } from "../creator-owner.js";
import { resolveCronDeliveryPlan } from "../delivery.js";
import { type CronOwnerIncident, type CronOwnerNoticeDecision, stepCronOwnerIncident } from "../owner-notice.js";
import { isWallClockSchedule } from "../schedule.js";
import { scheduledJobsOfRun, timerCallbackLineageOfRun } from "../scheduled-lineage.js";
import { FIRST_SWEEP_DELAY_MS, SWEEP_CADENCE_MS, sweepCronRunSessions } from "../session-reaper.js";
import {
  type CronDeliveryStatus,
  type CronJob,
  type CronMessageChannel,
  type CronRunDeliveryOutcome,
  type CronRunErrorKind,
  type CronRunOutcome,
  type CronRunStatus,
  type CronRunTelemetry,
  resolveTimerSetBy,
} from "../types.js";
import {
  abortedRunOutcome,
  interruptedRunMessage,
  isCancelledRunReason,
  isInterruptedRunReason,
  registerActiveRun,
  releaseActiveRun,
} from "./active-runs.js";
import { postRunToChat } from "./chat-post.js";
import {
  computeJobPreviousRunAtMs,
  computeJobNextRunAtMs,
  recomputeNextRunsForMaintenance,
  recordScheduleComputeError,
  resolveJobPayloadTextForMain,
} from "./jobs.js";
import { locked } from "./locked.js";
import { unlinkScheduledTaskFromProjects } from "./project-membership.js";
import { isSettingsRefusal, nextTryAfterSettingsRefusal, settingsRefusalCount } from "./settings-retry.js";
import { hasLiveRunForJob, type ActiveTimerRun, type CronEvent, type CronServiceState } from "./state.js";
import { ensureLoaded, persist } from "./store.js";
import { resolveCronJobTimeoutMs, timeoutErrorMessage } from "./timeout-policy.js";

/** Queue-metrics series (infra/queue-metrics.ts): scheduled jobs, due time to start. */
export const CRON_QUEUE_SERIES = "cron";

export { DEFAULT_JOB_TIMEOUT_MS } from "./timeout-policy.js";

const MAX_TIMER_DELAY_MS = 60_000;

/**
 * Minimum gap between consecutive fires of the same cron job.  This is a
 * safety net that prevents spin-loops when `computeJobNextRunAtMs` returns
 * a value within the same second as the just-completed run.  The guard
 * is intentionally generous (2 s) so it never masks a legitimate schedule
 * but always breaks an infinite re-trigger cycle.  (See #17821)
 */
const MIN_REFIRE_GAP_MS = 2_000;

const DEFAULT_MISSED_JOB_STAGGER_MS = 5_000;
const DEFAULT_MAX_MISSED_JOBS_PER_RESTART = 5;
const DEFAULT_FAILURE_ALERT_AFTER = 2;
const DEFAULT_FAILURE_ALERT_COOLDOWN_MS = 60 * 60_000; // 1 hour

type TimedCronRunOutcome = CronRunOutcome &
  CronRunTelemetry & {
    jobId: string;
    delivered?: boolean;
    deliveryAttempted?: boolean;
    interrupted?: boolean;
    startedAt: number;
    endedAt: number;
  };

type CronRunCoreResult = Awaited<ReturnType<typeof executeJobCore>> & {
  /**
   * Set when the scheduler itself stopped and interrupted an in-flight run.
   * Callers clear `runningAtMs` without applying a terminal outcome so the
   * next scheduler start re-runs the job.
   */
  interrupted?: boolean;
};

type StartupCatchupCandidate = {
  jobId: string;
  job: CronJob;
};

type StartupCatchupPlan = {
  candidates: StartupCatchupCandidate[];
  deferredJobIds: string[];
  plannedAtMs: number;
};

/**
 * Run a job under its ceiling, then, for a task that posts into its chat, post
 * the answer or the failure there (`chat-post.ts`). Every execution path (the
 * timer, a manual run, the startup catch-up) comes through here, so a run's
 * post is made once, whichever started it. A run that throws posts its failure
 * and still throws, for its caller to record as it always has.
 */
export async function executeJobCoreWithTimeout(state: CronServiceState, job: CronJob): Promise<CronRunCoreResult> {
  let result: CronRunCoreResult;
  try {
    result = await runJobCoreWithTimeout(state, job);
  } catch (err) {
    postRunToChat(state, job, {
      status: "error",
      error: String(err),
      ...(isModelFallbackFailureError(err) || isFailoverError(err) ? { ownerFailure: true } : {}),
    });
    throw err;
  }
  if (result.interrupted) {
    return result;
  }
  return postRunToChat(state, job, result);
}

async function runJobCoreWithTimeout(state: CronServiceState, job: CronJob): Promise<CronRunCoreResult> {
  if (state.stopped) {
    return { status: "skipped", error: interruptedRunMessage("scheduler stopped"), interrupted: true };
  }
  const jobTimeoutMs = resolveCronJobTimeoutMs(job);
  // Every run gets a controller, not just the ones with a timeout: the
  // registry is what lets `remove`/`update` reach an execution already in
  // flight (#195). Jobs without a timeout are exactly the ones that can run
  // long enough for a cancellation to matter.
  const runAbortController = new AbortController();
  registerActiveRun(state, job.id, runAbortController);
  // This function armed the ceiling, so it is the only place that knows which
  // ceiling fired. Stamping it here means a notice states the number that
  // actually stopped the run instead of re-deriving one from the job.
  const withFiredCeiling = <T extends Awaited<ReturnType<typeof executeJobCore>>>(result: T): T =>
    result.errorKind === "timeout" && result.timeoutMs === undefined && typeof jobTimeoutMs === "number"
      ? { ...result, timeoutMs: jobTimeoutMs }
      : result;
  // The run gets the registry's signal, not the deadline's: a cancel is waited
  // for while the run winds down, and at the ceiling the run is aborted with the
  // string reason it and its isolated agent read as this ceiling.
  const run = executeJobCore(state, job, runAbortController.signal);
  let ceiling: AbortSignal | undefined;
  try {
    const rawResult =
      typeof jobTimeoutMs !== "number"
        ? await run
        : await withTimeout(
            (signal) => {
              ceiling = signal;
              return run;
            },
            { timeoutMs: jobTimeoutMs, label: "cron job" },
          );
    if (isInterruptedRunReason(runAbortController.signal.reason)) {
      return { status: "skipped", error: runAbortController.signal.reason, interrupted: true };
    }
    return withFiredCeiling(rawResult);
  } catch (err) {
    // A scheduler-stop interruption leaves no outcome so the next start
    // re-runs the job. An operator-cancelled run is not a failure, and a run
    // this function stopped is a timeout with a known ceiling. Both are
    // classified here rather than left for each caller to guess at from an
    // AbortError -- which is how a gateway drain used to be reported to the
    // owner as a ceiling it never hit. The ceiling is told by identity with
    // this call's own deadline, never by a timeout-shaped error from inside
    // the run.
    if (isInterruptedRunReason(runAbortController.signal.reason)) {
      return { status: "skipped", error: runAbortController.signal.reason, interrupted: true };
    }
    if (isCancelledRunReason(runAbortController.signal.reason)) {
      return abortedRunOutcome(runAbortController.signal.reason);
    }
    if (ceiling?.aborted && err === ceiling.reason) {
      runAbortController.abort(timeoutErrorMessage());
      return {
        status: "error",
        error: timeoutErrorMessage(),
        errorKind: "timeout",
        timeoutMs: jobTimeoutMs,
      };
    }
    throw err;
  } finally {
    releaseActiveRun(state, job.id, runAbortController);
  }
}

function resolveRunConcurrency(state: CronServiceState): number {
  const raw = state.deps.cronConfig?.maxConcurrentRuns;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return 1;
  }
  return Math.max(1, Math.floor(raw));
}

function activeTimerRuns(state: CronServiceState): Map<symbol, ActiveTimerRun> {
  if (!state.activeTimerRuns) {
    state.activeTimerRuns = new Map();
  }
  return state.activeTimerRuns;
}

/**
 * Timer callbacks (`sessionInput`) only enqueue a message onto their chat's
 * input queue (that chat's own lane and the global turn budget govern the turn),
 * so they never occupy or wait behind `cron.maxConcurrentRuns` slots held by
 * long-running scheduled tasks.
 */
function consumesConcurrencySlot(job: CronJob): boolean {
  return job.payload.kind !== "sessionInput";
}

function countActiveConcurrencySlots(state: CronServiceState): number {
  const runs = state.activeTimerRuns;
  if (!runs || runs.size === 0) {
    return 0;
  }
  let count = 0;
  for (const run of runs.values()) {
    if (run.usesConcurrencySlot) {
      count += 1;
    }
  }
  return count;
}

function availableConcurrencySlots(state: CronServiceState): number {
  return Math.max(0, resolveRunConcurrency(state) - countActiveConcurrencySlots(state));
}

type ClaimedTickJob = {
  id: string;
  job: CronJob;
  usesConcurrencySlot: boolean;
  runToken: symbol;
};

type GovernorDeferredEntry = {
  jobId: string;
  reason: string;
  resumeAtMs: number;
};

type TickPlan = {
  toRun: ClaimedTickJob[];
  governorDeferred: GovernorDeferredEntry[];
  /** Slot-consuming jobs already due in this tick that could not claim a slot yet. */
  waitingSlotJobIds: string[];
};

/**
 * Exponential backoff delays (in ms) indexed by consecutive error count.
 * After the last entry the delay stays constant.
 */
const DEFAULT_BACKOFF_SCHEDULE_MS = [
  30_000, // 1st error  →  30 s
  60_000, // 2nd error  →   1 min
  5 * 60_000, // 3rd error  →   5 min
  15 * 60_000, // 4th error  →  15 min
  60 * 60_000, // 5th+ error →  60 min
];

function errorBackoffMs(consecutiveErrors: number, scheduleMs = DEFAULT_BACKOFF_SCHEDULE_MS): number {
  const idx = Math.min(consecutiveErrors - 1, scheduleMs.length - 1);
  return scheduleMs[Math.max(0, idx)];
}

/** Default max retries for one-shot jobs on transient errors (#24355). */
const DEFAULT_MAX_TRANSIENT_RETRIES = 3;

const TRANSIENT_PATTERNS: Record<string, RegExp> = {
  rate_limit: /(rate[_ ]limit|too many requests|429|resource has been exhausted|cloudflare|tokens per day)/i,
  overloaded: /\b529\b|\boverloaded(?:_error)?\b|high demand|temporar(?:ily|y) overloaded|capacity exceeded/i,
  network: /(network|econnreset|econnrefused|fetch failed|socket)/i,
  timeout: /(timeout|etimedout)/i,
  server_error: /\b5\d{2}\b/,
};

function isTransientCronError(error: string | undefined, retryOn?: CronRetryOn[]): boolean {
  if (!error || typeof error !== "string") {
    return false;
  }
  const keys = retryOn?.length ? retryOn : (Object.keys(TRANSIENT_PATTERNS) as CronRetryOn[]);
  return keys.some((k) => TRANSIENT_PATTERNS[k]?.test(error));
}

function resolveRetryConfig(cronConfig?: CronConfig) {
  const retry = cronConfig?.retry;
  return {
    maxAttempts: typeof retry?.maxAttempts === "number" ? retry.maxAttempts : DEFAULT_MAX_TRANSIENT_RETRIES,
    backoffMs:
      Array.isArray(retry?.backoffMs) && retry.backoffMs.length > 0
        ? retry.backoffMs
        : DEFAULT_BACKOFF_SCHEDULE_MS.slice(0, 3),
    retryOn: Array.isArray(retry?.retryOn) && retry.retryOn.length > 0 ? retry.retryOn : undefined,
  };
}

function resolveDeliveryStatus(params: { job: CronJob; delivered?: boolean }): CronDeliveryStatus {
  if (params.delivered === true) {
    return "delivered";
  }
  if (params.delivered === false) {
    return "not-delivered";
  }
  return resolveCronDeliveryPlan(params.job).requested ? "unknown" : "not-requested";
}

function normalizeCronMessageChannel(input: unknown): CronMessageChannel | undefined {
  if (typeof input !== "string") {
    return undefined;
  }
  const channel = input.trim().toLowerCase();
  return channel ? (channel as CronMessageChannel) : undefined;
}

function normalizeTo(input: unknown): string | undefined {
  if (typeof input !== "string") {
    return undefined;
  }
  const to = input.trim();
  return to ? to : undefined;
}

function clampPositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  return floored >= 1 ? floored : fallback;
}

function clampNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  return floored >= 0 ? floored : fallback;
}

function resolveFailureAlert(
  state: CronServiceState,
  job: CronJob,
): {
  after: number;
  cooldownMs: number;
  channel: CronMessageChannel;
  to?: string;
  mode?: "announce" | "webhook";
  accountId?: string;
} | null {
  const globalConfig = state.deps.cronConfig?.failureAlert;
  const jobConfig = job.failureAlert === false ? undefined : job.failureAlert;

  if (job.failureAlert === false) {
    return null;
  }
  if (!jobConfig && globalConfig?.enabled !== true) {
    return null;
  }

  const mode = jobConfig?.mode ?? globalConfig?.mode;
  const explicitTo = normalizeTo(jobConfig?.to);

  return {
    after: clampPositiveInt(jobConfig?.after ?? globalConfig?.after, DEFAULT_FAILURE_ALERT_AFTER),
    cooldownMs: clampNonNegativeInt(
      jobConfig?.cooldownMs ?? globalConfig?.cooldownMs,
      DEFAULT_FAILURE_ALERT_COOLDOWN_MS,
    ),
    channel:
      normalizeCronMessageChannel(jobConfig?.channel) ?? normalizeCronMessageChannel(job.delivery?.channel) ?? "last",
    to: mode === "webhook" ? explicitTo : (explicitTo ?? normalizeTo(job.delivery?.to)),
    mode,
    accountId: jobConfig?.accountId ?? globalConfig?.accountId,
  };
}

function emitFailureAlert(
  state: CronServiceState,
  params: {
    job: CronJob;
    error?: string;
    consecutiveErrors: number;
    channel: CronMessageChannel;
    to?: string;
    mode?: "announce" | "webhook";
    accountId?: string;
  },
) {
  const safeJobName = params.job.name || params.job.id;
  const alertText = (error: string) =>
    [`Cron job "${safeJobName}" failed ${params.consecutiveErrors} times`, `Last error: ${error.slice(0, 200)}`].join(
      "\n",
    );
  const text = alertText(sanitizeCronFailureAlertError(params.error));

  if (state.deps.sendCronFailureAlert) {
    void state.deps
      .sendCronFailureAlert({
        job: params.job,
        text,
        ownerText: alertText(params.error?.trim() || "unknown error"),
        channel: params.channel,
        to: params.to,
        mode: params.mode,
        accountId: params.accountId,
      })
      .catch((err) => {
        state.deps.log.warn({ jobId: params.job.id, err: String(err) }, "cron: failure alert delivery failed");
      });
    return;
  }

  state.deps.enqueueSystemEvent(text, { agentId: params.job.agentId });
  if (params.job.wakeMode === "now") {
    state.deps.requestSentryNow({ reason: `cron:${params.job.id}:failure-alert` });
  }
}

/**
 * Tell the schedule's owner, in the chat they read, that it stopped working --
 * or that it is working again.
 *
 * Separate from the `failureAlert` channel route above on purpose. That route
 * is opt-in and aimed at an ops destination; this one is on by default and goes
 * to the owner, through the session-input queue cron already uses for its
 * callbacks. A job whose own delivery path is what failed still lands here,
 * because this notice never touches the job's delivery target.
 *
 * Fire-and-forget: a notice that cannot be delivered must not fail the run's
 * state write, which is the record everything else reads.
 */
function readOwnerIncident(job: CronJob): CronOwnerIncident {
  const failures = job.state.ownerIncidentFailures;
  const successes = job.state.ownerIncidentSuccesses;
  const notifiedAt = job.state.ownerIncidentNotifiedAt;
  return {
    failures: typeof failures === "number" && failures > 0 ? Math.floor(failures) : 0,
    successes: typeof successes === "number" && successes > 0 ? Math.floor(successes) : 0,
    ...(typeof notifiedAt === "number" && notifiedAt >= 1 ? { notifiedAt: Math.floor(notifiedAt) } : {}),
  };
}

function writeOwnerIncident(job: CronJob, incident: CronOwnerIncident): void {
  job.state.ownerIncidentFailures = incident.failures > 0 ? incident.failures : undefined;
  job.state.ownerIncidentSuccesses = incident.successes > 0 ? incident.successes : undefined;
  job.state.ownerIncidentNotifiedAt = incident.notifiedAt;
}

/**
 * Advance the incident this run belongs to and, if it earned one, tell the
 * schedule's owner in the chat they read.
 *
 * Separate from the `failureAlert` channel route above on purpose. That route
 * is opt-in and aimed at an ops destination; this one is on by default and goes
 * to the owner, through the session-input queue cron already uses for its
 * callbacks. A job whose own delivery path is what failed still lands here,
 * because this notice never touches the job's delivery target.
 *
 * The cadence marker moves only once the queue has ACCEPTED the notice. The
 * commonest reason every schedule on a tenant fails at once is a dead provider
 * or exhausted credit, which is exactly when the notice turn fails too; burning
 * the slot then would double the wait before the owner hears anything.
 *
 * Nothing here may reach the run's bookkeeping: the delivery is fire-and-forget
 * and even a synchronous throw from the dep is caught, because the state write
 * this sits inside is the record everything else reads.
 */
function emitOwnerNotice(state: CronServiceState, params: CronOwnerNoticeDecision): void {
  const job = params.job;
  const step = stepCronOwnerIncident(params);
  writeOwnerIncident(job, step.incident);
  const notify = state.deps.notifyCronJobOwner;
  if (!step.notice || !notify) {
    return;
  }
  const notice = step.notice;
  const onFailure = (err: unknown) => {
    state.deps.log.warn({ jobId: job.id, err: String(err) }, "cron: owner notice delivery failed");
  };
  try {
    void notify({ job, notice })
      .then((accepted) => {
        if (accepted === "dropped") {
          state.deps.log.warn({ jobId: job.id }, "cron: owner notice dropped by the session input queue");
          return undefined;
        }
        if (notice.outcome === "recovered") {
          return undefined;
        }
        return markOwnerNoticeDelivered(state, job.id, notice.failureCount);
      }, onFailure)
      .catch(onFailure);
  } catch (err) {
    onFailure(err);
  }
}

/**
 * Record that a notice reached the queue, under the store lock.
 *
 * Deferred because acceptance is only known once the queue answers, and by then
 * this run's own state write has been made -- and on the manual-run path the
 * store has been reloaded from disk and merged, which would discard a mark
 * written straight onto the job. Taking the lock again puts the mark after all
 * of that instead of under it.
 */
async function markOwnerNoticeDelivered(state: CronServiceState, jobId: string, failureCount: number): Promise<void> {
  await locked(state, async () => {
    const stored = state.store?.jobs.find((entry) => entry.id === jobId);
    if (!stored) {
      return;
    }
    const incident = readOwnerIncident(stored);
    // Three successes can close the incident while the notice is still in the
    // queue. Marking it then would re-arm an old threshold on the NEXT
    // incident and swallow its first failures. Only mark an incident that is
    // still open and still at or past the count this notice was for, and never
    // lower a mark, which would only ever ask for the same notice twice.
    if (incident.failures < failureCount || (incident.notifiedAt ?? 0) >= failureCount) {
      return;
    }
    stored.state.ownerIncidentNotifiedAt = failureCount;
    await persist(state);
  });
}

/**
 * Whether the job's runs are turns of the main chat it names, not of a session of its own (`executeJobCore`). The rule
 * reads the config: when it cannot be read this says no, so a run's result is always applied.
 */
function runsInMainChat(state: CronServiceState, job: CronJob): boolean {
  try {
    return job.sessionTarget === "main" && state.deps.mainJobRunsIsolated?.(job) !== true;
  } catch {
    return false;
  }
}

/**
 * Mark the stored job as having acted (`state.actedAtMs`), under the store lock and on disk, while its run is still
 * marked running. The result is applied after a fresh read under the same lock, so the mark taken during the run is
 * there when the retry is decided, and a restart reads it too.
 */
async function markJobActed(state: CronServiceState, jobId: string): Promise<void> {
  // Read before anything is awaited: the run may end, and leave the live set, while the mark waits for the lock.
  const live = state.activeRuns.has(jobId);
  try {
    await locked(state, async () => {
      await ensureLoaded(state, { forceReload: true, skipRecompute: true });
      const stored = state.store?.jobs.find((entry) => entry.id === jobId);
      // Running by its marker, or by its live run: a read of a switched-off job clears the marker mid-run.
      const running = live || typeof stored?.state.runningAtMs === "number";
      if (!stored || !running || typeof stored.state.actedAtMs === "number") {
        return;
      }
      stored.state.actedAtMs = state.deps.nowMs();
      await persist(state);
    });
  } catch (err) {
    state.deps.log.warn({ jobId, err: String(err) }, "cron: could not record that the job acted");
  }
}

/**
 * Apply the result of a job execution to the job's state.
 * Handles consecutive error tracking, exponential backoff, one-shot disable,
 * and nextRunAtMs computation. Returns `true` if the job should be deleted.
 */
export function applyJobResult(
  state: CronServiceState,
  job: CronJob,
  result: {
    status: CronRunStatus;
    error?: string;
    errorKind?: CronRunErrorKind;
    errorReason?: FailoverReason;
    timeoutMs?: number;
    delivered?: boolean;
    deliveryAttempted?: boolean;
    /**
     * Required, unlike its optional home on `CronRunOutcome`, so a caller that
     * stops threading it fails to compile. It went missing on the manual-run
     * path once and nothing caught it: every other field on this bag is
     * optional, so the omission read as a run with no delivery. A run that
     * never reached the delivery step says `not-requested` rather than nothing.
     */
    deliveryOutcome: CronRunDeliveryOutcome;
    /** Why the delivery was not made, when the step that decided it said. */
    deliveryError?: string;
    /** Safe delivery channel id when delivery failed because the channel isn't set up on this Arc. */
    missingDeliveryChannel?: string;
    /** Runtime-recorded agent and coding app when a read-only harness agent cannot run on Arc. */
    readOnlyAgent?: { agentId: string; codingApp: string };
    startedAt: number;
    endedAt: number;
  },
  opts?: {
    // Preserve recurring "every" anchors for manual force runs.
    preserveSchedule?: boolean;
  },
): boolean {
  const prevLastRunAtMs = job.state.lastRunAtMs;
  const priorOwnerIncident = readOwnerIncident(job);
  // Read before anything else changes: a one-time run that may already have done part of its work is not run again.
  const acted = typeof job.state.actedAtMs === "number";
  job.state.actedAtMs = undefined;
  job.state.resumedAtMs = undefined;
  job.state.stoppedAfterActing = undefined;
  let stoppedAfterActing = false;
  // Refused before anything of it started, only because its agent's settings could not be read: tried again below.
  const waitsForSettings = isSettingsRefusal(result) && !acted;
  // A transient error on a one-shot schedules another attempt below. Until that
  // attempt has been made the task has not failed, it is retrying, and the
  // brief is "notify on failure, not on every retry" -- so the incident is not
  // touched either, and an exhausted-retry job reports once rather than thrice.
  let retryPending = false;
  const computeNextWithPreservedLastRun = (nowMs: number) => {
    const saved = job.state.lastRunAtMs;
    job.state.lastRunAtMs = prevLastRunAtMs;
    try {
      return computeJobNextRunAtMs(job, nowMs);
    } finally {
      job.state.lastRunAtMs = saved;
    }
  };
  job.state.runningAtMs = undefined;
  // The job actually ran (whatever the outcome), so any governor deferral
  // marker is stale. Cleared here because every execution path — timer,
  // manual/forced run, startup catch-up — funnels its result through this
  // function (#138 marker contract in types.ts).
  job.state.governorDeferredAtMs = undefined;
  job.state.governorDeferredReason = undefined;
  job.state.governorDeferredCount = undefined;
  job.state.lastRunAtMs = result.startedAt;
  job.state.lastRunStatus = result.status;
  job.state.lastStatus = result.status;
  job.state.lastDurationMs = Math.max(0, result.endedAt - result.startedAt);
  job.state.lastError = result.error;
  job.state.lastErrorReason =
    result.status === "error" && !waitsForSettings
      ? (result.errorReason ??
        (typeof result.error === "string" ? (resolveFailoverReasonFromError(result.error) ?? undefined) : undefined))
      : undefined;
  job.state.lastDelivered = result.delivered;
  const deliveryStatus = resolveDeliveryStatus({ job, delivered: result.delivered });
  job.state.lastDeliveryStatus = deliveryStatus;
  job.state.lastDeliveryError =
    deliveryStatus === "not-delivered" ? (result.deliveryError ?? result.error ?? undefined) : undefined;
  job.updatedAtMs = result.endedAt;

  // Track consecutive errors for backoff / auto-disable.
  job.state.settingsUnreadableCount = waitsForSettings ? settingsRefusalCount(job) + 1 : undefined;
  job.state.settingsUnreadableSinceMs = waitsForSettings
    ? (job.state.settingsUnreadableSinceMs ?? result.startedAt)
    : undefined;
  if (result.status === "error") {
    job.state.consecutiveErrors = (job.state.consecutiveErrors ?? 0) + (waitsForSettings ? 0 : 1);
    const failuresInARow = job.state.consecutiveErrors + settingsRefusalCount(job);
    // Refusals in a row are one failure here too: only the first of them can raise the alert.
    const alertConfig = settingsRefusalCount(job) > 1 ? null : resolveFailureAlert(state, job);
    if (alertConfig && failuresInARow >= alertConfig.after) {
      const isBestEffort =
        job.delivery?.bestEffort === true ||
        (job.payload.kind === "agentTurn" && job.payload.bestEffortDeliver === true);
      if (!isBestEffort) {
        const now = state.deps.nowMs();
        const lastAlert = job.state.lastFailureAlertAtMs;
        const inCooldown = typeof lastAlert === "number" && now - lastAlert < Math.max(0, alertConfig.cooldownMs);
        if (!inCooldown) {
          emitFailureAlert(state, {
            job,
            error: result.error,
            consecutiveErrors: failuresInARow,
            channel: alertConfig.channel,
            to: alertConfig.to,
            mode: alertConfig.mode,
            accountId: alertConfig.accountId,
          });
          job.state.lastFailureAlertAtMs = now;
        }
      }
    }
  } else {
    job.state.consecutiveErrors = 0;
    job.state.lastFailureAlertAtMs = undefined;
  }

  if (job.payload.kind === "sessionInput" && result.status !== "error") {
    job.state.completedRuns = (job.state.completedRuns ?? 0) + 1;
  }
  const reachedSessionInputLimit =
    job.payload.kind === "sessionInput" && (job.state.completedRuns ?? 0) >= job.payload.maxRuns;
  const shouldDelete =
    reachedSessionInputLimit || (job.schedule.kind === "at" && job.deleteAfterRun === true && result.status === "ok");

  if (!shouldDelete) {
    if (waitsForSettings) {
      job.state.nextRunAtMs = nextTryAfterSettingsRefusal(job, {
        endedAt: result.endedAt,
        keepPlannedRun: opts?.preserveSchedule === true,
      });
      state.deps.log.warn(
        { jobId: job.id, refusals: settingsRefusalCount(job), nextRunAtMs: job.state.nextRunAtMs },
        "cron: job not run because its agent's settings could not be read",
      );
    } else if (job.schedule.kind === "at") {
      if (result.status === "ok" || result.status === "skipped") {
        // One-shot done or skipped: disable to prevent tight-loop (#11452).
        job.enabled = false;
        job.state.nextRunAtMs = undefined;
      } else if (result.status === "error") {
        const retryConfig = resolveRetryConfig(state.deps.cronConfig);
        const transient = isTransientCronError(result.error, retryConfig.retryOn);
        // consecutiveErrors is always set to ≥1 by the increment block above.
        const consecutive = job.state.consecutiveErrors;
        if (acted) {
          // It may already have sent or changed something: stop, and its owner is told below.
          stoppedAfterActing = true;
          job.enabled = false;
          job.state.nextRunAtMs = undefined;
          job.state.stoppedAfterActing = true;
          state.deps.log.warn(
            { jobId: job.id, jobName: job.name, transient },
            "cron: stopping one-shot job that failed after acting",
          );
        } else if (transient && consecutive <= retryConfig.maxAttempts && job.enabled) {
          // Schedule retry with backoff (#24355).
          retryPending = true;
          const backoff = errorBackoffMs(consecutive, retryConfig.backoffMs);
          job.state.nextRunAtMs = result.endedAt + backoff;
          state.deps.log.info(
            {
              jobId: job.id,
              jobName: job.name,
              consecutiveErrors: consecutive,
              backoffMs: backoff,
              nextRunAtMs: job.state.nextRunAtMs,
            },
            "cron: scheduling one-shot retry after transient error",
          );
        } else {
          // Permanent error or max retries exhausted: disable.
          // Note: deleteAfterRun:true only triggers on ok (see shouldDelete above),
          // so exhausted-retry jobs are disabled but intentionally kept in the store
          // to preserve the error state for inspection.
          job.enabled = false;
          job.state.nextRunAtMs = undefined;
          state.deps.log.warn(
            {
              jobId: job.id,
              jobName: job.name,
              consecutiveErrors: consecutive,
              error: result.error,
              reason: transient ? "max retries exhausted" : "permanent error",
            },
            "cron: disabling one-shot job after error",
          );
        }
      }
    } else if (result.status === "error" && job.enabled) {
      // Apply exponential backoff for errored jobs to prevent retry storms.
      const backoff = errorBackoffMs(job.state.consecutiveErrors ?? 1);
      let normalNext: number | undefined;
      try {
        normalNext =
          opts?.preserveSchedule && job.schedule.kind === "every"
            ? computeNextWithPreservedLastRun(result.endedAt)
            : computeJobNextRunAtMs(job, result.endedAt);
      } catch (err) {
        // If the schedule expression/timezone throws (croner edge cases),
        // record the schedule error (auto-disables after repeated failures)
        // and fall back to backoff-only schedule so the state update is not lost.
        recordScheduleComputeError({ state, job, err });
      }
      const backoffNext = result.endedAt + backoff;
      // Use whichever is later: the natural next run or the backoff delay.
      job.state.nextRunAtMs = normalNext !== undefined ? Math.max(normalNext, backoffNext) : backoffNext;
      state.deps.log.info(
        {
          jobId: job.id,
          consecutiveErrors: job.state.consecutiveErrors,
          backoffMs: backoff,
          nextRunAtMs: job.state.nextRunAtMs,
        },
        "cron: applying error backoff",
      );
    } else if (job.enabled) {
      let naturalNext: number | undefined;
      let scheduleThrew = false;
      try {
        naturalNext =
          opts?.preserveSchedule && job.schedule.kind === "every"
            ? computeNextWithPreservedLastRun(result.endedAt)
            : computeJobNextRunAtMs(job, result.endedAt);
      } catch (err) {
        // If the schedule expression/timezone throws (croner edge cases),
        // record the schedule error (auto-disables after repeated failures)
        // so a persistent throw doesn't cause a MIN_REFIRE_GAP_MS hot loop.
        scheduleThrew = true;
        recordScheduleComputeError({ state, job, err });
      }
      if (isWallClockSchedule(job.schedule) && !scheduleThrew && naturalNext === undefined) {
        // The schedule computed cleanly and said "never": the expression has no
        // occurrence at all. The MIN_REFIRE_GAP_MS floor below is a safety net
        // for a next run that lands in the same second, and applying it here
        // turned "never" into "in two seconds" -- the 0.3.206 integration-3
        // probe's `0 0 31 2 *` job took four paid model turns in 23 seconds off
        // ONE forced run (abnormality 1). Disable it instead, with the
        // expression in the line, and leave a job the dashboard reads as off
        // with no next run.
        job.enabled = false;
        job.state.nextRunAtMs = undefined;
        state.deps.log.warn(
          {
            jobId: job.id,
            name: job.name,
            ...(job.schedule.kind === "cron" ? { expr: job.schedule.expr } : { rules: job.schedule.rules }),
            tz: job.schedule.tz,
          },
          "cron: disabling job whose schedule has no future run",
        );
      } else if (isWallClockSchedule(job.schedule)) {
        // Safety net: ensure the next fire is at least MIN_REFIRE_GAP_MS
        // after the current run ended.  Prevents spin-loops when the
        // schedule computation lands in the same second due to
        // timezone/croner edge cases (see #17821).
        const minNext = result.endedAt + MIN_REFIRE_GAP_MS;
        job.state.nextRunAtMs = naturalNext !== undefined ? Math.max(naturalNext, minNext) : minNext;
      } else {
        job.state.nextRunAtMs = naturalNext;
      }
    } else {
      job.state.nextRunAtMs = undefined;
    }
  }

  // Last, so the retry decision above is already made: a run that is about to
  // be tried again has not settled into a failure yet.
  if (!retryPending) {
    emitOwnerNotice(state, {
      job,
      status: result.status,
      errorKind: result.errorKind,
      reason: job.state.lastErrorReason,
      deliveryOutcome: result.deliveryOutcome,
      missingDeliveryChannel: result.missingDeliveryChannel,
      readOnlyAgent: result.readOnlyAgent,
      ...(waitsForSettings ? { settingsUnreadable: { inARow: settingsRefusalCount(job) } } : {}),
      timeoutMs: result.timeoutMs,
      // One stretch of refusals is one notice, named by its first run: written twice, the chat keeps one.
      runAtMs: job.state.settingsUnreadableSinceMs ?? result.startedAt,
      incident: priorOwnerIncident,
      ...(stoppedAfterActing ? { stoppedAfterActing: true, mainChat: runsInMainChat(state, job) } : {}),
    });
  }

  return shouldDelete;
}

function applyOutcomeToStoredJob(state: CronServiceState, result: TimedCronRunOutcome): void {
  const store = state.store;
  if (!store) {
    return;
  }
  const jobs = store.jobs;
  const job = jobs.find((entry) => entry.id === result.jobId);
  if (!job) {
    state.deps.log.warn(
      { jobId: result.jobId },
      "cron: applyOutcomeToStoredJob — job not found after forceReload, result discarded",
    );
    return;
  }

  const shouldDelete = applyJobResult(state, job, {
    status: result.status,
    error: result.error,
    errorKind: result.errorKind,
    errorReason: result.errorReason,
    timeoutMs: result.timeoutMs,
    delivered: result.delivered,
    deliveryAttempted: result.deliveryAttempted,
    deliveryOutcome: result.deliveryOutcome ?? "not-requested",
    deliveryError: result.deliveryError,
    missingDeliveryChannel: result.missingDeliveryChannel,
    readOnlyAgent: result.readOnlyAgent,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
  });

  emitJobFinished(state, job, result, result.startedAt);

  if (shouldDelete) {
    store.jobs = jobs.filter((entry) => entry.id !== job.id);
    unlinkScheduledTaskFromProjects(state, job.id);
    emit(state, { jobId: job.id, action: "removed" });
  }
}

/** The cron timer's name in the event-loop monitor's blocked lines. */
export const CRON_TIMER_TASK = "cron-timer";

/**
 * One pass of the cron timer, through the periodic-task seam, so a pass that
 * holds the event loop (the store reload, the due-job scan, the persist) is
 * named on the monitor's blocked line. The timer stays off the maintenance
 * scheduler by design: it re-arms for the next job's own time, not a fixed
 * interval. A pass that runs jobs stays open while they run, which the
 * monitor reports as wall time, not as a holder. Not `async`: see armTimer.
 */
function runCronTimerPass(state: CronServiceState): void {
  // The seam settles the pass and hands a rejection to the logger below.
  void runPeriodicTask(
    CRON_TIMER_TASK,
    () => onTimer(state),
    (err) => {
      state.deps.log.error({ err: String(err) }, "cron: timer tick failed");
    },
  );
}

function nextRunnableWakeAtMs(state: CronServiceState): {
  nextAt: number | undefined;
  watchdogOnly: boolean;
} {
  const jobs = state.store?.jobs ?? [];
  const hasFreeSlot = availableConcurrencySlots(state) > 0;
  let earliestRunnable: number | undefined;
  let hasAnyScheduled = false;

  for (const job of jobs) {
    if (!job.enabled) {
      continue;
    }
    const next = job.state.nextRunAtMs;
    if (typeof next !== "number" || !Number.isFinite(next)) {
      continue;
    }
    hasAnyScheduled = true;
    if (typeof job.state.runningAtMs === "number" || hasLiveRunForJob(state, job.id)) {
      continue;
    }
    if (job.schedule.kind === "at" && typeof job.state.actedAtMs === "number") {
      continue;
    }
    if (consumesConcurrencySlot(job) && !hasFreeSlot) {
      continue;
    }
    if (earliestRunnable === undefined || next < earliestRunnable) {
      earliestRunnable = next;
    }
  }

  if (earliestRunnable !== undefined) {
    return { nextAt: earliestRunnable, watchdogOnly: false };
  }
  return { nextAt: undefined, watchdogOnly: hasAnyScheduled };
}

export function armTimer(state: CronServiceState) {
  if (state.timer) {
    clearTimeout(state.timer);
  }
  state.timer = null;
  if (state.stopped) {
    return;
  }
  if (!state.deps.cronEnabled) {
    state.deps.log.debug({}, "cron: armTimer skipped - scheduler disabled");
    return;
  }
  const { nextAt, watchdogOnly } = nextRunnableWakeAtMs(state);
  if (nextAt === undefined) {
    if (watchdogOnly) {
      // Every enabled job is either already running or waiting on a full
      // concurrency slot. Keep a 60 s watchdog armed so stuck runningAtMs
      // markers still get cleared and the scheduler stays alive, without
      // hot-looping every 2 s against a running job's past-due nextRunAtMs.
      armRunningRecheckTimer(state);
      return;
    }
    const jobCount = state.store?.jobs.length ?? 0;
    const enabledCount = state.store?.jobs.filter((j) => j.enabled).length ?? 0;
    const withNextRun =
      state.store?.jobs.filter(
        (j) => j.enabled && typeof j.state.nextRunAtMs === "number" && Number.isFinite(j.state.nextRunAtMs),
      ).length ?? 0;
    state.deps.log.debug({ jobCount, enabledCount, withNextRun }, "cron: armTimer skipped - no jobs with nextRunAtMs");
    return;
  }
  const now = state.deps.nowMs();
  const delay = Math.max(nextAt - now, 0);
  // Floor: when the next wake time is in the past (delay === 0), enforce a
  // minimum delay to prevent a tight setTimeout(0) loop.
  const flooredDelay = delay === 0 ? MIN_REFIRE_GAP_MS : delay;
  // Wake at least once a minute to avoid schedule drift and recover quickly
  // when the process was paused or wall-clock time jumps.
  const clampedDelay = Math.min(flooredDelay, MAX_TIMER_DELAY_MS);
  // Intentionally avoid an `async` timer callback:
  // Vitest's fake-timer helpers can await async callbacks, which would block
  // tests that simulate long-running jobs. Runtime behavior is unchanged.
  state.timer = setTimeout(() => {
    runCronTimerPass(state);
  }, clampedDelay);
  state.deps.log.debug({ nextAt, delayMs: clampedDelay, clamped: delay > MAX_TIMER_DELAY_MS }, "cron: timer armed");
}

function armRunningRecheckTimer(state: CronServiceState) {
  if (state.timer) {
    clearTimeout(state.timer);
  }
  state.timer = null;
  if (state.stopped) {
    return;
  }
  state.timer = setTimeout(() => {
    runCronTimerPass(state);
  }, MAX_TIMER_DELAY_MS);
}

/**
 * Every session store this instance's cron runs land in.
 *
 * Jobs may name their own agent, and an agent may carry its own store path, so
 * the set is derived from the jobs rather than assumed to be one file. With no
 * jobs at all the default agent's store is still swept: yesterday's run rows
 * outlive the job that made them.
 */
function reaperStorePaths(state: CronServiceState): Set<string> {
  const storePaths = new Set<string>();
  if (state.deps.resolveSessionStorePath) {
    const defaultAgentId = state.deps.defaultAgentId ?? DEFAULT_AGENT_ID;
    if (state.store?.jobs?.length) {
      for (const job of state.store.jobs) {
        const agentId = typeof job.agentId === "string" && job.agentId.trim() ? job.agentId : defaultAgentId;
        storePaths.add(state.deps.resolveSessionStorePath(agentId));
      }
    } else {
      storePaths.add(state.deps.resolveSessionStorePath(defaultAgentId));
    }
  } else if (state.deps.sessionStorePath) {
    storePaths.add(state.deps.sessionStorePath);
  }
  return storePaths;
}

/**
 * One pass of the reaper over every store, outside any `locked()` section.
 *
 * Lock ordering, unchanged from the piggyback this replaces: the sweep takes the
 * session-store file lock, so it must never run inside the cron service's own
 * lock.
 */
export async function sweepSessionStores(state: CronServiceState): Promise<void> {
  const storePaths = reaperStorePaths(state);
  if (storePaths.size === 0) {
    state.deps.log.warn({}, "cron: session reaper has no store path to sweep");
    return;
  }
  const nowMs = state.deps.nowMs();
  for (const storePath of storePaths) {
    try {
      await sweepCronRunSessions({
        cronConfig: state.deps.cronConfig,
        sessionStorePath: storePath,
        nowMs,
        log: state.deps.log,
      });
    } catch (err) {
      state.deps.log.warn({ err: String(err), storePath }, "cron: session reaper sweep failed");
    }
  }
}

/** The session reaper's job on the gateway's maintenance scheduler (#13). */
export const CRON_SESSION_REAPER_JOB = "cron-session-reaper";

// One registration per process, on globalThis so a second module graph shares
// it: a start that finds one already registered (another cron service, or one
// whose stop never ran) replaces it rather than being refused for a duplicate
// name.
const SESSION_REAPER_SLOT = Symbol.for("player-one.cron.session-reaper");

function sessionReaperSlot(): { unregister: (() => void) | null } {
  return resolveGlobalSingleton(SESSION_REAPER_SLOT, () => ({ unregister: null }));
}

/**
 * Put the reaper's own cadence on the gateway's maintenance scheduler (#13): a
 * first sweep FIRST_SWEEP_DELAY_MS after the start, then one every
 * SWEEP_CADENCE_MS, independently of whether any job is due, and never in the
 * same tick as another maintenance job. The scheduler never starts a sweep
 * over one still running, and a config reload that starts the service again
 * replaces the registration rather than adding a second cadence.
 */
export function startSessionReaper(state: CronServiceState) {
  stopSessionReaper(state);
  const slot = sessionReaperSlot();
  slot.unregister?.();
  const unregister = registerMaintenanceJob({
    name: CRON_SESSION_REAPER_JOB,
    label: "Scheduled task session cleanup",
    description: "Deletes the sessions of scheduled task runs once they are older than the retention period.",
    intervalMs: SWEEP_CADENCE_MS,
    initialDelayMs: FIRST_SWEEP_DELAY_MS,
    run: () => sweepSessionStores(state),
  });
  slot.unregister = unregister;
  state.reaperUnregister = unregister;
}

export function stopSessionReaper(state: CronServiceState) {
  const unregister = state.reaperUnregister;
  state.reaperUnregister = null;
  if (!unregister) {
    return;
  }
  unregister();
  const slot = sessionReaperSlot();
  if (slot.unregister === unregister) {
    slot.unregister = null;
  }
}

function emitGovernorDeferred(state: CronServiceState, deferredList: GovernorDeferredEntry[]): void {
  for (const deferred of deferredList) {
    emit(state, {
      jobId: deferred.jobId,
      action: "deferred",
      deferredUntilMs: deferred.resumeAtMs,
      deferredReason: deferred.reason,
    });
  }
}

async function claimDueJobs(state: CronServiceState, opts?: { onlyJobIds?: ReadonlySet<string> }): Promise<TickPlan> {
  return await locked(state, async () => {
    if (state.stopped) {
      return { toRun: [], governorDeferred: [], waitingSlotJobIds: [] };
    }
    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    if (state.stopped) {
      return { toRun: [], governorDeferred: [], waitingSlotJobIds: [] };
    }
    const dueCheckNow = state.deps.nowMs();
    let due = collectRunnableJobs(state, dueCheckNow);
    if (opts?.onlyJobIds) {
      due = due.filter((job) => opts.onlyJobIds?.has(job.id));
    }

    // Load-governor deferral (#138 Phase 3): under memory pressure, push
    // non-exempt due jobs forward (staggered) instead of executing them.
    // Deferral deliberately advances nextRunAtMs without execution — the
    // governorDeferred* marker distinguishes it from the silently-skipped
    // bug class (#13992) — and it must always land in the future, or
    // armTimer's MIN_REFIRE_GAP_MS floor turns the tick into a 2s hot loop
    // exactly while the box is under pressure.
    const governorDeferred: GovernorDeferredEntry[] = [];
    if (due.length > 0 && state.deps.planGovernorDeferral) {
      try {
        const plan = state.deps.planGovernorDeferral({ jobs: due, nowMs: dueCheckNow });
        if (plan && plan.run.length + plan.defer.length === due.length) {
          for (const item of plan.defer) {
            const resumeAtMs = Math.max(item.resumeAtMs, dueCheckNow + 1_000);
            item.job.state.nextRunAtMs = resumeAtMs;
            item.job.state.governorDeferredAtMs = dueCheckNow;
            item.job.state.governorDeferredReason = item.reason;
            item.job.state.governorDeferredCount = (item.job.state.governorDeferredCount ?? 0) + 1;
            governorDeferred.push({ jobId: item.job.id, reason: item.reason, resumeAtMs });
          }
          due = plan.run;
        }
      } catch (err) {
        // Fail open: a governor bug means "run everything", never "run nothing".
        state.deps.log.warn({ err: String(err) }, "cron: governor deferral plan failed; running all due jobs");
      }
    }

    let freeSlots = availableConcurrencySlots(state);
    const claimed: Array<{ id: string; job: CronJob; usesConcurrencySlot: boolean }> = [];
    const waitingSlotJobIds: string[] = [];

    for (const job of due) {
      const usesSlot = consumesConcurrencySlot(job);
      if (usesSlot) {
        if (freeSlots <= 0) {
          waitingSlotJobIds.push(job.id);
          continue;
        }
        freeSlots -= 1;
      }
      claimed.push({
        id: job.id,
        job,
        usesConcurrencySlot: usesSlot,
      });
    }

    if (claimed.length === 0) {
      // Use maintenance-only recompute to avoid advancing past-due nextRunAtMs
      // values without execution. This prevents jobs from being silently skipped
      // when the timer wakes up but findDueJobs returns empty (see #13992).
      const changed = recomputeNextRunsForMaintenance(state, {
        recomputeExpired: true,
        nowMs: dueCheckNow,
      });
      if (changed || governorDeferred.length > 0) {
        await persist(state);
      }
      if (state.stopped) {
        return { toRun: [], governorDeferred: [], waitingSlotJobIds: [] };
      }
      return { toRun: [], governorDeferred, waitingSlotJobIds };
    }

    const now = state.deps.nowMs();
    for (const item of claimed) {
      item.job.state.runningAtMs = now;
      item.job.state.lastError = undefined;
    }
    await persist(state);
    if (state.stopped) {
      // stop() landed while persisting runningAtMs. Clear the markers before
      // releasing the lock so the next scheduler start sees these jobs still
      // due, and return nothing to start.
      for (const item of claimed) {
        item.job.state.runningAtMs = undefined;
      }
      await persist(state);
      return { toRun: [], governorDeferred: [], waitingSlotJobIds: [] };
    }
    // Reserve per-run tracking entries only once runningAtMs is durably
    // persisted and the scheduler is still active, so a persist failure or
    // stop() cannot leak a slot or leave a ghost live-run entry.
    const runs = activeTimerRuns(state);
    const toRun: ClaimedTickJob[] = [];
    for (const item of claimed) {
      const runToken = Symbol("cron-timer-run");
      runs.set(runToken, {
        jobId: item.id,
        usesConcurrencySlot: item.usesConcurrencySlot,
      });
      toRun.push({
        id: item.id,
        job: structuredClone(item.job),
        usesConcurrencySlot: item.usesConcurrencySlot,
        runToken,
      });
    }

    return {
      toRun,
      governorDeferred,
      waitingSlotJobIds,
    };
  });
}

async function releaseUnstartedClaimedJobs(state: CronServiceState, items: ClaimedTickJob[]): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const runs = activeTimerRuns(state);
  try {
    await locked(state, async () => {
      await ensureLoaded(state, { forceReload: true, skipRecompute: true });
      if (!state.store) {
        return;
      }
      let changed = false;
      for (const item of items) {
        const job = state.store.jobs.find((entry) => entry.id === item.id);
        if (job && typeof job.state.runningAtMs === "number") {
          job.state.runningAtMs = undefined;
          changed = true;
        }
      }
      if (changed) {
        recomputeNextRunsForMaintenance(state);
        await persist(state);
      }
    });
  } finally {
    for (const item of items) {
      runs.delete(item.runToken);
    }
    armTimer(state);
  }
}

async function runClaimedDueJob(state: CronServiceState, item: ClaimedTickJob): Promise<TimedCronRunOutcome> {
  const { id, job } = item;
  const startedAt = state.deps.nowMs();
  // Counters only (infra/queue-metrics.ts): lateness is the job's due time
  // to this start, which includes its wait behind the jobs ahead of it.
  const dueAtMs = job.state.nextRunAtMs;
  queueStarted(CRON_QUEUE_SERIES, typeof dueAtMs === "number" ? startedAt - dueAtMs : 0);
  job.state.runningAtMs = startedAt;
  emit(state, { jobId: job.id, action: "started", runAtMs: startedAt });
  const jobTimeoutMs = resolveCronJobTimeoutMs(job);

  try {
    const result = await executeJobCoreWithTimeout(state, job);
    queueFinished(CRON_QUEUE_SERIES, state.deps.nowMs() - startedAt);
    return { jobId: id, ...result, startedAt, endedAt: state.deps.nowMs() };
  } catch (err) {
    queueFinished(CRON_QUEUE_SERIES, state.deps.nowMs() - startedAt);
    const errorText = String(err);
    state.deps.log.warn(
      { jobId: id, jobName: job.name, timeoutMs: jobTimeoutMs ?? null },
      `cron: job failed: ${errorText}`,
    );
    return {
      jobId: id,
      status: "error",
      error: errorText,
      startedAt,
      endedAt: state.deps.nowMs(),
    };
  }
}

async function persistCompletedDueJob(state: CronServiceState, result: TimedCronRunOutcome): Promise<void> {
  await locked(state, async () => {
    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    if (result.interrupted) {
      // Clear runningAtMs for a job interrupted by stop(), keeping
      // enabled/nextRunAtMs/lastStatus intact so the next scheduler start
      // re-runs it.
      const job = state.store?.jobs.find((entry) => entry.id === result.jobId);
      if (job) {
        job.state.runningAtMs = undefined;
      }
    } else {
      applyOutcomeToStoredJob(state, result);
    }

    // Use maintenance-only recompute to avoid advancing past-due
    // nextRunAtMs values that became due between findDueJobs and this
    // locked block. The full recomputeNextRuns would silently skip
    // those jobs (advancing nextRunAtMs without execution), causing
    // daily cron schedules to jump 48 h instead of 24 h (#17852).
    recomputeNextRunsForMaintenance(state);
    await persist(state);
  });
}

function hasDueSlotJobWaiting(state: CronServiceState): boolean {
  if (state.stopped || !state.deps.cronEnabled || availableConcurrencySlots(state) <= 0) {
    return false;
  }
  const now = state.deps.nowMs();
  return collectRunnableJobs(state, now).some((job) => consumesConcurrencySlot(job));
}

export async function onTimer(state: CronServiceState) {
  if (state.stopped) {
    return;
  }
  if (state.running) {
    // Re-arm the timer so the scheduler keeps ticking if a previous tick scan
    // is still loading or persisting the store.
    armRunningRecheckTimer(state);
    return;
  }
  state.running = true;
  // Keep a watchdog timer armed while scanning and persisting this tick.
  armRunningRecheckTimer(state);

  let tickPlan: TickPlan;
  try {
    tickPlan = await claimDueJobs(state);
  } finally {
    // Release the scan guard before awaiting job execution so later timers and
    // scheduled tasks due while a long job runs start on time. The session
    // reaper keeps its own cadence now (startSessionReaper, armed by ops.start).
    state.running = false;
    armTimer(state);
  }

  if (state.stopped) {
    await releaseUnstartedClaimedJobs(state, tickPlan.toRun);
    return;
  }
  emitGovernorDeferred(state, tickPlan.governorDeferred);
  if (state.stopped) {
    await releaseUnstartedClaimedJobs(state, tickPlan.toRun);
    return;
  }
  if (tickPlan.toRun.length === 0) {
    return;
  }

  // Slot-consuming jobs already due in this tick wait for a slot freed by this
  // tick's runners so a direct `await onTimer(state)` drains the due batch
  // without holding `state.running` across job execution.
  const tickWaitingSlotIds = new Set(tickPlan.waitingSlotJobIds);

  const runAndFinalize = async (initialItem: ClaimedTickJob): Promise<void> => {
    let current: ClaimedTickJob | undefined = initialItem;
    while (current) {
      const item = current;
      current = undefined;
      try {
        if (state.stopped) {
          queueDropped(CRON_QUEUE_SERIES, 1);
          await persistCompletedDueJob(state, {
            jobId: item.id,
            status: "skipped",
            interrupted: true,
            startedAt: state.deps.nowMs(),
            endedAt: state.deps.nowMs(),
          });
          return;
        }
        const outcome = await runClaimedDueJob(state, item);
        await persistCompletedDueJob(state, outcome);
      } finally {
        activeTimerRuns(state).delete(item.runToken);
        armTimer(state);
      }

      if (state.stopped || !item.usesConcurrencySlot) {
        return;
      }

      if (tickWaitingSlotIds.size > 0) {
        const nextPlan = await claimDueJobs(state, { onlyJobIds: tickWaitingSlotIds });
        if (state.stopped) {
          await releaseUnstartedClaimedJobs(state, nextPlan.toRun);
          return;
        }
        emitGovernorDeferred(state, nextPlan.governorDeferred);
        if (state.stopped) {
          await releaseUnstartedClaimedJobs(state, nextPlan.toRun);
          return;
        }
        const stillWaiting = new Set(nextPlan.waitingSlotJobIds);
        for (const id of tickWaitingSlotIds) {
          if (!stillWaiting.has(id)) {
            tickWaitingSlotIds.delete(id);
          }
        }
        const [first, ...rest] = nextPlan.toRun;
        if (first) {
          queueEnqueued(CRON_QUEUE_SERIES, nextPlan.toRun.length);
          armTimer(state);
          if (rest.length > 0) {
            await Promise.all([runAndFinalize(first), ...rest.map((extra) => runAndFinalize(extra))]);
            return;
          }
          current = first;
          continue;
        }
      }

      // If another slot-consuming job became due while all slots were full,
      // wake the scheduler right away instead of waiting for the 60 s watchdog.
      if (hasDueSlotJobWaiting(state)) {
        runCronTimerPass(state);
      }
    }
  };

  queueEnqueued(CRON_QUEUE_SERIES, tickPlan.toRun.length);
  await Promise.all(tickPlan.toRun.map((item) => runAndFinalize(item)));
}

function isRunnableJob(params: {
  state: CronServiceState;
  job: CronJob;
  nowMs: number;
  skipJobIds?: ReadonlySet<string>;
  skipAtIfAlreadyRan?: boolean;
  allowCronMissedRunByLastRun?: boolean;
}): boolean {
  const { state, job, nowMs } = params;
  if (!job.state) {
    job.state = {};
  }
  if (!job.enabled) {
    return false;
  }
  if (params.skipJobIds?.has(job.id)) {
    return false;
  }
  if (typeof job.state.runningAtMs === "number" || hasLiveRunForJob(state, job.id)) {
    return false;
  }
  if (job.schedule.kind === "at" && typeof job.state.actedAtMs === "number") {
    // Its run has acted and has no result yet, though its running marker was cleared as stuck.
    return false;
  }
  if (params.skipAtIfAlreadyRan && job.schedule.kind === "at" && job.state.lastStatus) {
    // One-shot with terminal status: skip unless it's a transient-error retry.
    // Retries have nextRunAtMs > lastRunAtMs (scheduled after the failed run) (#24355).
    // ok/skipped or error-without-retry always skip (#13845).
    const lastRun = job.state.lastRunAtMs;
    const nextRun = job.state.nextRunAtMs;
    if (
      job.state.lastStatus === "error" &&
      job.enabled &&
      typeof nextRun === "number" &&
      typeof lastRun === "number" &&
      nextRun > lastRun
    ) {
      return nowMs >= nextRun;
    }
    return false;
  }
  const next = job.state.nextRunAtMs;
  if (typeof next === "number" && Number.isFinite(next) && nowMs >= next) {
    return true;
  }
  if (typeof next === "number" && Number.isFinite(next) && next > nowMs && isErrorBackoffPending(job, nowMs)) {
    // Respect active retry backoff windows on restart, but allow missed-slot
    // replay once the backoff window has elapsed.
    return false;
  }
  if (!params.allowCronMissedRunByLastRun || !isWallClockSchedule(job.schedule)) {
    return false;
  }
  if (job.state.governorDeferredAtMs !== undefined) {
    // The future nextRunAtMs is a deliberate load-governor deferral (#138),
    // not a missed slot — replaying it at startup would bypass the deferral.
    return false;
  }
  let previousRunAtMs: number | undefined;
  try {
    previousRunAtMs = computeJobPreviousRunAtMs(job, nowMs);
  } catch {
    return false;
  }
  if (typeof previousRunAtMs !== "number" || !Number.isFinite(previousRunAtMs)) {
    return false;
  }
  const lastRunAtMs = job.state.lastRunAtMs;
  if (typeof lastRunAtMs !== "number" || !Number.isFinite(lastRunAtMs)) {
    // Only replay a "missed slot" when there is concrete run history.
    return false;
  }
  const latestHandledAtMs =
    typeof job.state.resumedAtMs === "number" && Number.isFinite(job.state.resumedAtMs)
      ? Math.max(lastRunAtMs, job.state.resumedAtMs)
      : lastRunAtMs;
  return previousRunAtMs > latestHandledAtMs;
}

function isErrorBackoffPending(job: CronJob, nowMs: number): boolean {
  if (job.schedule.kind === "at" || job.state.lastStatus !== "error") {
    return false;
  }
  if (settingsRefusalCount(job) > 0) {
    // Its next run is the retry itself: a restart does not bring it forward.
    return true;
  }
  const lastRunAtMs = job.state.lastRunAtMs;
  if (typeof lastRunAtMs !== "number" || !Number.isFinite(lastRunAtMs)) {
    return false;
  }
  const consecutiveErrorsRaw = job.state.consecutiveErrors;
  const consecutiveErrors =
    typeof consecutiveErrorsRaw === "number" && Number.isFinite(consecutiveErrorsRaw)
      ? Math.max(1, Math.floor(consecutiveErrorsRaw))
      : 1;
  return nowMs < lastRunAtMs + errorBackoffMs(consecutiveErrors);
}

function collectRunnableJobs(
  state: CronServiceState,
  nowMs: number,
  opts?: {
    skipJobIds?: ReadonlySet<string>;
    skipAtIfAlreadyRan?: boolean;
    allowCronMissedRunByLastRun?: boolean;
  },
): CronJob[] {
  if (!state.store) {
    return [];
  }
  return state.store.jobs.filter((job) =>
    isRunnableJob({
      state,
      job,
      nowMs,
      skipJobIds: opts?.skipJobIds,
      skipAtIfAlreadyRan: opts?.skipAtIfAlreadyRan,
      allowCronMissedRunByLastRun: opts?.allowCronMissedRunByLastRun,
    }),
  );
}

export async function runMissedJobs(state: CronServiceState, opts?: { skipJobIds?: ReadonlySet<string> }) {
  const plan = await planStartupCatchup(state, opts);
  if (plan.candidates.length === 0 && plan.deferredJobIds.length === 0) {
    return;
  }

  const outcomes = await executeStartupCatchupPlan(state, plan);
  await applyStartupCatchupOutcomes(state, plan, outcomes);
}

async function planStartupCatchup(
  state: CronServiceState,
  opts?: { skipJobIds?: ReadonlySet<string> },
): Promise<StartupCatchupPlan> {
  const maxImmediate = Math.max(0, state.deps.maxMissedJobsPerRestart ?? DEFAULT_MAX_MISSED_JOBS_PER_RESTART);
  return locked(state, async () => {
    if (state.stopped) {
      return { candidates: [], deferredJobIds: [], plannedAtMs: 0 };
    }
    await ensureLoaded(state, { skipRecompute: true });
    if (state.stopped || !state.store) {
      return { candidates: [], deferredJobIds: [], plannedAtMs: 0 };
    }

    const now = state.deps.nowMs();
    const missed = collectRunnableJobs(state, now, {
      skipJobIds: opts?.skipJobIds,
      skipAtIfAlreadyRan: true,
      allowCronMissedRunByLastRun: true,
    });
    if (missed.length === 0) {
      return { candidates: [], deferredJobIds: [], plannedAtMs: now };
    }
    const sorted = missed.toSorted((a, b) => (a.state.nextRunAtMs ?? 0) - (b.state.nextRunAtMs ?? 0));
    const startupCandidates = sorted.slice(0, maxImmediate);
    const deferred = sorted.slice(maxImmediate);
    if (deferred.length > 0) {
      state.deps.log.info(
        {
          immediateCount: startupCandidates.length,
          deferredCount: deferred.length,
          totalMissed: missed.length,
        },
        "cron: staggering missed jobs to prevent gateway overload",
      );
    }
    if (startupCandidates.length > 0) {
      state.deps.log.info(
        { count: startupCandidates.length, jobIds: startupCandidates.map((j) => j.id) },
        "cron: running missed jobs after restart",
      );
    }
    for (const job of startupCandidates) {
      job.state.runningAtMs = now;
      job.state.lastError = undefined;
    }
    await persist(state);

    return {
      candidates: startupCandidates.map((job) => ({ jobId: job.id, job })),
      deferredJobIds: deferred.map((job) => job.id),
      plannedAtMs: now,
    };
  });
}

async function executeStartupCatchupPlan(
  state: CronServiceState,
  plan: StartupCatchupPlan,
): Promise<TimedCronRunOutcome[]> {
  const outcomes: TimedCronRunOutcome[] = [];
  for (const candidate of plan.candidates) {
    if (state.stopped) {
      break;
    }
    outcomes.push(await runStartupCatchupCandidate(state, candidate));
  }
  return outcomes;
}

async function runStartupCatchupCandidate(
  state: CronServiceState,
  candidate: StartupCatchupCandidate,
): Promise<TimedCronRunOutcome> {
  const startedAt = state.deps.nowMs();
  emit(state, { jobId: candidate.job.id, action: "started", runAtMs: startedAt });
  try {
    const result = await executeJobCoreWithTimeout(state, candidate.job);
    return {
      jobId: candidate.jobId,
      status: result.status,
      error: result.error,
      errorKind: result.errorKind,
      errorReason: result.errorReason,
      timeoutMs: result.timeoutMs,
      summary: result.summary,
      deliveryAttempted: result.deliveryAttempted,
      deliveryOutcome: result.deliveryOutcome,
      deliveryError: result.deliveryError,
      missingDeliveryChannel: result.missingDeliveryChannel,
      readOnlyAgent: result.readOnlyAgent,
      delivered: result.delivered,
      interrupted: result.interrupted,
      sessionId: result.sessionId,
      sessionKey: result.sessionKey,
      model: result.model,
      provider: result.provider,
      usage: result.usage,
      modelNotice: result.modelNotice,
      startedAt,
      endedAt: state.deps.nowMs(),
    };
  } catch (err) {
    return {
      jobId: candidate.jobId,
      status: "error",
      error: String(err),
      startedAt,
      endedAt: state.deps.nowMs(),
    };
  }
}

async function applyStartupCatchupOutcomes(
  state: CronServiceState,
  plan: StartupCatchupPlan,
  outcomes: TimedCronRunOutcome[],
): Promise<void> {
  const staggerMs = Math.max(0, state.deps.missedJobStaggerMs ?? DEFAULT_MISSED_JOB_STAGGER_MS);
  await locked(state, async () => {
    // Startup catch-up runs during service bootstrap, before the timer loop is
    // armed. Reuse the in-memory store instead of forcing a second reload.
    await ensureLoaded(state, { skipRecompute: true });
    if (!state.store) {
      return;
    }

    const appliedIds = new Set<string>();
    for (const result of outcomes) {
      if (result.interrupted) {
        continue;
      }
      applyOutcomeToStoredJob(state, result);
      appliedIds.add(result.jobId);
    }

    // If stop() cut startup catch-up short (either interrupting an in-flight
    // run or leaving later planned candidates unstarted), clear the runningAtMs
    // markers planStartupCatchup stamped while leaving enabled/nextRunAtMs/
    // lastStatus untouched so the next scheduler start re-runs those jobs.
    if (appliedIds.size < plan.candidates.length) {
      for (const candidate of plan.candidates) {
        if (appliedIds.has(candidate.jobId)) {
          continue;
        }
        const job = state.store.jobs.find((entry) => entry.id === candidate.jobId);
        if (job) {
          job.state.runningAtMs = undefined;
        }
      }
    }

    if (plan.deferredJobIds.length > 0 && !state.stopped) {
      const baseNow = state.deps.nowMs();
      let offset = staggerMs;
      for (const jobId of plan.deferredJobIds) {
        const job = state.store.jobs.find((entry) => entry.id === jobId);
        if (
          !job ||
          !job.enabled ||
          typeof job.state.runningAtMs === "number" ||
          hasLiveRunForJob(state, job.id) ||
          (typeof job.state.lastRunAtMs === "number" && job.state.lastRunAtMs >= plan.plannedAtMs)
        ) {
          continue;
        }
        job.state.nextRunAtMs = baseNow + offset;
        offset += staggerMs;
      }
    }

    // Preserve any new past-due nextRunAtMs values that became due while
    // startup catch-up was running. They should execute on a future tick
    // instead of being silently advanced.
    recomputeNextRunsForMaintenance(state);
    await persist(state);
  });
}

export async function runDueJobs(state: CronServiceState) {
  if (!state.store) {
    return;
  }
  const now = state.deps.nowMs();
  const due = collectRunnableJobs(state, now);
  for (const job of due) {
    await executeJob(state, job, now, { forced: false });
  }
}

export async function executeJobCore(
  state: CronServiceState,
  job: CronJob,
  abortSignal?: AbortSignal,
): Promise<
  CronRunOutcome &
    CronRunTelemetry & {
      delivered?: boolean;
      deliveryAttempted?: boolean;
      /** The isolated run's last answer, not truncated: what a chat delivery posts. */
      outputText?: string;
    }
> {
  // Reports a cancellation as `skipped` and a timeout as `error`, off the
  // abort reason -- the run must not be recorded as a failure just because an
  // operator stopped it (#195).
  const resolveAbortError = () => abortedRunOutcome(abortSignal?.reason);
  const waitWithAbort = async (ms: number) => {
    if (!abortSignal) {
      await new Promise<void>((resolve) => setTimeout(resolve, ms));
      return;
    }
    if (abortSignal.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        abortSignal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        abortSignal.removeEventListener("abort", onAbort);
        resolve();
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  };

  if (abortSignal?.aborted) {
    return resolveAbortError();
  }
  const agentId = normalizeAgentId(job.agentId ?? state.deps.defaultAgentId ?? DEFAULT_AGENT_ID);
  if (state.deps.isAgentIdAllowed && !state.deps.isAgentIdAllowed(agentId)) {
    return { status: "error", error: `cron: unavailable agent id "${agentId}"` };
  }
  const arcCheck = await readOnlyCronJobCheckAsync(
    {
      primaryAgentId: agentId,
      sessionTarget: job.sessionTarget,
      sessionKey: job.sessionKey,
      payloadKind: job.payload.kind,
    },
    { sleep: waitWithAbort, signal: abortSignal },
  );
  if (abortSignal?.aborted) {
    return resolveAbortError();
  }
  if (!arcCheck.allowed) {
    return refusedByArcCheck(arcCheck);
  }
  if (job.payload.kind === "sessionInput") {
    const deliver = state.deps.deliverSessionInput;
    if (!deliver) {
      return { status: "error", error: "session input delivery is unavailable" };
    }
    const sessionKey =
      job.sessionKey?.trim() || (job.sessionTarget.startsWith("session:") ? job.sessionTarget.slice(8).trim() : "");
    if (!sessionKey) {
      return { status: "skipped", error: "session callback has no target chat" };
    }
    const occurrence = (job.state.completedRuns ?? 0) + 1;
    const callbackLineage = timerCallbackLineageOfRun(job);
    // When it was due: a one-shot's own time, since a load-governor deferral (#138) or a retry moves
    // nextRunAtMs. The chat is told how late it is when it arrives (`agents/session-input/timer-callback-lateness.ts`).
    const atMs = job.schedule.kind === "at" ? Date.parse(job.schedule.at) : Number.NaN;
    const scheduledAtMs = Number.isFinite(atMs) ? atMs : job.state.nextRunAtMs;
    const firedAtMs = state.deps.nowMs();
    const deferredReason = job.state.governorDeferredReason;
    if (typeof scheduledAtMs === "number" && firedAtMs - scheduledAtMs >= TIMER_CALLBACK_LATE_AFTER_MS) {
      state.deps.log.info(
        {
          jobId: job.id,
          scheduledAtMs,
          lateMs: firedAtMs - scheduledAtMs,
          deferredReason: deferredReason ?? null,
        },
        "cron: timer callback fired late",
      );
    }
    const effectiveTimerOrigin = effectiveCronJobOrigin(job, state.deps.loadConfig?.());
    const setBy = resolveTimerSetBy(job.payload.setBy);
    const delivery = await deliver({
      sessionKey,
      idempotencyKey: `timer:${job.id}:${occurrence}`,
      systemMessage: job.payload.systemMessage,
      uiMessage: job.payload.uiMessage,
      ...(job.payload.route ? { route: job.payload.route } : {}),
      ...(effectiveTimerOrigin ? { origin: effectiveTimerOrigin } : {}),
      data: {
        source: "timer",
        timerId: job.id,
        // The session that made it, by the runtime's stamp: the callback's turn may drive a coding harness only on
        // its maker's standing, and the job may be gone by then (`agents/harness-permissions/scheduled.ts`). Kept
        // beside the stamps below for a build that reads only this one (a rollback candidate).
        ...(job.makerSessionKey ? { makerSessionKey: job.makerSessionKey } : {}),
        // And the jobs the turn that set it descends from, omitted only when a clean homogeneous timer chain
        // collapsed into this timer (`cron/scheduled-lineage.ts`).
        ...(callbackLineage.parentJobs?.length ? { parentJobs: callbackLineage.parentJobs } : {}),
        // And each one's maker, the timer's own taken here from the job while it is still known: a one-shot timer
        // is deleted once it fires, so the turn its callback starts carries who made it (`cron/scheduled-lineage.ts`).
        scheduledJobMakers: callbackLineage.scheduledJobMakers,
        uiMessage: job.payload.uiMessage,
        setBy,
        occurrence,
        repeatCount: job.payload.maxRuns,
        scheduledAtMs,
        firedAtMs,
        ...(job.payload.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
        ...(deferredReason ? { deferredByLoadGovernor: deferredReason } : {}),
      },
    });
    return delivery === "dropped"
      ? {
          status: "skipped",
          error: "originating chat no longer exists",
          summary: job.payload.uiMessage,
        }
      : { status: "ok", summary: job.payload.uiMessage };
  }
  // A main job anyone but the operator made runs on its own unless the chat it wakes is its maker's own, so its words
  // never land in another agent's live chat (`agents/harness-permissions/job-maker.ts`; the review of lane G, G4).
  const isolatedMain = job.sessionTarget === "main" && state.deps.mainJobRunsIsolated?.(job) === true;
  if (job.sessionTarget === "main" && !isolatedMain) {
    const text = resolveJobPayloadTextForMain(job);
    if (!text) {
      const kind = job.payload.kind;
      return {
        status: "skipped",
        error:
          kind === "systemEvent"
            ? "main job requires non-empty systemEvent text"
            : 'main job requires payload.kind="systemEvent"',
      };
    }
    // Preserve the job session namespace for main-target reminders so heartbeat
    // routing can deliver follow-through in the originating channel/thread.
    // Downstream runtime wiring canonicalizes/guards this key per agent.
    const targetMainSessionKey = job.sessionKey;
    const effectiveSystemEventOrigin =
      job.payload.kind === "systemEvent" ? effectiveCronJobOrigin(job, state.deps.loadConfig?.()) : undefined;
    state.deps.enqueueSystemEvent(text, {
      agentId: job.agentId,
      sessionKey: targetMainSessionKey,
      contextKey: `cron:${job.id}`,
      // The heartbeat this wakes carries the origin of the turn that set the job, and the jobs it descends from.
      ...(effectiveSystemEventOrigin ? { origin: effectiveSystemEventOrigin } : {}),
      ...scheduledJobsOfRun(job),
    });
    if (job.wakeMode === "now" && state.deps.runSentryOnce) {
      const reason = `cron:${job.id}`;
      const maxWaitMs = state.deps.wakeNowHeartbeatBusyMaxWaitMs ?? 2 * 60_000;
      const retryDelayMs = state.deps.wakeNowHeartbeatBusyRetryDelayMs ?? 250;
      const waitStartedAt = state.deps.nowMs();

      let heartbeatResult: SentryRunResult;
      for (;;) {
        if (abortSignal?.aborted) {
          return resolveAbortError();
        }
        heartbeatResult = await state.deps.runSentryOnce({
          reason,
          agentId: job.agentId,
          sessionKey: targetMainSessionKey,
          // Cron-triggered heartbeats should deliver to the last active channel.
          // Without this override, heartbeat target defaults to "none" (since
          // e2362d35) and cron main-session responses are silently swallowed.
          sentry: { target: "last" },
          // Marked as the turn acts, so a restart mid-turn does not wake the chat again for this job.
          onActed: () => {
            void markJobActed(state, job.id);
          },
        });
        if (heartbeatResult.status !== "skipped" || heartbeatResult.reason !== "requests-in-flight") {
          break;
        }
        if (abortSignal?.aborted) {
          return resolveAbortError();
        }
        if (state.deps.nowMs() - waitStartedAt > maxWaitMs) {
          if (abortSignal?.aborted) {
            return resolveAbortError();
          }
          state.deps.requestSentryNow({
            reason,
            agentId: job.agentId,
            sessionKey: targetMainSessionKey,
          });
          return { status: "ok", summary: text };
        }
        await waitWithAbort(retryDelayMs);
      }

      if (heartbeatResult.status === "ran") {
        return { status: "ok", summary: text };
      } else if (heartbeatResult.status === "skipped") {
        return { status: "skipped", error: heartbeatResult.reason, summary: text };
      } else {
        if (heartbeatResult.acted === true) {
          // The chat's turn may already have done part of the work: the job is not run again (`applyJobResult`).
          await markJobActed(state, job.id);
        }
        return { status: "error", error: heartbeatResult.reason, summary: text };
      }
    } else {
      if (abortSignal?.aborted) {
        return resolveAbortError();
      }
      state.deps.requestSentryNow({
        reason: `cron:${job.id}`,
        agentId: job.agentId,
        sessionKey: targetMainSessionKey,
      });
      return { status: "ok", summary: text };
    }
  }

  const isolatedMessage = isolatedMain
    ? resolveJobPayloadTextForMain(job)
    : job.payload.kind === "agentTurn"
      ? job.payload.message
      : undefined;
  if (!isolatedMessage) {
    return isolatedMain
      ? { status: "skipped", error: "main job requires non-empty systemEvent text" }
      : { status: "skipped", error: "isolated job requires payload.kind=agentTurn" };
  }
  if (abortSignal?.aborted) {
    return resolveAbortError();
  }

  const res = await state.deps.runIsolatedAgentJob({
    job,
    message: isolatedMessage,
    abortSignal,
    onActed: () => {
      void markJobActed(state, job.id);
    },
  });

  if (res.ownerAssumed) {
    // The run assumed the operator for a job that named no owner. Stamp the
    // STORED job (the runner holds a JSON copy, see ops.ts) so every later run
    // reads the owner instead of assuming it, and persist now rather than
    // waiting for the next tick's write.
    const stored = state.store?.jobs.find((entry) => entry.id === job.id);
    for (const target of [stored, job]) {
      if (target && !target.createdBy) {
        target.createdBy = res.ownerAssumed;
      }
    }
    if (stored) {
      stored.updatedAtMs = state.deps.nowMs();
      await persist(state);
      state.deps.log.info(
        `[cron:${job.id}] owner stamped: createdBy=${res.ownerAssumed.provider}/${res.ownerAssumed.senderId}`,
      );
    }
  }

  if (abortSignal?.aborted) {
    return resolveAbortError();
  }

  return {
    status: res.status,
    error: res.error,
    errorKind: res.errorKind,
    errorReason: res.errorReason,
    ...(res.ownerFailure ? { ownerFailure: true } : {}),
    summary: res.summary,
    outputText: res.outputText,
    delivered: res.delivered,
    deliveryAttempted: res.deliveryAttempted,
    deliveryOutcome: res.deliveryOutcome,
    deliveryError: res.deliveryError,
    missingDeliveryChannel: res.missingDeliveryChannel,
    readOnlyAgent: res.readOnlyAgent,
    sessionId: res.sessionId,
    sessionKey: res.sessionKey,
    model: res.model,
    provider: res.provider,
    usage: res.usage,
    modelNotice: res.modelNotice,
  };
}

/**
 * Execute a job. This version is used by the `run` command and other
 * places that need the full execution with state updates.
 */
export async function executeJob(state: CronServiceState, job: CronJob, _nowMs: number, _opts: { forced: boolean }) {
  if (!job.state) {
    job.state = {};
  }
  const startedAt = state.deps.nowMs();
  job.state.runningAtMs = startedAt;
  job.state.lastError = undefined;
  emit(state, { jobId: job.id, action: "started", runAtMs: startedAt });

  let coreResult: {
    status: CronRunStatus;
    delivered?: boolean;
    deliveryAttempted?: boolean;
    deliveryOutcome?: CronRunDeliveryOutcome;
  } & CronRunOutcome &
    CronRunTelemetry;
  try {
    coreResult = await executeJobCore(state, job);
  } catch (err) {
    coreResult = {
      status: "error",
      error: String(err),
      ...(isModelFallbackFailureError(err) || isFailoverError(err) ? { ownerFailure: true } : {}),
    };
  }
  coreResult = postRunToChat(state, job, coreResult);

  const endedAt = state.deps.nowMs();
  const shouldDelete = applyJobResult(state, job, {
    status: coreResult.status,
    error: coreResult.error,
    errorKind: coreResult.errorKind,
    errorReason: coreResult.errorReason,
    timeoutMs: coreResult.timeoutMs,
    delivered: coreResult.delivered,
    deliveryAttempted: coreResult.deliveryAttempted,
    deliveryOutcome: coreResult.deliveryOutcome ?? "not-requested",
    deliveryError: coreResult.deliveryError,
    missingDeliveryChannel: coreResult.missingDeliveryChannel,
    readOnlyAgent: coreResult.readOnlyAgent,
    startedAt,
    endedAt,
  });

  emitJobFinished(state, job, coreResult, startedAt);

  if (shouldDelete && state.store) {
    state.store.jobs = state.store.jobs.filter((j) => j.id !== job.id);
    unlinkScheduledTaskFromProjects(state, job.id);
    emit(state, { jobId: job.id, action: "removed" });
  }
}

function emitJobFinished(
  state: CronServiceState,
  job: CronJob,
  result: {
    status: CronRunStatus;
    delivered?: boolean;
  } & CronRunOutcome &
    CronRunTelemetry,
  runAtMs: number,
) {
  emit(state, {
    jobId: job.id,
    action: "finished",
    status: result.status,
    error: result.error,
    summary: result.summary,
    delivered: result.delivered,
    deliveryStatus: job.state.lastDeliveryStatus,
    deliveryError: job.state.lastDeliveryError,
    sessionId: result.sessionId,
    sessionKey: result.sessionKey,
    runAtMs,
    durationMs: job.state.lastDurationMs,
    nextRunAtMs: job.state.nextRunAtMs,
    model: result.model,
    provider: result.provider,
    usage: result.usage,
    modelNotice: result.modelNotice,
  });
}

export function wake(
  state: CronServiceState,
  opts: { mode: "now" | "next-sentry"; text: string; origin?: MessageOrigin },
) {
  const text = opts.text.trim();
  if (!text) {
    return { ok: false } as const;
  }
  state.deps.enqueueSystemEvent(text, opts.origin ? { origin: opts.origin } : undefined);
  if (opts.mode === "now") {
    const reason = resolveSystemEventOriginClass(opts.origin) === "outside" ? "outside-events" : "wake";
    state.deps.requestSentryNow({ reason });
  }
  return { ok: true } as const;
}

export function stopTimer(state: CronServiceState) {
  if (state.timer) {
    clearTimeout(state.timer);
  }
  state.timer = null;
}

export function emit(state: CronServiceState, evt: CronEvent) {
  try {
    state.deps.onEvent?.(evt);
  } catch {
    /* ignore */
  }
}

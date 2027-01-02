import crypto from "node:crypto";
import { normalizeAgentId } from "../../routing/session-key.js";
import { effectiveCronJobOrigin } from "../creator-owner.js";
import { parseAbsoluteTimeMs } from "../parse.js";
import {
  coerceFiniteScheduleNumber,
  computeNextRunAtMs,
  computePreviousRunAtMs,
  CRON_NEXT_RUN_HORIZON_MS,
  isWallClockSchedule,
} from "../schedule.js";
import { normalizeParentLineage } from "../scheduled-lineage.js";
import { normalizeCronStaggerMs, resolveCronStaggerMs, resolveDefaultCronStaggerMs } from "../stagger.js";
import { normalizeCronTimesSchedule } from "../times.js";
import type {
  CronDelivery,
  CronDeliveryPatch,
  CronFailureAlert,
  CronJob,
  CronJobCreate,
  CronJobPatch,
  CronPayload,
  CronPayloadPatch,
  CronTimesSchedule,
} from "../types.js";
import { normalizeHttpWebhookUrl } from "../webhook-url.js";
import { CRON_JOB_WRITTEN_BY_OPERATOR } from "../written-by.js";
import { resolveInitialCronDelivery } from "./initial-delivery.js";
import {
  normalizeOptionalAgentId,
  normalizeOptionalSessionKey,
  normalizeOptionalText,
  normalizePayloadToSystemText,
  normalizeRequiredName,
} from "./normalize.js";
import { hasActiveTimerRun, type CronServiceState } from "./state.js";

const STUCK_RUN_MS = 2 * 60 * 60 * 1000;
const STAGGER_OFFSET_CACHE_MAX = 4096;
const staggerOffsetCache = new Map<string, number>();

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function resolveStableCronOffsetMs(jobId: string, staggerMs: number) {
  if (staggerMs <= 1) {
    return 0;
  }
  const cacheKey = `${staggerMs}:${jobId}`;
  const cached = staggerOffsetCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const digest = crypto.createHash("sha256").update(jobId).digest();
  const offset = digest.readUInt32BE(0) % staggerMs;
  if (staggerOffsetCache.size >= STAGGER_OFFSET_CACHE_MAX) {
    const first = staggerOffsetCache.keys().next();
    if (!first.done) {
      staggerOffsetCache.delete(first.value);
    }
  }
  staggerOffsetCache.set(cacheKey, offset);
  return offset;
}

function computeStaggeredCronNextRunAtMs(job: CronJob, nowMs: number) {
  if (job.schedule.kind !== "cron") {
    return computeNextRunAtMs(job.schedule, nowMs);
  }

  const staggerMs = resolveCronStaggerMs(job.schedule);
  const offsetMs = resolveStableCronOffsetMs(job.id, staggerMs);
  if (offsetMs <= 0) {
    return computeNextRunAtMs(job.schedule, nowMs);
  }

  // Shift the schedule cursor backwards by the per-job offset so we can still
  // target the current schedule window if its staggered slot has not passed yet.
  let cursorMs = Math.max(0, nowMs - offsetMs);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const baseNext = computeNextRunAtMs(job.schedule, cursorMs);
    if (baseNext === undefined) {
      return undefined;
    }
    const shifted = baseNext + offsetMs;
    if (shifted > nowMs) {
      return shifted;
    }
    cursorMs = Math.max(cursorMs + 1, baseNext + 1_000);
  }
  return undefined;
}

function computeStaggeredCronPreviousRunAtMs(job: CronJob, nowMs: number) {
  if (job.schedule.kind !== "cron") {
    return undefined;
  }

  const staggerMs = resolveCronStaggerMs(job.schedule);
  const offsetMs = resolveStableCronOffsetMs(job.id, staggerMs);
  if (offsetMs <= 0) {
    return computePreviousRunAtMs(job.schedule, nowMs);
  }

  // Shift the cursor backwards by the same per-job offset used for next-run
  // math so previous-run lookup matches the effective staggered schedule.
  let cursorMs = Math.max(0, nowMs - offsetMs);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const basePrevious = computePreviousRunAtMs(job.schedule, cursorMs);
    if (basePrevious === undefined) {
      return undefined;
    }
    const shifted = basePrevious + offsetMs;
    if (shifted <= nowMs) {
      return shifted;
    }
    cursorMs = Math.max(0, basePrevious - 1_000);
  }
  return undefined;
}

function resolveEveryAnchorMs(params: { schedule: { everyMs: number; anchorMs?: number }; fallbackAnchorMs: number }) {
  const coerced = coerceFiniteScheduleNumber(params.schedule.anchorMs);
  if (coerced !== undefined) {
    return Math.max(0, Math.floor(coerced));
  }
  if (isFiniteTimestamp(params.fallbackAnchorMs)) {
    return Math.max(0, Math.floor(params.fallbackAnchorMs));
  }
  return 0;
}

/**
 * A cron argument the caller can fix, refused as bad input rather than a fault.
 *
 * Everything `createJob` and `applyJobPatch` reject is a statement about the
 * parameters the caller sent: a payload kind that does not go with a session
 * target, a webhook destination that is not an http(s) URL, an agent id this
 * installation does not have. The type is what lets the gateway answer
 * INVALID_REQUEST with the sentence alone.
 *
 * Untyped, such a refusal reaches the caller through the generic request
 * wrapper as `UNAVAILABLE` with `Error: ` glued to the front of the message,
 * and raises a `request handler failed` ERROR in the log for what is a typo in
 * a URL. The 0.3.206 integration-4 probe read that on the impossible-schedule
 * refusal (abnormality 2); typing only that one left every sibling refusal on
 * the old path, and integration-5 read the same two faults back on
 * `delivery.to` (abnormality 1). The class is therefore the whole family, not
 * one member of it.
 */
export class CronJobParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronJobParamError";
  }
}

/**
 * A `times` schedule in its canonical form, or a refusal naming what to fix.
 * The gateway checks the same rules before it gets here; this is the service's
 * own guard, for the callers that do not come through it (a backup restore).
 */
function canonicalTimesSchedule(schedule: CronTimesSchedule): CronTimesSchedule {
  const normalized = normalizeCronTimesSchedule(schedule as unknown as Record<string, unknown>);
  if (!normalized.ok) {
    throw new CronJobParamError(`cron: ${normalized.message}`);
  }
  return normalized.schedule;
}

export function assertSupportedJobSpec(job: Pick<CronJob, "sessionTarget" | "payload">) {
  if (job.payload.kind === "sessionInput") {
    if (!job.sessionTarget.startsWith("session:")) {
      throw new CronJobParamError('sessionInput cron jobs require sessionTarget="session:<id>"');
    }
    return;
  }
  const isIsolatedLike =
    job.sessionTarget === "isolated" || job.sessionTarget === "current" || job.sessionTarget.startsWith("session:");
  if (job.sessionTarget === "main" && job.payload.kind !== "systemEvent") {
    throw new CronJobParamError('main cron jobs require payload.kind="systemEvent"');
  }
  if (isIsolatedLike && job.payload.kind !== "agentTurn") {
    throw new CronJobParamError('isolated/current/session cron jobs require payload.kind="agentTurn"');
  }
}

function assertMainSessionAgentId(job: Pick<CronJob, "sessionTarget" | "agentId">, defaultAgentId: string | undefined) {
  if (job.sessionTarget !== "main") {
    return;
  }
  if (!job.agentId) {
    return;
  }
  const normalized = normalizeAgentId(job.agentId);
  const normalizedDefault = normalizeAgentId(defaultAgentId);
  if (normalized !== normalizedDefault) {
    throw new CronJobParamError(
      `cron: sessionTarget "main" is only valid for the default agent. Use sessionTarget "isolated" with payload.kind "agentTurn" for non-default agents (agentId: ${job.agentId})`,
    );
  }
}

function assertCronAgentIdAllowed(
  job: Pick<CronJob, "agentId">,
  opts: {
    defaultAgentId?: string;
    isAgentIdAllowed?: (agentId: string) => boolean;
  },
) {
  if (!opts.isAgentIdAllowed) {
    return;
  }
  const agentId = normalizeAgentId(job.agentId ?? opts.defaultAgentId);
  if (!opts.isAgentIdAllowed(agentId)) {
    throw new CronJobParamError(`cron: unavailable agent id "${agentId}"`);
  }
}

const TELEGRAM_TME_URL_REGEX = /^https?:\/\/t\.me\/|t\.me\//i;
const TELEGRAM_SLASH_TOPIC_REGEX = /^-?\d+\/\d+$/;

function validateTelegramDeliveryTarget(to: string | undefined): string | undefined {
  if (!to) {
    return undefined;
  }
  const trimmed = to.trim();
  if (TELEGRAM_TME_URL_REGEX.test(trimmed)) {
    return undefined;
  }
  if (TELEGRAM_SLASH_TOPIC_REGEX.test(trimmed)) {
    return `Invalid Telegram delivery target "${to}". Use colon (:) as delimiter for topics, not slash. Valid formats: -1001234567890, -1001234567890:123, -1001234567890:topic:123, @username, https://t.me/username`;
  }
  return undefined;
}

function assertDeliverySupport(job: Pick<CronJob, "sessionTarget" | "delivery">) {
  // No delivery object or mode is "none" -- nothing to validate.
  if (!job.delivery || job.delivery.mode === "none") {
    return;
  }
  // Webhook delivery is allowed for any session target
  if (job.delivery.mode === "webhook") {
    const target = normalizeHttpWebhookUrl(job.delivery.to);
    if (!target) {
      throw new CronJobParamError("cron webhook delivery requires delivery.to to be a valid http(s) URL");
    }
    job.delivery.to = target;
    return;
  }
  // A run bound to a chat already answers in it; only an isolated run has an
  // answer to post into one.
  if (job.delivery.mode === "chat") {
    if (job.sessionTarget !== "isolated") {
      throw new CronJobParamError('cron chat delivery is only supported for sessionTarget="isolated"');
    }
    return;
  }
  const isIsolatedLike =
    job.sessionTarget === "isolated" || job.sessionTarget === "current" || job.sessionTarget.startsWith("session:");
  if (!isIsolatedLike) {
    throw new CronJobParamError('cron channel delivery config is only supported for sessionTarget="isolated"');
  }
  if (job.delivery.channel === "telegram") {
    const telegramError = validateTelegramDeliveryTarget(job.delivery.to);
    if (telegramError) {
      throw new CronJobParamError(telegramError);
    }
  }
}

function assertFailureDestinationSupport(job: Pick<CronJob, "sessionTarget" | "delivery">) {
  const failureDestination = job.delivery?.failureDestination;
  if (!failureDestination) {
    return;
  }
  if (job.sessionTarget === "main" && job.delivery?.mode !== "webhook") {
    throw new CronJobParamError(
      'cron delivery.failureDestination is only supported for sessionTarget="isolated" unless delivery.mode="webhook"',
    );
  }
  if (failureDestination.mode === "webhook") {
    const target = normalizeHttpWebhookUrl(failureDestination.to);
    if (!target) {
      throw new CronJobParamError(
        "cron failure destination webhook requires delivery.failureDestination.to to be a valid http(s) URL",
      );
    }
    failureDestination.to = target;
  }
}

export function findJob(state: CronServiceState, id: string) {
  return state.store?.jobs.find((j) => j.id === id);
}

export function findJobOrThrow(state: CronServiceState, id: string) {
  const job = findJob(state, id);
  if (!job) {
    throw new Error(`unknown cron job id: ${id}`);
  }
  return job;
}

export function computeJobNextRunAtMs(job: CronJob, nowMs: number): number | undefined {
  if (!job.enabled) {
    return undefined;
  }
  if (job.schedule.kind === "every") {
    const everyMsRaw = coerceFiniteScheduleNumber(job.schedule.everyMs);
    if (everyMsRaw === undefined) {
      return undefined;
    }
    const everyMs = Math.max(1, Math.floor(everyMsRaw));
    const lastRunAtMs = job.state.lastRunAtMs;
    if (typeof lastRunAtMs === "number" && Number.isFinite(lastRunAtMs)) {
      const nextFromLastRun = Math.floor(lastRunAtMs) + everyMs;
      if (nextFromLastRun > nowMs) {
        return nextFromLastRun;
      }
    }
    const fallbackAnchorMs = isFiniteTimestamp(job.createdAtMs) ? job.createdAtMs : nowMs;
    const anchorMs = resolveEveryAnchorMs({
      schedule: job.schedule,
      fallbackAnchorMs,
    });
    const next = computeNextRunAtMs({ ...job.schedule, everyMs, anchorMs }, nowMs);
    return isFiniteTimestamp(next) ? next : undefined;
  }
  if (job.schedule.kind === "at") {
    // Handle both canonical `at` (string) and legacy `atMs` (number) fields.
    // The store migration should convert atMs→at, but be defensive in case
    // the migration hasn't run yet or was bypassed.
    const schedule = job.schedule as { at?: string; atMs?: number | string };
    const atMs =
      typeof schedule.atMs === "number" && Number.isFinite(schedule.atMs) && schedule.atMs > 0
        ? schedule.atMs
        : typeof schedule.atMs === "string"
          ? parseAbsoluteTimeMs(schedule.atMs)
          : typeof schedule.at === "string"
            ? parseAbsoluteTimeMs(schedule.at)
            : null;
    // One-shot jobs stay due until they successfully finish, but if the
    // schedule was updated to a time after the last run, re-arm the job.
    if (job.state.lastStatus === "ok" && job.state.lastRunAtMs) {
      if (atMs !== null && Number.isFinite(atMs) && atMs > job.state.lastRunAtMs) {
        return atMs;
      }
      return undefined;
    }
    return atMs !== null && Number.isFinite(atMs) ? atMs : undefined;
  }
  const next = computeStaggeredCronNextRunAtMs(job, nowMs);
  if (next === undefined && isWallClockSchedule(job.schedule)) {
    const nextSecondMs = Math.floor(nowMs / 1000) * 1000 + 1000;
    return computeStaggeredCronNextRunAtMs(job, nextSecondMs);
  }
  return isFiniteTimestamp(next) ? next : undefined;
}

/**
 * A schedule that can never fire, named apart from its siblings.
 *
 * It is a `CronJobParamError` like every other refusal about the parameters a
 * caller sent, so it answers INVALID_REQUEST with the sentence alone; the
 * separate name is for the callers that treat "this expression never matches"
 * differently from "this URL is not a URL" (0.3.206 integration-4,
 * abnormality 2).
 */
export class CronScheduleUnreachableError extends CronJobParamError {
  constructor(message: string) {
    super(message);
    this.name = "CronScheduleUnreachableError";
  }
}

/**
 * Refuse a cron expression that has no run to schedule, by name.
 *
 * `0 0 31 2 *` parses, so nothing rejected it, and the 0.3.206 integration-3
 * probe's job then took four paid model turns in 23 seconds (abnormality 1).
 * The scheduler no longer loops on such a job, but accepting one at all leaves
 * a task on the dashboard that will never fire and never says why.
 * Called wherever a job's schedule is set: creation, restore and update.
 *
 * The question is about the expression, not about the switch beside it, so the
 * enabled flag no longer gates it: `cron.add` with `enabled: false` used to be
 * accepted because a disabled job has no `nextRunAtMs` to miss, and the refusal
 * then surfaced only when somebody tried to turn the task on and could not, for
 * ever (0.3.206 integration-4, abnormality 3). A disabled job is therefore
 * asked what its next run would be with the flag lifted.
 */
export function assertCronScheduleCanFire(job: CronJob, nowMs: number): void {
  if (job.schedule.kind !== "cron") {
    return;
  }
  if (job.enabled && job.state.nextRunAtMs !== undefined) {
    return;
  }
  let nextRunAtMs: number | undefined;
  try {
    nextRunAtMs = computeJobNextRunAtMs(job.enabled ? job : { ...job, enabled: true }, nowMs);
  } catch {
    // A malformed expression is somebody else's refusal (the schema, or the
    // schedule-error counter). This one only ever speaks about an expression
    // that parses and still never matches.
    return;
  }
  if (nextRunAtMs !== undefined) {
    return;
  }
  const years = Math.round(CRON_NEXT_RUN_HORIZON_MS / (365 * 24 * 60 * 60 * 1000));
  throw new CronScheduleUnreachableError(
    `cron: schedule expression "${job.schedule.expr}" has no run in the next ${years} years, so it can never fire. Check the day of month against the month (there is no 31 February).`,
  );
}

export function computeJobPreviousRunAtMs(job: CronJob, nowMs: number): number | undefined {
  if (!job.enabled || !isWallClockSchedule(job.schedule)) {
    return undefined;
  }
  const previous =
    job.schedule.kind === "times"
      ? computePreviousRunAtMs(job.schedule, nowMs)
      : computeStaggeredCronPreviousRunAtMs(job, nowMs);
  return isFiniteTimestamp(previous) ? previous : undefined;
}

/** Maximum consecutive schedule errors before auto-disabling a job. */
const MAX_SCHEDULE_ERRORS = 3;

export function recordScheduleComputeError(params: { state: CronServiceState; job: CronJob; err: unknown }): boolean {
  const { state, job, err } = params;
  const errorCount = (job.state.scheduleErrorCount ?? 0) + 1;
  const errText = String(err);

  job.state.scheduleErrorCount = errorCount;
  job.state.nextRunAtMs = undefined;
  job.state.lastError = `schedule error: ${errText}`;

  if (errorCount >= MAX_SCHEDULE_ERRORS) {
    job.enabled = false;
    state.deps.log.error(
      { jobId: job.id, name: job.name, errorCount, err: errText },
      "cron: auto-disabled job after repeated schedule errors",
    );

    // Notify the user so the auto-disable is not silent (#28861).
    const notifyText = `⚠️ Cron job "${job.name}" has been auto-disabled after ${errorCount} consecutive schedule errors. Last error: ${errText}`;
    const effectiveOrigin = effectiveCronJobOrigin(job, state.deps.loadConfig?.());
    state.deps.enqueueSystemEvent(notifyText, {
      agentId: job.agentId,
      sessionKey: job.sessionKey,
      contextKey: `cron:${job.id}:auto-disabled`,
      origin: effectiveOrigin ?? "cron",
    });
    state.deps.requestSentryNow({
      reason: `cron:${job.id}:auto-disabled`,
      agentId: job.agentId,
      sessionKey: job.sessionKey,
    });
  } else {
    state.deps.log.warn(
      { jobId: job.id, name: job.name, errorCount, err: errText },
      "cron: failed to compute next run for job (skipping)",
    );
  }

  return true;
}

function normalizeJobTickState(params: { state: CronServiceState; job: CronJob; nowMs: number }): {
  changed: boolean;
  skip: boolean;
} {
  const { state, job, nowMs } = params;
  let changed = false;

  if (!job.state) {
    job.state = {};
    changed = true;
  }

  if (!job.enabled) {
    if (job.state.nextRunAtMs !== undefined) {
      job.state.nextRunAtMs = undefined;
      changed = true;
    }
    if (job.state.runningAtMs !== undefined) {
      job.state.runningAtMs = undefined;
      changed = true;
    }
    return { changed, skip: true };
  }

  if (!isFiniteTimestamp(job.state.nextRunAtMs) && job.state.nextRunAtMs !== undefined) {
    job.state.nextRunAtMs = undefined;
    changed = true;
  }

  const runningAt = job.state.runningAtMs;
  if (typeof runningAt === "number" && nowMs - runningAt > STUCK_RUN_MS && !hasActiveTimerRun(state, job.id)) {
    state.deps.log.warn({ jobId: job.id, runningAtMs: runningAt }, "cron: clearing stuck running marker");
    job.state.runningAtMs = undefined;
    changed = true;
  }

  return { changed, skip: false };
}

function walkSchedulableJobs(
  state: CronServiceState,
  fn: (params: { job: CronJob; nowMs: number }) => boolean,
  nowMs = state.deps.nowMs(),
): boolean {
  if (!state.store) {
    return false;
  }
  let changed = false;
  for (const job of state.store.jobs) {
    const tick = normalizeJobTickState({ state, job, nowMs });
    if (tick.changed) {
      changed = true;
    }
    if (tick.skip) {
      continue;
    }
    if (fn({ job, nowMs })) {
      changed = true;
    }
  }
  return changed;
}

export function recomputeJobNextRunAtMs(params: { state: CronServiceState; job: CronJob; nowMs: number }) {
  let changed = false;
  try {
    const newNext = computeJobNextRunAtMs(params.job, params.nowMs);
    if (params.job.state.nextRunAtMs !== newNext) {
      params.job.state.nextRunAtMs = newNext;
      changed = true;
    }
    // Clear schedule error count on successful computation.
    if (params.job.state.scheduleErrorCount) {
      params.job.state.scheduleErrorCount = undefined;
      changed = true;
    }
  } catch (err) {
    if (recordScheduleComputeError({ state: params.state, job: params.job, err })) {
      changed = true;
    }
  }
  return changed;
}

export function recomputeNextRuns(state: CronServiceState): boolean {
  return walkSchedulableJobs(state, ({ job, nowMs: now }) => {
    let changed = false;
    // Only recompute if nextRunAtMs is missing or already past-due.
    // Preserving a still-future nextRunAtMs avoids accidentally advancing
    // a job that hasn't fired yet (e.g. during restart recovery).
    const nextRun = job.state.nextRunAtMs;
    const isDueOrMissing = !isFiniteTimestamp(nextRun) || now >= nextRun;
    if (isDueOrMissing) {
      if (recomputeJobNextRunAtMs({ state, job, nowMs: now })) {
        changed = true;
      }
    }
    return changed;
  });
}

/**
 * Maintenance-only version of recomputeNextRuns that handles disabled jobs
 * and stuck markers, but does NOT recompute nextRunAtMs for enabled jobs
 * with existing values. Used during timer ticks when no due jobs were found
 * to prevent silently advancing past-due nextRunAtMs values without execution
 * (see #13992).
 */
export function recomputeNextRunsForMaintenance(
  state: CronServiceState,
  opts?: { recomputeExpired?: boolean; nowMs?: number },
): boolean {
  const recomputeExpired = opts?.recomputeExpired ?? false;
  return walkSchedulableJobs(
    state,
    ({ job, nowMs: now }) => {
      let changed = false;
      if (!isFiniteTimestamp(job.state.nextRunAtMs)) {
        // Missing or invalid nextRunAtMs is always repaired.
        if (recomputeJobNextRunAtMs({ state, job, nowMs: now })) {
          changed = true;
        }
      } else if (recomputeExpired && now >= job.state.nextRunAtMs && typeof job.state.runningAtMs !== "number") {
        // Only advance when the expired slot was already executed.
        // If not, preserve the past-due value so the job can still run.
        const lastRun = job.state.lastRunAtMs;
        const alreadyExecutedSlot = isFiniteTimestamp(lastRun) && lastRun >= job.state.nextRunAtMs;
        if (alreadyExecutedSlot) {
          if (recomputeJobNextRunAtMs({ state, job, nowMs: now })) {
            changed = true;
          }
        }
      }
      return changed;
    },
    opts?.nowMs,
  );
}

export function nextWakeAtMs(state: CronServiceState) {
  const jobs = state.store?.jobs ?? [];
  const enabled = jobs.filter((j) => j.enabled && isFiniteTimestamp(j.state.nextRunAtMs));
  if (enabled.length === 0) {
    return undefined;
  }
  const first = enabled[0]?.state.nextRunAtMs;
  if (!isFiniteTimestamp(first)) {
    return undefined;
  }
  return enabled.reduce((min, j) => {
    const next = j.state.nextRunAtMs;
    return isFiniteTimestamp(next) ? Math.min(min, next) : min;
  }, first);
}

export function createJob(state: CronServiceState, input: CronJobCreate): CronJob {
  const now = state.deps.nowMs();
  const id = crypto.randomUUID();
  const schedule =
    input.schedule.kind === "every"
      ? {
          ...input.schedule,
          anchorMs: resolveEveryAnchorMs({
            schedule: input.schedule,
            fallbackAnchorMs: now,
          }),
        }
      : input.schedule.kind === "cron"
        ? (() => {
            const explicitStaggerMs = normalizeCronStaggerMs(input.schedule.staggerMs);
            if (explicitStaggerMs !== undefined) {
              return { ...input.schedule, staggerMs: explicitStaggerMs };
            }
            const defaultStaggerMs = resolveDefaultCronStaggerMs(input.schedule.expr);
            return defaultStaggerMs !== undefined ? { ...input.schedule, staggerMs: defaultStaggerMs } : input.schedule;
          })()
        : input.schedule.kind === "times"
          ? canonicalTimesSchedule(input.schedule)
          : input.schedule;
  const deleteAfterRun =
    typeof input.deleteAfterRun === "boolean" ? input.deleteAfterRun : schedule.kind === "at" ? true : undefined;
  const enabled = typeof input.enabled === "boolean" ? input.enabled : true;
  const job: CronJob = {
    id,
    agentId: normalizeOptionalAgentId(input.agentId),
    sessionKey: normalizeOptionalSessionKey((input as { sessionKey?: unknown }).sessionKey),
    // Provenance, stamped once by the turn that created the task and carried
    // through the backup path by `restorePortable`, which builds here too.
    // Elevation reads it as the job's owner, and it is the only thing that
    // names a person on a task created in a dashboard chat: while this line was
    // missing, `cron.add` accepted `createdBy`, `normalizeCronJobCreate`
    // trimmed it, and the store then wrote `"createdBy": null` (0.3.205 N2).
    ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    // The session that made it: the runtime's stamp, which `cron.add` takes only from its own backend (`agents/harness-permissions/job-maker.ts`).
    ...(typeof input.makerSessionKey === "string" && input.makerSessionKey.trim()
      ? { makerSessionKey: input.makerSessionKey.trim() }
      : {}),
    // The jobs the turn that made it descends from: the runtime's stamp, as the maker is (`cron/scheduled-lineage.ts`).
    // And their maker stamps, which the runtime states with them.
    ...normalizeParentLineage(input.parentJobs, input.parentJobMakers),
    // Who wrote its words: the gateway's stamp from the caller, never params (`cron/written-by.ts`).
    ...(input.writtenBy === CRON_JOB_WRITTEN_BY_OPERATOR ? { writtenBy: CRON_JOB_WRITTEN_BY_OPERATOR } : {}),
    name: normalizeRequiredName(input.name),
    description: normalizeOptionalText(input.description),
    enabled,
    deleteAfterRun,
    createdAtMs: now,
    updatedAtMs: now,
    schedule,
    sessionTarget: input.sessionTarget,
    wakeMode: input.wakeMode,
    payload: input.payload,
    delivery: resolveInitialCronDelivery(input),
    failureAlert: input.failureAlert,
    state: {
      ...input.state,
    },
  };
  assertSupportedJobSpec(job);
  assertMainSessionAgentId(job, state.deps.defaultAgentId);
  assertCronAgentIdAllowed(job, state.deps);
  assertDeliverySupport(job);
  assertFailureDestinationSupport(job);
  job.state.nextRunAtMs = computeJobNextRunAtMs(job, now);
  assertCronScheduleCanFire(job, now);
  return job;
}

/**
 * Forget the owner-notice incident, so the next failure is reported at once.
 *
 * Shared by the two places that mean "this schedule starts afresh": re-enabling
 * it, and resetting its attempt budget.
 */
export function clearOwnerIncident(job: CronJob): void {
  job.state.ownerIncidentFailures = undefined;
  job.state.ownerIncidentNotifiedAt = undefined;
  job.state.ownerIncidentSuccesses = undefined;
  // Started afresh by the operator: no longer the task that stopped after acting.
  job.state.stoppedAfterActing = undefined;
  job.state.settingsUnreadableCount = undefined;
  job.state.settingsUnreadableSinceMs = undefined;
}

export function applyJobPatch(
  job: CronJob,
  patch: CronJobPatch,
  opts: {
    defaultAgentId?: string;
    isAgentIdAllowed?: (agentId: string) => boolean;
  } = {},
) {
  if ("agentId" in patch) {
    const nextAgentId = normalizeOptionalAgentId((patch as { agentId?: unknown }).agentId);
    assertCronAgentIdAllowed({ agentId: nextAgentId }, opts);
  }
  // The gateway states it on every edit it applies (`cron/written-by.ts`): set, or present and empty to clear.
  if ("writtenBy" in patch) {
    if (patch.writtenBy === CRON_JOB_WRITTEN_BY_OPERATOR) {
      job.writtenBy = CRON_JOB_WRITTEN_BY_OPERATOR;
    } else {
      delete job.writtenBy;
    }
  }
  // The gateway states it on an edit that reshapes the job (`agents/harness-permissions/job-maker.ts`): set, or present and empty to clear.
  if ("makerSessionKey" in patch) {
    const maker = typeof patch.makerSessionKey === "string" ? patch.makerSessionKey.trim() : "";
    if (maker) {
      job.makerSessionKey = maker;
    } else {
      delete job.makerSessionKey;
    }
  }
  // The gateway states it on an edit that reshapes the job (`cron/scheduled-lineage.ts`): set, or present and empty to clear.
  // Their maker stamps go with them: set together, cleared together.
  if ("parentJobs" in patch) {
    const lineage = normalizeParentLineage(patch.parentJobs, patch.parentJobMakers);
    delete job.parentJobs;
    delete job.parentJobMakers;
    Object.assign(job, lineage);
  }
  if ("name" in patch) {
    job.name = normalizeRequiredName(patch.name);
  }
  if ("description" in patch) {
    job.description = normalizeOptionalText(patch.description);
  }
  if (typeof patch.enabled === "boolean") {
    if (patch.enabled && !job.enabled) {
      // Turning a schedule back on is the operator saying "try again", so the
      // failure incident it was turned off during is over. Carrying the old
      // notice threshold forward would leave the first failures after the fix
      // below it, and say nothing.
      clearOwnerIncident(job);
    }
    job.enabled = patch.enabled;
  }
  if (typeof patch.deleteAfterRun === "boolean") {
    job.deleteAfterRun = patch.deleteAfterRun;
  }
  if (patch.schedule) {
    if (patch.schedule.kind === "cron") {
      const explicitStaggerMs = normalizeCronStaggerMs(patch.schedule.staggerMs);
      if (explicitStaggerMs !== undefined) {
        job.schedule = { ...patch.schedule, staggerMs: explicitStaggerMs };
      } else if (job.schedule.kind === "cron") {
        job.schedule = { ...patch.schedule, staggerMs: job.schedule.staggerMs };
      } else {
        const defaultStaggerMs = resolveDefaultCronStaggerMs(patch.schedule.expr);
        job.schedule =
          defaultStaggerMs !== undefined ? { ...patch.schedule, staggerMs: defaultStaggerMs } : patch.schedule;
      }
    } else if (patch.schedule.kind === "times") {
      job.schedule = canonicalTimesSchedule(patch.schedule);
    } else {
      job.schedule = patch.schedule;
    }
  }
  if (patch.sessionTarget) {
    job.sessionTarget = patch.sessionTarget;
  }
  if (patch.wakeMode) {
    job.wakeMode = patch.wakeMode;
  }
  if (patch.payload) {
    job.payload = mergeCronPayload(job.payload, patch.payload, patch.kindChangeOrigin);
  }
  if (!patch.delivery && patch.payload?.kind === "agentTurn") {
    // Back-compat: legacy clients still update delivery via payload fields.
    const legacyDeliveryPatch = buildLegacyDeliveryPatch(patch.payload);
    const isIsolatedLike =
      job.sessionTarget === "isolated" || job.sessionTarget === "current" || job.sessionTarget.startsWith("session:");
    if (legacyDeliveryPatch && isIsolatedLike && job.payload.kind === "agentTurn") {
      job.delivery = mergeCronDelivery(job.delivery, legacyDeliveryPatch);
    }
  }
  if (patch.delivery) {
    job.delivery = mergeCronDelivery(job.delivery, patch.delivery);
  }
  if ("failureAlert" in patch) {
    job.failureAlert = mergeCronFailureAlert(job.failureAlert, patch.failureAlert);
  }
  if (job.sessionTarget === "main" && job.delivery?.mode !== "webhook" && job.delivery?.failureDestination) {
    throw new CronJobParamError(
      'cron delivery.failureDestination is only supported for sessionTarget="isolated" unless delivery.mode="webhook"',
    );
  }
  if (job.sessionTarget === "main" && job.delivery?.mode !== "webhook") {
    job.delivery = undefined;
  }
  if (patch.state) {
    // The scheduler's own marks that a one-time job may have acted, and its record of refusals, are never taken from a patch.
    const {
      actedAtMs: _acted,
      resumedAtMs: _resumed,
      stoppedAfterActing: _stopped,
      settingsUnreadableCount: _refusals,
      settingsUnreadableSinceMs: _refusedSince,
      ...patchState
    } = patch.state;
    job.state = { ...job.state, ...patchState };
  }
  if ("agentId" in patch) {
    job.agentId = normalizeOptionalAgentId((patch as { agentId?: unknown }).agentId);
  }
  if ("sessionKey" in patch) {
    job.sessionKey = normalizeOptionalSessionKey((patch as { sessionKey?: unknown }).sessionKey);
  }
  assertSupportedJobSpec(job);
  assertMainSessionAgentId(job, opts?.defaultAgentId);
  assertDeliverySupport(job);
  assertFailureDestinationSupport(job);
}

function mergeCronPayload(
  existing: CronPayload,
  patch: CronPayloadPatch,
  kindChangeOrigin: CronJobPatch["kindChangeOrigin"],
): CronPayload {
  if (patch.kind !== existing.kind) {
    // A job that changes kind does not keep the origin of the turn that set the old kind: that turn never asked for
    // this one (the review of lane G, H1). It takes the one the gateway states for the operator's own edit, or none.
    const built = buildPayloadFromPatch(patch);
    return kindChangeOrigin ? { ...built, origin: kindChangeOrigin } : built;
  }

  if (patch.kind === "systemEvent") {
    if (existing.kind !== "systemEvent") {
      return buildPayloadFromPatch(patch);
    }
    const text = typeof patch.text === "string" ? patch.text : existing.text;
    // The origin and owner-authority withholding of the turn that set it stay: an update never changes them.
    return {
      kind: "systemEvent",
      text,
      ...(existing.origin ? { origin: existing.origin } : {}),
      ...(existing.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
    };
  }

  if (patch.kind === "sessionInput") {
    if (existing.kind !== "sessionInput") {
      return buildPayloadFromPatch(patch);
    }
    return {
      kind: "sessionInput",
      systemMessage: typeof patch.systemMessage === "string" ? patch.systemMessage : existing.systemMessage,
      uiMessage: typeof patch.uiMessage === "string" ? patch.uiMessage : existing.uiMessage,
      maxRuns: typeof patch.maxRuns === "number" ? patch.maxRuns : existing.maxRuns,
      // The origin and owner-authority withholding of the turn that set it stay: an update never changes them.
      ...(existing.origin ? { origin: existing.origin } : {}),
      ...(existing.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
      // Who asked for the timer stays through an update of its text.
      ...(existing.setBy ? { setBy: existing.setBy } : {}),
    };
  }

  if (existing.kind !== "agentTurn") {
    return buildPayloadFromPatch(patch);
  }

  const next: Extract<CronPayload, { kind: "agentTurn" }> = { ...existing };
  if (typeof patch.message === "string") {
    next.message = patch.message;
  }
  // `null` is the explicit clear sentinel: a merge can otherwise only set a
  // field, never unset it, so a stale model/thinking pin could not be removed
  // via update (you had to recreate the job). See cron-scheduling skill.
  if (patch.model === null) {
    delete next.model;
  } else if (typeof patch.model === "string") {
    next.model = patch.model;
  }
  if (patch.thinking === null) {
    delete next.thinking;
  } else if (typeof patch.thinking === "string") {
    next.thinking = patch.thinking;
  }
  if (typeof patch.timeoutSeconds === "number") {
    next.timeoutSeconds = patch.timeoutSeconds;
  }
  if (typeof patch.lightContext === "boolean") {
    next.lightContext = patch.lightContext;
  }
  if (patch.elevated === "inherit" || patch.elevated === "off") {
    next.elevated = patch.elevated;
  }
  if (typeof patch.allowUnsafeExternalContent === "boolean") {
    next.allowUnsafeExternalContent = patch.allowUnsafeExternalContent;
  }
  if (typeof patch.deliver === "boolean") {
    next.deliver = patch.deliver;
  }
  if (typeof patch.channel === "string") {
    next.channel = patch.channel;
  }
  if (typeof patch.to === "string") {
    next.to = patch.to;
  }
  if (typeof patch.bestEffortDeliver === "boolean") {
    next.bestEffortDeliver = patch.bestEffortDeliver;
  }
  return next;
}

function buildLegacyDeliveryPatch(payload: Extract<CronPayloadPatch, { kind: "agentTurn" }>): CronDeliveryPatch | null {
  const deliver = payload.deliver;
  const toRaw = typeof payload.to === "string" ? payload.to.trim() : "";
  const hasLegacyHints =
    typeof deliver === "boolean" || typeof payload.bestEffortDeliver === "boolean" || Boolean(toRaw);
  if (!hasLegacyHints) {
    return null;
  }

  const patch: CronDeliveryPatch = {};
  let hasPatch = false;

  if (deliver === false) {
    patch.mode = "none";
    hasPatch = true;
  } else if (deliver === true || toRaw) {
    patch.mode = "announce";
    hasPatch = true;
  }

  if (typeof payload.channel === "string") {
    const channel = payload.channel.trim().toLowerCase();
    patch.channel = channel ? channel : undefined;
    hasPatch = true;
  }
  if (typeof payload.to === "string") {
    patch.to = payload.to.trim();
    hasPatch = true;
  }
  if (typeof payload.bestEffortDeliver === "boolean") {
    patch.bestEffort = payload.bestEffortDeliver;
    hasPatch = true;
  }

  return hasPatch ? patch : null;
}

function buildPayloadFromPatch(patch: CronPayloadPatch): CronPayload {
  if (patch.kind === "systemEvent") {
    if (typeof patch.text !== "string" || patch.text.length === 0) {
      throw new CronJobParamError('cron.update payload.kind="systemEvent" requires text');
    }
    return { kind: "systemEvent", text: patch.text };
  }

  if (patch.kind === "sessionInput") {
    if (typeof patch.systemMessage !== "string" || patch.systemMessage.length === 0) {
      throw new CronJobParamError('cron.update payload.kind="sessionInput" requires systemMessage');
    }
    if (typeof patch.uiMessage !== "string" || patch.uiMessage.length === 0) {
      throw new CronJobParamError('cron.update payload.kind="sessionInput" requires uiMessage');
    }
    if (typeof patch.maxRuns !== "number") {
      throw new CronJobParamError('cron.update payload.kind="sessionInput" requires maxRuns');
    }
    return {
      kind: "sessionInput",
      systemMessage: patch.systemMessage,
      uiMessage: patch.uiMessage,
      maxRuns: patch.maxRuns,
    };
  }

  if (typeof patch.message !== "string" || patch.message.length === 0) {
    throw new CronJobParamError('cron.update payload.kind="agentTurn" requires message');
  }

  return {
    kind: "agentTurn",
    message: patch.message,
    // A clear sentinel (null) only makes sense when merging into an existing
    // agentTurn payload; when the kind changes there is nothing to clear.
    model: typeof patch.model === "string" ? patch.model : undefined,
    thinking: typeof patch.thinking === "string" ? patch.thinking : undefined,
    timeoutSeconds: patch.timeoutSeconds,
    elevated: patch.elevated,
    lightContext: patch.lightContext,
    allowUnsafeExternalContent: patch.allowUnsafeExternalContent,
    deliver: patch.deliver,
    channel: patch.channel,
    to: patch.to,
    bestEffortDeliver: patch.bestEffortDeliver,
  };
}

function normalizeOptionalTrimmedString(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : undefined;
}

function mergeCronDelivery(existing: CronDelivery | undefined, patch: CronDeliveryPatch): CronDelivery {
  const next: CronDelivery = {
    mode: existing?.mode ?? "none",
    channel: existing?.channel,
    to: existing?.to,
    accountId: existing?.accountId,
    bestEffort: existing?.bestEffort,
    // Carried like the rest: an edit to any other field of the delivery used
    // to drop it, so a task told to stay quiet started reporting quiet runs.
    deliverWhenQuiet: existing?.deliverWhenQuiet,
    sessionKey: existing?.sessionKey,
    failureDestination: existing?.failureDestination,
  };

  if (typeof patch.mode === "string") {
    next.mode = (patch.mode as string) === "deliver" ? "announce" : patch.mode;
  }
  if ("channel" in patch) {
    next.channel = normalizeOptionalTrimmedString(patch.channel);
  }
  if ("to" in patch) {
    next.to = normalizeOptionalTrimmedString(patch.to);
  }
  if ("accountId" in patch) {
    next.accountId = normalizeOptionalTrimmedString(patch.accountId);
  }
  if (typeof patch.bestEffort === "boolean") {
    next.bestEffort = patch.bestEffort;
  }
  if (typeof patch.deliverWhenQuiet === "boolean") {
    next.deliverWhenQuiet = patch.deliverWhenQuiet;
  }
  if ("sessionKey" in patch) {
    next.sessionKey = normalizeOptionalTrimmedString(patch.sessionKey);
  }
  // Only a chat delivery records a chat. Switched to another mode, the task
  // forgets it; switched back, the gateway records the task's own chat again.
  if (next.mode !== "chat") {
    next.sessionKey = undefined;
  }
  if ("failureDestination" in patch) {
    if (patch.failureDestination === undefined) {
      next.failureDestination = undefined;
    } else {
      const existingFd = next.failureDestination;
      const patchFd = patch.failureDestination;
      const nextFd: typeof next.failureDestination = {
        channel: existingFd?.channel,
        to: existingFd?.to,
        accountId: existingFd?.accountId,
        mode: existingFd?.mode,
      };
      if (patchFd) {
        if ("channel" in patchFd) {
          const channel = typeof patchFd.channel === "string" ? patchFd.channel.trim() : "";
          nextFd.channel = channel ? channel : undefined;
        }
        if ("to" in patchFd) {
          const to = typeof patchFd.to === "string" ? patchFd.to.trim() : "";
          nextFd.to = to ? to : undefined;
        }
        if ("accountId" in patchFd) {
          const accountId = typeof patchFd.accountId === "string" ? patchFd.accountId.trim() : "";
          nextFd.accountId = accountId ? accountId : undefined;
        }
        if ("mode" in patchFd) {
          const mode = typeof patchFd.mode === "string" ? patchFd.mode.trim() : "";
          nextFd.mode = mode === "announce" || mode === "webhook" ? mode : undefined;
        }
      }
      next.failureDestination = nextFd;
    }
  }

  return next;
}

function mergeCronFailureAlert(
  existing: CronFailureAlert | false | undefined,
  patch: CronFailureAlert | false | undefined,
): CronFailureAlert | false | undefined {
  if (patch === false) {
    return false;
  }
  if (patch === undefined) {
    return existing;
  }
  const base = existing === false || existing === undefined ? {} : existing;
  const next: CronFailureAlert = { ...base };

  if ("after" in patch) {
    const after = typeof patch.after === "number" && Number.isFinite(patch.after) ? patch.after : 0;
    next.after = after > 0 ? Math.floor(after) : undefined;
  }
  if ("channel" in patch) {
    next.channel = normalizeOptionalTrimmedString(patch.channel);
  }
  if ("to" in patch) {
    next.to = normalizeOptionalTrimmedString(patch.to);
  }
  if ("cooldownMs" in patch) {
    const cooldownMs =
      typeof patch.cooldownMs === "number" && Number.isFinite(patch.cooldownMs) ? patch.cooldownMs : -1;
    next.cooldownMs = cooldownMs >= 0 ? Math.floor(cooldownMs) : undefined;
  }
  if ("mode" in patch) {
    const mode = typeof patch.mode === "string" ? patch.mode.trim() : "";
    next.mode = mode === "announce" || mode === "webhook" ? mode : undefined;
  }
  if ("accountId" in patch) {
    const accountId = typeof patch.accountId === "string" ? patch.accountId.trim() : "";
    next.accountId = accountId ? accountId : undefined;
  }

  return next;
}

export function isJobDue(job: CronJob, nowMs: number, opts: { forced: boolean }) {
  if (!job.state) {
    job.state = {};
  }
  if (typeof job.state.runningAtMs === "number") {
    return false;
  }
  if (opts.forced) {
    return true;
  }
  return job.enabled && typeof job.state.nextRunAtMs === "number" && nowMs >= job.state.nextRunAtMs;
}

export function resolveJobPayloadTextForMain(job: CronJob): string | undefined {
  if (job.payload.kind !== "systemEvent") {
    return undefined;
  }
  const text = normalizePayloadToSystemText(job.payload);
  return text.trim() ? text : undefined;
}

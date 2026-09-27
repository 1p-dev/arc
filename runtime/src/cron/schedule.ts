import { Cron } from "croner";
import { parseAbsoluteTimeMs } from "./parse.js";
import { type CronTimesSchedule, cronTimesPatterns, normalizeCronTimesSchedule } from "./times.js";
import type { CronSchedule } from "./types.js";

const CRON_EVAL_CACHE_MAX = 512;

/**
 * How far ahead a cron expression must fire to count as schedulable at all.
 *
 * `0 0 31 2 *` -- the 31st of February -- is syntactically valid and can never
 * occur. The 0.3.206 integration-3 probe scheduled one, forced a single run, and
 * got four paid model turns in 23 seconds (abnormality 1): each run wrote a
 * `nextRunAtMs` about seven seconds later, so "impossible" resolved to "due
 * now". Answering "never" is what stops that, and it has to be an answer this
 * module can give rather than a croner detail, so a bounded horizon decides it:
 * an expression with no occurrence inside five years has no next run.
 *
 * The one satisfiable standard expression that horizon can misjudge is `29 2`
 * in the run-up to a non-leap century year -- from 2097 the next 29 February is
 * 2104, seven years out -- which is refused by name at creation rather than
 * silently mis-scheduled. A job that fires once every eight years is not what
 * this scheduler is for, and the trade buys a definite "never" for every
 * expression that has one.
 */
export const CRON_NEXT_RUN_HORIZON_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const cronEvalCache = new Map<string, Cron>();

/**
 * The timezone a cron schedule runs in: its own `tz`, or else this runtime's.
 * `cron.status` reports the runtime's, so the scheduled-task editor can show
 * it beside an empty timezone field without writing it into the job.
 */
export function resolveCronTimezone(tz?: string) {
  const trimmed = typeof tz === "string" ? tz.trim() : "";
  if (trimmed) {
    return trimmed;
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function resolveCachedCron(expr: string, timezone: string): Cron {
  const key = `${timezone}\u0000${expr}`;
  const cached = cronEvalCache.get(key);
  if (cached) {
    return cached;
  }
  if (cronEvalCache.size >= CRON_EVAL_CACHE_MAX) {
    const oldest = cronEvalCache.keys().next().value;
    if (oldest) {
      cronEvalCache.delete(oldest);
    }
  }
  const next = new Cron(expr, { timezone, catch: false });
  cronEvalCache.set(key, next);
  return next;
}

/**
 * A schedule that names clock times -- a cron expression or a list of times --
 * as against an instant or an interval. These share the scheduler's wall-clock
 * handling: the refire floor, "never" meaning disable, and one catch-up replay
 * of a slot missed while the runtime was down.
 */
export function isWallClockSchedule(
  schedule: CronSchedule,
): schedule is Extract<CronSchedule, { kind: "cron" }> | CronTimesSchedule {
  return schedule.kind === "cron" || schedule.kind === "times";
}

/**
 * One croner evaluator per distinct minute of a `times` schedule, in its
 * timezone. A stored schedule is read through the same normalizer the service
 * writes with, so a hand-edited `jobs.json` in another order still runs, and one
 * that cannot be read throws a sentence the schedule-error counter records.
 */
function resolveCronsFromTimesSchedule(schedule: CronTimesSchedule): Cron[] {
  const normalized = normalizeCronTimesSchedule(schedule as unknown as Record<string, unknown>);
  if (!normalized.ok) {
    throw new Error(`invalid times schedule: ${normalized.message}`);
  }
  const timezone = resolveCronTimezone(normalized.schedule.tz);
  return cronTimesPatterns(normalized.schedule).map((pattern) => resolveCachedCron(pattern, timezone));
}

function resolveCronFromSchedule(schedule: { tz?: string; expr?: unknown; cron?: unknown }): Cron | undefined {
  const exprSource = typeof schedule.expr === "string" ? schedule.expr : schedule.cron;
  if (typeof exprSource !== "string") {
    throw new Error("invalid cron schedule: expr is required");
  }
  const expr = exprSource.trim();
  if (!expr) {
    return undefined;
  }
  return resolveCachedCron(expr, resolveCronTimezone(schedule.tz));
}

export function coerceFiniteScheduleNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function computeNextRunAtMs(schedule: CronSchedule, nowMs: number): number | undefined {
  if (schedule.kind === "at") {
    // Handle both canonical `at` (string) and legacy `atMs` (number) fields.
    // The store migration should convert atMs→at, but be defensive in case
    // the migration hasn't run yet or was bypassed.
    const sched = schedule as { at?: string; atMs?: number | string };
    const atMs =
      typeof sched.atMs === "number" && Number.isFinite(sched.atMs) && sched.atMs > 0
        ? sched.atMs
        : typeof sched.atMs === "string"
          ? parseAbsoluteTimeMs(sched.atMs)
          : typeof sched.at === "string"
            ? parseAbsoluteTimeMs(sched.at)
            : null;
    if (atMs === null) {
      return undefined;
    }
    return atMs > nowMs ? atMs : undefined;
  }

  if (schedule.kind === "every") {
    const everyMsRaw = coerceFiniteScheduleNumber(schedule.everyMs);
    if (everyMsRaw === undefined) {
      return undefined;
    }
    const everyMs = Math.max(1, Math.floor(everyMsRaw));
    const anchorRaw = coerceFiniteScheduleNumber(schedule.anchorMs);
    const anchor = Math.max(0, Math.floor(anchorRaw ?? nowMs));
    if (nowMs < anchor) {
      return anchor;
    }
    const elapsed = nowMs - anchor;
    const steps = Math.max(1, Math.floor((elapsed + everyMs - 1) / everyMs));
    return anchor + steps * everyMs;
  }

  if (schedule.kind === "times") {
    // The earliest upcoming time across the list, on an allowed weekday.
    let earliest: number | undefined;
    for (const cron of resolveCronsFromTimesSchedule(schedule)) {
      const candidate = nextCronRunWithinHorizon(cron, nowMs);
      if (candidate !== undefined && (earliest === undefined || candidate < earliest)) {
        earliest = candidate;
      }
    }
    return earliest;
  }

  const cron = resolveCronFromSchedule(schedule as { tz?: string; expr?: unknown; cron?: unknown });
  if (!cron) {
    return undefined;
  }
  return nextCronRunWithinHorizon(cron, nowMs);
}

function nextCronRunWithinHorizon(cron: Cron, nowMs: number): number | undefined {
  // Every candidate leaves through here, so "no occurrence within the horizon"
  // is one answer with one owner rather than a check each return had to repeat.
  const withinHorizon = (candidate: number | undefined): number | undefined =>
    candidate !== undefined &&
    Number.isFinite(candidate) &&
    candidate > nowMs &&
    candidate <= nowMs + CRON_NEXT_RUN_HORIZON_MS
      ? candidate
      : undefined;

  const nextMs = cron.nextRun(new Date(nowMs))?.getTime();
  if (nextMs !== undefined && Number.isFinite(nextMs) && nextMs > nowMs) {
    return withinHorizon(nextMs);
  }

  // Workaround for croner year-rollback bug: some timezone/date combinations
  // (e.g. Asia/Shanghai) cause nextRun to return a timestamp in a past year.
  // Retry from a later reference point when the returned time is not in the
  // future. A missing first answer is a different thing: croner searched and
  // found no occurrence at all (`0 0 31 2 *` answers null), and there is nothing
  // for a later reference point to rescue, so that is already "never".
  if (nextMs === undefined || !Number.isFinite(nextMs)) {
    return undefined;
  }
  const nextSecondMs = Math.floor(nowMs / 1000) * 1000 + 1000;
  const retryMs = cron.nextRun(new Date(nextSecondMs))?.getTime();
  if (retryMs !== undefined && Number.isFinite(retryMs) && retryMs > nowMs) {
    return withinHorizon(retryMs);
  }
  // Still in the past — try from start of tomorrow (UTC) as a broader reset.
  const tomorrowMs = new Date(nowMs).setUTCHours(24, 0, 0, 0);
  const retry2Ms = cron.nextRun(new Date(tomorrowMs))?.getTime();
  if (retry2Ms !== undefined && Number.isFinite(retry2Ms) && retry2Ms > nowMs) {
    return withinHorizon(retry2Ms);
  }
  return undefined;
}

export function computePreviousRunAtMs(schedule: CronSchedule, nowMs: number): number | undefined {
  if (schedule.kind === "times") {
    let latest: number | undefined;
    for (const cron of resolveCronsFromTimesSchedule(schedule)) {
      const candidate = previousCronRun(cron, nowMs);
      if (candidate !== undefined && (latest === undefined || candidate > latest)) {
        latest = candidate;
      }
    }
    return latest;
  }
  if (schedule.kind !== "cron") {
    return undefined;
  }
  const cron = resolveCronFromSchedule(schedule as { tz?: string; expr?: unknown; cron?: unknown });
  if (!cron) {
    return undefined;
  }
  return previousCronRun(cron, nowMs);
}

function previousCronRun(cron: Cron, nowMs: number): number | undefined {
  const previousRuns = cron.previousRuns(1, new Date(nowMs));
  const previous = previousRuns[0];
  if (!previous) {
    return undefined;
  }
  const previousMs = previous.getTime();
  if (!Number.isFinite(previousMs)) {
    return undefined;
  }
  if (previousMs >= nowMs) {
    return undefined;
  }
  return previousMs;
}

export function clearCronScheduleCacheForTest(): void {
  cronEvalCache.clear();
}

export function getCronScheduleCacheSizeForTest(): number {
  return cronEvalCache.size;
}

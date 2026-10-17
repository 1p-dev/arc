/**
 * One timer, one queue: the gateway's periodic maintenance jobs, run one at a
 * time (#13).
 *
 * Every maintenance job used to own a `setInterval`, all of them created in the
 * same tick at boot, so any two coincided at each multiple of the LCM of their
 * periods and landed on the event loop as one combined stall. Prime periods
 * (31s, 67s, 71s against the 60s health refresh) made the coincidences rarer;
 * they could not remove them, and every timer added later had to remember the
 * rule. Here overlap is ruled out by construction:
 *
 * - One timer is armed for the earliest due job, and when it fires exactly one
 *   job runs. Nothing else starts until that job has returned or settled, or has
 *   passed its ceiling (below), so a job never overlaps another job that is
 *   within its ceiling, and never overlaps itself.
 * - The next job always starts from a fresh timer, never in the same tick as the
 *   one before it, so the loop gets to poll I/O between two jobs even when both
 *   were due at the same moment.
 * - Due jobs run earliest-due first, ties in declaration order: the order is the
 *   one written down, not one that emerges from boot order.
 * - A job's next run is due one interval after its last run started, as with
 *   `setInterval`. A run that took longer than its interval is next due one
 *   interval after it finished, so an overrunning job cannot run back to back.
 *   Runs missed while the queue was busy are coalesced into one, never replayed.
 * - A job that throws or rejects goes to its own `onError`, or is logged, and the
 *   queue moves on.
 * - The ceiling is enforced on the queue, because a job cannot be pre-empted. A
 *   run that passes its ceiling is reported and released: the queue moves on to
 *   the other jobs, while that job stays in flight and is not started again until
 *   its run settles; it is then due as above. Without the release, one run that
 *   never settles (a stat on a stalled mount, a channel probe that ignores its
 *   timeout) would stop every other job for the life of the process. Releasing
 *   costs nothing against the stall this file exists for: the ceiling timer can
 *   only fire while the loop is free, so by then the run is waiting on I/O, not
 *   holding the loop. The warning repeats while the run goes on, at a doubling
 *   gap capped at ten minutes, and once more when it ends.
 * - Due times and durations are on the monotonic clock, so a wall-clock step
 *   neither moves a job nor inflates a duration. Wall time appears only in what
 *   `snapshot()` reports.
 * - Once an hour, one `evt=maintenance_summary` line gives each job's runs,
 *   failures, total and longest duration and longest synchronous prefix, and the
 *   totals for the hour: the per-job timing and the maintenance budget, readable
 *   in a tenant's log with nothing attached.
 *
 * Every run still goes through the periodic-task seam (`infra/periodic-tasks.ts`),
 * so the event-loop monitor keeps naming `timer:<name>` as a loop holder and as
 * in flight, exactly as it did when each job had its own interval.
 */

import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { formatError } from "./server-utils.js";

/**
 * How long one run may hold the queue before it is reported and the queue moves
 * on without it. The question the ceiling answers is the same for every job --
 * how long may this keep the others waiting -- so one default serves them all.
 */
export const DEFAULT_MAINTENANCE_JOB_CEILING_MS = 30_000;

/** How long `stop()` waits for runs in flight before shutdown carries on without them. */
export const DEFAULT_MAINTENANCE_STOP_TIMEOUT_MS = 5_000;

/** How often the `evt=maintenance_summary` line is written. */
export const MAINTENANCE_SUMMARY_INTERVAL_MS = 60 * 60_000;

// The longest gap between two warnings about the same overrunning run.
const OVERRUN_REPORT_MAX_GAP_MS = 10 * 60_000;

// Node clamps a longer setTimeout delay to 1ms, which would turn a long wait
// into a busy loop.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// Monotonic, so that a wall-clock step moves no due time and inflates no duration.
const monotonicNow = (): number => performance.now();

export type MaintenanceJob = {
  /**
   * Names the WORK, as the periodic seam's names do: `media-cleanup`, not
   * `maintenance-job-6`. It is the name the event-loop monitor and the
   * scheduler's own lines report.
   */
  name: string;
  intervalMs: number;
  /** Delay before the first run. Defaults to `intervalMs`; 0 runs the job once at start. */
  initialDelayMs?: number;
  /** Defaults to `DEFAULT_MAINTENANCE_JOB_CEILING_MS`. */
  ceilingMs?: number;
  /** One run. A returned promise holds the queue until it settles or passes the ceiling. */
  run: () => unknown;
  /** Takes a throw or rejection. Without it the scheduler logs the failure itself. */
  onError?: (err: unknown) => void;
};

export type MaintenanceJobStats = {
  name: string;
  intervalMs: number;
  ceilingMs: number;
  runs: number;
  failures: number;
  /** Runs that took longer than the ceiling. */
  overCeiling: number;
  /** Wall-clock time. */
  lastStartedAt: number | null;
  lastDurationMs: number | null;
  maxDurationMs: number | null;
  lastOutcome: "ok" | "failed" | null;
  lastError: string | null;
  /** Wall-clock start of the run still in flight, if any. */
  inFlightSince: number | null;
  /** True while a run in flight is past its ceiling and has released the queue. */
  overrunning: boolean;
  /** Wall-clock time the next run is due. A job in flight does not start again until its run settles. */
  nextDueAt: number;
};

export type MaintenanceSchedulerSnapshot = {
  stopped: boolean;
  /** The run holding the queue, if any; a run past its ceiling has released it. `startedAt` is wall-clock time. */
  running: { name: string; startedAt: number } | null;
  jobs: MaintenanceJobStats[];
};

export type MaintenanceSchedulerStopResult = {
  /** True when a run was still in flight when the wait gave up. */
  timedOut: boolean;
  /** The jobs still in flight when the wait gave up; empty when none. */
  running: string[];
};

export type MaintenanceScheduler = {
  /** Per-job counts, durations and last run. */
  snapshot: () => MaintenanceSchedulerSnapshot;
  /**
   * Stop the timer, so no further job starts, then wait for every run in flight
   * (the one holding the queue and any released past its ceiling) to finish, or
   * for `timeoutMs` to pass, whichever is first. Idempotent: a second call
   * returns the first call's promise.
   */
  stop: (opts?: { timeoutMs?: number }) => Promise<MaintenanceSchedulerStopResult>;
};

export type MaintenanceSchedulerLog = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

/** What the summary line reports for one job, since the last summary. */
type SummaryWindow = {
  runs: number;
  failures: number;
  totalMs: number;
  maxMs: number;
  syncMs: number;
  maxSyncMs: number;
};

type JobRecord = {
  job: MaintenanceJob;
  ceilingMs: number;
  /** Monotonic. */
  nextDueAt: number;
  current: JobRun | null;
  runs: number;
  failures: number;
  overCeiling: number;
  lastStartedAt: number | null;
  lastDurationMs: number | null;
  maxDurationMs: number | null;
  lastOutcome: "ok" | "failed" | null;
  lastError: string | null;
  window: SummaryWindow;
};

type JobRun = {
  record: JobRecord;
  /** Monotonic. */
  startedAt: number;
  startedAtWall: number;
  settled: Promise<void>;
  ceilingTimer: ReturnType<typeof setTimeout> | null;
  overrunning: boolean;
};

const defaultLog = createSubsystemLogger("gateway/maintenance");

// The scheduler awaits every run and reports its failure itself. Handing the seam
// an onError stops it re-raising the same rejection as an unhandled one.
const settledByScheduler = (): void => {};

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function emptyWindow(): SummaryWindow {
  return { runs: 0, failures: 0, totalMs: 0, maxMs: 0, syncMs: 0, maxSyncMs: 0 };
}

function timerDelay(ms: number): number {
  return Math.min(Math.max(0, ms), MAX_TIMER_DELAY_MS);
}

export function startMaintenanceScheduler(opts: {
  jobs: readonly MaintenanceJob[];
  log?: MaintenanceSchedulerLog;
}): MaintenanceScheduler {
  const log = opts.log ?? defaultLog;
  const startedAt = monotonicNow();
  const records: JobRecord[] = [];
  const names = new Set<string>();
  for (const job of opts.jobs) {
    const initialDelayMs = job.initialDelayMs ?? job.intervalMs;
    const ceilingMs = job.ceilingMs ?? DEFAULT_MAINTENANCE_JOB_CEILING_MS;
    // A bad declaration degrades that one job, never the gateway's boot.
    if (
      !isPositiveFinite(job.intervalMs) ||
      !Number.isFinite(initialDelayMs) ||
      initialDelayMs < 0 ||
      !isPositiveFinite(ceilingMs)
    ) {
      log.error(
        `evt=maintenance_job_rejected name=${job.name} reason=invalid_timing intervalMs=${job.intervalMs} initialDelayMs=${initialDelayMs} ceilingMs=${ceilingMs}`,
      );
      continue;
    }
    if (names.has(job.name)) {
      log.error(`evt=maintenance_job_rejected name=${job.name} reason=duplicate_name`);
      continue;
    }
    names.add(job.name);
    records.push({
      job,
      ceilingMs,
      nextDueAt: startedAt + initialDelayMs,
      current: null,
      runs: 0,
      failures: 0,
      overCeiling: 0,
      lastStartedAt: null,
      lastDurationMs: null,
      maxDurationMs: null,
      lastOutcome: null,
      lastError: null,
      window: emptyWindow(),
    });
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The run holding the queue. A run past its ceiling is in flight without holding it. */
  let holder: JobRun | null = null;
  let stopped = false;
  let stopping: Promise<MaintenanceSchedulerStopResult> | null = null;
  let summaryWindowStartedAt = startedAt;

  const arm = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (stopped || holder) {
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const record of records) {
      // A job still in flight past its ceiling is not due until its run settles,
      // and its finish arms the timer again.
      if (!record.current) {
        earliest = Math.min(earliest, record.nextDueAt);
      }
    }
    if (!Number.isFinite(earliest)) {
      return;
    }
    timer = setTimeout(onTimer, timerDelay(earliest - monotonicNow()));
  };

  const onTimer = (): void => {
    timer = null;
    if (stopped || holder) {
      return;
    }
    const now = monotonicNow();
    let due: JobRecord | undefined;
    // Records are in declaration order, so the strict comparison keeps ties in it.
    for (const record of records) {
      if (!record.current && record.nextDueAt <= now && (!due || record.nextDueAt < due.nextDueAt)) {
        due = record;
      }
    }
    if (!due) {
      arm();
      return;
    }
    runJob(due);
  };

  const reportFailure = (record: JobRecord, err: unknown, durationMs: number): void => {
    if (record.job.onError) {
      try {
        record.job.onError(err);
      } catch (handlerErr) {
        log.error(
          `evt=maintenance_job_failed name=${record.job.name} durationMs=${durationMs} error=${JSON.stringify(formatError(err))} onErrorThrew=${JSON.stringify(formatError(handlerErr))}`,
        );
      }
      return;
    }
    log.error(
      `evt=maintenance_job_failed name=${record.job.name} durationMs=${durationMs} error=${JSON.stringify(formatError(err))}`,
    );
  };

  const summarise = (now: number): void => {
    if (now - summaryWindowStartedAt < MAINTENANCE_SUMMARY_INTERVAL_MS) {
      return;
    }
    let totalMs = 0;
    let syncMs = 0;
    const jobs: string[] = [];
    for (const record of records) {
      const window = record.window;
      totalMs += window.totalMs;
      syncMs += window.syncMs;
      let line = `${record.job.name}=runs:${window.runs},failures:${window.failures},totalMs:${Math.round(window.totalMs)},maxMs:${Math.round(window.maxMs)},maxSyncMs:${Math.round(window.maxSyncMs)}`;
      if (record.current) {
        line += `,inFlightMs:${Math.round(now - record.current.startedAt)}`;
      }
      jobs.push(line);
      record.window = emptyWindow();
    }
    const windowMs = Math.round(now - summaryWindowStartedAt);
    summaryWindowStartedAt = now;
    log.info(
      `evt=maintenance_summary windowMs=${windowMs} totalMs=${Math.round(totalMs)} syncMs=${Math.round(syncMs)} ${jobs.join(" ")}`,
    );
  };

  const runJob = (record: JobRecord): void => {
    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const run: JobRun = {
      record,
      startedAt: monotonicNow(),
      startedAtWall: Date.now(),
      settled,
      ceilingTimer: null,
      overrunning: false,
    };
    record.current = run;
    record.lastStartedAt = run.startedAtWall;
    holder = run;

    // Fires while the run is still going: a run that never settles would
    // otherwise never be reported, and would keep the queue for good.
    const onCeiling = (): void => {
      run.ceilingTimer = null;
      if (record.current !== run) {
        return;
      }
      const elapsedMs = Math.round(monotonicNow() - run.startedAt);
      const releasing = holder === run;
      run.overrunning = true;
      if (releasing) {
        holder = null;
      }
      try {
        log.warn(
          `evt=maintenance_job_over_ceiling name=${record.job.name} state=running elapsedMs=${elapsedMs} ceilingMs=${record.ceilingMs}; ${
            releasing
              ? "the queue moves on without it, and it does not start again until this run finishes"
              : "still running"
          }`,
        );
      } catch {
        // A logger that throws must not stop the release.
      }
      if (releasing) {
        arm();
      }
      if (stopped) {
        // Shutdown's own timeout line names a run it gave up on.
        return;
      }
      const capMs = Math.max(record.ceilingMs, OVERRUN_REPORT_MAX_GAP_MS);
      run.ceilingTimer = setTimeout(onCeiling, timerDelay(Math.min(Math.max(elapsedMs, record.ceilingMs), capMs)));
      run.ceilingTimer.unref?.();
    };
    run.ceilingTimer = setTimeout(onCeiling, timerDelay(record.ceilingMs));
    run.ceilingTimer.unref?.();

    let syncMs = 0;
    const finish = (failure: { err: unknown } | null): void => {
      if (record.current !== run) {
        return;
      }
      try {
        if (run.ceilingTimer) {
          clearTimeout(run.ceilingTimer);
          run.ceilingTimer = null;
        }
        record.current = null;
        const finishedAt = monotonicNow();
        const durationMs = Math.max(0, Math.round(finishedAt - run.startedAt));
        record.runs += 1;
        record.lastDurationMs = durationMs;
        record.maxDurationMs = Math.max(record.maxDurationMs ?? 0, durationMs);
        record.nextDueAt =
          durationMs > record.job.intervalMs
            ? finishedAt + record.job.intervalMs
            : run.startedAt + record.job.intervalMs;
        const window = record.window;
        window.runs += 1;
        window.totalMs += durationMs;
        window.maxMs = Math.max(window.maxMs, durationMs);
        window.syncMs += syncMs;
        window.maxSyncMs = Math.max(window.maxSyncMs, syncMs);
        if (durationMs > record.ceilingMs) {
          record.overCeiling += 1;
          log.warn(
            `evt=maintenance_job_over_ceiling name=${record.job.name} state=finished durationMs=${durationMs} ceilingMs=${record.ceilingMs}`,
          );
        }
        if (failure) {
          record.failures += 1;
          window.failures += 1;
          record.lastOutcome = "failed";
          record.lastError = formatError(failure.err);
          reportFailure(record, failure.err, durationMs);
        } else {
          record.lastOutcome = "ok";
        }
        summarise(finishedAt);
      } catch {
        // Only a logger that throws reaches here. It must not escape: on the sync
        // path it would be an uncaught exception in a timer callback.
      } finally {
        // Whatever went wrong above, the job is free to run again and the queue
        // moves on.
        record.current = null;
        if (run.ceilingTimer) {
          clearTimeout(run.ceilingTimer);
          run.ceilingTimer = null;
        }
        if (holder === run) {
          holder = null;
        }
        markSettled();
        arm();
      }
    };

    let result: unknown;
    try {
      result = runPeriodicTask(record.job.name, record.job.run, settledByScheduler);
    } catch (err) {
      syncMs = monotonicNow() - run.startedAt;
      finish({ err });
      return;
    }
    syncMs = monotonicNow() - run.startedAt;
    if (isThenable(result)) {
      Promise.resolve(result).then(
        () => finish(null),
        (err: unknown) => finish({ err }),
      );
      return;
    }
    finish(null);
  };

  const stop = (stopOpts?: { timeoutMs?: number }): Promise<MaintenanceSchedulerStopResult> => {
    if (stopping) {
      return stopping;
    }
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const inFlight = records.flatMap((record) => (record.current ? [record.current] : []));
    if (inFlight.length === 0) {
      stopping = Promise.resolve({ timedOut: false, running: [] });
      return stopping;
    }
    const requested = stopOpts?.timeoutMs;
    const timeoutMs =
      typeof requested === "number" && Number.isFinite(requested) && requested >= 0
        ? requested
        : DEFAULT_MAINTENANCE_STOP_TIMEOUT_MS;
    stopping = new Promise<MaintenanceSchedulerStopResult>((resolve) => {
      const timeout = setTimeout(() => {
        const now = monotonicNow();
        const left: string[] = [];
        for (const run of inFlight) {
          if (run.record.current !== run) {
            continue;
          }
          left.push(run.record.job.name);
          try {
            log.warn(
              `evt=maintenance_stop_timed_out name=${run.record.job.name} elapsedMs=${Math.round(now - run.startedAt)} timeoutMs=${timeoutMs}; shutdown continues without it`,
            );
          } catch {
            // The stop resolves whatever the logger does.
          }
        }
        resolve({ timedOut: left.length > 0, running: left });
      }, timerDelay(timeoutMs));
      void Promise.all(inFlight.map((run) => run.settled)).then(() => {
        clearTimeout(timeout);
        resolve({ timedOut: false, running: [] });
      });
    });
    return stopping;
  };

  const snapshot = (): MaintenanceSchedulerSnapshot => {
    // Due times are monotonic; report them as wall-clock time from this moment.
    const toWall = Date.now() - monotonicNow();
    return {
      stopped,
      running: holder ? { name: holder.record.job.name, startedAt: holder.startedAtWall } : null,
      jobs: records.map((record) => ({
        name: record.job.name,
        intervalMs: record.job.intervalMs,
        ceilingMs: record.ceilingMs,
        runs: record.runs,
        failures: record.failures,
        overCeiling: record.overCeiling,
        lastStartedAt: record.lastStartedAt,
        lastDurationMs: record.lastDurationMs,
        maxDurationMs: record.maxDurationMs,
        lastOutcome: record.lastOutcome,
        lastError: record.lastError,
        inFlightSince: record.current ? record.current.startedAtWall : null,
        overrunning: record.current?.overrunning ?? false,
        nextDueAt: Math.round(toWall + record.nextDueAt),
      })),
    };
  };

  arm();
  return { snapshot, stop };
}

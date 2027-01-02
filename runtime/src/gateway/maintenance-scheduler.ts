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
 * The operator sees every job on Admin > Installation > Background Tasks (#69),
 * through the `MaintenanceTasksControl` this scheduler implements as `tasks`
 * (`maintenance-tasks.ts`, whose header says what each control means):
 *
 * - Every job declares a `label` and a one-line `description` for that page,
 *   and whether it may be paused.
 * - Beside the hourly window the summary line reports, a second window counts
 *   from the scheduler's start. The last run that finished is kept apart from
 *   the run in flight, and a failure's message is passed through the log
 *   redaction, then cut to 500 characters, as it is kept: the list, every
 *   control's answer and `snapshot()` all carry that one text.
 * - A pause lives on this scheduler, by job name, in memory only. A job taken
 *   out and registered again on it stays paused; the next scheduler (an
 *   in-process restart) starts with nothing paused, and the registrations it
 *   takes over bring no pause with them. A paused job is never picked as due.
 *   Its due time stands still meanwhile, so a resume makes one run for
 *   everything it missed, at the next free turn, never one per missed interval.
 * - Run now puts a job ahead of the due ones, first asked first served, under
 *   the rules every run keeps: it starts from a fresh timer, never while another
 *   run holds the queue, and never over a run of its own. A run past its
 *   ceiling has released the queue, so Run now may start beside it, as any due
 *   job may. Right after a run that was a Run now, the earliest due job goes
 *   before the next Run now: requests that keep arriving while each other runs
 *   (Run now on two jobs in turn) would otherwise hold every due job off for
 *   as long as they kept coming, the health check that cannot be paused
 *   included. The run is told it was asked for (`requested`), so a job that
 *   skips a run it thinks too soon (its own once-an-hour window) does the
 *   work the operator was told it would. On a paused job it runs once and the
 *   job stays paused, and a pause drops a Run now still queued.
 *
 * Jobs that start outside the gateway's boot list (a plugin service's `start()`,
 * a boot module, a feature armed on first use) join through
 * `registerMaintenanceJob`, the one way in after boot, which hands back the call
 * that takes the job out again:
 *
 * - A job registered before the gateway's scheduler has started is held, and
 *   joins it at start behind the boot list. Its initial delay counts from its
 *   registration, as its own timer's would have.
 * - A job registered while the scheduler runs joins the queue at once, with its
 *   own interval, initial delay and ceiling, under every rule above: it never
 *   starts in the tick it was registered in, nor while another run holds the
 *   queue.
 * - Taking a job out while it runs lets that run finish (it keeps the queue up
 *   to its ceiling, and `stop()` still waits for it) and never schedules it
 *   again. A job registered again under the same name meanwhile waits for that
 *   run, so a hot-reloaded job never overlaps its previous self.
 * - A name is registered once. A second registration throws until the first is
 *   taken out, so a plugin's hot reload has to unregister before it registers.
 * - A registration lasts until it is taken out, not as long as the scheduler it
 *   joined. When the gateway's scheduler stops, every job registered on it is
 *   held for the next one, next due where it was (one interval after a run in
 *   flight started), and a job registered while no gateway scheduler runs is
 *   held the same way. Tenants restart in process (`PLAYER_ONE_NO_RESPAWN=1`),
 *   and most of these timers belong to owners that start once per process, so
 *   without this every restart would end them for the life of the process. An
 *   owner that stops and starts with the gateway takes its jobs out in its
 *   stop and registers them again in its start, as before. A held job never
 *   runs until a scheduler takes it, so one registered during the last
 *   shutdown is simply never run.
 * - A run still in flight when that scheduler stops (its stop gave up waiting
 *   for it) is handed on by name the same way: the next gateway scheduler
 *   counts the name as in flight until the run settles, so a job never
 *   overlaps its previous self across a restart, whether it was registered or
 *   is a boot job the next gateway declares again. It does not start on
 *   schedule, Run now on it is refused, and its row shows the run. That run
 *   holds no queue there: as with a run released past its ceiling, by the time
 *   the stop's wait ran out it was waiting on I/O, since that timer only fires
 *   while the loop is free.
 * - A process that runs no gateway takes registrations only if it starts a
 *   scheduler of its own that does. The node host does (`runNodeHost`), because
 *   the browser runtime it hosts registers its sweep. In a process with
 *   neither, such as a one-shot CLI command, a registered job is held and never
 *   runs.
 *
 * Every run still goes through the periodic-task seam (`infra/periodic-tasks.ts`),
 * so the event-loop monitor keeps naming `timer:<name>` as a loop holder and as
 * in flight, exactly as it did when each job had its own interval.
 */

import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { REDACT_REGEX_CHUNK_THRESHOLD } from "../logging/redact-bounded.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  clipMaintenanceTaskFailureMessage,
  type MaintenanceTaskControlResult,
  type MaintenanceTaskRefusal,
  type MaintenanceTasksControl,
  type MaintenanceTasksSnapshot,
  maintenanceTaskStatus,
  type MaintenanceTaskView,
  toMaintenanceTaskTimings,
} from "./maintenance-tasks.js";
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

// The most of a failure message that goes through redaction, before the first
// 500 characters (`MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS`) are kept. Up to
// this length the redaction runs each pattern over the whole text in one pass,
// with no chunk boundary to split a secret at, and a secret that starts inside
// the 500 characters kept would have to be longer than this for the cut to hide
// its end. The cut is only there to bound the regex work on a huge message.
const FAILURE_MESSAGE_REDACT_MAX_CHARS = REDACT_REGEX_CHUNK_THRESHOLD;

// Monotonic, so that a wall-clock step moves no due time and inflates no duration.
const monotonicNow = (): number => performance.now();

export type MaintenanceJob = {
  /**
   * Names the WORK, as the periodic seam's names do: `media-cleanup`, not
   * `maintenance-job-6`. It is the name the event-loop monitor and the
   * scheduler's own lines report, and the one the operator's controls take.
   */
  name: string;
  /** What the operator reads on Admin > Background Tasks: a short name in sentence case, "Media cleanup". */
  label: string;
  /** One plain sentence on what the job does, for the operator: no internal names. */
  description: string;
  /**
   * False for a job other parts of the runtime depend on running on time:
   * Pause is refused on it, while Run now still works. Defaults to true.
   */
  pausable?: boolean;
  intervalMs: number;
  /** Delay before the first run. Defaults to `intervalMs`; 0 runs the job once at start. */
  initialDelayMs?: number;
  /** Defaults to `DEFAULT_MAINTENANCE_JOB_CEILING_MS`. */
  ceilingMs?: number;
  /**
   * One run. A returned promise holds the queue until it settles or passes the
   * ceiling. A throw or rejection is the run's failure, which Background Tasks
   * shows: a job that logs a failure itself throws it on, and lets `onError`
   * write its line, rather than catching it here.
   */
  run: (context: MaintenanceRunContext) => unknown;
  /** Takes a throw or rejection. Without it the scheduler logs the failure itself. */
  onError?: (err: unknown) => void;
};

/** What a run is told. */
export type MaintenanceRunContext = {
  /**
   * True when the operator asked for this run (Run now). A job that skips a run
   * it thinks too soon, such as one that keeps its own once-an-hour window,
   * does the work anyway: the operator was told it would run.
   */
  requested: boolean;
  /** Aborted when the maintenance scheduler stops, so jobs can cancel in-flight I/O. */
  signal?: AbortSignal;
};

export type MaintenanceJobStats = {
  name: string;
  intervalMs: number;
  ceilingMs: number;
  runs: number;
  failures: number;
  /** Runs that took longer than the ceiling. */
  overCeiling: number;
  /** Wall-clock start of the last run that finished; a run in flight is `inFlightSince`. */
  lastStartedAt: number | null;
  lastDurationMs: number | null;
  maxDurationMs: number | null;
  lastOutcome: "ok" | "failed" | null;
  /** The last failure's message, redacted and cut to 500 characters. */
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
   * The operator's view of the jobs and the controls on them (#69), for the
   * `maintenance.tasks.*` gateway methods. Each call is synchronous.
   */
  tasks: MaintenanceTasksControl;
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

/** One job's counts over a window: since the last summary line, or since the start. */
type SummaryWindow = {
  runs: number;
  failures: number;
  totalMs: number;
  maxMs: number;
  syncMs: number;
  maxSyncMs: number;
};

/** A run that finished. Its start is wall-clock time. */
type FinishedRun = {
  startedAtWall: number;
  durationMs: number;
  outcome: "ok" | "failed";
};

type JobRecord = {
  job: MaintenanceJob;
  ceilingMs: number;
  /** Monotonic. */
  nextDueAt: number;
  /** The run in flight. The last one that finished is `lastRun`. */
  current: JobRun | null;
  overCeiling: number;
  lastRun: FinishedRun | null;
  /** `at` is wall-clock time; `message` has been through the log redaction and is at most 500 characters. */
  lastFailure: { at: number; message: string } | null;
  /** Since the last summary line, which empties it. */
  window: SummaryWindow;
  /** Since the scheduler started. */
  sinceStart: SummaryWindow;
  /** A Run now asked for and not started yet: `order` is monotonic, `requestedAt` wall-clock. */
  runNow: { order: number; requestedAt: number } | null;
};

/**
 * A run in flight as a queue sees it: one this scheduler started, or one the
 * previous scheduler left unfinished when it stopped.
 */
type InFlightRun = {
  name: string;
  /** Monotonic. */
  startedAt: number;
  startedAtWall: number;
  settled: Promise<void>;
  /** True once the run is past its ceiling and has released the queue that started it. */
  overrunning: boolean;
};

type JobRun = InFlightRun & {
  record: JobRecord;
  ceilingTimer: ReturnType<typeof setTimeout> | null;
};

/** Why a job cannot join a scheduler. */
type Refusal = { reason: "invalid_timing"; detail: string } | { reason: "duplicate_name" };

/** What `registerMaintenanceJob` needs from the scheduler it adds jobs to. */
type RegistrationTarget = {
  /**
   * Adds the job to the queue, due at `dueAt` (monotonic, and never before the
   * scheduler started), and returns how it sits there.
   */
  add: (job: MaintenanceJob, dueAt: number) => Omit<Attachment, "target"> | Refusal;
  /** Whether the operator has paused the job of this name on it. */
  isPaused: (name: string) => boolean;
  log: MaintenanceSchedulerLog;
};

/** A registered job on the scheduler it joined. */
type Attachment = {
  target: RegistrationTarget;
  /** Takes the job out of that scheduler. */
  remove: () => void;
  /** Monotonic. When the job is next due there: one interval after a run in flight started. */
  nextDueAt: () => number;
};

type Registration = {
  job: MaintenanceJob;
  /**
   * Monotonic. When the job is due while it waits for a scheduler: its initial
   * delay after its registration, or where the last scheduler it was on left it.
   */
  dueAt: number;
  /** The scheduler it is on, or null while it waits for one. */
  attachment: Attachment | null;
};

type RegistrationState = {
  /** The running scheduler registrations go to, or null while none runs. */
  target: RegistrationTarget | null;
  /**
   * Every registration not yet taken out, in registration order: the ones on a
   * scheduler and the ones waiting for the next. A registration lasts until its
   * unregister is called, not as long as the scheduler it joined.
   */
  registrations: Map<string, Registration>;
  /**
   * The runs a scheduler that took registrations left in flight when it
   * stopped, by job name, each until it settles. The next such scheduler counts
   * these names as in flight, so no job overlaps its previous self across an
   * in-process restart.
   */
  carriedRuns: Map<string, InFlightRun>;
};

// On globalThis under Symbol.for: the plugin loader evaluates core modules a
// second time, and a registration made through that copy must still reach the
// gateway's scheduler.
const REGISTRATION_STATE_KEY = Symbol.for("player-one.gateway.maintenance-registrations");

function registrationState(): RegistrationState {
  const state = resolveGlobalSingleton<RegistrationState>(REGISTRATION_STATE_KEY, () => ({
    target: null,
    registrations: new Map(),
    carriedRuns: new Map(),
  }));
  // A state made by a copy of this module from before the field existed.
  state.carriedRuns ??= new Map();
  return state;
}

// For the lines written on a caller's behalf: a logger that throws must not undo
// the registration it reports.
function sayTo(log: MaintenanceSchedulerLog, level: keyof MaintenanceSchedulerLog, message: string): void {
  try {
    log[level](message);
  } catch {
    // Nothing to do.
  }
}

/** Puts every registration waiting for a scheduler on the one registrations go to. */
function attachWaitingRegistrations(state: RegistrationState): void {
  const target = state.target;
  if (!target) {
    return;
  }
  for (const [name, registration] of state.registrations) {
    if (registration.attachment) {
      continue;
    }
    const added = target.add(registration.job, registration.dueAt);
    if ("reason" in added) {
      // Only a boot job of the same name can refuse it here; the registration
      // checked its timing. The boot job keeps the name.
      state.registrations.delete(name);
      sayTo(
        target.log,
        "error",
        `evt=maintenance_job_rejected name=${name} ${describeRefusal(added)} source=registration`,
      );
      continue;
    }
    registration.attachment = { target, ...added };
  }
}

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

function countRun(window: SummaryWindow, durationMs: number, syncMs: number, failed: boolean): void {
  window.runs += 1;
  window.totalMs += durationMs;
  window.maxMs = Math.max(window.maxMs, durationMs);
  window.syncMs += syncMs;
  window.maxSyncMs = Math.max(window.maxSyncMs, syncMs);
  if (failed) {
    window.failures += 1;
  }
}

/**
 * A failure's message as anyone with read access may see it: through the log
 * redaction, whatever the logs' own redaction setting, since the page is not a
 * log, then cut to its limit. Redacted before it is cut, so the cut never
 * splits a secret the redaction would have masked.
 */
function readerFailureMessage(err: unknown): string {
  try {
    return clipMaintenanceTaskFailureMessage(
      redactSensitiveText(formatError(err).slice(0, FAILURE_MESSAGE_REDACT_MAX_CHARS), { mode: "tools" }),
    );
  } catch {
    return "The failure message could not be read.";
  }
}

function timerDelay(ms: number): number {
  return Math.min(Math.max(0, ms), MAX_TIMER_DELAY_MS);
}

/** A job's timing with its defaults applied, or why it cannot be scheduled. */
function resolveTiming(job: MaintenanceJob): { initialDelayMs: number; ceilingMs: number } | Refusal {
  const initialDelayMs = job.initialDelayMs ?? job.intervalMs;
  const ceilingMs = job.ceilingMs ?? DEFAULT_MAINTENANCE_JOB_CEILING_MS;
  if (
    !isPositiveFinite(job.intervalMs) ||
    !Number.isFinite(initialDelayMs) ||
    initialDelayMs < 0 ||
    !isPositiveFinite(ceilingMs)
  ) {
    return {
      reason: "invalid_timing",
      detail: `intervalMs=${job.intervalMs} initialDelayMs=${initialDelayMs} ceilingMs=${ceilingMs}`,
    };
  }
  return { initialDelayMs, ceilingMs };
}

function describeRefusal(refusal: Refusal): string {
  return refusal.reason === "invalid_timing" ? `reason=invalid_timing ${refusal.detail}` : `reason=${refusal.reason}`;
}

function registrationError(name: string, refusal: Refusal): Error {
  if (refusal.reason === "invalid_timing") {
    return new Error(
      `Maintenance job "${name}" cannot be registered: its timing is unusable (${refusal.detail}). intervalMs and ceilingMs must be positive and finite, and initialDelayMs finite and not negative.`,
    );
  }
  return new Error(
    `Maintenance job "${name}" is already registered. Call the unregister function its registration returned before registering it again; a plugin's stop() has to do that before a hot reload starts it again.`,
  );
}

/**
 * Adds a job to the gateway's maintenance scheduler from outside its boot list,
 * and returns the call that takes it out again. Held until that scheduler
 * starts, then run under the same rules as every other job, and handed on to
 * the next gateway scheduler when that one stops; see the top of this file.
 * Idempotent to take out: a second call does nothing.
 *
 * Throws when the job's timing is unusable or its name is already registered,
 * since both are mistakes the caller has to fix.
 */
export function registerMaintenanceJob(job: MaintenanceJob): () => void {
  const timing = resolveTiming(job);
  if ("reason" in timing) {
    throw registrationError(job.name, timing);
  }
  const state = registrationState();
  if (state.registrations.has(job.name)) {
    throw registrationError(job.name, { reason: "duplicate_name" });
  }
  const registration: Registration = {
    job,
    dueAt: monotonicNow() + timing.initialDelayMs,
    attachment: null,
  };
  const target = state.target;
  if (target) {
    const added = target.add(job, registration.dueAt);
    if ("reason" in added) {
      throw registrationError(job.name, added);
    }
    registration.attachment = { target, ...added };
  }
  state.registrations.set(job.name, registration);
  let removed = false;
  return () => {
    if (removed) {
      return;
    }
    removed = true;
    if (state.registrations.get(job.name) === registration) {
      state.registrations.delete(job.name);
    }
    const attachment = registration.attachment;
    registration.attachment = null;
    attachment?.remove();
  };
}

/** Whether the operator has paused this registered job on Background Tasks, for its owner to say when it next runs. */
export function isMaintenanceJobPaused(name: string): boolean {
  return registrationState().target?.isPaused(name) ?? false;
}

/** Forgets every registration, which scheduler takes them, and the runs carried between schedulers. Tests only. */
export function __resetMaintenanceRegistrationsForTest(): void {
  const state = registrationState();
  state.target = null;
  state.registrations.clear();
  state.carriedRuns.clear();
}

export function startMaintenanceScheduler(opts: {
  jobs: readonly MaintenanceJob[];
  log?: MaintenanceSchedulerLog;
  /**
   * Makes this the scheduler `registerMaintenanceJob` adds to: the jobs held for
   * it join at start, after `jobs`, and later registrations join while it runs.
   * When it stops, the jobs registered on it are held for the next one.
   * Set by the one scheduler that owns a process's maintenance: the gateway's,
   * and the node host's (`node-host/runner.ts`), which runs no gateway but
   * hosts the browser runtime and its sweep.
   */
  acceptRegistrations?: boolean;
}): MaintenanceScheduler {
  const log = opts.log ?? defaultLog;
  const startedAt = monotonicNow();
  const records: JobRecord[] = [];
  /**
   * The paused jobs, by name, with the wall-clock time each was paused. By name
   * and on this scheduler, so a job taken out and registered again here (a
   * config reload restarting its owner) stays paused, while the next scheduler
   * starts with none.
   */
  const pausedAt = new Map<string, number>();

  // Adds a job at the end of the declaration order, first due at `dueAt`, or
  // after its initial delay for a boot job. Never due before the scheduler
  // started, so a job held for it waits its turn behind the boot list.
  const admit = (job: MaintenanceJob, dueAt: number | null): JobRecord | Refusal => {
    const timing = resolveTiming(job);
    if ("reason" in timing) {
      return timing;
    }
    if (records.some((record) => record.job.name === job.name)) {
      return { reason: "duplicate_name" };
    }
    const record: JobRecord = {
      job,
      ceilingMs: timing.ceilingMs,
      nextDueAt: Math.max(startedAt, dueAt ?? startedAt + timing.initialDelayMs),
      current: null,
      overCeiling: 0,
      lastRun: null,
      lastFailure: null,
      window: emptyWindow(),
      sinceStart: emptyWindow(),
      runNow: null,
    };
    if (job.pausable === false) {
      // Registered again as a job that may not be paused: a pause of its old self does not hold it.
      pausedAt.delete(job.name);
    }
    records.push(record);
    return record;
  };

  for (const job of opts.jobs) {
    const admitted = admit(job, null);
    // A bad declaration degrades that one job, never the gateway's boot.
    if ("reason" in admitted) {
      log.error(`evt=maintenance_job_rejected name=${job.name} ${describeRefusal(admitted)}`);
    }
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The run holding the queue. A run past its ceiling is in flight without holding it. */
  let holder: JobRun | null = null;
  /**
   * Every run in flight, by job name: the one holding the queue, any released
   * past its ceiling, the last run of a job taken out while it ran, and any the
   * previous scheduler left unfinished when it stopped.
   */
  const runsInFlight = new Map<string, InFlightRun>();
  /** True when the last run started was a Run now, so the next turn goes to a due job first. */
  let lastStartWasRunNow = false;
  let stopped = false;
  const stopController = new AbortController();
  let stopping: Promise<MaintenanceSchedulerStopResult> | null = null;
  let summaryWindowStartedAt = startedAt;

  /** What `registerMaintenanceJob` adds to while this scheduler runs, when it takes registrations. */
  let registrationTarget: RegistrationTarget | null = null;

  const say = (level: keyof MaintenanceSchedulerLog, message: string): void => sayTo(log, level, message);

  // The jobs registered on this scheduler outlast it: each is held for the next
  // gateway scheduler, due where it was here, so a timer whose owner starts once
  // per process keeps its cadence across an in-process restart.
  const releaseRegistrations = (): void => {
    if (!registrationTarget) {
      return;
    }
    const state = registrationState();
    if (state.target === registrationTarget) {
      state.target = null;
    }
    const held: string[] = [];
    for (const registration of state.registrations.values()) {
      const attachment = registration.attachment;
      if (!attachment || attachment.target !== registrationTarget) {
        continue;
      }
      registration.dueAt = attachment.nextDueAt();
      registration.attachment = null;
      held.push(registration.job.name);
    }
    if (held.length > 0) {
      say(
        "info",
        `evt=maintenance_registrations_held names=${held.join(",")} reason=scheduler_stopped; they join the next gateway scheduler`,
      );
    }
    // Another gateway scheduler still running (only tests start two) takes them now.
    attachWaitingRegistrations(state);
  };

  // A run this scheduler cannot wait for any longer still runs, so the next
  // gateway scheduler must count its name as in flight until it settles: the
  // job is registered again there, or declared again in the boot list.
  const carryRunsInFlight = (): void => {
    if (!registrationTarget) {
      return;
    }
    const carried = registrationState().carriedRuns;
    for (const run of runsInFlight.values()) {
      carried.set(run.name, run);
      void run.settled.then(() => {
        if (carried.get(run.name) === run) {
          carried.delete(run.name);
        }
      });
    }
  };

  // The other half: takes on, as in flight, the runs the previous gateway
  // scheduler left unfinished, and arms the queue again as each one settles.
  const adoptCarriedRuns = (): void => {
    const adopted: string[] = [];
    for (const run of registrationState().carriedRuns.values()) {
      if (runsInFlight.has(run.name)) {
        continue;
      }
      runsInFlight.set(run.name, run);
      adopted.push(run.name);
      void run.settled.then(() => {
        if (runsInFlight.get(run.name) === run) {
          runsInFlight.delete(run.name);
          arm();
        }
      });
    }
    if (adopted.length > 0) {
      say(
        "info",
        `evt=maintenance_runs_carried_over names=${adopted.join(",")}; each counts as in flight here until it finishes, so its job does not start over it`,
      );
    }
  };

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
      // A job whose name has a run in flight is not due until that run settles:
      // its own run past its ceiling, or the last run of a job of the same name
      // taken out and registered again. The run's finish arms the timer again.
      if (runsInFlight.has(record.job.name)) {
        continue;
      }
      // A Run now is due from the moment it was asked for, so the timer fires
      // in a tick of its own; a paused job is not due at all.
      if (record.runNow) {
        earliest = Math.min(earliest, record.runNow.order);
      } else if (!pausedAt.has(record.job.name)) {
        earliest = Math.min(earliest, record.nextDueAt);
      }
    }
    if (!Number.isFinite(earliest)) {
      return;
    }
    // Detach the shared timer from any caller's gateway request scope (T-1211):
    // a job registered or controlled inside a role: "node" handler must never
    // poison subsequent maintenance runs with that request's client identity.
    timer = withoutPluginRuntimeGatewayRequestScope(() => setTimeout(onTimer, timerDelay(earliest - monotonicNow())));
  };

  /**
   * The Run now asked for first, or else the earliest due job that is not
   * paused; but right after a Run now, the earliest due job first, so Run now
   * requests that keep coming never hold the schedule off.
   */
  const pickNext = (now: number): JobRecord | undefined => {
    let queued: JobRecord | undefined;
    let due: JobRecord | undefined;
    // Records are in declaration order, so the strict comparisons keep ties in it.
    for (const record of records) {
      if (runsInFlight.has(record.job.name)) {
        continue;
      }
      if (record.runNow) {
        if (!queued?.runNow || record.runNow.order < queued.runNow.order) {
          queued = record;
        }
        continue;
      }
      if (!pausedAt.has(record.job.name) && record.nextDueAt <= now && (!due || record.nextDueAt < due.nextDueAt)) {
        due = record;
      }
    }
    if (lastStartWasRunNow && due) {
      return due;
    }
    return queued ?? due;
  };

  const onTimer = (): void => {
    withoutPluginRuntimeGatewayRequestScope(() => {
      timer = null;
      if (stopped || holder) {
        return;
      }
      const next = pickNext(monotonicNow());
      if (!next) {
        arm();
        return;
      }
      runJob(next);
    });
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
      name: record.job.name,
      record,
      startedAt: monotonicNow(),
      startedAtWall: Date.now(),
      settled,
      ceilingTimer: null,
      overrunning: false,
    };
    record.current = run;
    // A Run now is used up by the run it asked for, which is told so.
    const requested = record.runNow !== null;
    record.runNow = null;
    lastStartWasRunNow = requested;
    holder = run;
    runsInFlight.set(record.job.name, run);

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
      run.ceilingTimer = withoutPluginRuntimeGatewayRequestScope(() =>
        setTimeout(onCeiling, timerDelay(Math.min(Math.max(elapsedMs, record.ceilingMs), capMs))),
      );
      run.ceilingTimer.unref?.();
    };
    run.ceilingTimer = withoutPluginRuntimeGatewayRequestScope(() =>
      setTimeout(onCeiling, timerDelay(record.ceilingMs)),
    );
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
        record.nextDueAt =
          durationMs > record.job.intervalMs
            ? finishedAt + record.job.intervalMs
            : run.startedAt + record.job.intervalMs;
        countRun(record.window, durationMs, syncMs, failure !== null);
        countRun(record.sinceStart, durationMs, syncMs, failure !== null);
        record.lastRun = { startedAtWall: run.startedAtWall, durationMs, outcome: failure ? "failed" : "ok" };
        if (failure) {
          record.lastFailure = { at: Date.now(), message: readerFailureMessage(failure.err) };
        }
        if (durationMs > record.ceilingMs) {
          record.overCeiling += 1;
          log.warn(
            `evt=maintenance_job_over_ceiling name=${record.job.name} state=finished durationMs=${durationMs} ceilingMs=${record.ceilingMs}`,
          );
        }
        if (failure) {
          reportFailure(record, failure.err, durationMs);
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
        if (runsInFlight.get(record.job.name) === run) {
          runsInFlight.delete(record.job.name);
        }
        markSettled();
        arm();
      }
    };

    let result: unknown;
    try {
      result = runPeriodicTask(
        record.job.name,
        () => record.job.run({ requested, signal: stopController.signal }),
        settledByScheduler,
      );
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
    stopController.abort(new Error("maintenance scheduler stopped"));
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    // Before the registrations go: another gateway scheduler still running
    // (only tests start two) takes them at once, and with them these runs.
    carryRunsInFlight();
    releaseRegistrations();
    // Including the run of a job taken out while it ran: shutdown waits for it too.
    const inFlight = [...runsInFlight.values()];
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
          // Still in flight: a run leaves this map as it settles.
          if (runsInFlight.get(run.name) !== run) {
            continue;
          }
          left.push(run.name);
          try {
            log.warn(
              `evt=maintenance_stop_timed_out name=${run.name} elapsedMs=${Math.round(now - run.startedAt)} timeoutMs=${timeoutMs}; shutdown continues without it`,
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

  // Due times are monotonic; the read models report them as wall-clock time
  // from the moment they are read.
  const wallOffset = (): number => Date.now() - monotonicNow();

  const snapshot = (): MaintenanceSchedulerSnapshot => {
    const toWall = wallOffset();
    return {
      stopped,
      running: holder ? { name: holder.record.job.name, startedAt: holder.startedAtWall } : null,
      jobs: records.map((record) => ({
        name: record.job.name,
        intervalMs: record.job.intervalMs,
        ceilingMs: record.ceilingMs,
        runs: record.sinceStart.runs,
        failures: record.sinceStart.failures,
        overCeiling: record.overCeiling,
        lastStartedAt: record.lastRun?.startedAtWall ?? null,
        lastDurationMs: record.lastRun?.durationMs ?? null,
        maxDurationMs: record.lastRun ? record.sinceStart.maxMs : null,
        lastOutcome: record.lastRun?.outcome ?? null,
        lastError: record.lastFailure?.message ?? null,
        inFlightSince: record.current ? record.current.startedAtWall : null,
        overrunning: record.current?.overrunning ?? false,
        nextDueAt: Math.round(toWall + record.nextDueAt),
      })),
    };
  };

  const taskView = (record: JobRecord, toWall: number): MaintenanceTaskView => {
    const name = record.job.name;
    // The run in flight under this name: the job's own, or the last run of a
    // job of the same name taken out and registered again, which it waits for.
    const inFlight = runsInFlight.get(name) ?? null;
    const paused = pausedAt.get(name) ?? null;
    const runningLong = inFlight?.overrunning ?? false;
    let nextDueAt: number | null = null;
    if (paused === null && !runningLong) {
      if (record.current) {
        nextDueAt = record.current.startedAt + record.job.intervalMs;
      } else if (!inFlight) {
        nextDueAt = record.nextDueAt;
      }
    }
    return {
      name,
      label: record.job.label,
      description: record.job.description,
      intervalMs: record.job.intervalMs,
      pausable: record.job.pausable !== false,
      status: maintenanceTaskStatus({ paused: paused !== null, running: inFlight !== null, runningLong }),
      pausedAt: paused,
      runningSince: inFlight?.startedAtWall ?? null,
      runningLong,
      runNowRequestedAt: record.runNow?.requestedAt ?? null,
      nextDueAt: nextDueAt === null ? null : Math.round(toWall + nextDueAt),
      lastRun: record.lastRun
        ? {
            startedAt: record.lastRun.startedAtWall,
            durationMs: record.lastRun.durationMs,
            result: record.lastRun.outcome,
          }
        : null,
      lastFailure: record.lastFailure ? { ...record.lastFailure } : null,
      thisHour: toMaintenanceTaskTimings(record.window),
      sinceStart: toMaintenanceTaskTimings(record.sinceStart),
    };
  };

  const listTasks = (): MaintenanceTasksSnapshot => {
    const toWall = wallOffset();
    return {
      startedAt: Math.round(toWall + startedAt),
      hourStartedAt: Math.round(toWall + summaryWindowStartedAt),
      stopped,
      tasks: records.map((record) => taskView(record, toWall)),
    };
  };

  /**
   * One operator control: finds the job, refuses every control once the
   * scheduler has stopped, and answers with the job as it stands afterwards.
   * `act` changes the job and returns null, or returns why it would not.
   */
  const control = (
    name: string,
    act: (record: JobRecord) => MaintenanceTaskRefusal | null,
  ): MaintenanceTaskControlResult => {
    const record = records.find((candidate) => candidate.job.name === name);
    if (!record) {
      return { ok: false, refusal: "unknown_task", task: null };
    }
    const refusal = stopped ? "scheduler_stopped" : act(record);
    const task = taskView(record, wallOffset());
    return refusal ? { ok: false, refusal, task } : { ok: true, task };
  };

  const tasks: MaintenanceTasksControl = {
    listTasks,
    pause: (name) =>
      control(name, (record) => {
        if (record.job.pausable === false) {
          return "not_pausable";
        }
        if (pausedAt.has(name)) {
          return "already_paused";
        }
        pausedAt.set(name, Date.now());
        // The pause is the later request, so it wins over a Run now still queued.
        record.runNow = null;
        arm();
        return null;
      }),
    resume: (name) =>
      control(name, () => {
        if (!pausedAt.has(name)) {
          return "not_paused";
        }
        // Its due time stood still while it was paused: a run that fell due
        // meanwhile is due now, once, however many intervals it missed.
        pausedAt.delete(name);
        arm();
        return null;
      }),
    runNow: (name) =>
      control(name, (record) => {
        if (runsInFlight.has(name)) {
          return "already_running";
        }
        if (record.runNow) {
          return "already_queued";
        }
        record.runNow = { order: monotonicNow(), requestedAt: Date.now() };
        arm();
        return null;
      }),
  };

  // A run in flight keeps going: its finish finds the record gone, so nothing
  // schedules it again.
  const remove = (record: JobRecord): void => {
    const index = records.indexOf(record);
    if (index === -1) {
      return;
    }
    records.splice(index, 1);
    say(
      "info",
      `evt=maintenance_job_unregistered name=${record.job.name}${
        record.current ? " inFlight=true; the run in flight finishes and is not scheduled again" : ""
      }`,
    );
    arm();
  };

  const add = (job: MaintenanceJob, dueAt: number): Omit<Attachment, "target"> | Refusal => {
    const admitted = admit(job, dueAt);
    if ("reason" in admitted) {
      return admitted;
    }
    // A registration handed over by a gateway scheduler that stopped while
    // this one runs (only tests start two) brings that scheduler's run with it.
    adoptCarriedRuns();
    say(
      "info",
      `evt=maintenance_job_registered name=${job.name} intervalMs=${job.intervalMs} ceilingMs=${admitted.ceilingMs} dueInMs=${Math.max(0, Math.round(admitted.nextDueAt - monotonicNow()))}`,
    );
    arm();
    return {
      remove: () => remove(admitted),
      nextDueAt: () => (admitted.current ? admitted.current.startedAt + admitted.job.intervalMs : admitted.nextDueAt),
    };
  };

  if (opts.acceptRegistrations) {
    registrationTarget = { add, isPaused: (name) => pausedAt.has(name), log };
    // Before any job can be armed: a boot job or a registration of a name with
    // a carried run in flight waits for that run.
    adoptCarriedRuns();
    const state = registrationState();
    state.target = registrationTarget;
    attachWaitingRegistrations(state);
  }

  arm();
  return { snapshot, tasks, stop };
}

/**
 * The one owner of the background jobs a gateway boot starts and does not wait
 * for: the config reconcilers, provisioning, migrations and sweeps that write
 * config or other persistent state while the gateway is already serving.
 *
 * Until 2026-10-19 they were fired and forgotten, and `server.close()` did not
 * wait for them. In the gateway suites a job from one test's boot finished after
 * that test had closed its gateway and wrote a config file into the next test's
 * freshly wiped config root (`runtime-gateway-full-boot`, v4.0.9 battery); in
 * production a restart, the in-process SIGUSR1 one included, could land while
 * one of them was mid-write, and the old boot's job then raced the new boot's.
 *
 * Each job is registered here when it starts and handed the gateway's close
 * signal. `stop()`, which the close handler calls first, refuses new jobs,
 * aborts the signal and waits for the jobs in flight, bounded by a deadline
 * through `infra/timeout.ts`. A job honours the signal between its steps
 * (`sleepWithAbort`, `signal.throwIfAborted()`, `mutateConfigFile`'s `signal`),
 * never in the middle of a locked write, so a cancelled job leaves each file it
 * touches as it was or as it meant to leave it. Past the deadline one line names
 * the jobs still running and shutdown carries on without them.
 */

import { formatErrorMessage } from "../infra/errors.js";
import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";

/** How long close waits for the boot jobs in flight before it carries on without them. */
export const BOOT_JOBS_STOP_TIMEOUT_MS = 5_000;

/** The events this module logs, by their stable `evt=` names. */
export const BOOT_JOB_EVENTS = {
  /** close signalled the jobs still running (info, once per stop). */
  stopping: "boot-jobs-stopping",
  /** the deadline passed with jobs still running (warn, once per stop). */
  stopTimedOut: "boot-jobs-stop-timed-out",
  /** a job was started after close had begun, and did not run (info). */
  refused: "boot-job-refused",
  /** a job failed on its own, not because close stopped it (warn). */
  failed: "boot-job-failed",
} as const;

/** A boot job: the signal aborts when the gateway closes. */
export type BootJob = (signal: AbortSignal) => Promise<unknown>;

export type BootJobsStopResult = {
  timedOut: boolean;
  /** The jobs still running when the deadline passed, in the order they started. */
  running: string[];
};

export type BootJobs = {
  /**
   * Run `job` now, registered under `name` until it settles. Called after
   * `stop()` has begun, it does not run the job. Never throws or rejects: a
   * job's own failure is logged here, and its rejection once close has
   * signalled it is the stop it was asked for.
   */
  start: (name: string, job: BootJob) => void;
  /** Refuse new jobs, abort the signal and wait for the jobs in flight, up to the deadline. Idempotent. */
  stop: (opts?: { timeoutMs?: number }) => Promise<BootJobsStopResult>;
};

export type BootJobsDeps = {
  log?: TaggedLogger;
};

export function createBootJobs(deps: BootJobsDeps = {}): BootJobs {
  // The subsystem shows as `[boot-jobs]`, so the console drops the tagged
  // line's own copy of the tag and prints it once.
  const log = deps.log ?? createTaggedLogger(createSubsystemLogger("gateway/boot-jobs"), "boot-jobs");
  const controller = new AbortController();
  const running = new Map<number, { name: string; settled: Promise<void> }>();
  let nextId = 0;
  let stopping: Promise<BootJobsStopResult> | null = null;

  const start = (name: string, job: BootJob): void => {
    if (controller.signal.aborted) {
      log.info({ evt: BOOT_JOB_EVENTS.refused, name }, "the gateway is closing; the job did not run");
      return;
    }
    const id = nextId++;
    let pending: Promise<unknown>;
    try {
      // Synchronously, as the boot always started them: each runs up to its
      // first await before the boot moves on.
      pending = job(controller.signal);
    } catch (err) {
      pending = Promise.reject(err);
    }
    const settled = pending.then(
      () => undefined,
      (err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        log.warn({ evt: BOOT_JOB_EVENTS.failed, name, error: formatErrorMessage(err) });
      },
    );
    running.set(id, { name, settled: settled.finally(() => running.delete(id)) });
  };

  const stop = (opts?: { timeoutMs?: number }): Promise<BootJobsStopResult> => {
    if (stopping) {
      return stopping;
    }
    controller.abort();
    const inFlight = [...running.values()];
    if (inFlight.length === 0) {
      stopping = Promise.resolve({ timedOut: false, running: [] });
      return stopping;
    }
    const timeoutMs = opts?.timeoutMs ?? BOOT_JOBS_STOP_TIMEOUT_MS;
    log.info({
      evt: BOOT_JOB_EVENTS.stopping,
      count: inFlight.length,
      names: inFlight.map((job) => job.name).join(","),
      timeoutMs,
    });
    stopping = withTimeout(async () => void (await Promise.all(inFlight.map((job) => job.settled))), {
      timeoutMs,
      label: "boot jobs stop",
    }).then(
      (): BootJobsStopResult => ({ timedOut: false, running: [] }),
      (err: unknown): BootJobsStopResult => {
        // `settled` never rejects, so the deadline is the only way here.
        if (!TimeoutError.is(err)) {
          throw err;
        }
        const left = [...running.values()].map((job) => job.name);
        log.warn(
          { evt: BOOT_JOB_EVENTS.stopTimedOut, count: left.length, names: left.join(","), timeoutMs },
          "shutdown continues without them",
        );
        return { timedOut: true, running: left };
      },
    );
    return stopping;
  };

  return { start, stop };
}

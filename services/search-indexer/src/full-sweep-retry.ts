/**
 * Self-retry for a full sweep that failed mid-run (issue #424).
 *
 * A transient gateway failure (a dropped connection under load) used to abort
 * the whole sweep and leave the pending sweep cursor waiting for the next
 * hourly delta tick to resume it -- up to an hour with the repair path down.
 * This scheduler resumes sooner, and is deliberately timid about it:
 *
 * - It only reacts to failed FULL runs (delta failures belong to the tick).
 * - The resume goes through the caller-provided `resume` (the delta reconcile,
 *   which promotes itself over the pending sweep cursor) -- always a resume of
 *   the interrupted sweep, never a restart.
 * - At fire time it re-checks the world: a run already active means the tick
 *   or a driver got there first; nothing pending means the job is already
 *   done; an unhealthy gateway is left alone rather than hammered.
 * - At most `maxAttempts` consecutive retries per failure episode, reset by
 *   any successful run. Past the cap, behaviour is exactly the old one: the
 *   hourly tick owns the resume.
 * - One timer, never stacked; failures arriving while a retry is already
 *   scheduled keep the existing timer.
 */

export type ReindexRunOutcome = {
  mode: "full" | "delta";
  ok: boolean;
};

export type FullSweepRetryScheduler = {
  /** Feed every reindex run outcome (from the single active-run slot) through this. */
  onRunFinished: (outcome: ReindexRunOutcome) => void;
  /** Cancel any pending retry (shutdown/tests). */
  stop: () => void;
};

export function createFullSweepRetryScheduler(deps: {
  delayMs: number;
  maxAttempts: number;
  hasActiveRun: () => boolean;
  hasPendingFullSweep: () => boolean;
  probeGatewayHealthy: () => Promise<boolean>;
  /** Resume the sweep (delta reconcile with promotion). Resolves true on success. */
  resume: () => Promise<unknown>;
  log?: (line: string) => void;
}): FullSweepRetryScheduler {
  const log = deps.log ?? (() => undefined);
  let timer: NodeJS.Timeout | undefined;
  let attempts = 0;

  const schedule = (): void => {
    if (timer) return;
    if (deps.delayMs <= 0) return;
    if (attempts >= deps.maxAttempts) {
      log(`retry cap reached (${deps.maxAttempts}); leaving the resume to the periodic tick`);
      return;
    }
    log(`full sweep failed; retrying in ${Math.round(deps.delayMs / 1000)}s`);
    timer = setTimeout(() => {
      timer = undefined;
      void fire();
    }, deps.delayMs);
    timer.unref?.();
  };

  const fire = async (): Promise<void> => {
    attempts += 1;
    if (deps.hasActiveRun()) {
      // The tick or a driver is already sweeping; its own outcome re-arms us if it fails.
      log("skipping retry: a reindex run is already active");
      return;
    }
    if (!deps.hasPendingFullSweep()) {
      log("skipping retry: nothing pending to resume");
      attempts = 0;
      return;
    }
    if (!(await deps.probeGatewayHealthy())) {
      log("gateway unhealthy; deferring the resume");
      schedule();
      return;
    }
    log(`resuming interrupted full sweep (attempt ${attempts}/${deps.maxAttempts})`);
    // The outcome flows back through onRunFinished, which resets or re-arms.
    try {
      await deps.resume();
    } catch {
      // resume() reports through onRunFinished; a rejection here must not
      // take the process down.
    }
  };

  return {
    onRunFinished(outcome: ReindexRunOutcome): void {
      if (outcome.ok) {
        attempts = 0;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
          log("cancelling pending retry: a run completed successfully");
        }
        return;
      }
      if (outcome.mode !== "full") return;
      schedule();
    },
    stop(): void {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

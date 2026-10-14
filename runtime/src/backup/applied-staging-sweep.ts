// Deletes the staging an applied import still has, keeping its record.
//
// A restore applied in the running gateway deletes its own staging as it ends
// (`applyImport`). A full restore is applied by its restart, inside the boot,
// and an import applied before staging was deleted at all still has its
// folder; this sweep deletes those. Operator ruling (2026-10-02): it never runs
// in the boot path, it waits until the gateway has been ready for at least a
// whole interval, it runs no more often than every 20 minutes on a cadence
// re-drawn each time, and a pass with nothing to do does no file work: it asks
// the database (`listAppliedImportsWithStaging`, applied imports not yet
// marked cleared) and touches no folder unless the answer names one.
//
// Not the backup cleaner's five-minute loop (`ttl-cleaner.ts`): that one must
// run at boot, to end exports a restart cut short, and soon after each TTL.

import { gatewayReadySinceMs } from "../infra/boot-window.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listAppliedImportsWithStaging } from "./registry.js";

const log = getTaggedLogger("backup-import");

/** The shortest time between two passes, and how long the gateway must have been ready before the first. */
export const APPLIED_STAGING_SWEEP_MIN_MS = 20 * 60_000;

/** Up to this much is added to each interval, drawn afresh every time. */
export const APPLIED_STAGING_SWEEP_JITTER_MS = 10 * 60_000;

/** The wait before the next pass: at least 20 minutes, plus a fresh draw of up to 10. */
export function appliedStagingSweepDelayMs(random: () => number = Math.random): number {
  const draw = Math.min(Math.max(random(), 0), 1);
  return APPLIED_STAGING_SWEEP_MIN_MS + Math.floor(draw * APPLIED_STAGING_SWEEP_JITTER_MS);
}

/**
 * One pass: deletes the staging of every applied import the database says
 * still has one, and marks each cleared. Returns how many it named. With
 * nothing to do it reads the database and nothing else.
 */
export async function runAppliedStagingSweep(): Promise<number> {
  const ids = listAppliedImportsWithStaging();
  if (ids.length === 0) {
    return 0;
  }
  // The staging module carries the zip reader: loaded only when there is work.
  const { discardStagingOfApplied } = await import("./import-staging.js");
  for (const id of ids) {
    await discardStagingOfApplied(id);
  }
  log.info({ evt: "applied-staging-swept", count: ids.length }, "deleted the staging of applied imports");
  return ids.length;
}

export interface AppliedStagingSweepDeps {
  /** The jitter's draw, 0 to 1. */
  random?: () => number;
  /** When the gateway became ready, or null while it is not (`gatewayReadySinceMs`). */
  readySinceMs?: () => number | null;
  /** The pass itself (`runAppliedStagingSweep`). */
  sweep?: () => Promise<unknown>;
}

interface SweepSlot {
  timer: NodeJS.Timeout | null;
  running: boolean;
}

const SLOT = Symbol.for("player-one.backup.applied-staging-sweep");

function slot(): SweepSlot {
  return resolveGlobalSingleton<SweepSlot>(SLOT, () => ({ timer: null, running: false }));
}

/**
 * Starts the sweep: a self-rescheduling timer, each wait drawn afresh, every
 * tick through the periodic seam so a slow one is named. The first tick is a
 * whole interval away, and a tick skips its pass until the gateway has been
 * ready for at least `APPLIED_STAGING_SWEEP_MIN_MS`. Idempotent, process-wide;
 * the timer never holds the process open. Returns how to stop it.
 */
export function startAppliedStagingSweep(deps: AppliedStagingSweepDeps = {}): () => void {
  const state = slot();
  const stop = (): void => {
    state.running = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  };
  if (state.running) {
    return stop;
  }
  state.running = true;
  const random = deps.random ?? Math.random;
  const readySinceMs = deps.readySinceMs ?? gatewayReadySinceMs;
  const sweep = deps.sweep ?? runAppliedStagingSweep;
  const schedule = (): void => {
    if (!state.running) {
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      const readySince = readySinceMs();
      if (readySince === null || Date.now() - readySince < APPLIED_STAGING_SWEEP_MIN_MS) {
        schedule();
        return;
      }
      void runPeriodicTask("backup-applied-staging-sweep", sweep, (error) =>
        log.warn({ evt: "applied-staging-sweep-failed", error: String(error) }, "the applied-staging sweep failed"),
      )
        .catch(() => undefined)
        .finally(schedule);
    }, appliedStagingSweepDelayMs(random));
    state.timer.unref?.();
  };
  schedule();
  return stop;
}

/** Tests: stop the sweep and forget it was started. */
export function stopAppliedStagingSweepForTests(): void {
  const state = slot();
  state.running = false;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

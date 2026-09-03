/**
 * Quarantine: the one way this runtime gives up on a flow run.
 *
 * Two independent guards need it, and they need it to MEAN the same thing:
 *
 *   - boot rehydration (`run-rehydration.ts`), when a run has failed to
 *     rehydrate `MAX_REHYDRATION_ATTEMPTS` times;
 *   - the resume no-progress cap (`resume-progress.ts`), when a run has been
 *     resumed `MAX_NO_PROGRESS_RESUMES` times in a row without moving.
 *
 * Both are loops that must CLOSE rather than be throttled, and the closure is
 * the same two doors in the same order every time, which is why this lives in
 * one module rather than being written twice:
 *
 *   1. ORPHAN THE OPEN WAITS FIRST. A terminal run whose waits are still open
 *      can be woken by the dispatcher's next matching event -- `markMatched`
 *      does not read the run's status -- so settling alone leaves the door the
 *      loop came through wide open. Orphaning first means a wake that lands
 *      mid-quarantine finds nothing to claim.
 *   2. SETTLE TERMINAL. `failed` with a caller-supplied `terminalReason`, not a
 *      new status: terminal is what "never auto-retried" MEANS here, because
 *      `getActiveRuns` returns only non-terminal runs and every automatic path
 *      into a run starts there. Already-terminal runs are left exactly as they
 *      are (idempotent: two guards may reach the same run).
 *
 * The event is `run_interrupted` with `needsOperator: true`, because a run that
 * was given up on and one that merely failed get triaged the same way unless
 * the trail says otherwise.
 */

import { applyTransition } from "../store/runs.js";
import { listWaitsForRun, markOrphaned } from "./run-waits.js";

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);

export type QuarantineRunParams = {
  runId: string;
  /**
   * The persisted `terminalReason`. Each guard owns its own value so a reader
   * can tell WHICH loop was closed; nothing keys on the string but humans.
   */
  terminalReason: string;
  /** Merged into the `run_interrupted` payload: the evidence for this verdict. */
  detail?: Record<string, unknown>;
};

/**
 * Give up on a run, terminally and in both directions. Never throws for a run
 * whose waits cannot be read: the transition is the load-bearing half.
 */
export async function quarantineRun(params: QuarantineRunParams): Promise<void> {
  try {
    for (const wait of listWaitsForRun(params.runId)) {
      if (wait.status === "open") {
        markOrphaned(wait.waitId);
      }
    }
  } catch {
    /* the transition below is the load-bearing half */
  }
  await applyTransition(params.runId, (current) => {
    if (TERMINAL_STATUSES.has(current.status)) {
      return { runAfter: current, events: [] };
    }
    return {
      runAfter: {
        ...current,
        status: "failed",
        completedAt: new Date().toISOString(),
        terminalReason: params.terminalReason,
      },
      events: [
        {
          kind: "run_interrupted",
          payload: {
            reason: params.terminalReason,
            interruption: "quarantined",
            resumable: false,
            // The run is not coming back on its own and should not: say so to
            // whoever reads the trail, because a quarantine that looks like an
            // ordinary failure gets triaged as one.
            needsOperator: true,
            ...params.detail,
          },
          triggeredBy: "runtime",
        },
      ],
    };
  });
}

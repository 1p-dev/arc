// Process-wide boot latch shared between gateway registration (`install.ts`,
// which arms it synchronously when scheduling `backup:restore-reconcile`
// BEFORE `bootRun` queues on the "boot-tasks" gate or dynamically imports
// `restore-reconcile.ts`) and post-sidecar auto Go live (`server.impl.ts`).
//
// Kept as a leaf module importing only `global-singleton.ts` so `install.ts`
// does not pull the restore-reconcile / go-live graph into synchronous startup.

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const RECONCILE_GATE_KEY = Symbol.for("player-one.backup.restore-reconcile");
const gateState = resolveGlobalSingleton(RECONCILE_GATE_KEY, () => ({
  pending: null as Promise<void> | null,
}));

/**
 * Arms a gate synchronously for an in-flight or queued restore-reconcile pass.
 * Returns a one-shot release callback that MUST run in `finally` whether the
 * reconcile succeeds, fails, or is skipped.
 */
export function armRestoreReconcileGate(): () => void {
  let resolveGate!: () => void;
  const previous = gateState.pending;
  const current = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  const chained = previous ? previous.then(() => current) : current;
  gateState.pending = chained;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    resolveGate();
    if (gateState.pending === chained) {
      gateState.pending = null;
    }
  };
}

/**
 * Runs a scheduled restore-reconcile job under a gate armed synchronously
 * BEFORE `run()` executes (so any `bootRun` queue wait or dynamic `import()`
 * happens inside the armed window). Always releases in `finally`.
 */
export function scheduleRestoreReconcile<T>(run: () => Promise<T>): Promise<T> {
  const release = armRestoreReconcileGate();
  let promise: Promise<T>;
  try {
    promise = run();
  } catch (err) {
    release();
    throw err;
  }
  return promise.finally(release);
}

/**
 * Waits until every armed restore-reconcile pass (queued on the boot gate,
 * loading its dynamic import, or actively running) has settled.
 */
export async function whenRestoreReconcileSettled(): Promise<void> {
  while (gateState.pending) {
    const pending = gateState.pending;
    await pending;
  }
}

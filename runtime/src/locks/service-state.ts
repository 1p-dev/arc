/**
 * The lock service's clock, delivery and ids (effects kept in deps, so tests
 * drive time), and the one in-process state the sweeper keeps: its timer. A
 * global singleton, so a second copy of this module in a bundle shares it.
 */

import crypto from "node:crypto";
import { cancelSystemSessionInput, deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import { runtimeNoticeOriginForSession } from "../agents/turn-origin.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { LockNotice, LockRow } from "./types.js";

export type LockServiceDeps = {
  now: () => number;
  deliver: typeof deliverSystemSessionInput;
  cancel?: typeof cancelSystemSessionInput;
  newId: () => string;
};

export type LockResourceChangeListener = (resource: string) => void;
export type LockNoticeSuppressor = (row: LockRow, notice: LockNotice) => boolean;

export type ServiceState = {
  deps: LockServiceDeps;
  timer?: ReturnType<typeof setTimeout>;
  armedFor?: number;
  started: boolean;
  /** Stops following the turns that start granted claims (`grant-start.ts`). */
  stopWatching?: () => void;
  /** The runs whose turn has started and not ended, each with its session (`grant-start.ts`). */
  runningTurns: Map<string, string>;
  delivering: Promise<void>;
  prunedAt?: number;
  /** A wake the queue did not accept is tried again at this time, whatever else is due. */
  retryAt?: number;
  /** After a tick that failed, the timer waits at least until this time. */
  backoffUntil?: number;
  /** In-process listeners woken when a resource's active lock rows change. */
  changeListeners: Set<LockResourceChangeListener>;
  /** Predicates for runtime-managed locks whose user-facing system notice is handled in-process. */
  noticeSuppressors: Set<LockNoticeSuppressor>;
};

const defaultDeps: LockServiceDeps = {
  now: () => Date.now(),
  deliver: (p) =>
    deliverSystemSessionInput(
      p.input.kind === "system" && p.input.origin === undefined
        ? { ...p, input: { ...p.input, ...runtimeNoticeOriginForSession({ sessionKey: p.sessionKey }) } }
        : p,
    ),
  cancel: cancelSystemSessionInput,
  newId: () => crypto.randomUUID(),
};

export const lockServiceState = resolveGlobalSingleton<ServiceState>(Symbol.for("player-one.locks.service"), () => ({
  deps: defaultDeps,
  started: false,
  runningTurns: new Map(),
  delivering: Promise.resolve(),
  changeListeners: new Set(),
  noticeSuppressors: new Set(),
}));

/** Subscribe to in-process changes on lock resources (claim, release, break, timeout settlement). */
export function subscribeLockResourceChange(listener: LockResourceChangeListener): () => void {
  lockServiceState.changeListeners.add(listener);
  return () => {
    lockServiceState.changeListeners.delete(listener);
  };
}

/** Notify in-process listeners that one or more lock resources changed. Never throws. */
export function notifyLockResourceChanged(resources: readonly string[]): void {
  if (resources.length === 0 || lockServiceState.changeListeners.size === 0) {
    return;
  }
  const unique = new Set(resources);
  for (const resource of unique) {
    for (const listener of Array.from(lockServiceState.changeListeners)) {
      try {
        listener(resource);
      } catch {
        // A failing listener never blocks lock settlement or other waiters.
      }
    }
  }
}

/** Register a predicate that suppresses user-facing system notices for runtime-managed claims. */
export function registerLockNoticeSuppressor(suppress: LockNoticeSuppressor): () => void {
  lockServiceState.noticeSuppressors.add(suppress);
  return () => {
    lockServiceState.noticeSuppressors.delete(suppress);
  };
}

/** Whether an in-process manager already handles this lock notice without a chat system turn. */
export function isLockNoticeSuppressed(row: LockRow, notice: LockNotice): boolean {
  for (const suppress of lockServiceState.noticeSuppressors) {
    try {
      if (suppress(row, notice)) {
        return true;
      }
    } catch {
      // Fail open so normal lock wakes are never silently lost.
    }
  }
  return false;
}

/** Test seam: the clock, the delivery and the ids. Null restores the defaults. */
export function setLockServiceDepsForTests(deps: Partial<LockServiceDeps> | null): void {
  if (!deps) {
    lockServiceState.deps = defaultDeps;
    return;
  }
  // Tests that stub `deliver` without a bound gateway session-input runtime
  // should not hit the default gateway `cancel` unless they supply one.
  const clearDefaultCancel = deps.deliver !== undefined && !("cancel" in deps);
  lockServiceState.deps = {
    ...defaultDeps,
    ...(clearDefaultCancel ? { cancel: undefined } : {}),
    ...deps,
  };
}

/** The service's clock, for anything that shows time left. */
export function lockNow(): number {
  return lockServiceState.deps.now();
}

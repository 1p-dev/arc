/**
 * The lock service's clock, delivery and ids (effects kept in deps, so tests
 * drive time), and the one in-process state the sweeper keeps: its timer. A
 * global singleton, so a second copy of this module in a bundle shares it.
 */

import crypto from "node:crypto";
import { cancelSystemSessionInput, deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type LockServiceDeps = {
  now: () => number;
  deliver: typeof deliverSystemSessionInput;
  cancel?: typeof cancelSystemSessionInput;
  newId: () => string;
};

export type ServiceState = {
  deps: LockServiceDeps;
  timer?: ReturnType<typeof setTimeout>;
  armedFor?: number;
  started: boolean;
  delivering: Promise<void>;
  prunedAt?: number;
  /** A wake the queue did not accept is tried again at this time, whatever else is due. */
  retryAt?: number;
  /** After a tick that failed, the timer waits at least until this time. */
  backoffUntil?: number;
};

const defaultDeps: LockServiceDeps = {
  now: () => Date.now(),
  deliver: deliverSystemSessionInput,
  cancel: cancelSystemSessionInput,
  newId: () => crypto.randomUUID(),
};

export const lockServiceState = resolveGlobalSingleton<ServiceState>(Symbol.for("player-one.locks.service"), () => ({
  deps: defaultDeps,
  started: false,
  delivering: Promise.resolve(),
}));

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

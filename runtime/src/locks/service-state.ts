/**
 * The lock service's clock, delivery and ids (effects kept in deps, so tests
 * drive time), and the one in-process state the sweeper keeps: its timer. A
 * global singleton, so a second copy of this module in a bundle shares it.
 */

import crypto from "node:crypto";
import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type LockServiceDeps = {
  now: () => number;
  deliver: typeof deliverSystemSessionInput;
  newId: () => string;
};

export type ServiceState = {
  deps: LockServiceDeps;
  timer?: ReturnType<typeof setTimeout>;
  armedFor?: number;
  started: boolean;
  delivering: Promise<void>;
  prunedAt?: number;
};

const defaultDeps: LockServiceDeps = {
  now: () => Date.now(),
  deliver: deliverSystemSessionInput,
  newId: () => crypto.randomUUID(),
};

export const lockServiceState = resolveGlobalSingleton<ServiceState>(Symbol.for("player-one.locks.service"), () => ({
  deps: defaultDeps,
  started: false,
  delivering: Promise.resolve(),
}));

/** Test seam: the clock, the delivery and the ids. Null restores the defaults. */
export function setLockServiceDepsForTests(deps: Partial<LockServiceDeps> | null): void {
  lockServiceState.deps = deps ? { ...defaultDeps, ...deps } : defaultDeps;
}

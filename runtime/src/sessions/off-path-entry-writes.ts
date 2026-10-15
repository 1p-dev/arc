// Session-entry corrections persisted off the caller's path: the legacy version
// stamp (legacy-session-version.ts) and the two pin moves (superseded-model-pin.ts,
// subscription-preferred-pin.ts). Each answers the read or turn that found it at
// once and writes the store shortly after, through the locked point update.
//
// "Shortly after" had no owner, so each write registers here, and code about to
// remove the store it lands in waits for it first. A write that outlives its
// store still takes the store lock: it recreates the store's directory and
// creates `sessions.json.lock` in it, so one landing while the directory is
// being removed fails that removal with ENOTEMPTY (the gateway chat test's
// history fixture, v4.0.1 tag battery).
//
// Process-wide, so a write registered from one module graph is waited for from
// another.

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const pending = resolveGlobalSingleton(
  Symbol.for("player-one.sessions.off-path-entry-writes"),
  () => new Set<Promise<unknown>>(),
);

/** Register a store write already started off the caller's path. */
export function trackOffPathEntryWrite(write: Promise<unknown>): void {
  pending.add(write);
  const done = () => {
    pending.delete(write);
  };
  write.then(done, done);
}

/**
 * Resolves once every off-path entry write started so far has finished,
 * including any started while it waits. Never rejects: each write reports its
 * own failure.
 */
export async function settleOffPathEntryWrites(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled(pending);
  }
}

/**
 * Provider-capacity gate for orchestrator auto-resume.
 *
 * The load governor already holds a resume when the box is under memory
 * pressure: the work is fine, the moment is wrong, so it waits rather than
 * spending a resume attempt. Provider capacity is the same shape of problem and
 * had no gate at all. When every configured account is rate-limited, resuming a
 * coordinator dispatches a turn that dies on its first model call, and the
 * budget (three attempts) is spent inside forty-five minutes -- after which the
 * job bails out and pages the operator about a condition that would have
 * cleared on its own.
 *
 * So: ask before resuming, and if nothing can run, wait. The job stays armed
 * (`needsResume` untouched) and the next tick after the cooldown expires
 * resumes it naturally.
 */

import { loadAuthProfileStore, resolveProviderCapacity } from "openclaw/plugin-sdk/provider-auth";

/**
 * How long a capacity answer is reused. The orchestrator tick sweeps every
 * active job, and without this each one would re-read the auth store from disk.
 * Short enough that a cleared cooldown is picked up within one tick.
 */
const CAPACITY_CACHE_MS = 10_000;

export type ProviderCapacityHold = {
  /** Soonest cooldown expiry (ms epoch), or null when no window is recorded. */
  retryAt: number | null;
};

let cached: { at: number; retryAt: number | null; exhausted: boolean } | null = null;

/** @internal – tests only. */
export function _resetProviderCapacityCache(): void {
  cached = null;
}

/**
 * Null when a turn can be dispatched, or a hold describing when capacity
 * returns.
 *
 * Fails OPEN on any error, matching `governorCheck`. A gate that cannot read
 * the auth store must not be the reason a job stops making progress; the worst
 * case of guessing "available" is the behaviour we already had.
 */
export async function providerCapacityHold(now?: number): Promise<ProviderCapacityHold | null> {
  const ts = now ?? Date.now();
  try {
    if (!cached || ts - cached.at >= CAPACITY_CACHE_MS) {
      // Skip the external-CLI credential sync: this is a read-only liveness
      // question on a 30-second timer, not a credential refresh.
      const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
      const capacity = resolveProviderCapacity({ store, now: ts });
      cached = {
        at: ts,
        exhausted: capacity.status === "exhausted",
        retryAt: capacity.status === "exhausted" ? capacity.retryAt : null,
      };
    }
    if (!cached.exhausted) {
      return null;
    }
    // A cached hold whose window has since passed is stale by definition --
    // treat it as capacity rather than making the job wait out the cache.
    if (cached.retryAt !== null && cached.retryAt <= ts) {
      cached = null;
      return null;
    }
    return { retryAt: cached.retryAt };
  } catch {
    return null;
  }
}

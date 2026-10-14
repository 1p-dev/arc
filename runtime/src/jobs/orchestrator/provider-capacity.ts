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

import { resolveRunModelChain } from "../../agents/agent-scope.js";
import { resolveChainCapacity, resolveProviderCapacity } from "../../agents/auth-profiles/availability.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { loadConfig } from "../../config/io.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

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

type CapacityCache = {
  value: { at: number; retryAt: number | null; exhausted: boolean } | null;
};

// ONE cache per process. The orchestrator asks this on every tick from the
// runtime's graph while `task_spawn_worker` asks it from the plugin's, and the
// loader evaluates the seam a second time: a module-scoped `cached` would give
// each graph its own 10-second window, so the instance would read the auth
// store twice as often and a hold taken on one side would be invisible on the
// other until its own window turned over.
// `provider-capacity.plugin-graph.test.ts` proves the two graphs share it.
const cache: CapacityCache = resolveGlobalSingleton(
  Symbol.for("player-one.jobs.orchestrator.provider-capacity-cache"),
  () => ({ value: null }),
);

/** @internal – tests only. Kept off the plugin-sdk seam. */
export function _resetProviderCapacityCache(): void {
  cache.value = null;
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
    if (!cache.value || ts - cache.value.at >= CAPACITY_CACHE_MS) {
      // Skip the external-CLI credential sync: this is a read-only liveness
      // question on a 30-second timer, not a credential refresh.
      const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
      const capacity = resolveProviderCapacity({ store, now: ts });
      cache.value = {
        at: ts,
        exhausted: capacity.status === "exhausted",
        retryAt: capacity.status === "exhausted" ? capacity.retryAt : null,
      };
    }
    if (!cache.value.exhausted) {
      return null;
    }
    // A cached hold whose window has since passed is stale by definition --
    // treat it as capacity rather than making the job wait out the cache.
    if (cache.value.retryAt !== null && cache.value.retryAt <= ts) {
      cache.value = null;
      return null;
    }
    return { retryAt: cache.value.retryAt };
  } catch {
    return null;
  }
}

export type ChainCapacityHold = {
  /** Soonest cooldown expiry across the chain (ms epoch), or null: see below. */
  retryAt: number | null;
  /** The chain that was judged, "provider/model", primary first. */
  chain: string[];
};

/**
 * The chain-scoped question, asked at the resume gate only (#505).
 *
 * `providerCapacityHold` above is the cheap pre-check and stays instance-wide on
 * purpose. Its failure mode is the reported loop: every model in the worker's
 * chain cooled down, one free account on an unrelated provider, so it reports
 * `available` and the coordinator is re-dispatched into the same dead chain,
 * burning the next recovery attempt. This asks about the chain the turn would
 * actually walk -- resolved by the same routing the turn uses, not rebuilt --
 * and is answered by canon's per-account verdict, so an operator-disabled or
 * terminally dead account reads as unusable, not merely an account inside a
 * cooldown window.
 *
 * It costs config plus model resolution, so the caller runs it once per resume
 * tick and only after a previous attempt has already failed; it is never on the
 * per-dispatch path.
 *
 * `retryAt: null` with a hold means every account in the chain is unusable for
 * a reason waiting will not fix. The caller must NOT wait on that: it falls
 * through to the budget-and-escalate path, and the trail says so.
 *
 * Fails OPEN on any error, for the same reason as `providerCapacityHold`: a
 * gate that cannot answer must not be why a job stops.
 */
export async function chainCapacityHold(params: {
  agentId: string;
  sessionKey?: string | null;
  now?: number;
}): Promise<ChainCapacityHold | null> {
  const ts = params.now ?? Date.now();
  try {
    const cfg = loadConfig();
    const chain = resolveRunModelChain({
      cfg,
      agentId: params.agentId,
      sessionKey: params.sessionKey ?? null,
    });
    if (chain.length === 0) {
      return null;
    }
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const capacity = resolveChainCapacity({ store, chain, now: ts });
    if (capacity.status !== "exhausted") {
      return null;
    }
    return { retryAt: capacity.retryAt, chain: capacity.chain };
  } catch {
    return null;
  }
}

import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import { listProfilesForProvider } from "../agents/auth-profiles/profiles.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";

/**
 * When an account that ran out of credits may be asked again for decisions. A billing refusal rests an account for
 * hours, and credits are often back in minutes, so a decision call that has to pass the account over asks it one tiny
 * question beside the call (`service.ts`), at most once in `BILLING_RECHECK_INTERVAL_MS` for each account. An answer
 * puts the account back in use; a refusal leaves its rest as it was.
 *
 * Only a billing rest is rechecked: a refused key, a suspension, a usage limit and the operator's own switches all
 * stand. Nothing runs on a timer and no lookup asks: with no decision calls, nothing is asked.
 */
export const BILLING_RECHECK_INTERVAL_MS = 5 * 60_000;

/** Accounts remembered at once: far more than an installation rests for billing together. */
const MAX_REMEMBERED = 256;

const lastAsked = new Map<string, number>();

/** An account is its store's: agents that share one credential store share its accounts, and their recheck. */
function keyOf(agentDir: string | undefined, profileId: string): string {
  return `${resolveAuthStorePath(agentDir)}\0${profileId}`;
}

/** Remembers that the account is being asked now, so calls made together ask it once. */
export function noteBillingRecheck(params: { agentDir?: string; profileId: string; now: number }): void {
  const key = keyOf(params.agentDir, params.profileId);
  lastAsked.delete(key);
  lastAsked.set(key, params.now);
  for (const oldest of lastAsked.keys()) {
    if (lastAsked.size <= MAX_REMEMBERED) {
      break;
    }
    lastAsked.delete(oldest);
  }
}

/**
 * The provider's accounts that are due a recheck, and the store as it would read with only their billing rest lifted.
 * The caller chooses the account from that store by the call's own rules, so an account the call may not use is never
 * asked. Undefined when none is due.
 */
export function billingRecheckStore(params: {
  store: AuthProfileStore;
  provider: string;
  agentDir?: string;
  now: number;
}): { store: AuthProfileStore; due: ReadonlySet<string> } | undefined {
  const { store, provider, agentDir, now } = params;
  const due = new Set<string>();
  const usageStats = { ...store.usageStats };
  for (const profileId of listProfilesForProvider(store, provider)) {
    const stats = store.usageStats?.[profileId];
    if (stats?.disabledReason !== "billing" || (stats.disabledUntil ?? 0) <= now) {
      continue;
    }
    const askedAt = Math.max(stats.lastFailureAt ?? 0, lastAsked.get(keyOf(agentDir, profileId)) ?? 0);
    // A provider that said when to come back (`nextProbeAt`) is not asked before then.
    if (now < Math.max(askedAt + BILLING_RECHECK_INTERVAL_MS, stats.nextProbeAt ?? 0)) {
      continue;
    }
    due.add(profileId);
    usageStats[profileId] = {
      ...stats,
      disabledUntil: undefined,
      disabledReason: undefined,
      disabledCode: undefined,
    };
  }
  return due.size > 0 ? { store: { ...store, usageStats }, due } : undefined;
}

/** Forgets every recheck asked, for tests. */
export function resetBillingRechecksForTests(): void {
  lastAsked.clear();
}

import { GENERIC_RATE_LIMIT_WINDOW_MS } from "./strategies/generic.js";
import type { RateLimitEvent } from "./types.js";

/**
 * An in-memory rolling log of GENUINE rate-limit timestamps per provider, used
 * by the generic cooldown strategy to spot a burst. Only events the error system
 * classifies as genuine reach here (see `failure-signal.ts` / `on-failure.ts`);
 * transient throttles never do.
 *
 * Bounded by the generic strategy's own window (older entries are useless to it)
 * and a hard per-key cap, so it cannot grow without limit. Lives only in memory:
 * a burst that matters happens within minutes, and a restart clearing it is
 * harmless (the persisted cooldown -- `usageStats[profileId].usageCooldownUntil`
 * in the auth-profile store -- is what must survive).
 */

const RETAIN_MS = GENERIC_RATE_LIMIT_WINDOW_MS;
const MAX_PER_PROVIDER = 32;

const events = new Map<string, number[]>();

export function recordRateLimit(provider: string, at: number): void {
  const cutoff = at - RETAIN_MS;
  const next = (events.get(provider) ?? []).filter((t) => t >= cutoff);
  next.push(at);
  if (next.length > MAX_PER_PROVIDER) {
    next.splice(0, next.length - MAX_PER_PROVIDER);
  }
  events.set(provider, next);
}

export function recentRateLimits(provider: string, now: number): RateLimitEvent[] {
  const cutoff = now - RETAIN_MS;
  return (events.get(provider) ?? []).filter((t) => t >= cutoff).map((at) => ({ at }));
}

export function resetRateLimitLogForTests(): void {
  events.clear();
}

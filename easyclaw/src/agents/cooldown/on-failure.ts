import { applyProviderCooldownOnFailure } from "./evaluate.js";
import { isCooldownWorthyRateLimit } from "./failure-signal.js";
import { recentRateLimits, recordRateLimit } from "./rate-limit-log.js";

/**
 * The cooldown TRIGGER, called from the model-fallback layer when a provider
 * call fails. Fire-and-forget: it must never throw into, or block, the failover
 * path. Only a genuine rate-limit (not a transient throttle, overload, timeout,
 * auth, ...) counts -- the same classification the error system uses.
 *
 * For a meter provider this kicks off a throttled live usage confirm; for a
 * generic provider it feeds the rolling rate-limit log and trips on a burst.
 */
export function noteProviderRateLimit(input: {
  provider: string;
  error: unknown;
  now: number;
}): void {
  void noteProviderRateLimitAsync(input).catch(() => {
    // fail-open: cooldown bookkeeping must never disrupt a run.
  });
}

/** The awaited core, exported for tests. */
export async function noteProviderRateLimitAsync(input: {
  provider: string;
  error: unknown;
  now: number;
}): Promise<void> {
  const { provider, error, now } = input;
  if (!provider || !isCooldownWorthyRateLimit(error)) {
    return;
  }
  recordRateLimit(provider, now);
  await applyProviderCooldownOnFailure({
    providerId: provider,
    providerType: provider,
    now,
    rateLimitEvents: recentRateLimits(provider, now),
  });
}

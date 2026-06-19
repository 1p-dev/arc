import { describeFailoverError } from "../failover-error.js";
import { isTransientProviderLimitMessage } from "../pi-embedded-helpers/failover-matches.js";

/**
 * Should this failure count towards a GENERIC provider cooldown?
 *
 * We reuse the SAME classification the failover/error system uses -- there is no
 * parallel rate-limit detector here. A failure counts only when:
 *
 *  1. it classifies as `rate_limit` (a genuine "you hit a ceiling" signal), AND
 *  2. it is NOT a transient provider throttle.
 *
 * Step 2 matters because `classifyFailoverReason` checks the broad rate-limit
 * pattern (`/rate[_ ]limit|429/`) BEFORE the overloaded pattern, so Anthropic's
 * bare detail-less "Rate limited" (its high-demand throttle, which resolves on
 * its own retry) resolves to `rate_limit` -- yet it is NOT the caller's usage
 * limit and must not trip a cooldown. `isTransientProviderLimitMessage` is the
 * canonical detector the error system already uses to tell the two apart
 * (genuine limits carry "exceeded"/"reached"/a throughput figure/a retry-after).
 *
 * Overloaded (529 / "overloaded_error") classifies as `overloaded`, not
 * `rate_limit`, so it is excluded by step 1 already.
 */
export function isCooldownWorthyRateLimit(err: unknown): boolean {
  const { reason, message } = describeFailoverError(err);
  if (reason !== "rate_limit") {
    return false;
  }
  if (message && isTransientProviderLimitMessage(message)) {
    return false;
  }
  return true;
}

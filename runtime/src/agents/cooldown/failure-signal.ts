import { isBenchableFailureReason } from "../../canon/reason-policy.js";
import type { AuthProfileFailureReason } from "../auth-profiles.js";
import { describeFailoverError } from "../failover-error.js";
import type { FailoverReason } from "../pi-embedded-helpers.js";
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
  return isCooldownWorthyRateLimitClassification(reason ?? null, message);
}

/**
 * The cooldown gate for callers that have already classified the failure.
 * Keeping this separate avoids classifying one provider attempt twice when its
 * verdict also drives auth-profile rotation and error presentation.
 */
export function isCooldownWorthyRateLimitClassification(
  reason: FailoverReason | null,
  message?: string,
): boolean {
  if (reason !== "rate_limit") {
    return false;
  }
  if (message && isTransientProviderLimitMessage(message)) {
    return false;
  }
  return true;
}

/**
 * Map a classified {@link FailoverReason} to the {@link AuthProfileFailureReason}
 * recorded on the failing auth profile (the short transient `cooldownUntil` bench
 * written by `markAuthProfileFailure`), or `null` to NOT bench the profile.
 *
 * The transient bench is for ACCOUNT-specific failures only -- a bad credential,
 * or a GENUINE usage/rate ceiling (the account actually at 100%). It must NOT
 * fire for transient, provider-side signals, which are not the account's fault:
 * benching a healthy account on them poisons same-provider fallback models and
 * can lock a single-profile run behind an "all in cooldown" failure for a problem
 * that clears on its own. (The deliberate 100%-usage lock is the SEPARATE
 * `usageCooldownUntil` store, gated by {@link isCooldownWorthyRateLimit}; this
 * mirrors that gate for the transient store.) Excluded:
 *   - `timeout` / `context_too_small` -- transport/model-path / pre-flight, not auth
 *   - `overloaded`                    -- HTTP 529, provider-wide capacity
 *   - `model_not_found`               -- model-scoped (unknown id, or a model the
 *     account/region cannot serve, e.g. xAI's grok region gate): the credential is
 *     fine and the provider's OTHER models still work; the Model Router's
 *     unavailable-model flag handles the model itself
 *   - a `rate_limit` whose message reads as a TRANSIENT throttle (e.g. Anthropic's
 *     bare "Rate limited" high-demand throttle) -- not the caller's ceiling
 *
 * A GENUINE `rate_limit` (carries an "exceeded"/"reached"/throughput/retry-after
 * hallmark) still benches the account. `overloaded`/transient signals still drive
 * MODEL fallback via their FailoverReason; only the profile cooldown is skipped.
 */
export function resolveAuthProfileFailureReason(
  failoverReason: FailoverReason | null,
  message?: string,
): AuthProfileFailureReason | null {
  // Canon fact 2: which reasons bench a profile is the benchesProfile column
  // of the canon reason policy; only the message-level transient-throttle
  // exception stays here, because it needs the message, not the reason.
  if (!failoverReason || !isBenchableFailureReason(failoverReason)) {
    return null;
  }
  if (failoverReason === "rate_limit" && isTransientProviderLimitMessage(message ?? "")) {
    return null;
  }
  return failoverReason as AuthProfileFailureReason;
}

// The one-shot oauth refresh rescue (#498).
//
// A dispatch 401 on an oauth profile can mean a merely-stale access token
// whose refresh chain is alive: the server invalidates early, the stored
// expiry keeps claiming validity, and both freshness gates (the proactive
// loop's window rule and the reactive resolve's store comparison) keep
// trusting the stamp. This module is the missing route from that evidence to
// the remedy: ONE forced refresh through the hardened two-phase machine, so
// the caller can retry the SAME account before the failure is allowed to
// bench, rotate, or wear a "Signed out" costume.
//
// Gates, in order, each load-bearing (#498 acceptance): the canon policy bit
// (`auth` alone is rescuable), injected provenance (a drill must not spend a
// real exchange), oauth-type profiles only, bounded once per profile per run
// (the caller owns the set), no terminal latch, no active retry backoff. The
// refresh machine enforces the last two again under its lock
// (terminal_suppressed / retry_deferred) -- these pre-gates keep the cheap
// path cheap and make the bound assertable without lock churn.

import {
  hasActiveOAuthRefreshBackoff,
  hasTerminalOAuthRefreshEvidence,
} from "../../canon/availability.js";
import type { ProviderResultAssessment } from "../../canon/provider-result.js";
import { isOAuthRefreshRescueReason } from "../../canon/reason-policy.js";
import { refreshProviderOAuthProfile } from "./provider-refresh.js";
import type { AuthProfileStore } from "./types.js";

export type OAuthRefreshRescueSkipReason =
  | "policy"
  | "injected"
  | "profile_not_oauth"
  | "already_rescued"
  | "terminal_latch"
  | "active_backoff";

export type OAuthRefreshRescueOutcome =
  | {
      outcome: "refreshed";
      /** The post-refresh store snapshot. A caller WITHOUT a credential-update
       * subscription must adopt it before retrying, or the retry re-resolves
       * the stale credential whose lying expiry caused the failure. (The
       * embedded runner is subscribed and updates in place; the extracted
       * rotation module is not.) */
      store: AuthProfileStore;
    }
  | { outcome: "skipped"; reason: OAuthRefreshRescueSkipReason }
  | { outcome: "refresh_failed"; message: string };

// Injected rather than imported at the call site, matching the store's other
// test seams: the real refresh touches the filesystem, the vault and the
// provider, which a unit test must not.
const rescueDeps = { refreshProviderOAuthProfile };

export const __testing = {
  setRefreshForTest(refresh: typeof refreshProviderOAuthProfile | null) {
    rescueDeps.refreshProviderOAuthProfile = refresh ?? refreshProviderOAuthProfile;
  },
};

/**
 * Attempt the one-shot refresh rescue for a failed dispatch attempt.
 *
 * `refreshed` means the store now holds a fresh credential and the caller
 * should retry the SAME profile once, without reporting the original failure
 * (the assessment already logged it; benching a healthy-after-refresh account
 * would record a lie). Any other outcome means the caller proceeds exactly as
 * it would have without this module -- the verdict is then earned.
 */
export async function attemptOAuthRefreshRescue(params: {
  store: AuthProfileStore;
  profileId: string;
  provider: string;
  agentDir?: string;
  /** The dispatch seam's classification of the failed attempt. */
  assessment: Pick<ProviderResultAssessment, "verdict" | "profileFailureReason" | "injected">;
  /** Caller-owned, run-scoped: profiles already rescued once. */
  rescued: Set<string>;
  now?: number;
}): Promise<OAuthRefreshRescueOutcome> {
  const { assessment } = params;
  const reason =
    assessment.profileFailureReason ?? (assessment.verdict === "ok" ? null : assessment.verdict);
  if (!isOAuthRefreshRescueReason(reason)) {
    return { outcome: "skipped", reason: "policy" };
  }
  if (assessment.injected) {
    return { outcome: "skipped", reason: "injected" };
  }
  if (params.store.profiles[params.profileId]?.type !== "oauth") {
    return { outcome: "skipped", reason: "profile_not_oauth" };
  }
  if (params.rescued.has(params.profileId)) {
    return { outcome: "skipped", reason: "already_rescued" };
  }
  const refreshState = params.store.usageStats?.[params.profileId]?.oauthRefreshFailure;
  if (hasTerminalOAuthRefreshEvidence(refreshState)) {
    return { outcome: "skipped", reason: "terminal_latch" };
  }
  if (hasActiveOAuthRefreshBackoff(refreshState, params.now ?? Date.now())) {
    return { outcome: "skipped", reason: "active_backoff" };
  }

  // A throwing or failing exchange still spends the one attempt: the bound is
  // on trying, not on succeeding, or a flapping exchange would loop.
  params.rescued.add(params.profileId);
  try {
    const result = await rescueDeps.refreshProviderOAuthProfile({
      profileId: params.profileId,
      provider: params.provider,
      source: "reactive_rescue",
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      force: true,
    });
    if (result.status === "updated") {
      return { outcome: "refreshed", store: result.store };
    }
    return {
      outcome: "refresh_failed",
      message: "message" in result ? result.message : result.status,
    };
  } catch (error) {
    return {
      outcome: "refresh_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

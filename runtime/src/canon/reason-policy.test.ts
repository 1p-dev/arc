import { describe, expect, it } from "vitest";
import {
  doesReasonStopWalk,
  type FailoverReason,
  isBenchableFailureReason,
  isOAuthRefreshRescueReason,
  isPersistentProviderAuthReason,
  REASON_POLICY,
  ROTATE_WORTHY_REASONS,
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "./reason-policy.js";

const ALL_REASONS = Object.keys(REASON_POLICY) as FailoverReason[];

function reasonsPassing(predicate: (reason: FailoverReason) => boolean): string[] {
  return ALL_REASONS.filter(predicate).toSorted();
}

// Each pin restates the exact literal set the derived view replaced, so a
// table edit that changes routing behavior is a visible test diff, never a
// silent drift. The literals' history: rotation whitelist from
// cooldown/provider-account-failure.ts, bench exclusions from
// cooldown/failure-signal.ts, persistent skip from model-fallback.ts, probe
// sets from failover-policy.ts (all pre-canon, at d0ce74166).
describe("canon reason policy derived views", () => {
  it("rotates on exactly the account-specific reasons", () => {
    expect([...ROTATE_WORTHY_REASONS].toSorted()).toEqual(["auth", "auth_permanent", "billing", "rate_limit"]);
  });

  it("never benches a profile for provider-side or pre-flight reasons", () => {
    expect(reasonsPassing((reason) => !isBenchableFailureReason(reason))).toEqual([
      "context_too_small",
      "gateway_restarting",
      // invalid_config: this instance's own configuration is wrong. A sibling
      // account runs the same broken config, so benching one punishes an
      // account that did nothing (#715).
      "invalid_config",
      "model_not_found",
      "no_usable_account",
      "overloaded",
      "timeout",
    ]);
  });

  it("stops the walk on exactly the reasons that are about this instance", () => {
    // Both mean "no other model and no other account can serve either": a
    // drain (#542) and a broken local configuration (#715). Everything else --
    // including `unknown` -- keeps walking, because the next provider may
    // answer. Widening this set is how a fix to #715 would break failover.
    expect(reasonsPassing(doesReasonStopWalk)).toEqual(["gateway_restarting", "invalid_config"]);
    expect(doesReasonStopWalk("unknown")).toBe(false);
    expect(doesReasonStopWalk(null)).toBe(false);
    expect(doesReasonStopWalk(undefined)).toBe(false);
  });

  it("sidelines a whole provider only for auth reasons", () => {
    // no_usable_account: the provider has no account that can serve, so its
    // other models are skipped for the walk exactly like an auth failure.
    expect(reasonsPassing(isPersistentProviderAuthReason)).toEqual(["auth", "auth_permanent", "no_usable_account"]);
    expect(isPersistentProviderAuthReason(null)).toBe(false);
    expect(isPersistentProviderAuthReason(undefined)).toBe(false);
  });

  it("allows cooldown probes on exactly the recoverable reasons", () => {
    expect(reasonsPassing(shouldAllowCooldownProbeForReason)).toEqual([
      "billing",
      "overloaded",
      "rate_limit",
      "unknown",
    ]);
  });

  it("consumes the transient probe slot on all probe-allowed reasons except billing", () => {
    expect(reasonsPassing(shouldUseTransientCooldownProbeSlot)).toEqual(["overloaded", "rate_limit", "unknown"]);
  });

  it("rescues by refresh on exactly the stale-access reason (#498)", () => {
    // `auth` alone: a 401 on an oauth profile may be a stale access token whose
    // refresh chain is alive, so ONE forced refresh is the first remedy.
    // `auth_permanent` and `session_expired` stay unrescuable — their codes
    // already prove the chain or entitlement dead, and rescuing them would
    // re-spend a refresh the terminal ladder deliberately stopped.
    expect(reasonsPassing(isOAuthRefreshRescueReason)).toEqual(["auth"]);
    expect(isOAuthRefreshRescueReason(null)).toBe(false);
    expect(isOAuthRefreshRescueReason(undefined)).toBe(false);
  });

  it("keeps every rotation-worthy reason benchable, so rotation can record why it moved", () => {
    for (const reason of ROTATE_WORTHY_REASONS) {
      expect(isBenchableFailureReason(reason), `rotation-worthy but not benchable: ${reason}`).toBe(true);
    }
  });
});

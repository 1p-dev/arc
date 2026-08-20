import { describe, expect, it } from "vitest";
import {
  type FailoverReason,
  isBenchableFailureReason,
  isPersistentProviderAuthReason,
  REASON_POLICY,
  ROTATE_WORTHY_REASONS,
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "./reason-policy.js";

const ALL_REASONS = Object.keys(REASON_POLICY) as FailoverReason[];

function reasonsPassing(predicate: (reason: FailoverReason) => boolean): string[] {
  return ALL_REASONS.filter(predicate).sort();
}

// Each pin restates the exact literal set the derived view replaced, so a
// table edit that changes routing behavior is a visible test diff, never a
// silent drift. The literals' history: rotation whitelist from
// cooldown/provider-account-failure.ts, bench exclusions from
// cooldown/failure-signal.ts, persistent skip from model-fallback.ts, probe
// sets from failover-policy.ts (all pre-canon, at d0ce74166).
describe("canon reason policy derived views", () => {
  it("rotates on exactly the account-specific reasons", () => {
    expect([...ROTATE_WORTHY_REASONS].sort()).toEqual([
      "auth",
      "auth_permanent",
      "billing",
      "rate_limit",
    ]);
  });

  it("never benches a profile for provider-side or pre-flight reasons", () => {
    expect(reasonsPassing((reason) => !isBenchableFailureReason(reason))).toEqual([
      "context_too_small",
      "model_not_found",
      "overloaded",
      "timeout",
    ]);
  });

  it("sidelines a whole provider only for auth reasons", () => {
    expect(reasonsPassing(isPersistentProviderAuthReason)).toEqual(["auth", "auth_permanent"]);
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
    expect(reasonsPassing(shouldUseTransientCooldownProbeSlot)).toEqual([
      "overloaded",
      "rate_limit",
      "unknown",
    ]);
  });

  it("keeps every rotation-worthy reason benchable, so rotation can record why it moved", () => {
    for (const reason of ROTATE_WORTHY_REASONS) {
      expect(isBenchableFailureReason(reason), `rotation-worthy but not benchable: ${reason}`).toBe(
        true,
      );
    }
  });
});

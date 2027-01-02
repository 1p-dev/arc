import { describe, expect, it } from "vitest";
import {
  doesReasonStopWalk,
  type FailoverReason,
  isBenchableFailureReason,
  isOAuthRefreshRescueReason,
  isPersistentProviderAuthReason,
  REASON_POLICY,
  ROTATE_WORTHY_REASONS,
  rotatesWithoutBenching,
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
    expect([...ROTATE_WORTHY_REASONS].toSorted()).toEqual([
      "auth",
      "auth_permanent",
      "billing",
      // #732: the account's plan does not carry this model. Account-specific
      // by construction -- support is plan-gated and rolled out per account --
      // so the walk owes the tenant's other accounts a try.
      "model_unavailable_on_account",
      "rate_limit",
      // A vendor suspension is one account's: the next account may well serve.
      "suspended",
    ]);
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
      // model_unavailable_on_account: the credential is fine and the account's
      // OTHER models still work. Benching it would punish an account for a
      // plan boundary and poison the provider's whole family (#732).
      "model_unavailable_on_account",
      "no_usable_account",
      "overloaded",
      // own_fault: Arc's own code failed, so the account did nothing wrong.
      "own_fault",
      "timeout",
    ]);
  });

  it("stops the walk on exactly the reasons that are about this instance", () => {
    // All mean "no other model and no other account can serve either": a
    // drain (#542), a broken local configuration (#715) and a fault in Arc's own code. Everything else --
    // including `unknown` -- keeps walking, because the next provider may
    // answer. Widening this set is how a fix to #715 would break failover.
    expect(reasonsPassing(doesReasonStopWalk)).toEqual(["gateway_restarting", "invalid_config", "own_fault"]);
    expect(doesReasonStopWalk("unknown")).toBe(false);
    expect(doesReasonStopWalk(null)).toBe(false);
    expect(doesReasonStopWalk(undefined)).toBe(false);
  });

  it("sidelines a whole provider only for auth reasons", () => {
    // no_usable_account: the provider has no account that can serve, so its
    // other models are skipped for the walk exactly like an auth failure.
    // suspended: the same row as auth_permanent (6 Dec 2026); only its words differ.
    expect(reasonsPassing(isPersistentProviderAuthReason)).toEqual([
      "auth",
      "auth_permanent",
      "no_usable_account",
      "suspended",
    ]);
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

  // Until #732 every rotation-worthy reason was also benchable, and the
  // rotation decision was READ off the bench reason -- so a reason that moves
  // the work without blaming the account could not be expressed at all. It
  // exists now, and it is the only one: rotation still records why it moved
  // for everything that IS the account's fault.
  it("benches every rotation-worthy reason except the one that blames no account", () => {
    expect(reasonsPassing((reason) => ROTATE_WORTHY_REASONS.has(reason) && !isBenchableFailureReason(reason))).toEqual([
      "model_unavailable_on_account",
    ]);
  });

  it("names the rotate-without-benching set, which the account walk reads directly", () => {
    expect(reasonsPassing(rotatesWithoutBenching)).toEqual(["model_unavailable_on_account"]);
    expect(rotatesWithoutBenching(null)).toBe(false);
    expect(rotatesWithoutBenching(undefined)).toBe(false);
    // A benching rotation reason is NOT in this set: its rotation is already
    // carried by the bench reason, and double-counting it would change the
    // transient-throttle exception's answer.
    expect(rotatesWithoutBenching("rate_limit")).toBe(false);
  });

  it("keeps the plan-gated refusal out of the provider-wide skips and the probe sets", () => {
    // One model on one account. The provider's other models and the tenant's
    // other accounts are untouched, and there is nothing to probe for: the
    // plan does not change on a timer.
    expect(isPersistentProviderAuthReason("model_unavailable_on_account")).toBe(false);
    expect(shouldAllowCooldownProbeForReason("model_unavailable_on_account")).toBe(false);
    expect(doesReasonStopWalk("model_unavailable_on_account")).toBe(false);
    expect(isOAuthRefreshRescueReason("model_unavailable_on_account")).toBe(false);
  });
});

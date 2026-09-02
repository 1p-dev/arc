import { describe, expect, it } from "vitest";
import { FailoverError } from "../failover-error.js";
import { isCooldownWorthyRateLimit, resolveAuthProfileFailureReason } from "./failure-signal.js";

describe("isCooldownWorthyRateLimit", () => {
  it("counts a genuine rate limit (carries 'exceeded' / throughput specifics)", () => {
    expect(isCooldownWorthyRateLimit(new Error("Rate limit exceeded"))).toBe(true);
    expect(isCooldownWorthyRateLimit(new Error("429: 30000 tokens per minute exceeded"))).toBe(
      true,
    );
    expect(
      isCooldownWorthyRateLimit(
        new FailoverError("Rate limit reached for requests", { reason: "rate_limit" }),
      ),
    ).toBe(true);
  });

  it("does NOT count Anthropic's transient throttle (bare 'Rate limited')", () => {
    // The motivating case: a detail-less rate_limit_error that resolves on retry.
    // It classifies as rate_limit but is the provider's high-demand throttle, not
    // the caller's usage limit -- so it must never trip a cooldown.
    expect(isCooldownWorthyRateLimit(new Error("Rate limited"))).toBe(false);
    expect(isCooldownWorthyRateLimit(new Error("rate limit"))).toBe(false);
    expect(
      isCooldownWorthyRateLimit(
        new Error("The provider is temporarily limiting requests (not your usage limit)."),
      ),
    ).toBe(false);
  });

  it("does NOT count provider overload (529 / overloaded_error)", () => {
    expect(isCooldownWorthyRateLimit(new Error("Overloaded"))).toBe(false);
    expect(isCooldownWorthyRateLimit({ status: 529, message: "Overloaded" })).toBe(false);
    expect(isCooldownWorthyRateLimit(new FailoverError("busy", { reason: "overloaded" }))).toBe(
      false,
    );
  });

  it("does NOT count non-rate-limit failures (billing / timeout / auth)", () => {
    expect(isCooldownWorthyRateLimit(new Error("insufficient credits"))).toBe(false);
    expect(isCooldownWorthyRateLimit(new Error("request timed out"))).toBe(false);
    expect(isCooldownWorthyRateLimit(new Error("invalid api key"))).toBe(false);
    expect(isCooldownWorthyRateLimit(undefined)).toBe(false);
  });
});

describe("resolveAuthProfileFailureReason", () => {
  it("does NOT bench the profile for transient, provider-side signals", () => {
    // Overloaded (529) is provider-wide capacity, not the account's fault. Timeout
    // and context_too_small are transport/pre-flight, not auth health.
    expect(resolveAuthProfileFailureReason("overloaded")).toBeNull();
    expect(resolveAuthProfileFailureReason("overloaded", "Overloaded")).toBeNull();
    expect(resolveAuthProfileFailureReason("timeout")).toBeNull();
    expect(resolveAuthProfileFailureReason("context_too_small")).toBeNull();
    expect(resolveAuthProfileFailureReason(null)).toBeNull();
  });

  it("does NOT bench the profile for model_not_found (model-scoped)", () => {
    // Unknown model id, or a model the account/region cannot serve (xAI's 403
    // region gate): the credential is fine and the provider's other models
    // still work -- benching would poison same-provider fallback candidates.
    expect(resolveAuthProfileFailureReason("model_not_found")).toBeNull();
    expect(
      resolveAuthProfileFailureReason(
        "model_not_found",
        "The model grok-4.5 is not available in your region.",
      ),
    ).toBeNull();
  });

  it("does NOT bench the profile on a TRANSIENT rate-limit throttle", () => {
    // Classifies as rate_limit, but the bare "Rate limited" / "(not your usage
    // limit)" throttle is the provider's high-demand backoff, not the caller's
    // ceiling -- so it must not bench the account.
    expect(resolveAuthProfileFailureReason("rate_limit", "Rate limited")).toBeNull();
    expect(resolveAuthProfileFailureReason("rate_limit", "rate limit")).toBeNull();
    expect(
      resolveAuthProfileFailureReason(
        "rate_limit",
        "The provider is temporarily limiting requests (not your usage limit).",
      ),
    ).toBeNull();
  });

  it("DOES bench the profile on a GENUINE usage/rate ceiling", () => {
    // A real account limit (carries an "exceeded"/"reached"/throughput hallmark).
    expect(resolveAuthProfileFailureReason("rate_limit", "Rate limit reached for requests")).toBe(
      "rate_limit",
    );
    expect(
      resolveAuthProfileFailureReason("rate_limit", "429: 30000 tokens per minute exceeded"),
    ).toBe("rate_limit");
    // No message -> can't prove it's a transient throttle -> treat as a real limit.
    expect(resolveAuthProfileFailureReason("rate_limit")).toBe("rate_limit");
  });

  it("DOES bench the profile on account-specific auth/billing failures", () => {
    expect(resolveAuthProfileFailureReason("auth")).toBe("auth");
    expect(resolveAuthProfileFailureReason("billing")).toBe("billing");
    expect(resolveAuthProfileFailureReason("auth_permanent")).toBe("auth_permanent");
  });
});

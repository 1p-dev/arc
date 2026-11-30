import { describe, expect, it } from "vitest";
import { billingPhraseOfRow, phraseCanBill } from "./billing-phrase.js";
import {
  normalizeOwnerBillingModelId,
  OWNER_BILLING_BY_OPERATOR,
  ownerBillingClearsBillingHold,
  ownerBillingSetByWords,
  ownerBillingToAccountKind,
  ownerBillingToPhrase,
  ownerBillingZeroesCost,
  parseOwnerBillingEntry,
  parseOwnerBillingSetting,
  resolveOwnerBilling,
} from "./owner-billing.js";

const AT = "2026-11-30T08:00:00.000Z";

describe("canon owner-billing", () => {
  it("resolves model override before connection default, else not_set", () => {
    const setting = {
      default: { mode: "flat_rate" as const, by: OWNER_BILLING_BY_OPERATOR, at: AT },
      models: {
        "claude-opus-4-6": { mode: "pay_per_use" as const, by: OWNER_BILLING_BY_OPERATOR, at: AT },
      },
    };
    expect(resolveOwnerBilling(undefined)).toEqual({ mode: "not_set", source: "not_set" });
    expect(resolveOwnerBilling(setting)).toMatchObject({ mode: "flat_rate", source: "connection" });
    expect(resolveOwnerBilling(setting, "claude-sonnet-4-6")).toMatchObject({
      mode: "flat_rate",
      source: "connection",
    });
    expect(resolveOwnerBilling(setting, "claude-opus-4-6")).toMatchObject({
      mode: "pay_per_use",
      source: "model",
    });
    expect(resolveOwnerBilling(setting, "CLAUDE-OPUS-4-6")).toMatchObject({
      mode: "pay_per_use",
      source: "model",
    });
  });

  it("maps modes to canonical phrases, account kinds, billing holds and cost zeroing (D-1130)", () => {
    expect(ownerBillingToPhrase("flat_rate")).toBe("in_your_plan");
    expect(ownerBillingToPhrase("free")).toBe("free");
    expect(ownerBillingToPhrase("pay_per_use")).toBe("pay_per_use");
    expect(ownerBillingToPhrase("not_set")).toBe("pay_per_use");
    expect(ownerBillingToPhrase("not_set", { keyless: true })).toBe("free");

    expect(phraseCanBill(ownerBillingToPhrase("not_set"))).toBe(true);
    expect(phraseCanBill(ownerBillingToPhrase("pay_per_use"))).toBe(true);
    expect(phraseCanBill(ownerBillingToPhrase("flat_rate"))).toBe(false);
    expect(phraseCanBill(ownerBillingToPhrase("free"))).toBe(false);

    expect(ownerBillingClearsBillingHold("not_set")).toBe(false);
    expect(ownerBillingClearsBillingHold("pay_per_use")).toBe(false);
    expect(ownerBillingClearsBillingHold("flat_rate")).toBe(true);
    expect(ownerBillingClearsBillingHold("free")).toBe(true);

    expect(ownerBillingZeroesCost("not_set")).toBe(false);
    expect(ownerBillingZeroesCost("pay_per_use")).toBe(false);
    expect(ownerBillingZeroesCost("flat_rate")).toBe(true);
    expect(ownerBillingZeroesCost("free")).toBe(true);

    expect(ownerBillingToAccountKind("flat_rate", "api")).toBe("subscription");
    expect(ownerBillingToAccountKind("pay_per_use", "subscription")).toBe("api");
    expect(ownerBillingToAccountKind("free", "api")).toBeUndefined();
    expect(ownerBillingToAccountKind("not_set", "api")).toBe("api");
  });

  it("integrates with billingPhraseOfRow so explicit ownerBilling overrides accountKind and keyless", () => {
    expect(billingPhraseOfRow({ accountKind: "api", ownerBilling: "flat_rate" })).toBe("in_your_plan");
    expect(billingPhraseOfRow({ accountKind: "api", ownerBilling: "free" })).toBe("free");
    expect(billingPhraseOfRow({ accountKind: undefined, keyless: true, ownerBilling: "pay_per_use" })).toBe(
      "pay_per_use",
    );
    expect(billingPhraseOfRow({ accountKind: "api" })).toBe("pay_per_use");
  });

  it("tells an operator-set entry from an agent-confirmed one, keeping who confirmed it and why", () => {
    expect(parseOwnerBillingEntry({ mode: "free", by: "operator", at: AT, session: "s", reason: "r" })).toEqual({
      mode: "free",
      by: "operator",
      at: AT,
    });
    const agent = parseOwnerBillingEntry({
      mode: "flat_rate",
      by: "agent",
      at: AT,
      session: " agent:main:main ",
      reason: "runs on subscriptions",
    });
    expect(agent).toEqual({
      mode: "flat_rate",
      by: "agent",
      at: AT,
      session: "agent:main:main",
      reason: "runs on subscriptions",
    });
    expect(ownerBillingSetByWords({ by: "agent" })).toBe("an agent, confirmed");
    expect(ownerBillingSetByWords({ by: "operator" })).toBe("you");
    // A reason too long is dropped; the entry stands on its session.
    expect(
      parseOwnerBillingEntry({ mode: "free", by: "agent", at: AT, session: "s", reason: "x".repeat(501) }),
    ).toEqual({ mode: "free", by: "agent", at: AT, session: "s" });
  });

  it("keeps the operator's Allow on an agent's entry, and says so", () => {
    const allowed = parseOwnerBillingEntry({
      mode: "flat_rate",
      by: "agent",
      at: AT,
      session: "agent:main:main",
      allowedBy: "operator",
    });
    expect(allowed).toEqual({
      mode: "flat_rate",
      by: "agent",
      at: AT,
      session: "agent:main:main",
      allowedBy: "operator",
    });
    expect(ownerBillingSetByWords({ by: "agent", allowedBy: "operator" })).toBe("an agent, allowed by you");
    // Anything else in allowedBy is dropped, never taken as the operator's.
    expect(parseOwnerBillingEntry({ mode: "free", by: "agent", at: AT, session: "s", allowedBy: "agent" })).toEqual({
      mode: "free",
      by: "agent",
      at: AT,
      session: "s",
    });
  });

  it("keeps an agent's clear trace beside an unset default only", () => {
    const cleared = { by: "agent", at: AT, session: "agent:main:main", reason: "back to per use" };
    expect(parseOwnerBillingSetting({ cleared })).toEqual({ cleared });
    expect(parseOwnerBillingSetting({ default: { mode: "free", by: "operator", at: AT }, cleared })).toEqual({
      default: { mode: "free", by: "operator", at: AT },
    });
    expect(parseOwnerBillingSetting({ cleared: { by: "operator", at: AT, session: "s" } })).toBeUndefined();
    expect(parseOwnerBillingSetting({ cleared: { by: "agent", at: AT } })).toBeUndefined();
  });

  it("rejects malformed entries, control characters, and prototype pollution keys", () => {
    // An agent's entry is only good with the session that confirmed it.
    expect(parseOwnerBillingEntry({ mode: "flat_rate", by: "agent", at: AT })).toBeUndefined();
    expect(parseOwnerBillingEntry({ mode: "flat_rate", by: "agent", at: AT, session: "  " })).toBeUndefined();
    expect(parseOwnerBillingEntry({ mode: "flat_rate", by: "agent", at: AT, session: "a\u0007b" })).toBeUndefined();
    expect(parseOwnerBillingEntry({ mode: "flat_rate", by: "someone", at: AT, session: "s" })).toBeUndefined();
    expect(parseOwnerBillingEntry({ mode: "included", by: "operator", at: AT })).toBeUndefined();
    expect(parseOwnerBillingEntry({ mode: "flat_rate", by: "operator", at: "not-a-date" })).toBeUndefined();

    expect(normalizeOwnerBillingModelId("")).toBeUndefined();
    expect(normalizeOwnerBillingModelId("   ")).toBeUndefined();
    expect(normalizeOwnerBillingModelId("__proto__")).toBeUndefined();
    expect(normalizeOwnerBillingModelId("constructor")).toBeUndefined();
    expect(normalizeOwnerBillingModelId("prototype")).toBeUndefined();
    expect(normalizeOwnerBillingModelId("bad\nmodel")).toBeUndefined();
    expect(normalizeOwnerBillingModelId("x".repeat(257))).toBeUndefined();
    expect(normalizeOwnerBillingModelId("  claude-sonnet-4-6  ")).toBe("claude-sonnet-4-6");

    const parsed = parseOwnerBillingSetting({
      default: { mode: "flat_rate", by: "operator", at: AT },
      models: {
        ["__proto__"]: { mode: "free", by: "operator", at: AT },
        constructor: { mode: "free", by: "operator", at: AT },
        "bad-entry": { mode: "free", by: "agent", at: AT },
        "good-model": { mode: "free", by: "operator", at: AT },
      },
    });
    expect(parsed).toEqual({
      default: { mode: "flat_rate", by: "operator", at: AT },
      models: {
        "good-model": { mode: "free", by: "operator", at: AT },
      },
    });
  });
});

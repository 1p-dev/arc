import { describe, expect, it } from "vitest";
import { billingPhraseFromWire } from "@/lib/billingPhrase";

/**
 * The runtime sends the canon's billing ids (`pay_per_use`), and the UI's are the same ids, so a phrase is read as it
 * comes, with no table between them. What the reader must never do is take a phrase it does not know for one, so an
 * unknown phrase draws no chip rather than a wrong one; the runtime's `canon/billing-phrase.ui-parity.test.ts` keeps
 * the two sets equal.
 */
describe("billing phrases as the runtime sends them", () => {
  it("are the UI's own ids", () => {
    expect(billingPhraseFromWire("pay_per_use")).toBe("pay_per_use");
    expect(billingPhraseFromWire("in_your_plan")).toBe("in_your_plan");
    expect(billingPhraseFromWire("plan_can_cost_extra")).toBe("plan_can_cost_extra");
  });

  it("reads nothing from a phrase it does not know, from an object's own keys, or from none", () => {
    expect(billingPhraseFromWire(undefined)).toBeUndefined();
    expect(billingPhraseFromWire("toString")).toBeUndefined();
    expect(billingPhraseFromWire("per_use")).toBeUndefined();
    expect(billingPhraseFromWire(3)).toBeUndefined();
  });
});

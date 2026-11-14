import { describe, expect, it } from "vitest";
import { billingPhraseFromWire } from "@/lib/billingPhrase";

/**
 * The runtime sends the canon's billing ids (`pay_per_use`); the UI's copy spells them differently (`per_use`). Every
 * page reads a phrase through `billingPhraseFromWire`, whose table the runtime's
 * `canon/billing-phrase.ui-parity.test.ts` pins to the canon. What it must never do is read a phrase it does not know
 * as one, so an unknown phrase draws no chip rather than a wrong one.
 */
describe("billing phrases as the runtime sends them", () => {
  it("reads the canon's ids into the UI's", () => {
    expect(billingPhraseFromWire("pay_per_use")).toBe("per_use");
    expect(billingPhraseFromWire("in_your_plan")).toBe("in_plan");
    expect(billingPhraseFromWire("plan_can_cost_extra")).toBe("plan_extra");
  });

  it("reads nothing from a phrase it does not know, from an object's own keys, or from none", () => {
    expect(billingPhraseFromWire(undefined)).toBeUndefined();
    expect(billingPhraseFromWire("toString")).toBeUndefined();
    expect(billingPhraseFromWire("per_use")).toBeUndefined();
  });
});

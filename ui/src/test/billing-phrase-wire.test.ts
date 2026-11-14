import { describe, expect, it } from "vitest";
import { BILLING_LABELS, BILLING_PHRASE_FROM_WIRE, billingCanCost, billingPhraseFromWire } from "@/lib/billingPhrase";

/**
 * The runtime's canon owns the five billing phrases (runtime/src/canon/billing-phrase.ts) and sends its own ids on
 * every row (`pay_per_use`); the UI's copy was given shorter ids before the canon existed (`per_use`). A kind's page
 * reads a row's phrase through one table, so a canon phrase the table missed would draw no chip and, worse, never ask
 * before a row that bills is used automatically. The canon file is loaded through import.meta.glob, as
 * known-ui-routes.test.tsx loads the runtime's, so the UI's type-check never follows it.
 */

type Canon = {
  BILLING_PHRASES: readonly string[];
  BILLING_PHRASE_LABELS: Record<string, string>;
  phraseCanBill: (phrase: string) => boolean;
};

const CANON = Object.values(
  import.meta.glob<Canon>("../../../runtime/src/canon/billing-phrase.ts", { eager: true }),
)[0] as Canon;

describe("billing phrases as the runtime sends them", () => {
  it("map every canon phrase, and only those, to the UI's, with the same words and the same answer to whether it can bill", () => {
    expect(Object.keys(BILLING_PHRASE_FROM_WIRE).toSorted()).toEqual([...CANON.BILLING_PHRASES].toSorted());
    for (const phrase of CANON.BILLING_PHRASES) {
      const ui = billingPhraseFromWire(phrase);
      expect(ui, phrase).toBeDefined();
      expect(BILLING_LABELS[ui!], phrase).toBe(CANON.BILLING_PHRASE_LABELS[phrase]);
      expect(billingCanCost(ui), phrase).toBe(CANON.phraseCanBill(phrase));
    }
  });

  it("reads nothing from a phrase it does not know, or from none", () => {
    expect(billingPhraseFromWire(undefined)).toBeUndefined();
    expect(billingPhraseFromWire("toString")).toBeUndefined();
    expect(billingPhraseFromWire("per_use")).toBeUndefined();
  });
});

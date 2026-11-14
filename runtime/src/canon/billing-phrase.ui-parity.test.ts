// The five billing phrases have a copy in the UI (ui/src/lib/billingPhrase.ts)
// whose ids were set before this canon file, and every page reads the wire's ids
// into them through one table there (BILLING_PHRASE_FROM_WIRE): the Providers
// page's Used for panel and every kind's list. A phrase added or renamed here
// without the table would drop every row that carries it from the Used for
// panel, and draw a kind's row with no phrase, so it never asks before it bills.
// The UI module imports nothing, and is loaded by a computed path so the
// runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BILLING_PHRASE_LABELS, BILLING_PHRASES, phraseCanBill } from "./billing-phrase.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiSrc = path.resolve(here, "..", "..", "..", "ui", "src");

type UiWords = {
  BILLING_LABELS: Record<string, string>;
  BILLING_PHRASE_FROM_WIRE: Record<string, string>;
  billingCanCost: (phrase: string) => boolean;
  billingPhraseFromWire: (phrase: string | undefined) => string | undefined;
};

describe("billing phrases, runtime and UI", () => {
  it("map every canon phrase to the UI's, with the same words and the same answer to whether it can bill", async () => {
    const words = (await import(/* @vite-ignore */ path.join(uiSrc, "lib", "billingPhrase.ts"))) as UiWords;
    expect(Object.keys(words.BILLING_PHRASE_FROM_WIRE).toSorted()).toEqual([...BILLING_PHRASES].toSorted());
    for (const phrase of BILLING_PHRASES) {
      const ui = words.billingPhraseFromWire(phrase) ?? "";
      expect(words.BILLING_LABELS[ui], phrase).toBe(BILLING_PHRASE_LABELS[phrase]);
      expect(words.billingCanCost(ui), phrase).toBe(phraseCanBill(phrase));
    }
  });
});

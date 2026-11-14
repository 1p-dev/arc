// The five billing phrases have a copy in the UI (ui/src/lib/billingPhrase.ts),
// with the canon's ids, so a phrase the wire carries is the phrase every page
// draws, with no table between them. A phrase added or renamed here without the
// UI's copy would leave every row that carries it with no words and no ask. The
// UI module imports nothing and is loaded by a computed path so the runtime's
// type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BILLING_PHRASE_LABELS, BILLING_PHRASES, phraseCanBill } from "./billing-phrase.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "billingPhrase.ts");

type UiWords = {
  BILLING_PHRASES: readonly string[];
  BILLING_LABELS: Record<string, string>;
  billingCanCost: (phrase: string) => boolean;
  billingPhraseFromWire: (value: unknown) => string | undefined;
};

describe("billing phrases, runtime and UI", () => {
  it("are one set of ids, in one order, with the same words and the same answer to whether each can bill", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiWords;
    expect([...ui.BILLING_PHRASES]).toEqual([...BILLING_PHRASES]);
    for (const phrase of BILLING_PHRASES) {
      expect(ui.BILLING_LABELS[phrase], phrase).toBe(BILLING_PHRASE_LABELS[phrase]);
      expect(ui.billingCanCost(phrase), phrase).toBe(phraseCanBill(phrase));
      expect(ui.billingPhraseFromWire(phrase), phrase).toBe(phrase);
    }
    expect(ui.billingPhraseFromWire("per_use")).toBeUndefined();
  });
});

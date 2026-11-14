// The five billing phrases have a copy in the UI (ui/src/lib/billingPhrase.ts)
// whose ids were set before this canon file, and the Providers page reads the
// wire's ids into them through one table (ui/src/gateway/accountUsedFor.ts). A
// phrase added or renamed here without the table would drop every row that
// carries it from the Used for panel. Both UI modules import no value the
// runtime cannot load, and are loaded by a computed path so the runtime's
// type-check never follows them out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BILLING_PHRASE_LABELS, BILLING_PHRASES, phraseCanBill } from "./billing-phrase.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiSrc = path.resolve(here, "..", "..", "..", "ui", "src");

type UiWords = {
  BILLING_LABELS: Record<string, string>;
  billingCanCost: (phrase: string) => boolean;
};
type UiWire = { BILLING_PHRASE_FROM_WIRE: Record<string, string> };

describe("billing phrases, runtime and UI", () => {
  it("map every canon phrase to the UI's, with the same words and the same answer to whether it can bill", async () => {
    const words = (await import(/* @vite-ignore */ path.join(uiSrc, "lib", "billingPhrase.ts"))) as UiWords;
    const wire = (await import(/* @vite-ignore */ path.join(uiSrc, "gateway", "accountUsedFor.ts"))) as UiWire;
    expect(Object.keys(wire.BILLING_PHRASE_FROM_WIRE).toSorted()).toEqual([...BILLING_PHRASES].toSorted());
    for (const phrase of BILLING_PHRASES) {
      const ui = wire.BILLING_PHRASE_FROM_WIRE[phrase];
      expect(words.BILLING_LABELS[ui], phrase).toBe(BILLING_PHRASE_LABELS[phrase]);
      expect(words.billingCanCost(ui), phrase).toBe(phraseCanBill(phrase));
    }
  });
});

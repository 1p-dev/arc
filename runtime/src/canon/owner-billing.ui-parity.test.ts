// The owner-billing vocabulary and labels have two copies with no import path between them:
// the canon owner here and the UI's in ui/src/lib/ownerBilling.ts. Loaded by computed path
// so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OWNER_BILLING_BY_OPERATOR,
  OWNER_BILLING_MODE_DESCRIPTIONS,
  OWNER_BILLING_MODE_LABELS,
  OWNER_BILLING_MODES,
} from "./owner-billing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "ownerBilling.ts");

type UiOwnerBilling = {
  OWNER_BILLING_MODES: readonly string[];
  OWNER_BILLING_BY_OPERATOR: string;
  OWNER_BILLING_MODE_LABELS: Record<string, string>;
  OWNER_BILLING_MODE_DESCRIPTIONS: Record<string, string>;
};

describe("owner-billing canon matches the UI copy", () => {
  it("keeps modes, operator mark, labels and descriptions in lockstep", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiOwnerBilling;
    expect([...ui.OWNER_BILLING_MODES]).toEqual([...OWNER_BILLING_MODES]);
    expect(ui.OWNER_BILLING_BY_OPERATOR).toBe(OWNER_BILLING_BY_OPERATOR);
    expect(ui.OWNER_BILLING_MODE_LABELS).toEqual(OWNER_BILLING_MODE_LABELS);
    expect(ui.OWNER_BILLING_MODE_DESCRIPTIONS).toEqual(OWNER_BILLING_MODE_DESCRIPTIONS);
  });
});

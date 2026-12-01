// The owner-billing vocabulary and labels have two copies with no import path between them:
// the canon owner here and the UI's in ui/src/lib/ownerBilling.ts. Loaded by computed path
// so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OWNER_BILLING_BY_AGENT,
  OWNER_BILLING_BY_OPERATOR,
  OWNER_BILLING_MAX_REASON_LENGTH,
  OWNER_BILLING_MAX_SESSION_LENGTH,
  OWNER_BILLING_MODE_DESCRIPTIONS,
  OWNER_BILLING_MODE_LABELS,
  OWNER_BILLING_MODES,
  ownerBillingSetByWords,
  parseOwnerBillingEntry,
  parseOwnerBillingSetting,
} from "./owner-billing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "ownerBilling.ts");

type UiOwnerBilling = {
  OWNER_BILLING_MODES: readonly string[];
  OWNER_BILLING_BY_OPERATOR: string;
  OWNER_BILLING_BY_AGENT: string;
  OWNER_BILLING_MAX_SESSION_LENGTH: number;
  OWNER_BILLING_MAX_REASON_LENGTH: number;
  ownerBillingSetByWords: (entry: { by: string }) => string;
  parseOwnerBillingView: (
    raw: unknown,
  ) =>
    | { default?: Record<string, unknown>; models: Record<string, unknown>; cleared?: Record<string, unknown> }
    | undefined;
  OWNER_BILLING_MODE_LABELS: Record<string, string>;
  OWNER_BILLING_MODE_DESCRIPTIONS: Record<string, string>;
};

describe("owner-billing canon matches the UI copy", () => {
  it("keeps modes, operator mark, labels and descriptions in lockstep", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiOwnerBilling;
    expect([...ui.OWNER_BILLING_MODES]).toEqual([...OWNER_BILLING_MODES]);
    expect(ui.OWNER_BILLING_BY_OPERATOR).toBe(OWNER_BILLING_BY_OPERATOR);
    expect(ui.OWNER_BILLING_BY_AGENT).toBe(OWNER_BILLING_BY_AGENT);
    expect(ui.OWNER_BILLING_MAX_SESSION_LENGTH).toBe(OWNER_BILLING_MAX_SESSION_LENGTH);
    expect(ui.OWNER_BILLING_MAX_REASON_LENGTH).toBe(OWNER_BILLING_MAX_REASON_LENGTH);
    expect(ui.OWNER_BILLING_MODE_LABELS).toEqual(OWNER_BILLING_MODE_LABELS);
    expect(ui.OWNER_BILLING_MODE_DESCRIPTIONS).toEqual(OWNER_BILLING_MODE_DESCRIPTIONS);
  });

  it("reads an agent-confirmed entry as the canon does, and says who set it the same way", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiOwnerBilling;
    const AT = "2026-11-30T21:00:00.000Z";
    const cases: unknown[] = [
      { mode: "flat_rate", by: "operator", at: AT },
      { mode: "flat_rate", by: "agent", at: AT, session: "agent:main:main", reason: "runs on subscriptions" },
      { mode: "flat_rate", by: "agent", at: AT, session: "agent:main:main" },
      { mode: "flat_rate", by: "agent", at: AT },
      { mode: "flat_rate", by: "agent", at: AT, session: "a\nb" },
      { mode: "free", by: "someone", at: AT, session: "x" },
      { mode: "free", by: "agent", at: AT, session: "x".repeat(OWNER_BILLING_MAX_SESSION_LENGTH + 1) },
      { mode: "flat_rate", by: "agent", at: AT, session: "s", allowedBy: "operator" },
      { mode: "flat_rate", by: "agent", at: AT, session: "s", allowedBy: "someone" },
    ];
    for (const raw of cases) {
      const canon = parseOwnerBillingEntry(raw);
      const view = ui.parseOwnerBillingView({ configurable: true, default: raw, models: { "gpt-x": raw } });
      expect(view?.default).toEqual(canon);
      // A per-model entry reads the same way as the connection's.
      expect(view?.models["gpt-x"]).toEqual(canon);
      if (canon) {
        expect(ui.ownerBillingSetByWords(canon)).toBe(ownerBillingSetByWords(canon));
      }
    }
  });

  it("reads an agent's clear trace as the canon does", async () => {
    const ui = (await import(/* @vite-ignore */ uiModule)) as UiOwnerBilling;
    const AT = "2026-11-30T21:00:00.000Z";
    for (const cleared of [
      { by: "agent", at: AT, session: "agent:main:main", reason: "per use again" },
      { by: "agent", at: AT, session: "s" },
      { by: "operator", at: AT, session: "s" },
      { by: "agent", at: AT },
    ]) {
      const canon = parseOwnerBillingSetting({ cleared })?.cleared;
      expect(ui.parseOwnerBillingView({ configurable: true, models: {}, cleared })?.cleared).toEqual(canon);
    }
  });
});

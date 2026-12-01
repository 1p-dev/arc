import { describe, expect, it } from "vitest";
import { normalizeAccountBilling, sessionSettingsFromActivity } from "@/hooks/useChatSync";
import { servedAccountBilling } from "@/lib/billingPhrase";

// T-cbf778d4a8f4: chat.activity says how the chat's own accounts bill, per provider, and the chip's note reads the row
// for the provider of the model it shows.

describe("normalizeAccountBilling", () => {
  it("keeps well-formed rows in order and drops the rest", () => {
    expect(
      normalizeAccountBilling([
        { provider: "xai", billing: "pay_per_use" },
        { provider: "", billing: "pay_per_use" },
        { provider: "anthropic" },
        null,
        "xai",
        { provider: "anthropic", billing: "in_your_plan" },
      ]),
    ).toEqual([
      { provider: "xai", billing: "pay_per_use" },
      { provider: "anthropic", billing: "in_your_plan" },
    ]);
    for (const none of [undefined, null, {}, "rows", []]) {
      expect(normalizeAccountBilling(none)).toEqual([]);
    }
  });

  it("is read with the rest of the chat's settings", () => {
    expect(sessionSettingsFromActivity({ accountBilling: [{ provider: "xai", billing: "pay_per_use" }] }).accountBilling)
      .toEqual([{ provider: "xai", billing: "pay_per_use" }]);
    expect(sessionSettingsFromActivity({}).accountBilling).toEqual([]);
  });
});

describe("servedAccountBilling", () => {
  const rows = [
    { provider: "xai", billing: "pay_per_use" },
    { provider: "anthropic", billing: "in_your_plan" },
    { provider: "xai", billing: "in_your_plan" },
  ];

  it("answers for the model's provider only, the first row first, ids matched loosely", () => {
    expect(servedAccountBilling("xai", rows)).toBe("pay_per_use");
    expect(servedAccountBilling(" XAI ", rows)).toBe("pay_per_use");
    expect(servedAccountBilling("anthropic", rows)).toBe("in_your_plan");
    expect(servedAccountBilling("openai", rows)).toBeUndefined();
    expect(servedAccountBilling(null, rows)).toBeUndefined();
    expect(servedAccountBilling("xai", undefined)).toBeUndefined();
  });
});

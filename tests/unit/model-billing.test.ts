import { describe, expect, it } from "vitest";
import { isSubscriptionServed } from "../../easyclaw/src/agents/tools/model-billing.js";

describe("model billing provider aliases", () => {
  it.each(["kimi", "kimi-code", "kimi-coding"])(
    "classifies %s as Kimi Code subscription routing",
    (provider) => {
      expect(isSubscriptionServed(provider)).toBe(true);
    },
  );

  it("keeps Kimi API pay as you go", () => {
    expect(isSubscriptionServed("moonshot")).toBe(false);
  });
});

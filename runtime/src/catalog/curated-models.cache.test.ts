import { describe, expect, it } from "vitest";
import { CURATED, curatedModelParams } from "./curated-models.js";

describe("curated model cache params", () => {
  it("stores Anthropic's native one-hour cache control on every curated row", () => {
    expect(CURATED.anthropic.length).toBeGreaterThan(0);
    for (const model of CURATED.anthropic) {
      expect(model.params?.cache_control, model.id).toEqual({
        type: "ephemeral",
        ttl: "1h",
      });
      expect(model.cost?.cacheWrite, model.id).toBe(model.cost!.input * 2);
    }
  });

  it("leaves uncurated Anthropic models on the provider default", () => {
    expect(curatedModelParams("anthropic", "claude-unknown")).toBeUndefined();
  });

  it("resolves params for dated snapshots from the canonical row", () => {
    expect(curatedModelParams("anthropic", "claude-opus-4-8-20260701")).toEqual({
      cache_control: { type: "ephemeral", ttl: "1h" },
    });
  });
});

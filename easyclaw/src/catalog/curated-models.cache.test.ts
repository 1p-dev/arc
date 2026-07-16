import { describe, expect, it } from "vitest";
import { CURATED, curatedModelParams } from "./curated-models.js";

describe("curated model cache params", () => {
  it("stores Anthropic's native one-hour cache control on every Opus row", () => {
    const opusRows = CURATED.anthropic.filter((model) => model.id.includes("-opus-"));

    expect(opusRows.length).toBeGreaterThan(0);
    for (const model of opusRows) {
      expect(model.params?.cache_control, model.id).toEqual({
        type: "ephemeral",
        ttl: "1h",
      });
      expect(model.cost?.cacheWrite, model.id).toBe(10);
    }
  });

  it("leaves non-Opus Anthropic models on the provider default", () => {
    expect(curatedModelParams("anthropic", "claude-sonnet-5")).toBeUndefined();
  });

  it("resolves params for dated snapshots from the canonical row", () => {
    expect(curatedModelParams("anthropic", "claude-opus-4-8-20260701")).toEqual({
      cache_control: { type: "ephemeral", ttl: "1h" },
    });
  });
});

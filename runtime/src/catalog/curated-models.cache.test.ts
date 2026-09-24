import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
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
    expect(curatedModelParams("anthropic", "not-a-curated-model")).toBeUndefined();
  });

  it("resolves params for dated snapshots from the canonical row", () => {
    const row = realCatalogue.where("a row with provider params", (candidate) => candidate.params !== undefined);
    expect(curatedModelParams(row.provider, `${row.id}-20991231`)).toEqual(row.row.params);
  });
});

import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { buildMistralCatalogModels, mistralDefaultModelRef } from "./model-definitions.js";

// The catalogue is Mistral's only model source: these pin that the extension
// projects exactly the catalogue's dispatchable rows, reads them when called,
// and names no model of its own. No id is written here; the rows come from the
// catalogue by role.
describe("mistral model definitions", () => {
  it("projects every dispatchable catalogue row, complete enough for pi to dispatch", () => {
    const models = buildMistralCatalogModels();
    const dispatchable = curatedRowsForProvider("mistral").filter((row) => row.api && row.cost);
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((model) => model.id)).toEqual(dispatchable.map((row) => row.id));
    for (const model of models) {
      expect(model.api, model.id).toBe("openai-completions");
      expect(model.cost, model.id).toEqual({
        input: expect.any(Number),
        output: expect.any(Number),
        cacheRead: expect.any(Number),
        cacheWrite: expect.any(Number),
      });
      // Mistral bounds prompt plus max_tokens by the window, so the output
      // budget must sit below it.
      expect(model.maxTokens, model.id).toBeLessThan(model.contextWindow);
    }
  });

  it("defaults to the catalogue's recommended row", () => {
    const recommended = realCatalogue.recommended("mistral");
    expect(mistralDefaultModelRef()).toBe(recommended.ref);
  });

  it("reads the catalogue in hand, and names no model when it has no Mistral row", () => {
    // The fixture catalogue carries no Mistral file: a value captured at import
    // or a hard-coded fallback would still answer here.
    const restore = installFixtureCatalogue();
    try {
      expect(buildMistralCatalogModels()).toEqual([]);
      expect(mistralDefaultModelRef()).toBeUndefined();
    } finally {
      restore();
    }
  });
});

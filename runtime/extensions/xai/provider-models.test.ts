import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { buildXaiCatalogModels, resolveXaiCatalogEntry, xaiDefaultModelRef } from "./model-definitions.js";
import { resolveXaiCatalogueModel } from "./provider-models.js";

// The catalogue is xAI's only model source; every row here is found by what it is.
const recommended = realCatalogue.recommended("xai");

function resolveOnEmptyRegistry(modelId: string) {
  return resolveXaiCatalogueModel({
    providerId: "xai",
    ctx: {
      provider: "xai",
      modelId,
      modelRegistry: { find: () => null } as never,
      providerConfig: {
        api: "openai-completions",
        baseUrl: "https://api.x.ai/v1",
      },
    },
  });
}

describe("xai provider models", () => {
  it("sets up the catalogue's dispatchable xAI rows, leaving the API to the provider", () => {
    const dispatchable = realCatalogue
      .all()
      .filter((model) => model.provider === "xai" && model.row.api !== undefined)
      .map((model) => model.id);
    const models = buildXaiCatalogModels();
    expect(models.map((model) => model.id)).toEqual(dispatchable);
    expect(models.every((model) => model.api === undefined)).toBe(true);
    expect(models.find((model) => model.id === recommended.id)).toMatchObject({
      recommended: true,
      contextWindow: recommended.row.contextWindow,
      maxTokens: recommended.row.maxTokens,
      cost: recommended.row.cost,
    });
  });

  it("defaults to the recommended row", () => {
    expect(xaiDefaultModelRef()).toBe(recommended.ref);
  });

  it("resolves a row by its id, in any case", () => {
    // Other ids resolve through the same catalogue read (curatedCanonicalModelId),
    // tested with the naming readers; xAI's rows list none today.
    expect(resolveXaiCatalogEntry(recommended.id)?.id).toBe(recommended.id);
    expect(resolveXaiCatalogEntry(` ${recommended.id.toUpperCase()} `)?.id).toBe(recommended.id);
  });

  it("resolves no id the catalogue does not name as a row", () => {
    expect(resolveXaiCatalogEntry(realCatalogue.superseded("xai").id)).toBeUndefined();
    expect(resolveXaiCatalogEntry("not-an-xai-model")).toBeUndefined();
  });

  it("builds a runtime model for a catalogue row the registry does not hold, on the configured endpoint", () => {
    expect(resolveOnEmptyRegistry(recommended.id)).toMatchObject({
      provider: "xai",
      id: recommended.id,
      api: "openai-completions",
      baseUrl: "https://api.x.ai/v1",
      reasoning: recommended.row.reasoning,
      contextWindow: recommended.row.contextWindow,
      maxTokens: recommended.row.maxTokens,
    });
  });

  it("builds nothing for an id that is not a catalogue row", () => {
    expect(resolveOnEmptyRegistry(realCatalogue.superseded("xai").id)).toBeUndefined();
    expect(resolveOnEmptyRegistry("not-an-xai-model")).toBeUndefined();
  });
});

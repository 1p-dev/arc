import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { normalizeMistralModel } from "./embeddings-mistral.js";

// The Mistral embedding default is the catalogue's, read by purpose.
const mistralDefault = () => realCatalogue.kindDefault("embedding", "mistral", "embedding");

describe("normalizeMistralModel", () => {
  it("returns the catalogue's Mistral embedding default for empty values", () => {
    expect(normalizeMistralModel("")).toBe(mistralDefault().id);
    expect(normalizeMistralModel("   ")).toBe(mistralDefault().id);
  });

  it("strips the mistral/ prefix", () => {
    expect(normalizeMistralModel(`mistral/${mistralDefault().id}`)).toBe(mistralDefault().id);
    expect(normalizeMistralModel("  mistral/custom-embed  ")).toBe("custom-embed");
  });

  it("keeps explicit models, sending a spelling as its row's id", () => {
    expect(normalizeMistralModel(mistralDefault().id)).toBe(mistralDefault().id);
    for (const otherId of mistralDefault().row.otherIds ?? []) {
      expect(normalizeMistralModel(otherId)).toBe(mistralDefault().id);
    }
    expect(normalizeMistralModel("custom-embed-v2")).toBe("custom-embed-v2");
  });
});

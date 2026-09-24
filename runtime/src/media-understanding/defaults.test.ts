import { describe, expect, it } from "vitest";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { recommendedModelForProvider } from "../catalog/curated-models.js";
import {
  AUTO_AUDIO_KEY_PROVIDERS,
  AUTO_IMAGE_KEY_PROVIDERS,
  AUTO_VIDEO_KEY_PROVIDERS,
  DEFAULT_AUDIO_MODELS,
  DEFAULT_IMAGE_MODELS,
  resolveDefaultImageModel,
} from "./defaults.js";

describe("DEFAULT_AUDIO_MODELS", () => {
  it("includes Mistral Voxtral default", () => {
    expect(DEFAULT_AUDIO_MODELS.mistral).toBe("voxtral-mini-latest");
  });
});

describe("AUTO_AUDIO_KEY_PROVIDERS", () => {
  it("includes mistral auto key resolution", () => {
    expect(AUTO_AUDIO_KEY_PROVIDERS).toContain("mistral");
  });
});

describe("AUTO_VIDEO_KEY_PROVIDERS", () => {
  it("includes moonshot auto key resolution", () => {
    expect(AUTO_VIDEO_KEY_PROVIDERS).toContain("moonshot");
  });
});

describe("AUTO_IMAGE_KEY_PROVIDERS", () => {
  it("includes minimax-portal auto key resolution", () => {
    expect(AUTO_IMAGE_KEY_PROVIDERS).toContain("minimax-portal");
  });
});

describe("DEFAULT_IMAGE_MODELS", () => {
  it("uses current Anthropic and Google multimodal defaults", () => {
    expect(DEFAULT_IMAGE_MODELS.anthropic).toBe(recommendedModelForProvider("anthropic"));
    expect(DEFAULT_IMAGE_MODELS.google).toBe(recommendedModelForProvider("google"));
  });
});

describe("resolveDefaultImageModel", () => {
  function imageDefaultOf(provider: string) {
    return realCatalogue.where(`${provider}'s image-description default`, (row) =>
      Boolean(row.provider === provider && row.defaultFor?.includes("image-description")),
    );
  }

  it("takes MiniMax's image model from the catalogue on both surfaces", () => {
    for (const provider of ["minimax", "minimax-portal"]) {
      const row = imageDefaultOf(provider);
      expect(row.row.input, provider).toContain("image");
      expect(resolveDefaultImageModel(provider)).toBe(row.id);
      expect(DEFAULT_IMAGE_MODELS[provider], provider).toBeUndefined();
    }
  });

  it("reads the catalogue in hand when asked, not a copy taken at import", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(resolveDefaultImageModel("minimax")).toBeUndefined();
    } finally {
      restore();
    }
    expect(resolveDefaultImageModel("minimax")).toBe(imageDefaultOf("minimax").id);
  });

  it("falls back to the table for a provider whose rows name no image default", () => {
    expect(resolveDefaultImageModel("zai")).toBe(DEFAULT_IMAGE_MODELS.zai);
  });
});

import { describe, expect, it } from "vitest";
import { recommendedModelForProvider } from "../catalog/curated-models.js";
import {
  AUTO_AUDIO_KEY_PROVIDERS,
  AUTO_IMAGE_KEY_PROVIDERS,
  AUTO_VIDEO_KEY_PROVIDERS,
  DEFAULT_AUDIO_MODELS,
  DEFAULT_IMAGE_MODELS,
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

  it("includes the MiniMax portal vision default", () => {
    expect(DEFAULT_IMAGE_MODELS["minimax-portal"]).toBe("MiniMax-VL-01");
  });
});

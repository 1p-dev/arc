import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { DEFAULT_IMAGE_MAX_DIMENSION_PX, fitImageSize, imageSizeFits } from "./image-sanitization.js";
import {
  CLAUDE_HIGH_RES_IMAGE_LIMITS,
  CLAUDE_STANDARD_IMAGE_LIMITS,
  resolveImageSanitizationLimits,
  resolveModelImageLimits,
} from "./model-image-limits.js";

describe("image limits per model", () => {
  it("gives Claude 4.7 and later 2576 px and 4784 patches, from the catalogue's family or the id", () => {
    for (const [provider, id] of [
      ["anthropic", "claude-opus-5-5"],
      ["anthropic", "claude-sonnet-5"],
      ["anthropic", "claude-haiku-5-5"],
      ["anthropic", "claude-fable-5-2"],
      ["amazon-bedrock", "us.anthropic.claude-opus-4-7-v1:0"],
      ["openrouter", "anthropic/claude-opus-4.8"],
    ]) {
      expect(resolveModelImageLimits({ provider, id }), `${provider}/${id}`).toEqual(CLAUDE_HIGH_RES_IMAGE_LIMITS);
    }
  });

  it("gives older Claude models 1568 px and 1568 patches", () => {
    for (const id of [
      "claude-opus-4-6",
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5-20251001",
      "claude-3-7-sonnet",
    ]) {
      expect(resolveModelImageLimits({ provider: "anthropic", id }), id).toEqual(CLAUDE_STANDARD_IMAGE_LIMITS);
    }
  });

  it("uses the provider's own bound for others, and the old 1200 px for a model nothing is known about", () => {
    expect(resolveModelImageLimits({ provider: "openai", id: "gpt-5.5" })).toEqual({ maxDimensionPx: 2048 });
    expect(resolveModelImageLimits({ provider: "google", id: "gemini-3-pro" })).toEqual({ maxDimensionPx: 3072 });
    expect(resolveModelImageLimits({ provider: "ollama", id: "llava" })).toEqual({
      maxDimensionPx: DEFAULT_IMAGE_MAX_DIMENSION_PX,
    });
    expect(resolveModelImageLimits(undefined)).toEqual({ maxDimensionPx: DEFAULT_IMAGE_MAX_DIMENSION_PX });
  });

  it("lets agents.defaults.imageMaxDimensionPx cap the long edge", () => {
    const cfg = { agents: { defaults: { imageMaxDimensionPx: 1600.9 } } } as unknown as PlayerOneConfig;
    expect(resolveImageSanitizationLimits(cfg, { provider: "anthropic", id: "claude-opus-5-5" })).toEqual({
      ...CLAUDE_HIGH_RES_IMAGE_LIMITS,
      maxDimensionPx: 1600,
    });
    expect(resolveImageSanitizationLimits({ agents: { defaults: {} } } as unknown as PlayerOneConfig)).toEqual({
      maxDimensionPx: DEFAULT_IMAGE_MAX_DIMENSION_PX,
    });
  });
});

describe("fitting an image to a model", () => {
  it("leaves an image within the limits as it is", () => {
    // The Paint window that reached Opus 5.5 as a 1200 x 641 JPEG: within Claude 4.7's limits as it was.
    expect(imageSizeFits({ width: 1669, height: 893 }, CLAUDE_HIGH_RES_IMAGE_LIMITS)).toBe(true);
    expect(fitImageSize({ width: 1669, height: 893 }, CLAUDE_HIGH_RES_IMAGE_LIMITS)).toEqual({
      width: 1669,
      height: 893,
    });
    // 2560 x 1440 is exactly 4784 patches.
    expect(imageSizeFits({ width: 2560, height: 1440 }, CLAUDE_HIGH_RES_IMAGE_LIMITS)).toBe(true);
  });

  it("shrinks to the sizes Anthropic's own table gives, counting whole patches", () => {
    // platform.claude.com/docs/en/build-with-claude/vision, "Resolution and token cost".
    expect(fitImageSize({ width: 3840, height: 2160 }, CLAUDE_HIGH_RES_IMAGE_LIMITS)).toEqual({
      width: 2576,
      height: 1449,
    });
    expect(fitImageSize({ width: 1920, height: 1080 }, CLAUDE_STANDARD_IMAGE_LIMITS)).toEqual({
      width: 1456,
      height: 819,
    });
    expect(fitImageSize({ width: 2000, height: 1500 }, CLAUDE_STANDARD_IMAGE_LIMITS)).toEqual({
      width: 1269,
      height: 952,
    });
    // A window Sidekick 1.1.0 held to 1568 px is still too many patches for an older model.
    expect(imageSizeFits({ width: 1568, height: 838 }, CLAUDE_STANDARD_IMAGE_LIMITS)).toBe(false);
  });

  it("holds a provider with only a long-edge bound to that edge, aspect kept", () => {
    expect(fitImageSize({ width: 4000, height: 1000 }, { maxDimensionPx: 2048 })).toEqual({ width: 2048, height: 512 });
    expect(fitImageSize({ width: 900, height: 3000 }, { maxDimensionPx: 1200 })).toEqual({ width: 360, height: 1200 });
  });
});

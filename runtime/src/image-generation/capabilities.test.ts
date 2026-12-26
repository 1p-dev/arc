import { describe, expect, it } from "vitest";
import {
  describeImageGenerationGeometrySupport,
  findImageGenerationCapabilityIssue,
  resolveImageGenerationGeometry,
  resolveServableImageGenerationResolution,
} from "./capabilities.js";
import type { ImageGenerationProvider } from "./types.js";

function makeProvider(capabilities: ImageGenerationProvider["capabilities"]): ImageGenerationProvider {
  return {
    id: "test-provider",
    capabilities,
    generateImage: async () => {
      throw new Error("not used");
    },
  };
}

describe("findImageGenerationCapabilityIssue", () => {
  // Real edit-disabled providers (bundled openai/xai, the synthesized custom
  // adapter) declare edit maxCount 0 -- the edit-enabled check must fire
  // before the count check or they'd report "supports at most 0 output
  // images" instead of "does not support reference-image edits".
  const sizeOnly = makeProvider({
    generate: { maxCount: 4, supportsSize: true },
    edit: { enabled: false, maxCount: 0, maxInputImages: 0 },
    geometry: { sizes: ["1024x1024", "1536x1024"] },
  });

  it("accepts a bare request", () => {
    expect(findImageGenerationCapabilityIssue(sizeOnly, { count: 1, inputImageCount: 0 })).toBeNull();
  });

  it("rejects aspectRatio on a size-only provider", () => {
    expect(
      findImageGenerationCapabilityIssue(sizeOnly, {
        count: 1,
        inputImageCount: 0,
        aspectRatio: "3:2",
      }),
    ).toBe("test-provider generate does not support aspectRatio overrides.");
  });

  it("rejects sizes outside the declared geometry", () => {
    expect(
      findImageGenerationCapabilityIssue(sizeOnly, {
        count: 1,
        inputImageCount: 0,
        size: "512x512",
      }),
    ).toBe("test-provider generate size must be one of 1024x1024, 1536x1024.");
  });

  it("says to leave size out where the mode does not take it, for a provider that takes it in the other", () => {
    const generateOnlySize = makeProvider({
      generate: { maxCount: 1, supportsSize: true },
      edit: { enabled: true, maxInputImages: 5, supportsSize: false },
      geometry: { sizes: ["1024x1024"] },
    });
    const request = { count: 1, size: "1024x1024" };
    expect(findImageGenerationCapabilityIssue(generateOnlySize, { ...request, inputImageCount: 0 })).toBeNull();
    expect(findImageGenerationCapabilityIssue(generateOnlySize, { ...request, inputImageCount: 1 })).toBe(
      "test-provider edit does not support size overrides. Call again without size.",
    );
  });

  it("rejects edits when the provider cannot edit", () => {
    expect(findImageGenerationCapabilityIssue(sizeOnly, { count: 1, inputImageCount: 1 })).toBe(
      "test-provider does not support reference-image edits.",
    );
  });

  it("rejects too many reference images for edit-capable providers", () => {
    const editOneRef = makeProvider({
      generate: { maxCount: 4 },
      edit: { enabled: true, maxInputImages: 1 },
    });
    expect(findImageGenerationCapabilityIssue(editOneRef, { count: 1, inputImageCount: 2 })).toBe(
      "test-provider edit supports at most 1 reference image.",
    );
  });

  it("rejects counts above the provider's max", () => {
    const singleShot = makeProvider({
      generate: { maxCount: 1 },
      edit: { enabled: false },
    });
    expect(findImageGenerationCapabilityIssue(singleShot, { count: 2, inputImageCount: 0 })).toBe(
      "test-provider generate supports at most 1 output image.",
    );
  });
});

describe("per-model geometry overrides", () => {
  // The google shape: provider-wide 1K/2K/4K with one lite model capped to 1K
  // (verified live 2026-08-14: upstream rejects imageSize 2K on the lite model
  // with HTTP 400 even though the provider-wide geometry allows it).
  const perModel = makeProvider({
    generate: { maxCount: 4, supportsResolution: true },
    edit: { enabled: true, maxInputImages: 5, supportsResolution: true },
    geometry: { resolutions: ["1K", "2K", "4K"] },
    geometryByModel: { "lite-model": { resolutions: ["1K"] } },
  });

  it("keeps the provider-wide geometry for unlisted models", () => {
    expect(resolveImageGenerationGeometry(perModel, "base-model")?.resolutions).toEqual(["1K", "2K", "4K"]);
    expect(
      findImageGenerationCapabilityIssue(perModel, { count: 1, inputImageCount: 0, resolution: "2K" }, "base-model"),
    ).toBeNull();
  });

  it("rejects an explicit resolution outside the model's own geometry", () => {
    expect(
      findImageGenerationCapabilityIssue(perModel, { count: 1, inputImageCount: 0, resolution: "2K" }, "lite-model"),
    ).toBe("test-provider generate resolution must be one of 1K.");
  });
});

describe("resolveServableImageGenerationResolution", () => {
  const editNoResolution = makeProvider({
    generate: { supportsResolution: true },
    edit: { enabled: true, maxInputImages: 3 },
    geometry: { resolutions: ["1K", "2K"] },
  });

  it("passes an explicit resolution through even when unsupported", () => {
    // Capability validation, not the provider call, owns the loud failure for
    // an explicit value -- silently dropping it would generate the wrong
    // geometry without telling the caller.
    expect(
      resolveServableImageGenerationResolution({
        provider: editNoResolution,
        resolution: "2K",
        inputImageCount: 1,
      }),
    ).toBe("2K");
  });

  it("drops an inferred resolution when the mode lacks resolution support", () => {
    expect(
      resolveServableImageGenerationResolution({
        provider: editNoResolution,
        resolution: "2K",
        resolutionInferred: true,
        inputImageCount: 1,
      }),
    ).toBeUndefined();
  });

  it("drops an inferred resolution outside the serving model's geometry", () => {
    const perModel = makeProvider({
      generate: { supportsResolution: true },
      edit: { enabled: true, supportsResolution: true },
      geometry: { resolutions: ["1K", "2K", "4K"] },
      geometryByModel: { "lite-model": { resolutions: ["1K"] } },
    });
    expect(
      resolveServableImageGenerationResolution({
        provider: perModel,
        model: "lite-model",
        resolution: "2K",
        resolutionInferred: true,
        inputImageCount: 1,
      }),
    ).toBeUndefined();
    expect(
      resolveServableImageGenerationResolution({
        provider: perModel,
        model: "base-model",
        resolution: "2K",
        resolutionInferred: true,
        inputImageCount: 1,
      }),
    ).toBe("2K");
  });
});

describe("describeImageGenerationGeometrySupport", () => {
  it("summarizes generate-mode geometry support", () => {
    const provider = makeProvider({
      generate: { supportsSize: true, supportsAspectRatio: true },
      edit: { enabled: false },
      geometry: { sizes: ["1024x1024"], aspectRatios: ["1:1", "16:9"] },
    });
    expect(describeImageGenerationGeometrySupport(provider, { inputImageCount: 0 })).toBe(
      "size (1024x1024); aspectRatio (1:1, 16:9)",
    );
  });

  it("reports edit-incapable providers for edit requests", () => {
    const provider = makeProvider({
      generate: { supportsSize: true },
      edit: { enabled: false },
    });
    expect(describeImageGenerationGeometrySupport(provider, { inputImageCount: 1 })).toBe("no reference-image edits");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createImageGenerateTool } from "../agents/tools/image-generate-tool.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as mediaStore from "../media/store.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import * as generatedMediaDestination from "../sessions/generated-media-destination.js";
import { placeKindRowsFromConfig } from "../test-utils/kind-lists.js";
import { generateImage as generateImageRaw } from "./runtime.js";
import type { ImageGenerationResult } from "./types.js";

// A provider's notice is a fact about its images that the images do not show
// (the test harness's are test images). It must reach the text the model reads,
// not only `details`, which the model never sees.

const PROVIDER = "notice-plugin";
const MODEL = "img-v1";

function registerProvider(result: Omit<ImageGenerationResult, "images">): void {
  const registry = createEmptyPluginRegistry();
  registry.imageGenerationProviders.push({
    pluginId: PROVIDER,
    pluginName: "Notice Plugin",
    source: "test",
    provider: {
      id: PROVIDER,
      // A stand-in that calls nothing, as the test harness's adapter: no credential.
      auth: "none",
      capabilities: { generate: {}, edit: { enabled: false } },
      async generateImage() {
        return {
          images: [{ buffer: Buffer.from("png-bytes"), mimeType: "image/png", fileName: "one.png" }],
          ...result,
        };
      },
    },
  });
  setActivePluginRegistry(registry);
}

const cfg = {
  agents: { defaults: { imageGenerationModel: { primary: `${PROVIDER}/${MODEL}` } } },
} as PlayerOneConfig;

const generateImage = async (params: Parameters<typeof generateImageRaw>[0]) => {
  await placeKindRowsFromConfig(params.cfg);
  return await generateImageRaw(params);
};

describe("an image provider's notice", () => {
  beforeEach(async () => {
    await placeKindRowsFromConfig(cfg);
    vi.spyOn(generatedMediaDestination, "resolveGeneratedMediaDestination").mockReturnValue(null);
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/notice-one.png",
      id: "notice-one.png",
      size: 9,
      contentType: "image/png",
    });
  });

  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.restoreAllMocks();
  });

  it("passes through generateImage, trimmed, and is absent when the provider gives none", async () => {
    registerProvider({ model: MODEL, notice: "  These are test images.  " });
    expect((await generateImage({ cfg, prompt: "a cat" })).notice).toBe("These are test images.");

    registerProvider({ model: MODEL });
    expect(await generateImage({ cfg, prompt: "a cat" })).not.toHaveProperty("notice");

    registerProvider({ model: MODEL, notice: "   " });
    expect(await generateImage({ cfg, prompt: "a cat" })).not.toHaveProperty("notice");
  });

  it("is printed by image_generate on its own line, straight after the line naming the provider", async () => {
    registerProvider({ model: MODEL, notice: "These are test images." });
    const tool = createImageGenerateTool({ config: cfg });
    const result = await tool.execute("call-notice", { prompt: "a cat" });
    const lines = ((result.content?.[0] as { text: string } | undefined)?.text ?? "").split("\n");

    expect(lines[0]).toBe(`Generated 1 image with ${PROVIDER}/${MODEL}.`);
    expect(lines[1]).toBe("These are test images.");
    expect((result.details as { notice?: string }).notice).toBe("These are test images.");
  });

  it("leaves image_generate's text as it was when there is no notice", async () => {
    registerProvider({ model: MODEL });
    const tool = createImageGenerateTool({ config: cfg });
    const result = await tool.execute("call-no-notice", { prompt: "a cat" });
    const lines = ((result.content?.[0] as { text: string } | undefined)?.text ?? "").split("\n");

    expect(lines[0]).toBe(`Generated 1 image with ${PROVIDER}/${MODEL}.`);
    expect(lines[1]).toMatch(/^Saved: /);
    expect(result.details).not.toHaveProperty("notice");
  });
});

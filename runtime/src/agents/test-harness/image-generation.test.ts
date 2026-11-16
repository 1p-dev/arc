import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { findImageGenerationCapabilityIssue } from "../../image-generation/capabilities.js";
import { getImageGenerationProvider, listImageGenerationProviders } from "../../image-generation/provider-registry.js";
import { generateImage, resolveImageGenerationSelectionPlan } from "../../image-generation/runtime.js";
import type { ImageGenerationRequest } from "../../image-generation/types.js";
import * as mediaStore from "../../media/store.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import * as generatedMediaDestination from "../../sessions/generated-media-destination.js";
import { placeKindRowsFromConfig } from "../../test-utils/kind-lists.js";
import { createImageGenerateTool, resolveImageGenerationModelConfigForTool } from "../tools/image-generate-tool.js";
import { TEST_HARNESS_IMAGE_MODEL_ID, TEST_HARNESS_PROVIDER_ID } from "./catalog.js";
import {
  buildTestHarnessImageGenerationProvider,
  listTestHarnessAvatarPool,
  parseTestHarnessImageSeed,
  pickTestHarnessAvatars,
  seededRandom,
} from "./image-generation.js";

const REF = `${TEST_HARNESS_PROVIDER_ID}/${TEST_HARNESS_IMAGE_MODEL_ID}`;
const POOL_DIR = resolveAvatarPoolDir();

// Selection is auth-aware: blank every image provider's key so a dev machine's
// real environment cannot make a real provider count as connected.
const IMAGE_PROVIDER_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_API_KEYS",
  "GEMINI_API_KEY",
  "GEMINI_API_KEYS",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "FAL_KEY",
  "OPENROUTER_API_KEY",
];

function request(overrides: Partial<ImageGenerationRequest> = {}): ImageGenerationRequest {
  return {
    provider: TEST_HARNESS_PROVIDER_ID,
    model: TEST_HARNESS_IMAGE_MODEL_ID,
    prompt: "a lighthouse at dusk",
    cfg: {},
    ...overrides,
  };
}

function poolBytes(file: string): Buffer {
  return fs.readFileSync(path.join(POOL_DIR, file));
}

beforeEach(() => {
  for (const key of IMAGE_PROVIDER_KEYS) {
    vi.stubEnv(key, "");
  }
  vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "1");
  // A keyed empty registry: the image registry uses it as it is, rather than
  // loading the plugins from disk.
  setActivePluginRegistry(createEmptyPluginRegistry(), "test-harness-image-generation");
});

afterEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry());
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("the avatar pool", () => {
  it("lists the pool's images, sorted, and nothing else", async () => {
    const pool = await listTestHarnessAvatarPool();
    expect(pool.length).toBeGreaterThan(0);
    expect(pool).toEqual(pool.toSorted());
    expect(pool).not.toContain("index.json");
    expect(pool.every((file) => /\.(webp|png|jpe?g)$/i.test(file))).toBe(true);
  });

  it("draws distinct files, never more than the pool holds, and stays in range at the edge of the generator", () => {
    const pool = ["a.webp", "b.webp", "c.webp"];
    expect(pickTestHarnessAvatars(pool, 2, () => 0)).toEqual(["a.webp", "b.webp"]);
    expect(pickTestHarnessAvatars(pool, 10, Math.random).toSorted()).toEqual(pool);
    expect(pickTestHarnessAvatars(pool, 3, () => 0.999_999_999_999).toSorted()).toEqual(pool);
  });
});

describe("the deterministic mode", () => {
  it("reads only a leading SEED <n>", () => {
    expect(parseTestHarnessImageSeed("SEED 7")).toBe(7);
    expect(parseTestHarnessImageSeed("  seed 42 a lighthouse")).toBe(42);
    expect(parseTestHarnessImageSeed("a lighthouse SEED 7")).toBeUndefined();
    expect(parseTestHarnessImageSeed("SEED7")).toBeUndefined();
    expect(parseTestHarnessImageSeed("SEED 12abc")).toBeUndefined();
    expect(parseTestHarnessImageSeed("a lighthouse")).toBeUndefined();
  });

  it("gives the same files for the same seed and count, and says which seed it used", async () => {
    const provider = buildTestHarnessImageGenerationProvider();
    const first = await provider.generateImage(request({ prompt: "SEED 42 a lighthouse", count: 3 }));
    const second = await provider.generateImage(request({ prompt: "SEED 42 a different prompt", count: 3 }));
    const expected = pickTestHarnessAvatars(await listTestHarnessAvatarPool(), 3, seededRandom(42));

    expect(first.metadata).toEqual({ testImage: true, avatars: expected, seed: 42 });
    expect(second.metadata).toEqual(first.metadata);
    expect(first.images.map((image) => image.buffer)).toEqual(expected.map(poolBytes));
  });

  it("draws with an injected generator when the prompt names no seed", async () => {
    const provider = buildTestHarnessImageGenerationProvider({ random: () => 0 });
    const result = await provider.generateImage(request({ count: 2 }));
    const pool = await listTestHarnessAvatarPool();
    expect(result.metadata).toEqual({ testImage: true, avatars: pool.slice(0, 2) });
  });
});

describe("the avatar image model", () => {
  it("returns count distinct pool images, as they are on disk, and says they are test images", async () => {
    const provider = buildTestHarnessImageGenerationProvider();
    const result = await provider.generateImage(request({ count: 3 }));
    const pool = await listTestHarnessAvatarPool();
    const avatars = (result.metadata as { avatars: string[] }).avatars;

    expect(result.model).toBe(TEST_HARNESS_IMAGE_MODEL_ID);
    expect(result.images).toHaveLength(3);
    expect(new Set(avatars).size).toBe(3);
    for (const [index, image] of result.images.entries()) {
      const file = avatars[index];
      expect(pool).toContain(file);
      expect(image.buffer.equals(poolBytes(file))).toBe(true);
      expect(image.fileName).toBe(`test-avatar-${file}`);
      const extension = path.extname(file).toLowerCase();
      expect(image.mimeType).toBe(
        extension === ".webp" ? "image/webp" : extension === ".png" ? "image/png" : "image/jpeg",
      );
      expect(image.metadata).toEqual({ testImage: true, avatar: file });
    }
    expect(result.notice).toBe(
      `These are test images from ${TEST_HARNESS_PROVIDER_ID}: avatars picked at random from the runtime's avatar pool, not generated from the prompt.`,
    );
  });

  it("accepts size, aspect ratio and resolution, applies none, and says so", async () => {
    const provider = buildTestHarnessImageGenerationProvider();
    expect(
      findImageGenerationCapabilityIssue(provider, {
        count: 4,
        inputImageCount: 0,
        size: "1024x1536",
        aspectRatio: "16:9",
        resolution: "2K",
      }),
    ).toBeNull();
    const result = await provider.generateImage(request({ size: "1024x1536", aspectRatio: "16:9", resolution: "2K" }));
    expect(result.images[0]?.buffer.equals(poolBytes((result.metadata as { avatars: string[] }).avatars[0]))).toBe(
      true,
    );
    expect(result.notice).toMatch(/^This is a test image from player-one-test-harness: an avatar /);
    expect(result.notice).toContain(
      "The requested size 1024x1536, aspect ratio 16:9, resolution 2K were accepted but not applied.",
    );
  });

  it("declares what it cannot do: more than four images, or edits", () => {
    const provider = buildTestHarnessImageGenerationProvider();
    expect(findImageGenerationCapabilityIssue(provider, { count: 5, inputImageCount: 0 })).toMatch(/at most 4/);
    expect(findImageGenerationCapabilityIssue(provider, { count: 1, inputImageCount: 1 })).toMatch(
      /does not support reference-image edits/,
    );
  });

  it("refuses a model it does not have, and an empty pool", async () => {
    const provider = buildTestHarnessImageGenerationProvider();
    await expect(provider.generateImage(request({ model: "chat-128k" }))).rejects.toThrow(
      `its image model is ${TEST_HARNESS_IMAGE_MODEL_ID}`,
    );
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "harness-empty-pool-"));
    fs.writeFileSync(path.join(empty, "index.json"), "{}");
    try {
      await expect(
        buildTestHarnessImageGenerationProvider({ poolDir: empty }).generateImage(request()),
      ).rejects.toThrow("has no images");
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("registration", () => {
  it("is on the image generation registry only while the harness is enabled, with no default model", () => {
    const provider = getImageGenerationProvider(TEST_HARNESS_PROVIDER_ID);
    expect(provider?.models).toEqual([TEST_HARNESS_IMAGE_MODEL_ID]);
    expect(provider?.defaultModel).toBeUndefined();
    expect(listImageGenerationProviders().map((entry) => entry.id)).toContain(TEST_HARNESS_PROVIDER_ID);

    vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "");
    expect(getImageGenerationProvider(TEST_HARNESS_PROVIDER_ID)).toBeUndefined();
    expect(listImageGenerationProviders().map((entry) => entry.id)).not.toContain(TEST_HARNESS_PROVIDER_ID);
  });
});

describe("Automatic never picks the avatar model", () => {
  it("picks nothing when the harness is the only connected image provider", async () => {
    const cfg = {} as PlayerOneConfig;
    const plan = resolveImageGenerationSelectionPlan({ cfg });
    expect(plan.connectedProviders).toContain(TEST_HARNESS_PROVIDER_ID);
    expect(plan.candidates).toEqual([]);
    expect(resolveImageGenerationModelConfigForTool({ cfg })).toBeNull();
    await expect(generateImage({ cfg, prompt: "a lighthouse" })).rejects.toThrow(/No image-generation model can serve/);

    const result = await createImageGenerateTool({ config: cfg }).execute("call-automatic", {
      prompt: "a lighthouse",
    });
    expect(result.details).toMatchObject({ unconfigured: true });
  });

  it("never serves a chosen provider's failure with an avatar", async () => {
    const registry = createEmptyPluginRegistry();
    registry.imageGenerationProviders.push({
      pluginId: "failing-image",
      pluginName: "Failing Image",
      source: "test",
      provider: {
        id: "failing-image",
        // A stand-in that calls nothing, so it takes no connection.
        auth: "none",
        defaultModel: "img-v1",
        capabilities: { generate: {}, edit: { enabled: false } },
        async generateImage() {
          throw new Error("failing-image is down");
        },
      },
    });
    setActivePluginRegistry(registry, "test-harness-image-generation-failing");
    const cfg = {
      agents: { defaults: { imageGenerationModel: { primary: "failing-image/img-v1" } } },
    } as PlayerOneConfig;

    await placeKindRowsFromConfig(cfg);
    const plan = resolveImageGenerationSelectionPlan({ cfg });
    expect(plan.candidates.map((entry) => `${entry.provider}/${entry.model}`)).toEqual(["failing-image/img-v1"]);
    await expect(generateImage({ cfg, prompt: "a lighthouse" })).rejects.toThrow("failing-image is down");
  });
});

describe("image_generate through the harness", () => {
  it("returns avatars from the pool and says they are test images", async () => {
    vi.spyOn(generatedMediaDestination, "resolveGeneratedMediaDestination").mockReturnValue(null);
    const saved: Array<{ buffer: Buffer; contentType?: string; fileName?: string }> = [];
    vi.spyOn(mediaStore, "saveMediaBuffer").mockImplementation(async (buffer, contentType, _subdir, _max, name) => {
      saved.push({ buffer, contentType, fileName: name });
      return {
        path: `/tmp/harness-${saved.length}.webp`,
        id: `harness-${saved.length}.webp`,
        size: buffer.length,
        contentType: contentType ?? "image/webp",
      };
    });
    // The harness is placed in the Generation list, as the operator chose it: it has no default row of its own.
    const harnessCfg = { agents: { defaults: { imageGenerationModel: { primary: REF } } } } as PlayerOneConfig;
    await placeKindRowsFromConfig(harnessCfg);
    const tool = createImageGenerateTool({ config: harnessCfg });

    const result = await tool.execute("call-harness", { prompt: "SEED 7 two lighthouses", count: 2 });
    const lines = ((result.content?.[0] as { text: string } | undefined)?.text ?? "").split("\n");
    const expected = pickTestHarnessAvatars(await listTestHarnessAvatarPool(), 2, seededRandom(7));

    expect(lines[0]).toBe(`Generated 2 images with ${REF}.`);
    expect(lines[1]).toMatch(/^These are test images from player-one-test-harness: /);
    expect(result.details).toMatchObject({
      provider: TEST_HARNESS_PROVIDER_ID,
      model: TEST_HARNESS_IMAGE_MODEL_ID,
      count: 2,
      metadata: { testImage: true, avatars: expected, seed: 7 },
    });
    expect(saved.map((entry) => entry.buffer)).toEqual(expected.map(poolBytes));
    expect(saved.map((entry) => entry.fileName)).toEqual(expected.map((file) => `test-avatar-${file}`));
  });
});

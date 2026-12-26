import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { curatedImageGenerationChain } from "../../catalog/curated-models.js";
import * as openaiCompatibleProvider from "../../image-generation/openai-compatible-provider.js";
import * as imageGenerationRuntime from "../../image-generation/runtime.js";
import * as imageOps from "../../media/image-ops.js";
import * as mediaStore from "../../media/store.js";
import * as webMedia from "../../media/web-media.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import * as generatedMediaDestination from "../../sessions/generated-media-destination.js";
import { placeKindRowsFromConfig } from "../../test-utils/kind-lists.js";
import { setAgentsMayAskOutsideRouting, writeKindLists } from "../routing/store.js";
import { holdRunOperatorText } from "../run-operator-text.js";
import {
  createImageGenerateTool as createImageGenerateToolRaw,
  resolveImageGenerationModelConfigForTool,
} from "./image-generate-tool.js";
import * as modelConfigHelpers from "./model-config.helpers.js";

// The provider access seam, as each case connects a provider: an image provider
// is connected by its connection only, never by a key in the environment
// (one-provider-connection, phase 5).
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">(),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../providers/provider-access.js", async (importOriginal) =>
  (await import("../../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

/**
 * The tool, whose Image Models lists hold what the old `imageGenerationModel` setting in its config named, as the
 * upgrade seed leaves them: the lists are read when the tool runs.
 */
function createImageGenerateTool(options?: Parameters<typeof createImageGenerateToolRaw>[0]) {
  const tool = createImageGenerateToolRaw(options);
  const execute = tool.execute;
  tool.execute = async (...args: Parameters<typeof execute>) => {
    await placeKindRowsFromConfig(options?.config ?? {});
    return await execute(...args);
  };
  return tool;
}

function stubImageGenerationProviders() {
  vi.spyOn(imageGenerationRuntime, "listRuntimeImageGenerationProviders").mockReturnValue([
    {
      id: "google",
      defaultModel: "gemini-3.1-flash-image",
      models: ["gemini-3.1-flash-image", "gemini-3.1-flash-lite-image", "gemini-3-pro-image"],
      capabilities: {
        generate: {
          maxCount: 4,
          supportsAspectRatio: true,
          supportsResolution: true,
        },
        edit: {
          enabled: true,
          maxInputImages: 5,
          supportsAspectRatio: true,
          supportsResolution: true,
        },
        geometry: {
          resolutions: ["1K", "2K", "4K"],
          aspectRatios: ["1:1", "16:9"],
        },
      },
      generateImage: vi.fn(async () => {
        throw new Error("not used");
      }),
    },
    {
      id: "openai",
      defaultModel: "gpt-image-1",
      models: ["gpt-image-1"],
      capabilities: {
        generate: {
          maxCount: 4,
          supportsSize: true,
          supportsAspectRatio: true,
        },
        edit: {
          enabled: false,
          maxInputImages: 0,
        },
        geometry: {
          sizes: ["1024x1024", "1024x1536", "1536x1024"],
          aspectRatios: ["1:1", "16:9"],
        },
      },
      generateImage: vi.fn(async () => {
        throw new Error("not used");
      }),
    },
  ]);
}

describe("createImageGenerateTool", () => {
  beforeEach(() => {
    access.state.clear();
    // OpenAI is connected unless a case says otherwise: a row whose provider is not connected is not a candidate.
    access.state.set("openai", "ok");
    // Selection is connection-aware, and an environment key is never a
    // connection; the keys are blanked so a dev machine's env plays no part either way.
    for (const envVar of [
      "OPENAI_API_KEY",
      "OPENAI_API_KEYS",
      "GEMINI_API_KEY",
      "GEMINI_API_KEYS",
      "GOOGLE_API_KEY",
      "XAI_API_KEY",
      "FAL_KEY",
      "OPENROUTER_API_KEY",
    ]) {
      vi.stubEnv(envVar, "");
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("attaches even when no image-generation model can be inferred, and reports how to configure one on generate (#91)", async () => {
    access.state.clear();
    stubImageGenerationProviders();
    const tool = createImageGenerateTool({ config: {} });
    expect(tool).not.toBeNull();

    const result = await tool.execute("call-unconfigured", { prompt: "a cat" });
    expect(result).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Image generation is not configured") }],
      details: { unconfigured: true },
    });
    expect((result.content[0] as { text: string }).text).toContain('action="list"');
  });

  it("takes an OpenAI image-generation model from a connected OpenAI: the row the catalogue leads it with", () => {
    stubImageGenerationProviders();
    access.state.set("openai", "ok");

    expect(resolveImageGenerationModelConfigForTool({ cfg: {} })).toEqual({
      primary: curatedImageGenerationChain().find((ref) => ref.startsWith("openai/")),
    });
    expect(createImageGenerateTool({ config: {} })).not.toBeNull();
  });

  it("has one order whatever the chat model is, the catalogue's, when multiple image providers are connected", () => {
    stubImageGenerationProviders();
    access.state.set("openai", "ok");
    access.state.set("google", "ok");
    // Model choice is owned by the Model Router (resolveDefaultModelRef ->
    // resolveRoute, backed by the routing store), NOT agents.defaults.model.
    // Simulate a google-primary agent: the image tool should lead with google.
    vi.spyOn(modelConfigHelpers, "resolveDefaultModelRef").mockReturnValue({
      provider: "google",
      model: "gemini-3.1-pro-preview",
    });

    const chain = curatedImageGenerationChain().filter((ref) => /^(google|openai)\//.test(ref));
    expect(resolveImageGenerationModelConfigForTool({ cfg: {} })).toEqual({
      primary: chain[0],
      fallbacks: chain.slice(1),
    });
  });

  it("generates images and returns details.media paths", async () => {
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "openai",
      model: "gpt-image-1",
      attempts: [],
      images: [
        {
          buffer: Buffer.from("png-1"),
          mimeType: "image/png",
          fileName: "cat-one.png",
        },
        {
          buffer: Buffer.from("png-2"),
          mimeType: "image/png",
          fileName: "cat-two.png",
          revisedPrompt: "A more cinematic cat",
        },
      ],
    });
    const saveMediaBuffer = vi.spyOn(mediaStore, "saveMediaBuffer");
    saveMediaBuffer.mockResolvedValueOnce({
      path: "/tmp/generated-1.png",
      id: "generated-1.png",
      size: 5,
      contentType: "image/png",
    });
    saveMediaBuffer.mockResolvedValueOnce({
      path: "/tmp/generated-2.png",
      id: "generated-2.png",
      size: 5,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
      agentDir: "/tmp/agent",
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    const result = await tool.execute("call-1", {
      prompt: "A cat wearing sunglasses",
      model: "openai/gpt-image-1",
      filename: "cats/output.png",
      count: 2,
      size: "1024x1024",
    });

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg: {
          agents: {
            defaults: {
              imageGenerationModel: {
                primary: "openai/gpt-image-1",
              },
            },
          },
        },
        prompt: "A cat wearing sunglasses",
        agentDir: "/tmp/agent",
        modelOverride: "openai/gpt-image-1",
        size: "1024x1024",
        count: 2,
        inputImages: [],
      }),
    );
    expect(saveMediaBuffer).toHaveBeenNthCalledWith(
      1,
      Buffer.from("png-1"),
      "image/png",
      "tool-image-generation",
      undefined,
      "cats/output.png",
    );
    expect(saveMediaBuffer).toHaveBeenNthCalledWith(
      2,
      Buffer.from("png-2"),
      "image/png",
      "tool-image-generation",
      undefined,
      "cats/output.png",
    );
    expect(result).toMatchObject({
      content: [
        {
          type: "text",
          text: expect.stringContaining("Generated 2 images with openai/gpt-image-1."),
        },
      ],
      details: {
        provider: "openai",
        model: "gpt-image-1",
        count: 2,
        media: {
          mediaUrls: ["/tmp/generated-1.png", "/tmp/generated-2.png"],
        },
        paths: ["/tmp/generated-1.png", "/tmp/generated-2.png"],
        filename: "cats/output.png",
        revisedPrompts: ["A more cinematic cat"],
      },
    });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";
    expect(text).not.toContain("MEDIA:");
  });

  // A shakedown probe on a live instance generated an image, then could not hand
  // it to oc_image: the reply was only "Generated 1 image with <provider>/<model>."
  // The paths were in `details`, which the model never sees -- so from the agent's
  // side the artefact had no identifier at all and could be neither read nor
  // cleaned up. The path has to be in the text the model actually reads. It must
  // stay a plain path, not a MEDIA: token: absolute MEDIA: paths are deliberately
  // blocked, and mediaUrls already owns delivery.
  it("names the saved paths in the reply so the agent can act on the image", async () => {
    vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "openai",
      model: "gpt-image-1",
      attempts: [],
      images: [
        { buffer: Buffer.from("png-1"), mimeType: "image/png", fileName: "one.png" },
        {
          buffer: Buffer.from("png-2"),
          mimeType: "image/png",
          fileName: "two.png",
          revisedPrompt: "A more cinematic cat",
        },
      ],
    });
    const saveMediaBuffer = vi.spyOn(mediaStore, "saveMediaBuffer");
    saveMediaBuffer.mockResolvedValueOnce({
      path: "/tmp/generated-1.png",
      id: "generated-1.png",
      size: 5,
      contentType: "image/png",
    });
    saveMediaBuffer.mockResolvedValueOnce({
      path: "/tmp/generated-2.png",
      id: "generated-2.png",
      size: 5,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } },
        },
      } as never,
    });
    const result = await tool.execute("call-paths", { prompt: "two cats", count: 2 });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";

    expect(text).toContain("/tmp/generated-1.png");
    expect(text).toContain("/tmp/generated-2.png");
    // The revised prompt is computed already; surfacing it costs nothing and
    // tells the agent what the provider actually rendered.
    expect(text).toContain("A more cinematic cat");
    // Delivery still runs through mediaUrls, and absolute MEDIA: paths are blocked.
    expect(text).not.toContain("MEDIA:");
  });

  it("stages the file where the chat keeps it and returns THAT path (in-turn survival)", async () => {
    // The v0.3.190 shakedown, twice, in two agents: the path this tool
    // returned was a media-store path that the before_message_write hook moved
    // into <workspace>/media/generated/ when the next assistant message was
    // written -- the very message carrying the caller's next tool call. So a
    // caller that read the returned path in the same turn got ENOENT, every
    // time. The file is now written where it will stay, and the returned path
    // points at it.
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "image-generate-stage-"));
    const store = nodePath.join(tmp, "store");
    const workspaceDir = nodePath.join(tmp, "workspace");
    const dir = nodePath.join(workspaceDir, "media", "generated");
    fs.mkdirSync(store, { recursive: true });
    const storePath = nodePath.join(store, "lighthouse.jpg");
    fs.writeFileSync(storePath, "jpeg-bytes");

    vi.spyOn(generatedMediaDestination, "resolveGeneratedMediaDestination").mockReturnValue({
      workspaceDir,
      workspaceId: "ws-testing",
      dir,
      relativeDir: "media/generated",
    });
    vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "openai",
      model: "gpt-image-1",
      attempts: [],
      images: [{ buffer: Buffer.from("jpg"), mimeType: "image/jpeg", fileName: "lighthouse.jpg" }],
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: storePath,
      id: "lighthouse.jpg",
      size: 959712,
      contentType: "image/jpeg",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } } },
      } as never,
      sessionKey: "agent:researcher:subagent:a2a-1",
      agentId: "researcher",
    });
    const result = (await tool.execute("call-stage", { prompt: "a lighthouse" })) as {
      content?: Array<{ text?: string }>;
      details?: Record<string, unknown>;
    };

    const staged = nodePath.join(dir, "lighthouse.jpg");
    // The file is where the tool says it is, and nowhere else.
    expect(fs.existsSync(staged)).toBe(true);
    expect(fs.existsSync(storePath)).toBe(false);

    const files = (result.details as { files?: Array<Record<string, unknown>> }).files ?? [];
    expect(files).toEqual([
      {
        path: staged,
        fileName: "lighthouse.jpg",
        mimeType: "image/jpeg",
        size: 959712,
        workspaceId: "ws-testing",
        workspacePath: "media/generated/lighthouse.jpg",
      },
    ]);
    expect((result.details as { paths?: string[] }).paths).toEqual([staged]);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("returns path, mimeType and size as data on the line the model reads (N2)", async () => {
    // The lane's method needs three fields. They were only ever available by
    // parsing an English sentence, or from the chat-attachments manifest, which
    // does not exist while the generating turn is running.
    vi.spyOn(generatedMediaDestination, "resolveGeneratedMediaDestination").mockReturnValue(null);
    vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "openai",
      model: "gpt-image-1",
      attempts: [],
      images: [{ buffer: Buffer.from("png"), mimeType: "image/png", fileName: "one.png" }],
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/home/x/.1p/media/tool-image-generation/one.png",
      id: "one.png",
      size: 5,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } } },
      } as never,
    });
    const result = await tool.execute("call-n2", { prompt: "a red circle" });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";

    const savedLine = text.split("\n").find((line) => line.startsWith("Saved: "));
    expect(savedLine).toBeDefined();
    expect(JSON.parse(savedLine!.slice("Saved: ".length))).toEqual({
      path: "/home/x/.1p/media/tool-image-generation/one.png",
      fileName: "one.png",
      mimeType: "image/png",
      size: 5,
    });
    // With no workspace resolved the file stays in the media store, and the
    // sentence says which case the caller is in rather than promising either.
    expect(text).toMatch(/media-store path/i);
  });
  it("rejects counts outside the supported range", async () => {
    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "google/gemini-3.1-flash-image",
            },
          },
        },
      },
    });
    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    await expect(tool.execute("call-2", { prompt: "too many cats", count: 5 })).rejects.toThrow(
      "count must be between 1 and 4",
    );
  });

  it("forwards reference images and inferred resolution for edit mode", async () => {
    access.state.set("google", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "google",
      model: "gemini-3-pro-image",
      attempts: [],
      images: [
        {
          buffer: Buffer.from("png-out"),
          mimeType: "image/png",
          fileName: "edited.png",
        },
      ],
    });
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
      kind: "image",
      buffer: Buffer.from("input-image"),
      contentType: "image/png",
    });
    vi.spyOn(imageOps, "getImageMetadata").mockResolvedValue({
      width: 3200,
      height: 1800,
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/edited.png",
      id: "edited.png",
      size: 7,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "google/gemini-3-pro-image",
            },
          },
        },
      },
      workspaceDir: process.cwd(),
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    await tool.execute("call-edit", {
      prompt: "Add a dramatic stormy sky but keep everything else identical.",
      image: "./fixtures/reference.png",
    });

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        aspectRatio: undefined,
        resolution: "4K",
        inputImages: [
          expect.objectContaining({
            buffer: Buffer.from("input-image"),
            mimeType: "image/png",
          }),
        ],
      }),
    );
  });

  it("forwards explicit aspect ratio and supports up to 5 reference images", async () => {
    access.state.set("google", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "google",
      model: "gemini-3-pro-image",
      attempts: [],
      images: [
        {
          buffer: Buffer.from("png-out"),
          mimeType: "image/png",
          fileName: "edited.png",
        },
      ],
    });
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
      kind: "image",
      buffer: Buffer.from("input-image"),
      contentType: "image/png",
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/edited.png",
      id: "edited.png",
      size: 7,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "google/gemini-3-pro-image",
            },
          },
        },
      },
      workspaceDir: process.cwd(),
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    const images = Array.from({ length: 5 }, (_, index) => `./fixtures/ref-${index + 1}.png`);
    await tool.execute("call-compose", {
      prompt: "Combine these into one scene",
      images,
      aspectRatio: "16:9",
    });

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        aspectRatio: "16:9",
        inputImages: expect.arrayContaining([
          expect.objectContaining({ buffer: Buffer.from("input-image"), mimeType: "image/png" }),
        ]),
      }),
    );
    expect(generateImage.mock.calls[0]?.[0].inputImages).toHaveLength(5);
  });

  it("rejects unsupported aspect ratios", async () => {
    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "google/gemini-3-pro-image",
            },
          },
        },
      },
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    await expect(tool.execute("call-bad-aspect", { prompt: "portrait", aspectRatio: "7:5" })).rejects.toThrow(
      "aspectRatio must be one of 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, or 21:9",
    );
  });

  it("lists registered provider and model options", async () => {
    // OpenAI is not connected in this case.
    access.state.delete("openai");
    stubImageGenerationProviders();

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "google/gemini-3.1-flash-image",
            },
          },
        },
      },
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    const result = await tool.execute("call-list", { action: "list" });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";

    expect(text).toContain("google (default gemini-3.1-flash-image) -- not connected");
    expect(text).toContain("gemini-3.1-flash-image");
    expect(text).toContain("gemini-3.1-flash-lite-image");
    expect(text).toContain("gemini-3-pro-image");
    expect(text).toContain(
      "to connect: google on the Accounts page (Admin → Accounts & Pools), or with the `providers` tool",
    );
    expect(text).toContain(
      "to connect: openai on the Accounts page (Admin → Accounts & Pools), or with the `providers` tool",
    );
    // A key in the environment is never the way to a provider.
    expect(text).not.toMatch(/_API_KEY/);
    expect(text).toContain("editing up to 5 refs");
    expect(text).toContain("aspect ratios 1:1, 16:9");
    expect(result).toMatchObject({
      details: {
        providers: expect.arrayContaining([
          expect.objectContaining({
            id: "google",
            defaultModel: "gemini-3.1-flash-image",
            models: expect.arrayContaining([
              "gemini-3.1-flash-image",
              "gemini-3.1-flash-lite-image",
              "gemini-3-pro-image",
            ]),
            capabilities: expect.objectContaining({
              edit: expect.objectContaining({
                enabled: true,
                maxInputImages: 5,
              }),
            }),
          }),
          expect.objectContaining({ id: "openai", connected: false }),
        ]),
      },
    });
  });

  it("marks providers connected vs not connected", async () => {
    // OpenAI is not connected in this case.
    access.state.delete("openai");
    stubImageGenerationProviders();
    access.state.set("google", "ok");

    const tool = createImageGenerateTool({ config: {} });
    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    const result = await tool.execute("call-list-status", { action: "list" });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";

    // google is connected; openai is not.
    expect(text).toContain("google (default gemini-3.1-flash-image) -- connected");
    expect(text).toContain("openai (default gpt-image-1) -- not connected");
    expect(text).toContain('Only "connected" providers can generate now (google)');
    expect(result).toMatchObject({
      details: {
        providers: expect.arrayContaining([
          expect.objectContaining({ id: "google", connected: true }),
          expect.objectContaining({ id: "openai", connected: false }),
        ]),
      },
    });
  });

  it("skips auth hints for prototype-like provider ids", async () => {
    vi.spyOn(imageGenerationRuntime, "listRuntimeImageGenerationProviders").mockReturnValue([
      {
        id: "__proto__",
        defaultModel: "proto-v1",
        models: ["proto-v1"],
        capabilities: {
          generate: {
            maxCount: 1,
          },
          edit: {
            enabled: false,
            maxInputImages: 0,
          },
        },
        generateImage: vi.fn(async () => {
          throw new Error("not used");
        }),
      },
    ]);

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "__proto__/proto-v1",
            },
          },
        },
      },
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    const result = await tool.execute("call-list-proto", { action: "list" });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";

    expect(text).toContain("__proto__ (default proto-v1)");
    expect(text).not.toContain("auth: set");
    expect(result).toMatchObject({
      details: {
        providers: [expect.objectContaining({ id: "__proto__", connected: false })],
      },
    });
  });

  it("rejects provider-specific edit limits before runtime", async () => {
    access.state.set("fal", "ok");
    vi.spyOn(imageGenerationRuntime, "listRuntimeImageGenerationProviders").mockReturnValue([
      {
        id: "fal",
        defaultModel: "fal-ai/flux/dev",
        models: ["fal-ai/flux/dev", "fal-ai/flux/dev/image-to-image"],
        capabilities: {
          generate: {
            maxCount: 4,
            supportsSize: true,
            supportsAspectRatio: true,
            supportsResolution: true,
          },
          edit: {
            enabled: true,
            maxInputImages: 1,
            supportsSize: true,
            supportsAspectRatio: false,
            supportsResolution: true,
          },
        },
        generateImage: vi.fn(async () => {
          throw new Error("not used");
        }),
      },
    ]);
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage");
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
      kind: "image",
      buffer: Buffer.from("input-image"),
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "fal/fal-ai/flux/dev",
            },
          },
        },
      },
      workspaceDir: process.cwd(),
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    await expect(
      tool.execute("call-fal-edit", {
        prompt: "combine",
        images: ["./fixtures/a.png", "./fixtures/b.png"],
      }),
    ).rejects.toThrow("fal edit supports at most 1 reference image");
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("rejects unsupported provider-specific edit aspect ratio overrides before runtime", async () => {
    access.state.set("fal", "ok");
    vi.spyOn(imageGenerationRuntime, "listRuntimeImageGenerationProviders").mockReturnValue([
      {
        id: "fal",
        defaultModel: "fal-ai/flux/dev",
        models: ["fal-ai/flux/dev", "fal-ai/flux/dev/image-to-image"],
        capabilities: {
          generate: {
            maxCount: 4,
            supportsSize: true,
            supportsAspectRatio: true,
            supportsResolution: true,
          },
          edit: {
            enabled: true,
            maxInputImages: 1,
            supportsSize: true,
            supportsAspectRatio: false,
            supportsResolution: true,
          },
          geometry: {
            aspectRatios: ["1:1", "16:9"],
          },
        },
        generateImage: vi.fn(async () => {
          throw new Error("not used");
        }),
      },
    ]);
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage");
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
      kind: "image",
      buffer: Buffer.from("input-image"),
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "fal/fal-ai/flux/dev",
            },
          },
        },
      },
      workspaceDir: process.cwd(),
    });

    expect(tool).not.toBeNull();
    if (!tool) {
      throw new Error("expected image_generate tool");
    }

    await expect(
      tool.execute("call-fal-aspect", {
        prompt: "edit",
        image: "./fixtures/a.png",
        aspectRatio: "16:9",
      }),
    ).rejects.toThrow("fal edit does not support aspectRatio overrides");
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("routes around a configured-but-unkeyed default to a connected provider that supports the request", async () => {
    // OpenAI is not connected in this case.
    access.state.delete("openai");
    // The reported bug: config pins openai (no key, no aspectRatio support)
    // while google is keyed. aspectRatio with no pinned model must neither
    // report "aspectRatio unsupported" nor "no API key" -- it must generate.
    access.state.set("google", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "google",
      model: "gemini-3.1-flash-image",
      attempts: [],
      images: [{ buffer: Buffer.from("png-out"), mimeType: "image/png", fileName: "out.png" }],
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/out.png",
      id: "out.png",
      size: 7,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    const result = await tool.execute("call-reroute", {
      prompt: "a wide landscape",
      aspectRatio: "3:2",
    });

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ aspectRatio: "3:2", modelOverride: undefined }),
    );
    const selection = (
      result.details as {
        selection: {
          pinned: boolean;
          candidates: string[];
          excluded?: Array<{ ref: string; reason: string }>;
        };
      }
    ).selection;
    expect(selection.pinned).toBe(false);
    // openai was excluded for capability, and the runtime chain leads with a
    // provider that can actually honor aspectRatio: Google, at its catalogue
    // image default (the first image row, Nano Banana 2.1).
    expect(selection.candidates[0]).toBe("google/gemini-nano-banana-2.1");
    // The placed OpenAI row's provider is not connected, so the list passes it over: it is no candidate at all.
    expect(selection.candidates.some((ref) => ref.startsWith("openai/"))).toBe(false);
  });

  it("tells the caller to drop the parameter, not to switch provider, when the selected model is excluded", async () => {
    // The wording is the whole fix. On mai 2026-08-14 the runtime correctly
    // refused to swap, then the agent read the generic "google supports
    // aspectRatio" line as a menu and switched anyway -- the operator had to ask
    // for GPT by name. Keeping their chosen model must read as the default move.
    access.state.set("openai", "ok");
    access.state.set("google", "ok");

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    const error = await tool.execute("call-blocked", { prompt: "a wide landscape", aspectRatio: "3:2" }).then(
      () => undefined,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );

    expect(error).toBeDefined();
    const text = error ?? "";
    expect(text).toMatch(/does not support aspectRatio/i);
    // Names the selection and the preferred remedy...
    expect(text).toMatch(/openai\/gpt-image-\d is the image model the user selected/i);
    expect(text).toMatch(/PREFERRED: retry without that parameter/i);
    expect(text).toMatch(/NOT sent to another provider/i);
    // ...and any alternatives are CONDITIONED on the user wanting that geometry,
    // never presented as the bare "Connected providers: ..." menu that an agent
    // reads as permission to switch.
    expect(text).not.toMatch(/\bConnected providers: /);
    expect(text).toMatch(/If they do want it, these connected providers support it/i);
  });

  it("reports the credential problem, never a parameter error, when no provider has a key", async () => {
    // OpenAI is not connected in this case.
    access.state.delete("openai");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage");

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    const result = await tool.execute("call-no-keys", {
      prompt: "a wide landscape",
      aspectRatio: "3:2",
    });

    expect(result).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Image generation is not configured") }],
      details: { unconfigured: true },
    });
    expect((result.content[0] as { text: string }).text).not.toContain("aspectRatio");
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("explains what connected providers support when parameters fit none of them", async () => {
    // Only openai is keyed; aspectRatio is requested. The parameter error is
    // now legitimate (credentials are fine) and must say what openai takes.
    access.state.set("openai", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage");

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    await expect(tool.execute("call-openai-only-aspect", { prompt: "wide", aspectRatio: "3:2" })).rejects.toThrow(
      /openai generate does not support aspectRatio overrides/,
    );
    await expect(tool.execute("call-openai-only-aspect-2", { prompt: "wide", aspectRatio: "3:2" })).rejects.toThrow(
      /openai supports size \(1024x1024, 1024x1536, 1536x1024\)/,
    );
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("lets the runtime report the credential failure for a pinned unkeyed model instead of a parameter error", async () => {
    // OpenAI is not connected in this case.
    access.state.delete("openai");
    // openai is pinned without fallback and has no key; google is keyed. The
    // parameter must NOT be validated first (that hid the real cause), and the
    // pinned model must not be silently substituted.
    access.state.set("google", "ok");
    const keyError = new Error(
      'No API key found for provider "openai". You are authenticated with OpenAI Codex OAuth.',
    );
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockRejectedValue(keyError);

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    await expect(
      tool.execute("call-pinned-unkeyed", {
        prompt: "wide",
        model: "openai/gpt-image-1",
        aspectRatio: "3:2",
      }),
    ).rejects.toThrow(/No API key found for provider "openai"/);
    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        modelOverride: "openai/gpt-image-1",
        allowFallback: false,
        aspectRatio: "3:2",
      }),
    );
  });

  it("does not reject a pinned no-resolution model over an INFERRED resolution", async () => {
    // The openai-codex shape: edit-capable, no resolution support. Before the
    // planRequest fix the pinned pre-flight validated the inferred resolution
    // as if the caller had requested it and threw "does not support resolution
    // overrides." on calls that never passed one (tenant-1a2b3c4e, 2026-08-14).
    const pluginRegistry = createEmptyPluginRegistry();
    const editGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("png-out"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "plugin-edit",
      pluginName: "Plugin Edit",
      source: "test",
      provider: {
        id: "plugin-edit",
        defaultModel: "edit-v1",
        capabilities: { generate: {}, edit: { enabled: true, maxInputImages: 3 } },
        generateImage: editGenerate,
      },
    });
    setActivePluginRegistry(pluginRegistry);
    try {
      vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
        kind: "image",
        buffer: Buffer.from("input-image"),
        contentType: "image/png",
      });
      // Long edge >= 1500 infers a 2K resolution the pinned model cannot honor.
      vi.spyOn(imageOps, "getImageMetadata").mockResolvedValue({ width: 1536, height: 1024 });
      vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
        path: "/tmp/edited.png",
        id: "edited.png",
        size: 7,
        contentType: "image/png",
      });

      access.state.set("plugin-edit", "ok");
      const tool = createImageGenerateTool({
        config: {
          models: {
            providers: {
              "plugin-edit": { baseUrl: "https://plugin-edit.example/v1", models: [] },
            },
          },
          agents: { defaults: { imageGenerationModel: { primary: "plugin-edit/edit-v1" } } },
        },
        workspaceDir: process.cwd(),
      });
      expect(tool).not.toBeNull();
      if (!tool) {
        throw new Error("expected image_generate tool");
      }

      await tool.execute("call-pinned-inferred", {
        prompt: "add a third person to the poster",
        model: "plugin-edit/edit-v1",
        image: "./fixtures/reference.png",
      });

      // The runtime drops the unhonorable inferred hint for this candidate.
      expect(editGenerate).toHaveBeenCalledWith(expect.objectContaining({ resolution: undefined }));
    } finally {
      setActivePluginRegistry(createEmptyPluginRegistry());
    }
  });

  it("still validates parameters for a pinned model whose provider is keyed", async () => {
    access.state.set("openai", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage");

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    await expect(
      tool.execute("call-pinned-keyed-aspect", {
        prompt: "wide",
        model: "openai/gpt-image-1",
        aspectRatio: "3:2",
      }),
    ).rejects.toThrow("openai generate does not support aspectRatio overrides.");
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("generates on an openai-only-keyed instance for servable requests (AC5 openai branch)", async () => {
    access.state.set("openai", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "openai",
      model: "gpt-image-1",
      attempts: [],
      images: [{ buffer: Buffer.from("png-out"), mimeType: "image/png", fileName: "out.png" }],
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/out.png",
      id: "out.png",
      size: 7,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "openai/gpt-image-1",
            },
          },
        },
      },
    });

    const bare = await tool.execute("call-openai-only-bare", { prompt: "a cat" });
    const sized = await tool.execute("call-openai-only-size", {
      prompt: "a cat",
      size: "1536x1024",
    });
    expect(generateImage).toHaveBeenCalledTimes(2);

    for (const result of [bare, sized]) {
      const selection = (result.details as { selection: { pinned: boolean; candidates: string[] } }).selection;
      expect(selection.pinned).toBe(false);
      // The placed row, as its successor when the catalogue superseded the id.
      expect(selection.candidates[0]).toMatch(/^openai\/gpt-image-\d$/);
    }
  });

  it("leads with the parameter issue for a connected custom connection, not a false credential error", async () => {
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage");
    access.state.set("myhost", "ok");

    const tool = createImageGenerateTool({
      config: {
        models: {
          providers: {
            myhost: {
              baseUrl: "https://myhost.example/v1",
              models: [],
              api: "openai-completions",
            },
          },
        },
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "myhost/img-x",
            },
          },
        },
      },
    });

    // The custom connection is connected; only aspectRatio is unsupported. The
    // old defect class inverted: this must NEVER claim "no provider is
    // connected" / return the unconfigured result.
    await expect(tool.execute("call-custom-aspect", { prompt: "wide", aspectRatio: "3:2" })).rejects.toThrow(
      /myhost generate does not support aspectRatio overrides/,
    );
    await expect(tool.execute("call-custom-aspect-2", { prompt: "wide", aspectRatio: "3:2" })).rejects.toThrow(
      /myhost supports size/,
    );
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("passes host-dependent sizes through for pinned custom connections instead of enforcing an allowlist", async () => {
    access.state.set("myhost", "ok");
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "myhost",
      model: "dall-e-3",
      attempts: [],
      images: [{ buffer: Buffer.from("png-out"), mimeType: "image/png", fileName: "out.png" }],
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/out.png",
      id: "out.png",
      size: 7,
      contentType: "image/png",
    });

    const tool = createImageGenerateTool({
      config: {
        models: {
          providers: {
            myhost: {
              baseUrl: "https://myhost.example/v1",
              models: [],
              api: "openai-completions",
            },
          },
        },
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "myhost/dall-e-3",
            },
          },
        },
      },
    });

    // 1792x1024 is valid for dall-e-3 hosts; the generic adapter passes size
    // through verbatim, so no local allowlist may reject it.
    await tool.execute("call-custom-size", {
      prompt: "wide",
      model: "myhost/dall-e-3",
      size: "1792x1024",
    });
    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ modelOverride: "myhost/dall-e-3", size: "1792x1024" }),
    );
  });

  it("excludes router-parent connections (cliproxy) from custom action=list discovery while keeping standalone custom OpenAI-Images hosts", async () => {
    stubImageGenerationProviders();
    access.state.set("cliproxy", "ok");
    access.state.set("myimages", "ok");
    const discoverSpy = vi
      .spyOn(openaiCompatibleProvider, "discoverCustomImageModels")
      .mockImplementation(async ({ providerId }) => ({
        baseUrl: providerId === "cliproxy" ? "http://127.0.0.1:8317/v1" : "https://images.example/v1",
        imageModels: providerId === "cliproxy" ? ["a6/gpt-image-2", "a8/gemini-3.1-flash-image"] : ["flux-custom"],
        otherModels: [],
      }));

    const tool = createImageGenerateTool({
      config: {
        models: {
          providers: {
            cliproxy: {
              baseUrl: "http://127.0.0.1:8317/v1",
              api: "openai-completions",
              models: [],
            },
            myimages: {
              baseUrl: "https://images.example/v1",
              api: "openai-completions",
              models: [],
            },
          },
        },
      },
    });

    const result = await tool.execute("call-list-no-router", { action: "list" });
    const text = (result.content?.[0] as { text: string } | undefined)?.text ?? "";

    expect(discoverSpy).toHaveBeenCalledTimes(1);
    expect(discoverSpy).toHaveBeenCalledWith(expect.objectContaining({ providerId: "myimages" }));
    expect(text).toContain("myimages (custom OpenAI-compatible @ https://images.example/v1)");
    expect(text).toContain("flux-custom");
    expect(text).not.toContain("cliproxy");
    expect(text).not.toContain("a6/gpt-image-2");
    expect(text).not.toContain("a8/gemini-3.1-flash-image");
  });

  it("honours an explicit operator pick for a blocked image model even when agentsMayAsk is off, and still refuses unmentioned picks", async () => {
    access.state.set("xai", "ok");
    const agentDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "image-gen-c1-"));
    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "xai",
      model: "grok-imagine-image-2.0",
      attempts: [],
      images: [{ buffer: Buffer.from("png-xai"), mimeType: "image/png", fileName: "xai.png" }],
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/xai.png",
      id: "xai.png",
      size: 7,
      contentType: "image/png",
    });
    vi.spyOn(imageGenerationRuntime, "listRuntimeImageGenerationProviders").mockReturnValue([
      {
        id: "xai",
        defaultModel: "grok-imagine-image-2.0",
        models: ["grok-imagine-image-2.0"],
        capabilities: {
          generate: { maxCount: 4, supportsAspectRatio: true, supportsResolution: true },
          edit: { enabled: false, maxInputImages: 0 },
        },
        generateImage: vi.fn(async () => {
          throw new Error("not used");
        }),
      },
    ]);

    setAgentsMayAskOutsideRouting(false);
    await writeKindLists("image-generation", {
      routable: ["openai/gpt-image-1"],
      notRoutable: ["xai/grok-imagine-image-2.0"],
    });

    const releaseMention = holdRunOperatorText("run-c1-xai-explicit", "Use xai for this poster.");
    try {
      const tool = createImageGenerateToolRaw({
        config: {},
        agentDir,
        sessionKey: "agent:main:aa:c1",
        runId: "run-c1-xai-explicit",
      });
      await tool.execute("call-c1-allowed", { prompt: "a retro poster", model: "xai/grok-imagine-image-2.0" });
      expect(generateImage).toHaveBeenCalledWith(
        expect.objectContaining({ modelOverride: "xai/grok-imagine-image-2.0" }),
      );
    } finally {
      releaseMention();
    }

    generateImage.mockClear();
    const releaseSilent = holdRunOperatorText("run-c1-xai-unmentioned", "Make a retro poster.");
    try {
      const tool = createImageGenerateToolRaw({
        config: {},
        agentDir,
        sessionKey: "agent:main:aa:c1",
        runId: "run-c1-xai-unmentioned",
      });
      const err = await tool
        .execute("call-c1-refused", { prompt: "a retro poster", model: "xai/grok-imagine-image-2.0" })
        .catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("Routing & Models → Other Uses → Images");
      expect((err as Error).message).not.toContain("model picker");
      expect(generateImage).not.toHaveBeenCalled();
    } finally {
      releaseSilent();
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("advertises xAI reference-image editing up to 5 refs in action=list and routes xAI edit calls", async () => {
    access.state.clear();
    access.state.set("xai", "ok");

    const tool = createImageGenerateTool({
      config: {
        agents: {
          defaults: {
            imageGenerationModel: {
              primary: "xai/grok-imagine-image-2.0",
            },
          },
        },
      },
      workspaceDir: process.cwd(),
    });
    const listResult = await tool.execute("call-list-xai", { action: "list" });
    const listText = (listResult.content?.[0] as { text: string } | undefined)?.text ?? "";

    expect(listText).toMatch(/xai \(default grok-imagine-image-2\.0\) -- connected/);
    expect(listText).toContain(
      "editing up to 5 refs; resolutions 1K/2K; aspect ratios 1:1, 16:9, 9:16, 4:3, 3:4, 2:3, 3:2",
    );
    expect(listResult).toMatchObject({
      details: {
        providers: expect.arrayContaining([
          expect.objectContaining({
            id: "xai",
            connected: true,
            capabilities: expect.objectContaining({
              edit: expect.objectContaining({
                enabled: true,
                maxCount: 4,
                maxInputImages: 5,
                supportsAspectRatio: true,
                supportsResolution: true,
              }),
            }),
          }),
        ]),
      },
    });

    const generateImage = vi.spyOn(imageGenerationRuntime, "generateImage").mockResolvedValue({
      provider: "xai",
      model: "grok-imagine-image-2.0",
      attempts: [],
      images: [{ buffer: Buffer.from("edited-out"), mimeType: "image/jpeg", fileName: "image-1.jpg" }],
    });
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
      kind: "image",
      buffer: Buffer.from("photo-bytes"),
      contentType: "image/jpeg",
    });
    vi.spyOn(imageOps, "getImageMetadata").mockResolvedValue({
      width: 2048,
      height: 1365,
    });
    vi.spyOn(mediaStore, "saveMediaBuffer").mockResolvedValue({
      path: "/tmp/xai-edited.jpg",
      id: "xai-edited.jpg",
      size: 10,
      contentType: "image/jpeg",
    });

    await tool.execute("call-xai-edit", {
      prompt: "Combine both photos at sunset",
      model: "xai/grok-imagine-image-2.0",
      images: ["./fixtures/ref-1.jpg", "./fixtures/ref-2.jpg"],
      aspectRatio: "3:2",
    });

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        modelOverride: "xai/grok-imagine-image-2.0",
        aspectRatio: "3:2",
        resolution: "2K",
        resolutionInferred: true,
        inputImages: [
          expect.objectContaining({ buffer: Buffer.from("photo-bytes"), mimeType: "image/jpeg" }),
          expect.objectContaining({ buffer: Buffer.from("photo-bytes"), mimeType: "image/jpeg" }),
        ],
      }),
    );
  });
});

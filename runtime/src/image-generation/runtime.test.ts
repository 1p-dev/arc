import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { curatedImageModelIdsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { placeKindRowsFromConfig } from "../test-utils/kind-lists.js";
import { imageGenerationRefusal } from "./refusal.js";

// The provider access seam, as each case connects a provider: image generation
// takes a provider's key from its connection only (one-provider-connection, phase 5).
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">(),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

let generateImage: typeof import("./runtime.js").generateImage;
let listRuntimeImageGenerationProviders: typeof import("./runtime.js").listRuntimeImageGenerationProviders;

describe("image-generation runtime helpers", () => {
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    access.state.clear();
    access.calls.length = 0;
    vi.resetModules();
    const runtime = await import("./runtime.js");
    listRuntimeImageGenerationProviders = runtime.listRuntimeImageGenerationProviders;
    // The old one-pick settings a case names are read into the Image Models lists, as the upgrade seed does.
    generateImage = async (params) => {
      await placeKindRowsFromConfig(params.cfg);
      return await runtime.generateImage(params);
    };
    // Candidate planning is connection-aware, and an environment key is never a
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

  it("generates images through the active image-generation registry", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const authStore = { version: 1, profiles: {} } as const;
    let seenAuthStore: unknown;
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "image-plugin",
      pluginName: "Image Plugin",
      source: "test",
      provider: {
        id: "image-plugin",
        capabilities: {
          generate: {},
          edit: { enabled: false },
        },
        async generateImage(req) {
          seenAuthStore = req.authStore;
          return {
            images: [
              {
                buffer: Buffer.from("png-bytes"),
                mimeType: "image/png",
                fileName: "sample.png",
              },
            ],
            model: "img-v1",
          };
        },
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      agents: {
        defaults: {
          imageGenerationModel: {
            primary: "image-plugin/img-v1",
          },
        },
      },
    } as PlayerOneConfig;

    access.state.set("image-plugin", "ok");
    const result = await generateImage({
      cfg,
      prompt: "draw a cat",
      agentDir: "/tmp/agent",
      authStore,
    });

    expect(result.provider).toBe("image-plugin");
    expect(result.model).toBe("img-v1");
    expect(result.attempts).toEqual([]);
    expect(seenAuthStore).toEqual(authStore);
    expect(result.images).toEqual([
      {
        buffer: Buffer.from("png-bytes"),
        mimeType: "image/png",
        fileName: "sample.png",
      },
    ]);
  });

  it("lists runtime image-generation providers from the active registry", () => {
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "image-plugin",
      pluginName: "Image Plugin",
      source: "test",
      provider: {
        id: "image-plugin",
        defaultModel: "img-v1",
        models: ["img-v1", "img-v2"],
        capabilities: {
          generate: {
            supportsResolution: true,
          },
          edit: {
            enabled: true,
            maxInputImages: 3,
          },
          geometry: {
            resolutions: ["1K", "2K"],
          },
        },
        generateImage: async () => ({
          images: [{ buffer: Buffer.from("x"), mimeType: "image/png" }],
        }),
      },
    });
    setActivePluginRegistry(pluginRegistry);

    // The bundled fal/google/openai built-ins are always present now, so assert
    // on the active-registry provider specifically rather than the whole list.
    expect(listRuntimeImageGenerationProviders().find((provider) => provider.id === "image-plugin")).toMatchObject({
      id: "image-plugin",
      defaultModel: "img-v1",
      models: ["img-v1", "img-v2"],
      capabilities: {
        generate: {
          supportsResolution: true,
        },
        edit: {
          enabled: true,
          maxInputImages: 3,
        },
        geometry: {
          resolutions: ["1K", "2K"],
        },
      },
    });
  });

  it("explains native image-generation config and provider auth when no model is configured", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.imageGenerationProviders.push(
      {
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-3-pro-image",
          capabilities: {
            generate: {},
            edit: { enabled: false },
          },
          generateImage: async () => ({
            images: [{ buffer: Buffer.from("x"), mimeType: "image/png" }],
          }),
        },
      },
      {
        pluginId: "openai",
        pluginName: "OpenAI",
        source: "test",
        provider: {
          id: "openai",
          defaultModel: "gpt-image-1",
          capabilities: {
            generate: {},
            edit: { enabled: false },
          },
          generateImage: async () => ({
            images: [{ buffer: Buffer.from("x"), mimeType: "image/png" }],
          }),
        },
      },
    );
    setActivePluginRegistry(pluginRegistry);

    // Sample provider is whatever lists first (the fal built-in now), so assert
    // the stable prefix rather than a specific provider/model.
    await expect(generateImage({ cfg: {} as PlayerOneConfig, prompt: "draw a cat" })).rejects.toThrow(
      "No image-generation provider is connected",
    );
    // The way to a provider is its connection, never a key in the environment.
    await expect(generateImage({ cfg: {} as PlayerOneConfig, prompt: "draw a cat" })).rejects.toThrow(
      "Connect one on the Accounts page",
    );

    const failure = await generateImage({ cfg: {} as PlayerOneConfig, prompt: "draw a cat" }).catch(
      (error: unknown) => error,
    );
    expect(String(failure)).not.toMatch(/_API_KEY|FAL_KEY/);
  });

  it("does not crash on prototype-like provider ids in auth hints", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "proto-provider",
      pluginName: "Proto Provider",
      source: "test",
      provider: {
        id: "__proto__",
        defaultModel: "proto-v1",
        capabilities: {
          generate: {},
          edit: { enabled: false },
        },
        generateImage: async () => ({
          images: [{ buffer: Buffer.from("x"), mimeType: "image/png" }],
        }),
      },
    });
    setActivePluginRegistry(pluginRegistry);

    await expect(generateImage({ cfg: {} as PlayerOneConfig, prompt: "draw a cat" })).rejects.toThrow(
      "No image-generation provider is connected",
    );
  });

  it("reports a pinned model's failure instead of silently swapping to the default", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "google",
      pluginName: "Google",
      source: "test",
      provider: {
        id: "google",
        defaultModel: "gemini-3-pro-image",
        capabilities: { generate: {}, edit: { enabled: false } },
        generateImage: async () => ({
          images: [{ buffer: Buffer.from("x"), mimeType: "image/png" }],
        }),
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      agents: {
        defaults: { imageGenerationModel: { primary: "google/gemini-3-pro-image" } },
      },
    } as PlayerOneConfig;

    access.state.set("google", "ok");
    // Pinned to an unavailable provider with no opt-in: the failure is reported,
    // NOT silently swapped for the configured google default.
    await expect(generateImage({ cfg, prompt: "draw a cat", modelOverride: "madeup/model-x" })).rejects.toThrow(
      /madeup/,
    );

    // allowFallback re-enables the configured chain, so google serves.
    const result = await generateImage({
      cfg,
      prompt: "draw a cat",
      modelOverride: "madeup/model-x",
      allowFallback: true,
    });
    expect(result.provider).toBe("google");
  });

  it("falls through a configured-but-unkeyed default to a connected provider", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const openaiGenerate = vi.fn(async () => {
      throw new Error('No API key found for provider "openai".');
    });
    const googleGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("g"), mimeType: "image/png" }],
      model: "gemini-test-1",
    }));
    pluginRegistry.imageGenerationProviders.push(
      {
        pluginId: "openai",
        pluginName: "OpenAI",
        source: "test",
        provider: {
          id: "openai",
          defaultModel: "gpt-image-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: openaiGenerate,
        },
      },
      {
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-test-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: googleGenerate,
        },
      },
    );
    setActivePluginRegistry(pluginRegistry);
    access.state.set("google", "ok");

    // The configured default is not connected; only google is. The bare
    // request must still succeed instead of dying on openai's missing connection.
    const cfg = {
      agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } } },
    } as PlayerOneConfig;

    const result = await generateImage({ cfg, prompt: "draw a cat" });
    expect(result.provider).toBe("google");
    expect(googleGenerate).toHaveBeenCalledOnce();
    // The placed row's provider is not connected, so the list passes it over: nothing is attempted on it.
    expect(openaiGenerate).not.toHaveBeenCalled();
    expect(result.attempts).toEqual([]);
    // The runtime refuses a candidate whose connection cannot serve before it calls the adapter.
    expect(openaiGenerate).not.toHaveBeenCalled();
  });

  it("skips providers that cannot honor requested parameters instead of generating wrong geometry", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const openaiGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("o"), mimeType: "image/png" }],
    }));
    const googleGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("g"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push(
      {
        pluginId: "openai",
        pluginName: "OpenAI",
        source: "test",
        provider: {
          id: "openai",
          defaultModel: "gpt-image-1",
          capabilities: {
            generate: { supportsSize: true, supportsAspectRatio: false },
            edit: { enabled: false },
          },
          generateImage: openaiGenerate,
        },
      },
      {
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-test-1",
          capabilities: {
            generate: { supportsAspectRatio: true },
            edit: { enabled: false },
            geometry: { aspectRatios: ["1:1", "3:2"] },
          },
          generateImage: googleGenerate,
        },
      },
    );
    setActivePluginRegistry(pluginRegistry);
    // BOTH providers are keyed: the exclusion under test is capability, not auth.
    access.state.set("openai", "ok");
    access.state.set("google", "ok");

    const cfg = {
      agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } } },
    } as PlayerOneConfig;

    // openai ignores aspectRatio, so attempting it would have produced a square
    // image silently -- it must not be called at all. But google must not be
    // silently substituted either: openai/gpt-image-1 is the SELECTED model, and
    // quietly serving the prompt from another provider bills a different account
    // and returns a different model's work with no way to notice. Fail, and let
    // the caller drop the parameter or pin something else on purpose.
    await expect(generateImage({ cfg, prompt: "draw a cat", aspectRatio: "3:2" })).rejects.toThrow(
      /openai generate does not support aspectRatio/i,
    );
    expect(openaiGenerate).not.toHaveBeenCalled();
    expect(googleGenerate).not.toHaveBeenCalled();
  });

  it("still uses an OPERATOR-CONFIGURED fallback when the primary cannot honor the request", async () => {
    // The block above is about OUR suggestions, not the operator's own chain: a
    // fallback they configured themselves is still their choice, so it serves.
    const pluginRegistry = createEmptyPluginRegistry();
    const openaiGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("o"), mimeType: "image/png" }],
    }));
    const googleGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("g"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push(
      {
        pluginId: "openai",
        pluginName: "OpenAI",
        source: "test",
        provider: {
          id: "openai",
          defaultModel: "gpt-image-1",
          capabilities: {
            generate: { supportsSize: true, supportsAspectRatio: false },
            edit: { enabled: false },
          },
          generateImage: openaiGenerate,
        },
      },
      {
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-test-1",
          capabilities: {
            generate: { supportsAspectRatio: true },
            edit: { enabled: false },
            geometry: { aspectRatios: ["1:1", "3:2"] },
          },
          generateImage: googleGenerate,
        },
      },
    );
    setActivePluginRegistry(pluginRegistry);
    access.state.set("openai", "ok");
    access.state.set("google", "ok");

    const cfg = {
      agents: {
        defaults: {
          imageGenerationModel: {
            primary: "openai/gpt-image-1",
            fallbacks: ["google/gemini-test-1"],
          },
        },
      },
    } as PlayerOneConfig;

    const result = await generateImage({ cfg, prompt: "draw a cat", aspectRatio: "3:2" });
    expect(result.provider).toBe("google");
    expect(openaiGenerate).not.toHaveBeenCalled();
  });

  it("names the credential problem, not the parameters, when no provider has a usable key", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "openai",
      pluginName: "OpenAI",
      source: "test",
      provider: {
        id: "openai",
        defaultModel: "gpt-image-1",
        capabilities: {
          generate: { supportsSize: true, supportsAspectRatio: false },
          edit: { enabled: false },
        },
        generateImage: async () => {
          throw new Error("must not be reached");
        },
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } } },
    } as PlayerOneConfig;

    // aspectRatio is unsupported by openai AND openai has no key. The key
    // problem must lead; the caller should never have to fix a parameter to
    // discover a missing credential.
    await expect(generateImage({ cfg, prompt: "draw a cat", aspectRatio: "3:2" })).rejects.toThrow(
      /no image-generation provider is connected/i,
    );
  });

  it("keeps a pinned unkeyed provider's failure loud instead of substituting a connected one", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const openaiGenerate = vi.fn(async () => {
      throw new Error('No API key found for provider "openai".');
    });
    const googleGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("g"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push(
      {
        pluginId: "openai",
        pluginName: "OpenAI",
        source: "test",
        provider: {
          id: "openai",
          defaultModel: "gpt-image-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: openaiGenerate,
        },
      },
      {
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-test-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: googleGenerate,
        },
      },
    );
    setActivePluginRegistry(pluginRegistry);
    access.state.set("google", "ok");

    await expect(
      generateImage({
        cfg: {} as PlayerOneConfig,
        prompt: "draw a cat",
        modelOverride: "openai/gpt-image-1",
      }),
    ).rejects.toThrow("OpenAI is not connected. Connect OpenAI on the Accounts page");
    expect(openaiGenerate).not.toHaveBeenCalled();
    expect(googleGenerate).not.toHaveBeenCalled();
  });

  it("serves via openai when it is the only keyed provider (AC5 openai branch)", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const openaiGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("o"), mimeType: "image/png" }],
      model: "gpt-image-1",
    }));
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "openai",
      pluginName: "OpenAI",
      source: "test",
      provider: {
        id: "openai",
        defaultModel: "gpt-image-1",
        capabilities: {
          generate: { supportsSize: true },
          edit: { enabled: false, maxCount: 0, maxInputImages: 0 },
        },
        generateImage: openaiGenerate,
      },
    });
    setActivePluginRegistry(pluginRegistry);
    access.state.set("openai", "ok");

    const cfg = {
      agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-1" } } },
    } as PlayerOneConfig;

    const result = await generateImage({ cfg, prompt: "draw a cat", size: "1536x1024" });
    expect(result.provider).toBe("openai");
    expect(openaiGenerate).toHaveBeenCalledOnce();
    expect(result.attempts).toEqual([]);
  });

  it("a failure on the first row goes to the next row of the list: the list is the failover", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const googleGenerate = vi.fn(async () => {
      throw new Error("google refused this prompt (content policy)");
    });
    const openaiGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("o"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push(
      {
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-test-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: googleGenerate,
        },
      },
      {
        pluginId: "openai",
        pluginName: "OpenAI",
        source: "test",
        provider: {
          id: "openai",
          defaultModel: "gpt-image-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: openaiGenerate,
        },
      },
    );
    setActivePluginRegistry(pluginRegistry);
    // BOTH providers keyed; only google is placed. Its refusal is the provider's, and the list's next row serves.
    access.state.set("google", "ok");
    access.state.set("openai", "ok");

    const cfg = {
      agents: { defaults: { imageGenerationModel: { primary: "google/gemini-test-1" } } },
    } as PlayerOneConfig;

    const result = await generateImage({ cfg, prompt: "draw a cat" });
    expect(result.provider).toBe("openai");
    expect(result.attempts[0]).toMatchObject({
      provider: "google",
      error: "google refused this prompt (content policy)",
    });
    expect(openaiGenerate).toHaveBeenCalledOnce();
  });

  it("reports the parameter issue, not a credential problem, for a keyed custom connection", async () => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    const cfg = {
      models: {
        providers: {
          myhost: {
            baseUrl: "https://myhost.example/v1",
            models: [],
            api: "openai-completions",
            apiKey: "custom-test-key", // secret-scan-ok
          },
        },
      },
      agents: { defaults: { imageGenerationModel: { primary: "myhost/img-x" } } },
    } as PlayerOneConfig;

    // The custom connection IS connected; only the parameter is wrong. The error
    // must lead with the capability issue, never "no provider is connected".
    access.state.set("myhost", "ok");
    await expect(generateImage({ cfg, prompt: "draw a cat", aspectRatio: "3:2" })).rejects.toThrow(
      "myhost generate does not support aspectRatio overrides.",
    );
  });

  it("does not exclude providers over an INFERRED resolution", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const editGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("e"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "plugin-img",
      pluginName: "Plugin Img",
      source: "test",
      provider: {
        id: "plugin-img",
        defaultModel: "img-v1",
        // Edit-capable but declares no resolution support -- must stay
        // eligible when the resolution was inferred, not caller-requested.
        capabilities: { generate: {}, edit: { enabled: true, maxInputImages: 3 } },
        generateImage: editGenerate,
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      // plugin-img is connected (below), so the explicit-resolution control
      // yields the parameter error, not the credential one.
      models: {
        providers: {
          "plugin-img": { baseUrl: "https://plugin-img.example/v1", models: [], apiKey: "k" },
        },
      },
      agents: { defaults: { imageGenerationModel: { primary: "plugin-img/img-v1" } } },
    } as PlayerOneConfig;
    const inputImages = [{ buffer: Buffer.from("ref"), mimeType: "image/png" }];
    access.state.set("plugin-img", "ok");

    const result = await generateImage({
      cfg,
      prompt: "edit this",
      resolution: "1K",
      resolutionInferred: true,
      inputImages,
    });
    expect(result.provider).toBe("plugin-img");

    // Control: the SAME resolution requested explicitly is a real constraint
    // and still excludes the provider.
    await expect(generateImage({ cfg, prompt: "edit this", resolution: "1K", inputImages })).rejects.toThrow(
      "plugin-img edit does not support resolution overrides.",
    );

    // The eligible provider must not receive the hint it cannot honor -- the
    // serving call, not only selection, has to drop it (an inferred 2K used to
    // reach google's lite model verbatim and fail upstream with HTTP 400).
    expect(editGenerate).toHaveBeenCalledWith(expect.objectContaining({ resolution: undefined }));
  });

  it("drops an inferred resolution the serving MODEL cannot honor, keeps a supported one", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    const editGenerate = vi.fn(async () => ({
      images: [{ buffer: Buffer.from("e"), mimeType: "image/png" }],
    }));
    pluginRegistry.imageGenerationProviders.push({
      pluginId: "plugin-img",
      pluginName: "Plugin Img",
      source: "test",
      provider: {
        id: "plugin-img",
        defaultModel: "img-lite",
        capabilities: {
          generate: { supportsResolution: true },
          edit: { enabled: true, maxInputImages: 3, supportsResolution: true },
          geometry: { resolutions: ["1K", "2K"] },
          geometryByModel: { "img-lite": { resolutions: ["1K"] } },
        },
        generateImage: editGenerate,
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      models: {
        providers: {
          "plugin-img": { baseUrl: "https://plugin-img.example/v1", models: [], apiKey: "k" },
        },
      },
      agents: { defaults: { imageGenerationModel: { primary: "plugin-img/img-lite" } } },
    } as PlayerOneConfig;
    const inputImages = [{ buffer: Buffer.from("ref"), mimeType: "image/png" }];
    access.state.set("plugin-img", "ok");

    await generateImage({
      cfg,
      prompt: "edit this",
      resolution: "2K",
      resolutionInferred: true,
      inputImages,
    });
    expect(editGenerate).toHaveBeenCalledWith(expect.objectContaining({ resolution: undefined }));

    // An inferred resolution the model DOES support still reaches it.
    await generateImage({
      cfg,
      prompt: "edit this",
      resolution: "1K",
      resolutionInferred: true,
      inputImages,
    });
    expect(editGenerate).toHaveBeenLastCalledWith(expect.objectContaining({ resolution: "1K" }));

    // Control: the same 2K requested EXPLICITLY is a real constraint -- the
    // per-model geometry excludes the candidate instead of dropping the value.
    await expect(generateImage({ cfg, prompt: "edit this", resolution: "2K", inputImages })).rejects.toThrow(
      "plugin-img edit resolution must be one of 1K.",
    );
  });

  describe("a prompt the model declined to draw", () => {
    /** Registers a Google image provider whose `refuses` models decline every prompt, and gives it a key. */
    function googleRefusing(refuses: ReadonlySet<string>) {
      const calls: string[] = [];
      const pluginRegistry = createEmptyPluginRegistry();
      pluginRegistry.imageGenerationProviders.push({
        pluginId: "google",
        pluginName: "Google",
        source: "test",
        provider: {
          id: "google",
          defaultModel: "gemini-test-1",
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: async (req) => {
            const model = req.model ?? "";
            calls.push(model);
            if (refuses.has(model)) {
              throw imageGenerationRefusal(
                `Google declined to draw this prompt with ${model} (IMAGE_RECITATION).`,
                "IMAGE_RECITATION",
              );
            }
            return { images: [{ buffer: Buffer.from("img"), mimeType: "image/png" }], model };
          },
        },
      });
      setActivePluginRegistry(pluginRegistry);
      access.state.set("google", "ok");
      return calls;
    }

    /** The Images list with `allowed` switched on (used automatically), and nothing else placed. */
    const allowing = (allowed: string[]) => ({
      sources: {
        stored: () => ({ routable: [], notRoutable: [], allowed }),
        providerOrder: () => [],
        ignored: () => new Set<string>(),
      },
    });

    it("tries the provider's next row above the line when its lead was our own suggestion", async () => {
      const [lead, next] = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set([lead]));

      const result = await generateImage({
        cfg: {} as PlayerOneConfig,
        prompt: "a small plain red circle",
        kind: allowing([`google/${next}`]),
      });

      expect(calls).toEqual([lead, next]);
      expect(result).toMatchObject({ provider: "google", model: next });
      // The refusal is recorded, so the swap is visible.
      expect(result.attempts).toEqual([
        expect.objectContaining({ provider: "google", model: lead, error: expect.stringContaining("declined") }),
      ]);
    });

    it("never retries on a row below the line: the provider's other rows are offered, not picked by themselves", async () => {
      const [lead] = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set([lead]));

      await expect(
        generateImage({ cfg: {} as PlayerOneConfig, prompt: "a red circle", kind: allowing([]) }),
      ).rejects.toThrow(/declined/);
      expect(calls).toEqual([lead]);
    });

    it("tries each next row above the line at most once, and reports the refusal when every row declines", async () => {
      const rows = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set(rows));

      await expect(
        generateImage({
          cfg: {} as PlayerOneConfig,
          prompt: "a red circle",
          kind: allowing(rows.map((row) => `google/${row}`)),
        }),
      ).rejects.toThrow(/declined/);
      expect(calls).toEqual(rows);
    });

    it("never swaps a pinned model: its refusal reaches the caller", async () => {
      const [lead] = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set([lead]));

      await expect(
        generateImage({ cfg: {} as PlayerOneConfig, prompt: "a red circle", modelOverride: `google/${lead}` }),
      ).rejects.toThrow(`Google declined to draw this prompt with ${lead} (IMAGE_RECITATION).`);
      expect(calls).toEqual([lead]);
    });

    it("never swaps a model the operator chose for another of the same provider", async () => {
      const [lead] = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set([lead]));
      const cfg = { agents: { defaults: { imageGenerationModel: { primary: `google/${lead}` } } } } as PlayerOneConfig;

      await expect(generateImage({ cfg, prompt: "a red circle" })).rejects.toThrow(/declined/);
      expect(calls).toEqual([lead]);
    });

    // Frank, 2026-11-15: a model turned off for making images serves nothing there, named or not.
    const turningOff = (off: string[], allowed: string[] = []) => ({
      sources: {
        stored: () => ({ routable: [], notRoutable: [], allowed, off }),
        providerOrder: () => [],
        ignored: () => new Set<string>(),
      },
    });

    it("refuses a model turned off for making images when a call names it, and calls nothing", async () => {
      const [lead] = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set());

      await expect(
        generateImage({
          cfg: {} as PlayerOneConfig,
          prompt: "a red circle",
          modelOverride: `google/${lead}`,
          kind: turningOff([`google/${lead}`]),
        }),
      ).rejects.toThrow(`google/${lead} is turned off for making images`);
      expect(calls).toEqual([]);
    });

    it("never picks a model turned off for making images by itself: the next row draws", async () => {
      const [lead, next] = curatedImageModelIdsForProvider("google");
      const calls = googleRefusing(new Set());

      const result = await generateImage({
        cfg: {} as PlayerOneConfig,
        prompt: "a red circle",
        kind: turningOff([`google/${lead}`], [`google/${next}`]),
      });
      expect(calls).toEqual([next]);
      expect(result).toMatchObject({ provider: "google", model: next });
    });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";

const { loadPlayerOnePluginsMock, providersById } = vi.hoisted(() => ({
  loadPlayerOnePluginsMock: vi.fn(() => createEmptyPluginRegistry()),
  providersById: new Map<string, { id: string; type: string; meta?: { routerPanel?: unknown } }>(),
}));

vi.mock("../plugins/loader.js", () => ({
  loadPlayerOnePlugins: loadPlayerOnePluginsMock,
}));
vi.mock("../agents/providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/providers/store.js")>()),
  getProvider: (id: string) => providersById.get(id),
}));

let getImageGenerationProvider: typeof import("./provider-registry.js").getImageGenerationProvider;
let listImageGenerationProviders: typeof import("./provider-registry.js").listImageGenerationProviders;

describe("image-generation provider registry", () => {
  afterEach(() => {
    loadPlayerOnePluginsMock.mockReset();
    loadPlayerOnePluginsMock.mockReturnValue(createEmptyPluginRegistry());
    providersById.clear();
    resetPluginRuntimeStateForTest();
  });

  beforeEach(async () => {
    vi.resetModules();
    ({ getImageGenerationProvider, listImageGenerationProviders } = await import("./provider-registry.js"));
  });

  it("exposes the bundled built-in providers without loading plugins from disk", () => {
    expect(
      listImageGenerationProviders()
        .map((provider) => provider.id)
        .toSorted(),
    ).toEqual(["fal", "google", "openai", "openai-codex", "openrouter", "xai"]);
    expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
  });

  it("synthesizes a generic provider only for OpenAI-compatible custom connections", () => {
    const cfg = {
      models: {
        providers: {
          myimg: { baseUrl: "https://example.com/v1", api: "openai-completions" },
          azureish: { baseUrl: "https://my.openai.azure.com/v1", api: "openai-responses" },
          ollamaish: { baseUrl: "https://ollama.com", api: "ollama" },
          // An older build's second image endpoint (imageBaseUrl, retired) no longer opts a connection in.
          imgoverride: {
            baseUrl: "https://chat.test",
            api: "ollama",
            imageBaseUrl: "https://img.test/v1",
          },
        },
      },
    } as unknown as PlayerOneConfig;
    // A built-in still wins by id.
    expect(getImageGenerationProvider("openai", cfg)?.id).toBe("openai");
    // OpenAI-compatible custom connection -> generic adapter.
    const custom = getImageGenerationProvider("myimg", cfg);
    expect(custom?.id).toBe("myimg");
    expect(typeof custom?.generateImage).toBe("function");
    // openai-responses (Azure OpenAI) also speaks the Images API -> generic adapter.
    expect(getImageGenerationProvider("azureish", cfg)?.id).toBe("azureish");
    // ollama-native -> NOT an image provider.
    expect(getImageGenerationProvider("ollamaish", cfg)).toBeUndefined();
    // A custom connection generates at its own endpoint, on the OpenAI Images API only.
    expect(getImageGenerationProvider("imgoverride", cfg)).toBeUndefined();
    // A built-in provider that holds no chat or image rows (Deepgram transcribes) is never a custom image connection.
    expect(
      getImageGenerationProvider("deepgram", {
        models: { providers: { deepgram: { baseUrl: "https://api.deepgram.com/v1", api: "openai-completions" } } },
      } as unknown as PlayerOneConfig),
    ).toBeUndefined();
    // An unknown id with no connection -> nothing.
    expect(getImageGenerationProvider("nope", cfg)).toBeUndefined();
  });

  it("never synthesizes a generic image provider for router parents (cliproxy or custom-named cliproxy instance)", () => {
    providersById.set("cliproxy-2", { id: "cliproxy-2", type: "cliproxy" });
    const cfg = {
      models: {
        providers: {
          cliproxy: { baseUrl: "http://127.0.0.1:8317/v1", api: "openai-completions" },
          "cliproxy-2": { baseUrl: "http://127.0.0.1:8318/v1", api: "openai-completions" },
          myimg: { baseUrl: "https://example.com/v1", api: "openai-completions" },
        },
      },
    } as unknown as PlayerOneConfig;

    expect(getImageGenerationProvider("cliproxy", cfg)).toBeUndefined();
    expect(getImageGenerationProvider("cliproxy-2", cfg)).toBeUndefined();
    expect(getImageGenerationProvider("myimg", cfg)?.id).toBe("myimg");
  });

  it("uses active plugin providers without loading from disk", () => {
    const registry = createEmptyPluginRegistry();
    registry.imageGenerationProviders.push({
      pluginId: "custom-image",
      pluginName: "Custom Image",
      source: "test",
      provider: {
        id: "custom-image",
        label: "Custom Image",
        capabilities: {
          generate: {},
          edit: { enabled: false },
        },
        generateImage: async () => ({
          images: [{ buffer: Buffer.from("image"), mimeType: "image/png" }],
        }),
      },
    });
    setActivePluginRegistry(registry);

    const provider = getImageGenerationProvider("custom-image");

    expect(provider?.id).toBe("custom-image");
    expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
  });

  it("ignores prototype-like provider ids and aliases", () => {
    const registry = createEmptyPluginRegistry();
    registry.imageGenerationProviders.push(
      {
        pluginId: "blocked-image",
        pluginName: "Blocked Image",
        source: "test",
        provider: {
          id: "__proto__",
          aliases: ["constructor", "prototype"],
          capabilities: {
            generate: {},
            edit: { enabled: false },
          },
          generateImage: async () => ({
            images: [{ buffer: Buffer.from("image"), mimeType: "image/png" }],
          }),
        },
      },
      {
        pluginId: "safe-image",
        pluginName: "Safe Image",
        source: "test",
        provider: {
          id: "safe-image",
          aliases: ["safe-alias", "constructor"],
          capabilities: {
            generate: {},
            edit: { enabled: false },
          },
          generateImage: async () => ({
            images: [{ buffer: Buffer.from("image"), mimeType: "image/png" }],
          }),
        },
      },
    );
    setActivePluginRegistry(registry);

    const ids = listImageGenerationProviders().map((provider) => provider.id);
    expect(ids).toContain("safe-image");
    expect(ids).not.toContain("__proto__");
    expect(ids).not.toContain("constructor");
    expect(ids).not.toContain("prototype");
    expect(getImageGenerationProvider("__proto__")).toBeUndefined();
    expect(getImageGenerationProvider("constructor")).toBeUndefined();
    expect(getImageGenerationProvider("safe-alias")?.id).toBe("safe-image");
  });
});

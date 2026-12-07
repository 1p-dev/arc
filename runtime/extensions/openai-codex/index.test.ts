import { describe, expect, it } from "vitest";
import { createTestPluginApi } from "../../test/helpers/extensions/plugin-api.js";
import plugin from "./index.js";
import { buildOpenAICodexProviderPlugin } from "./openai-codex-provider.js";

describe("openai-codex plugin", () => {
  it("registers the expected Codex provider surfaces", () => {
    const providers: Array<{ id: string }> = [];
    const mediaProviders: Array<{ id: string }> = [];
    const imageProviders: Array<{ id: string }> = [];

    plugin.register(
      createTestPluginApi({
        id: "openai-codex",
        name: "OpenAI Codex Provider",
        source: "test",
        config: {},
        runtime: {} as never,
        registerProvider: (provider) => {
          providers.push(provider);
        },
        registerMediaUnderstandingProvider: (provider) => {
          mediaProviders.push(provider);
        },
        registerImageGenerationProvider: (provider) => {
          imageProviders.push(provider);
        },
      }),
    );

    expect(providers.map((provider) => provider.id)).toEqual(["openai-codex"]);
    expect(mediaProviders.map((provider) => provider.id)).toEqual(["openai-codex"]);
    expect(imageProviders.map((provider) => provider.id)).toEqual(["openai-codex"]);
    expect(buildOpenAICodexProviderPlugin().isModernModelRef).toBeUndefined();
  });
});

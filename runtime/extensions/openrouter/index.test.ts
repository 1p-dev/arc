import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { createTestPluginApi } from "../../test/helpers/extensions/plugin-api.js";
import { realCatalogue } from "../../test/helpers/models.js";
import plugin from "./index.js";
import { buildOpenrouterProvider } from "./provider-catalog.js";

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY ?? "";
const liveEnabled = OPENROUTER_API_KEY.trim().length > 0 && process.env.PLAYER_ONE_LIVE_TEST === "1";
const describeLive = liveEnabled ? describe : describe.skip;

function registerOpenRouterPlugin() {
  const providers: unknown[] = [];
  const speechProviders: unknown[] = [];
  const mediaProviders: unknown[] = [];
  const imageProviders: unknown[] = [];
  const webSearchProviders: Array<{ id: string; connection?: string }> = [];

  plugin.register(
    createTestPluginApi({
      id: "openrouter",
      name: "OpenRouter Provider",
      source: "test",
      config: {},
      runtime: {} as never,
      registerProvider: (provider) => {
        providers.push(provider);
      },
      registerSpeechProvider: (provider) => {
        speechProviders.push(provider);
      },
      registerMediaUnderstandingProvider: (provider) => {
        mediaProviders.push(provider);
      },
      registerImageGenerationProvider: (provider) => {
        imageProviders.push(provider);
      },
      registerWebSearchProvider: (provider) => {
        webSearchProviders.push(provider);
      },
    }),
  );

  return { providers, speechProviders, mediaProviders, imageProviders, webSearchProviders };
}

describe("openrouter plugin", () => {
  it("registers the expected provider surfaces", () => {
    const { providers, speechProviders, mediaProviders, imageProviders } = registerOpenRouterPlugin();

    expect(providers).toHaveLength(1);
    expect(
      providers.map(
        (provider) =>
          // oxlint-disable-next-line typescript/no-explicit-any
          (provider as any).id,
      ),
    ).toEqual(["openrouter"]);
    expect(speechProviders).toHaveLength(0);
    expect(mediaProviders).toHaveLength(0);
    expect(imageProviders).toHaveLength(0);
  });

  it("registers OpenRouter's own web search, on the OpenRouter connection", () => {
    const { webSearchProviders } = registerOpenRouterPlugin();
    expect(webSearchProviders.map((provider) => [provider.id, provider.connection])).toEqual([
      ["openrouter", "openrouter"],
    ]);
  });
});

describeLive("openrouter plugin live", () => {
  it("serves the catalogue's recommended OpenRouter model on a live request", async () => {
    const recommended = realCatalogue.recommended("openrouter");
    const provider = buildOpenrouterProvider();

    const client = new OpenAI({
      apiKey: OPENROUTER_API_KEY,
      baseURL: provider.baseUrl,
    });
    const response = await client.chat.completions.create({
      model: recommended.id,
      messages: [{ role: "user", content: "Reply with exactly OK." }],
      max_tokens: 16,
    });

    expect(response.choices[0]?.message?.content?.trim()).toMatch(/^OK[.!]?$/);
  }, 30_000);
});

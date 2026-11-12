import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applyPerplexityConfig, applyPerplexityProviderConfig, perplexityDefaultModelRef } from "./onboard.js";
import { buildPerplexityProvider, PERPLEXITY_BASE_URL, PERPLEXITY_PROVIDER_ID } from "./provider-catalog.js";

function primaryOf(cfg: ReturnType<typeof applyPerplexityConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

describe("Perplexity's models come from the curated catalogue", () => {
  it("builds the provider from exactly the catalogue's Perplexity rows", () => {
    const rows = realCatalogue.all().filter((model) => model.provider === PERPLEXITY_PROVIDER_ID);
    expect(rows.length).toBeGreaterThan(0);

    const provider = buildPerplexityProvider();

    expect(provider.baseUrl).toBe(PERPLEXITY_BASE_URL);
    expect(provider.api).toBe("openai-responses");
    expect(provider.models.map((model) => model.id)).toEqual(rows.map((model) => model.id));
    for (const model of provider.models) {
      const row = rows.find((candidate) => candidate.id === model.id)?.row;
      expect(model.cost, model.id).toEqual(row?.cost);
      expect(model.contextWindow, model.id).toBe(row?.contextWindow);
      expect(model.maxTokens, model.id).toBe(row?.maxTokens);
      expect(model.reasoning, model.id).toBe(row?.reasoning);
    }
  });

  it("serves every row over the Responses wire at Perplexity's Agent API", () => {
    const rows = realCatalogue.all().filter((model) => model.provider === PERPLEXITY_PROVIDER_ID);
    // The Orchestrator API (Chat Completions) is in private preview, so no row may depend on it.
    expect(rows.filter((model) => model.row.api !== "openai-responses").map((model) => model.id)).toEqual([]);
    expect(new URL(PERPLEXITY_BASE_URL).pathname).toBe("/v1");
  });

  it("seeds the recommended row as the default and writes no model rows into the config", () => {
    const recommended = realCatalogue.recommended(PERPLEXITY_PROVIDER_ID);

    expect(perplexityDefaultModelRef()).toBe(recommended.ref);

    const cfg = applyPerplexityConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models?.providers?.perplexity).toMatchObject({
      baseUrl: PERPLEXITY_BASE_URL,
      api: "openai-responses",
      models: [],
    });
  });

  it("keeps the model rows an older onboarding wrote", () => {
    const { row } = fixtureModel("api-mini");
    const legacyRow = {
      id: row.id,
      name: row.name,
      reasoning: row.reasoning,
      input: ["text" as const],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    };

    const cfg = applyPerplexityProviderConfig({
      models: { providers: { perplexity: { baseUrl: PERPLEXITY_BASE_URL, models: [legacyRow] } } },
    });

    expect(cfg.models?.providers?.perplexity?.models).toEqual([legacyRow]);
    expect(primaryOf(cfg)).toBeUndefined();
  });

  it("connects through a curated KNOWN_PROVIDERS entry that matches the extension", () => {
    const known = getKnownProvider(PERPLEXITY_PROVIDER_ID);

    expect(known).toMatchObject({
      id: PERPLEXITY_PROVIDER_ID,
      curated: true,
      api: buildPerplexityProvider().api,
      baseUrl: PERPLEXITY_BASE_URL,
      envVars: ["PERPLEXITY_API_KEY"],
    });
    expect(known?.card?.auth).toBe("api_key");
  });

  it("reads the catalogue in hand when called, so a catalogue with no Perplexity file seeds nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(perplexityDefaultModelRef()).toBeUndefined();
      expect(buildPerplexityProvider().models).toEqual([]);
      expect(primaryOf(applyPerplexityConfig({}))).toBeUndefined();
    } finally {
      restore();
    }
  });
});

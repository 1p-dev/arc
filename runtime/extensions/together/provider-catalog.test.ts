import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applyTogetherConfig, applyTogetherProviderConfig, togetherDefaultModelRef } from "./onboard.js";
import { buildTogetherProvider, TOGETHER_BASE_URL, TOGETHER_PROVIDER_ID } from "./provider-catalog.js";

function primaryOf(cfg: ReturnType<typeof applyTogetherConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

describe("Together's models come from the curated catalogue", () => {
  it("builds the provider from exactly the catalogue's Together rows", () => {
    const rows = realCatalogue.all().filter((model) => model.provider === TOGETHER_PROVIDER_ID);
    expect(rows.length).toBeGreaterThan(0);

    const provider = buildTogetherProvider();

    expect(provider.baseUrl).toBe(TOGETHER_BASE_URL);
    expect(provider.api).toBe("openai-completions");
    expect(provider.models.map((model) => model.id)).toEqual(rows.map((model) => model.id));
    for (const model of provider.models) {
      const row = rows.find((candidate) => candidate.id === model.id)?.row;
      expect(model.cost, model.id).toEqual(row?.cost);
      expect(model.contextWindow, model.id).toBe(row?.contextWindow);
      expect(model.maxTokens, model.id).toBe(row?.maxTokens);
      expect(model.reasoning, model.id).toBe(row?.reasoning);
    }
  });

  it("seeds the recommended row as the default and writes no model rows into the config", () => {
    const recommended = realCatalogue.recommended(TOGETHER_PROVIDER_ID);

    expect(togetherDefaultModelRef()).toBe(recommended.ref);

    const cfg = applyTogetherConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models?.providers?.together).toMatchObject({
      baseUrl: TOGETHER_BASE_URL,
      api: "openai-completions",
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

    const cfg = applyTogetherProviderConfig({
      models: { providers: { together: { baseUrl: TOGETHER_BASE_URL, models: [legacyRow] } } },
    });

    expect(cfg.models?.providers?.together?.models).toEqual([legacyRow]);
    expect(primaryOf(cfg)).toBeUndefined();
  });

  it("connects through a curated KNOWN_PROVIDERS entry that matches the extension", () => {
    const known = getKnownProvider(TOGETHER_PROVIDER_ID);

    expect(known).toMatchObject({
      id: TOGETHER_PROVIDER_ID,
      curated: true,
      api: buildTogetherProvider().api,
      baseUrl: TOGETHER_BASE_URL,
      envVars: ["TOGETHER_API_KEY"],
    });
    expect(known?.card?.auth).toBe("api_key");
  });

  it("reads the catalogue in hand when called, so a catalogue with no Together file seeds nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(togetherDefaultModelRef()).toBeUndefined();
      expect(buildTogetherProvider().models).toEqual([]);
      expect(primaryOf(applyTogetherConfig({}))).toBeUndefined();
    } finally {
      restore();
    }
  });
});

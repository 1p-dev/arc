import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { curatedSuccessor } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { buildOpenRouterImageGenerationProvider } from "./image-generation-provider.js";
import { applyOpenrouterConfig, applyOpenrouterProviderConfig, openrouterDefaultModelRef } from "./onboard.js";
import { buildOpenrouterProvider, OPENROUTER_BASE_URL, OPENROUTER_PROVIDER_ID } from "./provider-catalog.js";

function primaryOf(cfg: ReturnType<typeof applyOpenrouterConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

describe("OpenRouter's models come from the curated catalogue", () => {
  it("builds the provider from the catalogue's dispatchable OpenRouter rows", () => {
    const chatRows = realCatalogue
      .all()
      .filter((model) => model.provider === OPENROUTER_PROVIDER_ID && model.row.api !== undefined);
    expect(chatRows.length).toBeGreaterThan(0);

    const provider = buildOpenrouterProvider();

    expect(provider.baseUrl).toBe(OPENROUTER_BASE_URL);
    expect(provider.models.map((model) => model.id)).toEqual(chatRows.map((model) => model.id));
    for (const model of provider.models) {
      const row = chatRows.find((candidate) => candidate.id === model.id)?.row;
      expect(model.cost, model.id).toEqual(row?.cost);
      expect(model.contextWindow, model.id).toBe(row?.contextWindow);
    }
  });

  it("serves image generation from the catalogue's OpenRouter image rows, the first as the default", () => {
    const imageRows = realCatalogue
      .all()
      .filter((model) => model.provider === OPENROUTER_PROVIDER_ID && model.row.capabilities?.image === "native");
    expect(imageRows.length).toBeGreaterThan(0);

    const images = buildOpenRouterImageGenerationProvider();

    expect(images.models).toEqual(imageRows.map((model) => model.id));
    expect(images.defaultModel).toBe(imageRows[0]?.id);
  });

  it("seeds the recommended row as the default and allowlists it, keeping an operator's alias", () => {
    const recommended = realCatalogue.recommended(OPENROUTER_PROVIDER_ID);

    expect(openrouterDefaultModelRef()).toBe(recommended.ref);
    const cfg = applyOpenrouterConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models).toBeUndefined();

    const aliased = applyOpenrouterProviderConfig({
      agents: { defaults: { models: { [recommended.ref]: { alias: "mine" } } } },
    });
    expect(aliased.agents?.defaults?.models?.[recommended.ref]?.alias).toBe("mine");
  });

  it("moves a pin on the old onboarding default to the recommended row", () => {
    const recommended = realCatalogue.recommended(OPENROUTER_PROVIDER_ID);
    const oldDefault = realCatalogue.superseded(OPENROUTER_PROVIDER_ID);

    expect(oldDefault.successor.id).toBe(recommended.id);
    expect(curatedSuccessor(OPENROUTER_PROVIDER_ID, oldDefault.id)).toBe(recommended.id);
  });

  it("connects through a curated KNOWN_PROVIDERS entry that matches the extension", () => {
    expect(getKnownProvider(OPENROUTER_PROVIDER_ID)).toMatchObject({
      id: OPENROUTER_PROVIDER_ID,
      curated: true,
      api: buildOpenrouterProvider().api,
      baseUrl: OPENROUTER_BASE_URL,
    });
  });

  it("reads the catalogue in hand when called, so a catalogue with no OpenRouter file seeds and serves nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(openrouterDefaultModelRef()).toBeUndefined();
      expect(buildOpenrouterProvider().models).toEqual([]);
      expect(buildOpenRouterImageGenerationProvider().models).toEqual([]);
      expect(primaryOf(applyOpenrouterConfig({}))).toBeUndefined();
    } finally {
      restore();
    }
  });
});

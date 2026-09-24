import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applyHuggingfaceConfig, applyHuggingfaceProviderConfig, huggingfaceDefaultModelRef } from "./onboard.js";
import { buildHuggingfaceProvider, HUGGINGFACE_BASE_URL, HUGGINGFACE_PROVIDER_ID } from "./provider-catalog.js";
import { wrapHuggingfaceStream } from "./stream.js";

function primaryOf(cfg: ReturnType<typeof applyHuggingfaceConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

function rows() {
  const found = realCatalogue.all().filter((model) => model.provider === HUGGINGFACE_PROVIDER_ID);
  expect(found.length).toBeGreaterThan(0);
  return found;
}

describe("Hugging Face's models come from the curated catalogue", () => {
  it("builds the provider from exactly the catalogue's rows, each pinned to one serving provider", () => {
    const provider = buildHuggingfaceProvider();

    expect(provider.baseUrl).toBe(HUGGINGFACE_BASE_URL);
    expect(provider.api).toBe("openai-completions");
    expect(provider.models.map((model) => model.id)).toEqual(rows().map((model) => model.id));
    for (const { id, row } of rows()) {
      // `<model>:<provider>`: the router serves the row at that provider's price.
      expect(id, id).toMatch(/^[^/]+\/[^:]+:[a-z0-9-]+$/);
      const model = provider.models.find((candidate) => candidate.id === id);
      expect(model?.cost, id).toEqual(row.cost);
    }
  });

  it("seeds the recommended row as the default and writes no model rows into the config", () => {
    const recommended = realCatalogue.recommended(HUGGINGFACE_PROVIDER_ID);

    expect(huggingfaceDefaultModelRef()).toBe(recommended.ref);
    const cfg = applyHuggingfaceConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models?.providers?.[HUGGINGFACE_PROVIDER_ID]).toMatchObject({
      baseUrl: HUGGINGFACE_BASE_URL,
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

    const cfg = applyHuggingfaceProviderConfig({
      models: { providers: { huggingface: { baseUrl: HUGGINGFACE_BASE_URL, models: [legacyRow] } } },
    });

    expect(cfg.models?.providers?.huggingface?.models).toEqual([legacyRow]);
    expect(primaryOf(cfg)).toBeUndefined();
  });

  it("connects through a curated KNOWN_PROVIDERS entry that matches the extension", () => {
    expect(getKnownProvider(HUGGINGFACE_PROVIDER_ID)).toMatchObject({
      id: HUGGINGFACE_PROVIDER_ID,
      curated: true,
      api: "openai-completions",
      baseUrl: HUGGINGFACE_BASE_URL,
      envVars: ["HUGGINGFACE_HUB_TOKEN", "HF_TOKEN"],
    });
    expect(getKnownProvider(HUGGINGFACE_PROVIDER_ID)?.card?.auth).toBe("api_key");
  });

  it("reads the catalogue in hand when called, so a catalogue with no Hugging Face file seeds nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(huggingfaceDefaultModelRef()).toBeUndefined();
      expect(buildHuggingfaceProvider().models).toEqual([]);
      expect(primaryOf(applyHuggingfaceConfig({}))).toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe("Hugging Face's wire rules", () => {
  function send(id: string) {
    const payload: Record<string, unknown> = { reasoning_effort: "medium" };
    let sentModel: Parameters<StreamFn>[0] | undefined;
    const underlying: StreamFn = (model, _context, options) => {
      sentModel = model;
      options?.onPayload?.(payload, model);
      return {} as ReturnType<StreamFn>;
    };
    void wrapHuggingfaceStream(underlying, "high")(
      { provider: HUGGINGFACE_PROVIDER_ID, id, api: "openai-completions", compat: {} } as Model<"openai-completions">,
      { messages: [] } as Context,
      {},
    );
    return { payload, compat: sentModel?.compat as { supportsDeveloperRole?: boolean } | undefined };
  }

  it("sends no effort for a row fixed at the model's own depth, and never the developer role", () => {
    for (const { id, row } of rows()) {
      const sent = send(id);
      expect(sent.compat?.supportsDeveloperRole, id).toBe(false);
      if (row.effort?.levels.length === 1 && row.effort.levels[0] === "adaptive") {
        expect(sent.payload.reasoning_effort, id).toBeUndefined();
      }
    }
  });
});

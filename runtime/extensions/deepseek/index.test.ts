import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { resolveProviderPluginChoice } from "../../src/plugins/provider-wizard.js";
import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import deepseekPlugin from "./index.js";
import { applyDeepSeekConfig, applyDeepSeekProviderConfig } from "./onboard.js";

describe("deepseek provider plugin", () => {
  it("registers DeepSeek with api-key auth wizard metadata", () => {
    const provider = registerSingleProviderPlugin(deepseekPlugin);
    const resolved = resolveProviderPluginChoice({
      providers: [provider],
      choice: "deepseek-api-key",
    });

    expect(provider.id).toBe("deepseek");
    expect(provider.label).toBe("DeepSeek");
    expect(provider.envVars).toEqual(["DEEPSEEK_API_KEY"]);
    expect(provider.auth).toHaveLength(1);
    expect(resolved).not.toBeNull();
    expect(resolved?.provider.id).toBe("deepseek");
    expect(resolved?.method.id).toBe("api-key");
  });

  async function buildCatalogModels() {
    const provider = registerSingleProviderPlugin(deepseekPlugin);
    expect(provider.catalog).toBeDefined();
    const catalog = await provider.catalog!.run({
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      resolveProviderAuth: () => ({
        apiKey: "test-key",
        mode: "api_key",
        source: "env",
      }),
    } as never);
    if (!catalog || !("provider" in catalog)) {
      throw new Error("expected single-provider catalog");
    }
    return catalog.provider;
  }

  it("builds its models from the catalogue's deepseek rows", async () => {
    const provider = await buildCatalogModels();
    expect(provider.api).toBe("openai-completions");
    expect(provider.baseUrl).toBe("https://api.deepseek.com");

    // Invariants, never a hard-coded id list: the catalogue is the single
    // source and this proves the plugin projects ALL of its dispatchable rows,
    // so adding or retiring a DeepSeek model is a catalogue edit that cannot
    // land here.
    const models = provider.models ?? [];
    const dispatchable = curatedRowsForProvider("deepseek").filter((row) => row.api && row.cost);
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((model) => model.id)).toEqual(dispatchable.map((row) => row.id));
    for (const model of models) {
      expect(model.api, model.id).toBe("openai-completions");
      // A row without a complete cost crashes usage accounting on dispatch.
      expect(model.cost, model.id).toEqual({
        input: expect.any(Number),
        output: expect.any(Number),
        cacheRead: expect.any(Number),
        cacheWrite: expect.any(Number),
      });
      expect(model.contextWindow, model.id).toBeGreaterThan(0);
      expect(model.maxTokens, model.id).toBeGreaterThan(0);
    }
    expect(models.some((model) => model.reasoning)).toBe(true);
  });

  it("reads the catalogue in hand, and builds no model when it has no DeepSeek row", async () => {
    // The fixture catalogue carries no DeepSeek file: a list captured at
    // import or a hard-coded fallback would still answer here.
    const restore = installFixtureCatalogue();
    try {
      expect((await buildCatalogModels()).models).toEqual([]);
    } finally {
      restore();
    }
  });

  it("keeps every retired id out of the current rows, pointed at a current one", () => {
    // The V3-era aliases (deepseek-chat, deepseek-reasoner), the retired V4
    // Flash names and V4 Pro are superseded keys: a pin on one moves to its
    // successor, and none comes back as a row.
    const superseded = realCatalogue.superseded("deepseek");
    const rowIds = curatedRowsForProvider("deepseek").map((row) => row.id);
    expect(rowIds).not.toContain(superseded.id);
    expect(rowIds).toContain(superseded.successor.id);
  });

  it("onboards the connection and the catalogue's recommended row, and copies no row into config", () => {
    const recommended = realCatalogue.recommended("deepseek");
    const cfg = applyDeepSeekConfig({});
    expect(cfg.models?.providers?.deepseek).toMatchObject({
      baseUrl: "https://api.deepseek.com",
      api: "openai-completions",
      models: [],
    });
    expect(cfg.agents?.defaults?.model).toMatchObject({ primary: recommended.ref });
    expect(applyDeepSeekProviderConfig({}).agents?.defaults?.models?.[recommended.ref]?.alias).toBe("DeepSeek");
  });
});

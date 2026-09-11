import { describe, expect, it } from "vitest";
import { DEEPSEEK_MODEL_CATALOG } from "../../src/agents/deepseek-models.js";
import { resolveProviderPluginChoice } from "../../src/plugins/provider-wizard.js";
import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import deepseekPlugin from "./index.js";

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

  it("builds the static DeepSeek model catalog", async () => {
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

    expect(catalog && "provider" in catalog).toBe(true);
    if (!catalog || !("provider" in catalog)) {
      throw new Error("expected single-provider catalog");
    }

    expect(catalog.provider.api).toBe("openai-completions");
    expect(catalog.provider.baseUrl).toBe("https://api.deepseek.com");

    // Invariants, never a hard-coded id list: the catalogue is the single
    // source and this proves the plugin projects ALL of it, so adding or
    // retiring a DeepSeek model is a one-file edit that cannot land here.
    const models = catalog.provider.models ?? [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((model) => model.id)).toEqual(DEEPSEEK_MODEL_CATALOG.map((model) => model.id));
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

  it("does not resurrect the retired V3-era aliases", async () => {
    // A deliberate id pin, the one kind the testing rules allow: a
    // removed-models guard whose whole point is the specific id. DeepSeek's
    // pricing page dropped deepseek-chat and deepseek-reasoner from its current
    // models, and both rows carried a zero-cost placeholder; this keeps them
    // from creeping back through a well-meaning restore.
    const ids = DEEPSEEK_MODEL_CATALOG.map((model) => model.id);
    expect(ids).not.toContain("deepseek-chat");
    expect(ids).not.toContain("deepseek-reasoner");
  });
});

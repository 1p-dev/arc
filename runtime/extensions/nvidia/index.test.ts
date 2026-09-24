import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { resolveProviderPluginChoice } from "../../src/plugins/provider-wizard.js";
import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import nvidiaPlugin from "./index.js";
import { applyNvidiaConfig, applyNvidiaProviderConfig } from "./onboard.js";

describe("nvidia provider plugin", () => {
  it("registers NVIDIA with an API-key method, so the account can be connected", () => {
    const provider = registerSingleProviderPlugin(nvidiaPlugin);
    const resolved = resolveProviderPluginChoice({ providers: [provider], choice: "nvidia-api-key" });
    expect(provider.id).toBe("nvidia");
    expect(provider.envVars).toEqual(["NVIDIA_API_KEY"]);
    expect(provider.auth.map((method) => method.kind)).toEqual(["api_key"]);
    expect(resolved?.provider.id).toBe("nvidia");
    expect(resolved?.method.id).toBe("api-key");
  });

  async function buildCatalogModels() {
    const provider = registerSingleProviderPlugin(nvidiaPlugin);
    const catalog = await provider.catalog!.run({
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      resolveProviderAuth: () => ({ apiKey: "test-key", mode: "api_key", source: "env" }),
    } as never);
    if (!catalog || !("provider" in catalog)) {
      throw new Error("expected single-provider catalog");
    }
    return catalog.provider;
  }

  it("builds its models from the catalogue's nvidia rows", async () => {
    const provider = await buildCatalogModels();
    expect(provider.baseUrl).toBe("https://integrate.api.nvidia.com/v1");
    const dispatchable = curatedRowsForProvider("nvidia").filter((row) => row.api && row.cost);
    expect((provider.models ?? []).map((model) => model.id)).toEqual(dispatchable.map((row) => row.id));
  });

  it("reads the catalogue in hand, and builds no model when it has no NVIDIA row", async () => {
    const restore = installFixtureCatalogue();
    try {
      expect((await buildCatalogModels()).models).toEqual([]);
    } finally {
      restore();
    }
  });

  it("onboards the connection and the catalogue's recommended row, and copies no row into config", () => {
    const recommended = realCatalogue.recommended("nvidia");
    const cfg = applyNvidiaConfig({});
    expect(cfg.models?.providers?.nvidia).toMatchObject({
      baseUrl: "https://integrate.api.nvidia.com/v1",
      api: "openai-completions",
      models: [],
    });
    expect(cfg.agents?.defaults?.model).toMatchObject({ primary: recommended.ref });
    expect(applyNvidiaProviderConfig({}).agents?.defaults?.model).toBeUndefined();
  });
});

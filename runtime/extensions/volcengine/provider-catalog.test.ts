import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { curatedProviderAccount, curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applyVolcenginePlanConfig, applyVolcenginePlanProviderConfig } from "./onboard.js";
import {
  applyArkCompat,
  buildDoubaoCodingProvider,
  VOLCENGINE_PLAN_BASE_URL,
  VOLCENGINE_PLAN_PROVIDER_ID,
  VOLCENGINE_PROVIDER_ID,
} from "./provider-catalog.js";

function runtimeModel(overrides: Partial<ProviderRuntimeModel>): ProviderRuntimeModel {
  const recommended = realCatalogue.recommended(VOLCENGINE_PLAN_PROVIDER_ID);
  return {
    id: recommended.id,
    name: recommended.row.name,
    api: "openai-completions",
    provider: VOLCENGINE_PLAN_PROVIDER_ID,
    baseUrl: VOLCENGINE_PLAN_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
    ...overrides,
  } as ProviderRuntimeModel;
}

describe("volcengine coding plan catalogue", () => {
  it("lists exactly the catalogue's rows at the plan's endpoint", () => {
    const provider = buildDoubaoCodingProvider();
    const rows = curatedRowsForProvider(VOLCENGINE_PLAN_PROVIDER_ID);
    expect(rows.length).toBeGreaterThan(0);
    expect(provider).toMatchObject({ baseUrl: VOLCENGINE_PLAN_BASE_URL, api: "openai-completions" });
    expect(provider.models.map((model) => model.id)).toEqual(rows.map((row) => row.id));
  });

  it("reads the catalogue in hand when asked, not a copy taken at import", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(buildDoubaoCodingProvider().models).toEqual([]);
    } finally {
      restore();
    }
    expect(buildDoubaoCodingProvider().models.length).toBeGreaterThan(0);
  });

  it("bills the plan from its quota, with its terms note, and per-token Ark has no rows yet", () => {
    for (const row of curatedRowsForProvider(VOLCENGINE_PLAN_PROVIDER_ID)) {
      expect(row.cost, row.id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    expect(curatedProviderAccount(VOLCENGINE_PLAN_PROVIDER_ID)?.termsNote).toBeTruthy();
    expect(curatedRowsForProvider(VOLCENGINE_PROVIDER_ID)).toEqual([]);
  });
});

describe("Ark wire shape", () => {
  it("sends thinking as {type}, the answer cap as max_tokens, and asks for streaming usage", () => {
    const patched = applyArkCompat(runtimeModel({ compat: { supportsStrictMode: false } }));
    expect(patched.compat).toEqual({
      supportsStrictMode: false,
      thinkingFormat: "deepseek",
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      supportsUsageInStreaming: true,
    });
  });

  it("returns the same model when the wire shape is already set", () => {
    const once = applyArkCompat(runtimeModel({}));
    expect(applyArkCompat(once)).toBe(once);
  });

  it("leaves a model on another adapter untouched", () => {
    const anthropic = runtimeModel({ api: "anthropic-messages" });
    expect(applyArkCompat(anthropic)).toBe(anthropic);
  });
});

describe("volcengine onboarding", () => {
  it("connects the Coding Plan and seeds its recommended row, copying no rows", () => {
    const cfg = applyVolcenginePlanConfig({});
    expect(cfg.models?.providers?.[VOLCENGINE_PLAN_PROVIDER_ID]).toMatchObject({
      baseUrl: VOLCENGINE_PLAN_BASE_URL,
      api: "openai-completions",
      models: [],
    });
    expect(cfg.models?.providers?.[VOLCENGINE_PROVIDER_ID]).toBeUndefined();
    const model = cfg.agents?.defaults?.model;
    expect(typeof model === "object" ? model?.primary : model).toBe(
      realCatalogue.recommended(VOLCENGINE_PLAN_PROVIDER_ID).ref,
    );
  });

  it("writes the connection without a default when asked for the provider only", () => {
    const cfg = applyVolcenginePlanProviderConfig({});
    expect(cfg.models?.providers?.[VOLCENGINE_PLAN_PROVIDER_ID]?.baseUrl).toBe(VOLCENGINE_PLAN_BASE_URL);
    expect(cfg.agents?.defaults?.model).toBeUndefined();
  });

  it("seeds no default when the catalogue has no Coding Plan row", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(applyVolcenginePlanConfig({}).agents?.defaults?.model).toBeUndefined();
    } finally {
      restore();
    }
  });
});

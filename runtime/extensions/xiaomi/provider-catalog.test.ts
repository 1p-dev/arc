import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { curatedProviderAccount, curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import {
  applyXiaomiConfig,
  applyXiaomiProviderConfig,
  applyXiaomiTokenPlanConfig,
  applyXiaomiTokenPlanProviderConfig,
} from "./onboard.js";
import {
  applyMimoThinkingCompat,
  buildXiaomiProvider,
  buildXiaomiTokenPlanProvider,
  XIAOMI_BASE_URL,
  XIAOMI_PROVIDER_ID,
  XIAOMI_TOKEN_PLAN_BASE_URLS,
  XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL,
  XIAOMI_TOKEN_PLAN_PROVIDER_ID,
} from "./provider-catalog.js";

function runtimeModel(overrides: Partial<ProviderRuntimeModel>): ProviderRuntimeModel {
  const recommended = realCatalogue.recommended(XIAOMI_PROVIDER_ID);
  return {
    id: recommended.id,
    name: recommended.row.name,
    api: "openai-completions",
    provider: XIAOMI_PROVIDER_ID,
    baseUrl: XIAOMI_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
    ...overrides,
  } as ProviderRuntimeModel;
}

describe("xiaomi provider catalogue", () => {
  it("lists exactly the catalogue's rows for each surface, at its connection", () => {
    for (const [providerId, build, baseUrl] of [
      [XIAOMI_PROVIDER_ID, buildXiaomiProvider, XIAOMI_BASE_URL],
      [XIAOMI_TOKEN_PLAN_PROVIDER_ID, buildXiaomiTokenPlanProvider, XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL],
    ] as const) {
      const provider = build();
      const rows = curatedRowsForProvider(providerId);
      expect(rows.length, providerId).toBeGreaterThan(0);
      expect(provider).toMatchObject({ baseUrl, api: "openai-completions" });
      expect(provider.models.map((model) => model.id)).toEqual(rows.map((row) => row.id));
      for (const row of rows) {
        const model = provider.models.find((candidate) => candidate.id === row.id);
        expect(model, row.id).toMatchObject({
          name: row.name,
          cost: row.cost,
          contextWindow: row.contextWindow,
          maxTokens: row.maxTokens,
        });
      }
    }
  });

  it("reads the catalogue in hand when asked, not a copy taken at import", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(buildXiaomiProvider().models).toEqual([]);
      expect(buildXiaomiTokenPlanProvider().models).toEqual([]);
    } finally {
      restore();
    }
    expect(buildXiaomiProvider().models.length).toBeGreaterThan(0);
  });

  it("bills the Token Plan from the plan: every row costs nothing, and the account says how it runs out", () => {
    for (const row of curatedRowsForProvider(XIAOMI_TOKEN_PLAN_PROVIDER_ID)) {
      expect(row.cost, row.id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    for (const row of curatedRowsForProvider(XIAOMI_PROVIDER_ID)) {
      expect(row.cost?.input, row.id).toBeGreaterThan(0);
    }
    expect(curatedProviderAccount(XIAOMI_TOKEN_PLAN_PROVIDER_ID)?.billingNote).toBeTruthy();
  });

  it("serves the Token Plan's models on the pay-as-you-go surface too, with the same windows", () => {
    for (const plan of curatedRowsForProvider(XIAOMI_TOKEN_PLAN_PROVIDER_ID)) {
      const payg = curatedRowsForProvider(XIAOMI_PROVIDER_ID).find((row) => row.id === plan.id);
      expect(payg, plan.id).toBeDefined();
      expect(plan.contextWindow).toBe(payg?.contextWindow);
      expect(plan.maxTokens).toBe(payg?.maxTokens);
      expect(plan.tokenizerFamily).toBe(payg?.tokenizerFamily);
    }
  });

  it("offers Singapore as the Token Plan's default region among the three hosts", () => {
    expect(Object.values(XIAOMI_TOKEN_PLAN_BASE_URLS)).toContain(XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL);
    expect(XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL).toBe(XIAOMI_TOKEN_PLAN_BASE_URLS.sgp);
  });
});

describe("MiMo thinking wire", () => {
  it("sends thinking as {type}, never reasoning_effort, and replays reasoning_content", () => {
    const patched = applyMimoThinkingCompat(runtimeModel({ compat: { supportsStrictMode: false } }));
    expect(patched.compat).toEqual({
      supportsStrictMode: false,
      thinkingFormat: "deepseek",
      supportsReasoningEffort: false,
      requiresReasoningContentOnAssistantMessages: true,
    });
  });

  it("returns the same model when the wire shape is already set", () => {
    const once = applyMimoThinkingCompat(runtimeModel({}));
    expect(applyMimoThinkingCompat(once)).toBe(once);
  });

  it("leaves a model on another adapter untouched", () => {
    const anthropic = runtimeModel({ api: "anthropic-messages" });
    expect(applyMimoThinkingCompat(anthropic)).toBe(anthropic);
  });
});

describe("xiaomi onboarding", () => {
  it("writes the pay-as-you-go connection and seeds the recommended row, copying no rows into the config", () => {
    const cfg = applyXiaomiConfig({});
    expect(cfg.models?.providers?.xiaomi).toMatchObject({ baseUrl: XIAOMI_BASE_URL, api: "openai-completions" });
    expect(cfg.models?.providers?.xiaomi?.models).toEqual([]);
    const primary = cfg.agents?.defaults?.model;
    expect(typeof primary === "object" ? primary?.primary : primary).toBe(
      realCatalogue.recommended(XIAOMI_PROVIDER_ID).ref,
    );
  });

  it("writes the Token Plan connection and seeds its recommended row", () => {
    const cfg = applyXiaomiTokenPlanConfig({});
    expect(cfg.models?.providers?.[XIAOMI_TOKEN_PLAN_PROVIDER_ID]).toMatchObject({
      baseUrl: XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL,
      api: "openai-completions",
      models: [],
    });
    const primary = cfg.agents?.defaults?.model;
    expect(typeof primary === "object" ? primary?.primary : primary).toBe(
      realCatalogue.recommended(XIAOMI_TOKEN_PLAN_PROVIDER_ID).ref,
    );
  });

  it("keeps the Token Plan region the operator connected with", () => {
    const connected = applyXiaomiTokenPlanProviderConfig({
      models: {
        providers: {
          [XIAOMI_TOKEN_PLAN_PROVIDER_ID]: { baseUrl: XIAOMI_TOKEN_PLAN_BASE_URLS.ams, models: [] },
        },
      },
    });
    expect(connected.models?.providers?.[XIAOMI_TOKEN_PLAN_PROVIDER_ID]?.baseUrl).toBe(XIAOMI_TOKEN_PLAN_BASE_URLS.ams);
  });

  it("keeps an operator's own rows, drops the retired inline key, and adds none", () => {
    const cfg = applyXiaomiProviderConfig({
      models: {
        providers: {
          xiaomi: {
            baseUrl: "https://old.example.com",
            apiKey: "old-key", // secret-scan-ok: inert fixture
            api: "openai-completions",
            models: [
              {
                id: "operator-model",
                name: "Operator model",
                reasoning: false,
                input: ["text"],
                cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 1000,
                maxTokens: 100,
              },
            ],
          },
        },
      },
    });
    expect(cfg.models?.providers?.xiaomi?.baseUrl).toBe(XIAOMI_BASE_URL);
    // An inline config key is retired: a provider's key is its connection's
    // (plan one-provider-connection, phase 7), so an older entry's is not carried forward.
    expect(cfg.models?.providers?.xiaomi?.apiKey).toBeUndefined();
    expect(cfg.models?.providers?.xiaomi?.models.map((model) => model.id)).toEqual(["operator-model"]);
  });

  it("seeds no default when the catalogue has no Xiaomi row", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(applyXiaomiConfig({}).agents?.defaults?.model).toBeUndefined();
    } finally {
      restore();
    }
  });
});

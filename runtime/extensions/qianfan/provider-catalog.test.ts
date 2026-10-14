import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { curatedProviderAccount, curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applyQianfanConfig, applyQianfanTokenPlanConfig } from "./onboard.js";
import {
  applyQianfanCompat,
  buildQianfanProvider,
  buildQianfanTokenPlanProvider,
  QIANFAN_BASE_URL,
  QIANFAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_BASE_URL,
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
} from "./provider-catalog.js";

function runtimeModel(overrides: Partial<ProviderRuntimeModel>): ProviderRuntimeModel {
  const recommended = realCatalogue.recommended(QIANFAN_TOKEN_PLAN_PROVIDER_ID);
  return {
    id: recommended.id,
    name: recommended.row.name,
    api: "openai-completions",
    provider: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
    baseUrl: QIANFAN_TOKEN_PLAN_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
    ...overrides,
  } as ProviderRuntimeModel;
}

function primaryOf(cfg: ReturnType<typeof applyQianfanConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" ? model?.primary : model;
}

describe("qianfan provider catalogue", () => {
  it("lists the Token Plan's catalogue rows at the plan's own endpoint", () => {
    const provider = buildQianfanTokenPlanProvider();
    const rows = curatedRowsForProvider(QIANFAN_TOKEN_PLAN_PROVIDER_ID);
    expect(rows.length).toBeGreaterThan(0);
    expect(provider).toMatchObject({ baseUrl: QIANFAN_TOKEN_PLAN_BASE_URL, api: "openai-completions" });
    expect(provider.models.map((model) => model.id)).toEqual(rows.map((row) => row.id));
  });

  it("lists no per-token rows until the catalogue carries CNY prices", () => {
    expect(buildQianfanProvider()).toMatchObject({ baseUrl: QIANFAN_BASE_URL, models: [] });
  });

  it("reads the catalogue in hand when asked, not a copy taken at import", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(buildQianfanTokenPlanProvider().models).toEqual([]);
    } finally {
      restore();
    }
    expect(buildQianfanTokenPlanProvider().models.length).toBeGreaterThan(0);
  });

  it("bills the Token Plan from the plan, with its terms and billing notes", () => {
    for (const row of curatedRowsForProvider(QIANFAN_TOKEN_PLAN_PROVIDER_ID)) {
      expect(row.cost, row.id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    const account = curatedProviderAccount(QIANFAN_TOKEN_PLAN_PROVIDER_ID);
    expect(account?.termsNote).toBeTruthy();
    expect(account?.billingNote).toBeTruthy();
  });
});

describe("Qianfan wire shape", () => {
  it("sends no reasoning_effort, which Qianfan documents for none of the plan's models", () => {
    const patched = applyQianfanCompat(runtimeModel({ compat: { supportsStrictMode: false } }));
    expect(patched.compat).toEqual({ supportsStrictMode: false, supportsReasoningEffort: false });
    expect(applyQianfanCompat(patched)).toBe(patched);
  });

  it("leaves a model on another adapter untouched", () => {
    const anthropic = runtimeModel({ api: "anthropic-messages" });
    expect(applyQianfanCompat(anthropic)).toBe(anthropic);
  });
});

describe("qianfan onboarding", () => {
  it("connects the Token Plan and seeds its recommended row, copying no rows", () => {
    const cfg = applyQianfanTokenPlanConfig({});
    expect(cfg.models?.providers?.[QIANFAN_TOKEN_PLAN_PROVIDER_ID]).toMatchObject({
      baseUrl: QIANFAN_TOKEN_PLAN_BASE_URL,
      api: "openai-completions",
      models: [],
    });
    expect(primaryOf(cfg)).toBe(realCatalogue.recommended(QIANFAN_TOKEN_PLAN_PROVIDER_ID).ref);
  });

  it("connects per-token Qianfan without seeding a model, since it has no rows yet", () => {
    const cfg = applyQianfanConfig({});
    expect(cfg.models?.providers?.[QIANFAN_PROVIDER_ID]).toMatchObject({ baseUrl: QIANFAN_BASE_URL, models: [] });
    expect(primaryOf(cfg)).toBeUndefined();
  });
});

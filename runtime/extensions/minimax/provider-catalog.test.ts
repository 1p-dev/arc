import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { curatedProviderAccount, curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applyMinimaxApiConfig, applyMinimaxTokenPlanConfig } from "./onboard.js";
import {
  applyMinimaxThinkingCompat,
  buildMinimaxPortalProvider,
  buildMinimaxProvider,
  createMinimaxThinkingPayloadWrapper,
  MINIMAX_BASE_URL,
  MINIMAX_CN_BASE_URL,
  MINIMAX_PORTAL_PROVIDER_ID,
  MINIMAX_PROVIDER_ID,
} from "./provider-catalog.js";

function runtimeModel(overrides: Partial<ProviderRuntimeModel>): ProviderRuntimeModel {
  const recommended = realCatalogue.recommended(MINIMAX_PROVIDER_ID);
  return {
    id: recommended.id,
    name: recommended.row.name,
    api: "anthropic-messages",
    provider: MINIMAX_PROVIDER_ID,
    baseUrl: MINIMAX_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
    ...overrides,
  } as ProviderRuntimeModel;
}

function primaryOf(cfg: ReturnType<typeof applyMinimaxApiConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" ? model?.primary : model;
}

describe("minimax provider catalogue", () => {
  it("lists exactly the catalogue's rows for each surface, on the Anthropic endpoint with a Bearer key", () => {
    for (const [providerId, build] of [
      [MINIMAX_PROVIDER_ID, buildMinimaxProvider],
      [MINIMAX_PORTAL_PROVIDER_ID, buildMinimaxPortalProvider],
    ] as const) {
      const provider = build();
      const rows = curatedRowsForProvider(providerId);
      expect(rows.length, providerId).toBeGreaterThan(0);
      expect(provider).toMatchObject({ baseUrl: MINIMAX_BASE_URL, api: "anthropic-messages", authHeader: true });
      expect(provider.models.map((model) => model.id)).toEqual(rows.map((row) => row.id));
    }
  });

  it("reads the catalogue in hand when asked, not a copy taken at import", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(buildMinimaxProvider().models).toEqual([]);
      expect(buildMinimaxPortalProvider().models).toEqual([]);
    } finally {
      restore();
    }
    expect(buildMinimaxProvider().models.length).toBeGreaterThan(0);
  });

  it("bills the Token Plan from the plan, with its overflow note, and pay as you go per token", () => {
    for (const row of curatedRowsForProvider(MINIMAX_PORTAL_PROVIDER_ID)) {
      expect(row.cost, row.id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    for (const row of curatedRowsForProvider(MINIMAX_PROVIDER_ID)) {
      expect(row.cost?.input, row.id).toBeGreaterThan(0);
    }
    expect(curatedProviderAccount(MINIMAX_PORTAL_PROVIDER_ID)?.billingNote).toBeTruthy();
  });

  it("serves the Token Plan's models on pay as you go too, with the same windows", () => {
    for (const plan of curatedRowsForProvider(MINIMAX_PORTAL_PROVIDER_ID)) {
      const payg = curatedRowsForProvider(MINIMAX_PROVIDER_ID).find((row) => row.id === plan.id);
      expect(payg, plan.id).toBeDefined();
      expect(plan.contextWindow).toBe(payg?.contextWindow);
      expect(plan.tokenizerFamily).toBe(payg?.tokenizerFamily);
    }
  });
});

describe("MiniMax thinking wire", () => {
  it("marks every Anthropic-endpoint model for adaptive thinking", () => {
    const patched = applyMinimaxThinkingCompat(runtimeModel({}));
    expect((patched.compat as Record<string, unknown> | undefined)?.forceAdaptiveThinking).toBe(true);
    expect(applyMinimaxThinkingCompat(patched)).toBe(patched);
  });

  it("leaves a model on another adapter untouched", () => {
    const openai = runtimeModel({ api: "openai-completions" });
    expect(applyMinimaxThinkingCompat(openai)).toBe(openai);
  });

  it("keeps only the documented thinking type and drops output_config", () => {
    let seen: Record<string, unknown> | undefined;
    const base = ((model, _context, options) => {
      const payload: Record<string, unknown> = {
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "high" },
        max_tokens: 10,
      };
      options?.onPayload?.(payload, model);
      seen = payload;
      return undefined as never;
    }) as Parameters<typeof createMinimaxThinkingPayloadWrapper>[0];
    createMinimaxThinkingPayloadWrapper(base)(runtimeModel({}), { messages: [] } as never, {});
    expect(seen).toEqual({ thinking: { type: "adaptive" }, max_tokens: 10 });
  });
});

describe("minimax onboarding", () => {
  it("connects pay as you go and seeds its recommended row, copying no rows", () => {
    const cfg = applyMinimaxApiConfig({});
    expect(cfg.models?.providers?.[MINIMAX_PROVIDER_ID]).toMatchObject({
      baseUrl: MINIMAX_BASE_URL,
      api: "anthropic-messages",
      authHeader: true,
      models: [],
    });
    expect(primaryOf(cfg)).toBe(realCatalogue.recommended(MINIMAX_PROVIDER_ID).ref);
  });

  it("connects the Token Plan key on the global or China host and seeds the plan's recommended row", () => {
    for (const [region, baseUrl] of [
      ["global", MINIMAX_BASE_URL],
      ["cn", MINIMAX_CN_BASE_URL],
    ] as const) {
      const cfg = applyMinimaxTokenPlanConfig({}, region);
      expect(cfg.models?.providers?.[MINIMAX_PORTAL_PROVIDER_ID]).toMatchObject({ baseUrl, models: [] });
      expect(primaryOf(cfg)).toBe(realCatalogue.recommended(MINIMAX_PORTAL_PROVIDER_ID).ref);
    }
  });

  it("seeds no default when the catalogue has no MiniMax row", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(applyMinimaxApiConfig({}).agents?.defaults?.model).toBeUndefined();
    } finally {
      restore();
    }
  });
});

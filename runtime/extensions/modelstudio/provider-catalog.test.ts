import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { curatedProviderAccount, curatedRowsForProvider } from "../../src/catalog/curated-models.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import {
  applyModelStudioApiConfig,
  applyModelStudioConfig,
  applyModelStudioConfigCn,
  applyModelStudioProviderConfig,
} from "./onboard.js";
import {
  applyDashScopeCompat,
  buildModelStudioApiProvider,
  buildModelStudioProvider,
  MODELSTUDIO_API_BASE_URL,
  MODELSTUDIO_API_PROVIDER_ID,
  MODELSTUDIO_CODING_PLAN_BASE_URLS,
  MODELSTUDIO_CODING_PLAN_DEFAULT_BASE_URL,
  MODELSTUDIO_PROVIDER_ID,
} from "./provider-catalog.js";

function primaryOf(cfg: ReturnType<typeof applyModelStudioConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" ? model?.primary : model;
}

function runtimeModel(overrides: Partial<ProviderRuntimeModel>): ProviderRuntimeModel {
  const recommended = realCatalogue.recommended(MODELSTUDIO_API_PROVIDER_ID);
  return {
    id: recommended.id,
    name: recommended.row.name,
    api: "openai-completions",
    provider: MODELSTUDIO_API_PROVIDER_ID,
    baseUrl: MODELSTUDIO_API_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
    ...overrides,
  } as ProviderRuntimeModel;
}

describe("model studio provider catalogue", () => {
  it("lists exactly the catalogue's rows for each surface, at its connection", () => {
    for (const [providerId, build, baseUrl] of [
      [MODELSTUDIO_PROVIDER_ID, buildModelStudioProvider, MODELSTUDIO_CODING_PLAN_DEFAULT_BASE_URL],
      [MODELSTUDIO_API_PROVIDER_ID, buildModelStudioApiProvider, MODELSTUDIO_API_BASE_URL],
    ] as const) {
      const provider = build();
      const rows = curatedRowsForProvider(providerId);
      expect(rows.length, providerId).toBeGreaterThan(0);
      expect(provider).toMatchObject({ baseUrl, api: "openai-completions" });
      expect(provider.models.map((model) => model.id)).toEqual(rows.map((row) => row.id));
    }
  });

  it("reads the catalogue in hand when asked, not a copy taken at import", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(buildModelStudioProvider().models).toEqual([]);
      expect(buildModelStudioApiProvider().models).toEqual([]);
    } finally {
      restore();
    }
    expect(buildModelStudioProvider().models.length).toBeGreaterThan(0);
  });

  it("bills the Coding Plan from the plan, with its terms note, and pay as you go per token", () => {
    for (const row of curatedRowsForProvider(MODELSTUDIO_PROVIDER_ID)) {
      expect(row.cost, row.id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    for (const row of curatedRowsForProvider(MODELSTUDIO_API_PROVIDER_ID)) {
      expect(row.cost?.input, row.id).toBeGreaterThan(0);
      expect(row.cost?.output, row.id).toBeGreaterThan(0);
    }
    expect(curatedProviderAccount(MODELSTUDIO_PROVIDER_ID)?.termsNote).toBeTruthy();
    expect(curatedProviderAccount(MODELSTUDIO_API_PROVIDER_ID)).toBeUndefined();
  });

  it("refuses a forced tool choice on the Qwen rows, as DashScope documents", () => {
    // Every pay-as-you-go row is a Qwen model, and so is the Coding Plan's recommended row.
    for (const row of curatedRowsForProvider(MODELSTUDIO_API_PROVIDER_ID)) {
      expect(row.forcedToolChoice, row.id).toBe(false);
    }
    expect(realCatalogue.recommended(MODELSTUDIO_PROVIDER_ID).row.forcedToolChoice).toBe(false);
  });
});

describe("DashScope wire shape", () => {
  it("sends enable_thinking, replays reasoning_content and asks for streaming usage", () => {
    const patched = applyDashScopeCompat(runtimeModel({ compat: { supportsStrictMode: false } }));
    expect(patched.compat).toEqual({
      supportsStrictMode: false,
      thinkingFormat: "qwen",
      requiresReasoningContentOnAssistantMessages: true,
      supportsUsageInStreaming: true,
    });
  });

  it("returns the same model when the wire shape is already set", () => {
    const once = applyDashScopeCompat(runtimeModel({}));
    expect(applyDashScopeCompat(once)).toBe(once);
  });

  it("leaves a model on another adapter untouched", () => {
    const anthropic = runtimeModel({ api: "anthropic-messages" });
    expect(applyDashScopeCompat(anthropic)).toBe(anthropic);
  });
});

describe("model studio onboarding", () => {
  it("connects the Coding Plan (international or China) and seeds its recommended row, copying no rows", () => {
    for (const [apply, baseUrl] of [
      [applyModelStudioConfig, MODELSTUDIO_CODING_PLAN_BASE_URLS.intl],
      [applyModelStudioConfigCn, MODELSTUDIO_CODING_PLAN_BASE_URLS.cn],
    ] as const) {
      const cfg = apply({});
      expect(cfg.models?.providers?.[MODELSTUDIO_PROVIDER_ID]).toMatchObject({
        baseUrl,
        api: "openai-completions",
        models: [],
      });
      expect(primaryOf(cfg)).toBe(realCatalogue.recommended(MODELSTUDIO_PROVIDER_ID).ref);
    }
  });

  it("connects pay as you go under its own provider and seeds its recommended row", () => {
    const cfg = applyModelStudioApiConfig({});
    expect(cfg.models?.providers?.[MODELSTUDIO_API_PROVIDER_ID]).toMatchObject({
      baseUrl: MODELSTUDIO_API_BASE_URL,
      api: "openai-completions",
      models: [],
    });
    expect(cfg.models?.providers?.[MODELSTUDIO_PROVIDER_ID]).toBeUndefined();
    expect(primaryOf(cfg)).toBe(realCatalogue.recommended(MODELSTUDIO_API_PROVIDER_ID).ref);
  });

  it("keeps an operator's own rows and adds none", () => {
    const cfg = applyModelStudioProviderConfig({
      models: {
        providers: {
          modelstudio: {
            baseUrl: "https://old.example.com",
            api: "openai-completions",
            models: [
              {
                id: "operator-model",
                name: "Operator model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 1000,
                maxTokens: 100,
              },
            ],
          },
        },
      },
    });
    expect(cfg.models?.providers?.modelstudio?.baseUrl).toBe(MODELSTUDIO_CODING_PLAN_BASE_URLS.intl);
    expect(cfg.models?.providers?.modelstudio?.models.map((model) => model.id)).toEqual(["operator-model"]);
  });

  it("seeds no default when the catalogue has no Model Studio row", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(applyModelStudioConfig({}).agents?.defaults?.model).toBeUndefined();
    } finally {
      restore();
    }
  });
});

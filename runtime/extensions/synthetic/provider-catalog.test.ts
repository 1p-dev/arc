import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { curatedProviderAccount, curatedProviderBilling } from "../../src/catalog/curated-models.js";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { applySyntheticConfig, applySyntheticProviderConfig, syntheticDefaultModelRef } from "./onboard.js";
import { buildSyntheticProvider, SYNTHETIC_BASE_URL, SYNTHETIC_PROVIDER_ID } from "./provider-catalog.js";
import { wrapSyntheticStream } from "./stream.js";

function primaryOf(cfg: ReturnType<typeof applySyntheticConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

function rows() {
  return realCatalogue.all().filter((model) => model.provider === SYNTHETIC_PROVIDER_ID);
}

describe("Synthetic's models come from the curated catalogue", () => {
  it("builds the provider from exactly the catalogue's Synthetic rows", () => {
    const synthetic = rows();
    expect(synthetic.length).toBeGreaterThan(0);

    const provider = buildSyntheticProvider();

    expect(provider.baseUrl).toBe(SYNTHETIC_BASE_URL);
    expect(provider.api).toBe("openai-completions");
    expect(provider.models.map((model) => model.id)).toEqual(synthetic.map((model) => model.id));
    for (const model of provider.models) {
      const row = synthetic.find((candidate) => candidate.id === model.id)?.row;
      expect(model.cost, model.id).toEqual(row?.cost);
      expect(model.contextWindow, model.id).toBe(row?.contextWindow);
      expect(model.maxTokens, model.id).toBe(row?.maxTokens);
      expect(model.reasoning, model.id).toBe(row?.reasoning);
    }
  });

  it("seeds the recommended row as the default and writes no model rows into the config", () => {
    const recommended = realCatalogue.recommended(SYNTHETIC_PROVIDER_ID);

    expect(syntheticDefaultModelRef()).toBe(recommended.ref);

    const cfg = applySyntheticConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models?.providers?.synthetic).toMatchObject({
      baseUrl: SYNTHETIC_BASE_URL,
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
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    };

    const cfg = applySyntheticProviderConfig({
      models: { providers: { synthetic: { baseUrl: SYNTHETIC_BASE_URL, models: [legacyRow] } } },
    });

    expect(cfg.models?.providers?.synthetic?.models).toEqual([legacyRow]);
    expect(primaryOf(cfg)).toBeUndefined();
  });

  it("connects through a curated KNOWN_PROVIDERS entry that matches the extension", () => {
    const known = getKnownProvider(SYNTHETIC_PROVIDER_ID);

    expect(known).toMatchObject({
      id: SYNTHETIC_PROVIDER_ID,
      curated: true,
      api: buildSyntheticProvider().api,
      baseUrl: SYNTHETIC_BASE_URL,
      envVars: ["SYNTHETIC_API_KEY"],
    });
    expect(known?.card?.auth).toBe("api_key");
  });

  it("is one per-token surface whose connect card asks whether the account is on a plan", () => {
    // The billing ruling: every row carries its price, and an account marked
    // on a plan when connecting prices at zero (account.accountPlan).
    expect(curatedProviderAccount(SYNTHETIC_PROVIDER_ID)).toMatchObject({ accountPlan: true });
    expect(curatedProviderAccount(SYNTHETIC_PROVIDER_ID)?.plan).toBeUndefined();
    for (const { id, row } of rows()) {
      expect(row.cost?.input, id).toBeGreaterThan(0);
      expect(row.cost?.output, id).toBeGreaterThan(0);
    }
  });

  it("tells the person that a plan allows extra usage, and claims no overage the account may have to turn on", () => {
    expect(curatedProviderBilling(SYNTHETIC_PROVIDER_ID)).toEqual({ perToken: true, plan: true });
    expect(curatedProviderAccount(SYNTHETIC_PROVIDER_ID)?.billingNote).toMatch(/extra usage, billed/);
  });

  it("reads the catalogue in hand when called, so a catalogue with no Synthetic file seeds nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(syntheticDefaultModelRef()).toBeUndefined();
      expect(buildSyntheticProvider().models).toEqual([]);
      expect(primaryOf(applySyntheticConfig({}))).toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe("Synthetic's wire rules", () => {
  function send(id: string, thinkingLevel: Parameters<typeof wrapSyntheticStream>[1]) {
    const payload: Record<string, unknown> = { reasoning_effort: "medium" };
    let sentModel: Parameters<StreamFn>[0] | undefined;
    const underlying: StreamFn = (model, _context, options) => {
      sentModel = model;
      options?.onPayload?.(payload, model);
      return {} as ReturnType<StreamFn>;
    };
    void wrapSyntheticStream(underlying, thinkingLevel)(
      { provider: SYNTHETIC_PROVIDER_ID, id, api: "openai-completions", compat: {} } as Model<"openai-completions">,
      { messages: [] } as Context,
      {},
    );
    return {
      payload,
      compat: sentModel?.compat as { supportsDeveloperRole?: boolean; supportsStore?: boolean } | undefined,
    };
  }

  it("sends each row's own default level, and never the developer role or store", () => {
    for (const { id, row } of rows()) {
      const sent = send(id, undefined);
      expect(sent.payload.reasoning_effort, id).toBe(row.effort?.default);
      expect(sent.compat?.supportsDeveloperRole, id).toBe(false);
      expect(sent.compat?.supportsStore, id).toBe(false);
    }
  });

  it("sends only levels the row lists, clamping one it does not", () => {
    for (const { id, row } of rows()) {
      const levels = row.effort?.levels ?? [];
      for (const level of levels) {
        expect(send(id, level as Parameters<typeof wrapSyntheticStream>[1]).payload.reasoning_effort, id).toBe(level);
      }
      const clamped = send(id, "minimal").payload.reasoning_effort;
      expect(levels, id).toContain(clamped);
    }
  });
});

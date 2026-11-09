import type { StreamFn } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import {
  curatedAnthropicAdaptiveThinking,
  curatedEffortSpec,
  curatedModelParams,
  isCuratedChatUnsupported,
} from "../../src/catalog/curated-models.js";
import { registerCuratedProviders } from "../../src/catalog/register-curated-providers.js";
import { fixtureModel, installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { vercelGatewayRoutingFrom, wrapVercelGatewayRouting } from "./gateway-routing.js";
import {
  applyVercelAiGatewayConfig,
  applyVercelAiGatewayProviderConfig,
  vercelAiGatewayDefaultModelRef,
} from "./onboard.js";
import {
  buildVercelAiGatewayProvider,
  VERCEL_AI_GATEWAY_BASE_URL,
  VERCEL_AI_GATEWAY_PROVIDER_ID,
} from "./provider-catalog.js";

function primaryOf(cfg: ReturnType<typeof applyVercelAiGatewayConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

/** The gateway's chat rows: its decision rows answer the decision service, never chat. */
function vercelRows() {
  const rows = realCatalogue
    .all()
    .filter(
      (model) =>
        model.provider === VERCEL_AI_GATEWAY_PROVIDER_ID && !isCuratedChatUnsupported(model.provider, model.id),
    );
  expect(rows.length).toBeGreaterThan(0);
  return rows;
}

function capturingRegistry() {
  const calls: Array<{ id: string; config: { baseUrl?: string; models?: Array<{ id: string; baseUrl?: string }> } }> =
    [];
  return {
    calls,
    registerProvider(id: string, config: (typeof calls)[number]["config"]) {
      calls.push({ id, config });
    },
  };
}

describe("Vercel AI Gateway's models come from the curated catalogue", () => {
  it("builds the provider from exactly the catalogue's Vercel rows, each on its own wire API", () => {
    const rows = vercelRows();

    const provider = buildVercelAiGatewayProvider();

    expect(provider.baseUrl).toBe(VERCEL_AI_GATEWAY_BASE_URL);
    expect(provider.api).toBe("anthropic-messages");
    expect(provider.models.map((model) => model.id)).toEqual(rows.map((model) => model.id));
    for (const model of provider.models) {
      const row = rows.find((candidate) => candidate.id === model.id)?.row;
      expect(model.api, model.id).toBe(row?.api);
      expect(model.cost, model.id).toEqual(row?.cost);
      expect(model.contextWindow, model.id).toBe(row?.contextWindow);
      expect(model.maxTokens, model.id).toBe(row?.maxTokens);
      expect(model.reasoning, model.id).toBe(row?.reasoning);
    }
  });

  it("seeds the recommended row as the default and writes no model rows into the config", () => {
    const recommended = realCatalogue.recommended(VERCEL_AI_GATEWAY_PROVIDER_ID);

    expect(vercelAiGatewayDefaultModelRef()).toBe(recommended.ref);

    const cfg = applyVercelAiGatewayConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models?.providers?.[VERCEL_AI_GATEWAY_PROVIDER_ID]).toMatchObject({
      baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
      api: "anthropic-messages",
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

    const cfg = applyVercelAiGatewayProviderConfig({
      models: {
        providers: { [VERCEL_AI_GATEWAY_PROVIDER_ID]: { baseUrl: VERCEL_AI_GATEWAY_BASE_URL, models: [legacyRow] } },
      },
    });

    expect(cfg.models?.providers?.[VERCEL_AI_GATEWAY_PROVIDER_ID]?.models).toEqual([legacyRow]);
    expect(primaryOf(cfg)).toBeUndefined();
  });

  it("connects through a curated KNOWN_PROVIDERS entry that matches the extension", () => {
    const known = getKnownProvider(VERCEL_AI_GATEWAY_PROVIDER_ID);

    expect(known).toMatchObject({
      id: VERCEL_AI_GATEWAY_PROVIDER_ID,
      curated: true,
      api: buildVercelAiGatewayProvider().api,
      baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
      envVars: ["AI_GATEWAY_API_KEY"],
    });
    expect(known?.card?.auth).toBe("api_key");
  });

  it("registers each row at its wire API's URL: Messages at the root, Chat Completions under /v1", () => {
    const known = getKnownProvider(VERCEL_AI_GATEWAY_PROVIDER_ID);
    expect(known?.baseUrlByApi).toEqual({ "openai-completions": `${VERCEL_AI_GATEWAY_BASE_URL}/v1` });
    // The entry names its wire API: only one the catalogue decides leaves it out.
    const api =
      known?.api ?? expect.unreachable(`${VERCEL_AI_GATEWAY_PROVIDER_ID}'s KNOWN_PROVIDERS entry names no api`);
    const registry = capturingRegistry();

    registerCuratedProviders(registry as never, {
      gatedProviders: [{ id: known!.id, baseUrl: known!.baseUrl, api, baseUrlByApi: known!.baseUrlByApi }],
    });

    const registered = registry.calls.find((entry) => entry.id === VERCEL_AI_GATEWAY_PROVIDER_ID)?.config;
    expect(registered?.baseUrl).toBe(VERCEL_AI_GATEWAY_BASE_URL);
    const rows = vercelRows();
    // Both wire APIs are in use, so the test covers each placement.
    expect(new Set(rows.map((model) => model.row.api))).toEqual(new Set(["anthropic-messages", "openai-completions"]));
    for (const { id, row } of rows) {
      const model = registered?.models?.find((candidate) => candidate.id === id);
      expect(model, id).toBeDefined();
      // A Messages row has no model-level URL, so it dispatches at the provider's root.
      expect(model?.baseUrl, id).toBe(
        row.api === "openai-completions" ? `${VERCEL_AI_GATEWAY_BASE_URL}/v1` : undefined,
      );
    }
  });

  it("sends every Messages API row Anthropic's adaptive payload, from an adaptive effort spec", () => {
    const messagesRows = vercelRows().filter((model) => model.row.api === "anthropic-messages");
    expect(messagesRows.length).toBeGreaterThan(0);

    for (const { id } of messagesRows) {
      expect(curatedAnthropicAdaptiveThinking(VERCEL_AI_GATEWAY_PROVIDER_ID, id), id).toBe(true);
      expect(curatedEffortSpec(VERCEL_AI_GATEWAY_PROVIDER_ID, id)?.levels, id).toContain("adaptive");
    }
  });

  it("reads the catalogue in hand when called, so a catalogue with no Vercel file seeds nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(vercelAiGatewayDefaultModelRef()).toBeUndefined();
      expect(buildVercelAiGatewayProvider().models).toEqual([]);
      expect(primaryOf(applyVercelAiGatewayConfig({}))).toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe("Vercel AI Gateway provider routing", () => {
  function capturingStreamFn() {
    const models: unknown[] = [];
    const streamFn = ((model: unknown) => {
      models.push(model);
      return undefined as never;
    }) as unknown as StreamFn;
    return { models, streamFn };
  }

  it("pins a row with routing params to its maker's endpoint through the model's compat", () => {
    const pinned = vercelRows().find(({ id }) =>
      vercelGatewayRoutingFrom(curatedModelParams(VERCEL_AI_GATEWAY_PROVIDER_ID, id)),
    );
    expect(pinned, "a Vercel row pins its maker's endpoint").toBeDefined();
    const params = curatedModelParams(VERCEL_AI_GATEWAY_PROVIDER_ID, pinned!.id);
    const gateway = (params?.providerOptions as { gateway?: unknown } | undefined)?.gateway;
    const { models, streamFn } = capturingStreamFn();

    const wrapped = wrapVercelGatewayRouting(streamFn, params);
    void wrapped?.({ id: pinned!.id, compat: { supportsStore: false } } as never, {} as never, undefined);

    expect(models).toEqual([{ id: pinned!.id, compat: { supportsStore: false, vercelGatewayRouting: gateway } }]);
  });

  it("leaves a row with no routing params on the stream function it was given", () => {
    const unpinned = vercelRows().find(
      ({ id }) => !vercelGatewayRoutingFrom(curatedModelParams(VERCEL_AI_GATEWAY_PROVIDER_ID, id)),
    );
    expect(unpinned, "a Vercel row carries no routing").toBeDefined();
    const { streamFn } = capturingStreamFn();

    expect(wrapVercelGatewayRouting(streamFn, curatedModelParams(VERCEL_AI_GATEWAY_PROVIDER_ID, unpinned!.id))).toBe(
      streamFn,
    );
  });

  it("reads only a non-empty order or only list of provider names", () => {
    expect(vercelGatewayRoutingFrom(undefined)).toBeUndefined();
    expect(vercelGatewayRoutingFrom({ providerOptions: { gateway: { order: [] } } })).toBeUndefined();
    expect(vercelGatewayRoutingFrom({ providerOptions: { gateway: { order: [1] } } })).toBeUndefined();
    expect(vercelGatewayRoutingFrom({ providerOptions: { gateway: { only: ["a"], sort: "cost" } } })).toEqual({
      only: ["a"],
    });
  });
});

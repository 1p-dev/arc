// The auth single-store auto-detects ON from the dev box's real ~/.1p auth-profiles.json, so a test using a temp
// agentDir would read and write the canonical HOME store. Module scope, above the imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import cliproxyPlugin from "../../extensions/cliproxy/index.js";
import playerOneProviderPlugin from "../../extensions/player-one-provider/index.js";
import playerOneTrialPlugin from "../../extensions/player-one-trial/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import {
  __setModelCatalogAugmentForTest,
  loadModelCatalog,
  type ModelCatalogEntry,
  resetModelCatalogCacheForTest,
} from "./model-catalog.js";
import { applyPlayerOnePlanModel } from "./providers/player-one-plan-models.js";
import type { ProviderRecord } from "./providers/store.js";

// Plan section 7 (A-1201-11, A2): only Player One Trial's plan row is masked. A customer's own CLIProxyAPI router, here a stub
// that lists two models, keeps its real names in models.list beside a plan account's one "Player One AI" row, whose
// real model appears nowhere in the list. The mask keys on the plan row alone: the router speaks
// the same CLIProxyAPI wire and could list the very same models.

// The providers store and the discovery cache are the router's two inputs; the test decides both.
const inputs = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  discovered: new Map<string, ModelDefinitionConfig[]>(),
}));
vi.mock("./providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/store.js")>()),
  readProviders: () => inputs.records,
}));
vi.mock("./providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/discovery-cache.js")>()),
  getDiscoveredModels: (providerId: string) => inputs.discovered.get(providerId) ?? [],
}));
// Bundled plugins through vitest's own import, not the plugin loader (test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([cliproxyPlugin, playerOneProviderPlugin, playerOneTrialPlugin]);

const FIXTURE_KEY = "fixture-key-never-sent"; // secret-scan-ok: inert fixture
const ROUTER_MODELS = ["gemini-4-neon", "claude-sonnet-5-5"];

const routerModel = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 32_000,
});

let agentDir: string;
let listed: Array<ModelCatalogEntry & { provider: string }>;
let fetched: (ModelCatalogEntry & { billing?: string }) | null;

beforeAll(async () => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1ai-mask-"));
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        // As the plan check writes it (`player-one-plans.ts` planCredential), its key held inline for the test.
        "player-one-trial:plan-trial": {
          type: "api_key",
          provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
          key: FIXTURE_KEY,
          metadata: { vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER, playerOnePlanId: "trial" },
        },
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: FIXTURE_KEY },
      },
    },
    agentDir,
  );
  inputs.records = [
    {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "https://router.example.test",
      api: "openai-completions",
      enabled: true,
      discovery: true,
      position: 0,
    },
  ];
  inputs.discovered.set("cliproxy", ROUTER_MODELS.map(routerModel));
  applyPlayerOnePlanModel({
    planId: "trial",
    displayName: "Player One AI",
    model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
  });
  resetModelCatalogCacheForTest();
  __setModelCatalogAugmentForTest(async () => []);
  const catalog = await loadModelCatalog({ config: {} as PlayerOneConfig, useCache: false });
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => catalog } as never,
    client: null,
    req: { type: "req", id: "req-1", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, { models: typeof listed }];
  expect(ok).toBe(true);
  listed = payload.models;
  const getRespond = vi.fn();
  await modelsHandlers["models.get"]({
    params: { provider: PLAYER_ONE_TRIAL_PROVIDER_ID, id: PLAYER_ONE_AI_MODEL_ID },
    respond: getRespond as never,
    context: { loadGatewayModelCatalog: async () => catalog } as never,
    client: null,
    req: { type: "req", id: "req-2", method: "models.get" },
    isWebchatConnect: () => false,
  });
  fetched = (getRespond.mock.calls[0] as [boolean, { model: typeof fetched }])[1].model;
}, 180_000);

afterAll(() => {
  applyPlayerOnePlanModel(undefined);
  __setModelCatalogAugmentForTest();
  resetModelCatalogCacheForTest();
  vi.unstubAllEnvs();
  fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("models.list with a Player One AI plan and a customer's own router", () => {
  it("offers the plan account exactly one model, Player One AI, recommended, with one effort level", () => {
    const plan = listed.filter((model) => model.provider === PLAYER_ONE_TRIAL_PROVIDER_ID);
    expect(plan.map((model) => [model.id, model.name, model.recommended])).toEqual([
      [PLAYER_ONE_AI_MODEL_ID, "Player One AI", true],
    ]);
    expect(plan[0]?.effort?.levels).toHaveLength(1);
    expect(plan[0]?.canonicalRef).toBeUndefined();
  });

  it("never names the plan's real model, anywhere in the list", () => {
    const plan = listed.filter((model) => model.provider === PLAYER_ONE_TRIAL_PROVIDER_ID);
    expect(JSON.stringify(plan)).not.toMatch(/haiku|Haiku|claude-|Claude/u);
  });

  // Trust review of #782, P1-1: the row's wire, tokenizer family, list price and grades each name or fingerprint the
  // real model (its maker, its generation, its tier). No client reads them: models.list, models.get.
  it("hides the real model's maker, wire, tokenizer family, price and grades from models.list and models.get", () => {
    const plan = listed.filter((model) => model.provider === PLAYER_ONE_TRIAL_PROVIDER_ID);
    expect(fetched).not.toBeNull();
    for (const row of [plan[0], fetched] as Array<Record<string, unknown>>) {
      expect(row.tokenizerFamily).toBeUndefined();
      expect(row.api).toBeUndefined();
      expect(row.grades).toBeUndefined();
      expect(row.canonicalRef).toBeUndefined();
      expect(Object.values((row.cost ?? {}) as Record<string, number>).every((price) => price === 0)).toBe(true);
      expect(JSON.stringify(row)).not.toMatch(
        /anthropic|openai|google|gemini|gpt-|claude|haiku|messages|completions/iu,
      );
    }
  });

  // Trust review of #782, P1-2: Player One AI comes with the plan.
  it("says the plan row is Included, never pay per use", () => {
    const plan = listed.find((model) => model.provider === PLAYER_ONE_TRIAL_PROVIDER_ID) as { billing?: string };
    expect(plan.billing).toBe("included");
    expect(fetched?.billing).toBe("included");
  });

  it("keeps the router's real names beside it", () => {
    const router = listed.filter((model) => model.provider === "cliproxy");
    expect(router.map((model) => model.id).toSorted()).toEqual(ROUTER_MODELS.toSorted());
    for (const model of router) {
      expect(model.name).not.toBe("Player One AI");
      // Its wire is its own, never masked: the mask keys on the plan row alone.
      expect(model.api).toBe("openai-completions");
      expect((model as { billing?: string }).billing).not.toBe("included");
    }
  });

  // T-1202: the private gateway canonical ref lets internal cache wrappers recognise the real model on
  // player-one-trial/player-one-ai without ever exposing canonicalRef or the real model name on RPCs.
  it("never exposes canonicalRef or the real model in models.list / models.get after a model change", async () => {
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "anthropic/claude-sonnet-5-5", tools: [] },
    });
    try {
      resetModelCatalogCacheForTest();
      __setModelCatalogAugmentForTest(async () => []);
      const sonnetCatalog = await loadModelCatalog({ config: {} as PlayerOneConfig, useCache: false });
      const listRespond = vi.fn();
      await modelsHandlers["models.list"]({
        params: {},
        respond: listRespond as never,
        context: { loadGatewayModelCatalog: async () => sonnetCatalog } as never,
        client: null,
        req: { type: "req", id: "req-sonnet-list", method: "models.list" },
        isWebchatConnect: () => false,
      });
      const [listOk, listPayload] = listRespond.mock.calls[0] as [boolean, { models: typeof listed }];
      expect(listOk).toBe(true);
      const planRows = listPayload.models.filter((model) => model.provider === PLAYER_ONE_TRIAL_PROVIDER_ID);
      expect(planRows).toHaveLength(1);

      const getRespond = vi.fn();
      await modelsHandlers["models.get"]({
        params: { provider: PLAYER_ONE_TRIAL_PROVIDER_ID, id: PLAYER_ONE_AI_MODEL_ID },
        respond: getRespond as never,
        context: { loadGatewayModelCatalog: async () => sonnetCatalog } as never,
        client: null,
        req: { type: "req", id: "req-sonnet-get", method: "models.get" },
        isWebchatConnect: () => false,
      });
      const sonnetFetched = (getRespond.mock.calls[0] as [boolean, { model: typeof fetched }])[1].model;
      expect(sonnetFetched).not.toBeNull();
      for (const row of [planRows[0], sonnetFetched] as Array<Record<string, unknown>>) {
        expect(row.id).toBe(PLAYER_ONE_AI_MODEL_ID);
        expect(row.canonicalRef).toBeUndefined();
        expect(row.api).toBeUndefined();
        expect(row.tokenizerFamily).toBeUndefined();
        expect(row.grades).toBeUndefined();
        expect(Object.values((row.cost ?? {}) as Record<string, number>).every((price) => price === 0)).toBe(true);
        expect(JSON.stringify(row)).not.toMatch(/anthropic|claude|sonnet|messages/iu);
      }
    } finally {
      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
      });
      resetModelCatalogCacheForTest();
    }
  });
});

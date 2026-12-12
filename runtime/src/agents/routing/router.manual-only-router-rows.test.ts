import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import ollamaPlugin from "../../../extensions/ollama/index.js";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import playerOneModelsPlugin from "../../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { isCuratedManualOnly } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { harnessArcDefaultModel } from "../../gateway/harness-pool/default-model.js";
import { harnessPoolList } from "../../gateway/harness-pool/list.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { autoModelChoices, autoModelRowsForProvider } from "../auto-model/candidates.js";
import {
  __setModelCatalogAugmentForTest,
  __setModelCatalogImportForTest,
  loadModelCatalog,
  resetModelCatalogCacheForTest,
} from "../model-catalog.js";
import { pickChainEntries, pickFor, resetModelPicksForTests } from "../model-picks.js";
import { sanitizeEnrichedRouterModels } from "../pi-model-discovery.js";
import {
  clearDiscoveredModelMetadata,
  getDiscoveredModelMetadata,
  setDiscoveredModelMetadata,
} from "../providers/discovered-model-metadata.js";
import { createCuratedRouterCatalogueLookup } from "../providers/router-model-map/catalogue-lookup.js";
import { enrichRouterDiscoveredModels } from "../providers/router-model-map/enrich.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import {
  clearVirtualAccountModelEffortsForTests,
  registerVirtualAccountProviders,
  synthesizeVirtualAccountModel,
} from "../providers/virtual-account-models.js";
import {
  _routerInternals,
  collectRoutedModelKeys,
  flushRouterCaches,
  primeRouterCatalog,
  resolveProviderFlagships,
  resolveRoute,
} from "./router.js";
import { setModelIgnored, setRoutingDbPathForTests, setSessionRoute } from "./store.js";

// Load bundled provider plugins through vitest rather than cold jiti transpilation (test/helpers/bundled-provider-plugins.ts).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([
  cliproxyPlugin,
  googleAntigravityPlugin,
  ollamaPlugin,
  openaiCodexPlugin,
  playerOneModelsPlugin,
]);

const tmpDirs: string[] = [];
const prevEnv = {
  stateDir: process.env.PLAYER_ONE_STATE_DIR,
  agentDir: process.env.PLAYER_ONE_AGENT_DIR,
  singleStore: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
};
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
recheckAuthSingleStoreEnabled();

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function freshStores(): string {
  const dir = makeTmpDir("router-manual-only-router-rows-");
  process.env.PLAYER_ONE_STATE_DIR = dir;
  process.env.PLAYER_ONE_AGENT_DIR = dir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  recheckAuthSingleStoreEnabled();
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  resetModelCatalogCacheForTest();
  resetModelPicksForTests();
  return dir;
}

function connect(...ids: string[]): void {
  for (const id of ids) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
}

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

function stubCliProxyAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({
      provider: "cliproxy",
      displayName: "CLIProxyAPI",
      windows: [],
    }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

/** Verifies the real bundled catalogue carries the manualOnly rows under test (no synthetic catalogue rows). */
function assertBundledManualOnlyRows(): void {
  expect(isCuratedManualOnly("anthropic", "claude-opus-4-6")).toBe(true);
  expect(isCuratedManualOnly("openai", "gpt-6.3-astra")).toBe(true);
  expect(isCuratedManualOnly("openai-codex", "gpt-6.3-astra")).toBe(true);
  expect(isCuratedManualOnly("anthropic", "claude-opus-5-5")).toBe(false);
  expect(isCuratedManualOnly("openai", "gpt-6.2-astra")).toBe(false);
  expect(isCuratedManualOnly("openai-codex", "gpt-6.2-astra")).toBe(false);
}

function makeVirtualAccount(params: {
  provider: string;
  prefix: string;
  servedModels: string[];
}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: params.provider,
    keyRef: { source: "vault", provider: "default", id: "router-client:cliproxy" },
    accountKind: "subscription",
    servedModels: params.servedModels,
    servedKinds: ["chat", "image-description", "pdf-reading"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: params.prefix,
      ref: `ref-${params.prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

afterEach(() => {
  clearDiscoveredModelMetadata();
  clearVirtualAccountAdaptersForTests();
  clearVirtualAccountModelEffortsForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  _routerInternals.primedCatalogForTests = null;
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  resetModelCatalogCacheForTest();
  resetModelPicksForTests();
  if (prevEnv.stateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevEnv.stateDir;
  }
  if (prevEnv.agentDir === undefined) {
    delete process.env.PLAYER_ONE_AGENT_DIR;
  } else {
    process.env.PLAYER_ONE_AGENT_DIR = prevEnv.agentDir;
  }
  if (prevEnv.singleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevEnv.singleStore;
  }
  recheckAuthSingleStoreEnabled();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("manualOnly carried onto router and virtual-account rows (T-1211)", () => {
  it("carries manualOnly from canonical curated rows in virtual-account synthesis and metadata registration", () => {
    assertBundledManualOnlyRows();

    const claudeViaCliProxy = synthesizeVirtualAccountModel({
      provider: "cliproxy",
      modelId: "claude-opus-4-6",
      accountKind: "subscription",
    });
    expect(claudeViaCliProxy.canonicalRef).toBe("anthropic/claude-opus-4-6");
    expect(claudeViaCliProxy.manualOnly).toBe(true);

    const claudeParenViaCliProxy = synthesizeVirtualAccountModel({
      provider: "cliproxy",
      modelId: "claude-opus-4-6(high)",
      accountKind: "subscription",
    });
    expect(claudeParenViaCliProxy.canonicalRef).toBe("anthropic/claude-opus-4-6");
    expect(claudeParenViaCliProxy.manualOnly).toBe(true);

    const claudeViaAntigravity = synthesizeVirtualAccountModel({
      provider: "google-antigravity",
      modelId: "claude-opus-4-6-high",
      accountKind: "subscription",
    });
    expect(claudeViaAntigravity.canonicalRef).toBe("anthropic/claude-opus-4-6");
    expect(claudeViaAntigravity.manualOnly).toBe(true);

    const gpt63ViaCliProxy = synthesizeVirtualAccountModel({
      provider: "cliproxy",
      modelId: "gpt-6.3-astra",
      accountKind: "subscription",
    });
    expect(gpt63ViaCliProxy.canonicalRef).toBe("openai/gpt-6.3-astra");
    expect(gpt63ViaCliProxy.manualOnly).toBe(true);

    const gpt63ViaCodex = synthesizeVirtualAccountModel({
      provider: "openai-codex",
      modelId: "gpt-6.3-astra",
      accountKind: "subscription",
    });
    expect(gpt63ViaCodex.canonicalRef).toBe("openai-codex/gpt-6.3-astra");
    expect(gpt63ViaCodex.manualOnly).toBe(true);

    // Non-manualOnly siblings remain unmarked.
    expect(
      synthesizeVirtualAccountModel({
        provider: "cliproxy",
        modelId: "claude-opus-5-5",
        accountKind: "subscription",
      }).manualOnly,
    ).toBeUndefined();
    expect(
      synthesizeVirtualAccountModel({
        provider: "cliproxy",
        modelId: "gpt-6.2-astra",
        accountKind: "subscription",
      }).manualOnly,
    ).toBeUndefined();

    // registerVirtualAccountProviders persists manualOnly in discovered-model-metadata.
    registerVirtualAccountAdapter(stubCliProxyAdapter());
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:via:cliproxy:a1": makeVirtualAccount({
          provider: "cliproxy",
          prefix: "a1",
          servedModels: ["claude-opus-4-6", "gpt-6.3-astra", "gpt-6.2-astra"],
        }),
      },
    };
    registerVirtualAccountProviders(
      { registerProvider: vi.fn(), getAll: () => [] } as unknown as Parameters<
        typeof registerVirtualAccountProviders
      >[0],
      store,
    );
    expect(getDiscoveredModelMetadata("cliproxy", "claude-opus-4-6")?.manualOnly).toBe(true);
    expect(getDiscoveredModelMetadata("cliproxy", "gpt-6.3-astra")?.manualOnly).toBe(true);
    expect(getDiscoveredModelMetadata("cliproxy", "gpt-6.2-astra")?.manualOnly).toBeUndefined();
  });

  it("carries manualOnly through router model enrichment, sanitization, and loadModelCatalog while keeping rows visible", async () => {
    freshStores();
    assertBundledManualOnlyRows();

    const rawModels = [
      { id: "claude-opus-4-6", ownedBy: "anthropic" },
      { id: "claude-opus-4-6(high)", ownedBy: "anthropic" },
      { id: "gpt-6.3-astra", ownedBy: "openai" },
      { id: "gpt-6.2-astra", ownedBy: "openai" },
    ];
    // No model-map entry needed: deterministic catalogue match still carries manualOnly.
    const enriched = enrichRouterDiscoveredModels(
      {
        provider: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        models: rawModels,
      },
      { catalogLookup: createCuratedRouterCatalogueLookup(), operatorOverrides: false },
    );
    expect(enriched.find((m) => m.id === "claude-opus-4-6")?.manualOnly).toBe(true);
    expect(enriched.find((m) => m.id === "claude-opus-4-6(high)")?.manualOnly).toBe(true);
    expect(enriched.find((m) => m.id === "gpt-6.3-astra")?.manualOnly).toBe(true);
    expect(enriched.find((m) => m.id === "gpt-6.2-astra")?.manualOnly).toBeUndefined();

    // Even if an extension omits or falsifies manualOnly, sanitizeEnrichedRouterModels restores it from the signed catalogue.
    const sanitized = sanitizeEnrichedRouterModels({
      anchorBaseUrl: "http://127.0.0.1:8317/v1",
      defaultApi: "openai-completions",
      rawModels,
      enriched: enriched.map((row) => ({ ...row, manualOnly: false })),
    });
    expect(sanitized.find((m) => m.id === "claude-opus-4-6")?.manualOnly).toBe(true);
    expect(sanitized.find((m) => m.id === "claude-opus-4-6(high)")?.manualOnly).toBe(true);
    expect(sanitized.find((m) => m.id === "gpt-6.3-astra")?.manualOnly).toBe(true);
    expect(sanitized.find((m) => m.id === "gpt-6.2-astra")?.manualOnly).toBeUndefined();

    // Record discovered metadata and verify loadModelCatalog emits manualOnly on cliproxy rows while keeping them pickable.
    for (const model of sanitized) {
      setDiscoveredModelMetadata("cliproxy", model.id, {
        ...(model.canonicalRef ? { canonicalRef: model.canonicalRef } : {}),
        ...(model.manualOnly ? { manualOnly: true } : {}),
        mappingStatus: model.mappingStatus,
        contextWindowKnown: model.contextWindowKnown,
        maxTokensKnown: model.maxTokensKnown,
        costUnknown: model.costUnknown,
      });
    }
    __setModelCatalogAugmentForTest(async () => []);
    __setModelCatalogImportForTest(
      async () =>
        ({
          discoverAuthStorage: () => ({}),
          discoverModels: async () => ({
            getAll: () =>
              sanitized.map((m) => ({
                id: m.id,
                name: m.name,
                provider: "cliproxy",
                api: m.api,
                contextWindow: m.contextWindow,
                maxTokens: m.maxTokens, // secret-scan-ok: model output token limit field
                reasoning: m.reasoning,
                input: m.input,
                cost: m.cost,
              })),
          }),
        }) as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof __setModelCatalogImportForTest>[0]>>>,
    );

    const catalog = await loadModelCatalog({ config: {} as PlayerOneConfig, useCache: false });
    const opusEntry = catalog.find((m) => m.provider === "cliproxy" && m.id === "claude-opus-4-6");
    const opusHighEntry = catalog.find((m) => m.provider === "cliproxy" && m.id === "claude-opus-4-6(high)");
    const gpt63Entry = catalog.find((m) => m.provider === "cliproxy" && m.id === "gpt-6.3-astra");
    const gpt62Entry = catalog.find((m) => m.provider === "cliproxy" && m.id === "gpt-6.2-astra");

    expect(opusEntry?.manualOnly).toBe(true);
    expect(opusHighEntry?.manualOnly).toBe(true);
    expect(gpt63Entry?.manualOnly).toBe(true);
    expect(gpt62Entry?.manualOnly).toBeUndefined();
  });

  it("skips manualOnly Claude and GPT-6.3 Astra router/virtual-account rows in Auto candidates", () => {
    const dir = freshStores();
    assertBundledManualOnlyRows();

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:via:cliproxy:a1": makeVirtualAccount({
          provider: "cliproxy",
          prefix: "a1",
          servedModels: ["claude-opus-4-6", "claude-opus-5-5", "gpt-6.3-astra", "gpt-6.2-astra"],
        }),
        "openai-codex:via:cliproxy:a6": makeVirtualAccount({
          provider: "openai-codex",
          prefix: "a6",
          servedModels: ["gpt-6.2-astra", "gpt-6.3-astra"],
        }),
        "google-antigravity:via:cliproxy:a8": makeVirtualAccount({
          provider: "google-antigravity",
          prefix: "a8",
          servedModels: ["claude-opus-4-6-high", "claude-opus-4-6-thinking", "claude-sonnet-5-5-high"],
        }),
      },
    };
    saveAuthProfileStore(store, dir);

    const cliproxyRows = autoModelRowsForProvider("cliproxy").map((r) => r.id);
    expect(cliproxyRows).not.toContain("claude-opus-4-6");
    expect(cliproxyRows).not.toContain("gpt-6.3-astra");
    expect(cliproxyRows).toContain("claude-opus-5-5");
    expect(cliproxyRows).toContain("gpt-6.2-astra");

    // Virtual accounts under openai-codex must NOT re-inject gpt-6.3-astra after curatedAutoModelRows skipped it.
    const codexRows = autoModelRowsForProvider("openai-codex").map((r) => r.id);
    expect(codexRows).not.toContain("gpt-6.3-astra");
    expect(codexRows).toContain("gpt-6.2-astra");

    // Virtual accounts under google-antigravity must skip Claude manualOnly variants too.
    const agRows = autoModelRowsForProvider("google-antigravity").map((r) => r.id);
    expect(agRows).not.toContain("claude-opus-4-6-high");
    expect(agRows).not.toContain("claude-opus-4-6-thinking");
    expect(agRows).toContain("claude-sonnet-5-5-high");

    // Even a narrowed Auto list (`only`) must not admit manualOnly rows.
    const only = new Set(["cliproxy/claude-opus-4-6", "cliproxy/gpt-6.3-astra", "cliproxy/gpt-6.2-astra"]);
    const narrowedRows = autoModelRowsForProvider("cliproxy", { only }).map((r) => r.id);
    expect(narrowedRows).not.toContain("claude-opus-4-6");
    expect(narrowedRows).not.toContain("gpt-6.3-astra");
    expect(narrowedRows).toContain("gpt-6.2-astra");
    const narrowedChoices = autoModelChoices({
      providers: ["cliproxy"],
      ignored: new Set(),
      only,
      kindOf: () => "subscription",
      rowsOf: (provider) => autoModelRowsForProvider(provider, { only }),
    });
    expect(narrowedChoices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`))).toEqual([
      "cliproxy/gpt-6.2-astra",
    ]);

    // Full autoModelChoices across cliproxy + openai-codex + google-antigravity excludes both manualOnly families.
    const choices = autoModelChoices({
      providers: ["cliproxy", "openai-codex", "google-antigravity"],
      ignored: new Set(),
      kindOf: () => "subscription",
      rowsOf: (provider) => autoModelRowsForProvider(provider),
    });
    const keys = choices.map((c) => c.key);
    const allRefs = choices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`));
    expect(keys).not.toContain("claude-opus-4.6");
    expect(keys).not.toContain("gpt-6.3-astra");
    expect(allRefs).not.toContain("cliproxy/claude-opus-4-6");
    expect(allRefs).not.toContain("cliproxy/gpt-6.3-astra");
    expect(allRefs).not.toContain("openai-codex/gpt-6.3-astra");
    expect(allRefs).not.toContain("google-antigravity/claude-opus-4-6-high");
    expect(allRefs).toContain("cliproxy/gpt-6.2-astra");
    expect(allRefs).toContain("cliproxy/claude-opus-5-5");
  });

  it("skips manualOnly cliproxy rows in router automatic lists and pick-by-need, while hand picks still work", async () => {
    const dir = freshStores();
    assertBundledManualOnlyRows();
    connect("cliproxy");

    // Prime the router catalog from cliproxy rows where manualOnly rows lead the list.
    __setModelCatalogAugmentForTest(async () => []);
    __setModelCatalogImportForTest(
      async () =>
        ({
          discoverAuthStorage: () => ({}),
          discoverModels: async () => ({
            getAll: () => [
              {
                id: "claude-opus-4-6",
                name: "Claude Opus 4.6",
                provider: "cliproxy",
                api: "anthropic-messages",
                contextWindow: 1_000_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit field
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 },
              },
              {
                id: "gpt-6.3-astra",
                name: "GPT-6.3 Astra",
                provider: "cliproxy",
                api: "openai-responses",
                contextWindow: 1_050_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit field
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
              },
              {
                id: "gpt-6.2-astra",
                name: "GPT-6.2 Astra",
                provider: "cliproxy",
                api: "openai-responses",
                contextWindow: 1_050_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit field
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
              },
            ],
          }),
        }) as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof __setModelCatalogImportForTest>[0]>>>,
    );

    // Note: no setDiscoveredModelMetadata needed — matching by id alone must still exclude manualOnly.
    await primeRouterCatalog({} as PlayerOneConfig);

    // 1. Implicit default, provider flagships, and routed keys skip claude-opus-4-6 and gpt-6.3-astra.
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["cliproxy/gpt-6.2-astra"]);
    expect(resolveProviderFlagships({})["cliproxy"]).toBe("gpt-6.2-astra");
    const routed = collectRoutedModelKeys({});
    expect(routed.has("cliproxy/claude-opus-4-6")).toBe(false);
    expect(routed.has("cliproxy/gpt-6.3-astra")).toBe(false);
    expect(routed.has("cliproxy/gpt-6.2-astra")).toBe(true);

    // 2. Pick-by-need (cheap / fast) never picks cliproxy/claude-opus-4-6 or cliproxy/gpt-6.3-astra.
    const cheapRoute = resolveRoute({ cfg: {}, context: { need: "cheap" } });
    const fastRoute = resolveRoute({ cfg: {}, context: { need: "fast" } });
    expect(chainOf(cheapRoute)).not.toContain("cliproxy/claude-opus-4-6");
    expect(chainOf(cheapRoute)).not.toContain("cliproxy/gpt-6.3-astra");
    expect(chainOf(fastRoute)).not.toContain("cliproxy/claude-opus-4-6");
    expect(chainOf(fastRoute)).not.toContain("cliproxy/gpt-6.3-astra");

    // Pick-by-need on virtual accounts (openai-codex and anthropic via cliproxy) also excludes manualOnly rows.
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:via:cliproxy:a6": makeVirtualAccount({
          provider: "openai-codex",
          prefix: "a6",
          servedModels: ["gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.2-sol"],
        }),
        "anthropic:via:cliproxy:a1": makeVirtualAccount({
          provider: "anthropic",
          prefix: "a1",
          servedModels: ["claude-opus-4-6", "claude-haiku-5-5", "claude-sonnet-5-5"],
        }),
      },
    };
    saveAuthProfileStore(store, dir);
    for (const need of ["cheap", "fast"] as const) {
      const codexPick = pickFor(need, {
        cfg: {},
        account: { provider: "openai-codex", profileId: "openai-codex:via:cliproxy:a6" },
        attended: true,
      });
      const codexRefs = codexPick.ref ? pickChainEntries(codexPick) : [];
      expect(codexRefs.join(",")).not.toContain("gpt-6.3-astra");

      const claudePick = pickFor(need, {
        cfg: {},
        account: { provider: "anthropic", profileId: "anthropic:via:cliproxy:a1" },
        attended: true,
      });
      const claudeRefs = claudePick.ref ? pickChainEntries(claudePick) : [];
      expect(claudeRefs.join(",")).not.toContain("claude-opus-4-6");
    }

    // 3. Hand picks still work for both cliproxy/claude-opus-4-6 and cliproxy/gpt-6.3-astra (and stay under controls).
    await setSessionRoute("agent:main:hand-pick-63", { models: ["cliproxy/gpt-6.3-astra"] }, "operator");
    const hand63 = resolveRoute({
      cfg: {},
      context: { agentId: "main", sessionId: "agent:main:hand-pick-63" },
    });
    expect(hand63.source).toBe("session");
    expect(chainOf(hand63)).toEqual(["cliproxy/gpt-6.3-astra"]);

    await setSessionRoute("agent:main:hand-pick-opus46", { models: ["cliproxy/claude-opus-4-6"] }, "operator");
    const handOpus = resolveRoute({
      cfg: {},
      context: { agentId: "main", sessionId: "agent:main:hand-pick-opus46" },
    });
    expect(handOpus.source).toBe("session");
    expect(chainOf(handOpus)).toEqual(["cliproxy/claude-opus-4-6"]);

    setModelIgnored("cliproxy/gpt-6.3-astra", true);
    const ignored63 = resolveRoute({
      cfg: {},
      context: { agentId: "main", sessionId: "agent:main:hand-pick-63" },
    });
    expect(chainOf(ignored63)).not.toContain("cliproxy/gpt-6.3-astra");

    // 4. Unprimed config with ONLY manualOnly cliproxy rows yields no implicit default and no pick-by-need fallback.
    _routerInternals.primedCatalogForTests = null;
    const onlyManualCfg = {
      models: {
        providers: {
          cliproxy: {
            baseUrl: "http://127.0.0.1:8317/v1",
            models: [
              {
                id: "claude-opus-4-6",
                name: "Claude Opus 4.6",
                reasoning: true,
                input: ["text"],
                cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 },
                contextWindow: 1_000_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit field
              },
              {
                id: "gpt-6.3-astra",
                name: "GPT-6.3 Astra",
                reasoning: true,
                input: ["text"],
                cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
                contextWindow: 1_050_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit field
              },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    expect(chainOf(resolveRoute({ cfg: onlyManualCfg, context: {} }))).toEqual([]);
    expect(chainOf(resolveRoute({ cfg: onlyManualCfg, context: { need: "cheap" } }))).toEqual([]);
    expect(chainOf(resolveRoute({ cfg: onlyManualCfg, context: { need: "fast" } }))).toEqual([]);
  });

  it("skips manualOnly cliproxy rows in harnessArcDefaultModel while keeping explicit among picks working", async () => {
    freshStores();
    assertBundledManualOnlyRows();

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "router-key", // secret-scan-ok: inert fixture
        },
      },
      ownerBilling: {
        "cliproxy:default": {
          default: {
            mode: "flat_rate",
            by: "operator",
            at: "2026-12-11T00:00:00.000Z",
          },
        },
      },
    };
    const common = {
      harness: "opencode",
      store,
      readProviders: () => [] as string[],
      readList: (name: string, st: AuthProfileStore) =>
        harnessPoolList({
          harness: name,
          record: { accounts: [{ profileId: "cliproxy:default" }] },
          store: st,
          familyHarnessesOf: () => [],
        }),
    };

    const automatic = await harnessArcDefaultModel({
      ...common,
      listServed: async () => [
        { model: { provider: "cliproxy", id: "claude-opus-4-6" } },
        { model: { provider: "cliproxy", id: "gpt-6.3-astra" } },
        { model: { provider: "cliproxy", id: "gpt-6.2-astra" } },
      ],
    });
    expect(automatic).toEqual({ own: false, model: "cliproxy/gpt-6.2-astra" });

    const onlyManual = await harnessArcDefaultModel({
      ...common,
      listServed: async () => [
        { model: { provider: "cliproxy", id: "claude-opus-4-6" } },
        { model: { provider: "cliproxy", id: "gpt-6.3-astra" } },
      ],
    });
    expect(onlyManual).toEqual({ own: false });

    const explicit = await harnessArcDefaultModel({
      ...common,
      among: ["cliproxy/gpt-6.3-astra"],
      listServed: async () => [{ model: { provider: "cliproxy", id: "gpt-6.3-astra" } }],
    });
    expect(explicit).toEqual({ own: false, model: "cliproxy/gpt-6.3-astra" });
  });
});

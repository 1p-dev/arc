// T-1208: once a per-key router (Player One Provider) has listed live models, those rows replace its fallback curated
// catalogue rows through suppression, model-catalog, and allowlist admission: live-only models are kept (not pruned to
// the fallback catalogue), mapped rows emit `canonicalRef` + canonical metadata for maker grouping in pickers, unserved
// fallback rows (e.g. grok-4.7) stay out, and billing stays keyed on Player One Provider rather than the maker.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import playerOneModelsPlugin from "../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { PLAYER_ONE_PLAN_PROFILE_MARKER } from "../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import { saveAuthProfileStore } from "./auth-profiles/store.js";
import { billingPhraseServingKind } from "./model-billing.js";
import { __setModelCatalogImportForTest, loadModelCatalog, resetModelCatalogCacheForTest } from "./model-catalog.js";
import type { PiSdkModule } from "./model-catalog.test-harness.js";
import { buildAllowedModelSet } from "./model-selection.js";
import { shouldSuppressBuiltInModel } from "./model-suppression.js";
import { clearDiscoveredModelMetadata, setDiscoveredModelMetadata } from "./providers/discovered-model-metadata.js";
import {
  hasProviderAccountModelLists,
  providerAccountListsModel,
  recordAccountModelList,
  resetAccountModelListsForTests,
} from "./providers/router-account-lists.js";

const mockAgentDir = vi.hoisted(() => ({ current: "/tmp/p1-per-key-live-unset" }));

vi.mock("./models-config.js", () => ({
  ensurePlayerOneModelsJson: vi.fn().mockImplementation(async () => ({ agentDir: mockAgentDir.current, wrote: false })),
}));

vi.mock("./agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => mockAgentDir.current,
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => ({
  augmentModelCatalogWithProviderPlugins: async () => [],
}));

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([playerOneModelsPlugin]);

const P1 = "player-one-provider";
const TRIAL = "player-one-trial";

function rawModel(id: string, name = id): ModelDefinitionConfig {
  return {
    id,
    name,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192, // secret-scan-ok: test model output limit
    contextWindowKnown: false,
    maxTokensKnown: false,
    costUnknown: true,
  };
}

function mockRegistryModels(models: unknown[]) {
  __setModelCatalogImportForTest(
    async () =>
      ({
        discoverAuthStorage: () => ({}),
        AuthStorage: class {},
        discoverModels: () => ({ getAll: () => models }),
      }) as unknown as PiSdkModule,
  );
}

let tmpDir: string;
let prevStateDir: string | undefined;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-per-key-live-"));
  mockAgentDir.current = tmpDir;
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  process.env.PLAYER_ONE_AGENT_DIR = tmpDir;
  resetAccountModelListsForTests();
  clearDiscoveredModelMetadata(P1);
  resetModelCatalogCacheForTest();
});

afterEach(() => {
  resetAccountModelListsForTests();
  clearDiscoveredModelMetadata(P1);
  resetModelCatalogCacheForTest();
  __setModelCatalogImportForTest();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevAgentDir === undefined) {
    delete process.env.PLAYER_ONE_AGENT_DIR;
  } else {
    process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeAuthProfiles(
  profiles: Record<
    string,
    {
      type: "api_key" | "oauth" | "token";
      provider: string;
      key?: string;
      access?: string;
      token?: string;
      metadata?: Record<string, unknown>;
    }
  >,
) {
  saveAuthProfileStore(
    {
      version: 1,
      profiles: profiles as never,
    },
    tmpDir,
  );
}

describe("per-key router live list replaces fallback curated catalogue rows", () => {
  it("emits canonicalRef, canonical metadata, and live-only models while excluding unserved fallback rows", async () => {
    writeAuthProfiles({
      [`${P1}:default`]: { type: "api_key", provider: P1, key: "test-key-a" }, // secret-scan-ok: test fixture
    });

    await recordAccountModelList(P1, `${P1}:default`, {
      models: [
        rawModel("claude-haiku-5-5"),
        rawModel("gpt-6.3-astra"),
        rawModel("gpt-6.1-terra"),
        rawModel("codex-auto-review"),
        rawModel("claude-opus-4-8"),
        rawModel("custom-mystery"),
      ],
      rawModels: [
        { id: "claude-haiku-5-5", ownedBy: "anthropic" },
        { id: "gpt-6.3-astra", ownedBy: "openai" },
        { id: "gpt-6.1-terra", ownedBy: "openai" },
        { id: "codex-auto-review", ownedBy: "openai" },
        { id: "claude-opus-4-8", ownedBy: "anthropic" },
        { id: "custom-mystery", ownedBy: "local" },
      ],
      fetchedAt: Date.now(),
    });

    setDiscoveredModelMetadata(P1, "claude-haiku-5-5", {
      canonicalRef: "anthropic/claude-haiku-5-5",
      mappingStatus: "catalogue-match",
      costMode: "canonical",
    });
    setDiscoveredModelMetadata(P1, "gpt-6.3-astra", {
      canonicalRef: "openai/gpt-6.3-astra",
      mappingStatus: "catalogue-match",
      costMode: "canonical",
    });
    setDiscoveredModelMetadata(P1, "gpt-6.1-terra", {
      canonicalRef: "openai/gpt-6.1-terra",
      mappingStatus: "catalogue-match",
      costMode: "canonical",
    });
    setDiscoveredModelMetadata(P1, "codex-auto-review", {
      maker: "openai",
      mappingStatus: "unmapped",
      costUnknown: true,
      contextWindowKnown: false,
      maxTokensKnown: false,
    });
    setDiscoveredModelMetadata(P1, "claude-opus-4-8", {
      maker: "anthropic",
      mappingStatus: "unmapped",
      costUnknown: true,
      contextWindowKnown: false,
      maxTokensKnown: false,
    });
    setDiscoveredModelMetadata(P1, "custom-mystery", {
      mappingStatus: "unmapped",
      costUnknown: true,
      contextWindowKnown: false,
      maxTokensKnown: false,
    });

    mockRegistryModels([
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: P1, api: "anthropic-messages", reasoning: true },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", provider: P1, api: "openai-responses", reasoning: true },
      { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", provider: P1, api: "openai-responses", reasoning: true },
      { id: "codex-auto-review", name: "codex-auto-review", provider: P1, api: "openai-responses", reasoning: false },
      { id: "claude-opus-4-8", name: "claude-opus-4-8", provider: P1, api: "anthropic-messages", reasoning: false },
      { id: "custom-mystery", name: "custom-mystery", provider: P1, api: "openai-completions", reasoning: false },
    ]);

    const cfg = {
      models: {
        providers: {
          [P1]: {
            baseUrl: "https://providers.1p.dev",
            models: [rawModel("grok-4.7", "Grok 4.7")],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const catalog = await loadModelCatalog({ config: cfg, useCache: false });
    const byId = new Map(catalog.filter((entry) => entry.provider === P1).map((entry) => [entry.id, entry]));

    expect([...byId.keys()].toSorted()).toEqual([
      "claude-haiku-5-5",
      "claude-opus-4-8",
      "codex-auto-review",
      "custom-mystery",
      "gpt-6.1-terra",
      "gpt-6.3-astra",
    ]);

    // Overlapping fallback row carries canonicalRef for maker grouping and canonical tagline (not fallback copy).
    const haiku = byId.get("claude-haiku-5-5")!;
    expect(haiku.canonicalRef).toBe("anthropic/claude-haiku-5-5");
    expect(haiku.maker).toBeUndefined();
    expect(haiku.tagline).not.toContain("Billed through Player One");
    expect(haiku.capabilities).toBeDefined();

    // Live-only mapped rows (absent from player-one-provider.jsonc) survive suppression and carry canonicalRef.
    expect(byId.get("gpt-6.3-astra")?.canonicalRef).toBe("openai/gpt-6.3-astra");
    expect(byId.get("gpt-6.1-terra")?.canonicalRef).toBe("openai/gpt-6.1-terra");

    // Unmapped live rows survive with display-only maker (when known), unknown cost (never $0), and no canonicalRef/capabilities.
    const unmapped = byId.get("codex-auto-review")!;
    expect(unmapped.canonicalRef).toBeUndefined();
    expect(unmapped.maker).toBe("openai");
    expect(unmapped.capabilities).toBeUndefined();
    expect(unmapped.costUnknown).toBe(true);
    expect(unmapped.cost).toBeUndefined();

    const unmappedClaude = byId.get("claude-opus-4-8")!;
    expect(unmappedClaude.canonicalRef).toBeUndefined();
    expect(unmappedClaude.maker).toBe("anthropic");
    expect(unmappedClaude.capabilities).toBeUndefined();

    const unmappedUnknown = byId.get("custom-mystery")!;
    expect(unmappedUnknown.canonicalRef).toBeUndefined();
    expect(unmappedUnknown.maker).toBeUndefined();

    // Unserved fallback model is suppressed even when present in config.
    expect(byId.has("grok-4.7")).toBe(false);
  });

  it("keeps Player One Provider billing labels independent of the maker's own subscription", async () => {
    // Direct Anthropic is on a subscription ("in_your_plan"), while Player One Provider is an API key ("pay_per_use").
    writeAuthProfiles({
      "anthropic:default": { type: "oauth", provider: "anthropic", access: "test-oauth-token" }, // secret-scan-ok: test fixture
      [`${P1}:default`]: { type: "api_key", provider: P1, key: "test-key-a" }, // secret-scan-ok: test fixture
      [`${TRIAL}:plan-free-trial`]: {
        type: "api_key",
        provider: TRIAL,
        key: "test-trial-key", // secret-scan-ok: test fixture
        metadata: {
          vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER,
          playerOnePlanId: "free-trial",
        },
      },
    });

    await recordAccountModelList(P1, `${P1}:default`, {
      models: [rawModel("claude-haiku-5-5"), rawModel("claude-opus-4-6")],
      rawModels: [
        { id: "claude-haiku-5-5", ownedBy: "anthropic" },
        { id: "claude-opus-4-6", ownedBy: "anthropic" },
      ],
      fetchedAt: Date.now(),
    });

    expect(billingPhraseServingKind("anthropic", "chat", "claude-haiku-5-5")).toBe("in_your_plan");
    expect(billingPhraseServingKind(P1, "chat", "claude-haiku-5-5")).toBe("pay_per_use");
    expect(billingPhraseServingKind(P1, "chat", "claude-opus-4-6")).toBe("pay_per_use");
    expect(billingPhraseServingKind(TRIAL, "chat", "player-one-ai")).toBe("included");

    // A Player One Provider account marked on a plan bills as in_your_plan rather than pay_per_use.
    writeAuthProfiles({
      [`${P1}:plan-pro`]: {
        type: "api_key",
        provider: P1,
        key: "test-plan-key", // secret-scan-ok: test fixture
        metadata: { accountPlan: "on" },
      },
    });
    expect(billingPhraseServingKind(P1, "chat", "claude-opus-4-6")).toBe("in_your_plan");

    // A Player One platform plan account on Player One Provider bills as included.
    writeAuthProfiles({
      [`${P1}:plan-paid-pro`]: {
        type: "api_key",
        provider: P1,
        key: "test-paid-plan-key", // secret-scan-ok: test fixture
        metadata: {
          vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER,
          playerOnePlanId: "paid-pro",
        },
      },
    });
    expect(billingPhraseServingKind(P1, "chat", "claude-opus-4-6")).toBe("included");
  });

  it("scopes suppression to currently-eligible accounts, handles empty lists, and preserves pre-fetch fallback", async () => {
    // Before first fetch: fallback curated rows stay allowed, unknown ids stay suppressed.
    writeAuthProfiles({
      [`${P1}:key-b`]: { type: "api_key", provider: P1, key: "test-key-b" }, // secret-scan-ok: test fixture
    });
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-haiku-5-5" })).toBe(false);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-opus-4-6" })).toBe(true);

    // Stale removed key-a list exists alongside eligible key-b (not fetched yet): falls back to curated rather than
    // leaking key-a's live-only models or suppressing everything.
    await recordAccountModelList("Player-One-Provider", `${P1}:key-a`, {
      models: [rawModel("gpt-6.1-terra"), rawModel("claude-opus-4-6")],
      fetchedAt: Date.now(),
    });
    expect(hasProviderAccountModelLists("PLAYER-ONE-PROVIDER")).toBe(true);
    expect(providerAccountListsModel("Player-One-Provider", "gpt-6.1-terra")).toBe(true);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-haiku-5-5" })).toBe(false);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "gpt-6.1-terra" })).toBe(true);

    // Once key-b lists Claude-only models, key-b's models pass and stale key-a's OpenAI models stay suppressed.
    await recordAccountModelList(P1, `${P1}:key-b`, {
      models: [rawModel("claude-opus-4-6")],
      fetchedAt: Date.now(),
    });
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-opus-4-6" })).toBe(false);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "gpt-6.1-terra" })).toBe(true);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "grok-4.7" })).toBe(true);

    // Disconnected provider (no eligible accounts) suppresses everything even with stale lists on disk.
    writeAuthProfiles({});
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-opus-4-6" })).toBe(true);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-haiku-5-5" })).toBe(true);

    // Empty live list on an eligible account suppresses everything (never falls back to curated catalogue).
    resetAccountModelListsForTests();
    writeAuthProfiles({
      [`${P1}:empty`]: { type: "api_key", provider: P1, key: "test-empty-key" }, // secret-scan-ok: test fixture
    });
    await recordAccountModelList(P1, `${P1}:empty`, { models: [], rawModels: [], fetchedAt: Date.now() });
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "claude-haiku-5-5" })).toBe(true);
    expect(shouldSuppressBuiltInModel({ provider: P1, id: "grok-4.7" })).toBe(true);
  });

  it("admits live-only models in allowlists and refuses to re-inject unserved fallback models", async () => {
    await recordAccountModelList(P1, `${P1}:default`, {
      models: [rawModel("claude-opus-4-6"), rawModel("claude-haiku-5-5")],
      fetchedAt: Date.now(),
    });

    const cfg = {
      agents: {
        defaults: {
          models: {
            [`${P1}/claude-opus-4-6`]: {},
            [`${P1}/grok-4.7`]: {},
          },
          model: {
            primary: `${P1}/claude-haiku-5-5`,
            fallbacks: [`${P1}/grok-4.7`, `${P1}/claude-opus-4-6`],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const { allowedCatalog, allowedKeys } = buildAllowedModelSet({
      cfg,
      catalog: [{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: P1 }],
    });

    expect(allowedKeys.has(`${P1}/claude-opus-4-6`)).toBe(true);
    expect(allowedKeys.has(`${P1}/grok-4.7`)).toBe(false);
    expect(allowedCatalog.some((entry) => entry.provider === P1 && entry.id === "grok-4.7")).toBe(false);
    expect(allowedCatalog.some((entry) => entry.provider === P1 && entry.id === "claude-opus-4-6")).toBe(true);
  });

  it("keeps Anthropic group, grades, capabilities and price on live-listed Opus 5.5", async () => {
    writeAuthProfiles({
      [`${P1}:default`]: { type: "api_key", provider: P1, key: "test-key-a" }, // secret-scan-ok: test fixture
    });

    await recordAccountModelList(P1, `${P1}:default`, {
      models: [rawModel("claude-opus-5-5")],
      rawModels: [{ id: "claude-opus-5-5", ownedBy: "anthropic" }],
      fetchedAt: Date.now(),
    });

    setDiscoveredModelMetadata(P1, "claude-opus-5-5", {
      canonicalRef: "anthropic/claude-opus-5-5",
      mappingStatus: "catalogue-match",
      costMode: "canonical",
      costUnknown: false,
    });

    mockRegistryModels([
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: P1, api: "anthropic-messages", reasoning: true },
    ]);

    const catalog = await loadModelCatalog({ config: {} as PlayerOneConfig, useCache: false });
    const opus = catalog.find((entry) => entry.provider === P1 && entry.id === "claude-opus-5-5");
    expect(opus?.canonicalRef).toBe("anthropic/claude-opus-5-5");
    expect(opus?.maker).toBeUndefined();
    expect(opus?.grades?.global?.overall).toBeGreaterThan(0);
    expect(opus?.grades?.provider?.power).toBeGreaterThan(0);
    expect(opus?.capabilities).toMatchObject({ agentic: "native", coding: "native", reasoning: "native" });
    expect(opus?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 });
    expect(opus?.costUnknown).toBeUndefined();
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.maxTokens).toBe(128_000);
  });
});

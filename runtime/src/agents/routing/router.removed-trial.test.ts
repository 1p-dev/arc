import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { noModelToRunOnFailure } from "../no-model-failure.js";
import { removePlanAccounts } from "../providers/player-one-plans.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "./pools-store.js";
import {
  type ResolvedRoute,
  flushRouterCaches,
  keylessProviderInPool,
  primeRouterCatalog,
  resolveProviderConnectivity,
  resolveRoute,
} from "./router.js";
import { setRoutingDbPathForTests } from "./store.js";

const FIXED_NOW = Date.UTC(2026, 11, 29, 12, 0, 0);

const mockState = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
}));

const loadModelCatalog = vi.hoisted(() => vi.fn());

vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => mockState.store,
}));

const CATALOG_ROWS = [
  {
    provider: "player-one-trial",
    id: "player-one-ai",
    name: "Player One AI",
    contextWindow: 200_000,
    input: ["text"],
    recommended: true,
  },
  {
    provider: "player-one-provider",
    id: "player-one-ai",
    name: "Player One AI",
    contextWindow: 200_000,
    input: ["text"],
    recommended: true,
  },
  {
    provider: "anthropic",
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    contextWindow: 200_000,
    input: ["text"],
    recommended: true,
  },
  {
    provider: "ollama",
    id: "llama3.3",
    name: "Llama 3.3",
    contextWindow: 128_000,
    input: ["text"],
    recommended: true,
  },
  {
    provider: "local-llm",
    id: "local-model",
    name: "Local Model",
    contextWindow: 64_000,
    input: ["text"],
    recommended: true,
  },
];

const tempDirs: string[] = [];

function savePool(id: string, name: string, accountOrder: string[]) {
  return writeAccountPool({
    id,
    name,
    isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

function routeRefs(route: ResolvedRoute): string[] {
  return route.primary
    ? [`${route.primary.provider}/${route.primary.model}`, ...route.fallbacks]
    : [...route.fallbacks];
}

async function initEnv(): Promise<string> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-removed-trial-"));
  tempDirs.push(dir);
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  mockState.store = { version: 1, profiles: {} };
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(CATALOG_ROWS);
  await primeRouterCatalog({});
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  mockState.store = { version: 1, profiles: {} };
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("removed trial is never picked once its account is gone", () => {
  it("keeps routing to an active trial when fresh, busy, cooling down, and used up", async () => {
    await initEnv();
    const trialId = "player-one-trial:plan-trial";
    const baseProfile = {
      type: "api_key" as const,
      provider: "player-one-trial",
      keyRef: { source: "vault" as const, provider: "player-one", id: "trial-key-1" },
    };
    const cases: Array<{ name: string; usageStats?: AuthProfileStore["usageStats"] }> = [
      { name: "fresh" },
      { name: "busy", usageStats: { [trialId]: { cooldownUntil: FIXED_NOW + 60_000 } } },
      {
        name: "cooling down",
        usageStats: { [trialId]: { disabledReason: "rate_limit", disabledUntil: FIXED_NOW + 120_000 } },
      },
      {
        name: "used up",
        usageStats: {
          [trialId]: { usageCooldownReason: "plan-limit", usageCooldownUntil: FIXED_NOW + 3_600_000 },
        },
      },
    ];

    for (const entry of cases) {
      mockState.store = {
        version: 1,
        profiles: { [trialId]: baseProfile },
        ...(entry.usageStats ? { usageStats: entry.usageStats } : {}),
      };
      savePool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [trialId]);
      flushRouterCaches();
      await primeRouterCatalog({});

      expect(resolveProviderConnectivity({}).ids, entry.name).toContain("player-one-trial");
      const route = resolveRoute({ cfg: {}, context: {} });
      expect(`${route.primary?.provider}/${route.primary?.model}`, entry.name).toBe("player-one-trial/player-one-ai");
      expect(route.source, entry.name).not.toBe("none");
    }
  });

  it("keeps routing for a paid Player One plan alone and beside other accounts", async () => {
    await initEnv();
    const paidId = "player-one-provider:plan-pro";
    const anthropicId = "anthropic:default";

    mockState.store = {
      version: 1,
      profiles: {
        [paidId]: {
          type: "api_key",
          provider: "player-one-provider",
          keyRef: { source: "vault", provider: "player-one", id: "paid-key-1" },
        },
      },
    };
    savePool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [paidId]);
    flushRouterCaches();
    await primeRouterCatalog({});

    expect(resolveProviderConnectivity({}).ids).toContain("player-one-provider");
    const alone = resolveRoute({ cfg: {}, context: {} });
    expect(`${alone.primary?.provider}/${alone.primary?.model}`).toBe("player-one-provider/player-one-ai");
    expect(alone.fallbacks).toEqual([]);

    mockState.store = {
      version: 1,
      profiles: {
        ...mockState.store.profiles,
        [anthropicId]: {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: FIXED_NOW + 3_600_000,
        },
      },
    };
    savePool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [paidId, anthropicId]);
    flushRouterCaches();
    await primeRouterCatalog({});

    const ids = resolveProviderConnectivity({}).ids;
    expect(ids).toContain("player-one-provider");
    expect(ids).toContain("anthropic");
    const beside = resolveRoute({ cfg: {}, context: {} });
    expect(`${beside.primary?.provider}/${beside.primary?.model}`).toBe("player-one-provider/player-one-ai");
    expect(beside.fallbacks).toEqual(["anthropic/claude-haiku-5-5"]);
    expect(routeRefs(beside)).toEqual(["player-one-provider/player-one-ai", "anthropic/claude-haiku-5-5"]);
  });

  it("keeps non-default pools isolated and serving their own accounts", async () => {
    await initEnv();
    const paidId = "player-one-provider:plan-pro";
    const anthropicId = "anthropic:default";
    mockState.store = {
      version: 1,
      profiles: {
        [paidId]: {
          type: "api_key",
          provider: "player-one-provider",
          keyRef: { source: "vault", provider: "player-one", id: "paid-key-1" },
        },
        [anthropicId]: {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: FIXED_NOW + 3_600_000,
        },
      },
    };
    const teamPool = savePool("team", "Team", [anthropicId]);
    const paidPool = savePool("paid", "Paid", [paidId]);
    const emptyPool = savePool("empty", "Empty", []);

    const staleCfg: PlayerOneConfig = {
      models: {
        providers: {
          "player-one-trial": { baseUrl: "https://trial.example.invalid/v1", api: "openai-completions", models: [] },
        },
      },
    };
    flushRouterCaches();
    await primeRouterCatalog(staleCfg);

    const teamRoute = resolveRoute({
      cfg: staleCfg,
      context: { poolId: teamPool.id, sessionPoolAssignedBy: "operator" },
    });
    expect(teamRoute.poolId).toBe(teamPool.id);
    expect(`${teamRoute.primary?.provider}/${teamRoute.primary?.model}`).toBe("anthropic/claude-haiku-5-5");
    expect(routeRefs(teamRoute)).toEqual(["anthropic/claude-haiku-5-5"]);
    expect(routeRefs(teamRoute).some((ref) => ref.startsWith("player-one-trial/"))).toBe(false);

    const paidRoute = resolveRoute({
      cfg: staleCfg,
      context: { poolId: paidPool.id, sessionPoolAssignedBy: "operator" },
    });
    expect(paidRoute.poolId).toBe(paidPool.id);
    expect(`${paidRoute.primary?.provider}/${paidRoute.primary?.model}`).toBe("player-one-provider/player-one-ai");
    expect(routeRefs(paidRoute)).toEqual(["player-one-provider/player-one-ai"]);

    const emptyRoute = resolveRoute({
      cfg: staleCfg,
      context: { poolId: emptyPool.id, sessionPoolAssignedBy: "operator" },
    });
    expect(emptyRoute.poolId).toBe(emptyPool.id);
    expect(emptyRoute.source).toBe("none");
    expect(emptyRoute.primary).toBeUndefined();
    expect(emptyRoute.fallbacks).toEqual([]);
    expect(emptyRoute).toMatchObject({ poolRefused: true });
  });

  it("keeps keyless services such as Ollama and a local server connected and routing", async () => {
    await initEnv();
    upsertProvider(
      { id: "ollama", type: "ollama", baseUrl: "http://127.0.0.1:11434", enabled: true, discovery: false },
      "operator",
    );
    const localCfg: PlayerOneConfig = {
      models: {
        providers: {
          "local-llm": {
            baseUrl: "http://127.0.0.1:8080/v1",
            api: "openai-completions",
            models: [
              {
                id: "local-model",
                name: "Local Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 64_000,
                maxTokens: 4_096,
              },
            ],
          },
        },
      },
    };
    flushRouterCaches();
    await primeRouterCatalog(localCfg);

    const defaultPool = readAccountPool(DEFAULT_ACCOUNT_POOL_ID) ?? undefined;
    expect(keylessProviderInPool("ollama", defaultPool)).toBe(true);
    expect(keylessProviderInPool("local-llm", defaultPool)).toBe(true);
    expect(keylessProviderInPool("player-one-trial", defaultPool)).toBe(false);
    expect(keylessProviderInPool("player-one-provider", defaultPool)).toBe(false);

    const ids = resolveProviderConnectivity(localCfg).ids;
    expect(ids).toContain("ollama");
    expect(ids).toContain("local-llm");

    const route = resolveRoute({ cfg: localCfg, context: {} });
    expect(route.source).not.toBe("none");
    expect(routeRefs(route)).toContain("ollama/llama3.3");
    expect(routeRefs(route)).toContain("local-llm/local-model");
  });

  it("refuses with no account connected and dispatches nothing once the trial is removed, immediately and after restart", async () => {
    await initEnv();
    const trialId = "player-one-trial:plan-trial";

    // Stale in-memory config overlay and providers.db marker rows left after trial account removal.
    upsertProvider(
      {
        id: "player-one-trial",
        type: "player-one-trial",
        baseUrl: "https://trial.example.invalid/v1",
        enabled: true,
        discovery: false,
      },
      "plan-check",
    );
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://provider.example.invalid/v1",
        enabled: true,
        discovery: false,
      },
      "plan-check",
    );
    const staleOverlayCfg: PlayerOneConfig = {
      models: {
        providers: {
          "player-one-trial": { baseUrl: "https://trial.example.invalid/v1", api: "openai-completions", models: [] },
        },
      },
    };

    // Straight away: trial account gone from auth-profiles.json while stale config overlay and DB rows still exist.
    mockState.store = { version: 1, profiles: {} };
    flushRouterCaches();
    await primeRouterCatalog(staleOverlayCfg);

    expect(resolveProviderConnectivity(staleOverlayCfg).ids).toEqual([]);
    const immediateRoute = resolveRoute({ cfg: staleOverlayCfg, context: {} });
    expect(immediateRoute.source).toBe("none");
    expect(immediateRoute.primary).toBeUndefined();
    expect(immediateRoute.fallbacks).toEqual([]);

    const failure = noModelToRunOnFailure(staleOverlayCfg, immediateRoute);
    expect(failure.attempts).toEqual([]);
    expect(failure.presentation.title).toBe("No model provider is connected");
    expect(failure.presentation.why).toContain("No model provider is connected");
    expect(failure.presentation.noAnswer?.cause).toEqual({ reason: "nothing_connected" });

    // Removal cleans up providers.db and models.json; after a restart, a new chat still routes to nothing.
    const removeTrialFromModelsJson = vi.fn(async () => ({ removedFrom: ["models.json"] }));
    const deletedProviders: string[] = [];
    await removePlanAccounts(
      { findImportedItem: vi.fn(async () => null) } as unknown as Parameters<typeof removePlanAccounts>[0],
      ["trial"],
      {
        getSource: () => undefined,
        getVaultService: async () => ({}) as never,
        loadAuthProfileStore: () => ({ version: 1, profiles: {} }),
        upsertAuthProfileWithLock: vi.fn(async () => ({ version: 1, profiles: {} })),
        removeAuthProfilesWithLock: vi.fn(async (ids) => {
          expect(ids).toContain(trialId);
          return true;
        }),
        getProvider: (id) =>
          id === "player-one-trial"
            ? {
                id: "player-one-trial",
                type: "player-one-trial",
                enabled: true,
                discovery: false,
                position: 0,
                updatedAt: FIXED_NOW,
                updatedBy: "plan-check",
              }
            : undefined,
        upsertProvider: vi.fn(),
        deleteProvider: (id) => {
          deletedProviders.push(id);
        },
        emitCatalogChanged: vi.fn(),
        applyPlanModel: () => false,
        now: () => FIXED_NOW,
        timeoutMs: 1_000,
        notifyTimeoutMs: 1_000,
        switchedOffProviders: () => new Set(),
        moveLegacyTrialAccounts: async () => undefined,
        cleanRemovedPlanProviderRouting: async () => undefined,
        removeTrialFromModelsJson,
      },
    );
    expect(deletedProviders).toEqual(["player-one-trial"]);
    expect(removeTrialFromModelsJson).toHaveBeenCalledTimes(1);

    // Simulated restart: fresh caches, empty config, no profiles.
    flushRouterCaches();
    await primeRouterCatalog({});
    const afterRestart = resolveRoute({ cfg: {}, context: {} });
    expect(afterRestart.source).toBe("none");
    expect(afterRestart.primary).toBeUndefined();
    expect(afterRestart.fallbacks).toEqual([]);
    const restartFailure = noModelToRunOnFailure({}, afterRestart);
    expect(restartFailure.attempts).toEqual([]);
    expect(restartFailure.presentation.title).toBe("No model provider is connected");
  });
});

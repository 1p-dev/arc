import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { __testing as rotationTesting, runWithAuthProfileRotation } from "../auth-profile-rotation.js";
import { resolveCompactionAccount } from "../compaction-account.js";
import { getApiKeyForModel, resolveApiKeyForProvider } from "../model-auth.js";
import { runWithModelFallback } from "../model-fallback.js";
import { resolveModelForJob } from "../model-selection.js";
import type { EmbeddedRunAttemptResult } from "../pi-embedded-runner/run/types.js";
import { resolveOutboundTransport } from "../providers/outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { resolveHelperPoolScope } from "../routing/helper-model.runtime.js";
import * as poolFenceSeen from "../routing/pool-fence-seen.js";
import * as poolsStore from "../routing/pools-store.js";
import { autoProvidersInRoutingOrder, resolveRoute } from "../routing/router.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { OUTSIDE_ANY_TURN, runInTurnUseScope } from "../turn-use-scope.js";
import { resolveAuthProfileOrder, resolveAuthProfileOrderForUse } from "./order.js";
import { resolvePayerAffinityProfiles, resolvePayerAffinityProfilesForSet } from "./payer-affinity.js";
import { settleSessionAccountForTurn } from "./place-moving-session.js";
import { selectAuthProfile } from "./select.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const runEmbeddedAttemptMock = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();

vi.mock("../pi-embedded-runner/run/attempt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi-embedded-runner/run/attempt.js")>();
  return {
    ...actual,
    runEmbeddedAttempt: (params: unknown) => runEmbeddedAttemptMock(params),
  };
});

vi.mock("../models-config.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../models-config.js")>();
  return {
    ...mod,
    ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
  };
});

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => undefined),
}));

vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({
    dispose: async () => undefined,
  })),
}));

vi.mock("../runtime-plugins.js", () => ({
  ensureRuntimePluginsLoaded: vi.fn(),
}));

vi.mock("../pi-embedded-runner/model.js", () => ({
  resolveModelAsync: async (provider: string, modelId: string) => ({
    model: {
      id: modelId,
      name: modelId,
      api: "anthropic-messages",
      provider,
      baseUrl: `https://example.com/${provider}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    },
    error: undefined,
    authStorage: {
      setRuntimeApiKey: vi.fn(),
    },
    modelRegistry: {},
  }),
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/provider-runtime.js")>();
  return {
    ...actual,
    prepareProviderRuntimeAuth: vi.fn(async () => undefined),
    resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
    formatProviderAuthProfileApiKeyWithPlugin: vi.fn(() => undefined),
  };
});

import { runEmbeddedPiAgent } from "../pi-embedded-runner/run.js";

function makeTwoAccountStore(overrides?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:acct-a": {
        type: "api_key",
        provider: "anthropic",
        key: "test-acct-a-key",
      },
      "anthropic:acct-b": {
        type: "api_key",
        provider: "anthropic",
        key: "test-acct-b-key",
      },
      ...overrides?.profiles,
    },
    ...(overrides?.order ? { order: overrides.order } : {}),
    ...(overrides?.usageStats ? { usageStats: overrides.usageStats } : {}),
    ...(overrides?.operatorDisabled ? { operatorDisabled: overrides.operatorDisabled } : {}),
    ...(overrides?.accountPlace ? { accountPlace: overrides.accountPlace } : {}),
  };
}

function seedDefaultAndPool2() {
  poolsStore.writeAccountPool({
    id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
    name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
    strategy: { kind: "inherit" },
  });
  poolsStore.writeAccountPool({
    id: "pool-2",
    name: "Pool #2",
    isDefault: false,
    accountOrder: ["anthropic:acct-b"],
    strategy: { kind: "inherit" },
  });
}

function makeAssistantMessage(provider: string, model: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    api: "anthropic-messages",
    provider,
    model,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
}

describe("chat-turn pool payer fence", () => {
  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  let routingTempDir = "";

  beforeEach(() => {
    routingTempDir = mkdtempSync(path.join(os.tmpdir(), "p1-pool-fence-routing-"));
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(routingTempDir, "routing.db"));
    runEmbeddedAttemptMock.mockReset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (prevAnthropicKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    }
    vi.restoreAllMocks();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    if (routingTempDir) {
      rmSync(routingTempDir, { recursive: true, force: true });
      routingTempDir = "";
    }
  });

  it("fences order.ts, select.ts, and model-auth.ts strictly to Pool #2 with zero outside/env/managed fallback", async () => {
    seedDefaultAndPool2();
    process.env.ANTHROPIC_API_KEY = "test-env-escape-key"; // secret-scan-ok -- inert test fixture

    const store = makeTwoAccountStore({
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-acct-a-key" },
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "test-acct-b-key" },
        "anthropic:managed-infra": {
          type: "api_key",
          provider: "anthropic",
          key: "test-managed-key",
          metadata: { vaultManaged: "managed-infrastructure-anthropic" },
        },
      },
      // Even if acct-b is kept out of automatic chat while acct-a is routable, Pool #2 must never pull acct-a from outside.
      accountPlace: {
        "anthropic:acct-a": "routable",
        "anthropic:acct-b": "not_routable",
      },
    });

    const orderResult = resolveAuthProfileOrderForUse({
      store,
      provider: "anthropic",
      poolId: "pool-2",
      routableFor: "chat",
      use: "automatic",
    });
    expect(orderResult.order).toEqual([]);
    expect(orderResult.poolFenced).toBe(true);

    // When both are routable, only acct-b is eligible in Pool #2 (never acct-a or managed-infra).
    const routableStore = makeTwoAccountStore({
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-acct-a-key" },
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "test-acct-b-key" },
        "anthropic:managed-infra": {
          type: "api_key",
          provider: "anthropic",
          key: "test-managed-key",
          metadata: { vaultManaged: "managed-infrastructure-anthropic" },
        },
      },
    });
    expect(
      resolveAuthProfileOrder({
        store: routableStore,
        provider: "anthropic",
        poolId: "pool-2",
        routableFor: "chat",
      }),
    ).toEqual(["anthropic:acct-b"]);

    // Stale user/auto preferredProfile pointing outside Pool #2 is ignored.
    const sel = selectAuthProfile({
      store: routableStore,
      provider: "anthropic",
      poolId: "pool-2",
      preferredProfile: "anthropic:acct-a",
      preferredSource: "user",
      routableFor: "chat",
    });
    expect(sel.profileId).toBe("anthropic:acct-b");
    expect(sel.order).toEqual(["anthropic:acct-b"]);

    // getApiKeyForModel rejects an explicit out-of-pool profileId and serves only acct-b.
    const model = {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    } as const;
    const keyRes = await getApiKeyForModel({
      model: model as never,
      store: routableStore,
      profileId: "anthropic:acct-a",
      poolId: "pool-2",
      routableFor: "chat",
    });
    expect(keyRes.profileId).toBe("anthropic:acct-b");
    expect(keyRes.apiKey).toBe("test-acct-b-key");

    // Missing, empty, unreadable, and disabledKinds.chat pools all fail closed (never env key or Default Pool).
    poolsStore.writeAccountPool({
      id: "pool-empty",
      name: "Empty Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "pool-no-chat",
      name: "No Chat Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      disabledKinds: { chat: true },
      strategy: { kind: "inherit" },
    });

    for (const closedPoolId of ["deleted-pool", "pool-empty", "pool-no-chat", poolsStore.UNREADABLE_ACCOUNT_POOL_ID]) {
      expect(
        resolveAuthProfileOrder({
          store: routableStore,
          provider: "anthropic",
          poolId: closedPoolId,
          routableFor: "chat",
        }),
      ).toEqual([]);
      const expectedError =
        closedPoolId === poolsStore.UNREADABLE_ACCOUNT_POOL_ID
          ? /Could not read the account pools/i
          : /isn't in this chat's account pool/i;
      await expect(
        getApiKeyForModel({
          model: model as never,
          store: routableStore,
          poolId: closedPoolId,
          routableFor: "chat",
        }),
      ).rejects.toThrow(expectedError);
    }
  });

  it("intersects poolId and #969 allowedProfiles strictly — failing closed when disjoint", async () => {
    seedDefaultAndPool2();
    process.env.ANTHROPIC_API_KEY = "test-env-escape-key"; // secret-scan-ok -- inert test fixture
    const store = makeTwoAccountStore();

    // Disjoint: Pool #2 has acct-b only, allowedProfiles has acct-a only -> empty / FailoverError.
    expect(
      resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        poolId: "pool-2",
        allowedProfiles: ["anthropic:acct-a"],
        routableFor: "chat",
      }),
    ).toEqual([]);

    const selDisjoint = selectAuthProfile({
      store,
      provider: "anthropic",
      poolId: "pool-2",
      allowedProfiles: ["anthropic:acct-a"],
      routableFor: "chat",
    });
    expect(selDisjoint.profileId).toBeUndefined();
    expect(selDisjoint.order).toEqual([]);

    await expect(
      getApiKeyForModel({
        model: {
          id: "claude-sonnet-4-6",
          name: "claude-sonnet-4-6",
          api: "anthropic-messages",
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_000,
          maxTokens: 2048,
        } as never,
        store,
        poolId: "pool-2",
        allowedProfiles: ["anthropic:acct-a"],
        routableFor: "chat",
      }),
    ).rejects.toThrow(/isn't in this chat's account pool/i);

    // Overlapping: Pool #2 ([acct-b]) ∩ allowedProfiles ([acct-a, acct-b]) = [acct-b].
    expect(
      resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        poolId: "pool-2",
        allowedProfiles: ["anthropic:acct-a", "anthropic:acct-b"],
        routableFor: "chat",
      }),
    ).toEqual(["anthropic:acct-b"]);
  });

  it("intersects Default Pool strictly with allowedProfiles, pins, and same-router siblings (parity with named pools)", async () => {
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    const makeCopy = (prefix: string): VirtualAccountCredential => ({
      type: "api_key",
      provider: "anthropic",
      key: `router-client-key-${prefix}`, // secret-scan-ok -- inert test fixture
      accountKind: "subscription",
      servedModels: ["claude-sonnet-4-6"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix,
        ref: prefix,
        label: "CLIProxyAPI",
      },
    });
    const A9 = "anthropic:via:cliproxy:a9";
    const G9 = "anthropic:via:cliproxy:g9";
    const A10 = "anthropic:via:cliproxy:a10";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "router-conn-key", // secret-scan-ok -- inert test fixture
        },
        [A9]: makeCopy("a9"),
        [G9]: makeCopy("g9"),
        [A10]: makeCopy("a10"),
      },
      accountPlace: {
        [A9]: "routable",
        [G9]: "routable",
        [A10]: "routable",
      },
    };
    const claudeModel = {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    } as never;

    try {
      // Pool-less install: unprefixed router connection keeps pre-pool behaviour.
      expect(resolveOutboundTransport(store, "cliproxy:default", "cliproxy/claude-sonnet-4-6", "chat")).toMatchObject({
        ok: true,
        mode: "direct",
      });

      // Seed pools: Default=[a9], g1=[g9], a10 unplaced.
      poolsStore.writeAccountPool({
        id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [A9],
        strategy: { kind: "inherit" },
      });
      poolsStore.writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [G9],
        strategy: { kind: "inherit" },
      });

      // Sanity: copies are genuinely eligible in their own pools (non-vacuous).
      expect(
        resolveAuthProfileOrder({
          store,
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          poolId: "default",
          routableFor: "chat",
        }),
      ).toEqual([A9]);
      expect(
        resolveAuthProfileOrder({
          store,
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          poolId: "g1",
          routableFor: "chat",
        }),
      ).toEqual([G9]);

      // 1. Same-router sibling expansion stays strictly inside the active pool (Default and g1).
      for (const defaultPoolArg of ["default", undefined] as const) {
        const defaultExpanded = resolvePayerAffinityProfilesForSet({
          store,
          profileIds: [A9],
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          includeSameConnectionSiblings: true,
          ...(defaultPoolArg ? { poolId: defaultPoolArg } : {}),
        });
        expect(defaultExpanded).toEqual([A9]);
        expect(
          resolveAuthProfileOrder({
            store,
            provider: "anthropic",
            modelId: "claude-sonnet-4-6",
            ...(defaultPoolArg ? { poolId: defaultPoolArg } : {}),
            allowedProfiles: [A9, A10, G9],
            routableFor: "chat",
          }),
        ).toEqual([A9]);
      }
      expect(
        resolvePayerAffinityProfiles({
          store,
          profileId: G9,
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          includeSameConnectionSiblings: true,
          poolId: "g1",
        }),
      ).toEqual([G9]);

      // 2. Direct @pin of a G1 account or an unplaced copy fails closed in Default (order, select, model-auth).
      for (const outsideId of [G9, A10]) {
        for (const defaultPoolArg of ["default", undefined] as const) {
          expect(
            resolveAuthProfileOrder({
              store,
              provider: "anthropic",
              modelId: "claude-sonnet-4-6",
              ...(defaultPoolArg ? { poolId: defaultPoolArg } : {}),
              allowedProfiles: [outsideId],
              named: [outsideId],
              routableFor: "chat",
            }),
          ).toEqual([]);
          expect(
            selectAuthProfile({
              store,
              provider: "anthropic",
              modelId: "claude-sonnet-4-6",
              ...(defaultPoolArg ? { poolId: defaultPoolArg } : {}),
              allowedProfiles: [outsideId],
              preferredProfile: outsideId,
              preferredSource: "user",
              routableFor: "chat",
            }).order,
          ).toEqual([]);
          await expect(
            getApiKeyForModel({
              model: claudeModel,
              store,
              ...(defaultPoolArg ? { poolId: defaultPoolArg } : {}),
              profileId: outsideId,
              allowedProfiles: [outsideId],
              routableFor: "chat",
            }),
          ).rejects.toThrow(/No eligible/i);
        }
        // Even an explicit profileId without allowedProfiles and without poolId must never return an outside account.
        const fallbackInDefault = await getApiKeyForModel({
          model: claudeModel,
          store,
          profileId: outsideId,
          routableFor: "chat",
        });
        expect(fallbackInDefault.profileId).toBe(A9);
      }

      // In-pool pin still works in Default.
      const inPoolPin = await getApiKeyForModel({
        model: claudeModel,
        store,
        profileId: A9,
        allowedProfiles: [A9],
        routableFor: "chat",
      });
      expect(inPoolPin.profileId).toBe(A9);

      // Operator account probe outside any turn (Test button) still works for an unplaced account.
      const probedUnplaced = await getApiKeyForModel({
        model: claudeModel,
        store,
        profileId: A10,
        turnContext: OUTSIDE_ANY_TURN,
      });
      expect(probedUnplaced.profileId).toBe(A10);

      // 3. Unprefixed router connection (`cliproxy:default`) is refused on pooled installs.
      const connTransport = resolveOutboundTransport(store, "cliproxy:default", "cliproxy/claude-sonnet-4-6", "chat");
      expect(connTransport).toMatchObject({ ok: false, reason: "router_connection_with_pools" });
      if (!connTransport.ok) {
        expect(connTransport.message).toMatch(/router's accounts/i);
      }
      await expect(
        getApiKeyForModel({
          model: { ...(claudeModel as object), provider: "cliproxy" } as never,
          store,
          profileId: "cliproxy:default",
          allowedProfiles: ["cliproxy:default"],
          routableFor: "chat",
        }),
      ).rejects.toThrow(/No eligible/i);

      // 4. Managed-infrastructure and host/env fallbacks stay intact in Default when allowedProfiles is omitted.
      const storeWithManaged: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:managed-infra": {
            type: "api_key",
            provider: "anthropic",
            key: "test-managed-key", // secret-scan-ok -- inert test fixture
            metadata: { vaultManaged: "managed-infrastructure-anthropic" },
          },
          [G9]: makeCopy("g9"),
        },
        accountPlace: { [G9]: "routable" },
      };
      poolsStore.writeAccountPool({
        id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
      });
      // Non-chat call in Default still sees managed-infrastructure fallback, never G1's copy.
      expect(
        resolveAuthProfileOrder({
          store: storeWithManaged,
          provider: "anthropic",
          poolId: "default",
        }),
      ).toEqual(["anthropic:managed-infra"]);
      // Chat call in Default with empty Default Pool still uses keyless/host fallback (e.g. Ollama), never G1's copy.
      const ollamaModel = {
        id: "llama3.2",
        name: "llama3.2",
        api: "ollama",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16_000,
        maxTokens: 2048,
      } as never;
      const keylessFallback = await getApiKeyForModel({
        model: ollamaModel,
        cfg: {
          models: {
            providers: {
              ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "llama3.2" }] },
            },
          },
        } as unknown as PlayerOneConfig,
        store: storeWithManaged,
        routableFor: "chat",
      });
      expect(keylessFallback.profileId).toBeUndefined();
      // And Anthropic chat in Default with empty Default Pool refuses rather than leaking G1's copy.
      await expect(
        getApiKeyForModel({
          model: claudeModel,
          store: storeWithManaged,
          routableFor: "chat",
        }),
      ).rejects.toThrow(/No API key found/i);
    } finally {
      clearVirtualAccountAdaptersForTests();
    }
  });

  it("fails closed in both order.ts and router.ts when a pool-row read throws", () => {
    seedDefaultAndPool2();
    const store = makeTwoAccountStore();
    vi.spyOn(poolsStore, "readAccountPool").mockImplementation(() => {
      throw new Error("simulated sqlite read fault");
    });
    vi.spyOn(poolsStore, "readDefaultAccountPool").mockImplementation(() => {
      throw new Error("simulated sqlite default-pool fault");
    });

    // order.ts fails closed for both named pool and default pool (never falls open onto Default Pool or stored accounts).
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", poolId: "pool-2", routableFor: "chat" })).toEqual(
      [],
    );
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([]);

    // router.ts fails closed with a plain operator message (never exposing raw "__unreadable__" sentinel).
    const route = resolveRoute({
      cfg: {},
      context: { agentId: "main", sessionId: "agent:main:web:1", poolId: "pool-2", sessionPoolAssignedBy: "operator" },
    });
    expect(route.source).toBe("none");
    if (route.source === "none") {
      expect(route.poolId).toBe(poolsStore.UNREADABLE_ACCOUNT_POOL_ID);
      expect(route.poolRefused).toBe(true);
      expect(route.reason).not.toContain("__unreadable__");
      expect(route.reason).toMatch(/could not read/i);
    }

    const auto = autoProvidersInRoutingOrder({}, { resolvedPool: { poolId: "pool-2", source: "session_explicit" } });
    expect(auto.providers).toEqual([]);
    // An unreadable named pool answers as unreadable, never as Default Pool.
    expect(auto.pool?.id).toBe(poolsStore.UNREADABLE_ACCOUNT_POOL_ID);
  });

  it("does not blank no-kind callers when chat is turned off in Default Pool (Fable P2)", () => {
    poolsStore.writeAccountPool({
      id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      disabledKinds: { chat: true },
      strategy: { kind: "inherit" },
    });
    const store = makeTwoAccountStore();

    // Callers that omit `routableFor` (usage reads, discovery, labels) still see all accounts.
    expect(resolveAuthProfileOrder({ store, provider: "anthropic" })).toEqual(["anthropic:acct-a", "anthropic:acct-b"]);
    expect(
      resolveAuthProfileOrder({ store, provider: "anthropic", poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID }),
    ).toEqual(["anthropic:acct-a", "anthropic:acct-b"]);

    // Callers that explicitly ask for `chat` are still fenced by `disabledKinds.chat`.
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([]);
  });

  it("degrades to stored accounts with a warning when routing.db cannot open and no pool-fence flag is set, including agent chats (T-1204 / 7 Dec ruling)", async () => {
    const unwritableDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-routing-db-unfenced-"));
    const authTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-auth-unfenced-"));
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    await fs.writeFile(path.join(authTempDir, "auth-profiles.json"), JSON.stringify(makeTwoAccountStore()));
    process.env.PLAYER_ONE_AGENT_DIR = authTempDir;
    clearRuntimeAuthProfileStoreSnapshots();
    const cfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-sonnet-4-6" }] },
        },
      },
    } as unknown as PlayerOneConfig;
    const warnSpy = vi.spyOn(poolFenceSeen, "warnRoutingDbDegraded");
    try {
      // Point routing.db at a directory path so openRoutingStoreHandle() returns null.
      setRoutingDbPathForTests(unwritableDir);
      expect(poolFenceSeen.isPoolFenceSeen()).toBe(false);

      // Default Pool explicitly in play -> degrades to stored accounts and emits the degraded warning.
      const defaultRoute = resolveRoute({
        cfg,
        context: {
          agentId: "main",
          sessionId: "agent:main:web:default-degrade",
          poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        },
      });
      expect(defaultRoute.source).not.toBe("none");
      expect(defaultRoute.primary).toMatchObject({ provider: "anthropic" });
      expect(warnSpy).toHaveBeenCalled();

      // T-1204: a chat carrying an agent (no explicit poolId) on an install that only ever had Default
      // degrades cleanly instead of pausing on an unreadable agent-tier binding.
      const agentChatRoute = resolveRoute({
        cfg,
        context: { agentId: "main", sessionId: "agent:main:web:t1204-agent-chat" },
      });
      expect(agentChatRoute.source).not.toBe("none");
      expect(agentChatRoute.primary).toMatchObject({ provider: "anthropic" });

      // order.ts also degrades to stored accounts when no fence was seen.
      const store = makeTwoAccountStore();
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([
        "anthropic:acct-a",
        "anthropic:acct-b",
      ]);

      // An explicit named pool requested while routing.db cannot open still fails closed with plain text.
      const namedRoute = resolveRoute({
        cfg,
        context: {
          agentId: "main",
          sessionId: "agent:main:web:named-closed",
          poolId: "pool-2",
          sessionPoolAssignedBy: "operator",
        },
      });
      expect(namedRoute.source).toBe("none");
      if (namedRoute.source === "none") {
        expect(namedRoute.poolId).toBe("pool-2");
        expect(namedRoute.poolRefused).toBe(true);
        expect(namedRoute.reason).toBe(poolFenceSeen.ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
        expect(namedRoute.reason).not.toContain("__unreadable__");
      }
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      clearRuntimeAuthProfileStoreSnapshots();
      setRoutingDbPathForTests(null);
      await fs.rm(unwritableDir, { recursive: true, force: true });
      await fs.rm(authTempDir, { recursive: true, force: true });
    }
  });

  it("fails closed for stored accounts when routing.db cannot open and pool-fence flag is set, while keyless and env/host providers still serve (7 Dec ruling)", async () => {
    const unwritableDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-routing-db-fenced-"));
    const authTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-auth-fenced-"));
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevAwsAccess = process.env.AWS_ACCESS_KEY_ID;
    const prevAwsSecret = process.env.AWS_SECRET_ACCESS_KEY;

    const storeWithManaged = makeTwoAccountStore({
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-acct-a-key" },
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "test-acct-b-key" },
        "groq:managed": {
          type: "api_key",
          provider: "groq",
          key: "test-managed-key",
          metadata: { vaultManaged: "managed-infrastructure-groq-v1" },
        },
      },
    });
    await fs.writeFile(path.join(authTempDir, "auth-profiles.json"), JSON.stringify(storeWithManaged));
    process.env.PLAYER_ONE_AGENT_DIR = authTempDir;
    clearRuntimeAuthProfileStoreSnapshots();

    // Create a named pool while routing.db is readable so 1p.db records `routing.poolFenceSeen` = fenced.
    seedDefaultAndPool2();
    expect(poolFenceSeen.isPoolFenceSeen()).toBe(true);

    const storedOnlyCfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-sonnet-4-6" }] },
        },
      },
    } as unknown as PlayerOneConfig;

    const keylessAndStoredCfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-sonnet-4-6" }] },
          ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "llama3.2" }] },
        },
      },
    } as unknown as PlayerOneConfig;

    const envAuthAndStoredCfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-sonnet-4-6" }] },
          "amazon-bedrock": {
            auth: "aws-sdk",
            models: [{ id: "anthropic.claude-3-5-sonnet-20241022-v2:0" }],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    try {
      setRoutingDbPathForTests(unwritableDir);
      expect(poolFenceSeen.isPoolFenceSeen()).toBe(true);

      // Stored accounts fail closed in order.ts, while managed infrastructure stays available (hardFence: false).
      const orderForUse = resolveAuthProfileOrderForUse({
        store: storeWithManaged,
        provider: "anthropic",
        routableFor: "chat",
      });
      expect(orderForUse.order).toEqual([]);
      expect(orderForUse.storeUnavailableFenced).toBe(true);
      expect(resolveAuthProfileOrder({ store: storeWithManaged, provider: "groq" })).toEqual(["groq:managed"]);

      // Stored-account-only chat (with or without explicit Default poolId) refuses with plain text and no __unreadable__.
      for (const ctx of [
        { agentId: "main", sessionId: "agent:main:web:fenced-agent" },
        { agentId: "main", sessionId: "agent:main:web:fenced-default", poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID },
      ]) {
        const refused = resolveRoute({ cfg: storedOnlyCfg, context: ctx });
        expect(refused.source).toBe("none");
        if (refused.source === "none") {
          expect(refused.poolRefused).toBe(true);
          expect(refused.reason).toBe(poolFenceSeen.ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
          expect(refused.reason).not.toContain("__unreadable__");
          expect(refused.poolName ?? "").not.toContain("__unreadable__");
          expect(refused.poolId).toBe(poolsStore.DEFAULT_ACCOUNT_POOL_ID);
        }
      }

      // Keyless provider (ollama, no stored profile) still routes and authenticates while stored anthropic stays fenced out.
      const keylessRoute = resolveRoute({
        cfg: keylessAndStoredCfg,
        context: { agentId: "main", sessionId: "agent:main:web:fenced-keyless" },
      });
      expect(keylessRoute.source).not.toBe("none");
      expect(keylessRoute.primary).toMatchObject({ provider: "ollama", model: "llama3.2" });
      const ollamaAuth = await getApiKeyForModel({
        model: {
          id: "llama3.2",
          name: "llama3.2",
          api: "openai-completions",
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_000,
          maxTokens: 2048,
        } as never,
        cfg: keylessAndStoredCfg,
        store: storeWithManaged,
        poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
      });
      expect(ollamaAuth.apiKey).toBeTruthy();

      // Env / host-cloud provider (amazon-bedrock with AWS env credentials, no stored profile) still routes and authenticates.
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE"; // secret-scan-ok -- standard AWS docs fixture
      process.env.AWS_SECRET_ACCESS_KEY = "test-aws-fixture-secret"; // secret-scan-ok -- inert test fixture
      const envRoute = resolveRoute({
        cfg: envAuthAndStoredCfg,
        context: { agentId: "main", sessionId: "agent:main:web:fenced-env" },
      });
      expect(envRoute.source).not.toBe("none");
      expect(envRoute.primary).toMatchObject({ provider: "amazon-bedrock" });
      const bedrockAuth = await getApiKeyForModel({
        model: {
          id: "anthropic.claude-3-5-sonnet-20241022-v2:0",
          name: "bedrock-claude",
          api: "bedrock-converse-stream",
          provider: "amazon-bedrock",
          baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_000,
          maxTokens: 2048,
        } as never,
        cfg: envAuthAndStoredCfg,
        store: storeWithManaged,
        poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
      });
      expect(bedrockAuth.mode).toBe("aws-sdk");
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevAwsAccess === undefined) {
        delete process.env.AWS_ACCESS_KEY_ID;
      } else {
        process.env.AWS_ACCESS_KEY_ID = prevAwsAccess;
      }
      if (prevAwsSecret === undefined) {
        delete process.env.AWS_SECRET_ACCESS_KEY;
      } else {
        process.env.AWS_SECRET_ACCESS_KEY = prevAwsSecret;
      }
      clearRuntimeAuthProfileStoreSnapshots();
      setRoutingDbPathForTests(null);
      await fs.rm(unwritableDir, { recursive: true, force: true });
      await fs.rm(authTempDir, { recursive: true, force: true });
    }
  });

  it("refuses with plain text (no disk path, no __unreadable__) at key resolution time when fenced and routing.db cannot open (P2-1)", async () => {
    const unwritableDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-keytime-p2-1-"));
    seedDefaultAndPool2();
    poolFenceSeen.observePoolFence();
    const store = makeTwoAccountStore();
    const anthropicModel = {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    } as const;
    try {
      setRoutingDbPathForTests(unwritableDir);
      for (const poolId of [undefined, poolsStore.DEFAULT_ACCOUNT_POOL_ID]) {
        let caught: unknown;
        try {
          await getApiKeyForModel({
            model: anthropicModel as never,
            store,
            ...(poolId ? { poolId } : {}),
            routableFor: "chat",
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).toBe(poolFenceSeen.ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
        expect(message).not.toContain("auth-profiles.json");
        expect(message).not.toContain("__unreadable__");
      }
    } finally {
      setRoutingDbPathForTests(null);
      await fs.rm(unwritableDir, { recursive: true, force: true });
    }
  });

  it("fails closed for an explicit profileId with no poolId (e.g. image/TTS callers) when fenced and routing.db cannot open (P2-2)", async () => {
    const unwritableDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-explicit-p2-2-"));
    seedDefaultAndPool2();
    poolFenceSeen.observePoolFence();
    const store = makeTwoAccountStore();
    const anthropicModel = {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    } as const;
    try {
      setRoutingDbPathForTests(unwritableDir);
      let caught: unknown;
      try {
        await getApiKeyForModel({
          model: anthropicModel as never,
          store,
          profileId: "anthropic:acct-a",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toBe(poolFenceSeen.ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(message).not.toContain("auth-profiles.json");
      expect(message).not.toContain("__unreadable__");
    } finally {
      setRoutingDbPathForTests(null);
      await fs.rm(unwritableDir, { recursive: true, force: true });
    }
  });

  it("fences manual compaction account selection (resolveCompactionAccount) strictly to the active named pool", async () => {
    seedDefaultAndPool2();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-pool-compaction-"));
    try {
      await fs.writeFile(path.join(tmpDir, "auth-profiles.json"), JSON.stringify(makeTwoAccountStore()));

      // Stale out-of-pool override (acct-a) on a Pool #2 session must pick acct-b, never acct-a.
      const staleEntry: SessionEntry = {
        sessionId: "compact-sess-1",
        updatedAt: Date.now(),
        poolId: "pool-2",
        authProfileOverride: "anthropic:acct-a",
        authProfileOverrideSource: "auto",
      };
      expect(
        resolveCompactionAccount({
          cfg: {},
          entry: staleEntry,
          provider: "anthropic",
          agentDir: tmpDir,
          personsOwnChat: true,
          poolId: "pool-2",
        }),
      ).toEqual({ profileId: "anthropic:acct-b" });

      // Unplaced Pool #2 session on a provider absent from Pool #2 skips instead of falling open to {}.
      const unplacedEntry: SessionEntry = {
        sessionId: "compact-sess-2",
        updatedAt: Date.now(),
        poolId: "pool-2",
      };
      expect(
        resolveCompactionAccount({
          cfg: {},
          entry: unplacedEntry,
          provider: "openai",
          agentDir: tmpDir,
          personsOwnChat: true,
          poolId: "pool-2",
        }),
      ).toEqual({ skip: "account_unavailable" });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects stale out-of-pool authProfileOverride in session-override.ts and place-session-account.ts", async () => {
    seedDefaultAndPool2();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-pool-session-override-"));
    try {
      const store = makeTwoAccountStore();
      await fs.writeFile(path.join(tmpDir, "auth-profiles.json"), JSON.stringify(store));

      const entry: SessionEntry = {
        sessionId: "sess-1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:acct-a",
        authProfileOverrideSource: "auto",
      };
      const sessionStore: Record<string, SessionEntry> = { "agent:main:chat:1": entry };

      const resolved = await resolveSessionAuthProfileOverride({
        cfg: {},
        provider: "anthropic",
        agentDir: tmpDir,
        sessionEntry: entry,
        sessionStore,
        sessionKey: "agent:main:chat:1",
        poolId: "pool-2",
      });
      expect(resolved).toBe("anthropic:acct-b");
      expect(entry.authProfileOverride).toBe("anthropic:acct-b");

      // Direct settleSessionAccountForTurn also replaces a healthy out-of-pool auto account with Pool #2's account.
      const entry2: SessionEntry = {
        sessionId: "sess-2",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:acct-a",
        authProfileOverrideSource: "auto",
      };
      const placed = settleSessionAccountForTurn({
        entry: entry2,
        cfg: {},
        store,
        provider: "anthropic",
        poolId: "pool-2",
      });
      expect(placed).toBe("anthropic:acct-b");
      expect(entry2.authProfileOverride).toBe("anthropic:acct-b");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("real dispatch (runWithModelFallback + runEmbeddedPiAgent): selects only Pool #2 Account B, fails closed when Account B cools or intersection is disjoint", async () => {
    seedDefaultAndPool2();
    process.env.ANTHROPIC_API_KEY = "test-env-escape-key"; // secret-scan-ok -- inert test fixture

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-pool-real-dispatch-"));
    const sessionFile = path.join(tmpDir, "session.jsonl");
    const workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });

    try {
      const cfg = {} as PlayerOneConfig;
      const writeStore = async (store: AuthProfileStore) => {
        await fs.writeFile(path.join(tmpDir, "auth-profiles.json"), JSON.stringify(store));
      };

      // 1. Both Account A (Default Pool) and Account B (Pool #2) healthy; stale authProfileId points at Account A.
      await writeStore(makeTwoAccountStore());
      const dispatchedProfiles: Array<string | undefined> = [];
      runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
        const p = params as { authProfileId?: string; provider?: string; modelId?: string };
        dispatchedProfiles.push(p.authProfileId);
        return {
          aborted: false,
          promptError: null,
          timedOut: false,
          timedOutDuringCompaction: false,
          sessionIdUsed: "sess-pool-2",
          messagesSnapshot: [],
          assistantTexts: ["hello from pool 2"],
          lastAssistant: makeAssistantMessage(p.provider ?? "anthropic", p.modelId ?? "claude-sonnet-4-6"),
          toolMetas: [],
          didSendViaMessagingTool: false,
          messagingToolSentTexts: [],
          messagingToolSentMediaUrls: [],
          messagingToolSentTargets: [],
          cloudCodeAssistFormatError: false,
        };
      });

      const okRes = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir: tmpDir,
        poolId: "pool-2",
        fallbacksOverride: [],
        run: (provider, model, runOptions) =>
          runEmbeddedPiAgent({
            sessionId: "sess-pool-2",
            sessionFile,
            workspaceDir,
            agentDir: tmpDir,
            config: cfg,
            prompt: "hi",
            provider,
            model,
            // Stale session sticky override pointing at Account A outside Pool #2
            authProfileId: "anthropic:acct-a",
            authProfileIdSource: "user",
            poolId: "pool-2",
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            timeoutMs: 10_000,
            runId: "run-pool-2-ok",
          }),
      });
      expect(okRes.provider).toBe("anthropic");
      expect(dispatchedProfiles).toEqual(["anthropic:acct-b"]);

      // 2. Account B in usage cooldown while Account A (outside Pool #2) is completely healthy -> MUST fail closed, never bill Account A.
      dispatchedProfiles.length = 0;
      const now = Date.now();
      await writeStore(
        makeTwoAccountStore({
          usageStats: {
            "anthropic:acct-b": {
              cooldownUntil: now + 60 * 60_000,
              disabledReason: "rate_limit",
              usageCooldownUntil: now + 60 * 60_000,
              usageCooldownReason: "meter",
            },
          },
        }),
      );
      await expect(
        runWithModelFallback({
          cfg,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          pickedModel: true,
          agentDir: tmpDir,
          poolId: "pool-2",
          fallbacksOverride: [],
          run: (provider, model, runOptions) =>
            runEmbeddedPiAgent({
              sessionId: "sess-pool-2-cooled",
              sessionFile,
              workspaceDir,
              agentDir: tmpDir,
              config: cfg,
              prompt: "hi",
              provider,
              model,
              poolId: "pool-2",
              allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
              timeoutMs: 10_000,
              runId: "run-pool-2-cooled",
            }),
        }),
      ).rejects.toThrow();
      expect(dispatchedProfiles).toEqual([]);

      // 3. Disjoint intersection: poolId="pool-2" ([acct-b]) ∩ primaryAllowedProfileIds=["anthropic:acct-a"] -> fails closed with zero attempts.
      await writeStore(makeTwoAccountStore());
      dispatchedProfiles.length = 0;
      await expect(
        runWithModelFallback({
          cfg,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          agentDir: tmpDir,
          poolId: "pool-2",
          primaryAllowedProfileIds: ["anthropic:acct-a"],
          fallbacksOverride: [],
          run: (provider, model, runOptions) =>
            runEmbeddedPiAgent({
              sessionId: "sess-pool-2-disjoint",
              sessionFile,
              workspaceDir,
              agentDir: tmpDir,
              config: cfg,
              prompt: "hi",
              provider,
              model,
              poolId: "pool-2",
              ...(runOptions?.allowedProfileIds !== undefined
                ? { allowedProfileIds: runOptions.allowedProfileIds }
                : {}),
              timeoutMs: 10_000,
              runId: "run-pool-2-disjoint",
            }),
        }),
      ).rejects.toThrow();
      expect(dispatchedProfiles).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("helper pool scope & resolveModelForJob: fences named pool and fails closed on missing named pool", async () => {
    seedDefaultAndPool2();
    poolsStore.writeAgentPool("agent-pool-2", "pool-2");

    expect(resolveHelperPoolScope({ agentId: "agent-pool-2" })).toEqual({ poolId: "pool-2" });
    expect(resolveHelperPoolScope({ agentId: "main", poolId: "pool-2" })).toEqual({ poolId: "pool-2" });
    expect(resolveHelperPoolScope({ agentId: "main" })).toEqual({});

    const authTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-missing-pool-job-auth-"));
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    await fs.writeFile(path.join(authTempDir, "auth-profiles.json"), JSON.stringify(makeTwoAccountStore()));
    process.env.PLAYER_ONE_AGENT_DIR = authTempDir;
    clearRuntimeAuthProfileStoreSnapshots();
    try {
      const job = {
        cfg: {},
        agentId: "main",
        need: "fast" as const,
        account: { provider: "anthropic", model: "claude-sonnet-4-6" },
        attended: true,
      };
      // Default Pool has a model for this job, so no answer can only come from the missing pool.
      expect(resolveModelForJob(job)).toMatchObject({ ref: { provider: "anthropic" } });
      expect(
        resolveModelForJob({ ...job, resolvedPool: { poolId: "pool-missing", source: "session_explicit" } }),
      ).toBeUndefined();
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      clearRuntimeAuthProfileStoreSnapshots();
      await fs.rm(authTempDir, { recursive: true, force: true });
    }
  });

  it("key lookup and auth-profile rotation refusals use the pool display name in plain words and never leak raw pool ids", async () => {
    poolsStore.writeAccountPool({
      id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "g1-internal",
      name: "Client G1",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "pool-no-chat-id",
      name: "No Chat Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a"],
      disabledKinds: { chat: true },
      strategy: { kind: "inherit" },
    });
    const store = makeTwoAccountStore();
    const model = {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    } as const;

    // Direct key lookup (media, image, sticker, simple-completion paths) inside an operator G1 turn:
    // names the provider and pool display name, never the raw pool id or "auth profile".
    await runInTurnUseScope({ outside: false, unattended: false, poolId: "g1-internal" }, async () => {
      const err = await resolveApiKeyForProvider({ provider: "anthropic", store }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toBe("Anthropic isn't in this chat's account pool, Client G1.");
      expect(message).not.toContain("g1-internal");
      expect(message).not.toMatch(/auth profile/i);
    });

    // Disabled kind in the pool uses the lacksKind wording with the pool display name.
    const disabledKindErr = await getApiKeyForModel({
      model: model as never,
      store,
      poolId: "pool-no-chat-id",
      routableFor: "chat",
      turnContext: { outside: false, unattended: false },
    }).catch((e: unknown) => e);
    expect(disabledKindErr).toBeInstanceOf(Error);
    expect((disabledKindErr as Error).message).toBe(
      "Anthropic isn't used for this in this chat's account pool, No Chat Pool.",
    );
    expect((disabledKindErr as Error).message).not.toContain("pool-no-chat-id");

    // Deleted / missing pool never leaks its raw id.
    const deletedErr = await getApiKeyForModel({
      model: model as never,
      store,
      poolId: "deleted-raw-pool-id",
      routableFor: "chat",
      turnContext: { outside: false, unattended: false },
    }).catch((e: unknown) => e);
    expect(deletedErr).toBeInstanceOf(Error);
    expect((deletedErr as Error).message).toBe("Anthropic isn't in this chat's account pool.");
    expect((deletedErr as Error).message).not.toContain("deleted-raw-pool-id");

    // Outsider turn gets the reason only: no provider name, pool name, or raw id.
    await runInTurnUseScope({ outside: true, unattended: false, poolId: "g1-internal" }, async () => {
      const err = await resolveApiKeyForProvider({ provider: "anthropic", store }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("This isn't in this chat's account pool.");
    });

    // auth-profile-rotation fallback refusal uses the same pool display name and audience rules.
    const cooledStore: AuthProfileStore = {
      ...store,
      usageStats: {
        "anthropic:acct-a": { cooldownUntil: Date.now() + 60_000 },
        "anthropic:acct-b": { cooldownUntil: Date.now() + 60_000 },
      },
    };
    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => cooledStore,
      prepareProviderRuntimeAuth: async () => undefined,
    });
    try {
      await runInTurnUseScope({ outside: false, unattended: false, poolId: "g1-internal" }, async () => {
        const err = await runWithAuthProfileRotation({
          model: model as never,
          poolId: "g1-internal",
          preferredProfileId: "anthropic:acct-a",
          allowCooldownProbe: false,
          fallback: { apiKey: "turn-own-key", profileId: "anthropic:acct-a" }, // secret-scan-ok -- inert test fixture
          attempt: async () => "should-not-run",
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).toBe("Anthropic isn't in this chat's account pool, Client G1.");
        expect(message).not.toContain("g1-internal");
        expect(message).not.toMatch(/auth profile/i);
      });

      // Default Pool refusal uses "Default Pool", never the raw "default" id.
      await runInTurnUseScope({ outside: false, unattended: false }, async () => {
        const err = await runWithAuthProfileRotation({
          model: model as never,
          preferredProfileId: "anthropic:acct-b",
          allowCooldownProbe: false,
          fallback: { apiKey: "turn-own-key", profileId: "anthropic:acct-b" }, // secret-scan-ok -- inert test fixture
          attempt: async () => "should-not-run",
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe("Anthropic isn't in this chat's account pool, Default Pool.");
      });

      await runInTurnUseScope({ outside: true, unattended: false, poolId: "g1-internal" }, async () => {
        const err = await runWithAuthProfileRotation({
          model: model as never,
          poolId: "g1-internal",
          preferredProfileId: "anthropic:acct-a",
          allowCooldownProbe: false,
          fallback: { apiKey: "turn-own-key", profileId: "anthropic:acct-a" }, // secret-scan-ok -- inert test fixture
          attempt: async () => "should-not-run",
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe("This isn't in this chat's account pool.");
      });

      await runInTurnUseScope({ outside: false, unattended: false }, async () => {
        const err = await runWithAuthProfileRotation({
          model: model as never,
          poolId: poolsStore.UNREADABLE_ACCOUNT_POOL_ID,
          preferredProfileId: "anthropic:acct-a",
          allowCooldownProbe: false,
          fallback: { apiKey: "turn-own-key", profileId: "anthropic:acct-a" }, // secret-scan-ok -- inert test fixture
          attempt: async () => "should-not-run",
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/Could not read the account pools/i);
        expect((err as Error).message).not.toContain(poolsStore.UNREADABLE_ACCOUNT_POOL_ID);
      });
    } finally {
      rotationTesting.setDepsForTest(null);
    }

    // model-fallback and pi-embedded-runner pool refusals use the same pool display name and audience rules.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-pool-refusal-wording-"));
    const sessionFile = path.join(tmpDir, "session.jsonl");
    const workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    try {
      await fs.writeFile(path.join(tmpDir, "auth-profiles.json"), JSON.stringify(store));
      const cfg = {} as PlayerOneConfig;

      // model-fallback: operator turn on named pool gets pool display name, never raw pool id.
      const fallbackOpErr = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir: tmpDir,
        poolId: "g1-internal",
        turnContext: { outside: false, unattended: false, poolId: "g1-internal" },
        fallbacksOverride: [],
        run: async () => {
          throw new Error("should-not-run");
        },
      }).catch((e: unknown) => e);
      expect(fallbackOpErr).toBeInstanceOf(Error);
      expect((fallbackOpErr as Error).message).toContain("Anthropic isn't in this chat's account pool, Client G1.");
      expect((fallbackOpErr as Error).message).not.toContain("g1-internal");

      // model-fallback: disabled chat kind uses lacksKind wording with pool display name.
      const fallbackKindErr = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir: tmpDir,
        poolId: "pool-no-chat-id",
        turnContext: { outside: false, unattended: false, poolId: "pool-no-chat-id" },
        fallbacksOverride: [],
        run: async () => {
          throw new Error("should-not-run");
        },
      }).catch((e: unknown) => e);
      expect(fallbackKindErr).toBeInstanceOf(Error);
      expect((fallbackKindErr as Error).message).toContain(
        "Anthropic isn't used for this in this chat's account pool, No Chat Pool.",
      );
      expect((fallbackKindErr as Error).message).not.toContain("pool-no-chat-id");

      // model-fallback: outsider turn gets reason only.
      const fallbackOutsideErr = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentDir: tmpDir,
        poolId: "g1-internal",
        turnContext: { outside: true, unattended: false, poolId: "g1-internal" },
        fallbacksOverride: [],
        run: async () => {
          throw new Error("should-not-run");
        },
      }).catch((e: unknown) => e);
      expect(fallbackOutsideErr).toBeInstanceOf(Error);
      expect((fallbackOutsideErr as Error).message).toContain("This isn't in this chat's account pool.");
      expect((fallbackOutsideErr as Error).message).not.toContain("Client G1");
      expect((fallbackOutsideErr as Error).message).not.toContain("g1-internal");

      // pi-embedded-runner: operator turn on named pool gets pool display name, never raw pool id.
      const runnerOpErr = await runEmbeddedPiAgent({
        sessionId: "sess-g1-op",
        sessionFile,
        workspaceDir,
        agentDir: tmpDir,
        config: cfg,
        prompt: "hi",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        poolId: "g1-internal",
        senderIsOwner: true,
        inputProvenance: { kind: "external_user", origin: "operator" },
        timeoutMs: 10_000,
        runId: "run-g1-op",
      }).catch((e: unknown) => e);
      expect(runnerOpErr).toBeInstanceOf(Error);
      expect((runnerOpErr as Error).message).toBe("Anthropic isn't in this chat's account pool, Client G1.");
      expect((runnerOpErr as Error).message).not.toContain("g1-internal");

      // pi-embedded-runner: outsider turn gets reason only.
      const runnerOutsideErr = await runEmbeddedPiAgent({
        sessionId: "sess-g1-outside",
        sessionFile,
        workspaceDir,
        agentDir: tmpDir,
        config: cfg,
        prompt: "hi",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        poolId: "g1-internal",
        senderIsOwner: false,
        inputProvenance: { kind: "external_user", origin: "contact" },
        timeoutMs: 10_000,
        runId: "run-g1-outside",
      }).catch((e: unknown) => e);
      expect(runnerOutsideErr).toBeInstanceOf(Error);
      expect((runnerOutsideErr as Error).message).toBe("This isn't in this chat's account pool.");
      expect((runnerOutsideErr as Error).message).not.toContain("Client G1");
      expect((runnerOutsideErr as Error).message).not.toContain("g1-internal");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("auth-profile-rotation keeps the allowed-profiles refusal branch on an unpooled install", async () => {
    const store = makeTwoAccountStore({
      usageStats: {
        "anthropic:acct-a": { cooldownUntil: Date.now() + 60_000 },
        "anthropic:acct-b": { cooldownUntil: Date.now() + 60_000 },
      },
    });
    const model = {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2048,
    } as const;
    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => store,
      prepareProviderRuntimeAuth: async () => undefined,
    });
    try {
      const err = await runWithAuthProfileRotation({
        model: model as never,
        allowedProfiles: ["anthropic:acct-a"],
        preferredProfileId: "anthropic:acct-b",
        allowCooldownProbe: false,
        fallback: { apiKey: "turn-own-key", profileId: "anthropic:acct-b" }, // secret-scan-ok -- inert test fixture
        attempt: async () => "should-not-run",
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('No eligible allowed auth profile found for provider "anthropic".');
    } finally {
      rotationTesting.setDepsForTest(null);
    }
  });
});

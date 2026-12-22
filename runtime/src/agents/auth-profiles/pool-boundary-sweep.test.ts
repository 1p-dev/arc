import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { createAccountWalk } from "../../gateway/protocol-proxy-account-walk.js";
import { listProtocolProxyModels, resolveProtocolProxyModel } from "../../gateway/protocol-proxy-inference.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { __testing as rotationTesting, runWithAuthProfileRotation } from "../auth-profile-rotation.js";
import { resolveCompactionSettings } from "../compaction-settings.js";
import { getApiKeyForModel } from "../model-auth.js";
import { runWithModelFallback } from "../model-fallback.js";
import { resolveModelForJob } from "../model-selection.js";
import { buildEmbeddedExtensionFactories } from "../pi-embedded-runner/extensions.js";
import { getCompactionSafeguardRuntime } from "../pi-extensions/compaction-safeguard-runtime.js";
import { resolveOutboundTransport } from "../providers/outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import * as poolFenceSeen from "../routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../routing/pools-store.js";
import { resolveRoute } from "../routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { resolveAuthProfileOrder } from "./order.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { resolvePayerAffinityProfiles, resolvePayerAffinityProfilesForSet } from "./payer-affinity.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

const A9 = "anthropic:via:cliproxy:a9";
const G9 = "anthropic:via:cliproxy:g9";
const A10 = "anthropic:via:cliproxy:a10";
const CONN = "cliproxy:default";
const MODEL_ID = "claude-sonnet-4-6";

function makeVirtualCopy(prefix: string): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: `router-key-${prefix}`, // secret-scan-ok -- inert test fixture
    accountKind: "subscription",
    servedModels: [MODEL_ID, "claude-haiku-5-5"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: CONN,
      prefix,
      ref: prefix,
      label: "CLIProxyAPI",
    },
  };
}

function makeRouterStore(extra?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [CONN]: {
        type: "api_key",
        provider: "cliproxy",
        key: "router-conn-key", // secret-scan-ok -- inert test fixture
      },
      [A9]: makeVirtualCopy("a9"),
      [G9]: makeVirtualCopy("g9"),
      [A10]: makeVirtualCopy("a10"),
    },
    accountPlace: {
      [A9]: "routable",
      [G9]: "routable",
      [A10]: "routable",
    },
    ...extra,
  };
}

const CLAUDE_MODEL: Model<Api> = {
  id: MODEL_ID,
  name: MODEL_ID,
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4096,
};

function registerCliproxyTestAdapter() {
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: (conn, via, req) => ({
      baseUrl: conn.baseUrl || "http://127.0.0.1:8317",
      api: "anthropic-messages",
      token: conn.clientToken || `tok-${via.prefix}`, // secret-scan-ok -- inert test fixture
      wireModelId: `${via.prefix}/${req.modelId}`,
      headers: { "x-test-profile": via.ref },
    }),
    fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Claude", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "err",
      trace: { connectionProfileId: CONN },
    }),
    connectionHealth: () => ({ healthy: true }),
  });
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("account-picking pool boundary sweep (all 7 paths + sibling-expansion guard)", () => {
  let stateDir = "";
  let agentDir = "";
  let prevStateDir: string | undefined;
  let prevSingleStore: string | undefined;
  let prevAnthropicKey: string | undefined;

  function writeAgentStore(store: AuthProfileStore) {
    writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function seedDefaultAndG1Pools(defaultOrder: string[] = [A9], g1Order: string[] = [G9]) {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: defaultOrder,
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: g1Order,
      strategy: { kind: "inherit" },
    });
  }

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    stateDir = mkdtempSync(path.join(os.tmpdir(), "p1-pool-sweep-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    agentDir = path.join(stateDir, "agents", "main", "agent");
    mkdirSync(agentDir, { recursive: true });
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    registerCliproxyTestAdapter();
    seedDefaultAndG1Pools();
  });

  afterEach(() => {
    rotationTesting.setDepsForTest(null);
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    vi.restoreAllMocks();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    if (prevAnthropicKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    }
    recheckAuthSingleStoreEnabled();
    if (stateDir) {
      rmSync(stateDir, { recursive: true, force: true });
      stateDir = "";
    }
  });

  it("Path 1 (first pick): Default Pool never admits G1 or unplaced router copies via order, allowedList, or explicit profileId", async () => {
    const store = makeRouterStore();
    expect(
      resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        modelId: MODEL_ID,
        poolId: "default",
        allowedProfiles: [A9, A10, G9],
        routableFor: "chat",
      }),
    ).toEqual([A9]);
    expect(
      resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        modelId: MODEL_ID,
        poolId: "default",
        allowedProfiles: [A10],
        named: [A10],
        routableFor: "chat",
      }),
    ).toEqual([]);
    await expect(
      getApiKeyForModel({
        model: CLAUDE_MODEL,
        store,
        profileId: G9,
        allowedProfiles: [G9],
        routableFor: "chat",
      }),
    ).rejects.toThrow(/No eligible/i);
  });

  it("Path 2 (failover, cooldown, retry & sibling expansion): model-fallback and auth-profile-rotation hold strictly to the active pool", async () => {
    const now = Date.now();
    const cooledStore = makeRouterStore({
      usageStats: {
        [A9]: {
          cooldownUntil: now + 60_000,
          disabledUntil: now + 60_000,
          disabledReason: "rate_limit",
        },
      },
    });
    writeAgentStore(cooledStore);

    // model-fallback: Default turn pinned to a9 (cooled) must NOT widen allowedProfileIds onto g9 or unplaced a10.
    const seenAllowed: Array<readonly string[] | undefined> = [];
    await expect(
      runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: MODEL_ID,
        agentDir,
        primaryAllowedProfileIds: [A9],
        fallbacksOverride: [],
        run: async (_p, _m, runOpts) => {
          seenAllowed.push(runOpts?.allowedProfileIds);
          throw new Error("should not dispatch cooled account");
        },
      }),
    ).rejects.toThrow();
    for (const list of seenAllowed) {
      expect(list ?? []).not.toContain(G9);
      expect(list ?? []).not.toContain(A10);
    }

    // auth-profile-rotation: rotating on a Default failure must never cross to G1 or unplaced a10.
    const liveStore = makeRouterStore();
    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => liveStore,
      prepareProviderRuntimeAuth: async () => undefined,
    });
    const triedInDefault: string[] = [];
    await expect(
      runWithAuthProfileRotation({
        model: CLAUDE_MODEL,
        agentDir,
        poolId: "default",
        preferredProfileId: A9,
        allowCooldownProbe: false,
        fallback: { apiKey: "stale-fallback-key", profileId: G9 }, // secret-scan-ok -- inert test fixture
        attempt: async (binding) => {
          triedInDefault.push(binding.profileId ?? "fallback");
          throw Object.assign(new Error("429 rate_limit_error"), { status: 429 });
        },
      }),
    ).rejects.toThrow(/429/);
    expect(triedInDefault).toEqual([A9]);

    // And under poolId="g1", rotation stays strictly inside g1 (never touches Default's a9 or unplaced a10).
    const triedInG1: string[] = [];
    await expect(
      runWithAuthProfileRotation({
        model: CLAUDE_MODEL,
        agentDir,
        poolId: "g1",
        preferredProfileId: G9,
        allowCooldownProbe: false,
        fallback: { apiKey: "stale-fallback-key", profileId: A9 }, // secret-scan-ok -- inert test fixture
        attempt: async (binding) => {
          triedInG1.push(binding.profileId ?? "fallback");
          throw Object.assign(new Error("429 rate_limit_error"), { status: 429 });
        },
      }),
    ).rejects.toThrow(/429/);
    expect(triedInG1).toEqual([G9]);

    // When every account is cooling and probes are disabled:
    // - Falling back to the turn's own binding succeeds when that profile IS in the active pool (preserves single-pool installs).
    // - Falling back is refused when the binding's profile is outside the active pool or allowed list.
    const allCooledStore = makeRouterStore({
      usageStats: {
        [A9]: { cooldownUntil: Date.now() + 60_000 },
        [G9]: { cooldownUntil: Date.now() + 60_000 },
        [A10]: { cooldownUntil: Date.now() + 60_000 },
      },
    });
    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => allCooledStore,
      prepareProviderRuntimeAuth: async () => undefined,
    });
    const inPoolFallbackResult = await runWithAuthProfileRotation({
      model: CLAUDE_MODEL,
      agentDir,
      preferredProfileId: A9,
      allowCooldownProbe: false,
      fallback: { apiKey: "turn-own-key" }, // secret-scan-ok -- inert test fixture
      attempt: async (binding) => `fallback:${binding.apiKey}`,
    });
    expect(inPoolFallbackResult).toBe("fallback:turn-own-key");

    const outsideFallbackCalled: string[] = [];
    await expect(
      runWithAuthProfileRotation({
        model: CLAUDE_MODEL,
        agentDir,
        preferredProfileId: G9,
        allowCooldownProbe: false,
        fallback: { apiKey: "g1-own-key", profileId: G9 }, // secret-scan-ok -- inert test fixture
        attempt: async (binding) => {
          outsideFallbackCalled.push(binding.profileId ?? "fallback");
          return "should-not-run";
        },
      }),
    ).rejects.toThrow(/isn't in this chat's account pool/i);
    expect(outsideFallbackCalled).toEqual([]);

    await expect(
      runWithAuthProfileRotation({
        model: CLAUDE_MODEL,
        agentDir,
        preferredProfileId: A9,
        allowedProfiles: [G9],
        allowCooldownProbe: false,
        fallback: { apiKey: "turn-own-key", profileId: A9 }, // secret-scan-ok -- inert test fixture
        attempt: async () => "should-not-run",
      }),
    ).rejects.toThrow(/isn't in this chat's account pool/i);
  });

  it("Path 2b (Default pin hits 429): the walk offers only the pinned Default account, never a same-router sibling in G1 or unplaced", async () => {
    // Default = [a9], G1 = [g9], a10 unplaced, all copies on one router connection and all ready. A Default turn
    // pinned to a9 gets a 429: every attempt the walk makes is offered a9 alone.
    writeAgentStore(makeRouterStore());
    const attempted: Array<readonly string[] | undefined> = [];
    await expect(
      runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: MODEL_ID,
        agentDir,
        poolId: "default",
        primaryAllowedProfileIds: [A9],
        fallbacksOverride: [],
        run: async (_p, _m, runOpts) => {
          attempted.push(runOpts?.allowedProfileIds);
          throw Object.assign(new Error("429 rate_limit_error"), { status: 429 });
        },
      }),
    ).rejects.toThrow();
    expect(attempted.length).toBeGreaterThan(0);
    for (const offered of attempted) {
      expect(offered).toEqual([A9]);
    }
  });

  it("Path 3 (btw and model-selection): sibling expansion and single-pin getApiKeyForModel never leak outside Default Pool", async () => {
    writeAgentStore(makeRouterStore());

    // model-selection.ts: route rule pinning a9 in Default Pool expands allowedProfileIds only within Default.
    writeRoutingTable({
      default: { models: [`anthropic/${MODEL_ID}@${A9}`] },
      rules: [],
    });
    const job = resolveModelForJob({ cfg: {}, agentId: "main" });
    expect(job && "allowedProfileIds" in job ? job.allowedProfileIds : undefined).toEqual([A9]);

    // btw pattern: Default chat (poolId omitted) with single-element allowedProfiles + profileId outside Default fails closed.
    const store = makeRouterStore();
    for (const outsideId of [G9, A10]) {
      const btwAllowed = resolvePayerAffinityProfiles({
        store,
        profileId: outsideId,
        provider: "anthropic",
        modelId: MODEL_ID,
        includeSameConnectionSiblings: true,
      });
      expect(btwAllowed).toEqual([outsideId]);
      await expect(
        getApiKeyForModel({
          model: CLAUDE_MODEL,
          store,
          allowedProfiles: btwAllowed,
          profileId: outsideId,
          routableFor: "chat",
        }),
      ).rejects.toThrow(/No eligible/i);
    }
  });

  it("Path 4 (harness pools): unbound endpoint harness binds to Default Pool on pooled installs, and createAccountWalk respects poolId without listed", async () => {
    const store = makeRouterStore();

    // Unbound endpoint-routed harness on a pooled install must NOT return source: "legacy" (which auto-joins G1/unplaced accounts).
    const effective = resolveEffectiveHarnessPool({
      harness: "claude",
      store,
    });
    expect(effective.unreadable).toBe(false);
    if (!effective.unreadable) {
      expect(effective.source).toBe("harness");
      if (effective.source !== "legacy") {
        expect(effective.poolId).toBe("default");
        expect(effective.pool.accountOrder).toEqual([A9]);
      }
    }

    const cliproxyCfg = {
      models: {
        providers: {
          cliproxy: { baseUrl: "http://127.0.0.1:8317", models: [] },
        },
      },
    } as never;

    // createAccountWalk with poolId="g1" and no explicit `listed` must return ONLY g9, never Default's a9 or unplaced a10.
    const g1Walk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_MODEL,
      modelId: MODEL_ID,
      cfg: cliproxyCfg,
      store,
      agentDir,
      poolId: "g1",
    });
    const firstG1 = await g1Walk.next();
    expect(firstG1?.profileId).toBe(G9);
    expect(await g1Walk.next()).toBeUndefined();

    // createAccountWalk with poolId="default" and no explicit `listed` must return ONLY a9, never g9 or a10.
    const defaultWalk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_MODEL,
      modelId: MODEL_ID,
      cfg: cliproxyCfg,
      store,
      agentDir,
      poolId: "default",
    });
    const firstDefault = await defaultWalk.next();
    expect(firstDefault?.profileId).toBe(A9);
    expect(await defaultWalk.next()).toBeUndefined();

    // Customized legacy harness list holding a direct Anthropic profile outside Default (e.g. opencode/pi)
    // still resolves and serves its operator-listed profile through createAccountWalk.
    const DIRECT_CUSTOM = "anthropic:direct-custom";
    const storeWithDirectCustom: AuthProfileStore = {
      ...store,
      profiles: {
        ...store.profiles,
        [DIRECT_CUSTOM]: {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-direct-custom-test", // secret-scan-ok -- inert test fixture
        },
      },
    };
    const customLegacyWalk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_MODEL,
      modelId: MODEL_ID,
      cfg: cliproxyCfg,
      store: storeWithDirectCustom,
      agentDir,
      listed: [DIRECT_CUSTOM],
    });
    const firstCustom = await customLegacyWalk.next();
    expect(firstCustom?.profileId).toBe(DIRECT_CUSTOM);
    expect(firstCustom?.apiKey).toBe("sk-ant-direct-custom-test");
    expect(await customLegacyWalk.next()).toBeUndefined();
  });

  it("Path 5 (/proxy/openai/v1 passthrough): protocol-proxy-inference holds strictly to Default Pool or caller poolId", async () => {
    writeAgentStore(makeRouterStore());

    // Default / non-harness API key resolves only Default Pool's a9.
    const defaultResolved = await resolveProtocolProxyModel({
      requested: `anthropic/${MODEL_ID}`,
      caller: { harness: false },
    });
    expect(defaultResolved?.profileId).toBe(A9);

    // Harness caller bound to g1 resolves only G1's g9.
    const g1Resolved = await resolveProtocolProxyModel({
      requested: `anthropic/${MODEL_ID}`,
      caller: { harness: true, poolId: "g1" },
    });
    expect(g1Resolved?.profileId).toBe(G9);

    // When Default Pool holds no Anthropic account (only G1 and unplaced do), /proxy/openai/v1 returns undefined (never G1/unplaced).
    seedDefaultAndG1Pools([], [G9]);
    const emptyDefaultResolved = await resolveProtocolProxyModel({
      requested: `anthropic/${MODEL_ID}`,
      caller: { harness: false },
    });
    expect(emptyDefaultResolved).toBeUndefined();

    const emptyDefaultListed = await listProtocolProxyModels(undefined, { harness: false }, { provider: "anthropic" });
    expect(emptyDefaultListed).toEqual([]);
  });

  it("Path 6 (Fold own-AI calls): Fold passthrough surface stays inside Default Pool and refuses unprefixed router connection", () => {
    const store = makeRouterStore();
    writeAgentStore(store);

    // Fold surface rule pinned to a9 on Default Pool must never widen to G1 or unplaced copy.
    writeRoutingTable({
      default: { models: [`anthropic/${MODEL_ID}@${A9}`] },
      rules: [
        {
          id: "smart-fold",
          when: [
            { provider: "surface", value: "fold" },
            { provider: "agent", value: "passthrough" },
          ],
          use: { models: [`anthropic/claude-haiku-5-5@${A9}`] },
        },
      ],
    });
    const route = resolveRoute({
      cfg: {},
      context: { agentId: "passthrough", surface: "fold" },
    });
    expect(route.source).not.toBe("none");
    if (route.source !== "none") {
      expect(route.primary).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
      const allowed = resolvePayerAffinityProfiles({
        store,
        profileId: route.primaryProfileId ?? A9,
        provider: route.primary.provider,
        modelId: route.primary.model,
        includeSameConnectionSiblings: true,
        ...(route.poolId ? { poolId: route.poolId } : {}),
      });
      expect(
        resolveAuthProfileOrder({
          store,
          provider: route.primary.provider,
          modelId: route.primary.model,
          ...(route.poolId ? { poolId: route.poolId } : {}),
          allowedProfiles: allowed,
          routableFor: "chat",
        }),
      ).toEqual([A9]);
    }

    // Unprefixed call on cliproxy:default is refused on pooled installs.
    expect(resolveOutboundTransport(store, CONN, `cliproxy/${MODEL_ID}`, "chat")).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
    });
  });

  it("Path 7 (background jobs, compaction and titles): compaction runtime propagates poolId and explicit profileId checks Default Pool", async () => {
    const sessionManager = {} as never;
    buildEmbeddedExtensionFactories({
      cfg: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      sessionManager,
      provider: "anthropic",
      modelId: MODEL_ID,
      model: CLAUDE_MODEL,
      agentDir,
      authProfileId: G9,
      poolId: "g1",
      allowedProfileIds: [G9],
      compactionSettings: resolveCompactionSettings({
        config: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
      }),
    });
    const runtime = getCompactionSafeguardRuntime(sessionManager);
    expect(runtime?.poolId).toBe("g1");
    expect(runtime?.allowedProfileIds).toEqual([G9]);

    // Title / simple-completion / TTS / image pattern: Default Pool (poolId omitted) with explicit profileId outside Default fails closed.
    const store = makeRouterStore();
    for (const outsideId of [G9, A10]) {
      await expect(
        getApiKeyForModel({
          model: CLAUDE_MODEL,
          store,
          profileId: outsideId,
          allowedProfiles: [outsideId],
          routableFor: "chat",
        }),
      ).rejects.toThrow(/No eligible/i);
      const imageRes = await getApiKeyForModel({
        model: CLAUDE_MODEL,
        store,
        profileId: outsideId,
        routableFor: "image-description",
      });
      expect(imageRes.profileId).toBe(A9);
    }
  });

  it("Guard: every includeSameConnectionSiblings / resolvePayerAffinityProfilesForSet caller passes poolId and holds to active pool", () => {
    const srcRoot = path.resolve(import.meta.dirname, "../..");
    const files = walkTsFiles(srcRoot);
    const callersMissingPoolId: string[] = [];

    for (const file of files) {
      const rel = path.relative(srcRoot, file).replaceAll(path.sep, "/");
      if (rel === "agents/auth-profiles/payer-affinity.ts") {
        continue;
      }
      const content = readFileSync(file, "utf8");
      if (
        !content.includes("includeSameConnectionSiblings") &&
        !content.includes("resolvePayerAffinityProfilesForSet")
      ) {
        continue;
      }
      // Check each call site block (from the opening `resolvePayerAffinityProfiles` call to the closing `})`
      // containing `includeSameConnectionSiblings`) carries `poolId`.
      const lines = content.split("\n");
      lines.forEach((line, idx) => {
        if (line.includes("includeSameConnectionSiblings")) {
          let start = idx;
          while (
            start > Math.max(0, idx - 20) &&
            !lines[start].includes("resolvePayerAffinityProfiles(") &&
            !lines[start].includes("resolvePayerAffinityProfilesForSet(")
          ) {
            start -= 1;
          }
          const windowText = lines.slice(start, Math.min(lines.length, idx + 4)).join("\n");
          if (!windowText.includes("poolId")) {
            callersMissingPoolId.push(`${rel}:${idx + 1}`);
          }
        }
      });
    }

    expect(callersMissingPoolId).toEqual([]);

    // Behavioural guard: both Default (explicit and omitted) and G1 hold strictly to their own pool.
    const store = makeRouterStore();
    for (const poolId of ["default", undefined] as const) {
      const expanded = resolvePayerAffinityProfilesForSet({
        store,
        profileIds: [A9],
        provider: "anthropic",
        modelId: MODEL_ID,
        includeSameConnectionSiblings: true,
        ...(poolId ? { poolId } : {}),
      });
      expect(expanded).toEqual([A9]);
      expect(
        resolveAuthProfileOrder({
          store,
          provider: "anthropic",
          modelId: MODEL_ID,
          ...(poolId ? { poolId } : {}),
          allowedProfiles: expanded,
          routableFor: "chat",
        }),
      ).toEqual([A9]);
    }
    const g1Expanded = resolvePayerAffinityProfilesForSet({
      store,
      profileIds: [G9],
      provider: "anthropic",
      modelId: MODEL_ID,
      includeSameConnectionSiblings: true,
      poolId: "g1",
    });
    expect(g1Expanded).toEqual([G9]);
    expect(
      resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        modelId: MODEL_ID,
        poolId: "g1",
        allowedProfiles: g1Expanded,
        routableFor: "chat",
      }),
    ).toEqual([G9]);
  });
});

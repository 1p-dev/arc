import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveHarnessBoundPool } from "../../gateway/harness-pool/pool-binding.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { poolsHandlers } from "../../gateway/server-methods/pools.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { applyProjectGraph, createProject, deleteProject, updateProject } from "../../projects/store.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { getApiKeyForModel } from "../model-auth.js";
import {
  emptyDefaultFailClosedPool,
  emptyFailClosedPool,
  resolveActivePoolForContext,
  UNREADABLE_ACTIVE_POOL_ID,
} from "./active-pool.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  observePoolFence,
  POOL_FENCE_SEEN_META_KEY,
  readPoolFenceSeenRecord,
  resetRoutingDbDegradedWarnForTests,
  ROUTING_DB_DEGRADED_WARN_INTERVAL_MS,
  ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
  warnRoutingDbDegraded,
} from "./pool-fence-seen.js";
import { readPoolMembershipMarker, reconcilePoolMembership } from "./pool-membership.js";
import {
  appendProfilesToDefaultPool,
  clearAgentPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  isPoolListFenced,
  listAccountPools,
  readAccountPool,
  seedDefaultAccountPoolFromLegacy,
  UNREADABLE_ACCOUNT_POOL_ID,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { _routerInternals, resolveRoute } from "./router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./store.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

describe("routing.poolFenceSeen flag and routing.db fail-closed policy (T-1207 / T-1204)", () => {
  let tempDir = "";
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "p1-pool-fence-seen-"));
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    setPlayerOneDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
    }
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    closePlayerOneDb();
    resetRoutingDbDegradedWarnForTests();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("sets the flag on named pool creation and clears it when the last named pool is deleted", () => {
    // Initially absent -> reads as not fenced (accepted first-boot edge).
    expect(readPoolFenceSeenRecord()).toEqual({ status: "absent" });
    expect(isPoolFenceSeen()).toBe(false);

    // Default-only install stays unfenced.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: false, why: "none" },
    });
    expect(isPoolFenceSeen()).toBe(false);

    // Creating a named pool sets fenced=true with why="named-pool".
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    const afterCreate = readPoolFenceSeenRecord();
    expect(afterCreate).toMatchObject({
      status: "present",
      record: { fenced: true, why: "named-pool" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    // Repeating observePoolFence without changes does not rewrite the row.
    const firstAt = afterCreate.status === "present" ? afterCreate.record.at : -1;
    const repeated = observePoolFence(firstAt + 60_000);
    expect(repeated?.at).toBe(firstAt);

    // Deleting the last named pool clears the flag back to fenced=false.
    expect(deleteAccountPool("g1")).toBe(true);
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: false, why: "none" },
    });
    expect(isPoolFenceSeen()).toBe(false);
  });

  it("sets and clears the flag on agent_pools bindings", () => {
    writeAgentPool("designer", "default");
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: true, why: "agent-binding" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    expect(clearAgentPool("designer")).toBe(true);
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: false, why: "none" },
    });
    expect(isPoolFenceSeen()).toBe(false);
  });

  it("sets the flag when a project defaultPoolId or allowedPools is saved via updateProject / createProject / applyProjectGraph", () => {
    const project = createProject({ name: "Client Project" });
    expect(isPoolFenceSeen()).toBe(false);

    // Saved directly via projects.* (`updateProject`), not pools.assignProject.
    updateProject(project.id, { defaultPoolId: "client-pool" });
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: true, why: "project-binding" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    // Clearing defaultPoolId clears the flag when nothing else is fenced.
    updateProject(project.id, { defaultPoolId: null });
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: false, why: "none" },
    });
    expect(isPoolFenceSeen()).toBe(false);

    // Setting allowedPools via applyProjectGraph also sets the flag.
    applyProjectGraph({
      projects: [
        {
          targetId: project.id,
          name: project.name,
          description: null,
          create: false,
          allowedPools: ["default", "studio"],
        },
      ],
      memberships: [],
    });
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: true, why: "project-binding" },
    });

    // Deleting the last project holding a non-default binding clears the flag.
    deleteProject(project.id);
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: false, why: "none" },
    });
  });

  it("reads an unreadable 1p.db (or malformed flag row) as fenced and fails closed", () => {
    const unwritable1pDir = mkdtempSync(path.join(tempDir, "unwritable-1p-db-"));
    setPlayerOneDbPathForTests(unwritable1pDir);
    expect(readPoolFenceSeenRecord()).toEqual({ status: "unreadable" });
    expect(isPoolFenceSeen()).toBe(true);

    const resolved = resolveActivePoolForContext({ agentId: "main" });
    expect(resolved.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(resolved.storeUnavailableFenced).toBe(true);
    expect(resolved.pool?.accountOrder).toEqual([]);

    // Restore readable 1p.db and verify a malformed JSON row also reads as fenced.
    setPlayerOneDbPathForTests(null);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(POOL_FENCE_SEEN_META_KEY, "{not-valid-json");
    expect(readPoolFenceSeenRecord()).toEqual({ status: "unreadable" });
    expect(isPoolFenceSeen()).toBe(true);
  });

  it("never clears the flag when routing.db is unreadable, and gates isPoolListFenced, evaluateAvailability, and fallbackDefaultPool", () => {
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    reconcilePoolMembership({ candidates: [{ id: "anthropic:acct-a" }] });
    expect(isPoolFenceSeen()).toBe(true);

    const unwritableRoutingDir = mkdtempSync(path.join(tempDir, "unwritable-routing-db-"));
    setRoutingDbPathForTests(unwritableRoutingDir);

    // Calling observePoolFence while routing.db is unavailable must NOT clear fenced=true.
    expect(observePoolFence()).toBeUndefined();
    expect(isPoolFenceSeen()).toBe(true);

    // isPoolListFenced consults the flag when routing.db is unavailable.
    expect(isPoolListFenced(undefined)).toBe(true);
    expect(isPoolListFenced(DEFAULT_ACCOUNT_POOL_ID)).toBe(true);

    // evaluateAvailability treats unavailable routing.db on a fenced install as empty Default list.
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-a" },
      },
    };
    const verdict = evaluateAvailability(
      { modelRef: { provider: "anthropic", model: "claude-sonnet-4-6" }, kind: "chat", caller: "automatic" },
      { store, providers: [{ id: "anthropic", enabled: true }], isExtensionInstalled: () => true },
    );
    expect(verdict.automatic).toBe(false);
    expect(verdict.pickable).toBe(false);
    expect(verdict.readyProfiles).toEqual([]);
    expect(verdict.explanation.toLowerCase()).not.toContain("__unreadable__");

    // harness-pool fallbackDefaultPool returns empty list when routing.db is unavailable and fenced.
    const bound = resolveHarnessBoundPool(
      { harness: "claude", store, migrate: false },
      { readRecord: () => ({ accounts: [], poolId: DEFAULT_ACCOUNT_POOL_ID }) },
    );
    expect(bound.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(bound.pool.accountOrder).toEqual([]);

    // Rate-limit check on warnRoutingDbDegraded (once per 10 minutes).
    const t0 = 1_700_000_000_000;
    expect(warnRoutingDbDegraded(t0)).toBe(true);
    expect(warnRoutingDbDegraded(t0 + 1_000)).toBe(false);
    expect(warnRoutingDbDegraded(t0 + ROUTING_DB_DEGRADED_WARN_INTERVAL_MS)).toBe(true);
  });

  it("never surfaces __unreadable__ in any refusal reason, pool name, or operator-facing message", async () => {
    const surfaces: string[] = [];

    // 1. active-pool emptyFailClosedPool & emptyDefaultFailClosedPool names.
    const unreadablePool = emptyFailClosedPool(UNREADABLE_ACTIVE_POOL_ID);
    surfaces.push(unreadablePool.name);
    const emptyDefault = emptyDefaultFailClosedPool();
    surfaces.push(emptyDefault.name);

    // 2. Every branch of router.ts formatPoolRefusalReason.
    for (const resolved of [
      { poolId: UNREADABLE_ACTIVE_POOL_ID, pool: unreadablePool, source: "agent" as const, exists: false },
      { poolId: UNREADABLE_ACTIVE_POOL_ID, pool: unreadablePool, source: "project" as const, exists: false },
      { poolId: UNREADABLE_ACTIVE_POOL_ID, pool: unreadablePool, source: "session_explicit" as const, exists: false },
      {
        poolId: UNREADABLE_ACTIVE_POOL_ID,
        pool: { ...unreadablePool, disabledKinds: { chat: true as const } },
        source: "session_explicit" as const,
        exists: false,
      },
      {
        poolId: "deleted-pool",
        pool: emptyFailClosedPool("deleted-pool"),
        source: "session_explicit" as const,
        exists: false,
      },
    ]) {
      const reason = _routerInternals.formatPoolRefusalReason(resolved);
      if (reason) {
        surfaces.push(reason);
      }
    }

    // 3. resolveRoute refusals under fenced unavailable routing.db and explicit named pool (real auth-profiles.json on disk).
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-a" },
      },
    };
    const authDir = mkdtempSync(path.join(tempDir, "auth-grep-"));
    writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store));
    process.env.PLAYER_ONE_AGENT_DIR = authDir;
    clearRuntimeAuthProfileStoreSnapshots();

    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    const unwritableRoutingDir = mkdtempSync(path.join(tempDir, "unwritable-grep-"));
    setRoutingDbPathForTests(unwritableRoutingDir);

    const cfg = {
      models: { providers: { anthropic: { models: [{ id: "claude-sonnet-4-6" }] } } },
    } as unknown as PlayerOneConfig;

    for (const context of [
      { agentId: "main", sessionId: "agent:main:web:grep-1" },
      { agentId: "main", sessionId: "agent:main:web:grep-2", poolId: DEFAULT_ACCOUNT_POOL_ID },
      {
        agentId: "main",
        sessionId: "agent:main:web:grep-3",
        poolId: "g1",
        sessionPoolAssignedBy: "operator" as const,
      },
      {
        agentId: "main",
        sessionId: "agent:main:web:grep-4",
        poolId: UNREADABLE_ACTIVE_POOL_ID,
        sessionPoolAssignedBy: "operator" as const,
      },
    ]) {
      const route = resolveRoute({ cfg, context });
      expect(route.poolId, context.sessionId).toBe(context.poolId ?? DEFAULT_ACCOUNT_POOL_ID);
      expect(route.source).toBe("none");
      if (route.source === "none") {
        surfaces.push(route.reason);
        if (route.poolName) {
          surfaces.push(route.poolName);
        }
      }
    }

    // 4. model-auth refusals (UNREADABLE_ACCOUNT_POOL_ID, fenced Default, and explicit profileId with no poolId).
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
    for (const opts of [
      { poolId: UNREADABLE_ACCOUNT_POOL_ID, routableFor: "chat" as const },
      { poolId: DEFAULT_ACCOUNT_POOL_ID, routableFor: "chat" as const },
      { profileId: "anthropic:acct-a" },
    ]) {
      try {
        await getApiKeyForModel({ model: model as never, store, ...opts });
      } catch (err) {
        surfaces.push(err instanceof Error ? err.message : String(err));
      }
    }

    // 5. evaluateAvailability explanation when handed UNREADABLE_ACCOUNT_POOL_ID.
    const unreadableVerdict = evaluateAvailability(
      {
        modelRef: { provider: "anthropic", model: "claude-sonnet-4-6" },
        kind: "chat",
        caller: "automatic",
        poolId: UNREADABLE_ACCOUNT_POOL_ID,
      },
      { store, providers: [{ id: "anthropic", enabled: true }], isExtensionInstalled: () => true },
    );
    surfaces.push(unreadableVerdict.explanation);

    // 6. The constant refusal text itself.
    surfaces.push(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);

    expect(surfaces.length).toBeGreaterThanOrEqual(9);
    for (const text of surfaces) {
      expect(text.toLowerCase()).not.toContain("__unreadable__");
    }
  });

  it("keeps failing closed when routing.db is deleted and recreated empty while fenced (no flag clear, no seed, no placement, keyless still serves, throttled warning)", async () => {
    const dbPath = path.join(tempDir, "routing.db");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-a" },
        "anthropic:g1": { type: "api_key", provider: "anthropic", key: "test-g1" },
      },
    };
    const authDir = mkdtempSync(path.join(tempDir, "auth-delete-recreate-"));
    writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store));
    process.env.PLAYER_ONE_AGENT_DIR = authDir;
    clearRuntimeAuthProfileStoreSnapshots();

    // Seed a fenced install with Default + G1 and a finished D-1207 seed marker.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    reconcilePoolMembership({
      candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }],
    });
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: true, why: "named-pool" },
    });

    // Capture logged warnings while deleting routing.db (plus WAL/SHM) and reopening at the same path.
    const loggedLines: string[] = [];
    resetLogger();
    setLoggerOverride({ level: "warn" });
    const unsubscribeLog = registerLogTransport((logObj) => {
      loggedLines.push(JSON.stringify(logObj));
    });
    try {
      closeRoutingStore();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      setRoutingDbPathForTests(dbPath);

      // Recompute must NOT clear the flag.
      observePoolFence();
      expect(isPoolFenceSeen()).toBe(true);
      expect(readPoolFenceSeenRecord()).toMatchObject({
        status: "present",
        record: { fenced: true, why: "named-pool" },
      });
      expect(isRoutingStoreAvailable()).toBe(false);

      // D-1207 seed and new-account placement must NOT run into a new Default Pool.
      expect(
        reconcilePoolMembership({
          candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }, { id: "anthropic:brand-new" }],
        }),
      ).toEqual({ seeded: false, placed: [] });
      expect(readPoolMembershipMarker()).toBeUndefined();
      expect(listAccountPools()).toEqual([]);
      expect(seedDefaultAccountPoolFromLegacy({ allProfileIds: ["anthropic:acct-a", "anthropic:g1"] })).toEqual({
        seeded: false,
        pool: undefined,
      });
      expect(appendProfilesToDefaultPool(["anthropic:brand-new"])).toEqual({ changed: false, pool: undefined });

      // Stored accounts are refused with the plain text, while a keyless provider still serves.
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([]);
      const storedOnlyCfg = {
        models: { providers: { anthropic: { models: [{ id: "claude-sonnet-4-6" }] } } },
      } as unknown as PlayerOneConfig;
      const refusedRoute = resolveRoute({
        cfg: storedOnlyCfg,
        context: { agentId: "main", sessionId: "agent:main:web:deleted-db-refused" },
      });
      expect(refusedRoute.source).toBe("none");
      if (refusedRoute.source === "none") {
        expect(refusedRoute.poolRefused).toBe(true);
        expect(refusedRoute.reason).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      }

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
      await expect(getApiKeyForModel({ model: anthropicModel as never, store, routableFor: "chat" })).rejects.toThrow(
        ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
      );

      const keylessAndStoredCfg = {
        models: {
          providers: {
            anthropic: { models: [{ id: "claude-sonnet-4-6" }] },
            ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "llama3.2" }] },
          },
        },
      } as unknown as PlayerOneConfig;
      const keylessRoute = resolveRoute({
        cfg: keylessAndStoredCfg,
        context: { agentId: "main", sessionId: "agent:main:web:deleted-db-keyless" },
      });
      expect(keylessRoute.source).not.toBe("none");
      expect(keylessRoute.primary).toMatchObject({ provider: "ollama", model: "llama3.2" });

      // Plain lost-pools warning is logged once per throttle window, without internal markers.
      const lostWarnings = loggedLines.filter((line) => line.includes("Account pools were lost"));
      expect(lostWarnings.length).toBe(1);
      expect(lostWarnings[0]?.toLowerCase()).not.toContain("__unreadable__");

      // Survives a second restart (reopening the now-existing empty file) and non-operator writes.
      closeRoutingStore();
      setRoutingDbPathForTests(dbPath);
      const proj = createProject({ name: "Agent Write Project" });
      updateProject(proj.id, { description: "non-operator update" });
      expect(isPoolFenceSeen()).toBe(true);
      expect(isRoutingStoreAvailable()).toBe(false);
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([]);
    } finally {
      unsubscribeLog();
      setLoggerOverride(null);
      resetLogger();
    }
  });

  it("clears the recreated-empty lost-pools state only after an operator pools write (pools.create / pools.update)", async () => {
    const dbPath = path.join(tempDir, "routing.db");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-a" },
        "anthropic:g1": { type: "api_key", provider: "anthropic", key: "test-g1" },
      },
    };
    const authDir = mkdtempSync(path.join(tempDir, "auth-operator-recover-"));
    writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store));
    process.env.PLAYER_ONE_AGENT_DIR = authDir;
    clearRuntimeAuthProfileStoreSnapshots();

    const invokePools = async (method: keyof typeof poolsHandlers, params: Record<string, unknown>) => {
      let ok = false;
      let payload: Record<string, unknown> | undefined;
      await poolsHandlers[method]?.({
        params,
        respond: (resOk, resPayload) => {
          ok = resOk;
          payload = resPayload as Record<string, unknown> | undefined;
        },
        client: {
          connect: {
            role: "operator",
            scopes: [ADMIN_SCOPE],
            client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
          },
        } as unknown as GatewayClient,
        req: { type: "req", id: "req-1", method },
        isWebchatConnect: () => false,
        context: {} as never,
      });
      return { ok, payload };
    };

    // Start from a fenced install, then delete and reopen routing.db empty.
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    closeRoutingStore();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    setRoutingDbPathForTests(dbPath);

    // Lost-pools state holds before any operator pools write.
    expect(isRoutingStoreAvailable()).toBe(false);
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([]);

    // Operator pools.create sets G1 without legacy-seeding G1 into Default, and ends the lost state.
    const created = await invokePools("pools.create", {
      name: "G1",
      accountOrder: ["anthropic:g1"],
    });
    expect(created.ok).toBe(true);
    expect(isRoutingStoreAvailable()).toBe(true);
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: true, why: "named-pool" },
    });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1"]);
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", poolId: "g1", routableFor: "chat" })).toEqual([
      "anthropic:g1",
    ]);

    // Delete routing.db a second time while fenced, then recover by saving Default via pools.update.
    closeRoutingStore();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    setRoutingDbPathForTests(dbPath);
    expect(isRoutingStoreAvailable()).toBe(false);

    const updatedDefault = await invokePools("pools.update", {
      id: DEFAULT_ACCOUNT_POOL_ID,
      accountOrder: ["anthropic:acct-a"],
    });
    expect(updatedDefault.ok).toBe(true);
    expect(isRoutingStoreAvailable()).toBe(true);
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: false, why: "none" },
    });
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([
      "anthropic:acct-a",
    ]);
  });

  it("keeps unplaced pre-loss accounts (G1) out of Default after operator saves Default and reconcile runs, while placing newly connected accounts (P2-A)", async () => {
    const dbPath = path.join(tempDir, "routing.db");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "test-a" },
        "anthropic:g1": { type: "api_key", provider: "anthropic", key: "test-g1" },
      },
    };
    const authDir = mkdtempSync(path.join(tempDir, "auth-recovery-holdout-"));
    writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store));
    process.env.PLAYER_ONE_AGENT_DIR = authDir;
    clearRuntimeAuthProfileStoreSnapshots();

    const invokePools = async (method: keyof typeof poolsHandlers, params: Record<string, unknown>) => {
      let ok = false;
      let payload: Record<string, unknown> | undefined;
      await poolsHandlers[method]?.({
        params,
        respond: (resOk, resPayload) => {
          ok = resOk;
          payload = resPayload as Record<string, unknown> | undefined;
        },
        client: {
          connect: {
            role: "operator",
            scopes: [ADMIN_SCOPE],
            client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
          },
        } as unknown as GatewayClient,
        req: { type: "req", id: "req-1", method },
        isWebchatConnect: () => false,
        context: {} as never,
      });
      return { ok, payload };
    };

    // Start from a fenced install with Default (acct-a) and G1 (g1), then delete routing.db.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    closeRoutingStore();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    setRoutingDbPathForTests(dbPath);
    expect(isRoutingStoreAvailable()).toBe(false);

    // Operator saves Default with ONLY acct-a (leaving G1 unplaced for now).
    const updatedDefault = await invokePools("pools.update", {
      id: DEFAULT_ACCOUNT_POOL_ID,
      accountOrder: ["anthropic:acct-a"],
    });
    expect(updatedDefault.ok).toBe(true);
    expect(isRoutingStoreAvailable()).toBe(true);
    expect(readPoolMembershipMarker()).toBeDefined();

    // Reconcile runs (next account write or restart): G1 must stay out of Default and unroutable.
    expect(
      reconcilePoolMembership({
        candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }],
      }),
    ).toEqual({ seeded: false, placed: [] });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:acct-a"]);
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([
      "anthropic:acct-a",
    ]);

    // A brand-new account connected AFTER recovery still joins Default normally, while G1 stays held out.
    expect(
      reconcilePoolMembership({
        candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }, { id: "anthropic:new-after-recovery" }],
      }),
    ).toEqual({
      seeded: false,
      placed: [{ id: "anthropic:new-after-recovery", poolId: DEFAULT_ACCOUNT_POOL_ID }],
    });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([
      "anthropic:acct-a",
      "anthropic:new-after-recovery",
    ]);

    // Once the operator explicitly creates G1 with anthropic:g1, it routes in G1 and stays out of Default.
    const createdG1 = await invokePools("pools.create", {
      name: "G1",
      accountOrder: ["anthropic:g1"],
    });
    expect(createdG1.ok).toBe(true);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).not.toContain("anthropic:g1");
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", poolId: "g1", routableFor: "chat" })).toEqual([
      "anthropic:g1",
    ]);
  });

  it("does not defeat the recreated-empty lock after a transient 1p.db read failure (P3-B)", () => {
    const dbPath = path.join(tempDir, "routing.db");
    const real1pDbPath = path.join(tempDir, "real-1p.db");
    const corrupt1pDbPath = path.join(tempDir, "corrupt-1p.db");
    writeFileSync(corrupt1pDbPath, "not a sqlite db");

    // Persist fenced: true in a real on-disk 1p.db.
    setPlayerOneDbPathForTests(real1pDbPath);
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    // Delete routing.db and reopen empty while 1p.db is transiently unreadable.
    closeRoutingStore();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    setRoutingDbPathForTests(dbPath);
    setPlayerOneDbPathForTests(corrupt1pDbPath);

    // First check during transient 1p.db failure fails closed without marking the generation clean.
    expect(isRoutingStoreAvailable()).toBe(false);

    // Once 1p.db recovers on the same routing.db generation, observePoolFence must NOT clear the flag.
    setPlayerOneDbPathForTests(real1pDbPath);
    observePoolFence();
    expect(isPoolFenceSeen()).toBe(true);
    expect(isRoutingStoreAvailable()).toBe(false);
    expect(readPoolFenceSeenRecord()).toMatchObject({
      status: "present",
      record: { fenced: true, why: "named-pool", lost: true },
    });
  });
});

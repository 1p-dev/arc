import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  readAccountPool,
  writeAccountPool,
} from "../../agents/routing/pools-store.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  readHarnessPoolValueStrict,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { createAccountWalk } from "../protocol-proxy-account-walk.js";
import { readHarnessPoolRecord, readHarnessPoolRecordStrict, writeHarnessPoolRecord } from "./list-store.js";
import {
  isSessionStaleOnMachine,
  recordMachineQuotaExhausted,
  recordMachineQuotaRenewed,
  resetMachineFreshnessForTests,
} from "./machine-sessions.js";
import { resolveHarnessBoundPool, writeHarnessBinding } from "./pool-binding.js";
import { openHarnessPool } from "./pool.js";
import { servedFromHarnessList } from "./translated.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

describe("Mode 1 harness pool binding & legacy harnessPool:<name> migration", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:sub-1": {
        type: "oauth",
        provider: "anthropic",
        access: "a1",
        refresh: "r1",
        expires: Date.now() + 3_600_000,
      },
      "anthropic:api-1": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-test",
      },
    },
  };

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "p3-1-harness-binding-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    resetMachineFreshnessForTests();
  });

  afterEach(() => {
    closeRoutingStore();
    resetMachineFreshnessForTests();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("migrates unmodified legacy harnessPool:<name> directly to Default Pool", () => {
    const first = resolveHarnessBoundPool({ harness: "claude", store });
    expect(first.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(first.poolName).toBe("Default Pool");
    expect(first.migrated).toBe(true);
    expect(readHarnessPoolRecord("claude")?.poolId).toBe("default");

    // Second read is idempotent.
    const second = resolveHarnessBoundPool({ harness: "claude", store });
    expect(second.poolId).toBe("default");
    expect(second.migrated).toBe(false);
  });

  it("migrates customized legacy harnessPool:<name> into an auto-created named pool (e.g. Claude Code Pool)", () => {
    writeHarnessPoolRecord("claude", {
      accounts: [
        { profileId: "anthropic:sub-1" },
        {
          profileId: "anthropic:api-1",
          yes: { at: 1_700_000_000_000, via: "page", phrase: "pay_per_use" },
        },
      ],
      reporting: "off",
    });

    const migrated = resolveHarnessBoundPool(
      { harness: "claude", store },
      { familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []) },
    );
    expect(migrated.migrated).toBe(true);
    expect(migrated.poolId).toBe("claude-code-pool");
    expect(migrated.poolName).toBe("Claude Code Pool");
    expect(migrated.pool.accountOrder).toEqual(["anthropic:sub-1"]);
    expect(readAccountPool("claude-code-pool")).toBeDefined();
    expect(readHarnessPoolRecord("claude")).toMatchObject({
      poolId: "claude-code-pool",
      reporting: "off",
    });

    // Idempotent: second read does not create a duplicate pool.
    const countBefore = listAccountPools().length;
    const second = resolveHarnessBoundPool({ harness: "claude", store });
    expect(second.poolId).toBe("claude-code-pool");
    expect(second.migrated).toBe(false);
    expect(listAccountPools().length).toBe(countBefore);
  });

  it("keeps a set quota hold and default machine when it migrates a record, to Default or to a named pool", () => {
    writeHarnessPoolRecord("claude", { accounts: [], quotaHoldPercent: 0, defaultMachineId: "node-pc" });
    expect(resolveHarnessBoundPool({ harness: "claude", store }).migrated).toBe(true);
    expect(readHarnessPoolRecord("claude")).toMatchObject({
      poolId: "default",
      quotaHoldPercent: 0,
      defaultMachineId: "node-pc",
    });

    writeHarnessPoolRecord("codex", { accounts: [], out: ["anthropic:sub-1"], quotaHoldPercent: 7 });
    expect(resolveHarnessBoundPool({ harness: "codex", store }).migrated).toBe(true);
    expect(readHarnessPoolRecord("codex")?.quotaHoldPercent).toBe(7);
  });

  it("never copies another pool's sign-in into the pool a migration makes, nor calls a clean list customized (D-1214)", () => {
    const signIn = (access: string) => ({
      type: "oauth" as const,
      provider: "anthropic",
      access,
      refresh: "r",
      expires: Date.now() + 3_600_000,
    });
    const shared: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:sub-1": signIn("a1"), "anthropic:g1": signIn("g1") },
    };
    const family = { familyHarnessesOf: (p: string) => (p === "anthropic" ? ["claude"] : []) };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:sub-1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });

    // A clean list (1p's sign-in alone) stays on Default: G1's sign-in would have joined it, and no longer does.
    writeHarnessPoolRecord("claude", { accounts: [{ profileId: "anthropic:sub-1" }] });
    expect(resolveHarnessBoundPool({ harness: "claude", store: shared }, family).poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);

    // A customized list that stored G1's sign-in: the pool it becomes holds only this side's accounts.
    writeHarnessPoolRecord("codex", {
      accounts: [{ profileId: "anthropic:g1" }, { profileId: "anthropic:sub-1" }],
      out: ["anthropic:gone"],
    });
    const migrated = resolveHarnessBoundPool(
      { harness: "codex", store: shared },
      { familyHarnessesOf: (p) => (p === "anthropic" ? ["codex"] : []) },
    );
    expect(migrated.migrated).toBe(true);
    expect(migrated.pool.accountOrder).toEqual(["anthropic:sub-1"]);
    expect(readAccountPool(migrated.poolId)?.accountOrder).toEqual(["anthropic:sub-1"]);
  });

  it("persists poolId, routingProfile, and Mode 2 quotaHoldPercent via writeHarnessBinding while leaving any stored defaultMachineId untouched", () => {
    writeHarnessBinding("codex", { poolId: "default", routingProfile: "codex-fast" });
    expect(readHarnessPoolRecord("codex")).toMatchObject({
      poolId: "default",
      routingProfile: "codex-fast",
    });

    writeHarnessPoolRecord("antigravity", { accounts: [], defaultMachineId: "stored-workstation" });
    writeHarnessBinding("antigravity", {
      quotaHoldPercent: 5,
      defaultMachineId: "new-workstation",
    } as Record<string, unknown>);
    expect(readHarnessPoolRecord("antigravity")).toMatchObject({
      quotaHoldPercent: 5,
      defaultMachineId: "stored-workstation",
    });
  });

  it("fails closed on a deleted/missing non-default bound pool and never falls open to Default Pool or env keys (P1-3)", async () => {
    writeHarnessPoolRecord("claude", {
      accounts: [],
      poolId: "deleted-client-pool",
    });

    const resolved = resolveHarnessBoundPool({ harness: "claude", store, migrate: false });
    expect(resolved.poolId).toBe("deleted-client-pool");
    expect(resolved.pool.isDefault).toBe(false);
    expect(resolved.pool.accountOrder).toEqual([]);

    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-env-should-not-leak"; // secret-scan-ok: unit test fixture
    try {
      const walk = createAccountWalk({
        provider: "anthropic",
        model: { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
        modelId: "claude-sonnet-4-6",
        store,
        poolId: "deleted-client-pool",
      });
      const attempt = await walk.next();
      expect(attempt).toBeUndefined();
    } finally {
      if (prevKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = prevKey;
      }
    }
  });

  it("sources membership and try order from a valid named pool with independent consent and agent-use filters (Astra P2)", () => {
    const richStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:sub-a": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "ra",
          expires: Date.now() + 3_600_000,
        },
        "anthropic:sub-b": {
          type: "oauth",
          provider: "anthropic",
          access: "b",
          refresh: "rb",
          expires: Date.now() + 3_600_000,
        },
        "anthropic:api-consented": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-consented", // secret-scan-ok: unit test fixture
        },
        "anthropic:api-unconsented": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-unconsented", // secret-scan-ok: unit test fixture
        },
      },
      accountPlace: {
        "anthropic:api-consented": "routable",
        "anthropic:api-unconsented": "not_routable",
      },
      agentUse: {
        "anthropic:sub-b": { allowed: false, by: "operator", at: "2026-12-04T10:00:00.000Z" },
      },
    };
    // Legacy harness list intentionally omits `anthropic:sub-b` and `anthropic:api-consented` and puts `sub-a` first.
    writeHarnessPoolRecord("claude", {
      accounts: [{ profileId: "anthropic:sub-a" }],
      out: ["anthropic:sub-b"],
      poolId: "studio",
    });
    // Named pool `studio` puts `sub-b` first, then `api-consented`, then `api-unconsented`, then `sub-a`.
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:sub-b", "anthropic:api-consented", "anthropic:api-unconsented", "anthropic:sub-a"],
      strategy: { kind: "inherit" },
    });

    const caller = { keyId: "ak_studio_1", sessionKey: "agent:coder:acp:studio-1", harness: "claude" };
    // Person's own chat: agent-use switch does not exclude `sub-b`, while unconsented billable key IS excluded.
    const ownChatPool = openHarnessPool({
      apiKeyId: caller.keyId,
      provider: "anthropic",
      caller,
      store: () => richStore,
      personsOwnChat: true,
    });
    expect(ownChatPool.walkOptions.poolId).toBe("studio");
    expect(ownChatPool.walkOptions.listed).toEqual(["anthropic:sub-b", "anthropic:api-consented", "anthropic:sub-a"]);

    // Agent turn: `sub-b` is excluded by the agent-use switch, unconsented key by billing consent; order is preserved.
    const agentTurnPool = openHarnessPool({
      apiKeyId: "ak_studio_2",
      provider: "anthropic",
      caller: { ...caller, keyId: "ak_studio_2", sessionKey: "agent:coder:acp:studio-2" },
      store: () => richStore,
      personsOwnChat: false,
    });
    expect(agentTurnPool.walkOptions.listed).toEqual(["anthropic:api-consented", "anthropic:sub-a"]);

    // Reordering the named pool immediately reorders `listed`.
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:sub-a", "anthropic:api-consented"],
      strategy: { kind: "inherit" },
    });
    const reorderedPool = openHarnessPool({
      apiKeyId: "ak_studio_3",
      provider: "anthropic",
      caller: { ...caller, keyId: "ak_studio_3", sessionKey: "agent:coder:acp:studio-3" },
      store: () => richStore,
      personsOwnChat: false,
    });
    expect(reorderedPool.walkOptions.listed).toEqual(["anthropic:sub-a", "anthropic:api-consented"]);
  });

  it("honors named-pool order directly in createAccountWalk when listed is omitted (Astra P2)", async () => {
    const walkStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:first": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-first", // secret-scan-ok: unit test fixture
        },
        "anthropic:second": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-second", // secret-scan-ok: unit test fixture
        },
      },
      accountPlace: {
        "anthropic:first": "routable",
        "anthropic:second": "routable",
      },
      // Store order puts `first` before `second`, while named pool puts `second` before `first`.
      order: { anthropic: ["anthropic:first", "anthropic:second"] },
    };
    writeAccountPool({
      id: "ordered-pool",
      name: "Ordered Pool",
      isDefault: false,
      accountOrder: ["anthropic:second", "anthropic:first"],
      strategy: { kind: "inherit" },
    });

    const walk = createAccountWalk({
      provider: "anthropic",
      model: { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
      modelId: "claude-sonnet-4-6",
      store: walkStore,
      poolId: "ordered-pool",
    });
    const firstAttempt = await walk.next();
    const secondAttempt = await walk.next();
    expect([firstAttempt?.profileId, secondAttempt?.profileId]).toEqual(["anthropic:second", "anthropic:first"]);
  });

  it("fails closed on real corrupt/unreadable routing.db and malformed rows without falling open to family-plan defaults (Astra P1)", async () => {
    const familyStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:sub-1": {
          type: "oauth",
          provider: "anthropic",
          access: "a1",
          refresh: "r1",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    const caller = { keyId: "ak_real_store", sessionKey: "agent:coder:acp:real-store", harness: "claude" };
    const resolvedTarget = {
      id: "anthropic/claude-sonnet-4-6",
      model: {
        provider: "anthropic",
        id: "claude-sonnet-4-6",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      } as Model<"anthropic-messages">,
      apiKey: "resolved-sub-1", // secret-scan-ok: unit test fixture
      profileId: "anthropic:sub-1",
      stream: vi.fn() as never,
    };

    // 1. Corrupt / non-SQLite routing.db file: open() returns null -> status="unavailable" -> fail closed.
    const corruptDb = join(stateDir, "corrupt-routing.db");
    writeFileSync(corruptDb, "this is not a valid sqlite database file", "utf8");
    setRoutingDbPathForTests(corruptDb);
    try {
      expect(readHarnessPoolValueStrict("claude")).toMatchObject({ status: "unavailable" });
      expect(readHarnessPoolRecordStrict("claude")).toMatchObject({ status: "unavailable" });

      const corruptPool = openHarnessPool({
        apiKeyId: caller.keyId,
        provider: "anthropic",
        caller,
        store: () => familyStore,
        personsOwnChat: true,
      });
      expect(corruptPool.walkOptions.listed).toEqual([]);
      expect(corruptPool.walkOptions.poolId).toBe("__unreadable__");
      await expect(
        servedFromHarnessList({
          resolved: resolvedTarget,
          apiKeyId: caller.keyId,
          pool: corruptPool,
        }),
      ).rejects.toMatchObject({ status: 503 });

      // 2. Healthy SQLite DB with a malformed JSON row -> status="malformed" -> fail closed.
      const malformedDb = join(stateDir, "malformed-routing.db");
      setRoutingDbPathForTests(malformedDb);
      const handle = openRoutingStoreHandle();
      if (!handle) {
        throw new Error("expected healthy temp routing.db handle");
      }
      handle.db
        .prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
        .run("harnessPool:claude", "{broken-json");
      expect(readHarnessPoolValueStrict("claude")).toMatchObject({ status: "malformed" });
      expect(readHarnessPoolRecordStrict("claude")).toMatchObject({ status: "malformed" });
      const malformedPool = openHarnessPool({
        apiKeyId: "ak_malformed",
        provider: "anthropic",
        caller: { ...caller, keyId: "ak_malformed", sessionKey: "agent:coder:acp:malformed" },
        store: () => familyStore,
        personsOwnChat: true,
      });
      expect(malformedPool.walkOptions.listed).toEqual([]);
      expect(malformedPool.walkOptions.poolId).toBe("__unreadable__");
      await expect(
        servedFromHarnessList({
          resolved: resolvedTarget,
          apiKeyId: "ak_malformed",
          pool: malformedPool,
        }),
      ).rejects.toMatchObject({ status: 503 });

      // 3. Healthy SQLite DB with a non-object JSON value (array) -> record status="malformed" -> fail closed.
      handle.db
        .prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
        .run("harnessPool:claude", "[]");
      expect(readHarnessPoolRecordStrict("claude")).toMatchObject({ status: "malformed" });
      const arrayPool = openHarnessPool({
        apiKeyId: "ak_array",
        provider: "anthropic",
        caller: { ...caller, keyId: "ak_array", sessionKey: "agent:coder:acp:array" },
        store: () => familyStore,
        personsOwnChat: true,
      });
      expect(arrayPool.walkOptions.listed).toEqual([]);
      expect(arrayPool.walkOptions.poolId).toBe("__unreadable__");

      // 3b. Present non-string or blank poolId (123, "", null) -> status="malformed" -> fail closed and never auto-migrated (Fable P2).
      for (const badJson of [
        '{"accounts":[],"poolId":123}',
        '{"accounts":[],"poolId":""}',
        '{"accounts":[],"poolId":null}',
      ]) {
        handle.db
          .prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
          .run("harnessPool:claude", badJson);
        expect(readHarnessPoolRecordStrict("claude")).toMatchObject({ status: "malformed" });

        // resolveHarnessBoundPool with migration ON must NOT overwrite the malformed row to Default Pool.
        const resolvedBad = resolveHarnessBoundPool({ harness: "claude", store: familyStore });
        expect(resolvedBad.poolId).toBe("__unreadable__");
        expect(resolvedBad.migrated).toBe(false);
        expect(resolvedBad.pool.accountOrder).toEqual([]);
        const rowStillIntact = handle.db
          .prepare("SELECT value_json FROM routing_settings WHERE key = ?")
          .get("harnessPool:claude") as { value_json: string } | undefined;
        expect(rowStillIntact?.value_json).toBe(badJson);

        const badPool = openHarnessPool({
          apiKeyId: `ak_bad_${badJson.length}`,
          provider: "anthropic",
          caller: { ...caller, keyId: `ak_bad_${badJson.length}`, sessionKey: `agent:coder:acp:bad-${badJson.length}` },
          store: () => familyStore,
          personsOwnChat: true,
        });
        expect(badPool.walkOptions.listed).toEqual([]);
        expect(badPool.walkOptions.poolId).toBe("__unreadable__");
        await expect(
          servedFromHarnessList({
            resolved: resolvedTarget,
            apiKeyId: `ak_bad_${badJson.length}`,
            pool: badPool,
          }),
        ).rejects.toMatchObject({ status: 503 });
      }

      // 4. Healthy SQLite DB with confirmed absent row -> status="absent" -> legacy family-plan default applies.
      handle.db.prepare("DELETE FROM routing_settings WHERE key = ?").run("harnessPool:claude");
      expect(readHarnessPoolValueStrict("claude")).toEqual({ status: "absent" });
      expect(readHarnessPoolRecordStrict("claude")).toEqual({ status: "absent" });
      const absentPool = openHarnessPool({
        apiKeyId: "ak_absent",
        provider: "anthropic",
        caller: { ...caller, keyId: "ak_absent", sessionKey: "agent:coder:acp:absent" },
        store: () => familyStore,
        personsOwnChat: true,
      });
      expect(absentPool.walkOptions.listed).toEqual(["anthropic:sub-1"]);
      expect(absentPool.walkOptions.poolId).toBeUndefined();
    } finally {
      setRoutingDbPathForTests(null);
      closeRoutingStore();
    }
  });

  it("intersects pinnedAccountsOfKey in both bound-pool and legacy-list branches", () => {
    const pinStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:sub-1": {
          type: "oauth",
          provider: "anthropic",
          access: "a1",
          refresh: "r1",
          expires: Date.now() + 3_600_000,
        },
        "anthropic:via:openrouter:work": {
          type: "oauth",
          provider: "anthropic",
          access: "a2",
          refresh: "r2",
          expires: Date.now() + 3_600_000,
        },
      },
      accountPlace: {
        "anthropic:sub-1": "routable",
        "anthropic:via:openrouter:work": "routable",
      },
    };
    const keyId = "ak_pinned_intersection";
    const sessionKey = "agent:coder:acp:pinned-intersection";
    holdHarnessSessionKey({
      keyId,
      sessionKey,
      harness: "claude",
      access: {
        token: "tok",
        endpoints: {},
        models: {
          provider: "anthropic",
          main: "claude-sonnet-4-6",
          served: [],
          profilePins: { anthropic: ["anthropic:via:openrouter:work"] },
        },
      },
    });
    try {
      // 1. Bound pool branch: both accounts are in the bound pool, pin narrows to the @<viaProfileId>.
      writeAccountPool({
        id: "pool-pin",
        name: "Pin Pool",
        isDefault: false,
        accountOrder: ["anthropic:sub-1", "anthropic:via:openrouter:work"],
        strategy: { kind: "inherit" },
      });
      writeHarnessPoolRecord("claude", { accounts: [], poolId: "pool-pin" });
      const boundPool = openHarnessPool({
        apiKeyId: keyId,
        provider: "anthropic",
        caller: { keyId, sessionKey, harness: "claude" },
        store: () => pinStore,
        personsOwnChat: true,
      });
      expect(boundPool.walkOptions.poolId).toBe("pool-pin");
      expect(boundPool.walkOptions.listed).toEqual(["anthropic:via:openrouter:work"]);

      // 2. Legacy list branch (no poolId): both accounts are in the legacy list, pin narrows to the @<viaProfileId>.
      writeHarnessPoolRecord("claude", {
        accounts: [{ profileId: "anthropic:sub-1" }, { profileId: "anthropic:via:openrouter:work" }],
      });
      const legacyPool = openHarnessPool({
        apiKeyId: keyId,
        provider: "anthropic",
        caller: { keyId, sessionKey, harness: "claude" },
        store: () => pinStore,
        personsOwnChat: true,
      });
      expect(legacyPool.walkOptions.poolId).toBeUndefined();
      expect(legacyPool.walkOptions.listed).toEqual(["anthropic:via:openrouter:work"]);
    } finally {
      resetHarnessSessionKeysForTests();
    }
  });
});

describe("Mode 2 machine-signed-in quota exhaustion & stale session freshness", () => {
  afterEach(() => {
    resetMachineFreshnessForTests();
  });

  it("reports quota exhaustion once per outage window and marks pre-outage sessions stale on renewal", () => {
    const t0 = 1_800_000_000_000;
    const until = t0 + 3_600_000;

    expect(recordMachineQuotaExhausted({ nodeId: "pc-1", until, now: t0 })).toEqual({ shouldNotifyAssigner: true });
    // Duplicate report for the same outage window does not spam the assigner.
    expect(recordMachineQuotaExhausted({ nodeId: "pc-1", until: until + 10_000, now: t0 + 5_000 })).toEqual({
      shouldNotifyAssigner: false,
    });

    // Before renewal, pre-outage session is not yet marked stale-post-renewal.
    expect(isSessionStaleOnMachine({ nodeId: "pc-1", sessionCreatedAt: t0 - 60_000 })).toBe(false);

    // After machine renews sign-in/quota, pre-outage sessions are stale while new sessions are fresh.
    const tRenew = t0 + 120_000;
    recordMachineQuotaRenewed({ nodeId: "pc-1", now: tRenew });
    expect(isSessionStaleOnMachine({ nodeId: "pc-1", sessionCreatedAt: t0 - 60_000 })).toBe(true);
    expect(isSessionStaleOnMachine({ nodeId: "pc-1", sessionCreatedAt: tRenew + 1_000 })).toBe(false);
  });
});

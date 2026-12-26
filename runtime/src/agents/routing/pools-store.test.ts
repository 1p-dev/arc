import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerMachineSignInProvider, unregisterMachineSignInProvider } from "../../canon/machine-sign-in.js";
import { migration as removeGeminiCliHarnessMigration } from "../../migrations/2026-12-15-remove-gemini-cli-harness.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import {
  applyPoolAllowedHarnessesChange,
  applyPoolHarnessSignInsChange,
  applyPoolPlacementChange,
} from "./pool-assign-request.js";
import {
  AccountPoolConflictError,
  AccountPoolMissingError,
  appendProfilesToDefaultPool,
  buildDefaultPoolAccountOrder,
  clearAgentPool,
  computeAccountPoolRevision,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  deriveProviderOrderFromPool,
  inheritAccountPools,
  listAccountPools,
  listAccountPoolsWithRevision,
  listAgentPools,
  normalizeAccountPoolAllowedHarnesses,
  normalizeAccountPoolHarnessSignInRefs,
  POOL_HARNESS_IDS,
  readAccountPool,
  readAccountPoolWithRevision,
  readAgentPool,
  readDefaultAccountPool,
  resolvePoolAllowedHarnessesPolicy,
  rewriteProfilesInAccountPools,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import {
  closeRoutingStore,
  readRoutingTable,
  routingStoreRevision,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "./store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "routing-pools-store-"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("account_pools store", () => {
  it("supports full CRUD, preserves flat interleaved order, and keeps Default Pool first", () => {
    const revBefore = routingStoreRevision();
    const defaultPool = writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: false, // forced true for "default"
      accountOrder: ["anthropic:direct", "anthropic:via:cliproxy:a1", "openai-codex:work", "anthropic:direct"],
      strategy: { kind: "inherit" },
    });
    expect(defaultPool).toEqual({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:direct", "anthropic:via:cliproxy:a1", "openai-codex:work"],
      strategy: { kind: "inherit" },
    });
    expect(routingStoreRevision()).toBeGreaterThan(revBefore);

    const studio = writeAccountPool({
      id: "studio",
      name: "Studio",
      isDefault: true, // forced false for non-default IDs
      accountOrder: ["google-antigravity:via:cliproxy:a2", "openai:api"],
      disabledKinds: { "image-generation": true },
      strategy: { kind: "auto", models: ["google-antigravity/gemini-4-neon", "google-antigravity/gemini-4-neon"] },
    });
    expect(studio.isDefault).toBe(false);
    expect(studio.disabledKinds).toEqual({ "image-generation": true });
    expect(studio.strategy).toEqual({ kind: "auto", models: ["google-antigravity/gemini-4-neon"] });

    const client = writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:client"],
      strategy: { kind: "profile", profileId: "fast-profile" },
    });
    expect(client.strategy).toEqual({ kind: "profile", profileId: "fast-profile" });

    expect(listAccountPools().map((p) => p.id)).toEqual(["default", "studio", "client-x"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual([
      "anthropic:direct",
      "anthropic:via:cliproxy:a1",
      "openai-codex:work",
    ]);
    expect(readAccountPool("studio")).toEqual(studio);

    // Updating preserves position and replaces fields cleanly.
    const updated = writeAccountPool({
      ...studio,
      name: "Studio Updated",
      disabledKinds: undefined,
      strategy: { kind: "inherit" },
    });
    expect(updated.disabledKinds).toBeUndefined();
    expect(readAccountPool("studio")?.name).toBe("Studio Updated");
    expect(readAccountPool("studio")?.disabledKinds).toBeUndefined();
    expect(listAccountPools().map((p) => p.id)).toEqual(["default", "studio", "client-x"]);
  });

  it("refuses deleting the built-in Default Pool and performs a plain delete without cascading agent_pools", () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["openai:a"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder", "pool-2");
    expect(readAgentPool("coder")).toBe("pool-2");

    expect(() => deleteAccountPool("default")).toThrow("cannot_delete_default_account_pool");
    expect(deleteAccountPool("pool-2")).toBe(true);
    expect(deleteAccountPool("pool-2")).toBe(false);
    expect(readAccountPool("pool-2")).toBeUndefined();
    // Low-level deleteAccountPool does not cascade-clear agent_pools; RPC callers refuse while used.
    expect(readAgentPool("coder")).toBe("pool-2");
  });

  it("rejects malformed IDs, empty names, and invalid strategies at the boundary", () => {
    expect(() =>
      writeAccountPool({
        id: "../escape",
        name: "Bad",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
      }),
    ).toThrow("invalid_account_pool_id");

    expect(() =>
      writeAccountPool({
        id: "pool-2",
        name: "   ",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
      }),
    ).toThrow("account_pool_name_required");

    expect(() =>
      writeAccountPool({
        id: "pool-2",
        name: "Pool #2",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "profile", profileId: "   " },
      }),
    ).toThrow("invalid_account_pool_strategy_profile");

    expect(() =>
      writeAccountPool({
        id: "pool-2",
        name: "Pool #2",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
        placement: "bogus" as never,
      }),
    ).toThrow("invalid_account_pool_placement");
  });

  it("persists optional placement overrides, clears to inherit when omitted, and migrates pre-placement tables", async () => {
    const g1 = writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2", "anthropic:default"],
      strategy: { kind: "inherit" },
      placement: "fill",
    });
    expect(g1.placement).toBe("fill");
    expect(readAccountPool("g1")?.placement).toBe("fill");
    expect(listAccountPools().find((p) => p.id === "g1")?.placement).toBe("fill");

    // Clearing placement returns to undefined (inherit install-wide).
    const cleared = writeAccountPool({ ...g1, placement: undefined });
    expect(cleared.placement).toBeUndefined();
    expect(readAccountPool("g1")?.placement).toBeUndefined();

    // Upgrading an older routing.db without the placement column adds it via addColumnIfMissing.
    setRoutingDbPathForTests(null);
    const legacyDbPath = join(tempDir, "legacy-routing.db");
    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      INSERT INTO routing_settings VALUES ('schema_version', '2');
      CREATE TABLE account_pools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        account_order_json TEXT NOT NULL,
        disabled_kinds_json TEXT,
        strategy_json TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO account_pools VALUES ('g1', 'G1', 0, '["anthropic:a2"]', NULL, '{"kind":"inherit"}', 1, 1, 1);
    `);
    legacyDb.close();

    setRoutingDbPathForTests(legacyDbPath);
    const migrated = readAccountPool("g1");
    expect(migrated?.placement).toBeUndefined();
    expect(migrated?.harnessSignInRefs).toBeUndefined();
    expect(migrated?.allowedHarnesses).toBeUndefined();
    expect(migrated?.allowedHarnessesError).toBeUndefined();
    expect(resolvePoolAllowedHarnessesPolicy(migrated!)).toEqual({ mode: "all-compatible" });
    const updated = writeAccountPool({
      ...migrated!,
      placement: "fill",
      harnessSignInRefs: ["google-antigravity:node-wsl-01~agy2-home"],
      allowedHarnesses: ["arc", "antigravity"],
    });
    expect(updated.placement).toBe("fill");
    expect(updated.harnessSignInRefs).toEqual(["google-antigravity:node-wsl-01~agy2-home"]);
    expect(updated.allowedHarnesses).toEqual(["arc", "antigravity"]);
    expect(readAccountPool("g1")).toMatchObject({
      placement: "fill",
      harnessSignInRefs: ["google-antigravity:node-wsl-01~agy2-home"],
      allowedHarnesses: ["arc", "antigravity"],
    });
  });

  it("round-trips harnessSignInRefs and allowedHarnesses, defaults to none/all-compatible, and allows shared refs across pools", () => {
    const plain = writeAccountPool({
      id: "plain",
      name: "Plain",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    expect(plain.harnessSignInRefs).toBeUndefined();
    expect(plain.allowedHarnesses).toBeUndefined();
    expect(plain.allowedHarnessesError).toBeUndefined();
    expect(resolvePoolAllowedHarnessesPolicy(plain)).toEqual({ mode: "all-compatible" });

    const sharedRef = "google-antigravity:node-wsl-01~agy2-home";
    const poolA = writeAccountPool({
      id: "company-a",
      name: "Company A",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-win-01", sharedRef, "google-antigravity:node-win-01"],
      allowedHarnesses: ["ARC" as never, "claude", "antigravity", "claude"],
    });
    expect(poolA.harnessSignInRefs).toEqual(["google-antigravity:node-win-01", sharedRef]);
    expect(poolA.allowedHarnesses).toEqual(["arc", "claude", "antigravity"]);
    expect(poolA.accountOrder).toEqual(["anthropic:a"]);
    expect(resolvePoolAllowedHarnessesPolicy(poolA)).toEqual({
      mode: "restricted",
      harnesses: ["arc", "claude", "antigravity"],
    });

    // Two pools may reference the exact same machine sign-in by reference without duplicating accounts.
    const poolB = writeAccountPool({
      id: "company-b",
      name: "Company B",
      isDefault: false,
      accountOrder: ["openai:b"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [sharedRef],
      allowedHarnesses: ["antigravity"],
    });
    expect(readAccountPool("company-a")?.harnessSignInRefs).toEqual(["google-antigravity:node-win-01", sharedRef]);
    expect(readAccountPool("company-b")?.harnessSignInRefs).toEqual([sharedRef]);
    expect(readAccountPool("company-a")?.accountOrder).not.toContain(sharedRef);
    expect(readAccountPool("company-b")?.accountOrder).not.toContain(sharedRef);

    // Clearing references on one pool leaves the other pool's reference intact (explicit null clears, undefined keeps).
    const keptA = writeAccountPool({
      id: poolA.id,
      name: poolA.name,
      isDefault: poolA.isDefault,
      accountOrder: [...poolA.accountOrder, "anthropic:extra"],
      strategy: poolA.strategy,
    });
    expect(keptA.harnessSignInRefs).toEqual(["google-antigravity:node-win-01", sharedRef]);
    expect(keptA.allowedHarnesses).toEqual(["arc", "claude", "antigravity"]);

    const clearedA = writeAccountPool({ ...poolA, harnessSignInRefs: null, allowedHarnesses: null });
    expect(clearedA.harnessSignInRefs).toEqual([]);
    expect(clearedA.allowedHarnesses).toBeUndefined();
    expect(readAccountPool("company-b")?.harnessSignInRefs).toEqual([sharedRef]);
    expect(poolB.allowedHarnesses).toEqual(["antigravity"]);
  });

  it("validates harnessSignInRefs and allowedHarnesses strictly at the write boundary", () => {
    expect(POOL_HARNESS_IDS).toContain("arc");
    expect(POOL_HARNESS_IDS).toContain("antigravity");

    // Invalid sign-in references: objects/credentials, virtual :via: accounts, ordinary accounts, bad nodes/homes.
    for (const bad of [
      "google-antigravity:node-1", // not an array
      [123],
      [{ provider: "google-antigravity", nodeId: "node-1", token: "secret" }],
      ["google-antigravity:via:cliproxy:a1"],
      ["anthropic:work"],
      ["unknown-provider:node-1"],
      [" google-antigravity:node-1"],
      ["Google-Antigravity:node-1"],
      ["google-antigravity:bad node"],
      ["google-antigravity:node-1~../escape"],
      ["google-antigravity:node-1~UPPER"],
      ["google-antigravity:node-1~a~b"],
    ]) {
      expect(() => normalizeAccountPoolHarnessSignInRefs(bad), JSON.stringify(bad)).toThrow(
        "invalid_account_pool_harness_sign_in_refs",
      );
    }
    expect(normalizeAccountPoolHarnessSignInRefs([])).toEqual([]);
    expect(normalizeAccountPoolHarnessSignInRefs(null)).toBeUndefined();
    expect(normalizeAccountPoolHarnessSignInRefs(undefined)).toBeUndefined();

    // Invalid allowedHarnesses: empty list is NEVER treated as "all", nor unknown ids or non-arrays.
    for (const bad of [[], "arc", ["bogus"], ["arc", "bogus"], [42], [""]]) {
      expect(() => normalizeAccountPoolAllowedHarnesses(bad), JSON.stringify(bad)).toThrow(
        "invalid_account_pool_allowed_harnesses",
      );
    }
    expect(normalizeAccountPoolAllowedHarnesses(null)).toBeUndefined();
    expect(normalizeAccountPoolAllowedHarnesses(undefined)).toBeUndefined();
  });

  it("fails closed on empty, unknown-id, or unreadable stored allowed_harnesses_json without hiding the pool", async () => {
    const dbPath = join(tempDir, "routing.db");
    writeAccountPool({
      id: "fenced",
      name: "Fenced",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-1"],
    });
    closeRoutingStore();

    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();

    for (const [label, rawJson, expectedSubstring] of [
      ["empty array", "[]", "empty"],
      ["unknown id", '["future-harness"]', "future-harness"],
      ["mixed known + unknown", '["arc","future-harness"]', "future-harness"],
      ["non-array json", '{"arc":true}', "not a list"],
      ["unreadable json", "{not-json", "unreadable"],
      ["non-string element", "[123]", "123"],
    ] as const) {
      const db = new DatabaseSync(dbPath);
      db.prepare(`UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = 'fenced'`).run(rawJson);
      db.close();
      setRoutingDbPathForTests(dbPath);

      const pool = readAccountPool("fenced");
      expect(pool, label).toBeDefined();
      expect(pool?.allowedHarnesses, label).toEqual([]);
      expect(pool?.allowedHarnessesError, label).toContain(expectedSubstring);
      expect(resolvePoolAllowedHarnessesPolicy(pool!), label).toEqual({
        mode: "invalid",
        reason: expect.stringContaining(expectedSubstring),
      });
      // Pool itself stays visible in listAccountPools and its valid harnessSignInRefs stay intact.
      expect(listAccountPools().find((p) => p.id === "fenced")?.harnessSignInRefs).toEqual([
        "google-antigravity:node-1",
      ]);

      // Unrelated account edit (both via omitting the fields AND via spreading the read pool) succeeds and leaves
      // the raw stored allowed_harnesses_json byte-for-byte unchanged (never writing `[]` or repairing it).
      writeAccountPool({
        id: "fenced",
        name: "Fenced",
        isDefault: false,
        accountOrder: ["anthropic:a", "anthropic:b"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        ...pool!,
        accountOrder: ["anthropic:a"],
      });
      closeRoutingStore();
      const verifyDb = new DatabaseSync(dbPath);
      const storedAfter = verifyDb
        .prepare(`SELECT allowed_harnesses_json FROM account_pools WHERE id = 'fenced'`)
        .get() as { allowed_harnesses_json: string | null };
      verifyDb.close();
      expect(storedAfter.allowed_harnesses_json, `${label} raw column preserved`).toBe(rawJson);
    }
  });

  it("keeps a stored ref for a currently unloaded machine sign-in provider readable instead of corrupting the list", () => {
    const extProvider = "custom-machine-cli";
    const extRef = `${extProvider}:node-ext-01~custom-home`;
    registerMachineSignInProvider(extProvider);
    try {
      writeAccountPool({
        id: "ext-pool",
        name: "Ext Pool",
        isDefault: false,
        accountOrder: ["anthropic:a"],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [extRef, "google-antigravity:node-1"],
      });
    } finally {
      unregisterMachineSignInProvider(extProvider);
    }

    // Write boundary refuses the unregistered provider, but READ checks shape only so the stored ref survives.
    expect(() => normalizeAccountPoolHarnessSignInRefs([extRef])).toThrow("invalid_account_pool_harness_sign_in_refs");
    const reread = readAccountPool("ext-pool");
    expect(reread?.harnessSignInRefs).toEqual([extRef, "google-antigravity:node-1"]);
    expect(reread?.harnessSignInRefsError).toBeUndefined();
  });

  it("allows appendProfilesToDefaultPool when Default Pool holds a ref for a currently unloaded provider", () => {
    const extProvider = "custom-unloaded-cli";
    const extRef = `${extProvider}:node-ext-02~work-home`;
    registerMachineSignInProvider(extProvider);
    try {
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:a"],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [extRef],
      });
    } finally {
      unregisterMachineSignInProvider(extProvider);
    }

    const appended = appendProfilesToDefaultPool(["openai:new-account"]);
    expect(appended.changed).toBe(true);
    expect(appended.pool?.accountOrder).toEqual(["anthropic:a", "openai:new-account"]);
    expect(appended.pool?.harnessSignInRefs).toEqual([extRef]);
    expect(readDefaultAccountPool()?.harnessSignInRefs).toEqual([extRef]);
  });

  it("writes an explicit new list even when spreading a pool with a read error, and keeps equal lists untouched", async () => {
    const dbPath = join(tempDir, "routing.db");
    writeAccountPool({
      id: "repairable",
      name: "Repairable",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    closeRoutingStore();

    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();

    // Inject unreadable raw JSON into both columns.
    const corruptDb = new DatabaseSync(dbPath);
    corruptDb
      .prepare(
        `UPDATE account_pools SET harness_sign_in_refs_json = ?, allowed_harnesses_json = ? WHERE id = 'repairable'`,
      )
      .run("{corrupt-refs", "{corrupt-allowed");
    corruptDb.close();
    setRoutingDbPathForTests(dbPath);

    const broken = readAccountPool("repairable");
    expect(broken?.harnessSignInRefs).toEqual([]);
    expect(broken?.harnessSignInRefsError).toContain("unreadable");
    expect(broken?.allowedHarnesses).toEqual([]);
    expect(broken?.allowedHarnessesError).toContain("unreadable");

    // 1. Spreading without changing either column leaves both raw columns byte-for-byte untouched.
    writeAccountPool({ ...broken!, accountOrder: ["anthropic:a", "anthropic:b"] });
    closeRoutingStore();
    const afterSpreadDb = new DatabaseSync(dbPath);
    const afterSpread = afterSpreadDb
      .prepare(`SELECT harness_sign_in_refs_json, allowed_harnesses_json FROM account_pools WHERE id = 'repairable'`)
      .get() as { harness_sign_in_refs_json: string | null; allowed_harnesses_json: string | null };
    afterSpreadDb.close();
    expect(afterSpread.harness_sign_in_refs_json).toBe("{corrupt-refs");
    expect(afterSpread.allowed_harnesses_json).toBe("{corrupt-allowed");

    // 2. Spreading with explicit new lists overwrites both columns despite carried error fields.
    setRoutingDbPathForTests(dbPath);
    const repaired = writeAccountPool({
      ...broken!,
      harnessSignInRefs: ["google-antigravity:node-2"],
      allowedHarnesses: ["arc", "claude"],
    });
    expect(repaired.harnessSignInRefs).toEqual(["google-antigravity:node-2"]);
    expect(repaired.harnessSignInRefsError).toBeUndefined();
    expect(repaired.allowedHarnesses).toEqual(["arc", "claude"]);
    expect(repaired.allowedHarnessesError).toBeUndefined();

    // 3. Carrying error fields on a valid write changes nothing (neither forces keep nor skips validation).
    const withStaleErrors = writeAccountPool({
      ...repaired,
      harnessSignInRefs: ["google-antigravity:node-3"],
      harnessSignInRefsError: "stale error",
      allowedHarnesses: ["antigravity"],
      allowedHarnessesError: "stale error",
    });
    expect(withStaleErrors.harnessSignInRefs).toEqual(["google-antigravity:node-3"]);
    expect(withStaleErrors.allowedHarnesses).toEqual(["antigravity"]);

    // 4. An explicit list equal to the stored one keeps the raw column untouched (writes nothing new).
    closeRoutingStore();
    const rawRefsWithSpaces = '["google-antigravity:node-3", "google-antigravity:node-4"]';
    const rawAllowedWithSpaces = '["arc", "antigravity"]';
    const formatDb = new DatabaseSync(dbPath);
    formatDb
      .prepare(
        `UPDATE account_pools SET harness_sign_in_refs_json = ?, allowed_harnesses_json = ? WHERE id = 'repairable'`,
      )
      .run(rawRefsWithSpaces, rawAllowedWithSpaces);
    formatDb.close();
    setRoutingDbPathForTests(dbPath);

    writeAccountPool({
      id: "repairable",
      name: "Repairable",
      isDefault: false,
      accountOrder: ["anthropic:a", "anthropic:b"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-3", "google-antigravity:node-4"],
      allowedHarnesses: ["arc", "antigravity"],
    });
    closeRoutingStore();
    const afterEqualDb = new DatabaseSync(dbPath);
    const afterEqual = afterEqualDb
      .prepare(`SELECT harness_sign_in_refs_json, allowed_harnesses_json FROM account_pools WHERE id = 'repairable'`)
      .get() as { harness_sign_in_refs_json: string | null; allowed_harnesses_json: string | null };
    afterEqualDb.close();
    expect(afterEqual.harness_sign_in_refs_json).toBe(rawRefsWithSpaces);
    expect(afterEqual.allowed_harnesses_json).toBe(rawAllowedWithSpaces);
  });

  it("preserves harnessSignInRefs and allowedHarnesses across all existing pool writers", () => {
    const refs = ["google-antigravity:node-wsl-01~agy2-home"];
    const allowed: Array<"arc" | "antigravity"> = ["arc", "antigravity"];
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: refs,
      allowedHarnesses: allowed,
    });

    // 1. appendProfilesToDefaultPool leaves both columns intact.
    appendProfilesToDefaultPool(["openai:b"]);
    expect(readDefaultAccountPool()).toMatchObject({
      accountOrder: ["anthropic:a", "openai:b"],
      harnessSignInRefs: refs,
      allowedHarnesses: allowed,
    });

    // 2. applyPoolPlacementChange leaves both columns intact.
    const placed = applyPoolPlacementChange({ poolId: DEFAULT_ACCOUNT_POOL_ID, placement: "fill" });
    expect(placed.ok).toBe(true);
    expect(readDefaultAccountPool()).toMatchObject({
      placement: "fill",
      harnessSignInRefs: refs,
      allowedHarnesses: allowed,
    });

    // 3. rewriteProfilesInAccountPools and inheritAccountPools never touch harnessSignInRefs or allowedHarnesses.
    rewriteProfilesInAccountPools({ "openai:b": "openai:b-migrated" });
    inheritAccountPools("anthropic:a", "anthropic:a-reconnected");
    expect(readDefaultAccountPool()).toMatchObject({
      accountOrder: ["anthropic:a", "anthropic:a-reconnected", "openai:b-migrated"],
      harnessSignInRefs: refs,
      allowedHarnesses: allowed,
    });

    // 4. Retired gemini-cli migration moving orphans into Default Pool leaves Default Pool's columns intact.
    writeAccountPool({
      id: "gemini-cli-pool",
      name: "Gemini CLI Pool",
      isDefault: false,
      accountOrder: ["google:orphan"],
      strategy: { kind: "inherit" },
    });
    removeGeminiCliHarnessMigration.run({
      log: { info: () => {}, warn: () => {} },
    } as unknown as Parameters<typeof removeGeminiCliHarnessMigration.run>[0]);
    expect(readAccountPool("gemini-cli-pool")).toBeUndefined();
    expect(readDefaultAccountPool()).toMatchObject({
      accountOrder: ["anthropic:a", "anthropic:a-reconnected", "openai:b-migrated", "google:orphan"],
      harnessSignInRefs: refs,
      allowedHarnesses: allowed,
    });
  });

  it("preserves harnessSignInRefs and allowedHarnesses through SQLite backup export (secrets-off and secrets-on) and restore", async () => {
    const dbPath = join(tempDir, "routing.db");
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-win-01", "google-antigravity:node-wsl-01~agy2-home"],
      allowedHarnesses: ["arc", "claude", "antigravity"],
    });
    writeAccountPool({
      id: "local-co",
      name: "Local Co",
      isDefault: false,
      accountOrder: ["openai:local"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-wsl-01~local-home"],
      allowedHarnesses: ["antigravity"],
    });
    closeRoutingStore();

    const { createSqliteSnapshot } = await import("../../player-one-db/sqlite-snapshot.js");
    const { finishDatabaseCopy, redactDatabaseCopy } = await import("../../backup/instance-databases.js");

    // Secrets-off backup snapshot (redacted + compacted) and restore.
    const secretsOffCopy = join(tempDir, "backup-secrets-off-routing.db");
    await createSqliteSnapshot(dbPath, secretsOffCopy);
    const scrub = await redactDatabaseCopy(secretsOffCopy);
    expect(scrub.maskedValues).toBe(0);
    expect(scrub.leftOut).toEqual([]);

    setRoutingDbPathForTests(secretsOffCopy);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({
      harnessSignInRefs: ["google-antigravity:node-win-01", "google-antigravity:node-wsl-01~agy2-home"],
      allowedHarnesses: ["arc", "claude", "antigravity"],
    });
    expect(readAccountPool("local-co")).toMatchObject({
      harnessSignInRefs: ["google-antigravity:node-wsl-01~local-home"],
      allowedHarnesses: ["antigravity"],
    });
    closeRoutingStore();

    // Secrets-on backup snapshot (compacted) and restore.
    const secretsOnCopy = join(tempDir, "backup-secrets-on-routing.db");
    await createSqliteSnapshot(dbPath, secretsOnCopy);
    await finishDatabaseCopy(secretsOnCopy);

    setRoutingDbPathForTests(secretsOnCopy);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.harnessSignInRefs).toEqual([
      "google-antigravity:node-win-01",
      "google-antigravity:node-wsl-01~agy2-home",
    ]);
    expect(readAccountPool("local-co")?.allowedHarnesses).toEqual(["antigravity"]);
  });

  it("names up to three truncated unreadable raw entries in harnessSignInRefsError", async () => {
    const dbPath = join(tempDir, "routing.db");
    writeAccountPool({
      id: "bad-refs",
      name: "Bad Refs",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    closeRoutingStore();

    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();
    const longBad = `bad-entry-${"x".repeat(80)}`;
    const rawList = JSON.stringify([
      "google-antigravity:node-1",
      "bad one",
      longBad,
      "google-antigravity:via:cliproxy:a1",
      "fourth bad entry",
      "fifth bad entry",
    ]);
    const db = new DatabaseSync(dbPath);
    db.prepare(`UPDATE account_pools SET harness_sign_in_refs_json = ? WHERE id = 'bad-refs'`).run(rawList);
    db.close();

    setRoutingDbPathForTests(dbPath);
    const pool = readAccountPool("bad-refs");
    expect(pool?.harnessSignInRefs).toEqual(["google-antigravity:node-1"]);
    const warn = pool?.harnessSignInRefsError ?? "";
    expect(warn).toContain("5 invalid reference(s)");
    expect(warn).toContain("bad one");
    expect(warn).toContain("bad-entry-");
    expect(warn).toContain("...");
    expect(warn).not.toContain(longBad);
    expect(warn).toContain("google-antigravity:via:cliproxy:a1");
    expect(warn).not.toContain("fourth bad entry");
    expect(warn).not.toContain("fifth bad entry");
    expect(warn).toContain("and 2 more");
  });

  it("skips keep-if-equal only when repair is set on damaged harnessSignInRefs or allowedHarnesses columns", async () => {
    const dbPath = join(tempDir, "routing.db");
    writeAccountPool({
      id: "damaged-repair",
      name: "Damaged Repair",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    closeRoutingStore();

    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();
    const rawRefs = JSON.stringify(["google-antigravity:node-1", "bad-entry"]);
    const rawAllowed = JSON.stringify(["arc", "unknown-harness"]);
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `UPDATE account_pools SET harness_sign_in_refs_json = ?, allowed_harnesses_json = ? WHERE id = 'damaged-repair'`,
    ).run(rawRefs, rawAllowed);
    db.close();

    setRoutingDbPathForTests(dbPath);
    const broken = readAccountPool("damaged-repair");
    expect(broken?.harnessSignInRefs).toEqual(["google-antigravity:node-1"]);
    expect(broken?.harnessSignInRefsError).toBeDefined();
    expect(broken?.allowedHarnesses).toEqual([]);
    expect(broken?.allowedHarnessesError).toBeDefined();

    // 1. Internal whole-pool writer (no repair option) keeps both damaged raw columns untouched.
    writeAccountPool({ ...broken!, name: "Damaged Repair Renamed" });
    closeRoutingStore();
    const afterInternalDb = new DatabaseSync(dbPath);
    const afterInternal = afterInternalDb
      .prepare(
        `SELECT harness_sign_in_refs_json, allowed_harnesses_json FROM account_pools WHERE id = 'damaged-repair'`,
      )
      .get() as { harness_sign_in_refs_json: string | null; allowed_harnesses_json: string | null };
    afterInternalDb.close();
    expect(afterInternal.harness_sign_in_refs_json).toBe(rawRefs);
    expect(afterInternal.allowed_harnesses_json).toBe(rawAllowed);

    // 2. Explicit repair resending the readable part of damaged harnessSignInRefs writes the clean list and clears the error.
    setRoutingDbPathForTests(dbPath);
    const repairedRefs = writeAccountPool(
      {
        ...readAccountPool("damaged-repair")!,
        harnessSignInRefs: ["google-antigravity:node-1"],
        allowedHarnesses: undefined,
      },
      { repair: true },
    );
    expect(repairedRefs.harnessSignInRefs).toEqual(["google-antigravity:node-1"]);
    expect(repairedRefs.harnessSignInRefsError).toBeUndefined();
    // Omitted allowedHarnesses stays untouched even when repair is true.
    expect(repairedRefs.allowedHarnessesError).toBeDefined();

    // 3. Explicit repair resending [] on damaged allowedHarnesses skips keep-if-equal and fails strict validation.
    expect(() =>
      writeAccountPool(
        {
          ...readAccountPool("damaged-repair")!,
          allowedHarnesses: [] as unknown as Array<"arc">,
        },
        { repair: true },
      ),
    ).toThrow(/invalid_account_pool_allowed_harnesses/);

    // 4. Approved card path resending the readable part of damaged harnessSignInRefs also repairs the stored column.
    closeRoutingStore();
    const reCorruptDb = new DatabaseSync(dbPath);
    reCorruptDb
      .prepare(`UPDATE account_pools SET harness_sign_in_refs_json = ? WHERE id = 'damaged-repair'`)
      .run(rawRefs);
    reCorruptDb.close();
    setRoutingDbPathForTests(dbPath);

    const cardApplied = applyPoolHarnessSignInsChange({
      poolId: "damaged-repair",
      harnessSignInRefs: ["google-antigravity:node-1"],
      expectedPreviousHarnessSignInRefs: ["google-antigravity:node-1"],
      expectedPreviousHarnessSignInRefsInvalid: true,
    });
    expect(cardApplied.ok).toBe(true);
    const afterCard = readAccountPool("damaged-repair");
    expect(afterCard?.harnessSignInRefs).toEqual(["google-antigravity:node-1"]);
    expect(afterCard?.harnessSignInRefsError).toBeUndefined();
  });
});

describe("Default Pool additive seeding and provider tie-break derivation", () => {
  it("seeds Default Pool from routing.db providerOrder + per-provider accountOrder while leaving providerOrder intact", () => {
    writeRoutingTable({
      providerOrder: ["openai-codex", "anthropic"],
    });

    const first = seedDefaultAccountPoolFromLegacy({
      accountOrderByProvider: {
        anthropic: ["anthropic:personal", "anthropic:via:cliproxy:a1"],
        "openai-codex": ["openai-codex:pro"],
        google: ["google:studio"],
      },
      allProfileIds: ["anthropic:extra", "xai:api"],
    });

    expect(first.seeded).toBe(true);
    expect(first.pool).toEqual({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [
        "openai-codex:pro",
        "anthropic:personal",
        "anthropic:via:cliproxy:a1",
        "anthropic:extra",
        "google:studio",
        "xai:api",
      ],
      strategy: { kind: "inherit" },
    });

    // Legacy providerOrder remains intact during Phase 1.
    expect(readRoutingTable().providerOrder).toEqual(["openai-codex", "anthropic"]);

    // Seeding again is a no-op and never overwrites operator edits.
    writeAccountPool({
      ...first.pool!,
      accountOrder: ["anthropic:personal"],
    });
    const second = seedDefaultAccountPoolFromLegacy({
      accountOrderByProvider: { "openai-codex": ["openai-codex:pro"] },
    });
    expect(second.seeded).toBe(false);
    expect(second.pool?.accountOrder).toEqual(["anthropic:personal"]);
  });

  it("derives provider tie-break order from first occurrence across direct and via-adapter profiles", () => {
    expect(
      deriveProviderOrderFromPool([
        "anthropic:via:cliproxy:a1",
        "openai-codex:work",
        "anthropic:direct",
        "google-antigravity:via:cliproxy:a2",
        "zai:team",
        "z-ai:other",
      ]),
    ).toEqual(["anthropic", "openai-codex", "google-antigravity", "zai"]);

    expect(
      deriveProviderOrderFromPool(["legacy-custom", "anthropic:a"], (id) =>
        id === "legacy-custom" ? "openai" : undefined,
      ),
    ).toEqual(["openai", "anthropic"]);
  });

  it("normalizes provider aliases consistently when building Default Pool order", () => {
    expect(
      buildDefaultPoolAccountOrder({
        providerOrder: ["zai", "Anthropic"],
        accountOrderByProvider: {
          "z-ai": ["z-ai:work"],
          anthropic: ["anthropic:a"],
        },
      }),
    ).toEqual(["z-ai:work", "anthropic:a"]);
  });
});

describe("agent_pools store", () => {
  it("point-reads, writes, lists, and clears agent pool bindings", () => {
    expect(readAgentPool("general")).toBeUndefined();
    writeAgentPool("General", "studio");
    writeAgentPool("coder", "default");
    expect(readAgentPool("general")).toBe("studio");
    expect(readAgentPool("GENERAL")).toBe("studio");
    expect(listAgentPools()).toEqual({ coder: "default", general: "studio" });

    writeAgentPool("general", "client-x");
    expect(readAgentPool("general")).toBe("client-x");

    expect(clearAgentPool("general")).toBe(true);
    expect(clearAgentPool("general")).toBe(false);
    expect(readAgentPool("general")).toBeUndefined();
    expect(listAgentPools()).toEqual({ coder: "default" });
  });
});

describe("account_pools canonical revision and atomic expected check", () => {
  it("gives the same revision on repeated reads and ignores non-content metadata (timestamps, position)", async () => {
    const dbPath = join(tempDir, "routing.db");
    const saved = writeAccountPool(
      {
        id: "studio",
        name: "Studio",
        isDefault: false,
        accountOrder: ["anthropic:a", "openai:b"],
        disabledKinds: { "image-generation": true, "spoken-replies": true },
        strategy: { kind: "auto", models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"] },
        placement: "fill",
        harnessSignInRefs: ["google-antigravity:node-1", "google-antigravity:node-2~home-a"],
        allowedHarnesses: ["arc", "claude"],
      },
      { position: 1, now: 1_000 },
    );

    const first = readAccountPoolWithRevision("studio");
    const second = readAccountPoolWithRevision("studio");
    expect(first?.revision).toMatch(/^[a-f0-9]{32}$/);
    expect(second?.revision).toBe(first?.revision);
    expect(computeAccountPoolRevision(saved)).toBe(first?.revision);
    expect(listAccountPoolsWithRevision().find((entry) => entry.pool.id === "studio")?.revision).toBe(first?.revision);

    // Changing updated_at, created_at, or tab position does not change revision.
    closeRoutingStore();
    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbPath);
    db.prepare(`UPDATE account_pools SET position = 9, created_at = 500, updated_at = 99999 WHERE id = 'studio'`).run();
    db.close();
    setRoutingDbPathForTests(dbPath);

    expect(readAccountPoolWithRevision("studio")?.revision).toBe(first?.revision);

    // Reordering set-valued fields (allowedHarnesses, disabledKinds keys) keeps the same revision.
    const reorderedSets = writeAccountPool(
      {
        ...saved,
        disabledKinds: { "spoken-replies": true, "image-generation": true },
        allowedHarnesses: ["claude", "arc"],
      },
      { now: 2_000 },
    );
    expect(computeAccountPoolRevision(reorderedSets)).toBe(first?.revision);
    expect(readAccountPoolWithRevision("studio")?.revision).toBe(first?.revision);
  });

  it("changes revision whenever any editable field changes", () => {
    const base = writeAccountPool({
      id: "alpha",
      name: "Alpha",
      isDefault: false,
      accountOrder: ["anthropic:a", "openai:b"],
      disabledKinds: { "image-generation": true },
      strategy: { kind: "auto", models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"] },
      placement: "spread",
      harnessSignInRefs: ["google-antigravity:node-1", "google-antigravity:node-2"],
      allowedHarnesses: ["arc", "claude"],
    });
    const baseRev = readAccountPoolWithRevision("alpha")!.revision!;
    expect(baseRev).toMatch(/^[a-f0-9]{32}$/);

    const variants: Array<[string, Parameters<typeof writeAccountPool>[0]]> = [
      ["name", { ...base, name: "Alpha Renamed" }],
      ["accountOrder member", { ...base, accountOrder: ["anthropic:a"] }],
      ["accountOrder order", { ...base, accountOrder: ["openai:b", "anthropic:a"] }],
      ["disabledKinds cleared", { ...base, disabledKinds: undefined }],
      ["disabledKinds changed", { ...base, disabledKinds: { "spoken-replies": true } }],
      ["strategy kind", { ...base, strategy: { kind: "inherit" } }],
      ["strategy profile", { ...base, strategy: { kind: "profile", profileId: "fast" } }],
      [
        "strategy auto models order",
        { ...base, strategy: { kind: "auto", models: ["openai/gpt-5", "anthropic/claude-sonnet-4-5"] } },
      ],
      ["strategy auto no models", { ...base, strategy: { kind: "auto" } }],
      ["placement cleared", { ...base, placement: undefined }],
      ["placement changed", { ...base, placement: "reserve" }],
      ["harnessSignInRefs cleared", { ...base, harnessSignInRefs: null }],
      ["harnessSignInRefs member", { ...base, harnessSignInRefs: ["google-antigravity:node-1"] }],
      [
        "harnessSignInRefs order",
        { ...base, harnessSignInRefs: ["google-antigravity:node-2", "google-antigravity:node-1"] },
      ],
      ["allowedHarnesses cleared", { ...base, allowedHarnesses: null }],
      ["allowedHarnesses changed", { ...base, allowedHarnesses: ["arc", "antigravity"] }],
    ];

    for (const [label, next] of variants) {
      writeAccountPool(next);
      const changedRev = readAccountPoolWithRevision("alpha")?.revision;
      expect(changedRev, `expected revision change for ${label}`).not.toBe(baseRev);
      expect(changedRev, `expected valid revision for ${label}`).toMatch(/^[a-f0-9]{32}$/);
      // Restore base and confirm revision returns to baseRev.
      writeAccountPool(base);
      expect(readAccountPoolWithRevision("alpha")?.revision, `restore after ${label}`).toBe(baseRev);
    }
  });

  it("checks expected revision atomically in writeAccountPool, supports no-op match, and refuses missing pools", () => {
    const initial = writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    const defaultRev = readAccountPoolWithRevision(DEFAULT_ACCOUNT_POOL_ID)!.revision!;
    expect(defaultRev).toMatch(/^[a-f0-9]{32}$/);
    expect(computeAccountPoolRevision(initial)).toBe(defaultRev);

    // Mismatched revision throws AccountPoolConflictError and leaves the row untouched.
    expect(() =>
      writeAccountPool(
        { ...initial, name: "Renamed Default" },
        { expected: { kind: "revision", revision: "0".repeat(32) } },
      ),
    ).toThrow(AccountPoolConflictError);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.name).toBe(DEFAULT_ACCOUNT_POOL_NAME);

    // No-op write with matching revision succeeds and keeps the same revision.
    writeAccountPool({ ...initial }, { expected: { kind: "revision", revision: defaultRev } });
    expect(readAccountPoolWithRevision(DEFAULT_ACCOUNT_POOL_ID)?.revision).toBe(defaultRev);

    // Missing pool (including non-default) with expected revision throws AccountPoolMissingError and does not create it.
    expect(() =>
      writeAccountPool(
        {
          id: "deleted-pool",
          name: "Deleted",
          isDefault: false,
          accountOrder: [],
          strategy: { kind: "inherit" },
        },
        { expected: { kind: "revision", revision: defaultRev } },
      ),
    ).toThrow(AccountPoolMissingError);
    expect(readAccountPool("deleted-pool")).toBeUndefined();
  });

  it("gives revision: null for unreadable/invalid stored columns, refuses every expectedRevision, and keeps read/routing behavior unchanged", async () => {
    const dbPath = join(tempDir, "routing.db");
    const cases: Array<{
      label: string;
      sql: string;
      value: string;
      verifyRead: (pool: ReturnType<typeof readAccountPool>) => void;
    }> = [
      {
        label: "empty allowed_harnesses_json",
        sql: `UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = 'corrupt'`,
        value: "[]",
        verifyRead: (pool) => {
          expect(resolvePoolAllowedHarnessesPolicy(pool!)).toMatchObject({ mode: "invalid" });
        },
      },
      {
        label: "malformed allowed_harnesses_json",
        sql: `UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = 'corrupt'`,
        value: "{bad",
        verifyRead: (pool) => {
          expect(resolvePoolAllowedHarnessesPolicy(pool!)).toMatchObject({ mode: "invalid" });
        },
      },
      {
        label: "invalid harness_sign_in_refs_json",
        sql: `UPDATE account_pools SET harness_sign_in_refs_json = ? WHERE id = 'corrupt'`,
        value: '["not-a-valid-ref"]',
        verifyRead: (pool) => {
          expect(pool?.harnessSignInRefsError).toContain("invalid reference");
        },
      },
      {
        label: "malformed strategy_json",
        sql: `UPDATE account_pools SET strategy_json = ? WHERE id = 'corrupt'`,
        value: "{bad",
        verifyRead: (pool) => {
          expect(pool?.strategy).toEqual({ kind: "inherit" });
          expect(deriveProviderOrderFromPool(pool!.accountOrder)).toEqual(["anthropic"]);
        },
      },
      {
        label: "malformed account_order_json",
        sql: `UPDATE account_pools SET account_order_json = ? WHERE id = 'corrupt'`,
        value: "{bad",
        verifyRead: (pool) => {
          expect(pool?.accountOrder).toEqual([]);
        },
      },
      {
        label: "invalid placement",
        sql: `UPDATE account_pools SET placement = ? WHERE id = 'corrupt'`,
        value: "invalid-mode",
        verifyRead: (pool) => {
          expect(pool?.placement).toBeUndefined();
          expect(pool?.accountOrder).toEqual(["anthropic:a"]);
        },
      },
      {
        label: "invalid disabled_kinds_json",
        sql: `UPDATE account_pools SET disabled_kinds_json = ? WHERE id = 'corrupt'`,
        value: '{"unknown-kind":true}',
        verifyRead: (pool) => {
          expect(pool?.disabledKinds).toBeUndefined();
        },
      },
    ];

    const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
    const { DatabaseSync } = requireNodeSqlite();

    for (const c of cases) {
      writeAccountPool({
        id: "corrupt",
        name: "Corrupt",
        isDefault: false,
        accountOrder: ["anthropic:a"],
        strategy: { kind: "inherit" },
        harnessSignInRefs: null,
        allowedHarnesses: null,
      });
      const cleanRev = readAccountPoolWithRevision("corrupt")!.revision!;
      expect(cleanRev).toMatch(/^[a-f0-9]{32}$/);

      closeRoutingStore();
      const db = new DatabaseSync(dbPath);
      db.prepare(c.sql).run(c.value);
      db.close();
      setRoutingDbPathForTests(dbPath);

      const read = readAccountPoolWithRevision("corrupt");
      expect(read?.revision, c.label).toBeNull();
      c.verifyRead(read?.pool);
      expect(readAccountPool("corrupt")).toEqual(read?.pool);

      for (const candidate of [cleanRev, null, "0".repeat(32)]) {
        let caught: unknown;
        try {
          writeAccountPool(
            { ...read!.pool, name: "Should Not Save" },
            { expected: { kind: "revision", revision: candidate } },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught, `${c.label} with ${String(candidate)}`).toBeInstanceOf(AccountPoolConflictError);
        expect((caught as AccountPoolConflictError).reason, c.label).toBe("unreadable");
        expect((caught as AccountPoolConflictError).currentRevision, c.label).toBeNull();
      }
      expect(readAccountPool("corrupt")?.name).toBe("Corrupt");
    }
  });

  it("refuses stale approval-card writes inside the store transaction when readPool returns an out-of-date view", () => {
    const storedSignIn = writeAccountPool({
      id: "card-race",
      name: "Card Race",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-2"],
      allowedHarnesses: ["arc", "claude"],
    });
    const staleView = {
      ...storedSignIn,
      harnessSignInRefs: ["google-antigravity:node-1"],
      allowedHarnesses: ["arc"] as Array<"arc" | "claude">,
    };

    let signInErr: unknown;
    try {
      applyPoolHarnessSignInsChange(
        {
          poolId: "card-race",
          harnessSignInRefs: ["google-antigravity:node-3"],
          expectedPreviousHarnessSignInRefs: ["google-antigravity:node-1"],
        },
        { readPool: () => staleView },
      );
    } catch (err) {
      signInErr = err;
    }
    expect(signInErr).toBeInstanceOf(PermissionRequestStaleError);
    expect((signInErr as PermissionRequestStaleError).what).toBe("pool-changed");
    expect(readAccountPool("card-race")?.harnessSignInRefs).toEqual(["google-antigravity:node-2"]);

    let allowedErr: unknown;
    try {
      applyPoolAllowedHarnessesChange(
        {
          poolId: "card-race",
          allowedHarnesses: ["antigravity"],
          expectedPreviousAllowedHarnesses: ["arc"],
        },
        { readPool: () => staleView },
      );
    } catch (err) {
      allowedErr = err;
    }
    expect(allowedErr).toBeInstanceOf(PermissionRequestStaleError);
    expect((allowedErr as PermissionRequestStaleError).what).toBe("pool-changed");
    expect(readAccountPool("card-race")?.allowedHarnesses).toEqual(["arc", "claude"]);
  });
});

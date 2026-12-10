import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDefaultPoolAccountOrder,
  clearAgentPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  deriveProviderOrderFromPool,
  listAccountPools,
  listAgentPools,
  readAccountPool,
  readAgentPool,
  readDefaultAccountPool,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { readRoutingTable, routingStoreRevision, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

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

  it("refuses deleting the built-in Default Pool and cleans up agent_pools on non-default delete", () => {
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
    expect(readAgentPool("coder")).toBeUndefined();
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
    const updated = writeAccountPool({ ...migrated!, placement: "fill" });
    expect(updated.placement).toBe("fill");
    expect(readAccountPool("g1")?.placement).toBe("fill");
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

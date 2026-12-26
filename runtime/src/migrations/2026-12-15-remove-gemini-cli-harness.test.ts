import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPools,
  readAccountPool,
  writeAccountPool,
  writeAgentPool,
} from "../agents/routing/pools-store.js";
import {
  readHarnessPoolValueStrict,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../agents/routing/store.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject } from "../projects/store.js";
import { PLAYER_ONE_MIGRATIONS, playerOneMigrationMarkerKey, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;

const MIGRATION_ID = "2026-12-15-remove-gemini-cli-harness";
const GEMINI_CLI_POOL_ID = "gemini-cli-pool";

let tmpDir = "";
let lines: string[] = [];

const log: PlayerOneMigrationLogger = {
  info: (line) => lines.push(line),
  warn: (line) => lines.push(`warn: ${line}`),
};

function seedDefaultPool(accountOrder: string[] = ["google:default"]): void {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

function seedGeminiCliPool(accountOrder: string[] = ["google:default"]): void {
  writeAccountPool({
    id: GEMINI_CLI_POOL_ID,
    name: "Gemini CLI Pool",
    isDefault: false,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

function runRegisteredMigration() {
  const migration = PLAYER_ONE_MIGRATIONS.find((entry) => entry.id === MIGRATION_ID);
  expect(migration, `expected ${MIGRATION_ID} to be registered in PLAYER_ONE_MIGRATIONS`).toBeDefined();
  return runPlayerOneMigrations({ migrations: [migration!], log }).results[0];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-gemini-cli-cleanup-"));
  lines = [];
  closePlayerOneDb();
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
  setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
  claimGatewayProcessOwnership();
});

afterEach(() => {
  delete ownershipStore[ownershipKey];
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  closePlayerOneDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("2026-12-15-remove-gemini-cli-harness", () => {
  it("removes harnessPool:gemini, unreferenced gemini-cli-pool, and standalone harness:gemini routing rules", () => {
    seedDefaultPool(["anthropic:default", "google:default"]);
    seedGeminiCliPool(["google:default"]);
    writeHarnessPoolValue("gemini", {
      accounts: [{ profileId: "google:default" }],
      poolId: GEMINI_CLI_POOL_ID,
    });
    writeRoutingTable({
      rules: [
        {
          id: "gemini-rule",
          when: [{ provider: "scope", op: "eq", value: "harness:gemini" }],
          use: { models: ["google/gemini-3.8-flash"] },
        },
        {
          id: "claude-rule",
          when: [{ provider: "scope", op: "eq", value: "harness:claude" }],
          use: { models: ["anthropic/claude-opus-5-5"] },
        },
      ],
    });

    const result = runRegisteredMigration();
    expect(result?.outcome).toBe("ran");

    expect(readHarnessPoolValueStrict("gemini")).toEqual({ status: "absent" });
    expect(readAccountPool(GEMINI_CLI_POOL_ID)).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:default", "google:default"]);
    expect(readRoutingTable().rules?.map((rule) => rule.id)).toEqual(["claude-rule"]);

    // Second run is a clean idempotent no-op (marker written).
    const marker = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(MIGRATION_ID)) as { value?: string } | undefined;
    expect(marker?.value).toBeTruthy();
    expect(runRegisteredMigration()?.outcome).toBe("already-marked");
  });

  it("moves accounts that belong only to gemini-cli-pool into Default Pool before deleting it (no orphans)", () => {
    seedDefaultPool(["anthropic:default"]);
    seedGeminiCliPool(["google:default", "google:secondary"]);
    writeHarnessPoolValue("gemini", {
      accounts: [{ profileId: "google:default" }, { profileId: "google:secondary" }],
      poolId: GEMINI_CLI_POOL_ID,
    });

    const result = runRegisteredMigration();
    expect(result?.outcome).toBe("ran");

    expect(readHarnessPoolValueStrict("gemini")).toEqual({ status: "absent" });
    expect(readAccountPool(GEMINI_CLI_POOL_ID)).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([
      "anthropic:default",
      "google:default",
      "google:secondary",
    ]);
  });

  it("does not duplicate an account already in another non-default pool when deleting gemini-cli-pool", () => {
    seedDefaultPool(["anthropic:default"]);
    writeAccountPool({
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: ["google:default"],
      strategy: { kind: "inherit" },
    });
    seedGeminiCliPool(["google:default", "google:only-here"]);
    writeHarnessPoolValue("gemini", { poolId: GEMINI_CLI_POOL_ID });

    const result = runRegisteredMigration();
    expect(result?.outcome).toBe("ran");

    expect(readAccountPool(GEMINI_CLI_POOL_ID)).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:default", "google:only-here"]);
    expect(readAccountPool("team-pool")?.accountOrder).toEqual(["google:default"]);
  });

  it("keeps gemini-cli-pool intact when another harness, agent pool, or project still references it", () => {
    seedDefaultPool(["anthropic:default"]);
    seedGeminiCliPool(["google:default"]);
    writeHarnessPoolValue("gemini", { poolId: GEMINI_CLI_POOL_ID });
    writeHarnessPoolValue("opencode", { poolId: GEMINI_CLI_POOL_ID });

    expect(runRegisteredMigration()?.outcome).toBe("ran");
    expect(readHarnessPoolValueStrict("gemini")).toEqual({ status: "absent" });
    expect(readAccountPool(GEMINI_CLI_POOL_ID)?.accountOrder).toEqual(["google:default"]);

    // Also verify agent_pools and project references each protect gemini-cli-pool.
    for (const setupRef of [
      () => writeAgentPool("coder-1", GEMINI_CLI_POOL_ID),
      () => createProject({ name: "Uses Gemini Pool", allowedPools: [GEMINI_CLI_POOL_ID] }),
      () => createProject({ name: "Default Gemini Pool", defaultPoolId: GEMINI_CLI_POOL_ID }),
    ]) {
      const subDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-gemini-cli-ref-"));
      try {
        closePlayerOneDb();
        setPlayerOneDbPathForTests(path.join(subDir, "1p.db"));
        setRoutingDbPathForTests(path.join(subDir, "routing.db"));
        seedDefaultPool(["anthropic:default"]);
        seedGeminiCliPool(["google:default"]);
        writeHarnessPoolValue("gemini", { poolId: GEMINI_CLI_POOL_ID });
        setupRef();
        expect(runRegisteredMigration()?.outcome).toBe("ran");
        expect(readHarnessPoolValueStrict("gemini")).toEqual({ status: "absent" });
        expect(readAccountPool(GEMINI_CLI_POOL_ID)).toBeDefined();
      } finally {
        setRoutingDbPathForTests(null);
        setPlayerOneDbPathForTests(null);
        closePlayerOneDb();
        fs.rmSync(subDir, { recursive: true, force: true });
      }
    }
  });

  it("waits while another harness's stored settings can't be read, and cleans up once they can", () => {
    seedDefaultPool(["anthropic:default"]);
    seedGeminiCliPool(["google:default"]);
    writeHarnessPoolValue("opencode", ["not a record"]);

    for (const _boot of [1, 2]) {
      expect(runRegisteredMigration()?.outcome).toBe("deferred");
      expect(readAccountPool(GEMINI_CLI_POOL_ID)?.accountOrder).toEqual(["google:default"]);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:default"]);
      expect(readHarnessPoolValueStrict("opencode")).toEqual({ status: "present", value: ["not a record"] });
    }

    writeHarnessPoolValue("opencode", undefined);
    expect(runRegisteredMigration()).toMatchObject({ outcome: "ran", verified: true });
    expect(readAccountPool(GEMINI_CLI_POOL_ID)).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:default", "google:default"]);
  });

  it("doesn't wait for Gemini CLI's own stored settings, which it removes", () => {
    seedDefaultPool(["anthropic:default"]);
    seedGeminiCliPool(["google:default"]);
    writeHarnessPoolValue("gemini", ["not a record"]);

    expect(runRegisteredMigration()).toMatchObject({ outcome: "ran", verified: true });
    expect(readHarnessPoolValueStrict("gemini")).toEqual({ status: "absent" });
    expect(readAccountPool(GEMINI_CLI_POOL_ID)).toBeUndefined();
  });

  it("doesn't wait when an agent is known to use the pool", () => {
    seedDefaultPool(["anthropic:default"]);
    seedGeminiCliPool(["google:default"]);
    writeAgentPool("main", GEMINI_CLI_POOL_ID);
    writeHarnessPoolValue("opencode", ["not a record"]);

    expect(runRegisteredMigration()?.outcome).toBe("adopted");
    expect(readAccountPool(GEMINI_CLI_POOL_ID)?.accountOrder).toEqual(["google:default"]);
  });

  it("strips only harness:gemini from a multi-scope routing rule without dropping sibling scopes", () => {
    seedDefaultPool(["google:default"]);
    writeRoutingTable({
      rules: [
        {
          id: "shared-rule",
          when: [{ provider: "scope", op: "in", value: ["harness:gemini", "harness:opencode"] }],
          use: { models: ["google/gemini-3.8-flash"] },
        },
      ],
    });

    const result = runRegisteredMigration();
    expect(result?.outcome).toBe("ran");
    expect(readRoutingTable().rules).toEqual([
      expect.objectContaining({
        id: "shared-rule",
        when: [{ provider: "scope", op: "in", value: ["harness:opencode"] }],
      }),
    ]);
  });

  it("marks a fresh install adopted without modifying pools", () => {
    seedDefaultPool(["anthropic:default"]);
    const before = listAccountPools();
    const result = runRegisteredMigration();
    expect(result?.outcome).toBe("adopted");
    expect(listAccountPools()).toEqual(before);
  });
});

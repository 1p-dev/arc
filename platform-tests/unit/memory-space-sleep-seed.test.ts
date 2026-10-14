import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * A new Memory Space starts with the sleep its create asked for, on a tenant
 * that still carries the emergency sleep disable of 2026-07-21.
 *
 * That procedure left a trigger on the registry that pins every
 * `memory_systems.sleep_enabled` to 0. Player One seeded a new Space's coordinator
 * row from that mirror, so on tenant-1a2b3c4e every new Space started with sleep
 * off although `memory_system_create` wrote `enabled: true` (the v0.3.280 and
 * v0.3.282 shakedowns). Real registry, real 1p.db, the trigger exactly as
 * it is installed on the tenant.
 */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "FOLD_URL", "FOLD_TOKEN"] as const;
const EMERGENCY_TRIGGER = `CREATE TRIGGER memory_sleep_emergency_disable
AFTER UPDATE OF sleep_enabled ON memory_systems
WHEN NEW.sleep_enabled <> 0
BEGIN
  UPDATE memory_systems SET sleep_enabled=0 WHERE slug=NEW.slug;
END;`;

let stateDir: string;
const savedEnv = new Map<string, string | undefined>();

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

beforeEach(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-sleep-seed-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "missing-1p.json");
  delete process.env.FOLD_URL;
  delete process.env.FOLD_TOKEN;
  const store = await import("../../runtime/src/player-one-db/orchestration-store.js");
  store.closeOrchestrationDb();
  store.setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
});

afterEach(async () => {
  const store = await import("../../runtime/src/player-one-db/orchestration-store.js");
  store.closeOrchestrationDb();
  store.setOrchestrationDbPathForTests(null);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The Space as memory_system_create leaves it: contracts, settings.json, then the registry row. */
async function createSpace(slug: string, sleepEnabled: boolean): Promise<void> {
  const { applySettingsToRow, registerMemorySystem, writeSettings } =
    await import("../../runtime/src/knowledge/memory-systems.js");
  const workspacePath = path.join(stateDir, "workspaces", "memory-systems");
  const systemRoot = path.join(workspacePath, "memories", slug);
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), `# ${slug}\n\nA probe Space.\n`);
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "Read rules.\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "Write rules.\n");
  fs.writeFileSync(
    path.join(systemRoot, "system", "access.json"),
    JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }, null, 2) +
      "\n",
  );
  writeSettings(systemRoot, {
    sleep: { enabled: sleepEnabled, threshold_files: 15, threshold_minutes: 2880 },
    memory_write_skill: null,
    zones: null,
    space_kind: "shared",
    owner_agent_id: null,
  });
  registerMemorySystem({ slug, workspace_path: workspacePath, system_root: systemRoot });
  applySettingsToRow(slug);
}

/**
 * Discovery as the coordinator runs it: the provider's Spaces, seeded into
 * 1p.db. `sleepEnabled` and the thresholds come from the descriptor's seed,
 * as `toLegacyMemorySpace` (engram/runtime-adapter.ts) maps them.
 */
async function discover(): Promise<void> {
  const { createMemorySpaceProvider } = await import("../../runtime/src/knowledge/memory-space-provider.js");
  const { syncEngramMemoryInventory } = await import("../../runtime/src/engram/store.js");
  const listed = await createMemorySpaceProvider().listSpaces();
  const spaces = listed.map((space) => ({
    slug: space.slug,
    memoryId: space.id,
    title: space.title,
    sleepEnabled: space.legacySleep!.enabled,
    thresholdFiles: space.legacySleep!.thresholdFiles,
    thresholdMinutes: space.legacySleep!.thresholdMinutes,
    createdAt: space.createdAt,
    faultAt: space.legacySleep!.faultAt,
    faultReason: space.legacySleep!.faultReason,
  }));
  syncEngramMemoryInventory(spaces);
}

describe("a new Memory Space's sleep on a tenant with the emergency disable trigger", () => {
  it("starts with sleep on when its create asked for sleep on", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { getEngramMemorySettings } = await import("../../runtime/src/engram/store.js");
    getOrchestrationDb().exec(EMERGENCY_TRIGGER);

    await createSpace("probe-on", true);
    // The trigger holds the registry mirror at 0, as on the tenant.
    const mirror = getOrchestrationDb()
      .prepare("SELECT sleep_enabled FROM memory_systems WHERE slug = ?")
      .get("probe-on") as { sleep_enabled: number };
    expect(mirror.sleep_enabled).toBe(0);

    await discover();
    expect(getEngramMemorySettings("probe-on")).toMatchObject({ sleepEnabled: true, faultAt: null });
  });

  it("starts with sleep off when its create asked for sleep off", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { getEngramMemorySettings } = await import("../../runtime/src/engram/store.js");
    getOrchestrationDb().exec(EMERGENCY_TRIGGER);

    await createSpace("probe-off", false);
    await discover();
    expect(getEngramMemorySettings("probe-off")).toMatchObject({ sleepEnabled: false });
  });

  it("leaves a Space Player One already knows exactly as it is", async () => {
    const { getEngramMemorySettings, updateEngramMemorySettings } = await import("../../runtime/src/engram/store.js");
    await createSpace("probe-known", true);
    await discover();
    updateEngramMemorySettings("probe-known", { sleepEnabled: false, thresholdFiles: 40 });

    await discover();
    expect(getEngramMemorySettings("probe-known")).toMatchObject({ sleepEnabled: false, thresholdFiles: 40 });
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import { mutateConfigFile } from "../config/mutate.js";
import { cleanupLegacyModelKeys } from "./cleanup-legacy-model-keys.js";

/**
 * The converged-boot pin for this writer, in the shape the programme requires
 * of every boot-time config writer: it may write once, and a boot over its own
 * output must write NOTHING.
 *
 * That rule is the whole reason this module goes through `mutateConfigFile`.
 * The raw disk write it replaced was invisible to the gateway's pinned runtime
 * snapshot, so the runtime's next own write resurrected the keys it had just
 * removed and the cleanup silently re-ran on every boot (#139).
 *
 * `boot-config-not-rewritten.test.ts` covers the other half -- that the writer
 * declines on a config with no legacy keys and no routing marker. What it
 * cannot cover is the path where the writer actually WRITES, because its
 * fixture has no routing store; that is what this file adds.
 */

const FIXED_MTIME = new Date("2026-01-01T00:00:00.000Z");

let tmpDir: string;
let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

function makeLogger() {
  const lines: string[] = [];
  return { lines, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
}

function snapshot() {
  return {
    bytes: fs.readFileSync(configPath, "utf-8"),
    mtimeMs: fs.statSync(configPath).mtimeMs,
  };
}

/** The gate: a routing.db whose settings table carries `migratedFrom`. */
function seedMigratedRoutingStore(): void {
  const db = new DatabaseSync(path.join(stateDir, "routing.db"));
  try {
    db.exec("CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT)");
    db.exec(`INSERT INTO routing_settings (key, value_json) VALUES ('migratedFrom', '"config"')`);
  } finally {
    db.close();
  }
}

function writeConfig(body: Record<string, unknown>): void {
  fs.writeFileSync(configPath, `${JSON.stringify(body, null, 2)}\n`, "utf-8");
  fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
}

// Any model ref does: the cleanup removes the legacy keys whatever they name.
const LEGACY_MODEL = fixtureModel("api-flagship").ref;

const WITH_LEGACY_KEYS = {
  agents: {
    defaults: { model: LEGACY_MODEL },
    list: [
      { id: "main", model: LEGACY_MODEL },
      { id: "worker", name: "Worker" },
    ],
  },
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-legacy-model-keys-"));
  stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  configPath = path.join(stateDir, "1p.json");
  for (const key of [
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_AGENT_FILES",
    "HOME",
    "USERPROFILE",
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_FILES = "off";
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("cleanupLegacyModelKeys", () => {
  it("declines, with a reason, until the routing store says it migrated", () => {
    writeConfig(WITH_LEGACY_KEYS);
    return expect(cleanupLegacyModelKeys({ logger: makeLogger() })).resolves.toEqual({
      changed: false,
      reason: expect.stringContaining("routing store not migrated"),
    });
  });

  it("removes the legacy keys once the marker is there, and names what it took", async () => {
    seedMigratedRoutingStore();
    writeConfig(WITH_LEGACY_KEYS);

    const result = await cleanupLegacyModelKeys({ logger: makeLogger() });
    expect(result.changed).toBe(true);
    expect((result as { removed: string[] }).removed.length).toBeGreaterThan(0);

    const config = JSON.parse(snapshot().bytes);
    expect(config.agents.defaults.model).toBeUndefined();
    expect(config.agents.list[0].model).toBeUndefined();
    // Only the model keys go: the entries themselves survive intact.
    expect(config.agents.list.map((a: { id: string }) => a.id)).toEqual(["main", "worker"]);
    expect(config.agents.list[1].name).toBe("Worker");
  });

  it("CONVERGES: a second boot over its own output writes nothing at all", async () => {
    // The rule this module exists to satisfy. Byte- AND mtime-identical,
    // because a rewrite of identical content still moves the mtime and still
    // clears the runtime's model-catalogue cache.
    seedMigratedRoutingStore();
    writeConfig(WITH_LEGACY_KEYS);
    await cleanupLegacyModelKeys({ logger: makeLogger() });

    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const before = snapshot();

    const second = makeLogger();
    const result = await cleanupLegacyModelKeys({ logger: second });
    const after = snapshot();

    expect(result).toEqual({ changed: false, reason: expect.any(String) });
    expect(after.bytes, second.lines.join(" | ")).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("CONTROL: the same fixture IS writable, so the assertion above means something", async () => {
    // A "nothing was written" assertion is worthless until the same fixture has
    // been shown to accept a write -- a config the schema refuses would make
    // every writer above decline for a reason with nothing to do with its gate.
    seedMigratedRoutingStore();
    writeConfig(WITH_LEGACY_KEYS);
    await cleanupLegacyModelKeys({ logger: makeLogger() });
    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const before = snapshot();

    await mutateConfigFile((config: Record<string, any>) => {
      (config.agents as { list: Array<Record<string, unknown>> }).list.push({
        id: "probe",
        name: "Probe",
      });
      return true;
    });

    const after = snapshot();
    expect(after.bytes).not.toBe(before.bytes);
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
  });
});

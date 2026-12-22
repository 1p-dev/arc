/**
 * A removed account leaves every harness's stored list (`harnessPool:<name>` in routing.db): its `accounts` entries and
 * its `out` ids go, and nothing else in the record moves. Real routing.db in a temp directory, seeded with the shape of
 * a live install's seven records (ids replaced), read back raw. A record with no pool bound is never touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeRoutingStore,
  removeProfilesFromHarnessPoolValues,
  routingStoreRevision,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
} from "./store.js";

const UUID_A = "anthropic:00000000-0000-4000-8000-00000000000a";
const UUID_B = "anthropic:00000000-0000-4000-8000-00000000000b";
const UUID_C = "anthropic:00000000-0000-4000-8000-00000000000c";
const UUID_E = "anthropic:00000000-0000-4000-8000-00000000000e";
const via = (n: number) => `anthropic:via:cliproxy:a${n}`;

/** The live install's records, in the key order `writeHarnessPoolRecord` stores them. */
const RECORDS: Record<string, Record<string, unknown>> = {
  claude: {
    accounts: [5, 4, 7, 3, 1].map((n) => ({ profileId: via(n) })),
    out: [via(8), via(2), via(9)],
    poolId: "claude-code-pool",
  },
  codex: {
    accounts: [{ profileId: "openai-codex:default" }],
    out: [UUID_A, UUID_C, UUID_B, "anthropic:default", UUID_E],
    reporting: "on",
    poolId: "codex-pool",
    routingProfile: "fast",
  },
  opencode: {
    accounts: [{ profileId: UUID_A, yes: { phrase: "api", at: 1 } }],
    connectors: "off",
    poolId: "default",
  },
  pi: { accounts: [{ profileId: UUID_A }] },
  kimi: {
    accounts: [{ profileId: "kimi:default" }],
    out: ["anthropic:default"],
    poolId: "kimi-code-pool",
    defaultMachineId: "node-1",
    quotaHoldPercent: 5,
  },
  copilot: { accounts: [], poolId: "default" },
  antigravity: { accounts: [] },
};

let dir = "";
let dbPath = "";

function readRaw(): Record<string, string> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT key, value_json FROM routing_settings WHERE key LIKE 'harnessPool:%' ORDER BY key`)
      .all() as Array<{ key: string; value_json: string }>;
    return Object.fromEntries(rows.map((row) => [row.key.slice("harnessPool:".length), row.value_json]));
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-account-harness-pools-"));
  dbPath = path.join(dir, "routing.db");
  setRoutingDbPathForTests(dbPath);
  for (const [harness, record] of Object.entries(RECORDS)) {
    writeHarnessPoolValue(harness, record);
  }
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  closeRoutingStore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("removeProfilesFromHarnessPoolValues", () => {
  it("drops removed ids from bound records' accounts and out, keeps every other field and key order, writes only what changed", async () => {
    const before = readRaw();
    const revision = routingStoreRevision();

    expect(await removeProfilesFromHarnessPoolValues(["anthropic:default", UUID_A])).toBe(3);

    const after = readRaw();
    expect(JSON.parse(after.codex)).toEqual({
      accounts: [{ profileId: "openai-codex:default" }],
      out: [UUID_C, UUID_B, UUID_E],
      reporting: "on",
      poolId: "codex-pool",
      routingProfile: "fast",
    });
    expect(Object.keys(JSON.parse(after.codex))).toEqual(Object.keys(RECORDS.codex));
    // An emptied `out` goes, as `writeHarnessPoolRecord` stores one; the rest stays in place.
    expect(after.kimi).toBe(
      JSON.stringify({
        accounts: [{ profileId: "kimi:default" }],
        poolId: "kimi-code-pool",
        defaultMachineId: "node-1",
        quotaHoldPercent: 5,
      }),
    );
    expect(after.opencode).toBe(JSON.stringify({ accounts: [], connectors: "off", poolId: "default" }));
    // Pi has no pool bound, so its record stays as stored.
    for (const untouched of ["claude", "pi", "copilot", "antigravity"]) {
      expect(after[untouched]).toBe(before[untouched]);
    }
    expect(routingStoreRevision()).toBeGreaterThan(revision);
  });

  it("is a no-op on a second run: nothing written, revision unchanged", async () => {
    await removeProfilesFromHarnessPoolValues(["anthropic:default", UUID_A]);
    const once = readRaw();
    const revision = routingStoreRevision();

    expect(await removeProfilesFromHarnessPoolValues(["anthropic:default", UUID_A])).toBe(0);
    expect(readRaw()).toEqual(once);
    expect(routingStoreRevision()).toBe(revision);
  });

  it("an id named nowhere leaves every record byte for byte", async () => {
    const before = readRaw();
    expect(await removeProfilesFromHarnessPoolValues(["openai:never-listed", " "])).toBe(0);
    expect(readRaw()).toEqual(before);
  });

  it("removes a router account from the claude list's accounts and out alike", async () => {
    expect(await removeProfilesFromHarnessPoolValues([via(4), via(2)])).toBe(1);
    expect(JSON.parse(readRaw().claude)).toEqual({
      accounts: [5, 7, 3, 1].map((n) => ({ profileId: via(n) })),
      out: [via(8), via(9)],
      poolId: "claude-code-pool",
    });
  });

  it("skips a record that is not a JSON object, and still cleans the others", async () => {
    const db = new DatabaseSync(dbPath);
    db.prepare(`INSERT INTO routing_settings (key, value_json) VALUES (?, ?)`).run("harnessPool:broken", "{not json");
    db.prepare(`INSERT INTO routing_settings (key, value_json) VALUES (?, ?)`).run("harnessPool:list", "[1]");
    db.close();

    expect(await removeProfilesFromHarnessPoolValues([UUID_A])).toBe(2);
    const after = readRaw();
    expect(after.broken).toBe("{not json");
    expect(after.list).toBe("[1]");
  });

  it("leaves an unbound record byte for byte, whether the removed id is in its accounts or its out", async () => {
    writeHarnessPoolValue("opencode", { accounts: [{ profileId: UUID_A }] });
    writeHarnessPoolValue("kimi", { accounts: [], out: [UUID_A] });
    writeHarnessPoolValue("copilot", { accounts: [], out: [UUID_A], poolId: " " });
    const before = readRaw();

    expect(await removeProfilesFromHarnessPoolValues([UUID_A])).toBe(1);
    const after = readRaw();
    for (const unbound of ["opencode", "kimi", "copilot", "pi"]) {
      expect(after[unbound]).toBe(before[unbound]);
    }
    expect(JSON.parse(after.codex).poolId).toBe("codex-pool");
  });
});

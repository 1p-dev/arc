/**
 * A harness's stored settings that can't be read, over a real routing store: they are never an empty list, nothing
 * stores over them, no account is offered in their place, and a refusal says what is wrong and what ends it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import {
  closeRoutingStore,
  markHarnessPoolsSeeded,
  openRoutingStoreHandle,
  readHarnessPoolsSeededAt,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { checkPoolAllowsHarness } from "./allowed-harnesses.js";
import { resolveEffectiveHarnessPool } from "./effective-pool.js";
import {
  addHarnessPoolRecord,
  readHarnessPoolList,
  readHarnessPoolRecordStrict,
  readHarnessTakenOut,
} from "./list-store.js";
import { resolveHarnessBoundPool } from "./pool-binding.js";
import { seedHarnessPools } from "./seed.js";

vi.mock("../../logging/subsystem.js", () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log };
  return { createSubsystemLogger: () => log };
});

const NOW = 1_800_000_000_000;
const HOME = "google-antigravity:node-1";
const WORK = "google-antigravity:node-2";
const machine = (nodeId: string) => ({
  type: "machine",
  provider: "google-antigravity",
  nodeId,
  status: "signed-in",
  statusAt: NOW,
});
const store = {
  version: 1,
  profiles: { [HOME]: machine("node-1"), [WORK]: machine("node-2") },
} as unknown as AuthProfileStore;

/** Rows whose lists can't be relied on. */
const DAMAGED = [
  "{broken-json",
  "[]",
  "null",
  '{"accounts":{}}',
  '{"accounts":null}',
  `{"accounts":[],"out":"${HOME}"}`,
  '{"accounts":[],"out":null}',
  `{"accounts":[],"out":["${HOME}",7]}`,
  '{"accounts":[],"out":[""]}',
  '{"accounts":["anthropic:work"]}',
  '{"accounts":[7]}',
  '{"accounts":[{"profileId":""}]}',
];

let dir: string;

function put(harness: string, json: string): void {
  openRoutingStoreHandle()
    ?.db.prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
    .run(`harnessPool:${harness}`, json);
}

function stored(harness: string): string | undefined {
  const row = openRoutingStoreHandle()
    ?.db.prepare("SELECT value_json FROM routing_settings WHERE key = ?")
    .get(`harnessPool:${harness}`) as { value_json: string } | undefined;
  return row?.value_json;
}

function breakStore(): void {
  const file = join(dir, "not-a-store.db");
  writeFileSync(file, "not a database", "utf8");
  setRoutingDbPathForTests(file);
}

const list = (over: { anyPool?: true } = {}) =>
  readHarnessPoolList({ harness: "antigravity", store, familyHarnessesOf: () => ["antigravity"], ...over }).map(
    (account) => account.profileId,
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "unreadable-harness-settings-"));
  setRoutingDbPathForTests(join(dir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  closeRoutingStore();
  rmSync(dir, { recursive: true, force: true });
});

describe("the accounts taken out of a harness's list", () => {
  it("are none with no stored settings, and the stored ones when they read well", () => {
    expect(readHarnessTakenOut("antigravity")).toEqual({ ids: new Set() });
    put("antigravity", JSON.stringify({ accounts: [], out: [HOME] }));
    expect(readHarnessTakenOut("antigravity")).toEqual({ ids: new Set([HOME]) });
  });

  it.each(DAMAGED)("can't be told from %s, which is damaged as a whole", (json) => {
    put("antigravity", json);
    const read = readHarnessPoolRecordStrict("antigravity");
    expect(read.status).toBe("malformed");
    expect(read).not.toHaveProperty("rest");
    expect(readHarnessTakenOut("antigravity")).toEqual({ fault: "damaged" });
  });

  it("are still known when only the pool is damaged", () => {
    put("antigravity", JSON.stringify({ accounts: [], out: [HOME], poolId: 7 }));
    expect(readHarnessTakenOut("antigravity")).toEqual({ ids: new Set([HOME]) });
    expect(list()).toEqual([WORK]);
  });

  it("can't be told while the store can't be read", () => {
    breakStore();
    expect(readHarnessTakenOut("antigravity")).toEqual({ fault: "unavailable" });
  });
});

describe("a harness's list with settings that can't be read", () => {
  it("is refused with what is wrong and what ends it, never read as every account", () => {
    expect(list()).toEqual([HOME, WORK]);
    put("antigravity", DAMAGED[0]);
    expect(() => list()).toThrow(
      "Antigravity CLI's saved settings are damaged. The operator can reset these settings on Admin, Harnesses.",
    );
    breakStore();
    expect(() => list()).toThrow(
      "Arc can't read Antigravity CLI's settings right now. Try again in a moment. If this keeps happening, restart Arc.",
    );
  });

  it("still names every sign-in for the reader that asks which any pool could reach", () => {
    put("antigravity", DAMAGED[0]);
    expect(list({ anyPool: true })).toEqual([HOME, WORK]);
  });
});

describe("the seeding of the lists at boot", () => {
  const seed = () =>
    seedHarnessPools({
      now: NOW,
      store: () =>
        ({
          version: 1,
          profiles: {
            "anthropic:work": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: NOW },
          },
        }) as unknown as AuthProfileStore,
      table: () => ({}),
      providers: () => ["anthropic"],
      seededAt: readHarnessPoolsSeededAt,
      mark: markHarnessPoolsSeeded,
      add: addHarnessPoolRecord,
    });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "leaves settings that can't be read exactly as they are, for every harness, and gives the others a list",
    () => {
      put("antigravity", DAMAGED[0]);
      put("claude", DAMAGED[5]);
      const seeded = seed();
      expect(seeded).toContain("codex");
      expect(seeded).not.toContain("antigravity");
      expect(seeded).not.toContain("claude");
      expect(stored("antigravity")).toBe(DAMAGED[0]);
      expect(stored("claude")).toBe(DAMAGED[5]);
      expect(JSON.parse(stored("codex") ?? "")).toEqual({ accounts: [{ profileId: "anthropic:work" }] });
    },
  );
});

describe("the pool of a harness with settings that can't be read", () => {
  it.each(DAMAGED)("is none for %s, and binding the harness leaves it stored as it is", (json) => {
    put("claude", json);
    expect(resolveEffectiveHarnessPool({ harness: "claude", store })).toMatchObject({ unreadable: true });
    expect(resolveHarnessBoundPool({ harness: "claude", store }).poolId).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(stored("claude")).toBe(json);
  });

  it.each(["claude", "codex", "kimi", "opencode", "copilot", "antigravity"] as const)(
    "is none for %s, with Default Pool there, and the refusal says what to reset",
    (harness) => {
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
      });
      put(harness, DAMAGED[7]);
      const effective = resolveEffectiveHarnessPool({ harness, store });
      expect(effective).toEqual({ unreadable: true, source: "harness", settings: { harness, fault: "damaged" } });
      const allowance = checkPoolAllowsHarness(effective, harness);
      expect(allowance).toMatchObject({ ok: false, code: "pool_unreadable" });
      expect(allowance.ok ? "" : allowance.error).toMatch(
        /'s saved settings are damaged\. The operator can reset these settings on Admin, Harnesses\. Nothing was started\.$/u,
      );
    },
  );
});

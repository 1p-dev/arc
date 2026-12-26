/**
 * harnesses.settings.reset, over a real routing store: what the harness view says of stored settings that are damaged
 * or cannot be read, what a reset keeps, and that it replaces nothing but damaged settings, judged as it writes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { resolveEffectiveHarnessPool } from "../harness-pool/effective-pool.js";
import { readHarnessPoolRecordStrict, writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import type { HarnessPoolRecord } from "../harness-pool/list.js";
import { readHarnessPoolView } from "../harness-pool/view.js";
import { ADMIN_SCOPE, isAdminOnlyMethod, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { harnessesHandlers } from "./harnesses.js";
import type { GatewayClient } from "./types.js";

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../../logging/subsystem.js", () => {
  const write = (...parts: unknown[]) => void logged.push(parts.map((part) => JSON.stringify(part)).join(" "));
  const log = { debug: write, info: write, warn: write, error: write, child: () => log };
  return { createSubsystemLogger: () => log };
});

const METHOD = "harnesses.settings.reset";
const store = { version: 1, profiles: {} } as unknown as AuthProfileStore;

function client(id: string, scopes: string[], displayName = "Arc"): GatewayClient {
  return { connect: { role: "operator", scopes, client: { id, displayName } } } as unknown as GatewayClient;
}
const OPERATOR = client(GATEWAY_CLIENT_IDS.WEBCHAT_UI, [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE]);
const AGENT_TOOL = client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, [ADMIN_SCOPE], "agent");
const WRITE_ONLY = client(GATEWAY_CLIENT_IDS.WEBCHAT_UI, [READ_SCOPE, WRITE_SCOPE]);

/** Everything a record can hold besides its pool. */
const REST = {
  accounts: [{ profileId: "anthropic:work" }],
  out: ["anthropic:home"],
  reporting: "on",
  connectors: "on",
  routingProfile: "coding",
  defaultMachineId: "node-1",
  quotaHoldPercent: 0,
} satisfies HarnessPoolRecord;

const BROKEN = "{broken-json";
const POOL_BROKEN = JSON.stringify({ ...REST, poolId: 123 });

let dir: string;

function db(): DatabaseSync {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("expected a healthy routing store");
  }
  return handle.db;
}

function put(on: DatabaseSync, harness: string, json: string): void {
  on.prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)").run(
    `harnessPool:${harness}`,
    json,
  );
}

function stored(harness: string): string | undefined {
  const row = db().prepare("SELECT value_json FROM routing_settings WHERE key = ?").get(`harnessPool:${harness}`) as
    | { value_json: string }
    | undefined;
  return row?.value_json;
}

/** What the resets of a harness kept of its earlier settings, oldest first. */
function copies(harness: string): string[] {
  const rows = db()
    .prepare("SELECT value_json FROM routing_settings WHERE key LIKE ? ORDER BY key")
    .all(`harnessPoolReplaced:${harness}:%`) as Array<{ value_json: string }>;
  return rows.map((row) => row.value_json);
}

async function answer(method: string, params: Record<string, unknown>, who: GatewayClient = OPERATOR) {
  const respond = vi.fn();
  await harnessesHandlers[method]?.({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0];
}

async function reset(params: Record<string, unknown>, who: GatewayClient = OPERATOR) {
  const [ok, payload, error] = (await answer(METHOD, params, who)) as [
    boolean,
    Record<string, unknown> | undefined,
    { message: string; details?: { code?: string } } | undefined,
  ];
  return { ok, payload, code: error?.details?.code };
}

const view = (harness: string) =>
  readHarnessPoolView(harness, {
    now: 1_800_000_000_000,
    store: () => store,
    findRule: () => undefined,
    ruleModels: () => [],
    providerOfEntry: () => undefined,
    sessions: async () => [],
    seatKeysOf: () => [],
    hasLiveTurn: () => false,
    readList: () => [],
    readRecordStrict: readHarnessPoolRecordStrict,
  });

/** Start a reset while another connection holds the write lock, let it change the store, and give the reset's answer. */
async function resetBehind(params: Record<string, unknown>, change: (other: DatabaseSync) => void) {
  db();
  const other = new (requireNodeSqlite().DatabaseSync)(join(dir, "routing.db"));
  try {
    other.exec("BEGIN IMMEDIATE");
    const pending = reset(params);
    change(other);
    other.exec("COMMIT");
    return await pending;
  } finally {
    other.close();
  }
}

beforeEach(() => {
  logged.length = 0;
  dir = mkdtempSync(join(tmpdir(), "harness-settings-reset-"));
  setRoutingDbPathForTests(join(dir, "routing.db"));
  writeAccountPool({
    id: "studio",
    name: "Studio Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  });
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  closeRoutingStore();
  rmSync(dir, { recursive: true, force: true });
});

describe("what the harness view says of the stored settings", () => {
  it("is ok with none stored and with a record that reads well", async () => {
    expect((await view("claude")).storedSettings).toEqual({ state: "ok" });
    writeHarnessPoolRecord("claude", { ...REST, poolId: "studio" });
    expect(await view("claude")).toMatchObject({ storedSettings: { state: "ok" }, poolId: "studio" });
  });

  it("is damaged, with what a reset keeps, and names no pool", async () => {
    for (const [json, resetKeeps] of [
      [BROKEN, "nothing"],
      ["[]", "nothing"],
      ["null", "nothing"],
      [POOL_BROKEN, "rest"],
      ['{"accounts":[],"poolId":""}', "rest"],
      ['{"accounts":[],"poolId":null}', "rest"],
    ] as const) {
      put(db(), "claude", json);
      const read = await view("claude");
      expect(read.storedSettings, json).toEqual({ state: "damaged", resetKeeps });
      expect(read.poolId, json).toBeUndefined();
      expect(read.poolName, json).toBeUndefined();
    }
  });

  it("is damaged for a harness on a computer's own sign-in too", async () => {
    put(db(), "antigravity", BROKEN);
    expect((await view("antigravity")).storedSettings).toEqual({ state: "damaged", resetKeeps: "nothing" });
  });

  it("is unavailable, not damaged, when the store cannot be read", async () => {
    const file = join(dir, "not-a-store.db");
    writeFileSync(file, "not a database", "utf8");
    setRoutingDbPathForTests(file);
    const read = await view("claude");
    expect(read.storedSettings).toEqual({ state: "unavailable" });
    expect(read.poolId).toBeUndefined();
  });
});

describe("a reset of damaged settings", () => {
  it("keeps everything but the pool when only the pool is damaged", async () => {
    put(db(), "claude", POOL_BROKEN);
    expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "rest" })).toEqual({
      ok: true,
      payload: { ok: true, harness: "claude", transportMode: "endpoint-routed", poolId: "studio", kept: "rest" },
      code: undefined,
    });
    expect(JSON.parse(stored("claude") ?? "")).toEqual({ ...REST, poolId: "studio" });
  });

  it("stores the named pool alone when nothing can be read, and the harness is served from it again", async () => {
    put(db(), "claude", BROKEN);
    expect(resolveEffectiveHarnessPool({ harness: "claude", store })).toMatchObject({ unreadable: true });

    expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "nothing" })).toMatchObject({
      ok: true,
      payload: { poolId: "studio", kept: "nothing" },
    });
    expect(JSON.parse(stored("claude") ?? "")).toEqual({ accounts: [], poolId: "studio" });
    expect(resolveEffectiveHarnessPool({ harness: "claude", store })).toMatchObject({
      unreadable: false,
      source: "harness",
      poolId: "studio",
    });
    expect(await view("claude")).toMatchObject({ storedSettings: { state: "ok" }, poolId: "studio" });
  });

  it("takes Default Pool when it is named", async () => {
    put(db(), "codex", BROKEN);
    expect(await reset({ harness: "codex", poolId: "default", resetKeeps: "nothing" })).toMatchObject({ ok: true });
    expect(JSON.parse(stored("codex") ?? "")).toEqual({ accounts: [], poolId: "default" });
  });

  it("needs no pool for a harness on a computer's own sign-in, which can start again after it", async () => {
    put(db(), "antigravity", BROKEN);
    expect(resolveEffectiveHarnessPool({ harness: "antigravity", store })).toMatchObject({ unreadable: true });

    expect(await reset({ harness: "antigravity", resetKeeps: "nothing" })).toEqual({
      ok: true,
      payload: { ok: true, harness: "antigravity", transportMode: "machine-signed-in", kept: "nothing" },
      code: undefined,
    });
    expect(JSON.parse(stored("antigravity") ?? "")).toEqual({ accounts: [] });
    expect(resolveEffectiveHarnessPool({ harness: "antigravity", store }).unreadable).toBe(false);
  });

  it("keeps more than was shown when more can be read", async () => {
    put(db(), "claude", POOL_BROKEN);
    expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "nothing" })).toMatchObject({
      ok: true,
      payload: { kept: "rest" },
    });
    expect(JSON.parse(stored("claude") ?? "")).toEqual({ ...REST, poolId: "studio" });
  });
});

describe("a reset that is refused leaves the stored settings as they are", () => {
  it("to anyone but the operator's own connection", async () => {
    expect(isAdminOnlyMethod(METHOD)).toBe(true);
    put(db(), "claude", BROKEN);
    for (const who of [AGENT_TOOL, WRITE_ONLY]) {
      expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "nothing" }, who)).toMatchObject({
        ok: false,
        code: "owner_only",
      });
    }
    expect(stored("claude")).toBe(BROKEN);
  });

  it("with no pool, an unknown one, or one for a harness that uses none", async () => {
    put(db(), "claude", BROKEN);
    put(db(), "antigravity", BROKEN);
    for (const [params, code] of [
      [{ harness: "claude" }, "pool_required"],
      [{ harness: "claude", poolId: "" }, "pool_required"],
      [{ harness: "claude", poolId: null }, "pool_required"],
      [{ harness: "claude", poolId: "gone" }, "pool_not_found"],
      [{ harness: "claude", poolId: "../x" }, "pool_not_found"],
      [{ harness: "claude", poolId: 7 }, "pool_not_found"],
      [{ harness: "antigravity", poolId: "default" }, "pool_not_used"],
      [{ harness: "cursor", poolId: "studio" }, "invalid_harness"],
    ] as const) {
      expect(await reset({ ...params, resetKeeps: "nothing" }), JSON.stringify(params)).toMatchObject({
        ok: false,
        code,
      });
    }
    expect(stored("claude")).toBe(BROKEN);
    expect(stored("antigravity")).toBe(BROKEN);
  });

  it("without what the operator was shown it keeps, or when it would now lose more", async () => {
    put(db(), "claude", BROKEN);
    for (const resetKeeps of [undefined, "all"]) {
      expect(await reset({ harness: "claude", poolId: "studio", resetKeeps })).toMatchObject({
        ok: false,
        code: "reset_keeps_required",
      });
    }
    expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "rest" })).toMatchObject({
      ok: false,
      code: "would_lose_more",
    });
    expect(stored("claude")).toBe(BROKEN);
  });

  it("when the settings read well, or there are none", async () => {
    const params = { harness: "claude", poolId: "default", resetKeeps: "nothing" };
    expect(await reset(params)).toMatchObject({ ok: false, code: "not_damaged" });
    expect(stored("claude")).toBeUndefined();

    writeHarnessPoolRecord("claude", { ...REST, poolId: "studio" });
    expect(await reset(params)).toMatchObject({ ok: false, code: "not_damaged" });
    expect(JSON.parse(stored("claude") ?? "")).toEqual({ ...REST, poolId: "studio" });
  });

  it("when the store cannot be read", async () => {
    const file = join(dir, "not-a-store.db");
    writeFileSync(file, "not a database", "utf8");
    setRoutingDbPathForTests(file);
    expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "nothing" })).toMatchObject({
      ok: false,
      code: "settings_unavailable",
    });
  });
});

describe("a reset keeps a copy of what it replaces", () => {
  it("exactly as it was stored, whether the rest is kept or nothing", async () => {
    for (const [json, resetKeeps] of [
      [BROKEN, "nothing"],
      [POOL_BROKEN, "rest"],
    ] as const) {
      for (const params of [{ harness: "claude", poolId: "studio" }, { harness: "antigravity" }]) {
        put(db(), params.harness, json);
        const before = copies(params.harness);
        expect(await reset({ ...params, resetKeeps })).toMatchObject({ ok: true });
        expect(copies(params.harness)).toEqual([...before, json]);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    expect(copies("claude")).toEqual([BROKEN, POOL_BROKEN]);
    expect((await view("claude")).storedSettings).toEqual({ state: "ok" });
  });

  it("or changes nothing and says so when the copy cannot be written", async () => {
    db().exec(`CREATE TRIGGER no_copy BEFORE INSERT ON routing_settings WHEN NEW.key LIKE 'harnessPoolReplaced:%'
               BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    for (const [json, resetKeeps] of [
      [BROKEN, "nothing"],
      [POOL_BROKEN, "rest"],
    ] as const) {
      put(db(), "claude", json);
      expect(await reset({ harness: "claude", poolId: "studio", resetKeeps })).toMatchObject({
        ok: false,
        code: "copy_failed",
      });
      expect(stored("claude")).toBe(json);
      expect(copies("claude")).toEqual([]);
    }
    db().exec("DROP TRIGGER no_copy");
    expect(await reset({ harness: "claude", poolId: "studio", resetKeeps: "rest" })).toMatchObject({ ok: true });
  });

  it("makes none when it is refused", async () => {
    put(db(), "claude", BROKEN);
    await reset({ harness: "claude", poolId: "gone", resetKeeps: "nothing" });
    await reset({ harness: "claude", poolId: "studio", resetKeeps: "rest" });
    expect(copies("claude")).toEqual([]);
  });

  it("and no log or answer carries what was stored", async () => {
    const damagedText = "private-account";
    put(db(), "claude", damagedText);
    const answers: unknown[] = [await view("claude")];
    resolveEffectiveHarnessPool({ harness: "claude", store });
    answers.push(await answer("harnesses.settings.set", { harness: "claude", poolId: "default" }));
    answers.push(await answer(METHOD, { harness: "claude", poolId: "studio", resetKeeps: "nothing" }));
    answers.push(await view("claude"));
    expect(copies("claude")).toEqual([damagedText]);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain(damagedText);
    expect(JSON.stringify(answers)).not.toContain(damagedText);
  });
});

describe("a reset is judged on what is stored as it writes", () => {
  const params = { harness: "claude", poolId: "studio", resetKeeps: "rest" };

  it("leaves settings that were repaired while it waited", async () => {
    put(db(), "claude", POOL_BROKEN);
    const repaired = JSON.stringify({ ...REST, poolId: "default" });
    expect(await resetBehind(params, (other) => put(other, "claude", repaired))).toMatchObject({
      ok: false,
      code: "not_damaged",
    });
    expect(stored("claude")).toBe(repaired);
  });

  it("refuses when the rest was lost while it waited", async () => {
    put(db(), "claude", POOL_BROKEN);
    expect(await resetBehind(params, (other) => put(other, "claude", BROKEN))).toMatchObject({
      ok: false,
      code: "would_lose_more",
    });
    expect(stored("claude")).toBe(BROKEN);
  });

  it("refuses a pool that was deleted while it waited", async () => {
    put(db(), "claude", POOL_BROKEN);
    const outcome = await resetBehind(params, (other) => {
      other.prepare("DELETE FROM account_pools WHERE id = ?").run("studio");
    });
    expect(outcome).toMatchObject({ ok: false, code: "pool_not_found" });
    expect(stored("claude")).toBe(POOL_BROKEN);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "./database.js";
import { migrateUsageDb } from "./schema.js";
import { listUsageEvents, recordUsageEvent } from "./store.js";

// Router plan B-5c adds two nullable columns to usage_events for which router
// account served a turn. The migration is additive: an existing store keeps
// every row and its spend, old rows read null, and opening twice changes
// nothing.

let directory = "";
let file = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-schema-"));
  file = join(directory, "usage.db");
});

afterEach(() => {
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** A usage.db as main wrote it before B-5c: events with tool_calls and event_key, no router columns. */
function writeStoreBeforeB5c(): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO usage_meta (key, value) VALUES ('imported_api_key_usage', 'done');
    INSERT INTO usage_meta (key, value) VALUES ('metering_changed_at', '1700000000000');
    CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL, subject_id TEXT NOT NULL,
      session_key TEXT, model TEXT NOT NULL, channel TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0, duration_ms INTEGER, outcome TEXT NOT NULL DEFAULT 'ok',
      streaming INTEGER NOT NULL DEFAULT 0, prompt_chars INTEGER, prompt_msgs INTEGER, prompt_sha TEXT,
      preview TEXT, tool_calls INTEGER NOT NULL DEFAULT 0, event_key TEXT
    );
    CREATE TABLE usage_rollups (
      day TEXT NOT NULL, source TEXT NOT NULL, subject_id TEXT NOT NULL, model TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, source, subject_id, model)
    );
    INSERT INTO usage_events (ts, source, subject_id, session_key, model, input_tokens, output_tokens, cost_usd, event_key)
      VALUES (${Date.now()}, 'session-turn', 'main', 'agent:main:main', 'cliproxy/claude-opus-5-5', 120, 30, 0.01, 'turn:old');
  `);
  db.close();
}

function columns(): Map<string, { type: string; notnull: number; dflt_value: unknown }> {
  const rows = getUsageDb().prepare("PRAGMA table_info(usage_events)").all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
  }>;
  return new Map(rows.map((row) => [row.name, row]));
}

describe("usage.db router trace columns", () => {
  it("adds both columns to an existing store, nullable, keeping its rows", () => {
    writeStoreBeforeB5c();
    setUsageDbPathForTests(file);

    const cols = columns();
    expect(cols.get("router_auth_index")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    expect(cols.get("router_request_id")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    // Full-integration S6: which router the auth index belongs to, additive and nullable too.
    expect(cols.get("router_provider")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    // Player One AI A4: which model actually served on the wire, additive and nullable.
    expect(cols.get("served_model")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });

    const old = getUsageDb()
      .prepare(
        "SELECT event_key, input_tokens, cost_usd, router_auth_index, router_request_id, served_model FROM usage_events",
      )
      .all();
    expect(old).toEqual([
      {
        event_key: "turn:old",
        input_tokens: 120,
        cost_usd: 0.01,
        router_auth_index: null,
        router_request_id: null,
        served_model: null,
      },
    ]);
    expect(listUsageEvents().total).toBe(1);
  });

  it("is a no-op when run again on a migrated store", () => {
    writeStoreBeforeB5c();
    setUsageDbPathForTests(file);
    const before = [...columns().keys()];
    migrateUsageDb(getUsageDb());
    migrateUsageDb(getUsageDb());
    expect([...columns().keys()]).toEqual(before);
    expect(before.filter((name) => name.startsWith("router_"))).toEqual([
      "router_auth_index",
      "router_request_id",
      "router_provider",
    ]);
  });

  it("gives a fresh store the columns too, and a write fills them", () => {
    setUsageDbPathForTests(file);
    expect(
      recordUsageEvent({
        source: "session-turn",
        subjectId: "main",
        model: "cliproxy/claude-opus-5-5",
        tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
        eventKey: "turn:new",
        routerTrace: { authIndex: "3f9a0c4e5b7d1e2a", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" },
        servedModel: "claude-opus-5-5-served",
      }),
    ).toBe(true);
    expect(
      getUsageDb()
        .prepare(
          "SELECT router_auth_index, router_request_id, served_model FROM usage_events WHERE event_key = 'turn:new'",
        )
        .get(),
    ).toEqual({
      router_auth_index: "3f9a0c4e5b7d1e2a",
      router_request_id: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c",
      served_model: "claude-opus-5-5-served",
    });
  });
});

// Side calls follow the chat's pool: each event row records the pool that paid (nullable, additive), so a roll can be
// checked from the records.
describe("usage.db pool_id", () => {
  it("adds a nullable pool_id to an older store, keeps its rows, and is a no-op the second time", () => {
    writeStoreBeforeB5c();
    setUsageDbPathForTests(file);
    expect(columns().get("pool_id")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    migrateUsageDb(getUsageDb());
    expect([...columns().keys()].filter((name) => name === "pool_id")).toHaveLength(1);
    expect(getUsageDb().prepare("SELECT event_key, pool_id FROM usage_events").all()).toEqual([
      { event_key: "turn:old", pool_id: null },
    ]);
  });

  for (const poolId of ["g1", "default"]) {
    it(`records ${poolId} from the call, and from the turn's scope when the call names none`, () => {
      setUsageDbPathForTests(file);
      const base = { source: "session-turn" as const, subjectId: "main", model: "m", tokens: TOKENS };
      expect(recordUsageEvent({ ...base, eventKey: "turn:given", poolId: poolId.toUpperCase() })).toBe(true);
      runInTurnUseScope({ unattended: false, outside: false, poolId }, () => {
        expect(recordUsageEvent({ ...base, eventKey: "turn:scoped" })).toBe(true);
      });
      expect(recordUsageEvent({ ...base, eventKey: "turn:none" })).toBe(true);
      const rows = getUsageDb().prepare("SELECT event_key, pool_id FROM usage_events ORDER BY id").all();
      expect(rows).toEqual([
        { event_key: "turn:given", pool_id: poolId },
        { event_key: "turn:scoped", pool_id: poolId },
        { event_key: "turn:none", pool_id: null },
      ]);
    });
  }

  it("records null for a pool that could not be read, given or from the scope", () => {
    setUsageDbPathForTests(file);
    const base = { source: "session-turn" as const, subjectId: "main", model: "m", tokens: TOKENS };
    expect(recordUsageEvent({ ...base, eventKey: "turn:given", poolId: UNREADABLE_ACCOUNT_POOL_ID })).toBe(true);
    runInTurnUseScope({ unattended: false, outside: false, poolId: UNREADABLE_ACCOUNT_POOL_ID }, () => {
      expect(recordUsageEvent({ ...base, eventKey: "turn:scoped" })).toBe(true);
    });
    expect(getUsageDb().prepare("SELECT event_key, pool_id FROM usage_events ORDER BY id").all()).toEqual([
      { event_key: "turn:given", pool_id: null },
      { event_key: "turn:scoped", pool_id: null },
    ]);
  });
});

describe("usage.db upstream_status and error_reason", () => {
  it("adds nullable failure columns to an older store idempotently and stores them only on non-ok calls", () => {
    writeStoreBeforeB5c();
    setUsageDbPathForTests(file);
    expect(columns().get("upstream_status")).toMatchObject({ type: "INTEGER", notnull: 0, dflt_value: null });
    expect(columns().get("error_reason")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    migrateUsageDb(getUsageDb());
    expect(getUsageDb().prepare("SELECT event_key, upstream_status, error_reason FROM usage_events").all()).toEqual([
      { event_key: "turn:old", upstream_status: null, error_reason: null },
    ]);

    const base = { source: "proxy-call" as const, subjectId: "ak_one", model: "kimi/k3.1-pro", tokens: TOKENS };
    expect(
      recordUsageEvent({
        ...base,
        eventKey: "call:err",
        outcome: "error",
        upstreamStatus: 502,
        errorReason: "upstream_5xx",
      }),
    ).toBe(true);
    expect(
      recordUsageEvent({
        ...base,
        eventKey: "call:ok",
        outcome: "ok",
        upstreamStatus: 502,
        errorReason: "should_be_ignored_on_ok",
      }),
    ).toBe(true);
    expect(
      getUsageDb()
        .prepare(
          "SELECT event_key, upstream_status, error_reason FROM usage_events WHERE event_key LIKE 'call:%' ORDER BY id",
        )
        .all(),
    ).toEqual([
      { event_key: "call:err", upstream_status: 502, error_reason: "upstream_5xx" },
      { event_key: "call:ok", upstream_status: null, error_reason: null },
    ]);
  });
});

const TOKENS = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.1 };

// Which account served a call: the hash the route log prints, never the raw profile id. Additive, events only.
describe("usage.db account_ref", () => {
  /** A usage.db as main wrote it just before account_ref: every earlier column, two rows. */
  function writeStoreBeforeAccountRef(): void {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO usage_meta (key, value) VALUES ('imported_api_key_usage', 'done');
      INSERT INTO usage_meta (key, value) VALUES ('metering_changed_at', '1700000000000');
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL, subject_id TEXT NOT NULL,
        session_key TEXT, model TEXT NOT NULL, channel TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0, duration_ms INTEGER, outcome TEXT NOT NULL DEFAULT 'ok',
        streaming INTEGER NOT NULL DEFAULT 0, prompt_chars INTEGER, prompt_msgs INTEGER, prompt_sha TEXT,
        preview TEXT, tool_calls INTEGER NOT NULL DEFAULT 0, event_key TEXT,
        router_auth_index TEXT, router_request_id TEXT, router_provider TEXT, served_model TEXT, pool_id TEXT,
        upstream_status INTEGER, error_reason TEXT
      );
      CREATE TABLE usage_rollups (
        day TEXT NOT NULL, source TEXT NOT NULL, subject_id TEXT NOT NULL, model TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, source, subject_id, model)
      );
      INSERT INTO usage_events (ts, source, subject_id, session_key, model, input_tokens, output_tokens, cost_usd,
                                event_key, served_model, pool_id)
        VALUES (${Date.now()}, 'session-turn', 'main', 'agent:main:main', 'xai/grok-5', 120, 30, 0.01,
                'turn:grok', 'grok-5', 'default');
      INSERT INTO usage_events (ts, source, subject_id, session_key, model, input_tokens, output_tokens, cost_usd,
                                event_key, router_auth_index, router_request_id, router_provider)
        VALUES (${Date.now()}, 'session-turn', 'main', 'agent:main:main', 'cliproxy/claude-opus-5-5', 50, 5, 0.02,
                'turn:router', '3f9a0c4e5b7d1e2a', 'req-1', 'cliproxy');
    `);
    db.close();
  }

  it("adds a nullable account_ref to an older store, keeps every row and value, and is a no-op the second time", () => {
    writeStoreBeforeAccountRef();
    setUsageDbPathForTests(file);
    expect(columns().get("account_ref")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    const before = [...columns().keys()];
    expect(before.at(-1)).toBe("account_ref");
    migrateUsageDb(getUsageDb());
    migrateUsageDb(getUsageDb());
    expect([...columns().keys()]).toEqual(before);
    expect(
      getUsageDb()
        .prepare(
          `SELECT event_key, input_tokens, cost_usd, served_model, pool_id, router_auth_index, router_provider, account_ref
             FROM usage_events ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        event_key: "turn:grok",
        input_tokens: 120,
        cost_usd: 0.01,
        served_model: "grok-5",
        pool_id: "default",
        router_auth_index: null,
        router_provider: null,
        account_ref: null,
      },
      {
        event_key: "turn:router",
        input_tokens: 50,
        cost_usd: 0.02,
        served_model: null,
        pool_id: null,
        router_auth_index: "3f9a0c4e5b7d1e2a",
        router_provider: "cliproxy",
        account_ref: null,
      },
    ]);
    // No index and no rollup column: events only.
    expect(
      getUsageDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '%account_ref%'").all(),
    ).toEqual([]);
    expect(
      (getUsageDb().prepare("PRAGMA table_info(usage_rollups)").all() as Array<{ name: string }>).map((r) => r.name),
    ).not.toContain("account_ref");
    expect(listUsageEvents().total).toBe(2);
  });

  it("stores the hash of the profile id, never the id, and null when none is given", () => {
    setUsageDbPathForTests(file);
    const base = { source: "session-turn" as const, subjectId: "main", model: "xai/grok-5", tokens: TOKENS };
    expect(recordUsageEvent({ ...base, eventKey: "turn:a", accountProfileId: "openai-codex:me@example.com" })).toBe(
      true,
    );
    expect(recordUsageEvent({ ...base, eventKey: "turn:b", accountProfileId: "  " })).toBe(true);
    expect(recordUsageEvent({ ...base, eventKey: "turn:c" })).toBe(true);
    const rows = getUsageDb().prepare("SELECT event_key, account_ref FROM usage_events ORDER BY id").all();
    expect(rows).toEqual([
      { event_key: "turn:a", account_ref: redactIdentifier("openai-codex:me@example.com") },
      { event_key: "turn:b", account_ref: null },
      { event_key: "turn:c", account_ref: null },
    ]);
    expect(JSON.stringify(getUsageDb().prepare("SELECT * FROM usage_events").all())).not.toContain("example.com");
  });
});

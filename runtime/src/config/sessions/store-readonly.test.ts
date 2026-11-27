import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveWhatsAppSentryRecipients } from "../../channels/plugins/whatsapp-sentry.js";
import { getAgentLocalStatuses } from "../../commands/status.agent-local.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { captureEnv } from "../../test-utils/env.js";
import type { PlayerOneConfig } from "../types.js";
import { readSessionStoreOverviewReadOnly, readSessionStoreReadOnly } from "./store-read.js";
import { withReadOnlySessionsDb } from "./store-sqlite-readonly.js";
import { loadSessionStoreSummary } from "./store-summary.js";

function seedMigratedSessionsDb(params: {
  stateDir: string;
  agentId: string;
  rows: Array<{ key: string; updatedAt: number; entry: Record<string, unknown> }>;
  markMigrated?: boolean;
}): { dbPath: string; storePath: string } {
  const dbPath = path.join(params.stateDir, "sessions.db");
  const storePath = path.join(params.stateDir, "agents", params.agentId, "sessions", "sessions.json");
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        agent_id     TEXT NOT NULL,
        session_key  TEXT NOT NULL,
        updated_at   INTEGER NOT NULL DEFAULT 0,
        data_json    TEXT NOT NULL,
        PRIMARY KEY (agent_id, session_key)
      );
      CREATE TABLE IF NOT EXISTS sessions_meta (
        key        TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
    const insert = db.prepare(
      `INSERT OR REPLACE INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)`,
    );
    for (const row of params.rows) {
      insert.run(params.agentId, row.key, row.updatedAt, JSON.stringify({ updatedAt: row.updatedAt, ...row.entry }));
    }
    if (params.markMigrated !== false) {
      db.prepare(`INSERT OR REPLACE INTO sessions_meta (key, value_json) VALUES (?, ?)`).run(
        `migrated_from_json:${params.agentId}`,
        JSON.stringify(new Date().toISOString()),
      );
    }
  } finally {
    db.close();
  }
  return { dbPath, storePath };
}

describe("read-only session store readers on SQLite instances", () => {
  const envSnapshot = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  const tempDirs: string[] = [];

  const makeTempStateDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-store-readonly-"));
    tempDirs.push(dir);
    process.env.PLAYER_ONE_STATE_DIR = dir;
    return dir;
  };

  afterEach(() => {
    envSnapshot.restore();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads sessions from sessions.db on a migrated instance without sessions.json", async () => {
    const stateDir = makeTempStateDir();
    const { storePath } = seedMigratedSessionsDb({
      stateDir,
      agentId: "main",
      rows: [
        {
          key: "agent:main:main",
          updatedAt: 1_700_000_002_000,
          entry: { sessionId: "sess-1", lastChannel: "whatsapp", lastTo: "+15550001111" },
        },
        {
          key: "agent:main:subagent:worker-1",
          updatedAt: 1_700_000_001_000,
          entry: { sessionId: "sess-2" },
        },
        {
          key: "global",
          updatedAt: 1_700_000_003_000,
          entry: { sessionId: "sess-global" },
        },
      ],
    });

    // Confirm sessions.json does not exist on disk (migrated SQLite instance).
    expect(fs.existsSync(storePath)).toBe(false);

    const store = readSessionStoreReadOnly(storePath);
    expect(store["agent:main:main"]).toMatchObject({
      sessionId: "sess-1",
      lastChannel: "whatsapp",
      lastTo: "+15550001111",
    });
    expect(store["agent:main:subagent:worker-1"]).toMatchObject({ sessionId: "sess-2" });

    const summary = loadSessionStoreSummary(storePath);
    expect(summary["agent:main:main"]).toEqual({
      lastChannel: "whatsapp",
      lastTo: "+15550001111",
      updatedAt: 1_700_000_002_000,
    });
    expect(summary["agent:main:subagent:worker-1"]).toEqual({
      updatedAt: 1_700_000_001_000,
    });

    // Filtering by delivery target skips internal/subagent rows in SQL.
    const deliverySummary = loadSessionStoreSummary(storePath, { requireDeliveryTarget: true });
    expect(Object.keys(deliverySummary)).toEqual(["agent:main:main"]);

    // Overview returns exact count and bounded recent entries.
    const countOnly = readSessionStoreOverviewReadOnly(storePath, { recentLimit: 0 });
    expect(countOnly).toEqual({
      count: 2,
      lastUpdatedAt: 1_700_000_002_000,
      recent: {},
    });
    const topOne = readSessionStoreOverviewReadOnly(storePath, { recentLimit: 1 });
    expect(topOne.count).toBe(2);
    expect(topOne.lastUpdatedAt).toBe(1_700_000_002_000);
    expect(Object.keys(topOne.recent)).toEqual(["agent:main:main"]);

    const cfg = {
      agents: { list: [{ id: "main", default: true }] },
      session: { store: storePath },
    } as PlayerOneConfig;

    const localStatus = await getAgentLocalStatuses(cfg);
    expect(localStatus.totalSessions).toBe(2);
    expect(localStatus.agents[0]?.sessionsCount).toBe(2);
    expect(localStatus.agents[0]?.lastUpdatedAt).toBe(1_700_000_002_000);

    const sentry = resolveWhatsAppSentryRecipients(cfg);
    expect(sentry).toEqual({ recipients: ["+15550001111"], source: "session-single" });

    // Read-only opens configure a short busy_timeout so concurrent gateway writes do not force immediate fallback.
    const busyTimeout = withReadOnlySessionsDb(storePath, ({ db }) => {
      const row = db.prepare("PRAGMA busy_timeout;").get() as Record<string, unknown> | undefined;
      return row ? Object.values(row)[0] : undefined;
    });
    expect(busyTimeout).toEqual({ ok: true, value: 200 });
  });

  it("returns empty objects for an empty or missing sessions.db without creating files", () => {
    const missingDir = makeTempStateDir();
    const missingStorePath = path.join(missingDir, "agents", "main", "sessions", "sessions.json");
    expect(readSessionStoreReadOnly(missingStorePath)).toEqual({});
    expect(readSessionStoreOverviewReadOnly(missingStorePath, { recentLimit: 10 })).toEqual({
      count: 0,
      lastUpdatedAt: null,
      recent: {},
    });
    expect(loadSessionStoreSummary(missingStorePath)).toEqual({});
    expect(fs.existsSync(path.join(missingDir, "sessions.db"))).toBe(false);

    const emptyDir = makeTempStateDir();
    const { storePath: emptyStorePath } = seedMigratedSessionsDb({
      stateDir: emptyDir,
      agentId: "main",
      rows: [],
    });
    expect(readSessionStoreReadOnly(emptyStorePath)).toEqual({});
    expect(readSessionStoreOverviewReadOnly(emptyStorePath, { recentLimit: 10 })).toEqual({
      count: 0,
      lastUpdatedAt: null,
      recent: {},
    });
    expect(loadSessionStoreSummary(emptyStorePath)).toEqual({});
  });

  it("falls back to legacy sessions.json when sessions.db is missing or unreadable", () => {
    const stateDir = makeTempStateDir();
    const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        "agent:main:main": {
          sessionId: "sess-json",
          lastChannel: "whatsapp",
          lastTo: "+15550002222",
          updatedAt: 1_700_000_005_000,
        },
      }),
      "utf-8",
    );

    // Missing DB -> JSON fallback.
    expect(readSessionStoreReadOnly(storePath)["agent:main:main"]).toMatchObject({ sessionId: "sess-json" });
    expect(loadSessionStoreSummary(storePath)["agent:main:main"]).toMatchObject({
      lastChannel: "whatsapp",
      lastTo: "+15550002222",
      updatedAt: 1_700_000_005_000,
    });

    // Corrupt/unreadable DB -> JSON fallback without throwing or mutating files.
    fs.writeFileSync(path.join(stateDir, "sessions.db"), "not-a-sqlite-database", "utf-8");
    expect(readSessionStoreReadOnly(storePath)["agent:main:main"]).toMatchObject({ sessionId: "sess-json" });
    expect(loadSessionStoreSummary(storePath)["agent:main:main"]).toMatchObject({
      lastChannel: "whatsapp",
      lastTo: "+15550002222",
    });
  });
});

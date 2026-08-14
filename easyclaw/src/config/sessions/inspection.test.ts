import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { inspectSessionStoreNamespacesSync } from "./inspection.js";
import { resolveStorePath } from "./paths.js";
import {
  closeSessionsDb,
  dbCountEntries,
  dbGetMeta,
  migrationMarkerKey,
  sessionsDbReady,
  setSessionsDbPathForTests,
} from "./sessions-db.js";
import { clearSessionStoreCacheForTest } from "./store.js";

describe("inspectSessionStoreNamespacesSync", () => {
  let root: string;
  let dbFile: string;
  let cfg: OpenClawConfig;
  let env: NodeJS.ProcessEnv;

  const storePath = (agentId: string): string =>
    resolveStorePath(cfg.session?.store, { agentId, env });

  const target = (agentId: string) => {
    const report = inspectSessionStoreNamespacesSync(cfg, { env });
    return { report, target: report.targets.find((item) => item.agentId === agentId)! };
  };

  const seedRawRow = (
    sessionKey: string,
    dataJson: string,
    namespace = "main",
    targetDbFile = dbFile,
  ): void => {
    setSessionsDbPathForTests(targetDbFile);
    expect(sessionsDbReady()).toBe(true);
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(targetDbFile);
    db.prepare(
      "INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)",
    ).run(namespace, sessionKey, 1, dataJson);
    db.close();
    setSessionsDbPathForTests(dbFile);
  };

  const seedRawMarker = (store: string, valueJson: string): void => {
    expect(sessionsDbReady()).toBe(true);
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbFile);
    db.prepare("INSERT OR REPLACE INTO sessions_meta (key, value_json) VALUES (?, ?)").run(
      migrationMarkerKey(store),
      valueJson,
    );
    db.close();
    setSessionsDbPathForTests(dbFile);
  };

  const deleteRawMarker = (store: string): void => {
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbFile);
    db.prepare("DELETE FROM sessions_meta WHERE key = ?").run(migrationMarkerKey(store));
    db.close();
    setSessionsDbPathForTests(dbFile);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-inspection-"));
    dbFile = path.join(root, "sessions.db");
    clearSessionStoreCacheForTest();
    setSessionsDbPathForTests(dbFile);
    env = { ...process.env, OPENCLAW_STATE_DIR: root };
    cfg = {
      session: { store: path.join(root, "agents", "{agentId}", "sessions", "sessions.json") },
      agents: { list: [{ id: "main", default: true }] },
    };
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    setSessionsDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("distinguishes a proven empty namespace from an absent one", () => {
    cfg.agents = { list: [{ id: "main", default: true }, { id: "empty" }] };
    fs.mkdirSync(path.dirname(storePath("empty")), { recursive: true });

    const report = inspectSessionStoreNamespacesSync(cfg, { env });

    expect(report.complete).toBe(true);
    expect(report.targets.find((item) => item.agentId === "main")).toMatchObject({
      state: "absent",
      rowCount: 0,
      migration: "not_needed",
      legacySource: "none",
    });
    expect(report.targets.find((item) => item.agentId === "empty")).toMatchObject({
      state: "empty",
      rowCount: 0,
      migration: "not_needed",
      legacySource: "none",
    });
  });

  it("finds shared database rows even when the old namespace directory is missing", () => {
    seedRawRow("agent:main:one", JSON.stringify({ sessionId: "session-one", updatedAt: 1 }));

    const result = target("main");
    expect(fs.existsSync(path.dirname(storePath("main")))).toBe(false);
    expect(result.report.complete).toBe(true);
    expect(result.target).toMatchObject({ state: "ready", rowCount: 1, migration: "not_needed" });
  });

  it("auto-discovers a canonical database namespace with no config or directory", () => {
    seedRawRow(
      "agent:retired:one",
      JSON.stringify({ sessionId: "retired-session", updatedAt: 1 }),
      "retired",
    );

    const report = inspectSessionStoreNamespacesSync(cfg, { env });
    expect(fs.existsSync(path.dirname(storePath("retired")))).toBe(false);
    expect(report.complete).toBe(true);
    expect(report.targets.find((item) => item.agentId === "retired")).toMatchObject({
      storePath: storePath("retired"),
      namespace: "retired",
      state: "ready",
      rowCount: 1,
    });
  });

  it("blocks an unmapped custom database namespace without exposing it", () => {
    const customNamespace = path.join(root, "custom-session-store");
    seedRawRow(
      "agent:retired:one",
      JSON.stringify({ sessionId: "retired-session", updatedAt: 1 }),
      customNamespace,
    );

    const report = inspectSessionStoreNamespacesSync(cfg, { env });
    expect(report.complete).toBe(false);
    expect(report.discoveryIssues).toContainEqual({ code: "unmapped_db_namespace" });
    expect(JSON.stringify(report.discoveryIssues)).not.toContain(customNamespace);
    expect(report.targets.some((item) => item.namespace === customNamespace)).toBe(false);
  });

  it("reports an unavailable sessions database as blocked, never empty", () => {
    fs.mkdirSync(dbFile);

    const report = inspectSessionStoreNamespacesSync(cfg, { env });
    expect(report.complete).toBe(false);
    expect(report.targets).toEqual([]);
    expect(report.databaseIssues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "db_schema_invalid" })]),
    );
  });

  it("uses the supplied state environment without disturbing the active database", () => {
    const firstStore = storePath("main");
    seedRawRow("agent:main:first", JSON.stringify({ sessionId: "first", updatedAt: 1 }));
    seedRawRow("agent:main:first-two", JSON.stringify({ sessionId: "first-two", updatedAt: 2 }));

    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-inspection-other-"));
    try {
      const otherDbFile = path.join(otherRoot, "sessions.db");
      const otherEnv = { ...process.env, OPENCLAW_STATE_DIR: otherRoot };
      const otherCfg: OpenClawConfig = {
        session: {
          store: path.join(otherRoot, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      };
      seedRawRow(
        "agent:main:second",
        JSON.stringify({ sessionId: "second", updatedAt: 3 }),
        "main",
        otherDbFile,
      );

      const report = inspectSessionStoreNamespacesSync(otherCfg, { env: otherEnv });
      expect(report.complete).toBe(true);
      expect(report.targets.find((item) => item.agentId === "main")).toMatchObject({
        state: "ready",
        rowCount: 1,
      });
      expect(dbCountEntries(firstStore)).toBe(2);
    } finally {
      fs.rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  it("quarantines malformed pre-v3 rows instead of failing the whole store", () => {
    // On v3+ schemas the relationship expression indexes make SQLite reject
    // malformed data_json at write time, so a corrupt row can only predate v3
    // (this case originally seeded one raw and asserted an invalid_data_json
    // report; that row can no longer be written at all). The exposure moved up
    // a layer: unguarded, the v3 CREATE INDEX threw over such a row and took
    // the entire store down. The migration must quarantine the row, keep its
    // bytes, and complete with the healthy rows intact.
    {
      const { DatabaseSync } = requireNodeSqlite();
      const db = new DatabaseSync(dbFile);
      db.exec(`
        CREATE TABLE sessions (
          agent_id     TEXT NOT NULL,
          session_key  TEXT NOT NULL,
          updated_at   INTEGER NOT NULL DEFAULT 0,
          data_json    TEXT NOT NULL,
          PRIMARY KEY (agent_id, session_key)
        );
        CREATE TABLE sessions_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      `);
      const insert = db.prepare(
        "INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)",
      );
      insert.run("main", "agent:main:healthy", 1, JSON.stringify({ sessionId: "ok" }));
      insert.run("main", "agent:main:broken", 1, "{");
      db.close();
    }
    closeSessionsDb();
    setSessionsDbPathForTests(dbFile);
    expect(sessionsDbReady()).toBe(true);

    const result = target("main");
    expect(result.target).toMatchObject({ state: "ready", rowCount: 1 });

    {
      const { DatabaseSync } = requireNodeSqlite();
      const db = new DatabaseSync(dbFile);
      const quarantined = db
        .prepare("SELECT session_key, data_json, reason FROM sessions_quarantine")
        .all();
      db.close();
      expect(quarantined).toEqual([
        { session_key: "agent:main:broken", data_json: "{", reason: "malformed_json" },
      ]);
    }
  });

  it("leaves malformed legacy JSON unmarked and reports migration failure", () => {
    const file = storePath("main");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{");

    const result = target("main");
    expect(result.target).toMatchObject({
      state: "blocked",
      migration: "failed",
      legacySource: "sessions_json",
    });
    expect(result.target.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "legacy_read_failed" })]),
    );
    expect(dbGetMeta(migrationMarkerKey(file))).toBeUndefined();
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(`${file}.premigration.bak`)).toBe(false);
  });

  it("blocks an orphaned premigration backup without a database marker", () => {
    const file = storePath("main");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.premigration.bak`, "{}");

    const result = target("main");
    expect(result.target).toMatchObject({
      state: "blocked",
      migration: "failed",
      legacySource: "premigration_backup",
    });
    expect(result.target.issues).toContainEqual({ code: "backup_without_marker" });
  });

  it("blocks conflicting live and premigration sources without modifying either", () => {
    const file = storePath("main");
    const backupFile = `${file}.premigration.bak`;
    const liveBytes = Buffer.from(
      JSON.stringify({ "agent:main:live": { sessionId: "live-session", updatedAt: 3 } }),
    );
    const backupBytes = Buffer.from(
      JSON.stringify({ "agent:main:backup": { sessionId: "backup-session", updatedAt: 1 } }),
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, liveBytes);
    fs.writeFileSync(backupFile, backupBytes);

    const result = target("main");

    expect(result.target).toMatchObject({
      state: "blocked",
      migration: "failed",
      legacySource: "both",
    });
    expect(result.target.issues).toContainEqual({ code: "legacy_sources_conflict" });
    expect(fs.readFileSync(file)).toEqual(liveBytes);
    expect(fs.readFileSync(backupFile)).toEqual(backupBytes);
    expect(dbCountEntries(file)).toBe(0);
    expect(dbGetMeta(migrationMarkerKey(file))).toBeUndefined();
  });

  it.each([
    ["parseable non-string", JSON.stringify(123)],
    ["malformed", "{"],
  ])("blocks a %s migration marker without modifying the source", (_label, markerValue) => {
    const file = storePath("main");
    const sourceBytes = Buffer.from(
      JSON.stringify({ "agent:main:live": { sessionId: "live-session", updatedAt: 3 } }),
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, sourceBytes);
    seedRawMarker(file, markerValue);

    const result = target("main");
    expect(result.report.complete).toBe(false);
    expect(result.target).toMatchObject({ state: "blocked", rowCount: 0 });
    expect(result.target.issues).toContainEqual({ code: "invalid_migration_marker" });
    expect(fs.readFileSync(file)).toEqual(sourceBytes);
    expect(fs.existsSync(`${file}.premigration.bak`)).toBe(false);
    expect(dbCountEntries(file)).toBe(0);
  });

  it("imports valid legacy JSON through the real facade and reports the migrated namespace", () => {
    const file = storePath("main");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ "agent:main:legacy": { sessionId: "legacy-session", updatedAt: 2 } }),
    );

    const result = target("main");
    expect(result.report.complete).toBe(true);
    expect(result.target).toMatchObject({
      state: "ready",
      rowCount: 1,
      migration: "complete",
      legacySource: "premigration_backup",
    });
    expect(dbGetMeta(migrationMarkerKey(file))).toBeTruthy();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.premigration.bak`)).toBe(true);
  });

  it("revalidates migration evidence on every strict inspection", () => {
    const file = storePath("main");
    const firstBytes = Buffer.from(
      JSON.stringify({ "agent:main:first": { sessionId: "first-session", updatedAt: 1 } }),
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, firstBytes);

    expect(target("main").report.complete).toBe(true);
    expect(fs.readFileSync(`${file}.premigration.bak`)).toEqual(firstBytes);

    deleteRawMarker(file);
    const secondBytes = Buffer.from(
      JSON.stringify({ "agent:main:second": { sessionId: "second-session", updatedAt: 2 } }),
    );
    fs.writeFileSync(file, secondBytes);

    const second = target("main");
    expect(second.report.complete).toBe(false);
    expect(second.target).toMatchObject({ state: "blocked", legacySource: "both" });
    expect(second.target.issues).toContainEqual({ code: "legacy_sources_conflict" });
    expect(fs.readFileSync(file)).toEqual(secondBytes);
    expect(fs.readFileSync(`${file}.premigration.bak`)).toEqual(firstBytes);
  });

  it("blocks colliding custom-template namespaces before importing either source", () => {
    cfg.agents = { list: [{ id: "main", default: true }, { id: "other" }] };
    cfg.session = { store: path.join(root, "custom", "{agentId}.json") };
    const mainFile = storePath("main");
    const otherFile = storePath("other");
    const mainBytes = Buffer.from(
      JSON.stringify({ "agent:main:one": { sessionId: "main-session", updatedAt: 1 } }),
    );
    const otherBytes = Buffer.from(
      JSON.stringify({ "agent:other:one": { sessionId: "other-session", updatedAt: 1 } }),
    );
    fs.mkdirSync(path.dirname(mainFile), { recursive: true });
    fs.writeFileSync(mainFile, mainBytes);
    fs.writeFileSync(otherFile, otherBytes);

    const report = inspectSessionStoreNamespacesSync(cfg, { env });
    expect(report.complete).toBe(false);
    expect(report.targets).toEqual([]);
    expect(report.discoveryIssues).toContainEqual({ code: "namespace_target_collision" });
    expect(fs.readFileSync(mainFile)).toEqual(mainBytes);
    expect(fs.readFileSync(otherFile)).toEqual(otherBytes);
    expect(fs.existsSync(`${mainFile}.premigration.bak`)).toBe(false);
    expect(fs.existsSync(`${otherFile}.premigration.bak`)).toBe(false);
    expect(dbCountEntries(mainFile)).toBe(0);
    expect(dbGetMeta(migrationMarkerKey(mainFile))).toBeUndefined();
  });

  it("read-only preflights a partial database without changing its bytes or schema", () => {
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE unrelated (value TEXT)");
    db.close();
    const beforeBytes = fs.readFileSync(dbFile);
    setSessionsDbPathForTests(dbFile);

    const report = inspectSessionStoreNamespacesSync(cfg, { env });
    expect(report.complete).toBe(false);
    expect(report.targets).toEqual([]);
    expect(report.databaseIssues).toContainEqual({ code: "sessions_table_missing" });
    expect(fs.readFileSync(dbFile)).toEqual(beforeBytes);

    const check = new DatabaseSync(dbFile, { readOnly: true });
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    check.close();
    expect(tables.map((row) => row.name)).toEqual(["unrelated"]);
  });

  it("resolves an additional retired agent through the configured store template", () => {
    const report = inspectSessionStoreNamespacesSync(cfg, {
      env,
      additionalAgentIds: ["retired"],
    });

    expect(report.complete).toBe(true);
    expect(report.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: "retired",
          storePath: storePath("retired"),
          state: "absent",
        }),
      ]),
    );
  });

  it("surfaces invalid target discovery rather than silently dropping it", () => {
    const invalidState = path.join(root, "invalid-state");
    fs.mkdirSync(invalidState, { recursive: true });
    fs.writeFileSync(path.join(invalidState, "agents"), "not a directory");
    cfg.session = {
      store: path.join(invalidState, "agents", "{agentId}", "sessions", "sessions.json"),
    };
    env = { ...env, OPENCLAW_STATE_DIR: path.join(root, "separate-state") };

    const result = target("main");
    expect(result.report.complete).toBe(false);
    expect(result.report.discoveryIssues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "agents_root_unreadable" })]),
    );
    // Fail closed: an unreadable agents root is unverifiable, and claiming
    // "absent" when we cannot look would be an overclaim. The failure itself
    // is surfaced through complete=false and the discovery issue above.
    expect(result.target.state).toBe("blocked");
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import {
  closeSessionsDb,
  dbCountEntries,
  dbGetMeta,
  dbListEntriesWithAcp,
  dbListCombinedEntriesPage,
  dbReadChildKeysByParents,
  dbReadEntriesByParent,
  dbReadEntriesByParents,
  dbReadEntry,
  dbUpsertEntry,
  migrationMarkerKey,
  setSessionsDbPathForTests,
} from "./sessions-db.js";
import {
  inspectSessionStoreLegacyMigration,
  loadSessionStore,
  saveSessionStore,
  updateSessionStoreEntry,
} from "./store.js";
import type { SessionEntry } from "./types.js";

function agentStorePath(root: string, agentId: string): string {
  const dir = path.join(root, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "sessions.json");
}

function entry(sessionId: string, updatedAt: number, extra: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId, updatedAt, ...extra } as SessionEntry;
}

describe("sessions sqlite store", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sess-db-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("round-trips an entry through the DB", async () => {
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, { "agent:main:abc": entry("s1", 100) });
    expect(loadSessionStore(storePath, "test")["agent:main:abc"]?.sessionId).toBe("s1");
    expect(dbReadEntry(storePath, "agent:main:abc")?.sessionId).toBe("s1");
  });

  it("updates a single entry as a point write", async () => {
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, {
      "agent:main:abc": entry("s1", 100, { inputTokens: 1 }),
    });
    const updated = await updateSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:abc",
      update: async () => ({ inputTokens: 42 }),
    });
    expect(updated?.inputTokens).toBe(42);
    expect(loadSessionStore(storePath, "test")["agent:main:abc"]?.inputTokens).toBe(42);
  });

  it("returns null when updating a missing entry", async () => {
    const storePath = agentStorePath(root, "main");
    const result = await updateSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:nope",
      update: async () => ({ inputTokens: 1 }),
    });
    expect(result).toBeNull();
  });

  it("isolates entries by agent namespace", async () => {
    const mainStore = agentStorePath(root, "main");
    const otherStore = agentStorePath(root, "other");
    await saveSessionStore(mainStore, { "agent:main:x": entry("m", 1) });
    await saveSessionStore(otherStore, { "agent:other:y": entry("o", 1) });
    expect(Object.keys(loadSessionStore(mainStore, "test"))).toEqual(["agent:main:x"]);
    expect(Object.keys(loadSessionStore(otherStore, "test"))).toEqual(["agent:other:y"]);
  });

  it("reverse-queries both indexed parent relationship fields across agent stores", async () => {
    const mainStore = agentStorePath(root, "main");
    const otherStore = agentStorePath(root, "other");
    const parentKey = "agent:main:root";
    await saveSessionStore(mainStore, {
      "agent:main:spawned-child": entry("spawned", 3, { spawnedBy: parentKey }),
      "agent:main:unrelated": entry("unrelated", 2),
    });
    await saveSessionStore(otherStore, {
      "agent:other:dashboard-child": entry("dashboard", 4, {
        parentSessionKey: parentKey,
      }),
    });

    expect(
      dbReadEntriesByParent([mainStore, otherStore], parentKey).map((row) => ({
        namespace: row.namespace,
        sessionKey: row.sessionKey,
        sessionId: row.entry.sessionId,
      })),
    ).toEqual([
      {
        namespace: "main",
        sessionKey: "agent:main:spawned-child",
        sessionId: "spawned",
      },
      {
        namespace: "other",
        sessionKey: "agent:other:dashboard-child",
        sessionId: "dashboard",
      },
    ]);
  });

  // A move rewrites reportsTo and leaves spawnedBy as history: every children
  // query reads the place, so the moved row hangs under its new manager only.
  it("finds a moved row under the session it reports to, never the one that started it", async () => {
    const mainStore = agentStorePath(root, "main");
    const oldManager = "agent:main:subagent:old-manager";
    const newManager = "agent:main:subagent:new-manager";
    await saveSessionStore(mainStore, {
      "agent:main:subagent:moved": entry("moved", 3, { spawnedBy: oldManager, reportsTo: newManager }),
      "agent:main:subagent:stayed": entry("stayed", 2, { spawnedBy: oldManager }),
      "agent:main:subagent:blank": entry("blank", 1, { reportsTo: "  ", spawnedBy: newManager }),
    });

    const under = (parent: string) => dbReadEntriesByParent([mainStore], parent).map((row) => row.sessionKey);
    expect(under(newManager)).toEqual(["agent:main:subagent:blank", "agent:main:subagent:moved"]);
    expect(under(oldManager)).toEqual(["agent:main:subagent:stayed"]);

    const childKeys = dbReadChildKeysByParents([mainStore], [oldManager, newManager]);
    expect(childKeys.map((row) => [row.parentKey, row.sessionKey, row.relation])).toEqual([
      [newManager, "agent:main:subagent:blank", "spawnedBy"],
      [newManager, "agent:main:subagent:moved", "reportsTo"],
      [oldManager, "agent:main:subagent:stayed", "spawnedBy"],
    ]);
    expect(dbReadEntriesByParents([mainStore], [oldManager]).map((row) => row.sessionKey)).toEqual([
      "agent:main:subagent:stayed",
    ]);
  });

  it("fills reportsTo once from spawnedBy, else parentSessionKey, keeping one a row already has", async () => {
    const dbFile = path.join(root, "sessions.db");
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, { "agent:main:seed": entry("s0", 1) });
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const raw = (key: string, data: Record<string, unknown>) => {
      const db = new DatabaseSync(dbFile);
      db.prepare(`INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES ('main', ?, 1, ?)`).run(
        key,
        JSON.stringify(data),
      );
      db.close();
    };
    // As a store from before reportsTo: no marker, and rows carry only the old fields.
    const db = new DatabaseSync(dbFile);
    db.exec(`DELETE FROM sessions_meta WHERE key = 'reports_to_filled'`);
    db.close();
    raw("agent:main:subagent:spawned", { sessionId: "s1", updatedAt: 1, spawnedBy: " agent:main:main " });
    raw("agent:main:dashboard:child", { sessionId: "s2", updatedAt: 1, parentSessionKey: "agent:main:main" });
    raw("agent:main:subagent:both", {
      sessionId: "s3",
      updatedAt: 1,
      spawnedBy: "agent:main:subagent:a",
      parentSessionKey: "agent:main:subagent:b",
    });
    raw("agent:main:subagent:moved", {
      sessionId: "s4",
      updatedAt: 1,
      spawnedBy: "agent:main:subagent:a",
      reportsTo: "agent:main:subagent:c",
    });
    raw("agent:main:subagent:blank", { sessionId: "s5", updatedAt: 1, spawnedBy: "   " });

    setSessionsDbPathForTests(dbFile);
    expect(dbReadEntry(storePath, "agent:main:subagent:spawned")?.reportsTo).toBe("agent:main:main");
    expect(dbReadEntry(storePath, "agent:main:dashboard:child")?.reportsTo).toBe("agent:main:main");
    expect(dbReadEntry(storePath, "agent:main:subagent:both")?.reportsTo).toBe("agent:main:subagent:a");
    expect(dbReadEntry(storePath, "agent:main:subagent:moved")?.reportsTo).toBe("agent:main:subagent:c");
    expect(dbReadEntry(storePath, "agent:main:subagent:blank")).not.toHaveProperty("reportsTo");
    expect(dbReadEntry(storePath, "agent:main:seed")).not.toHaveProperty("reportsTo");
    // spawnedBy stays, as history.
    expect(dbReadEntry(storePath, "agent:main:subagent:moved")?.spawnedBy).toBe("agent:main:subagent:a");
    expect(dbGetMeta("reports_to_filled")).toBeDefined();
    closeSessionsDb();

    // Once only: a row written after the marker is left as it is.
    raw("agent:main:subagent:late", { sessionId: "s6", updatedAt: 1, spawnedBy: "agent:main:main" });
    setSessionsDbPathForTests(dbFile);
    expect(dbReadEntry(storePath, "agent:main:subagent:late")).not.toHaveProperty("reportsTo");
    // Its children query still finds it under its lead, from spawnedBy.
    expect(dbReadEntriesByParent([storePath], "agent:main:main").map((row) => row.sessionKey)).toContain(
      "agent:main:subagent:late",
    );
  });

  // The `spawnedBy` filter is the tree visibility a sandboxed agent's tools are
  // held to: a session moved under a manager is that manager's child.
  it("filters sessions.list's spawnedBy by who a row reports to, so a moved session is listed under its new manager", async () => {
    const mainStore = agentStorePath(root, "main");
    const oldManager = "agent:main:subagent:old-manager";
    const newManager = "agent:main:subagent:new-manager";
    await saveSessionStore(mainStore, {
      "agent:main:subagent:moved": entry("moved", 3, { spawnedBy: oldManager, reportsTo: newManager }),
      "agent:main:subagent:stayed": entry("stayed", 2, { spawnedBy: oldManager }),
    });
    const listed = (parent: string) =>
      dbListCombinedEntriesPage({
        namespaces: [{ namespace: "main", agentPrefix: "main" }],
        spawnedBy: [parent],
      }).rows.map((row) => row.sessionKey);
    expect(listed(newManager)).toEqual(["agent:main:subagent:moved"]);
    expect(listed(oldManager)).toEqual(["agent:main:subagent:stayed"]);
  });

  // Arc protocol test 5: the manager of a division is the session started to
  // lead it, so an older build's founder gives the lead to that manager.
  it("moves a division's lead from its founder to the one manager started for it, once", async () => {
    const dbFile = path.join(root, "sessions.db");
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, { "agent:main:seed": entry("s0", 1) });
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const raw = (key: string, data: Record<string, unknown>) => {
      const db = new DatabaseSync(dbFile);
      db.prepare(`INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES ('main', ?, 1, ?)`).run(
        key,
        JSON.stringify(data),
      );
      db.close();
    };
    const db = new DatabaseSync(dbFile);
    db.exec(`DELETE FROM sessions_meta WHERE key = 'division_leads_moved_to_started_managers'`);
    db.close();
    const TOP = "agent:main:main";
    // Test 5's shape: the top chat founded festival-pack by starting its manager.
    raw(TOP, { sessionId: "top", updatedAt: 1, arcTeamsLed: ["festival-pack"] });
    raw("agent:main:subagent:fp", {
      sessionId: "fp",
      updatedAt: 1,
      reportsTo: TOP,
      role: "manager",
      arcTeam: "festival-pack",
    });
    raw("agent:main:subagent:fp-w1", {
      sessionId: "w1",
      updatedAt: 1,
      reportsTo: "agent:main:subagent:fp",
      arcTeam: "festival-pack",
      role: "worker",
    });
    // A founder with its own member in the division beside the one manager keeps it.
    raw("agent:main:subagent:own", {
      sessionId: "o",
      updatedAt: 1,
      arcTeamsLed: ["div-own"],
      reportsTo: "agent:main:other",
    });
    raw("agent:main:subagent:own-m", {
      sessionId: "om",
      updatedAt: 1,
      reportsTo: "agent:main:subagent:own",
      role: "manager",
      arcTeam: "div-own",
    });
    raw("agent:main:subagent:own-w", {
      sessionId: "ow",
      updatedAt: 1,
      reportsTo: "agent:main:subagent:own",
      role: "worker",
      arcTeam: "div-own",
    });
    // The older canonical shape is left: the founder's own division, with a manager in it leading another.
    raw("agent:main:subagent:lead", {
      sessionId: "l",
      updatedAt: 1,
      arcTeamsLed: ["team-arc"],
      reportsTo: "agent:main:other",
    });
    raw("agent:main:subagent:ui", {
      sessionId: "u",
      updatedAt: 1,
      reportsTo: "agent:main:subagent:lead",
      role: "manager",
      arcTeam: "team-arc",
      arcTeamsLed: ["team-ui"],
    });

    setSessionsDbPathForTests(dbFile);
    expect(dbReadEntry(storePath, "agent:main:subagent:fp")?.arcTeamsLed).toEqual(["festival-pack"]);
    expect(dbReadEntry(storePath, TOP)).not.toHaveProperty("arcTeamsLed");
    expect(dbReadEntry(storePath, "agent:main:subagent:fp-w1")).not.toHaveProperty("arcTeamsLed");
    expect(dbReadEntry(storePath, "agent:main:subagent:lead")?.arcTeamsLed).toEqual(["team-arc"]);
    expect(dbReadEntry(storePath, "agent:main:subagent:ui")?.arcTeamsLed).toEqual(["team-ui"]);
    expect(dbReadEntry(storePath, "agent:main:subagent:own")?.arcTeamsLed).toEqual(["div-own"]);
    expect(dbReadEntry(storePath, "agent:main:subagent:own-m")).not.toHaveProperty("arcTeamsLed");
    expect(dbGetMeta("division_leads_moved_to_started_managers")).toBeDefined();
  });

  it("imports a legacy sessions.json once, sets a marker, and backs up the file", async () => {
    const storePath = agentStorePath(root, "main");
    // Pre-seed a legacy file directly, bypassing the store.
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        "agent:main:legacy": { sessionId: "L", updatedAt: 5 },
        "agent:main:two": { sessionId: "T", updatedAt: 6 },
      }),
    );

    // First access triggers the one-time migration.
    const store = loadSessionStore(storePath, "test");
    expect(store["agent:main:legacy"]?.sessionId).toBe("L");
    expect(store["agent:main:two"]?.sessionId).toBe("T");
    expect(dbCountEntries(storePath)).toBe(2);

    // The marker is set and the JSON is renamed to a backup (never deleted).
    expect(dbGetMeta(migrationMarkerKey(storePath))).toBeTruthy();
    expect(fs.existsSync(storePath)).toBe(false);
    expect(fs.existsSync(`${storePath}.premigration.bak`)).toBe(true);

    // A stray sessions.json written after migration is ignored (DB is authority).
    fs.writeFileSync(storePath, JSON.stringify({ "agent:main:stray": { sessionId: "X", updatedAt: 9 } }));
    const after = loadSessionStore(storePath, "test");
    expect(after["agent:main:stray"]).toBeUndefined();
    expect(dbCountEntries(storePath)).toBe(2);
  });

  it("does not replace DB-only rows when an unmarked live legacy source also exists", () => {
    const storePath = agentStorePath(root, "main");
    const databaseEntry = entry("database-only", 10);
    expect(dbUpsertEntry(storePath, "agent:main:database", databaseEntry)).toBe(true);
    const sourceBytes = Buffer.from(
      JSON.stringify({
        "agent:main:legacy": { sessionId: "legacy-only", updatedAt: 5 },
      }),
    );
    fs.writeFileSync(storePath, sourceBytes);

    const loaded = loadSessionStore(storePath, "test");
    expect(loaded["agent:main:database"]?.sessionId).toBe("database-only");
    expect(loaded["agent:main:legacy"]).toBeUndefined();
    expect(dbCountEntries(storePath)).toBe(1);
    // A stored row carries the title columns added when session titles moved
    // into the sessions db; the fixture predates them.
    expect(dbReadEntry(storePath, "agent:main:database")).toEqual({
      ...databaseEntry,
      title: null,
      titleSource: null,
      titleUpdatedAt: null,
    });
    expect(dbGetMeta(migrationMarkerKey(storePath))).toBeUndefined();
    expect(fs.readFileSync(storePath)).toEqual(sourceBytes);
    expect(fs.existsSync(`${storePath}.premigration.bak`)).toBe(false);
    expect(inspectSessionStoreLegacyMigration(storePath)).toMatchObject({
      migration: "failed",
      legacySource: "sessions_json",
      issues: [{ code: "unreconciled_session_store_sources" }],
    });
  });

  it("treats a fresh install (no legacy file) as migrated, not an import", async () => {
    const storePath = agentStorePath(root, "main");
    // No file on disk -- first access just stamps the marker.
    expect(loadSessionStore(storePath, "test")).toEqual({});
    expect(dbGetMeta(migrationMarkerKey(storePath))).toBeTruthy();
    await saveSessionStore(storePath, { "agent:main:new": entry("n", 1) });
    expect(loadSessionStore(storePath, "test")["agent:main:new"]?.sessionId).toBe("n");
  });

  it("upgrades a legacy v1 store to the current schema", () => {
    const dbFile = path.join(root, "legacy-v1.db");
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    const { DatabaseSync } = requireNodeSqlite();

    // Seed a v1-schema DB directly: the old layout carried a `session_id` column
    // and an index on it that no query ever read (transcript resolution +
    // reconcile read sessionId from data_json instead).
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE sessions (
        agent_id     TEXT NOT NULL,
        session_key  TEXT NOT NULL,
        session_id   TEXT,
        updated_at   INTEGER NOT NULL DEFAULT 0,
        data_json    TEXT NOT NULL,
        PRIMARY KEY (agent_id, session_key)
      );
      CREATE INDEX idx_sessions_updated_at ON sessions(agent_id, updated_at);
      CREATE INDEX idx_sessions_session_id ON sessions(agent_id, session_id);
      CREATE TABLE sessions_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      INSERT INTO sessions_meta (key, value_json) VALUES ('schema_version', '1');
      INSERT INTO sessions_meta (key, value_json) VALUES ('migrated_from_json:main', '"x"');
    `);
    seed
      .prepare(`INSERT INTO sessions (agent_id, session_key, session_id, updated_at, data_json) VALUES (?, ?, ?, ?, ?)`)
      .run(
        "main",
        "agent:main:abc",
        "s1",
        100,
        JSON.stringify({
          sessionId: "s1",
          updatedAt: 100,
          parentSessionKey: "agent:main:root",
        }),
      );
    seed.close();

    // Open through the store: migrate() runs the v1->v2 upgrade.
    setSessionsDbPathForTests(dbFile);
    const storePath = agentStorePath(root, "main");
    expect(dbReadEntry(storePath, "agent:main:abc")?.sessionId).toBe("s1");
    expect(dbReadEntriesByParent([storePath], "agent:main:root")[0]?.sessionKey).toBe("agent:main:abc");

    // The obsolete column/index is gone, the JSON relationship indexes exist,
    // and the row data survived the v1 -> current migration.
    closeSessionsDb();
    const check = new DatabaseSync(dbFile);
    const cols = check.prepare(`PRAGMA table_info(sessions)`).all() as Array<{
      name: string;
    }>;
    expect(cols.some((c) => c.name === "session_id")).toBe(false);
    const idx = check
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .all("idx_sessions_session_id");
    expect(idx.length).toBe(0);
    const relationshipIndexes = check
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'index'
           AND name IN ('idx_sessions_spawned_by', 'idx_sessions_parent_session_key')
         ORDER BY name`,
      )
      .all() as Array<{ name: string; sql: string }>;
    expect(relationshipIndexes.map((row) => row.name)).toEqual([
      "idx_sessions_parent_session_key",
      "idx_sessions_spawned_by",
    ]);
    expect(relationshipIndexes.every((row) => row.sql.includes("json_extract"))).toBe(true);

    // v5 (#727): the lookup indexes the gateway session RPCs need so that
    // resolving by sessionId or label, and paging a listing, stop reading every
    // row. The sessionId one is deliberately NOT spelt `idx_sessions_session_id`
    // -- that name belongs to the v2 column index dropped above, and reusing it
    // would make the two indistinguishable here and in a schema dump.
    const lookupIndexes = check
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'index'
           AND name IN ('idx_sessions_session_id_json', 'idx_sessions_label', 'idx_sessions_recency')
         ORDER BY name`,
      )
      .all() as Array<{ name: string; sql: string }>;
    expect(lookupIndexes.map((row) => row.name)).toEqual([
      "idx_sessions_label",
      "idx_sessions_recency",
      "idx_sessions_session_id_json",
    ]);
    for (const row of lookupIndexes.filter((index) => index.name !== "idx_sessions_recency")) {
      expect(row.sql).toContain("json_extract");
    }

    // v6 (#735): the cross-namespace key lookup. The primary key leads with
    // `agent_id`, so `loadSessionMeta`'s fallback for a legacy key that does not
    // name its agent had no index to use and read every namespace instead.
    //
    // A plain column index, so unlike v3 and v5 there is no `json_extract` in it
    // and no malformed-blob hazard. It is created when ABSENT rather than when
    // `current < 6`, because another lane adds its own index-only step to this
    // file in the same round: two lanes bumping one counter means whichever
    // merges second numbers its step below a store that has already migrated
    // past it, and its index is then never created on a tenant.
    const keyIndex = check
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'index' AND name = 'idx_sessions_session_key'`,
      )
      .get() as { name: string; sql: string } | undefined;
    expect(keyIndex?.name).toBe("idx_sessions_session_key");
    expect(keyIndex?.sql).not.toContain("json_extract");

    // The transcript-path lookup's own index. This one DOES evaluate
    // `json_extract` over every row, so it takes the v3/v5 quarantine-and-retry
    // and degrades to "absent" rather than failing `open()`.
    const sessionFileIndex = check
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'index' AND name = 'idx_sessions_session_file_json'`,
      )
      .get() as { name: string; sql: string } | undefined;
    expect(sessionFileIndex?.name).toBe("idx_sessions_session_file_json");
    expect(sessionFileIndex?.sql).toContain("json_extract");

    // v7: the partial index the ACP startup scan reads through. Expression
    // index, so it takes the quarantine-and-retry too.
    const acpIndex = check
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'index' AND name = 'idx_sessions_acp'`,
      )
      .get() as { name: string; sql: string } | undefined;
    expect(acpIndex?.name).toBe("idx_sessions_acp");
    expect(acpIndex?.sql).toContain("json_extract(data_json, '$.acp') IS NOT NULL");

    const ver = check.prepare(`SELECT value_json FROM sessions_meta WHERE key = 'schema_version'`).get() as {
      value_json: string;
    };
    expect(Number(JSON.parse(ver.value_json))).toBe(10);

    // v9: the lead index every children query reads.
    const leadIndex = check
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_lead'`)
      .get() as { sql: string } | undefined;
    expect(leadIndex?.sql).toContain("'$.reportsTo'");
    check.close();
  });

  it("renames a row's arcRole to role once, keeping a role a row already has, and never again", async () => {
    // The unified role (2026-11-11): role is a core field and the stored Arc
    // role is renamed to it with no alias, so nothing reads the old name.
    const dbFile = path.join(root, "sessions.db");
    const storePath = agentStorePath(root, "main");
    await saveSessionStore(storePath, { "agent:main:seed": entry("s0", 1) });
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const raw = (key: string, data: Record<string, unknown>) => {
      const db = new DatabaseSync(dbFile);
      db.prepare(`INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES ('main', ?, 1, ?)`).run(
        key,
        JSON.stringify(data),
      );
      db.close();
    };
    const stored = (key: string) => {
      const db = new DatabaseSync(dbFile);
      const row = db.prepare(`SELECT data_json FROM sessions WHERE session_key = ?`).get(key) as { data_json: string };
      db.close();
      return JSON.parse(row.data_json) as Record<string, unknown>;
    };
    // As a store from before the rename: the rows carry arcRole and no marker is set.
    const db = new DatabaseSync(dbFile);
    db.exec(`DELETE FROM sessions_meta WHERE key = 'arc_role_renamed_to_role'`);
    db.close();
    raw("agent:main:lead", { sessionId: "s1", updatedAt: 1, arcTeam: "team-arc", arcRole: "manager" });
    raw("agent:main:both", { sessionId: "s2", updatedAt: 1, role: "specialist", arcRole: "worker" });

    setSessionsDbPathForTests(dbFile);
    expect(dbReadEntry(storePath, "agent:main:lead")).toMatchObject({ arcTeam: "team-arc", role: "manager" });
    closeSessionsDb();
    expect(stored("agent:main:lead")).not.toHaveProperty("arcRole");
    expect(stored("agent:main:both")).toEqual({ sessionId: "s2", updatedAt: 1, role: "specialist" });
    expect(stored("agent:main:seed")).not.toHaveProperty("role");

    // Once only: a row written with the old name after the marker is left as it is.
    raw("agent:main:late", { sessionId: "s3", updatedAt: 1, arcRole: "manager" });
    setSessionsDbPathForTests(dbFile);
    expect(dbReadEntry(storePath, "agent:main:late")).not.toHaveProperty("role");
    expect(dbGetMeta("arc_role_renamed_to_role")).toBeDefined();
  });

  it("lists the rows that carry acp through the partial index, per namespace", async () => {
    const opsStore = agentStorePath(root, "ops");
    const otherStore = agentStorePath(root, "other");
    const acp: NonNullable<SessionEntry["acp"]> = {
      backend: "acpx",
      agent: "ops",
      runtimeSessionName: "ops-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 100,
    };
    await saveSessionStore(opsStore, {
      "agent:ops:acp:s3": entry("s3", 300, { acp }),
      "agent:ops:plain": entry("s2", 200),
      "agent:ops:acp:s1": entry("s1", 100, { acp }),
    });
    await saveSessionStore(otherStore, { "agent:other:acp:o1": entry("o1", 50, { acp }) });

    expect(dbListEntriesWithAcp(opsStore).map((row) => row.sessionKey)).toEqual([
      "agent:ops:acp:s1",
      "agent:ops:acp:s3",
    ]);
    expect(dbListEntriesWithAcp(opsStore)[0]?.entry.acp?.runtimeSessionName).toBe("ops-1");
    expect(dbListEntriesWithAcp(otherStore).map((row) => row.sessionKey)).toEqual(["agent:other:acp:o1"]);

    // The plan is pinned: on a tenant the partial index is the whole point,
    // the alternative being a page walk of every row in the namespace.
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const check = new DatabaseSync(path.join(root, "sessions.db"));
    const plan = check
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT session_key FROM sessions
          WHERE agent_id = ? AND json_extract(data_json, '$.acp') IS NOT NULL
          ORDER BY session_key ASC`,
      )
      .all("ops") as Array<{ detail: string }>;
    check.close();
    expect(plan.map((row) => row.detail).join("\n")).toContain("idx_sessions_acp");
  });

  it("self-heals a stale 0-byte sessions.db (the k8s root-placeholder case)", async () => {
    const storePath = agentStorePath(root, "main");
    const dbFile = path.join(root, "sessions.db");
    closeSessionsDb();
    // Simulate the placeholder seen on a fresh k8s deploy: a 0-byte, unwritable
    // sessions.db created by a root process before the runtime's user could.
    fs.writeFileSync(dbFile, "");
    try {
      fs.chmodSync(dbFile, 0o444);
    } catch {
      // chmod is a no-op on some platforms; the 0-byte case is still exercised
    }
    // The store must recreate it and work, not fail-open permanently.
    await saveSessionStore(storePath, { "agent:main:x": entry("s", 1) });
    expect(loadSessionStore(storePath, "test")["agent:main:x"]?.sessionId).toBe("s");
    expect(fs.statSync(dbFile).size).toBeGreaterThan(0);
  });
});

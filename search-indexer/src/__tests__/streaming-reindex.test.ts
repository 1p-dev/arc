import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSchema, openDatabase, readIndexVersion, writeIndexVersion, CURRENT_INDEX_VERSION } from "../db.js";
import type { Database } from "../db.js";
import { createServer } from "../server.js";
import { listDistinctScopeKeys, loadScopeMarkers, upsertDocumentRows } from "../tracking.js";
import { stripInjectedContext } from "../sources/openclaw.js";
import { toFtsQuery } from "../server.js";
import type { SearchIndexerConfig } from "../config.js";

type MsgSpec = string | { role: string; text: string };

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

// ---------------------------------------------------------------------------
// Marker / orphan-sweep helpers
// ---------------------------------------------------------------------------

describe("tracking marker helpers", () => {
  it("loadScopeMarkers returns one staleness_key per scope for a type", async () => {
    const { db } = makeDb();
    try {
      await upsertDocumentRows({
        db,
        documents: [
          { id: "session:a", type: "session", source_id: "a", title: "A", body: "", scope_key: "session:a", staleness_key: "10:111" },
          { id: "session:b", type: "session", source_id: "b", title: "B", body: "", scope_key: "session:b", staleness_key: "20:222" },
          { id: "job:1", type: "job", source_id: "1", title: "J", body: "", scope_key: "job:1", staleness_key: "x" },
        ],
      });

      const markers = loadScopeMarkers(db, "session");
      expect(markers.get("session:a")).toBe("10:111");
      expect(markers.get("session:b")).toBe("20:222");
      expect(markers.has("job:1")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("listDistinctScopeKeys returns every distinct scope", async () => {
    const { db } = makeDb();
    try {
      await upsertDocumentRows({
        db,
        documents: [
          { id: "m1", type: "session_message", source_id: "a:0", title: "", body: "x", scope_key: "session:a" },
          { id: "m2", type: "session_message", source_id: "a:1", title: "", body: "y", scope_key: "session:a" },
          { id: "job:1", type: "job", source_id: "1", title: "J", body: "", scope_key: "job:1" },
        ],
      });
      expect(new Set(listDistinctScopeKeys(db))).toEqual(new Set(["session:a", "job:1"]));
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Streaming reindex: delta skip-by-rev, change detection, orphan sweep
// ---------------------------------------------------------------------------

describe("streaming reindex", () => {
  it("full reindex stamps the transcript rev and delta skips an unchanged session", async () => {
    const env = makeOpenClawFixture({
      "telegram:123": ["hello there", "how can I help?"],
    });
    const { db } = makeDb();
    try {
      const server = createServer({ config: env.config, db });

      const full = await server.runFullReindex();
      expect(full.indexed).toBeGreaterThan(0);
      expect(sessionDocCount(db)).toBe(1);
      expect(messageDocCount(db)).toBe(2);

      // The parent doc's staleness_key must equal the transcript's current rev.
      const stored = loadScopeMarkers(db, "session").get("session:telegram:123");
      expect(stored).toBe(env.rev("telegram:123"));

      // Nothing changed -> delta sweep skips, no writes.
      const delta = await server.runDeltaReindex();
      expect(delta.skipped).toBe(true);
      expect(delta.indexed).toBe(0);
      expect(delta.deleted).toBe(0);
    } finally {
      db.close();
    }
  });

  it("delta reindex re-indexes a session after its transcript changes", async () => {
    const env = makeOpenClawFixture({ "telegram:123": ["first"] });
    const { db } = makeDb();
    try {
      const server = createServer({ config: env.config, db });
      await server.runFullReindex();
      expect(messageDocCount(db)).toBe(1);

      // Append a message: size (and mtime) change, so the rev changes.
      env.appendMessage("telegram:123", "second");

      const delta = await server.runDeltaReindex();
      expect(delta.indexed).toBeGreaterThan(0);
      expect(messageDocCount(db)).toBe(2);
      expect(loadScopeMarkers(db, "session").get("session:telegram:123")).toBe(env.rev("telegram:123"));
    } finally {
      db.close();
    }
  });

  it("delta reindex removes a session that disappeared from the store (orphan sweep)", async () => {
    const env = makeOpenClawFixture({
      "telegram:123": ["keep me"],
      "telegram:456": ["delete me"],
    });
    const { db } = makeDb();
    try {
      const server = createServer({ config: env.config, db });
      await server.runFullReindex();
      expect(sessionDocCount(db)).toBe(2);

      env.removeSession("telegram:456");

      const delta = await server.runDeltaReindex();
      expect(delta.deleted).toBeGreaterThan(0);
      expect(sessionDocCount(db)).toBe(1);
      expect(listDistinctScopeKeys(db)).toContain("session:telegram:123");
      expect(listDistinctScopeKeys(db)).not.toContain("session:telegram:456");
    } finally {
      db.close();
    }
  });

  it("full reindex excludes a current chat generation found only in easy.db Trash", async () => {
    const env = makeOpenClawFixture({
      "telegram:active": ["keep me"],
      "telegram:trashed": ["hide me"],
    });
    env.trashSession("telegram:trashed");
    const { db } = makeDb();
    try {
      await createServer({ config: env.config, db }).runFullReindex();

      expect(sessionDocCount(db)).toBe(1);
      expect(listDistinctScopeKeys(db)).toContain("session:telegram:active");
      expect(listDistinctScopeKeys(db)).not.toContain("session:telegram:trashed");
    } finally {
      db.close();
    }
  });

  it("delta removes the trashed generation without hiding a newer live generation", async () => {
    const env = makeOpenClawFixture({
      "telegram:trashed": ["remove me"],
      "telegram:regenerated": ["new generation"],
    });
    const { db } = makeDb();
    try {
      const server = createServer({ config: env.config, db });
      await server.runFullReindex();
      expect(sessionDocCount(db)).toBe(2);

      env.trashSession("telegram:trashed");
      env.trashSession("telegram:regenerated", "older-generation");
      env.appendMessage("telegram:regenerated", "still searchable");

      const delta = await server.runDeltaReindex();
      expect(delta.deleted).toBeGreaterThan(0);
      expect(sessionDocCount(db)).toBe(1);
      expect(messageDocCount(db)).toBe(2);
      expect(listDistinctScopeKeys(db)).not.toContain("session:telegram:trashed");
      expect(listDistinctScopeKeys(db)).toContain("session:telegram:regenerated");
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Relevance: tool-result skipping, readable titles, OR recall fallback
// ---------------------------------------------------------------------------

describe("search relevance", () => {
  it("does not index tool-result messages and titles message hits with the chat name", async () => {
    const env = makeOpenClawFixture({
      "telegram:900": [
        { role: "user", text: "please refund the customer" },
        { role: "toolResult", text: "refund executed refund refund refund noise" },
        { role: "assistant", text: "done, refunded" },
      ],
    });
    const { db } = makeDb();
    try {
      await createServer({ config: env.config, db }).runFullReindex();

      const msgs = db.prepare(
        "SELECT title, message_role FROM search_documents WHERE type='session_message' AND session_key='telegram:900'",
      ).all() as Array<{ title: string; message_role: string }>;
      // user + assistant only -- the toolResult message is skipped.
      expect(msgs.length).toBe(2);
      expect(msgs.some((m) => (m.message_role ?? "").toLowerCase() === "toolresult")).toBe(false);

      const sessionTitle = (db.prepare(
        "SELECT title FROM search_documents WHERE type='session' AND session_key='telegram:900'",
      ).get() as { title: string }).title;
      // Hits are titled by the chat name, not "role #n (<uuid>)".
      expect(sessionTitle).toBe("please refund the customer");
      expect(msgs.every((m) => m.title === sessionTitle)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("a full reindex re-upserts existing docs even when the staleness marker is unchanged", async () => {
    // Regression: a document-shape change (e.g. new titles) is not reflected in the
    // staleness_key, so a full rebuild must force re-upsert rather than skip unchanged keys.
    const env = makeOpenClawFixture({ "telegram:902": [{ role: "user", text: "hello world" }] });
    const { db } = makeDb();
    const server = createServer({ config: env.config, db });
    try {
      await server.runFullReindex();
      const row = db.prepare(
        "SELECT doc_id, title FROM search_documents WHERE type='session_message' AND session_key='telegram:902'",
      ).get() as { doc_id: string; title: string };
      expect(row.title).toBe("hello world");

      // Simulate a pre-existing row with an old title but unchanged staleness marker.
      db.prepare("UPDATE search_documents SET title='OLD GARBAGE' WHERE doc_id=?").run(row.doc_id);
      await server.runFullReindex();

      const after = db.prepare("SELECT title FROM search_documents WHERE doc_id=?").get(row.doc_id) as { title: string };
      expect(after.title).toBe("hello world");
    } finally {
      db.close();
    }
  });

  it("finds a multi-word query via the OR recall fallback when strict AND would miss", async () => {
    const env = makeOpenClawFixture({
      "telegram:901": [{ role: "user", text: "the quarterly invoice was sent today" }],
    });
    const { db } = makeDb();
    const server = createServer({ config: env.config, db });
    try {
      await server.runFullReindex();
      // "invoice payment": AND needs both terms (doc has only "invoice") -> 0; OR finds it.
      const hits = await searchViaHttp(server, "invoice payment");
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.some((h) => h.session_key === "telegram:901")).toBe(true);
    } finally {
      await closeServer(server);
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Query tokenisation + injected-metadata stripping
// ---------------------------------------------------------------------------

describe("stripInjectedContext", () => {
  it("removes injected (untrusted metadata) JSON blocks, keeping the real text", () => {
    const raw = [
      "Conversation info (untrusted metadata):",
      "```json",
      '{ "message_id": "79", "sender": "West" }',
      "```",
      "",
      "Sender (untrusted metadata):",
      "```json",
      '{ "id": "555000123" }',
      "```",
      "",
      "Test the mission",
    ].join("\n");
    expect(stripInjectedContext(raw)).toBe("Test the mission");
  });

  it("leaves ordinary text untouched", () => {
    expect(stripInjectedContext("just a normal message")).toBe("just a normal message");
  });
});

describe("toFtsQuery", () => {
  it("does not prefix-wildcard a short/numeric trailing token (the #1 garbage fix)", () => {
    // "#1" -> bare "1"; must be exact, never "1*" (which matches every 1-prefixed token).
    expect(toFtsQuery("mission #1")).toBe('"mission" "1"');
  });

  it("prefix-wildcards a substantial trailing token", () => {
    expect(toFtsQuery("deploy gatewa")).toBe('"deploy" "gatewa"*');
  });

  it("ORs terms in orMode", () => {
    expect(toFtsQuery("invoice payment", true)).toBe('"invoice" OR "payment"*');
  });
});

// ---------------------------------------------------------------------------
// Index schema version (v2 self-healing reindex gate)
// ---------------------------------------------------------------------------

describe("index version", () => {
  it("round-trips and starts at 0 on a fresh DB", () => {
    const { db } = makeDb();
    try {
      expect(readIndexVersion(db)).toBe(0);
      writeIndexVersion(db, CURRENT_INDEX_VERSION);
      expect(readIndexVersion(db)).toBe(CURRENT_INDEX_VERSION);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function searchViaHttp(server: ReturnType<typeof createServer>, query: string): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    server.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      http.get(`http://127.0.0.1:${port}/search?q=${encodeURIComponent(query)}`, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          try {
            resolve((JSON.parse(body).hits ?? []) as Array<Record<string, unknown>>);
          } catch (e) {
            reject(e);
          }
        });
      }).on("error", reject);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeDb(): { db: Database } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-stream-"));
  tempDirs.add(dir);
  const db = openDatabase(path.join(dir, "search.db"));
  ensureSchema(db);
  return { db };
}

type Fixture = {
  config: SearchIndexerConfig;
  rev: (sessionKey: string) => string;
  appendMessage: (sessionKey: string, text: string) => void;
  removeSession: (sessionKey: string) => void;
  trashSession: (sessionKey: string, sessionId?: string) => void;
};

// ---------------------------------------------------------------------------
// Session store backend: read the gateway's SQLite store (post-migration)
// ---------------------------------------------------------------------------

describe("session store backend (sessions.db)", () => {
  it("full reindex enumerates sessions from sessions.db", async () => {
    // Regression: after the gateway moved its session store to SQLite and renamed
    // sessions.json away, the indexer (which read sessions.json) saw 0 sessions and
    // search went blank. It must now read the live store.
    const env = makeOpenClawFixture(
      { "telegram:123": ["mikrotik router setup", "all sorted"] },
      { store: "db" },
    );
    const { db } = makeDb();
    try {
      const server = createServer({ config: env.config, db });
      const full = await server.runFullReindex();
      expect(full.indexed).toBeGreaterThan(0);
      expect(sessionDocCount(db)).toBe(1);
      expect(messageDocCount(db)).toBe(2);
      expect(loadScopeMarkers(db, "session").get("session:telegram:123")).toBe(
        env.rev("telegram:123"),
      );
    } finally {
      db.close();
    }
  });

  it("never writes to sessions.db (read-only): file is byte-identical after reindex", async () => {
    const env = makeOpenClawFixture({ "telegram:9": ["hi"] }, { store: "db" });
    const { db } = makeDb();
    try {
      const dbFile = path.join(env.config.openclawStateDir, "sessions.db");
      const before = fs.statSync(dbFile);
      const server = createServer({ config: env.config, db });
      await server.runFullReindex();
      await server.runDeltaReindex();
      const after = fs.statSync(dbFile);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    } finally {
      db.close();
    }
  });

  it("delta orphan-sweep drops a session removed from sessions.db", async () => {
    const env = makeOpenClawFixture(
      { "telegram:123": ["keep me"], "telegram:456": ["delete me"] },
      { store: "db" },
    );
    const { db } = makeDb();
    try {
      const server = createServer({ config: env.config, db });
      await server.runFullReindex();
      expect(sessionDocCount(db)).toBe(2);

      env.removeSession("telegram:456");
      await server.runDeltaReindex();
      expect(sessionDocCount(db)).toBe(1);
    } finally {
      db.close();
    }
  });
});

/**
 * Build a minimal openclaw state dir with a `main` agent session store + transcripts.
 *
 * `opts.store` selects the store backend the indexer must read:
 *   - "json" (default): the legacy per-agent `sessions.json` blob.
 *   - "db": the post-migration shared SQLite store at `<stateDir>/sessions.db`,
 *     matching the gateway schema. Use this to exercise the live store path.
 */
function makeOpenClawFixture(
  sessions: Record<string, MsgSpec[]>,
  opts?: { store?: "json" | "db" },
): Fixture {
  const storeKind = opts?.store ?? "json";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-oc-"));
  tempDirs.add(root);

  const stateDir = path.join(root, "state");
  const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });

  const configPath = path.join(root, "openclaw.json");
  fs.writeFileSync(configPath, "{}");

  const store: Record<string, { sessionId: string; updatedAt: number }> = {};
  let sessionSeq = 0;
  const sessionIdFor = new Map<string, string>();

  const lineFor = (m: MsgSpec): string =>
    typeof m === "string"
      ? JSON.stringify({ message: { role: "user", content: m } })
      : JSON.stringify({ message: { role: m.role, content: m.text } });

  const writeTranscript = (sessionId: string, msgs: MsgSpec[]): void => {
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), msgs.map(lineFor).join("\n") + "\n");
  };

  const jsonStorePath = path.join(sessionsDir, "sessions.json");
  const sessionsDbPath = path.join(stateDir, "sessions.db");

  // Persist the current `store` map into the selected backend. The SQLite branch
  // mirrors the gateway schema (agent_id, session_key, updated_at, data_json).
  const writeStore = (): void => {
    if (storeKind === "db") {
      const seed = openDatabase(sessionsDbPath);
      try {
        seed.exec(
          `CREATE TABLE IF NOT EXISTS sessions (
             agent_id    TEXT NOT NULL,
             session_key TEXT NOT NULL,
             updated_at  INTEGER NOT NULL DEFAULT 0,
             data_json   TEXT NOT NULL,
             PRIMARY KEY (agent_id, session_key)
           );`,
        );
        seed.exec("DELETE FROM sessions");
        const insert = seed.prepare(
          "INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)",
        );
        for (const [sessionKey, entry] of Object.entries(store)) {
          insert.run("main", sessionKey, entry.updatedAt, JSON.stringify(entry));
        }
      } finally {
        seed.close();
      }
    } else {
      fs.writeFileSync(jsonStorePath, JSON.stringify(store));
    }
  };

  for (const [sessionKey, msgs] of Object.entries(sessions)) {
    const sessionId = `s${sessionSeq++}`;
    sessionIdFor.set(sessionKey, sessionId);
    store[sessionKey] = { sessionId, updatedAt: 100 + sessionSeq };
    writeTranscript(sessionId, msgs);
  }
  writeStore();

  const config: SearchIndexerConfig = {
    port: 0,
    apiKey: "",
    dbPath: path.join(root, "unused.db"),
    openclawConfigPath: configPath,
    openclawStateDir: stateDir,
    easyDbPath: path.join(stateDir, "easy.db"),
    pluginDbPath: path.join(root, "no-plugin.db"),
    workspaceBasePath: path.join(root, "no-workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
  };

  return {
    config,
    rev: (sessionKey) => {
      const sessionId = sessionIdFor.get(sessionKey)!;
      const stat = fs.statSync(path.join(sessionsDir, `${sessionId}.jsonl`));
      return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    },
    appendMessage: (sessionKey, text) => {
      const sessionId = sessionIdFor.get(sessionKey)!;
      fs.appendFileSync(
        path.join(sessionsDir, `${sessionId}.jsonl`),
        JSON.stringify({ message: { role: "user", content: text } }) + "\n",
      );
    },
    removeSession: (sessionKey) => {
      delete store[sessionKey];
      writeStore();
    },
    trashSession: (sessionKey, sessionId) => {
      const generation = sessionId ?? sessionIdFor.get(sessionKey)!;
      const trashDb = openDatabase(config.easyDbPath);
      try {
        trashDb.exec(`
          CREATE TABLE IF NOT EXISTS easy_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          INSERT OR IGNORE INTO easy_meta (key, value)
          VALUES ('chat_catalogue_trash_from_legacy_v2', '{}');
          CREATE TABLE IF NOT EXISTS trash_index (
            entityType TEXT NOT NULL,
            entityKey TEXT NOT NULL,
            parentKey TEXT,
            parentRelation TEXT,
            projectId TEXT NOT NULL,
            title TEXT,
            deletedAt TEXT NOT NULL,
            snapshotVersion INTEGER NOT NULL,
            snapshotJson TEXT NOT NULL,
            PRIMARY KEY (entityType, entityKey)
          );
        `);
        trashDb.prepare(
          `INSERT OR REPLACE INTO trash_index
             (entityType, entityKey, parentKey, parentRelation, projectId, title,
              deletedAt, snapshotVersion, snapshotJson)
           VALUES ('chat', ?, NULL, NULL, 'test-project', NULL, ?, 1, ?)`,
        ).run(
          sessionKey,
          "2026-07-18T00:00:00.000Z",
          JSON.stringify({
            version: 1,
            sessionKey,
            agentId: "main",
            capturedAt: "2026-07-18T00:00:00.000Z",
            currentSessionId: generation,
          }),
        );
      } finally {
        trashDb.close();
      }
    },
  };
}

function sessionDocCount(db: Database): number {
  return countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE type = 'session'");
}

function messageDocCount(db: Database): number {
  return countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE type = 'session_message'");
}

function countRows(db: Database, sql: string): number {
  const row = db.prepare(sql).get() as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

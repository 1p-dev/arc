import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSchema, openDatabase } from "../db.js";
import type { Database } from "../db.js";
import { createServer } from "../server.js";
import { listDistinctScopeKeys, loadScopeMarkers, upsertDocumentRows } from "../tracking.js";
import type { SearchIndexerConfig } from "../config.js";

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
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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
};

/** Build a minimal openclaw state dir with a `main` agent session store + transcripts. */
function makeOpenClawFixture(sessions: Record<string, string[]>): Fixture {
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

  const writeTranscript = (sessionId: string, texts: string[]): void => {
    const lines = texts.map((text) => JSON.stringify({ message: { role: "user", content: text } }));
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
  };

  for (const [sessionKey, texts] of Object.entries(sessions)) {
    const sessionId = `s${sessionSeq++}`;
    sessionIdFor.set(sessionKey, sessionId);
    store[sessionKey] = { sessionId, updatedAt: 100 + sessionSeq };
    writeTranscript(sessionId, texts);
  }
  const storePath = path.join(sessionsDir, "sessions.json");
  fs.writeFileSync(storePath, JSON.stringify(store));

  const config: SearchIndexerConfig = {
    port: 0,
    apiKey: "",
    dbPath: path.join(root, "unused.db"),
    openclawConfigPath: configPath,
    openclawStateDir: stateDir,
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
      fs.writeFileSync(storePath, JSON.stringify(store));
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

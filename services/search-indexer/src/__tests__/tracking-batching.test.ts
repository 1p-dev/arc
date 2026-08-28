import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSchema, openDatabase } from "../db.js";
import {
  beginRun,
  classifyDocumentsToUpsert,
  completeRun,
  deleteDocumentsByType,
  deleteStaleDocumentRows,
  deleteScopeRows,
  deleteSyncCursor,
  listSessionScopesNotSeen,
  loadScopeDocumentStates,
  readSyncCursor,
  recordRunProgress,
  upsertDocumentRows,
  writeSyncCursor,
} from "../tracking.js";
import type { Database } from "../db.js";
import type { SearchDocument } from "../types.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

describe("run progress reporting", () => {
  it("publishes counters mid-run and leaves a completed run's final counts alone", () => {
    const db = createTestDb();
    try {
      beginRun({ db, runId: "run-1", runType: "full", source: "all" });
      const opening = readRun(db, "run-1");
      expect(opening.status).toBe("running");
      expect(opening.processed_count).toBe(0);
      expect(opening.progress_at).toEqual(expect.any(String));

      recordRunProgress({ db, runId: "run-1", stats: { processed: 40, upserted: 30, deleted: 2, errors: 1 } });
      const midRun = readRun(db, "run-1");
      expect(midRun.status).toBe("running");
      expect(midRun.processed_count).toBe(40);
      expect(midRun.upserted_count).toBe(30);
      expect(midRun.deleted_count).toBe(2);
      expect(midRun.error_count).toBe(1);

      completeRun({
        db,
        runId: "run-1",
        status: "done",
        stats: { processed: 90, upserted: 70, deleted: 5, errors: 1 },
      });

      // A straggling reporter must never roll a finished run back to a mid-run snapshot,
      // which would leave the record claiming less work than the run actually did.
      recordRunProgress({ db, runId: "run-1", stats: { processed: 40, upserted: 30, deleted: 2, errors: 1 } });
      const finished = readRun(db, "run-1");
      expect(finished.status).toBe("done");
      expect(finished.processed_count).toBe(90);
      expect(finished.upserted_count).toBe(70);
      expect(finished.deleted_count).toBe(5);
    } finally {
      db.close();
    }
  });
});

describe("batched delete helpers", () => {
  it("deleteScopeRows removes only matching scope documents and returns the deleted count", async () => {
    const db = createTestDb();
    try {
      await seedDocuments(db, [
        ...makeDocuments(220, { prefix: "scope-a", scope_key: "workspace:a", type: "workspace_file" }),
        ...makeDocuments(3, { prefix: "scope-b", scope_key: "workspace:b", type: "workspace_file" }),
      ]);

      const deleted = await deleteScopeRows({ db, scopeKey: "workspace:a" });

      expect(deleted).toBe(220);
      expect(countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE scope_key = ?", ["workspace:a"])).toBe(0);
      expect(countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE scope_key = ?", ["workspace:b"])).toBe(3);
    } finally {
      db.close();
    }
  });

  it("deleteDocumentsByType removes matching types across multiple batches", async () => {
    const db = createTestDb();
    try {
      await seedDocuments(db, [
        ...makeDocuments(205, { prefix: "session", type: "session_message", scope_key: "session:1" }),
        ...makeDocuments(5, { prefix: "job", type: "job", scope_key: "jobs:1" }),
      ]);

      const deleted = await deleteDocumentsByType({ db, types: ["session_message"] });

      expect(deleted).toBe(205);
      expect(countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE type = ?", ["session_message"])).toBe(0);
      expect(countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE type = ?", ["job"])).toBe(5);
    } finally {
      db.close();
    }
  });

  it("scope replace planning only upserts changed docs and deletes stale docs", async () => {
    const db = createTestDb();
    try {
      await seedDocuments(db, [
        ...makeDocuments(3, { prefix: "scope-a", scope_key: "workspace:a", type: "workspace_file" }),
        ...makeDocuments(1, { prefix: "scope-b", scope_key: "workspace:b", type: "workspace_file" }),
      ]);

      const incoming: SearchDocument[] = [
        {
          id: "scope-a-0",
          type: "workspace_file",
          source_id: "workspace_file-0",
          title: "Document 0",
          body: "Body 0",
          scope_key: "workspace:a",
          tags: ["workspace_file"],
        },
        {
          id: "scope-a-1",
          type: "workspace_file",
          source_id: "workspace_file-1",
          title: "Document 1 changed",
          body: "Body 1 changed",
          scope_key: "workspace:a",
          tags: ["workspace_file"],
        },
        {
          id: "scope-a-3",
          type: "workspace_file",
          source_id: "workspace_file-3",
          title: "Document 3",
          body: "Body 3",
          scope_key: "workspace:a",
          tags: ["workspace_file"],
        },
      ];

      const existingStates = loadScopeDocumentStates(db, "workspace:a");
      const { activeIds, documentsToUpsert } = classifyDocumentsToUpsert({
        documents: incoming,
        existingStates,
      });

      expect(documentsToUpsert.map((doc) => doc.id)).toEqual(["scope-a-1", "scope-a-3"]);

      const staleIds = await deleteStaleDocumentRows({
        db,
        activeIds,
        existingIds: existingStates,
      });
      await upsertDocumentRows({ db, documents: documentsToUpsert });

      expect(staleIds).toEqual(["scope-a-2"]);
      expect(countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE scope_key = ?", ["workspace:a"])).toBe(3);
      expect(countRows(db, "SELECT COUNT(*) AS n FROM search_documents WHERE scope_key = ?", ["workspace:b"])).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("v4 durable cursors", () => {
  it("round-trips cursor JSON and the catalogue sweep marker", () => {
    const db = createTestDb();
    try {
      writeSyncCursor({
        db,
        source: "session:alpha",
        value: JSON.stringify({ version: 1, indexVersion: 4, lastSeq: 25 }),
        seenRunId: "sweep-a",
      });

      expect(readSyncCursor(db, "session:alpha")).toEqual(expect.objectContaining({
        value: JSON.stringify({ version: 1, indexVersion: 4, lastSeq: 25 }),
        seenRunId: "sweep-a",
      }));
      deleteSyncCursor(db, "session:alpha");
      expect(readSyncCursor(db, "session:alpha")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("finds session scopes not marked by the current catalogue sweep", async () => {
    const db = createTestDb();
    try {
      await seedDocuments(db, [
        ...makeDocuments(2, { prefix: "a", scope_key: "session:a", type: "session_message" }),
        ...makeDocuments(2, { prefix: "b", scope_key: "session:b", type: "session_message" }),
      ]);
      writeSyncCursor({ db, source: "session:a", seenRunId: "sweep-current" });
      writeSyncCursor({ db, source: "session:b", seenRunId: "sweep-old" });

      expect(listSessionScopesNotSeen({ db, seenRunId: "sweep-current" })).toEqual([
        "session:b",
      ]);
    } finally {
      db.close();
    }
  });
});

describe("v4 schema upgrade", () => {
  it("adds locator columns before creating their indexes on a v3 table", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-v3-"));
    tempDirs.add(dir);
    const db = openDatabase(path.join(dir, "search.db"));
    try {
      db.exec(`
        CREATE TABLE search_documents (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          doc_id TEXT UNIQUE NOT NULL,
          type TEXT NOT NULL,
          source_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '',
          scope_key TEXT,
          staleness_key TEXT,
          content_hash TEXT NOT NULL,
          created_at TEXT,
          updated_at TEXT,
          job_id TEXT,
          run_id TEXT,
          task_id TEXT,
          agent_id TEXT,
          workspace_id TEXT,
          workspace_path TEXT,
          skill_key TEXT,
          session_key TEXT,
          session_title TEXT,
          message_index INTEGER,
          message_role TEXT,
          message_created_at TEXT,
          tags TEXT,
          created_at_ts INTEGER,
          updated_at_ts INTEGER,
          source_updated_at TEXT,
          indexed_at TEXT NOT NULL,
          status TEXT NOT NULL,
          last_error TEXT
        )
      `);

      ensureSchema(db);

      const columns = db.pragma("table_info(search_documents)") as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toEqual(expect.arrayContaining([
        "lineage",
        "seq",
        "entry_id",
        "entry_ts",
        "turn_no",
        "chunk_no",
        "chunk_count",
      ]));
      expect(columns.map((column) => column.name)).not.toContain("message_index");
      expect(db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_search_documents_session_row_identity'",
      ).get()).toBeDefined();
    } finally {
      db.close();
    }
  });

  it("drops the legacy positional column when FTS triggers already exist", () => {
    const db = createTestDb();
    try {
      db.exec("ALTER TABLE search_documents ADD COLUMN message_index INTEGER");

      ensureSchema(db);

      const columns = db.pragma("table_info(search_documents)") as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).not.toContain("message_index");
    } finally {
      db.close();
    }
  });
});

function createTestDb(): Database {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-test-"));
  tempDirs.add(dir);
  const db = openDatabase(path.join(dir, "search.db"));
  ensureSchema(db);
  return db;
}

function readRun(db: Database, runId: string): Record<string, string | number> {
  const row = db.prepare("SELECT * FROM search_sync_runs WHERE id = ?").get(runId);
  if (!row) throw new Error(`missing run row: ${runId}`);
  return row as Record<string, string | number>;
}

async function seedDocuments(db: Database, documents: SearchDocument[]): Promise<void> {
  await upsertDocumentRows({ db, documents });
}

function makeDocuments(
  count: number,
  overrides: Partial<SearchDocument> & { prefix?: string },
): SearchDocument[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${overrides.prefix ?? overrides.type ?? "doc"}-${index}`,
    type: overrides.type ?? "job",
    source_id: `${overrides.source_id ?? overrides.type ?? "source"}-${index}`,
    title: `Document ${index}`,
    body: `Body ${index}`,
    scope_key: overrides.scope_key,
    tags: overrides.tags ?? [overrides.type ?? "job"],
  }));
}

function countRows(db: Database, sql: string, params: unknown[] = []): number {
  const row = db.prepare(sql).get(...params);
  return Number(row?.n ?? 0);
}

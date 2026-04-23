import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSchema, openDatabase } from "../db.js";
import {
  classifyDocumentsToUpsert,
  deleteDocumentsByType,
  deleteStaleDocumentRows,
  deleteScopeRows,
  loadScopeDocumentStates,
  upsertDocumentRows,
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

function createTestDb(): Database {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-test-"));
  tempDirs.add(dir);
  const db = openDatabase(path.join(dir, "search.db"));
  ensureSchema(db);
  return db;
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

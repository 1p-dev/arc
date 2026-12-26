/**
 * The gateway asks for `/admin/status` every few minutes, and it is answered on the
 * server's only thread: a statement that reads the documents themselves holds indexing
 * and every search for as long as the disk takes to deliver the whole index.
 *
 * In its own file because the status answer is cached per process for a few seconds.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase } from "../db.js";
import { createServer } from "../server.js";
import { lastIndexedAt, upsertDocumentRows } from "../tracking.js";
import type { SearchDocument } from "../types.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  let cleanup = cleanups.pop();
  while (cleanup) {
    await cleanup();
    cleanup = cleanups.pop();
  }
});

function createDb() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-status-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(path.join(root, "search.db"));
  cleanups.push(() => db.close());
  ensureSchema(db);
  return { root, db };
}

const doc = (id: string, type: SearchDocument["type"]): SearchDocument => ({
  id,
  type,
  source_id: id,
  title: `Title ${id}`,
  body: `Body ${id}`,
  scope_key: `${type}:${id}`,
  tags: [type],
});

describe("admin status", () => {
  it("counts documents and gives the last write without reading the documents", async () => {
    const { root, db } = createDb();
    await upsertDocumentRows({ db, documents: [doc("a", "job"), doc("b", "job"), doc("c", "task")] });
    const config = { apiKey: "", dbPath: path.join(root, "search.db") } as SearchIndexerConfig;
    const server = createServer({ config, db, gatewayReader: {} as never }) as http.Server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as typeof db.prepare;

    const { port } = server.address() as { port: number };
    const status = (await (await fetch(`http://127.0.0.1:${port}/admin/status`)).json()) as {
      documents: { total: number; lastIndexedAt?: string; byType: Record<string, number> };
    };
    db.prepare = prepare;

    expect(status.documents.total).toBe(3);
    expect(status.documents.byType).toEqual({ job: 2, task: 1 });
    const newest = prepare("SELECT MAX(indexed_at) AS at FROM search_documents").get();
    expect(status.documents.lastIndexedAt).toBe(newest?.at);

    const documentStatements = statements.filter((sql) => sql.includes("search_documents"));
    expect(documentStatements.length).toBeGreaterThan(0);
    for (const sql of documentStatements) {
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((row) => String(row.detail));
      expect(plan.filter((step) => step.startsWith("SCAN") && !step.includes("COVERING INDEX"))).toEqual([]);
    }
  });

  it("answers an index written before the time was kept with its newest row's", async () => {
    const { db } = createDb();
    expect(lastIndexedAt(db)).toBeNull();
    await upsertDocumentRows({ db, documents: [doc("a", "job")] });
    db.prepare("DELETE FROM search_sync_cursors").run();
    db.prepare("UPDATE search_documents SET indexed_at = '2026-01-02T03:04:05.000Z'").run();

    expect(lastIndexedAt(db)).toBe("2026-01-02T03:04:05.000Z");
  });
});

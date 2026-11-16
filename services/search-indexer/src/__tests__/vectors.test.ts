/**
 * Meaning search over the chats' distilled units (vectors.ts): the indexer
 * stores the gateway's vectors and finds the nearest units inside the same
 * filter the keyword search runs in, so a project's membership holds for a
 * meaning hit exactly as for a keyword hit.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { createServer } from "../server.js";
import { countUnits, deleteOrphanVectors, lastEmbeddedAt, listPendingUnits, upsertVectors } from "../vectors.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

const MODEL = "openai/text-embedding-3-small";

describe("units for meaning search", () => {
  it("lists chat titles and compaction reports, never messages or passthrough chats", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    insertDoc(db, { docId: "report:a", type: "compaction_report", sessionKey: "agent:main:a", title: "Holiday planning", body: "We booked flights to Lisbon." });
    insertDoc(db, { docId: "msg:a", type: "session_message", sessionKey: "agent:main:a", title: "Holiday planning", body: "hello" });
    insertDoc(db, { docId: "session:p", type: "session", sessionKey: "agent:passthrough:x", title: "Summarise file" });

    const units = listPendingUnits(db, { model: MODEL, limit: 10 });
    expect(units.map((unit) => [unit.docId, unit.text]).sort()).toEqual([
      ["report:a", "We booked flights to Lisbon."],
      ["session:a", "Holiday planning"],
    ]);
  });

  it("never lists a public chat, and sweeps a chat's vectors once it turns public", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:pub", type: "session", sessionKey: "agent:support:visitor", title: "Refund please", publicChat: 1 });
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    expect(listPendingUnits(db, { model: MODEL, limit: 10 }).map((unit) => unit.docId)).toEqual(["session:a"]);
    expect(countUnits(db, MODEL)).toEqual({ units: 1, embedded: 0 });
    // A vector the gateway sends for a public chat is not stored.
    expect(upsertVectors(db, { model: MODEL, items: [{ docId: "session:pub", vector: [1, 0] }] })).toEqual({ stored: 0 });

    upsertVectors(db, { model: MODEL, items: [{ docId: "session:a", vector: [1, 0] }] });
    db.prepare("UPDATE search_documents SET public_chat = 1 WHERE doc_id = 'session:a'").run();
    expect(deleteOrphanVectors(db)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM search_vectors").get()?.n).toBe(0);
  });

  it("reports when the newest vector of a model was stored, and nothing for a model with none", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    insertDoc(db, { docId: "session:b", type: "session", sessionKey: "agent:main:b", title: "Tax return" });
    expect(lastEmbeddedAt(db, MODEL)).toBeNull();

    upsertVectors(db, { model: MODEL, items: [{ docId: "session:a", vector: [1, 0] }, { docId: "session:b", vector: [0, 1] }] });
    db.prepare("UPDATE search_vectors SET embedded_at = '2026-11-15T10:00:00.000Z' WHERE doc_id = 'session:a'").run();
    db.prepare("UPDATE search_vectors SET embedded_at = '2026-11-15T11:30:00.000Z' WHERE doc_id = 'session:b'").run();
    expect(lastEmbeddedAt(db, MODEL)).toBe("2026-11-15T11:30:00.000Z");
    // Another model's vectors are not this model's.
    expect(lastEmbeddedAt(db, "other/model")).toBeNull();
    // Reading it changes nothing.
    expect(db.prepare("SELECT COUNT(*) AS n FROM search_vectors").get()?.n).toBe(2);
  });

  it("never lists a chat with an empty title, so it cannot stand pending in front of the rest", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:blank", type: "session", sessionKey: "agent:main:blank", title: "  " });
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    expect(listPendingUnits(db, { model: MODEL, limit: 1 }).map((unit) => unit.docId)).toEqual(["session:a"]);
    expect(countUnits(db, MODEL)).toEqual({ units: 1, embedded: 0 });
  });

  it("keeps a unit pending when its title changed while it was being embedded", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    const [unit] = listPendingUnits(db, { model: MODEL, limit: 10 });
    expect(unit.textKey).toBe("Holiday planning");
    db.prepare("UPDATE search_documents SET title = 'Lisbon trip' WHERE doc_id = 'session:a'").run();
    // The vector was made from the old title, and says so.
    upsertVectors(db, { model: MODEL, items: [{ docId: "session:a", vector: [1, 0], textKey: unit.textKey }] });
    expect(listPendingUnits(db, { model: MODEL, limit: 10 }).map((pending) => pending.text)).toEqual(["Lisbon trip"]);
  });

  it("refuses a vector that would be stored as zeros", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    expect(() => upsertVectors(db, { model: MODEL, items: [{ docId: "session:a", vector: [1e200, 1e200] }] })).toThrow(
      /finite numbers/,
    );
  });

  it("replaces the old model's vectors in place through a rebuild, and the sweep never takes the new model's", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    insertDoc(db, { docId: "session:b", type: "session", sessionKey: "agent:main:b", title: "Taxes" });
    upsertVectors(db, {
      model: "old/model",
      items: [
        { docId: "session:a", vector: [1, 0] },
        { docId: "session:b", vector: [0, 1] },
      ],
    });
    // The rebuild replaces in place, one unit at a time.
    upsertVectors(db, { model: MODEL, items: [{ docId: "session:a", vector: [1, 0, 0] }] });
    expect(listPendingUnits(db, { model: MODEL, limit: 10 }).map((unit) => unit.docId)).toEqual(["session:b"]);
    // A round still on the old model finds nothing pending there and sweeps: the new model's vectors stay.
    expect(listPendingUnits(db, { model: "old/model", limit: 10 }).map((unit) => unit.docId)).toEqual(["session:a"]);
    expect(deleteOrphanVectors(db)).toBe(0);
    upsertVectors(db, { model: MODEL, items: [{ docId: "session:b", vector: [0, 1, 0] }] });
    expect(deleteOrphanVectors(db)).toBe(0);
    expect(countUnits(db, MODEL)).toEqual({ units: 2, embedded: 2 });
  });

  it("is pending again when a chat's title changes, and on another model", () => {
    const { db } = createFixture();
    insertDoc(db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    upsertVectors(db, { model: MODEL, items: [{ docId: "session:a", vector: [1, 0, 0] }] });
    expect(listPendingUnits(db, { model: MODEL, limit: 10 })).toEqual([]);
    expect(countUnits(db, MODEL)).toEqual({ units: 1, embedded: 1 });

    expect(listPendingUnits(db, { model: "google/gemini-embedding-001", limit: 10 })).toHaveLength(1);

    db.prepare("UPDATE search_documents SET title = 'Lisbon trip' WHERE doc_id = 'session:a'").run();
    expect(listPendingUnits(db, { model: MODEL, limit: 10 }).map((unit) => unit.text)).toEqual(["Lisbon trip"]);
    expect(countUnits(db, MODEL)).toEqual({ units: 1, embedded: 0 });
  });
});

describe("meaning search through /search", () => {
  it("finds a unit by its vector and keeps the project's membership", async () => {
    const fixture = createFixture();
    const { db } = fixture;
    insertDoc(db, { docId: "report:mine", type: "compaction_report", sessionKey: "mine", title: "Trip", body: "Flights to Lisbon booked." });
    insertDoc(db, { docId: "report:theirs", type: "compaction_report", sessionKey: "theirs", title: "Trip", body: "Flights to Porto booked." });
    insertDoc(db, { docId: "report:far", type: "compaction_report", sessionKey: "mine", title: "Taxes", body: "Filed the tax return." });
    upsertVectors(db, {
      model: MODEL,
      items: [
        { docId: "report:mine", vector: [0.9, 0.1, 0] },
        { docId: "report:theirs", vector: [1, 0, 0] },
        { docId: "report:far", vector: [0, 0, 1] },
      ],
    });

    try {
      const base = await fixture.listen();
      // No keyword matches the query: only meaning finds these.
      const open = await search(base, { q: "vacation", vector: { model: MODEL, values: [1, 0, 0], limit: 2 } });
      expect(open.hits).toEqual([]);
      expect(open.vectorHits?.map((hit) => hit.id)).toEqual(["report:theirs", "report:mine"]);
      expect(Number(open.vectorHits?.[0]?.vector_score)).toBeCloseTo(1, 5);

      // Inside a project, the other project's chat is never a meaning hit either.
      const scoped = await search(base, {
        q: "vacation",
        membership: { sessions: ["mine"] },
        vector: { model: MODEL, values: [1, 0, 0], limit: 5 },
      });
      expect(scoped.vectorHits?.map((hit) => hit.id)).toEqual(["report:mine", "report:far"]);

      // Another model's query reads none of these vectors.
      const otherModel = await search(base, { q: "vacation", vector: { model: "other/model", values: [1, 0, 0] } });
      expect(otherModel.vectorHits).toEqual([]);

      // Without a vector the answer is the keyword search alone.
      const plain = await search(base, { q: "Lisbon" });
      expect(plain.vectorHits).toBeUndefined();
      expect(plain.hits.map((hit) => hit.id)).toEqual(["report:mine"]);
    } finally {
      await fixture.close();
    }
  });

  it("serves the gateway's pending and upsert calls behind the API key", async () => {
    const fixture = createFixture({ apiKey: "indexer-key" });
    insertDoc(fixture.db, { docId: "session:a", type: "session", sessionKey: "agent:main:a", title: "Holiday planning" });
    try {
      const base = await fixture.listen();
      const refused = await fetch(`${base}/vectors/pending`, { method: "POST", body: JSON.stringify({ model: MODEL }) });
      expect(refused.status).toBe(401);

      const pending = await post(base, "/vectors/pending", { model: MODEL, limit: 8 });
      expect(pending.units).toEqual([
        { docId: "session:a", type: "session", text: "Holiday planning", textKey: "Holiday planning" },
      ]);
      expect(await post(base, "/vectors/upsert", { model: MODEL, items: [{ docId: "session:a", vector: [0, 1] }] })).toMatchObject({ stored: 1 });
      const status = await post(base, "/vectors/status", { model: MODEL });
      expect(status).toMatchObject({ units: 1, embedded: 1 });
      expect(Date.parse(String(status.lastEmbeddedAt))).not.toBeNaN();
      // A model with no vectors has no time to give.
      expect(await post(base, "/vectors/status", { model: "other/model" })).toEqual({ ok: true, units: 1, embedded: 0 });

      // The chat goes; the next empty pending call sweeps its vector out.
      fixture.db.prepare("DELETE FROM search_documents WHERE doc_id = 'session:a'").run();
      expect(await post(base, "/vectors/pending", { model: MODEL })).toMatchObject({ units: [], swept: 1 });
    } finally {
      await fixture.close();
    }
  });
});

type Hit = Record<string, unknown>;

async function search(base: string, body: Record<string, unknown>): Promise<{ hits: Hit[]; vectorHits?: Hit[] }> {
  const res = await fetch(`${base}/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { hits: Hit[]; vectorHits?: Hit[] };
}

async function post(base: string, route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer indexer-key" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

function insertDoc(
  db: Database,
  params: { docId: string; type: string; sessionKey: string; title: string; body?: string; publicChat?: 0 | 1 },
): void {
  db.prepare(`
    INSERT INTO search_documents
      (doc_id, type, source_id, title, body, scope_key, content_hash, session_key, session_title,
       tags, updated_at_ts, indexed_at, status, public_chat)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '2026-11-15', 'indexed', ?)
  `).run(
    params.docId,
    params.type,
    params.docId,
    params.title,
    params.body ?? params.title,
    `session:${params.sessionKey}`,
    `hash:${params.docId}`,
    params.sessionKey,
    params.title,
    JSON.stringify([params.type]),
    params.publicChat ?? null,
  );
}

function createFixture(options: { apiKey?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-vectors-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const configHome = path.join(root, "config-home");
  fs.mkdirSync(path.join(configHome, "skills"), { recursive: true });
  const configPath = path.join(root, "1p.json");
  fs.writeFileSync(configPath, "{}");
  const db = openDatabase(path.join(root, "search.db"));
  ensureSchema(db);
  const config: SearchIndexerConfig = {
    port: 0,
    apiKey: options.apiKey ?? "", // secret-scan-ok: a test fixture, not a credential
    dbPath: path.join(root, "search.db"),
    gatewayUrl: "http://gateway:18789",
    gatewayApiKeyFile: path.join(root, "history-read.token"),
    gatewayRequestTimeoutMs: 1_000,
    sessionPaceMs: 0,
    playerOneConfigPath: configPath,
    playerOneStateDir: stateDir,
    playerOneConfigHome: configHome,
    pluginDbPath: path.join(root, "missing-plugin.db"),
    workspaceBasePath: path.join(root, "workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
  };
  const server = createServer({ config, db, gatewayReader: {} as never });
  return {
    db,
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      return `http://127.0.0.1:${address.port}`;
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}

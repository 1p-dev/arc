import type { Database } from "./db.js";

/**
 * Meaning search over the chats' distilled units ("Search chats by meaning",
 * off by default; docs/technical/memory/search.md).
 *
 * This service stores vectors and scores them. It never embeds and holds no
 * provider key: the gateway embeds through the operator's embedding model and
 * pushes the vectors here (`/vectors/pending`, `/vectors/upsert`), and a
 * meaning search sends the query's vector with the keyword search (`/search`,
 * `vector`). The gateway merges the two lists.
 *
 * A unit is a distilled piece of a chat, never a message: a chat's title (its
 * `session` document) and each compaction report. One tenant holds 788k
 * documents, nearly all messages, so embedding messages would be a real bill
 * and a large table; the units are tens of thousands. Passthrough chats (Fold's
 * summary calls through the gateway) are not chats and are left out.
 *
 * Storage is a plain BLOB column of float32 values, normalised to unit length,
 * scored by a streaming dot product after the same WHERE clause the keyword
 * search uses (type, dates and project membership). At this volume that is a
 * few tens of milliseconds, with no native extension to ship for each
 * architecture; sqlite-vec would also not take our membership filter, which
 * is a join on arbitrary id sets, as a pre-filter.
 *
 * A row is bound to the model that made it. A search names its model and reads
 * only that model's rows, so vectors from two models are never compared.
 */

/** The document types that are units. */
export const VECTOR_UNIT_TYPES = ["session", "compaction_report"] as const;

/** The most text one unit sends for embedding; the gateway cuts it further for a model with a shorter input. */
export const MAX_UNIT_TEXT_CHARS = 8_000;
const MAX_VECTOR_DIMS = 8_192;
const MAX_MODEL_CHARS = 200;
const MAX_BATCH = 256;
const MAX_SEARCH_LIMIT = 100;
/** A text key is a chat title or a report's length: a title is bounded by the session catalogue, this by far more. */
const MAX_TEXT_KEY_CHARS = 4_000;

const UNIT_TYPES_SQL = VECTOR_UNIT_TYPES.map((type) => `'${type}'`).join(",");

/**
 * Which documents are units: the unit types, outside passthrough chats and
 * outside public chats. A public sandboxed agent's chats are strangers' words:
 * keyword search still finds them, fenced and on request, but they are never
 * sent to the embedding provider (operator decision, 2026-11-15, "Are public
 * chats embedded?"). The flag is sticky, so a chat that turns public leaves
 * the units, and its vectors are swept. A unit with no text (a chat with an
 * empty title) is not a unit: there is nothing to embed, and it must never
 * stand pending in front of the ones that have.
 */
const UNIT_WHERE = `d.type IN (${UNIT_TYPES_SQL})
  AND (d.session_key IS NULL OR d.session_key NOT LIKE 'agent:passthrough:%')
  AND COALESCE(d.public_chat, 0) = 0
  AND trim(CASE WHEN d.type = 'session' THEN COALESCE(d.title, '') ELSE COALESCE(d.body, '') END) != ''`;

/**
 * What a unit's vector was made from, so a changed unit is embedded again. A
 * chat's title changes; a compaction report never does (one document per
 * operation), so its length is enough. Never the document's content hash,
 * which moves with every message of the chat.
 */
const TEXT_KEY_SQL = `CASE WHEN d.type = 'session' THEN d.title ELSE CAST(length(d.body) AS TEXT) END`;

export function ensureVectorSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_vectors (
      doc_id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      text_key TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      embedded_at TEXT NOT NULL
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_vectors_model ON search_vectors(model)");
}

/**
 * A unit to embed. `textKey` is what the vector will be made from, as the
 * gateway must echo it back with the vector, so a unit that changes while it is
 * being embedded stays pending rather than being marked current with a vector
 * of its old text.
 */
export type VectorUnit = { docId: string; type: string; text: string; textKey: string };

/** Units with no vector on `model`, or whose text changed since; the newest first. */
export function listPendingUnits(db: Database, params: { model: string; limit: number }): VectorUnit[] {
  const limit = clampInt(params.limit, 1, MAX_BATCH);
  const rows = db
    .prepare(`
      SELECT d.doc_id, d.type, d.title, substr(d.body, 1, ${MAX_UNIT_TEXT_CHARS}) AS body, ${TEXT_KEY_SQL} AS text_key
      FROM search_documents d
      LEFT JOIN search_vectors v ON v.doc_id = d.doc_id AND v.model = ?
      WHERE ${UNIT_WHERE}
        AND (v.doc_id IS NULL OR v.text_key != ${TEXT_KEY_SQL})
      ORDER BY d.updated_at_ts DESC
      LIMIT ?
    `)
    .all(params.model, limit);
  const units: VectorUnit[] = [];
  for (const row of rows) {
    const text = unitText(String(row.type), String(row.title ?? ""), String(row.body ?? ""));
    if (text) {
      units.push({ docId: String(row.doc_id), type: String(row.type), text, textKey: String(row.text_key ?? "") });
    }
  }
  return units;
}

function unitText(type: string, title: string, body: string): string {
  return (type === "session" ? title : body).trim().slice(0, MAX_UNIT_TEXT_CHARS);
}

/** How many units there are, and how many hold a current vector on `model`. */
export function countUnits(db: Database, model: string): { units: number; embedded: number } {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS units,
        SUM(CASE WHEN v.doc_id IS NOT NULL AND v.text_key = ${TEXT_KEY_SQL} THEN 1 ELSE 0 END) AS embedded
      FROM search_documents d
      LEFT JOIN search_vectors v ON v.doc_id = d.doc_id AND v.model = ?
      WHERE ${UNIT_WHERE}
    `)
    .get(model);
  return { units: Number(row?.units ?? 0), embedded: Number(row?.embedded ?? 0) };
}

/**
 * When the newest vector on `model` was stored (ISO), or null when it holds
 * none. Read-only: the gateway keeps the same time in memory while it runs, and
 * asks for this one after a restart, so "Last chat embedded 3m ago" survives it.
 */
export function lastEmbeddedAt(db: Database, model: string): string | null {
  const row = db.prepare("SELECT MAX(embedded_at) AS at FROM search_vectors WHERE model = ?").get(model);
  return typeof row?.at === "string" ? row.at : null;
}

/**
 * Vectors whose document has gone (a chat trashed or reaped) or is no longer a
 * unit (a chat that turned public). Run when nothing is pending. A unit holds
 * one vector (the row is keyed by the document), and a rebuild replaces it in
 * place, so once a rebuild has covered every unit no vector of the old model is
 * left beside one of a unit; nothing is ever deleted for being another model's,
 * which a round still reading the old binding could otherwise do to the new one.
 */
export function deleteOrphanVectors(db: Database): number {
  return db
    .prepare(
      `DELETE FROM search_vectors WHERE NOT EXISTS (
        SELECT 1 FROM search_documents d WHERE d.doc_id = search_vectors.doc_id AND ${UNIT_WHERE}
      )`,
    )
    .run().changes;
}

export type VectorItem = { docId: string; vector: number[]; textKey?: string };

/**
 * Store the gateway's vectors for `model`. An item whose document is gone, or
 * is no longer a unit, is skipped. The text key stored is the one the gateway
 * echoes from `/vectors/pending` (what the vector was made from), so a unit
 * that changed while it was being embedded no longer matches it and is
 * embedded again on the next pass rather than marked current.
 */
export function upsertVectors(db: Database, params: { model: string; items: VectorItem[] }): { stored: number } {
  const model = validModel(params.model);
  const items = params.items.slice(0, MAX_BATCH);
  const first = items[0];
  const dims = first && typeof first === "object" && Array.isArray(first.vector) ? first.vector.length : 0;
  if (dims === 0) return { stored: 0 };
  if (dims > MAX_VECTOR_DIMS) throw new VectorInputError(`a vector has ${dims} values, more than ${MAX_VECTOR_DIMS}`);
  const insert = db.prepare(`
    INSERT INTO search_vectors (doc_id, model, text_key, dims, vector, embedded_at)
    SELECT d.doc_id, ?, COALESCE(?, ${TEXT_KEY_SQL}), ?, ?, ?
    FROM search_documents d WHERE d.doc_id = ? AND ${UNIT_WHERE}
    ON CONFLICT(doc_id) DO UPDATE SET
      model = excluded.model, text_key = excluded.text_key, dims = excluded.dims,
      vector = excluded.vector, embedded_at = excluded.embedded_at
  `);
  const now = new Date().toISOString();
  let stored = 0;
  db.exec("BEGIN");
  try {
    for (const item of items) {
      if (!item || typeof item.docId !== "string" || !Array.isArray(item.vector) || item.vector.length !== dims) {
        throw new VectorInputError("every vector in a batch must have the same length");
      }
      const textKey = typeof item.textKey === "string" && item.textKey.length <= MAX_TEXT_KEY_CHARS ? item.textKey : null;
      stored += insert.run(model, textKey, dims, toBlob(item.vector), now, item.docId).changes;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { stored };
}

export type VectorSearchParams = {
  model: string;
  values: number[];
  limit: number;
  /** Columns to select from `search_documents d`, as the keyword search selects them. */
  columns: string;
  /** The keyword search's own filter (dates, the caller's filter, project membership). */
  filter: { sql: string; params: unknown[] };
  /** The caller's type filter, when it named types. */
  typeValues: string[];
};

/**
 * The units nearest the query on `model`, inside the same filter the keyword
 * search runs in, each with `vector_score` (cosine, -1 to 1), best first.
 */
export function searchVectors(db: Database, params: VectorSearchParams): Array<Record<string, unknown>> {
  const model = validModel(params.model);
  const query = normalise(params.values);
  if (!query) return [];
  const limit = clampInt(params.limit, 1, MAX_SEARCH_LIMIT);
  const types = params.typeValues.filter((type) => (VECTOR_UNIT_TYPES as readonly string[]).includes(type));
  if (params.typeValues.length > 0 && types.length === 0) return [];
  const sqlParams: unknown[] = [model, query.length];
  let sql = `SELECT ${params.columns}, v.vector AS vector
    FROM search_vectors v JOIN search_documents d ON d.doc_id = v.doc_id
    WHERE v.model = ? AND v.dims = ? AND v.text_key = ${TEXT_KEY_SQL} AND ${UNIT_WHERE}`;
  if (types.length > 0) {
    sql += ` AND d.type IN (${types.map(() => "?").join(",")})`;
    sqlParams.push(...types);
  }
  if (params.filter.sql) {
    sql += ` AND (${params.filter.sql})`;
    sqlParams.push(...params.filter.params);
  }
  const best: Array<{ score: number; row: Record<string, unknown> }> = [];
  for (const row of db.prepare(sql).iterate(...sqlParams)) {
    const score = dot(query, row.vector as Buffer);
    if (best.length === limit && score <= (best.at(-1)?.score ?? -Infinity)) continue;
    const { vector: _vector, ...rest } = row;
    const at = best.findIndex((entry) => entry.score < score);
    best.splice(at < 0 ? best.length : at, 0, { score, row: rest });
    if (best.length > limit) best.pop();
  }
  return best.map(({ score, row }) => ({ ...row, vector_score: score }));
}

export class VectorInputError extends Error {}

function validModel(model: unknown): string {
  if (typeof model !== "string" || !model.trim() || model.length > MAX_MODEL_CHARS) {
    throw new VectorInputError("a vector request needs its model");
  }
  return model.trim();
}

function normalise(values: number[]): Float32Array | null {
  if (!Array.isArray(values) || values.length === 0 || values.length > MAX_VECTOR_DIMS) return null;
  let norm = 0;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    norm += value * value;
  }
  // Zero has no direction, and a norm that overflowed would scale every value to zero.
  if (norm === 0 || !Number.isFinite(norm)) return null;
  const scale = 1 / Math.sqrt(norm);
  return Float32Array.from(values, (value) => value * scale);
}

function toBlob(values: number[]): Buffer {
  const unit = normalise(values);
  if (!unit) throw new VectorInputError("a vector must be finite numbers, not all zero");
  return Buffer.from(unit.buffer, unit.byteOffset, unit.byteLength);
}

function dot(query: Float32Array, blob: Buffer): number {
  // A Float32Array view needs a 4-byte aligned offset; a copy gives one.
  const bytes = blob.byteOffset % 4 === 0 ? blob : new Uint8Array(blob);
  const stored = new Float32Array(bytes.buffer, bytes.byteOffset, Math.min(query.length, bytes.byteLength >> 2));
  let sum = 0;
  for (let i = 0; i < stored.length; i++) sum += query[i] * stored[i];
  return sum;
}

function clampInt(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.floor(value) : min;
  return Math.min(Math.max(n, min), max);
}

import type http from "node:http";
import type { Database } from "./db.js";
import {
  countUnits,
  deleteOrphanVectors,
  listPendingUnits,
  upsertVectors,
  VectorInputError,
  type VectorItem,
} from "./vectors.js";

/**
 * The gateway's side of meaning search (vectors.ts), behind the indexer's API key:
 *
 * - `POST /vectors/pending` `{ model, limit }`: units to embed on `model`, the newest first.
 *   An empty answer sweeps out the vectors of documents that have gone or are no longer units, and
 *   any of another model, so the store holds one model once a rebuild has finished.
 * - `POST /vectors/upsert` `{ model, items: [{ docId, vector }] }`: store what the gateway embedded.
 * - `POST /vectors/status` `{ model }`: how many units there are and how many are embedded on `model`.
 */
export async function handleVectorRoute(
  pathname: string,
  body: unknown,
  db: Database,
  res: http.ServerResponse,
): Promise<void> {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const model = typeof input.model === "string" ? input.model : "";
  try {
    if (pathname === "/vectors/pending") {
      const units = listPendingUnits(db, { model, limit: Number(input.limit ?? 32) });
      const swept = units.length === 0 && model ? deleteOrphanVectors(db, model) : 0;
      return send(res, 200, { ok: true, units, swept });
    }
    if (pathname === "/vectors/upsert") {
      const items = Array.isArray(input.items) ? (input.items as VectorItem[]) : [];
      return send(res, 200, { ok: true, ...upsertVectors(db, { model, items }) });
    }
    if (pathname === "/vectors/status") {
      if (!model) return send(res, 400, { ok: false, error: "a vector request needs its model" });
      return send(res, 200, { ok: true, ...countUnits(db, model) });
    }
    return send(res, 404, { ok: false, error: "not_found" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return send(res, error instanceof VectorInputError ? 400 : 500, { ok: false, error: message });
  }
}

/** The `vector` of a `/search` body: `{ model, values, limit }`, or nothing. */
export function readVectorRequest(raw: unknown): { model: string; values: number[]; limit: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.model !== "string" || !Array.isArray(value.values)) return undefined;
  const limit = typeof value.limit === "number" && Number.isFinite(value.limit) ? value.limit : 20;
  return { model: value.model, values: value.values as number[], limit };
}

function send(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

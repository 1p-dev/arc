import fs from "node:fs";
import { withReadOnlySessionsDb } from "./store-sqlite-readonly.js";

export type SessionStoreSummaryEntry = {
  lastChannel?: string;
  lastTo?: string;
  updatedAt?: number;
};

export type LoadSessionStoreSummaryOptions = {
  /**
   * When true, filter in SQL to rows that carry a non-empty `lastTo` delivery
   * target (skipping internal, cron, and subagent rows without pulling them
   * into JS).
   */
  requireDeliveryTarget?: boolean;
};

function isSummaryRecord(value: unknown): value is Record<string, SessionStoreSummaryEntry> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readSummaryJsonFallback(storePath: string): Record<string, SessionStoreSummaryEntry> {
  try {
    const raw = fs.readFileSync(storePath, "utf8");
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw);
    if (!isSummaryRecord(parsed)) {
      return {};
    }
    return parsed;
  } catch {
    return {};
  }
}

// Heartbeat recipient resolution only needs a shallow snapshot of the session
// store (`lastChannel`, `lastTo`, `updatedAt`). Reading those columns directly
// via SQLite `json_extract` on a read-only handle avoids both dragging in the
// full session maintenance/writer stack and deserialising whole `data_json`
// blobs, while falling back to the legacy JSON file when SQLite is unavailable.
export function loadSessionStoreSummary(
  storePath: string,
  opts: LoadSessionStoreSummaryOptions = {},
): Record<string, SessionStoreSummaryEntry> {
  const dbResult = withReadOnlySessionsDb(storePath, ({ db, namespace, hasMigrationMarker, hasAnyRowsInNamespace }) => {
    const whereDelivery = opts.requireDeliveryTarget
      ? ` AND session_key NOT IN ('global', 'unknown')
          AND json_extract(data_json, '$.lastTo') IS NOT NULL
          AND TRIM(CAST(json_extract(data_json, '$.lastTo') AS TEXT)) != ''`
      : "";
    const rows = db
      .prepare(
        `SELECT
           session_key,
           updated_at,
           COALESCE(
             json_extract(data_json, '$.lastChannel'),
             json_extract(data_json, '$.lastProvider')
           ) AS last_channel,
           json_extract(data_json, '$.lastTo') AS last_to
         FROM sessions
         WHERE agent_id = ?
           AND json_valid(data_json) = 1${whereDelivery}
         ORDER BY updated_at DESC`,
      )
      .all(namespace) as Array<{
      session_key: string;
      updated_at: number | bigint | null;
      last_channel: unknown;
      last_to: unknown;
    }>;

    if (rows.length === 0 && !hasMigrationMarker() && !hasAnyRowsInNamespace() && fs.existsSync(storePath)) {
      return null;
    }

    const out: Record<string, SessionStoreSummaryEntry> = {};
    for (const row of rows) {
      const updatedAt = row.updated_at != null ? Number(row.updated_at) : undefined;
      const entry: SessionStoreSummaryEntry = {};
      if (typeof row.last_channel === "string") {
        entry.lastChannel = row.last_channel;
      }
      if (typeof row.last_to === "string") {
        entry.lastTo = row.last_to;
      }
      if (typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0) {
        entry.updatedAt = updatedAt;
      }
      out[row.session_key] = entry;
    }
    return out;
  });

  if (dbResult.ok && dbResult.value !== null) {
    return dbResult.value;
  }

  return readSummaryJsonFallback(storePath);
}

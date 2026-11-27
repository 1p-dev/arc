import fs from "node:fs";
import { migrateSessionEntryInPlace } from "./store-migrations.js";
import { withReadOnlySessionsDb } from "./store-sqlite-readonly.js";
import type { SessionEntry } from "./types.js";

export type SessionStoreReadOnlyOverview = {
  count: number;
  lastUpdatedAt: number | null;
  recent: Record<string, SessionEntry | undefined>;
};

function isSessionStoreRecord(value: unknown): value is Record<string, SessionEntry | undefined> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readSessionStoreJsonFallback(storePath: string): Record<string, SessionEntry | undefined> {
  try {
    const raw = fs.readFileSync(storePath, "utf-8");
    if (!raw.trim()) {
      return {};
    }
    const parsed = JSON.parse(raw);
    return isSessionStoreRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseReadOnlyEntry(raw: string, updatedAtColumn: unknown): SessionEntry | undefined {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const entry = parsed as SessionEntry;
    migrateSessionEntryInPlace(entry);
    if (entry.updatedAt === undefined && typeof updatedAtColumn === "number" && updatedAtColumn > 0) {
      entry.updatedAt = updatedAtColumn;
    }
    return entry;
  } catch {
    return undefined;
  }
}

/**
 * Cheap read-only overview of one agent's session store for `status` commands:
 * computes exact session count and latest `updatedAt` via an index-only SQLite
 * aggregate (zero JSON parsing when `recentLimit` is 0), and deserialises at
 * most `recentLimit` newest rows. Opens `sessions.db` strictly read-only (no
 * write locks, no migrations) and falls back to `sessions.json` if SQLite is
 * unavailable or the namespace has not migrated yet.
 */
export function readSessionStoreOverviewReadOnly(
  storePath: string,
  opts: { recentLimit?: number } = {},
): SessionStoreReadOnlyOverview {
  const recentLimit = Math.max(0, Math.floor(opts.recentLimit ?? 10));
  const dbResult = withReadOnlySessionsDb(storePath, ({ db, namespace, hasMigrationMarker }) => {
    const stats = db
      .prepare(
        `SELECT COUNT(*) AS count, MAX(updated_at) AS last_updated_at
         FROM sessions
         WHERE agent_id = ? AND session_key NOT IN ('global', 'unknown')`,
      )
      .get(namespace) as { count?: number | bigint; last_updated_at?: number | bigint | null } | undefined;
    const count = Number(stats?.count ?? 0);
    if (count === 0 && !hasMigrationMarker() && fs.existsSync(storePath)) {
      return null;
    }
    const maxUpdated = stats?.last_updated_at != null ? Number(stats.last_updated_at) : 0;
    const lastUpdatedAt = Number.isFinite(maxUpdated) && maxUpdated > 0 ? maxUpdated : null;
    const recent: Record<string, SessionEntry | undefined> = {};
    if (recentLimit > 0 && count > 0) {
      const rows = db
        .prepare(
          `SELECT session_key, updated_at, data_json
           FROM sessions
           WHERE agent_id = ? AND session_key NOT IN ('global', 'unknown')
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(namespace, recentLimit) as Array<{
        session_key: string;
        updated_at: number | bigint;
        data_json: string;
      }>;
      for (const row of rows) {
        const entry = parseReadOnlyEntry(row.data_json, Number(row.updated_at));
        if (entry) {
          recent[row.session_key] = entry;
        }
      }
    }
    return { count, lastUpdatedAt, recent };
  });

  if (dbResult.ok && dbResult.value !== null) {
    return dbResult.value;
  }

  const fallback = readSessionStoreJsonFallback(storePath);
  const entries = Object.entries(fallback)
    .filter(([key]) => key !== "global" && key !== "unknown")
    .toSorted(([, a], [, b]) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0));
  const maxUpdated = entries.reduce((max, [, entry]) => Math.max(max, entry?.updatedAt ?? 0), 0);
  const recent: Record<string, SessionEntry | undefined> = {};
  for (const [key, entry] of entries.slice(0, recentLimit)) {
    recent[key] = entry;
  }
  return {
    count: entries.length,
    lastUpdatedAt: maxUpdated > 0 ? maxUpdated : null,
    recent,
  };
}

export function readSessionStoreReadOnly(storePath: string): Record<string, SessionEntry | undefined> {
  const dbResult = withReadOnlySessionsDb(storePath, ({ db, namespace, hasMigrationMarker }) => {
    const rows = db
      .prepare(
        `SELECT session_key, updated_at, data_json
         FROM sessions
         WHERE agent_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(namespace) as Array<{
      session_key: string;
      updated_at: number | bigint;
      data_json: string;
    }>;
    if (rows.length === 0 && !hasMigrationMarker() && fs.existsSync(storePath)) {
      return null;
    }
    const out: Record<string, SessionEntry | undefined> = {};
    for (const row of rows) {
      const entry = parseReadOnlyEntry(row.data_json, Number(row.updated_at));
      if (entry) {
        out[row.session_key] = entry;
      }
    }
    return out;
  });

  if (dbResult.ok && dbResult.value !== null) {
    return dbResult.value;
  }

  return readSessionStoreJsonFallback(storePath);
}

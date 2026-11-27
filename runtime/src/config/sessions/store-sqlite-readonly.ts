import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { resolveStateDir } from "../paths.js";

/**
 * Mirrors `sessionStoreNamespace` in `sessions-db.ts` without importing the
 * full SQLite writer stack on cold CLI/summary paths.
 */
export function resolveReadOnlySessionNamespace(storePath: string): string {
  const norm = storePath.replace(/\\/g, "/");
  const match = norm.match(/\/agents\/([^/]+)\/sessions\//);
  if (match?.[1]) {
    return match[1];
  }
  return path.dirname(path.resolve(storePath));
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Locate an existing non-empty `sessions.db` without ever creating one or
 * touching a developer's real state dir during hermetic test runs.
 */
export function resolveReadOnlySessionsDbPath(storePath: string): string | null {
  const norm = storePath.replace(/\\/g, "/");
  if (/\/agents\/[^/]+\/sessions\//.test(norm)) {
    const derived = path.resolve(path.dirname(storePath), "..", "..", "..", "sessions.db");
    if (isNonEmptyFile(derived)) {
      return derived;
    }
    // `storePath` explicitly names an agent store under a specific state root,
    // and that root has no `sessions.db`. Do not fall through to a different
    // state dir's DB (which would leak another instance's `main` sessions).
    return null;
  }
  const isTestEnv = Boolean(process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1");
  const hasExplicitStateDir = Boolean(process.env.PLAYER_ONE_STATE_DIR?.trim());
  if (!isTestEnv || hasExplicitStateDir) {
    const stateDb = path.join(resolveStateDir(), "sessions.db");
    if (isNonEmptyFile(stateDb)) {
      return stateDb;
    }
  }
  return null;
}

export type ReadOnlySessionsDbContext = {
  db: DatabaseSync;
  namespace: string;
  hasMigrationMarker: () => boolean;
  hasAnyRowsInNamespace: () => boolean;
};

const READ_ONLY_BUSY_TIMEOUT_MS = 200;

/**
 * Open `sessions.db` strictly read-only (`{ readOnly: true }`) with a short
 * `busy_timeout`, no write locks, and no migrations. Note that opening a
 * cleanly closed WAL database read-only still causes SQLite to create harmless
 * `-wal`/`-shm` sidecars. Fails open to `{ ok: false }` whenever SQLite or the
 * DB file is unavailable so callers fall back to legacy JSON.
 */
export function withReadOnlySessionsDb<T>(
  storePath: string,
  query: (ctx: ReadOnlySessionsDbContext) => T,
): { ok: true; value: T } | { ok: false } {
  const dbPath = resolveReadOnlySessionsDbPath(storePath);
  if (!dbPath) {
    return { ok: false };
  }
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync } = requireNodeSqlite();
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${READ_ONLY_BUSY_TIMEOUT_MS};`);
    const hasTable = db
      .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1`)
      .get();
    if (!hasTable) {
      return { ok: false };
    }
    const namespace = resolveReadOnlySessionNamespace(storePath);
    const activeDb = db;
    let cachedMarker: boolean | undefined;
    let cachedHasRows: boolean | undefined;
    const hasMigrationMarker = (): boolean => {
      if (cachedMarker !== undefined) {
        return cachedMarker;
      }
      try {
        const row = activeDb
          .prepare(`SELECT 1 AS ok FROM sessions_meta WHERE key = ? LIMIT 1`)
          .get(`migrated_from_json:${namespace}`);
        cachedMarker = Boolean(row);
      } catch {
        cachedMarker = false;
      }
      return cachedMarker;
    };
    const hasAnyRowsInNamespace = (): boolean => {
      if (cachedHasRows !== undefined) {
        return cachedHasRows;
      }
      try {
        const row = activeDb.prepare(`SELECT 1 AS ok FROM sessions WHERE agent_id = ? LIMIT 1`).get(namespace);
        cachedHasRows = Boolean(row);
      } catch {
        cachedHasRows = false;
      }
      return cachedHasRows;
    };
    return {
      ok: true,
      value: query({
        db: activeDb,
        namespace,
        hasMigrationMarker,
        hasAnyRowsInNamespace,
      }),
    };
  } catch {
    return { ok: false };
  } finally {
    try {
      db?.close();
    } catch {
      // Best-effort close on a read-only handle.
    }
  }
}

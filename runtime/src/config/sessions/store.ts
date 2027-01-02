import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireSessionWriteLock } from "../../agents/session-write-lock.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import {
  listLegacySessionTitleCache,
  publishSessionIndexUpdated,
  readSessionTitleCache,
  readSessionTitleReconcileState,
  reconcileExistingSessionTitleCache,
  writeSessionTitleCache,
  writeSessionTitleReconcileState,
} from "../../chat-catalog/title-cache.js";
import { archiveSessionTranscripts } from "../../gateway/session-archive.fs.js";
import { writeTextAtomic } from "../../infra/json-files.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeSessionKey } from "../../sessions/session-key-utils.js";
import {
  deliveryContextFromSession,
  mergeDeliveryContext,
  normalizeDeliveryContext,
  normalizeSessionDeliveryFields,
  type DeliveryContext,
} from "../../utils/delivery-context.js";
import {
  assertRowNotDamaged,
  DamagedSessionRowError,
  findDamagedRowKeys,
  isRowDamaged,
  SessionRowUnreadableError,
} from "./damaged-row.js";
import { enforceSessionDiskBudget, type SessionDiskBudgetSweepResult } from "./disk-budget.js";
import { LIVE_ROW_PLACE_FIELDS, mergeSessionEntryPreservingLoadState } from "./merge-load-state.js";
import { deriveSessionMetaPatch } from "./metadata.js";
import { applyRunChanges } from "./run-changes.js";
import {
  closeSessionsDb,
  dbCountEntries,
  dbCountEntriesNewerThan,
  dbListNamespaces,
  dbDeleteCorruptEntryExact,
  dbDeleteKeys,
  dbFindDamagedKeysIgnoringCase,
  dbKeepDamagedRow,
  dbListDamagedRowKeys,
  dbForEachEntry,
  dbGetMeta,
  dbImportTitleIfUntouched,
  dbIsLabelTaken,
  dbListEntries,
  dbListEntriesPage,
  dbListEntriesWithAcp,
  dbListKeys,
  dbListKeysMatching,
  dbListTitlesAfterCursor,
  dbReadAllEntries,
  dbReadEntryAnyNamespace,
  dbSelectExpiredCronRunRows,
  dbCountCombinedEntries,
  dbListCombinedEntriesChunk,
  dbReadEntriesByLabel,
  dbReadEntriesByParent,
  dbReadEntriesByParents,
  dbReadChildKeysByParents,
  dbReadEntriesBySessionFile,
  dbReadEntriesBySessionId,
  dbReadEntriesBySessionIds,
  dbReadEntriesByKeys,
  dbReadEntriesByKeysCaseInsensitive,
  dbReadSessionFieldsByKeys,
  type SessionBatchField,
  type SessionBatchFields,
  dbReadEntry,
  dbReadEntryStrict,
  dbReadEntryCaseInsensitive,
  dbReadRawRows,
  dbReadUpdatedAt,
  dbReplaceAllEntries,
  dbReplaceDamagedRowAtomic,
  dbRestoreRawRows,
  dbRestoreTitle,
  dbSetMeta,
  dbSetTitle,
  dbUpsertEntry,
  inspectSessionsDbMigrationMarker,
  migrationMarkerKey,
  runSessionsDbWrite,
  type DamagedKeysReadResult,
  type RawStoredSessionRow,
  dbSupportsCombinedListing,
  sessionStoreNamespace,
  type SessionCombinedChunk,
  type SessionCombinedCursor,
  type SessionCombinedListFilter,
  type SessionDbNamespacedRow,
  type SessionParentRelation,
  type SessionDbRow,
  type SessionExpiredCronRunRow,
  type SessionNamespacedEntry,
  type SessionDbEntryReadResult,
  type SessionDbListPage,
  type SessionListOptions,
  type SessionTitleWriteResult,
  sessionsDbReady,
} from "./sessions-db.js";
import {
  capEntryCount,
  getActiveSessionMaintenanceWarning,
  pruneStaleEntries,
  resolveMaintenanceConfig,
  SESSION_MAINTENANCE_TRASH_REQUIRED_MESSAGE,
  type ResolvedSessionMaintenanceConfig,
  type SessionMaintenanceWarning,
} from "./store-maintenance.js";
import { applySessionStoreMigrations } from "./store-migrations.js";
import {
  mergeSessionEntry,
  mergeSessionEntryPreserveActivity,
  normalizeSessionRuntimeModelFields,
  type SessionEntry,
  type SessionTitleSource,
} from "./types.js";

const log = createSubsystemLogger("sessions/store");
const warnedDestructiveMaintenanceStorePaths = new Set<string>();

function isSessionStoreRecord(value: unknown): value is Record<string, SessionEntry> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeSessionEntryDelivery(entry: SessionEntry): SessionEntry {
  const normalized = normalizeSessionDeliveryFields({
    channel: entry.channel,
    lastChannel: entry.lastChannel,
    lastTo: entry.lastTo,
    lastAccountId: entry.lastAccountId,
    lastThreadId: entry.lastThreadId ?? entry.deliveryContext?.threadId ?? entry.origin?.threadId,
    deliveryContext: entry.deliveryContext,
  });
  const nextDelivery = normalized.deliveryContext;
  const sameDelivery =
    (entry.deliveryContext?.channel ?? undefined) === nextDelivery?.channel &&
    (entry.deliveryContext?.to ?? undefined) === nextDelivery?.to &&
    (entry.deliveryContext?.accountId ?? undefined) === nextDelivery?.accountId &&
    (entry.deliveryContext?.threadId ?? undefined) === nextDelivery?.threadId;
  const sameLast =
    entry.lastChannel === normalized.lastChannel &&
    entry.lastTo === normalized.lastTo &&
    entry.lastAccountId === normalized.lastAccountId &&
    entry.lastThreadId === normalized.lastThreadId;
  if (sameDelivery && sameLast) {
    return entry;
  }
  return {
    ...entry,
    deliveryContext: nextDelivery,
    lastChannel: normalized.lastChannel,
    lastTo: normalized.lastTo,
    lastAccountId: normalized.lastAccountId,
    lastThreadId: normalized.lastThreadId,
  };
}

function removeThreadFromDeliveryContext(context?: DeliveryContext): DeliveryContext | undefined {
  if (!context || context.threadId == null) {
    return context;
  }
  const next: DeliveryContext = { ...context };
  delete next.threadId;
  return next;
}

/**
 * The store's spelling of the canonical session-key fold. It is the shared
 * `normalizeSessionKey`; the alias stays because the store's own callers read
 * better with the "store key" name.
 */
export function normalizeStoreSessionKey(sessionKey: string): string {
  return normalizeSessionKey(sessionKey);
}

export function resolveSessionStoreEntry(params: { store: Record<string, SessionEntry>; sessionKey: string }): {
  normalizedKey: string;
  existing: SessionEntry | undefined;
  legacyKeys: string[];
} {
  const trimmedKey = params.sessionKey.trim();
  const normalizedKey = normalizeStoreSessionKey(trimmedKey);
  const legacyKeySet = new Set<string>();
  if (trimmedKey !== normalizedKey && Object.prototype.hasOwnProperty.call(params.store, trimmedKey)) {
    legacyKeySet.add(trimmedKey);
  }
  let existing = params.store[normalizedKey] ?? (legacyKeySet.size > 0 ? params.store[trimmedKey] : undefined);
  let existingUpdatedAt = existing?.updatedAt ?? 0;
  for (const [candidateKey, candidateEntry] of Object.entries(params.store)) {
    if (candidateKey === normalizedKey) {
      continue;
    }
    if (candidateKey.toLowerCase() !== normalizedKey) {
      continue;
    }
    legacyKeySet.add(candidateKey);
    const candidateUpdatedAt = candidateEntry?.updatedAt ?? 0;
    if (!existing || candidateUpdatedAt > existingUpdatedAt) {
      existing = candidateEntry;
      existingUpdatedAt = candidateUpdatedAt;
    }
  }
  return {
    normalizedKey,
    existing,
    legacyKeys: [...legacyKeySet],
  };
}

function normalizeSessionStore(store: Record<string, SessionEntry>): void {
  for (const [key, entry] of Object.entries(store)) {
    if (!entry) {
      continue;
    }
    const normalized = normalizeSessionEntryDelivery(normalizeSessionRuntimeModelFields(entry));
    if (normalized !== entry) {
      store[key] = normalized;
    }
  }
}

export function clearSessionStoreCacheForTest(): void {
  closeSessionsDb();
  sessionStoreMigrationOutcomes.clear();
  titleMigrationAttempted.clear();
  titleReconcileScheduled.clear();
  for (const queue of LOCK_QUEUES.values()) {
    for (const task of queue.pending) {
      task.reject(new Error("session store queue cleared for test"));
    }
  }
  LOCK_QUEUES.clear();
}

type LoadSessionStoreOptions = {
  skipCache?: boolean;
  /** Return the cached store without a defensive clone; caller must not mutate. */
  readonlyView?: boolean;
};

/**
 * Read the legacy JSON file store. Used as the fail-open fallback when the
 * SQLite store cannot open, and by the one-time JSON->DB import. Retries up to 3
 * times on Windows where the temp-file + rename write is not fully atomic (a
 * reader can briefly see a 0-byte or locked file); a short synchronous backoff
 * lets the writer finish.
 */
// Read the legacy `sessions.json` JSON file. MIGRATION-ONLY: the sole legitimate
// caller is the one-time importer `ensureSessionStoreMigrated`. SQLite is the
// authoritative runtime backend; nothing else should read the legacy file. The
// deliberately verbose name makes any stray caller obvious at a glance / in grep.
function importLegacySessionStoreJsonFile(storePath: string): Record<string, SessionEntry> {
  const maxReadAttempts = process.platform === "win32" ? 3 : 1;
  const retryBuf = maxReadAttempts > 1 ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxReadAttempts; attempt++) {
    try {
      const raw = fs.readFileSync(storePath, "utf-8");
      if (raw.length === 0 && attempt < maxReadAttempts - 1) {
        Atomics.wait(retryBuf!, 0, 0, 50);
        continue;
      }
      const parsed = JSON.parse(raw);
      if (!isSessionStoreRecord(parsed)) {
        throw new TypeError("legacy session store root is not an object");
      }
      return parsed;
    } catch (error) {
      lastError = error;
      if (attempt < maxReadAttempts - 1) {
        Atomics.wait(retryBuf!, 0, 0, 50);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error("legacy session store read failed");
}

/**
 * Read the whole session store as a map. SURVIVES only for genuine needs-all
 * callers (listing, sweeps, maintenance) -- at 100k+ sessions this is paginated
 * via the provider's `list`. Hot paths must use the point-query helpers
 * (`resolveEntryFromDb` / `updateSessionStoreEntry`), never this. The DB returns
 * a fresh object per row, so no defensive clone is needed; `skipCache` /
 * `readonlyView` are obsolete no-ops (the DB is the cache).
 */
/**
 * Read the whole store for one agent as the legacy `Record<key, entry>` map.
 *
 * `caller` is REQUIRED and has no default. Until #735 the read-all loop-holder
 * marker carried only the namespace, so a burst of eight holds five minutes
 * after boot on tenant-1a2b3c4e could not be attributed to a job from the log at
 * all. The tag is a short stable string (`cron-reaper:sweep`,
 * `gateway:session-lookup`, ...) and is threaded into the marker and into the
 * slow-read warning. A parameter with a default would have been omitted
 * exactly where it was needed, so the type forces every site to name itself.
 */
export function loadSessionStore(
  storePath: string,
  caller: string,
  opts: LoadSessionStoreOptions = {},
): Record<string, SessionEntry> {
  void opts;
  dbActiveFor(storePath);
  const store = dbReadAllEntries(storePath, caller);
  applySessionStoreMigrations(store);
  return store;
}

/**
 * Resolve a single entry by key via a point query (O(1)) -- the scale-safe
 * replacement for `loadSessionStore` + `resolveSessionStoreEntry` on the hot
 * path. Post-migration every key is normalised, so the normalised lookup hits;
 * the trimmed-key fallback covers any pre-normalisation straggler.
 */
function resolveEntryFromDb(
  storePath: string,
  sessionKey: string,
): {
  normalizedKey: string;
  existing: SessionEntry | undefined;
  legacyKeys: string[];
} {
  dbActiveFor(storePath);
  const trimmed = sessionKey.trim();
  const normalizedKey = normalizeStoreSessionKey(trimmed);
  let existing = dbReadEntry(storePath, normalizedKey);
  const legacyKeys: string[] = [];
  if (!existing && trimmed !== normalizedKey) {
    const alt = dbReadEntry(storePath, trimmed);
    if (alt) {
      existing = alt;
      legacyKeys.push(trimmed);
    }
  }
  return { normalizedKey, existing, legacyKeys };
}

/**
 * Rebuild a store map keyed strictly by normalised session keys, collapsing any
 * case-variant duplicates (newest `updatedAt` wins). The DB must only ever hold
 * normalised keys so the point-query path (`resolveEntryFromDb`) is an exact O(1)
 * lookup -- the old whole-map read scanned case-insensitively; we move that work
 * to write time instead.
 */
function collapseToNormalizedKeys(store: Record<string, SessionEntry>): Record<string, SessionEntry> {
  const out: Record<string, SessionEntry> = {};
  for (const [key, entry] of Object.entries(store)) {
    if (!entry) {
      continue;
    }
    const nk = normalizeStoreSessionKey(key);
    const prev = out[nk];
    if (!prev || (entry.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      out[nk] = entry;
    }
  }
  return out;
}

// ── One-time, gated JSON -> SQLite migration (per agent store path) ──────────

export type SessionStoreLegacySource = "none" | "sessions_json" | "premigration_backup" | "both";

export type SessionStoreMigrationState = "complete" | "not_needed" | "pending" | "failed";

export type SessionStoreLegacyMigrationIssue = {
  code:
    | "legacy_read_failed"
    | "legacy_migration_failed"
    | "legacy_sources_conflict"
    | "unreconciled_session_store_sources"
    | "invalid_migration_marker"
    | "backup_without_marker"
    | "store_path_unreadable";
  errno?: string;
};

export type SessionStoreLegacyMigrationInspection = {
  migration: SessionStoreMigrationState;
  legacySource: SessionStoreLegacySource;
  sessionsDirectoryExists: boolean;
  issues: SessionStoreLegacyMigrationIssue[];
};

const sessionStoreMigrationOutcomes = new Map<string, SessionStoreLegacyMigrationInspection>();
const titleMigrationAttempted = new Set<string>();
const titleReconcileScheduled = new Set<string>();
const TITLE_RECONCILE_BATCH_SIZE = 32;

/** Force a cold inspector to re-read DB and filesystem evidence on every pass. */
export function invalidateSessionStoreMigrationOutcomeForInspection(storePath: string): void {
  sessionStoreMigrationOutcomes.delete(storePath);
}

function safeErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : undefined;
}

function inspectLegacyPaths(storePath: string): {
  legacySource: SessionStoreLegacySource;
  sessionsDirectoryExists: boolean;
  issues: SessionStoreLegacyMigrationIssue[];
} {
  const issues: SessionStoreLegacyMigrationIssue[] = [];
  const sessionsDir = path.dirname(storePath);
  let sessionsDirectoryExists = false;
  try {
    sessionsDirectoryExists = fs.statSync(sessionsDir).isDirectory();
    if (!sessionsDirectoryExists) {
      issues.push({ code: "store_path_unreadable" });
    }
  } catch (error) {
    if (safeErrorCode(error) !== "ENOENT") {
      issues.push({
        code: "store_path_unreadable",
        ...(safeErrorCode(error) ? { errno: safeErrorCode(error) } : {}),
      });
    }
  }

  const fileExists = (file: string): boolean => {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) {
        issues.push({ code: "store_path_unreadable" });
        return false;
      }
      return true;
    } catch (error) {
      if (safeErrorCode(error) !== "ENOENT") {
        issues.push({
          code: "store_path_unreadable",
          ...(safeErrorCode(error) ? { errno: safeErrorCode(error) } : {}),
        });
      }
      return false;
    }
  };
  const live = fileExists(storePath);
  const backup = fileExists(`${storePath}.premigration.bak`);
  const legacySource: SessionStoreLegacySource = live
    ? backup
      ? "both"
      : "sessions_json"
    : backup
      ? "premigration_backup"
      : "none";
  return { legacySource, sessionsDirectoryExists, issues };
}

/** Non-mutating filesystem evidence used when the shared database is unavailable. */
export function inspectSessionStoreLegacyPaths(storePath: string): {
  legacySource: SessionStoreLegacySource;
  sessionsDirectoryExists: boolean;
  issues: SessionStoreLegacyMigrationIssue[];
} {
  return inspectLegacyPaths(storePath);
}

/**
 * Import a legacy `sessions.json` into SQLite exactly once per store path, gated
 * by a marker row so it never re-runs (same discipline as the auth single-store
 * migration). Synchronous (cannot interleave on the event loop) and atomic (one
 * reconcile transaction). On success the JSON is renamed to `.premigration.bak`
 * (kept, never deleted).
 *
 * SQLite is the sole authority -- there is NO runtime file fallback. This is the
 * ONLY function that reads the legacy file (via `importLegacySessionStoreJsonFile`).
 * On any failure we log and leave the legacy file untouched; the marker stays
 * unset so the next access retries. If SQLite genuinely cannot open, the read /
 * write paths return empty rather than reading the file (the operator's
 * "no degraded mode" decision); the data is preserved in `sessions.json` until a
 * later boot migrates it.
 */
function ensureSessionStoreMigrated(storePath: string): SessionStoreLegacyMigrationInspection {
  const cached = sessionStoreMigrationOutcomes.get(storePath);
  if (cached) {
    return cached;
  }
  // sessionsDbReady() opens the DB lazily; false only on a permanent open failure,
  // in which case we skip (and retry on the next access) rather than read the file.
  if (!sessionsDbReady()) {
    return { migration: "pending", ...inspectLegacyPaths(storePath) };
  }
  try {
    const marker = inspectSessionsDbMigrationMarker(storePath);
    if (marker.state === "invalid") {
      const paths = inspectLegacyPaths(storePath);
      const invalidMarker = marker.issues.find((issue) => issue.code === "invalid_migration_marker");
      const databaseFailure = marker.issues.find((issue) => issue.code !== "invalid_migration_marker");
      return {
        migration: "failed",
        ...paths,
        issues: [
          ...paths.issues,
          invalidMarker
            ? { code: "invalid_migration_marker" }
            : {
                code: "legacy_migration_failed",
                ...(databaseFailure?.errno ? { errno: databaseFailure.errno } : {}),
              },
        ],
      };
    }
    if (marker.state === "valid") {
      const result = {
        migration: "complete" as const,
        ...inspectLegacyPaths(storePath),
      };
      sessionStoreMigrationOutcomes.set(storePath, result);
      return result;
    }
    const paths = inspectLegacyPaths(storePath);
    if (paths.issues.length > 0) {
      return { migration: "failed", ...paths };
    }
    if (!paths.sessionsDirectoryExists && paths.legacySource === "none") {
      const result = { migration: "not_needed" as const, ...paths };
      sessionStoreMigrationOutcomes.set(storePath, result);
      return result;
    }
    if (paths.legacySource === "both") {
      return {
        migration: "failed",
        ...paths,
        issues: [...paths.issues, { code: "legacy_sources_conflict" }],
      };
    }
    if (paths.legacySource === "premigration_backup") {
      return {
        migration: "failed",
        ...paths,
        issues: [...paths.issues, { code: "backup_without_marker" }],
      };
    }
    if (paths.legacySource === "sessions_json" && dbCountEntries(storePath) > 0) {
      return {
        migration: "failed",
        ...paths,
        issues: [...paths.issues, { code: "unreconciled_session_store_sources" }],
      };
    }
    let fileStore: Record<string, SessionEntry> | undefined;
    if (paths.legacySource === "sessions_json") {
      try {
        fileStore = importLegacySessionStoreJsonFile(storePath);
      } catch (error) {
        return {
          migration: "failed",
          ...paths,
          issues: [
            ...paths.issues,
            {
              code: "legacy_read_failed",
              ...(safeErrorCode(error) ? { errno: safeErrorCode(error) } : {}),
            },
          ],
        };
      }
    }
    const hasEntries = !!fileStore && Object.keys(fileStore).length > 0;
    if (fileStore && hasEntries) {
      applySessionStoreMigrations(fileStore);
      normalizeSessionStore(fileStore);
      dbReplaceAllEntries(storePath, collapseToNormalizedKeys(fileStore));
    }
    dbSetMeta(migrationMarkerKey(storePath), new Date().toISOString());
    if (inspectSessionsDbMigrationMarker(storePath).state !== "valid") {
      throw new Error("session store migration marker write failed");
    }
    if (hasEntries) {
      try {
        fs.renameSync(storePath, `${storePath}.premigration.bak`);
      } catch {
        // rename failure is harmless: the marker means we will not re-import.
      }
    }
    const result = {
      migration: fileStore ? ("complete" as const) : ("not_needed" as const),
      ...inspectLegacyPaths(storePath),
    };
    sessionStoreMigrationOutcomes.set(storePath, result);
    return result;
  } catch (err) {
    // Do not cache failure: a later access can retry after the source is repaired.
    log.warn(`session store migration failed for ${storePath}: ${err instanceof Error ? err.message : String(err)}`);
    const paths = inspectLegacyPaths(storePath);
    return {
      migration: "failed",
      ...paths,
      issues: [
        ...paths.issues,
        {
          code: "legacy_migration_failed",
          ...(safeErrorCode(err) ? { errno: safeErrorCode(err) } : {}),
        },
      ],
    };
  }
}

/** Strict migration/source status for cold destructive workflows. */
export function inspectSessionStoreLegacyMigration(storePath: string): SessionStoreLegacyMigrationInspection {
  return ensureSessionStoreMigrated(storePath);
}

/**
 * Ensures the one-time legacy-JSON import has run, then reports SQLite as the
 * backend. SQLite is always authoritative now (no file fallback), so this is
 * effectively `ensureSessionStoreMigrated` + `true`. Retained as a thin shim so
 * the read/write call sites read unchanged while their dead file branches go away.
 */
function dbActiveFor(storePath: string): boolean {
  ensureSessionStoreMigrated(storePath);
  ensureSessionTitleAuthorityMigration(storePath);
  scheduleSessionTitleReconcile(storePath);
  return true;
}

function titleMigrationMarkerKey(storePath: string): string {
  return `title_authority_copy_v1:${sessionStoreNamespace(storePath)}`;
}

/**
 * Copy the old catalog title cache once, without reading any transcript. The
 * report itself is the marker: success and failure are both final so startup
 * never enters a retry loop. The bounded reconciler handles later cache drift.
 */
function ensureSessionTitleAuthorityMigration(storePath: string): void {
  const markerKey = titleMigrationMarkerKey(storePath);
  if (titleMigrationAttempted.has(markerKey) || dbGetMeta(markerKey) !== undefined) {
    return;
  }
  titleMigrationAttempted.add(markerKey);
  const namespace = sessionStoreNamespace(storePath);
  let scanned = 0;
  let copied = 0;
  let failed = 0;
  let failure: string | undefined;
  try {
    const rows = listLegacySessionTitleCache(namespace);
    scanned = rows.length;
    for (const row of rows) {
      try {
        const result = dbImportTitleIfUntouched({
          storePath,
          sessionKey: row.sessionKey,
          title: row.title ?? "",
          titleSource: row.titleSource,
        });
        if (result.state === "changed") {
          copied += 1;
        }
      } catch {
        failed += 1;
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const status = failure || failed > 0 ? "failed" : "complete";
  dbSetMeta(
    markerKey,
    JSON.stringify({
      status,
      scanned,
      copied,
      failed,
      completedAt: new Date().toISOString(),
    }),
  );
  const summary = `title authority copy ${status} for ${namespace}: scanned=${scanned}, copied=${copied}, failed=${failed}`;
  if (status === "failed") {
    log.warn(failure ? `${summary}; ${failure}` : summary);
  } else {
    log.info(summary);
  }
}

export type SessionTitleReconcileBatchResult = {
  processed: number;
  cursor: number;
  done: boolean;
  failures: number;
};

/** One bounded, restart-safe authority-to-cache reconciliation slice. */
export function reconcileSessionTitleCacheBatch(
  storePath: string,
  batchSize = TITLE_RECONCILE_BATCH_SIZE,
): SessionTitleReconcileBatchResult {
  const agentId = sessionStoreNamespace(storePath);
  const state = readSessionTitleReconcileState(agentId);
  const rows = dbListTitlesAfterCursor(storePath, state.cursor, batchSize);
  let cursor = state.cursor;
  let failures = 0;
  let lastError: string | null = state.lastError;
  for (const row of rows) {
    cursor = row.cursor;
    try {
      reconcileExistingSessionTitleCache(row.sessionKey, {
        title: row.title,
        titleSource: row.titleSource,
      });
    } catch (error) {
      failures += 1;
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  const done = rows.length < Math.max(1, Math.floor(batchSize));
  writeSessionTitleReconcileState({
    agentId,
    state: done ? (lastError ? "failed" : "ready") : "running",
    cursor,
    attempts: state.attempts + rows.length,
    lastError,
  });
  if (done) {
    const summary = `title cache reconcile ${lastError ? "failed" : "complete"} for ${agentId}: cursor=${cursor}, failures=${failures}`;
    if (lastError) {
      log.warn(summary);
    } else {
      log.info(summary);
    }
  }
  return { processed: rows.length, cursor, done, failures };
}

function scheduleSessionTitleReconcile(storePath: string): void {
  if (process.env.VITEST) {
    return;
  }
  const agentId = sessionStoreNamespace(storePath);
  if (titleReconcileScheduled.has(agentId)) {
    return;
  }
  titleReconcileScheduled.add(agentId);
  const hash = Array.from(agentId).reduce((sum, char) => (sum + char.charCodeAt(0)) % 500, 0);
  const runSlice = () => {
    try {
      const result = reconcileSessionTitleCacheBatch(storePath);
      if (!result.done) {
        setTimeout(runSlice, 250).unref();
      }
    } catch (error) {
      log.warn(
        `title cache reconcile could not run for ${agentId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  setTimeout(runSlice, 750 + hash).unref();
}

export function readSessionUpdatedAt(params: { storePath: string; sessionKey: string }): number | undefined {
  const { storePath, sessionKey } = params;
  try {
    if (dbActiveFor(storePath)) {
      // Hot per-inbound path (idle-reset detection): read only the indexed
      // `updated_at` column, never deserialise the whole entry.
      const trimmed = sessionKey.trim();
      const normalizedKey = normalizeStoreSessionKey(trimmed);
      const ts = dbReadUpdatedAt(storePath, normalizedKey);
      if (ts !== undefined) {
        return ts;
      }
      return trimmed !== normalizedKey ? dbReadUpdatedAt(storePath, trimmed) : undefined;
    }
    return resolveEntryFromDb(storePath, sessionKey).existing?.updatedAt;
  } catch {
    return undefined;
  }
}

/**
 * Point-query a single entry by key (O(1)). The scale-safe replacement for
 * `loadSessionStore(storePath)[key]` on every "needs-one" caller -- never
 * materialise the whole agent's session map just to read one row.
 */
export function getSessionEntry(storePath: string, sessionKey: string): SessionEntry | undefined {
  try {
    return resolveEntryFromDb(storePath, sessionKey).existing;
  } catch {
    return undefined;
  }
}

/** Strict point-read for destructive maintenance. Never reports a failed read as missing. */
export function getSessionEntryStrict(storePath: string, sessionKey: string): SessionDbEntryReadResult {
  const migration = ensureSessionStoreMigrated(storePath);
  if (migration.migration === "failed" || migration.migration === "pending") {
    return { state: "unavailable" };
  }
  return getStoredSessionRowStrict(storePath, sessionKey);
}

/**
 * What the database itself holds under a chat's key: `missing` only when it answered that there is no row, whatever
 * became of the import of an older `sessions.json`. For a start, which a chat with no row yet must pass; maintenance that
 * deletes asks `getSessionEntryStrict`.
 */
export function getStoredSessionRowStrict(storePath: string, sessionKey: string): SessionDbEntryReadResult {
  const trimmed = sessionKey.trim();
  const normalizedKey = normalizeStoreSessionKey(trimmed);
  const primary = dbReadEntryStrict(storePath, normalizedKey);
  if (primary.state !== "missing" || trimmed === normalizedKey) {
    return primary;
  }
  return dbReadEntryStrict(storePath, trimmed);
}

/** Case-insensitive strict check over a bounded set of candidate session keys. */
export function findDamagedSessionKeys(storePath: string, sessionKeys: readonly string[]): DamagedKeysReadResult {
  const migration = ensureSessionStoreMigrated(storePath);
  if (migration.migration === "failed" || migration.migration === "pending") {
    return { state: "unavailable" };
  }
  return dbFindDamagedKeysIgnoringCase(storePath, sessionKeys);
}

type DegradedRawStoreFile =
  | { kind: "missing" }
  | { kind: "corrupt_file" }
  | { kind: "object"; raw: Record<string, unknown>; damagedKeys: string[] };

function readDegradedRawStoreFile(storePath: string): DegradedRawStoreFile {
  let rawText: string;
  try {
    rawText = fs.readFileSync(storePath, "utf-8");
  } catch {
    return { kind: "missing" };
  }
  if (!rawText.trim()) {
    return { kind: "missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { kind: "corrupt_file" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "corrupt_file" };
  }
  const raw = parsed as Record<string, unknown>;
  const damagedKeys: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      damagedKeys.push(key);
    }
  }
  return { kind: "object", raw, damagedKeys };
}

/**
 * Authoritatively resolve one entry by key, exact-first then case-insensitive,
 * returning the actual stored key. The scale-safe replacement for
 * `loadSessionStore` + `resolveSessionStoreEntry`: in DB mode it is an exact point
 * query (O(1)) and, only on a miss, a single case-insensitive SQLite lookup (key
 * scan, one row deserialised) -- never a whole-store read + JSON.parse of every row.
 * A miss is authoritative (the session genuinely has no row), so runtime callers no
 * longer fall back to a whole-store scan on lookups for absent/legacy-cased keys.
 * Falls back to the degraded whole-file read only when SQLite is unavailable.
 */
export function resolveSessionEntryByKey(
  storePath: string,
  sessionKey: string,
): { key: string; entry: SessionEntry } | undefined {
  try {
    if (dbActiveFor(storePath)) {
      const exact = resolveEntryFromDb(storePath, sessionKey);
      if (exact.existing) {
        return {
          key: exact.legacyKeys[0] ?? exact.normalizedKey,
          entry: exact.existing,
        };
      }
      return dbReadEntryCaseInsensitive(storePath, exact.normalizedKey);
    }
    const store = loadSessionStore(storePath, "store:degraded:resolve-by-key");
    const m = resolveSessionStoreEntry({ store, sessionKey });
    return m.existing ? { key: m.legacyKeys[0] ?? m.normalizedKey, entry: m.existing } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Point-query a SMALL fixed set of keys in one round-trip (O(k)). Mirrors
 * `getSessionEntry`'s per-key resolution (normalised first, trimmed fallback) but
 * batched, so callers that probe a bounded candidate set of key spellings (runtime
 * alias/legacy variants, `sessions.preview`) never materialise the whole map.
 * Returns a Map keyed by the ORIGINAL requested key. Only existing keys appear.
 */
export function getManySessionEntries(storePath: string, sessionKeys: readonly string[]): Map<string, SessionEntry> {
  const out = new Map<string, SessionEntry>();
  try {
    if (sessionKeys.length === 0) {
      return out;
    }
    if (!dbActiveFor(storePath)) {
      // File backend (degraded fail-open; removed in the no-degraded-mode phase).
      const store = loadSessionStore(storePath, "store:degraded:get-many");
      for (const key of sessionKeys) {
        const r = resolveSessionStoreEntry({ store, sessionKey: key });
        if (r.existing) {
          out.set(key, r.existing);
        }
      }
      return out;
    }
    const candidates = new Set<string>();
    const perKey = sessionKeys.map((requested) => {
      const trimmed = requested.trim();
      const normalized = normalizeStoreSessionKey(trimmed);
      candidates.add(normalized);
      if (trimmed !== normalized) {
        candidates.add(trimmed);
      }
      return { requested, normalized, trimmed };
    });
    const found = dbReadEntriesByKeys(storePath, [...candidates]);
    for (const { requested, normalized, trimmed } of perKey) {
      const entry = found.get(normalized) ?? found.get(trimmed);
      if (entry) {
        out.set(requested, entry);
      }
    }
    return out;
  } catch {
    return out;
  }
}

/** Read selected fields for `(storePath, sessionKey)` pairs in one DB query; store errors propagate. */
export function getManySessionFields(
  targets: ReadonlyArray<{ storePath: string; sessionKey: string }>,
  fields: readonly SessionBatchField[],
): Map<string, SessionBatchFields> {
  const out = new Map<string, SessionBatchFields>();
  if (targets.length === 0 || fields.length === 0) {
    return out;
  }
  const seenPaths = new Set<string>();
  const dbLookups: Array<{ storePath: string; sessionKey: string }> = [];
  const dbRes: Array<{ requested: string; ns: string; norm: string; trimmed: string }> = [];

  for (const { storePath, sessionKey } of targets) {
    const trimmed = sessionKey.trim();
    if (!trimmed) {
      continue;
    }
    if (!seenPaths.has(storePath)) {
      seenPaths.add(storePath);
      dbActiveFor(storePath);
    }
    const ns = sessionStoreNamespace(storePath);
    const norm = normalizeStoreSessionKey(trimmed);
    dbLookups.push({ storePath, sessionKey: norm });
    if (trimmed !== norm) {
      dbLookups.push({ storePath, sessionKey: trimmed });
    }
    dbRes.push({ requested: sessionKey, ns, norm, trimmed });
  }

  if (dbLookups.length > 0) {
    const found = dbReadSessionFieldsByKeys(dbLookups, fields);
    for (const { requested, ns, norm, trimmed } of dbRes) {
      const row = found.get(`${ns}\0${norm}`) ?? found.get(`${ns}\0${trimmed}`);
      if (row) {
        out.set(requested, row);
      }
    }
  }
  return out;
}

export type SessionParentLookupTarget = {
  agentId: string;
  storePath: string;
};

export type SessionParentLookupEntry = SessionParentLookupTarget & SessionDbRow;

/**
 * Reverse-query child entries across a bounded set of agent stores. Migration
 * is ensured for each store before the shared SQLite lookup, then only matching
 * child rows are deserialised.
 */
export function findSessionEntriesByParent(
  targets: readonly SessionParentLookupTarget[],
  parentSessionKey: string,
): SessionParentLookupEntry[] {
  const targetByNamespace = new Map<string, { agentId: string; storePath: string }>();
  for (const target of targets) {
    ensureSessionStoreMigrated(target.storePath);
    targetByNamespace.set(sessionStoreNamespace(target.storePath), target);
  }
  return dbReadEntriesByParent(
    [...targetByNamespace.values()].map((target) => target.storePath),
    parentSessionKey,
  ).flatMap((row) => {
    const target = targetByNamespace.get(row.namespace);
    return target
      ? [
          {
            agentId: target.agentId,
            storePath: target.storePath,
            sessionKey: row.sessionKey,
            entry: row.entry,
          },
        ]
      : [];
  });
}

/**
 * Reverse-query child entries for many parents in batched SQL queries. Ensures
 * store migration ONCE per target list (not once per parent node) and groups
 * matching rows by trimmed parent key.
 */
export function findSessionEntriesByParents(
  targets: readonly SessionParentLookupTarget[],
  parentSessionKeys: readonly string[],
): Map<string, SessionParentLookupEntry[]> {
  const out = new Map<string, SessionParentLookupEntry[]>();
  const parents = [...new Set(parentSessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (parents.length === 0 || targets.length === 0) {
    return out;
  }
  const targetByNamespace = new Map<string, SessionParentLookupTarget>();
  for (const target of targets) {
    ensureSessionStoreMigrated(target.storePath);
    targetByNamespace.set(sessionStoreNamespace(target.storePath), target);
  }
  const rows = dbReadEntriesByParents(
    [...targetByNamespace.values()].map((target) => target.storePath),
    parents,
  );
  for (const row of rows) {
    const target = targetByNamespace.get(row.namespace);
    if (!target) {
      continue;
    }
    const item: SessionParentLookupEntry = {
      agentId: target.agentId,
      storePath: target.storePath,
      sessionKey: row.sessionKey,
      entry: row.entry,
    };
    const bucket = out.get(row.parentKey);
    if (bucket) {
      bucket.push(item);
    } else {
      out.set(row.parentKey, [item]);
    }
  }
  return out;
}

/** Reverse lookups over the v5 expression indexes, shaped like the parent one. */
function findSessionEntriesByIndexedPath(
  targets: readonly SessionParentLookupTarget[],
  read: (storePaths: readonly string[], value: string) => SessionDbNamespacedRow[],
  value: string,
): SessionParentLookupEntry[] {
  const targetByNamespace = new Map<string, SessionParentLookupTarget>();
  for (const target of targets) {
    ensureSessionStoreMigrated(target.storePath);
    targetByNamespace.set(sessionStoreNamespace(target.storePath), target);
  }
  return read(
    [...targetByNamespace.values()].map((target) => target.storePath),
    value,
  ).flatMap((row) => {
    const target = targetByNamespace.get(row.namespace);
    return target
      ? [
          {
            agentId: target.agentId,
            storePath: target.storePath,
            sessionKey: row.sessionKey,
            entry: row.entry,
          },
        ]
      : [];
  });
}

/**
 * Entries whose `sessionId` is exactly this, across a bounded set of agent
 * stores. The point-query replacement for `sessions.resolve`'s whole-map scan:
 * only matching rows are deserialised.
 */
export function findSessionEntriesBySessionId(
  targets: readonly SessionParentLookupTarget[],
  sessionId: string,
): SessionParentLookupEntry[] {
  return findSessionEntriesByIndexedPath(targets, dbReadEntriesBySessionId, sessionId);
}

/** Entries whose `label` is exactly this, across a bounded set of agent stores. */
/** Entries whose stored `sessionFile` is exactly this, over the expression index. */
export function findSessionEntriesBySessionFile(
  targets: readonly SessionParentLookupTarget[],
  sessionFile: string,
): SessionParentLookupEntry[] {
  return findSessionEntriesByIndexedPath(targets, dbReadEntriesBySessionFile, sessionFile);
}

export function findSessionEntriesByLabel(
  targets: readonly SessionParentLookupTarget[],
  label: string,
): SessionParentLookupEntry[] {
  return findSessionEntriesByIndexedPath(targets, dbReadEntriesByLabel, label);
}

/**
 * Entries for a bounded set of sessionIds. `sessions.usage` joins its discovered
 * transcripts back to their store rows with this instead of building a
 * sessionId map over the whole store.
 */
export function findSessionEntriesBySessionIds(
  targets: readonly SessionParentLookupTarget[],
  sessionIds: readonly string[],
): SessionParentLookupEntry[] {
  const targetByNamespace = new Map<string, SessionParentLookupTarget>();
  for (const target of targets) {
    ensureSessionStoreMigrated(target.storePath);
    targetByNamespace.set(sessionStoreNamespace(target.storePath), target);
  }
  return dbReadEntriesBySessionIds(
    [...targetByNamespace.values()].map((target) => target.storePath),
    sessionIds,
  ).flatMap((row) => {
    const target = targetByNamespace.get(row.namespace);
    return target
      ? [
          {
            agentId: target.agentId,
            storePath: target.storePath,
            sessionKey: row.sessionKey,
            entry: row.entry,
          },
        ]
      : [];
  });
}

export type { SessionCombinedChunk, SessionCombinedCursor } from "./sessions-db.js";

export type SessionChildKeyLookupEntry = {
  agentId: string;
  storePath: string;
  sessionKey: string;
  parentKey: string;
  relation: SessionParentRelation;
};

/**
 * The KEYS of many parents' children, with no blob deserialised.
 *
 * A listing's `childSessions` is a list of keys, so reading and JSON-parsing
 * each child's entry to discard it is waste -- and on an unbounded listing the
 * page's children ARE most of the store, so it parses a large part of it twice.
 */
export function findChildKeysByParents(
  targets: readonly SessionParentLookupTarget[],
  parentSessionKeys: readonly string[],
): SessionChildKeyLookupEntry[] {
  const targetByNamespace = new Map<string, SessionParentLookupTarget>();
  for (const target of targets) {
    ensureSessionStoreMigrated(target.storePath);
    targetByNamespace.set(sessionStoreNamespace(target.storePath), target);
  }
  return dbReadChildKeysByParents(
    [...targetByNamespace.values()].map((target) => target.storePath),
    parentSessionKeys,
  ).flatMap((row) => {
    const target = targetByNamespace.get(row.namespace);
    return target
      ? [
          {
            agentId: target.agentId,
            storePath: target.storePath,
            sessionKey: row.sessionKey,
            parentKey: row.parentKey,
            relation: row.relation,
          },
        ]
      : [];
  });
}

/** Namespace descriptors for a combined read, with migration ensured. */
function resolveCombinedNamespaces(targets: readonly SessionParentLookupTarget[]): {
  namespaces: Array<{ namespace: string; agentPrefix: string }>;
  targetByNamespace: Map<string, SessionParentLookupTarget>;
} {
  const targetByNamespace = new Map<string, SessionParentLookupTarget>();
  for (const target of targets) {
    ensureSessionStoreMigrated(target.storePath);
    targetByNamespace.set(sessionStoreNamespace(target.storePath), target);
  }
  return {
    namespaces: [...targetByNamespace.entries()].map(([namespace, target]) => ({
      namespace,
      agentPrefix: target.agentId,
    })),
    targetByNamespace,
  };
}

/** How many rows a combined listing matches, counted in SQL, no blob touched. */
export function countCombinedSessionEntries(params: {
  targets: readonly SessionParentLookupTarget[];
  filter: Omit<SessionCombinedListFilter, "namespaces">;
}): number {
  const { namespaces } = resolveCombinedNamespaces(params.targets);
  return dbCountCombinedEntries({ ...params.filter, namespaces });
}

export type SessionCombinedChunkResult = SessionCombinedChunk & {
  targetByNamespace: Map<string, SessionParentLookupTarget>;
};

/**
 * One resumable CHUNK of the combined listing. The cooperative caller counts
 * once, then walks chunks, yielding to the event loop between them.
 */
export function listCombinedSessionEntriesChunk(params: {
  targets: readonly SessionParentLookupTarget[];
  filter: Omit<SessionCombinedListFilter, "namespaces">;
  page?: { limit?: number; offset?: number; after?: SessionCombinedCursor };
}): SessionCombinedChunkResult {
  const { namespaces, targetByNamespace } = resolveCombinedNamespaces(params.targets);
  const chunk = dbListCombinedEntriesChunk({ ...params.filter, namespaces }, params.page ?? {});
  return { ...chunk, targetByNamespace };
}

/**
 * Whether the combined SQL listing can serve a request, or the caller must
 * fall back to the whole-map read.
 *
 * False when SQLite is unavailable (the store's standing fail-open posture), or
 * when the connection lacks REGEXP -- without it the cron-run exclusion cannot
 * be expressed exactly, and listing cron runs that today are hidden would be a
 * silent behaviour change rather than a slow one -- or when the recency index is
 * missing, without which the page would be a sort of the whole store.
 */
export function canListCombinedSessionEntries(targets: readonly SessionParentLookupTarget[]): boolean {
  if (targets.length === 0) {
    return false;
  }
  for (const target of targets) {
    if (!dbActiveFor(target.storePath)) {
      return false;
    }
  }
  return dbSupportsCombinedListing();
}

/**
 * Whether any OTHER entry already holds `label` (existence check, no whole-map
 * materialise). The single-row uniqueness primitive that replaces
 * `applySessionsPatchToStore`'s `Object.entries(store)` label scan. MUST be called
 * from inside a write-locked section (e.g. the patch updater) for the check to be
 * race-free against a concurrent claim of the same label.
 */
/**
 * The rows of one namespace whose keys match any of `sessionKeys` ignoring case.
 *
 * Built for the gateway's legacy-key cleanup (#735): it needs every case variant
 * of a bounded set of candidate keys, which is the one lookup `getSessionEntry`
 * and `getManySessionEntries` could not answer and the reason a whole-store read
 * survived in `resolveGatewaySessionStoreLookup`.
 */
export function getSessionEntriesIgnoringCase(
  storePath: string,
  sessionKeys: readonly string[],
): Map<string, SessionEntry> {
  try {
    if (!dbActiveFor(storePath)) {
      // File backend (degraded fail-open; removed in the no-degraded-mode phase).
      const store = loadSessionStore(storePath, "store:degraded:ignore-case");
      const wanted = new Set(sessionKeys.map((key) => key.trim().toLowerCase()).filter(Boolean));
      const out = new Map<string, SessionEntry>();
      for (const [key, entry] of Object.entries(store)) {
        if (entry && wanted.has(key.trim().toLowerCase())) {
          out.set(key, entry);
        }
      }
      return out;
    }
    return dbReadEntriesByKeysCaseInsensitive(storePath, sessionKeys);
  } catch {
    return new Map();
  }
}

export function isSessionLabelTaken(storePath: string, label: string, exceptKey?: string): boolean {
  try {
    if (dbActiveFor(storePath)) {
      const normalizedExcept = exceptKey !== undefined ? normalizeStoreSessionKey(exceptKey.trim()) : undefined;
      return dbIsLabelTaken(storePath, label, normalizedExcept);
    }
    // File backend (degraded fail-open): scan the map once.
    const store = loadSessionStore(storePath, "store:degraded:label-taken");
    const exceptNorm = exceptKey !== undefined ? normalizeStoreSessionKey(exceptKey.trim()) : undefined;
    for (const [key, entry] of Object.entries(store)) {
      if (entry?.label === label && normalizeStoreSessionKey(key) !== exceptNorm) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Read one page of entries (key + entry), newest-first by default, indexed on
 * `updated_at`. The scale-safe replacement for `loadSessionStore` on listing
 * paths. Falls back to a (sorted, sliced) whole-map read only when SQLite is
 * unavailable -- the same degraded path everything else uses.
 */
export function listSessionEntries(storePath: string, opts: SessionListOptions = {}): SessionDbRow[] {
  if (dbActiveFor(storePath)) {
    return dbListEntries(storePath, opts);
  }
  const store = loadSessionStore(storePath, "store:degraded:list");
  const rows = Object.entries(store)
    .map(([sessionKey, entry]) => ({ sessionKey, entry }))
    .toSorted((a, b) =>
      opts.order === "oldest"
        ? (a.entry.updatedAt ?? 0) - (b.entry.updatedAt ?? 0)
        : (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0),
    );
  const offset = opts.offset != null && opts.offset > 0 ? opts.offset : 0;
  const end = opts.limit != null && opts.limit >= 0 ? offset + opts.limit : undefined;
  return rows.slice(offset, end);
}

/**
 * Read a bounded page and report how many raw database rows were advanced over.
 * `rows.length` can be smaller when corrupt blobs are skipped.
 */
export function listSessionEntriesPage(storePath: string, opts: SessionListOptions = {}): SessionDbListPage {
  dbActiveFor(storePath);
  return dbListEntriesPage(storePath, opts);
}

/**
 * The entries of one namespace that carry ACP metadata, through the partial
 * index: the rows with `acp` are read and no others, whatever the namespace
 * holds. For the ACP startup identity scan, which must not page a tenant's
 * whole store on every boot.
 */
export function listSessionEntriesWithAcp(storePath: string): SessionDbRow[] {
  dbActiveFor(storePath);
  return dbListEntriesWithAcp(storePath);
}

/**
 * Stream every entry through `fn` one bounded page at a time so a genuine
 * whole-store sweep stays memory-bounded at any session count. Return `false`
 * from `fn` to stop early.
 */
export function forEachSessionEntry(
  storePath: string,
  fn: (row: SessionDbRow) => void | boolean,
  opts: { batchSize?: number; order?: SessionListOptions["order"] } = {},
): void {
  if (dbActiveFor(storePath)) {
    dbForEachEntry(storePath, fn, opts);
    return;
  }
  for (const row of listSessionEntries(storePath, { order: opts.order })) {
    if (fn(row) === false) {
      return;
    }
  }
}

/** Count entries for an agent without materialising any of them. */
/** Every namespace the shared store holds rows for; see dbListNamespaces. */
export function listSessionStoreNamespaces(): string[] {
  return dbListNamespaces();
}

export function countSessionEntries(storePath: string): number {
  if (dbActiveFor(storePath)) {
    return dbCountEntries(storePath);
  }
  return Object.keys(loadSessionStore(storePath, "store:degraded:count")).length;
}

/**
 * Count entries strictly newer than `updatedAt` (indexed). Bounded replacement
 * for the maintenance-warning recency-rank scan -- never materialises the map.
 */
export function countSessionEntriesNewerThan(storePath: string, updatedAt: number): number {
  if (dbActiveFor(storePath)) {
    return dbCountEntriesNewerThan(storePath, updatedAt);
  }
  const store = loadSessionStore(storePath, "store:degraded:count-newer");
  let n = 0;
  for (const entry of Object.values(store)) {
    if ((entry?.updatedAt ?? Number.NEGATIVE_INFINITY) > updatedAt) {
      n += 1;
    }
  }
  return n;
}

/**
 * All session keys for an agent, without deserialising any entry blob. For
 * callers that only need the live key set (e.g. routing-store maintenance).
 */
/**
 * Cron RUN sessions of one agent older than `cutoffMs`, selected in SQL.
 *
 * The scale-safe replacement for the reaper's whole-store scan (#735). Returns
 * only the three fields the sweep uses; nothing is deserialised. See
 * `dbSelectExpiredCronRunRows` for why the SQL can only over-select and why the
 * ordering is pinned.
 */
/**
 * Resolve one session key across every agent namespace, by index (#735).
 *
 * For a legacy key that does not encode its owning agent. The only previous
 * answer was to read every agent's whole store; `idx_sessions_session_key` makes
 * it a point query. Deterministic when two namespaces hold the same key.
 */
export function resolveSessionEntryAnyNamespace(sessionKey: string): SessionNamespacedEntry | undefined {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const normalized = normalizeStoreSessionKey(trimmed);
    return (
      dbReadEntryAnyNamespace(normalized) ?? (trimmed === normalized ? undefined : dbReadEntryAnyNamespace(trimmed))
    );
  } catch {
    return undefined;
  }
}

export function listExpiredCronRunEntries(storePath: string, cutoffMs: number): SessionExpiredCronRunRow[] {
  dbActiveFor(storePath);
  return dbSelectExpiredCronRunRows(storePath, cutoffMs);
}

/**
 * Session keys of one namespace matching any SQL `LIKE` pattern, keys only.
 *
 * The scale-safe way to find sessions by a fragment of their key (#735). The
 * patterns narrow; the caller's own predicate still decides.
 */
export function listSessionKeysMatching(storePath: string, patterns: readonly string[]): string[] {
  dbActiveFor(storePath);
  try {
    return dbListKeysMatching(storePath, patterns);
  } catch {
    return [];
  }
}

export function listSessionKeys(storePath: string): string[] {
  if (dbActiveFor(storePath)) {
    return dbListKeys(storePath);
  }
  return Object.keys(loadSessionStore(storePath, "store:degraded:list-keys"));
}

// ============================================================================
// Session Store Maintenance Diagnostics and Scoped Utilities
// ============================================================================

export type SessionMaintenanceApplyReport = {
  mode: ResolvedSessionMaintenanceConfig["mode"];
  beforeCount: number;
  afterCount: number;
  pruned: number;
  capped: number;
  diskBudget: SessionDiskBudgetSweepResult | null;
};

export {
  capEntryCount,
  getActiveSessionMaintenanceWarning,
  pruneStaleEntries,
  resolveMaintenanceConfig,
  SESSION_MAINTENANCE_TRASH_REQUIRED_MESSAGE,
};
export type { ResolvedSessionMaintenanceConfig, SessionMaintenanceWarning };

type SaveSessionStoreOptions = {
  /** Skip maintenance diagnostics (e.g. during one-time migrations). */
  skipMaintenance?: boolean;
  /** Active session key for warn-only maintenance. */
  activeSessionKey?: string;
  /**
   * Session keys that are allowed to drop persisted ACP metadata during this update.
   * All other updates preserve existing `entry.acp` blocks when callers replace the
   * whole session entry without carrying ACP state forward.
   */
  allowDropAcpMetaSessionKeys?: string[];
  /** Optional callback for warn-only maintenance. */
  onWarn?: (warning: SessionMaintenanceWarning) => void | Promise<void>;
  /** Optional callback with maintenance stats after a save. */
  onMaintenanceApplied?: (report: SessionMaintenanceApplyReport) => void | Promise<void>;
  /** Optional overrides used by maintenance commands. */
  maintenanceOverride?: Partial<ResolvedSessionMaintenanceConfig>;
};

function resolveMutableSessionStoreKey(store: Record<string, SessionEntry>, sessionKey: string): string | undefined {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(store, trimmed)) {
    return trimmed;
  }
  const normalized = normalizeStoreSessionKey(trimmed);
  if (Object.prototype.hasOwnProperty.call(store, normalized)) {
    return normalized;
  }
  return Object.keys(store).find((key) => normalizeStoreSessionKey(key) === normalized);
}

type MultiKeyPreservedSnapshot = {
  acpByKey: Map<string, NonNullable<SessionEntry["acp"]>>;
  /**
   * Live `sessionTarget` state keyed by normalized session key for every row
   * present before the mutation. `undefined` marks an existing row with no
   * target (absent-live), so a stale snapshot cannot resurrect one onto it; a
   * defined value marks a bound target that multi-key lifecycle writes cannot
   * drop or overwrite.
   */
  sessionTargetByNormalizedKey: Map<string, SessionEntry["sessionTarget"]>;
};

function collectMultiKeyPreservedSnapshot(store: Record<string, SessionEntry>): MultiKeyPreservedSnapshot {
  const acpByKey = new Map<string, NonNullable<SessionEntry["acp"]>>();
  const sessionTargetByNormalizedKey = new Map<string, SessionEntry["sessionTarget"]>();
  for (const [sessionKey, entry] of Object.entries(store)) {
    if (!entry) {
      continue;
    }
    if (entry.acp) {
      acpByKey.set(sessionKey, entry.acp);
    }
    const normalizedKey = normalizeStoreSessionKey(sessionKey);
    if (!sessionTargetByNormalizedKey.has(normalizedKey) || entry.sessionTarget !== undefined) {
      sessionTargetByNormalizedKey.set(
        normalizedKey,
        entry.sessionTarget !== undefined ? structuredClone(entry.sessionTarget) : undefined,
      );
    }
  }
  return { acpByKey, sessionTargetByNormalizedKey };
}

function preserveMultiKeyOwnedState(params: {
  snapshot: MultiKeyPreservedSnapshot;
  nextStore: Record<string, SessionEntry>;
  allowDropAcpSessionKeys?: string[];
}): void {
  const allowDropAcp = new Set((params.allowDropAcpSessionKeys ?? []).map((key) => normalizeStoreSessionKey(key)));
  for (const [previousKey, previousAcp] of params.snapshot.acpByKey.entries()) {
    const normalizedKey = normalizeStoreSessionKey(previousKey);
    if (allowDropAcp.has(normalizedKey)) {
      continue;
    }
    const nextKey = resolveMutableSessionStoreKey(params.nextStore, previousKey);
    if (!nextKey) {
      continue;
    }
    const nextEntry = params.nextStore[nextKey];
    if (!nextEntry || nextEntry.acp) {
      continue;
    }
    params.nextStore[nextKey] = {
      ...nextEntry,
      acp: previousAcp,
    };
  }
  for (const [nextKey, nextEntry] of Object.entries(params.nextStore)) {
    if (!nextEntry) {
      continue;
    }
    const normalizedKey = normalizeStoreSessionKey(nextKey);
    if (!params.snapshot.sessionTargetByNormalizedKey.has(normalizedKey)) {
      continue;
    }
    const liveTarget = params.snapshot.sessionTargetByNormalizedKey.get(normalizedKey);
    if (liveTarget === undefined) {
      if (nextEntry.sessionTarget !== undefined) {
        const { sessionTarget: _stale, ...rest } = nextEntry;
        params.nextStore[nextKey] = rest;
      }
      continue;
    }
    if (!isDeepStrictEqual(nextEntry.sessionTarget, liveTarget)) {
      params.nextStore[nextKey] = {
        ...nextEntry,
        sessionTarget: liveTarget,
      };
    }
  }
}

async function saveSessionStoreUnlocked(
  storePath: string,
  store: Record<string, SessionEntry>,
  opts?: SaveSessionStoreOptions,
): Promise<void> {
  normalizeSessionStore(store);

  if (!opts?.skipMaintenance) {
    // Resolve maintenance config once (avoids repeated loadConfig() calls).
    const maintenance = {
      ...resolveMaintenanceConfig(),
      ...opts?.maintenanceOverride,
    };
    const beforeCount = Object.keys(store).length;

    if (maintenance.mode === "enforce" && !warnedDestructiveMaintenanceStorePaths.has(storePath)) {
      warnedDestructiveMaintenanceStorePaths.add(storePath);
      log.warn(SESSION_MAINTENANCE_TRASH_REQUIRED_MESSAGE, { storePath });
    }

    const activeSessionKey = opts?.activeSessionKey?.trim();
    if (activeSessionKey) {
      // This is the whole-store save path, so the full map is already in memory:
      // derive the bounded inputs the (now map-free) warning evaluator needs.
      const activeUpdatedAt = store[activeSessionKey]?.updatedAt;
      let newerThanActiveCount = 0;
      if (activeUpdatedAt !== undefined) {
        for (const e of Object.values(store)) {
          if ((e?.updatedAt ?? Number.NEGATIVE_INFINITY) > activeUpdatedAt) {
            newerThanActiveCount += 1;
          }
        }
      }
      const warning = getActiveSessionMaintenanceWarning({
        activeSessionKey,
        activeUpdatedAt,
        totalEntries: Object.keys(store).length,
        newerThanActiveCount,
        pruneAfterMs: maintenance.pruneAfterMs,
        maxEntries: maintenance.maxEntries,
      });
      if (warning) {
        log.warn("session maintenance limits exceeded; persistent chat retained", {
          activeSessionKey: warning.activeSessionKey,
          wouldPrune: warning.wouldPrune,
          wouldCap: warning.wouldCap,
          pruneAfterMs: warning.pruneAfterMs,
          maxEntries: warning.maxEntries,
        });
        await opts?.onWarn?.(warning);
      }
    }
    const diskBudget = await enforceSessionDiskBudget({
      store,
      storePath,
      activeSessionKey: opts?.activeSessionKey,
      maintenance,
      warnOnly: true,
      log,
    });
    await opts?.onMaintenanceApplied?.({
      mode: "warn",
      beforeCount,
      afterCount: Object.keys(store).length,
      pruned: 0,
      capped: 0,
      diskBudget,
    });
  }

  const normalizedStore = collapseToNormalizedKeys(store);
  if (dbActiveFor(storePath)) {
    // Reconcile the (rare) whole-store write: upsert present rows, delete absent healthy rows,
    // and preserve existing damaged rows in place. Writing over an existing damaged key is refused.
    const existingDamaged = dbListDamagedRowKeys(storePath);
    if (existingDamaged.length > 0) {
      const damagedExact = new Set(existingDamaged);
      const damagedLower = new Set(existingDamaged.map((key) => normalizeStoreSessionKey(key)));
      for (const key of Object.keys(normalizedStore)) {
        if (damagedExact.has(key)) {
          throw new DamagedSessionRowError(key);
        }
        if (damagedLower.has(normalizeStoreSessionKey(key)) && dbReadEntryStrict(storePath, key).state !== "found") {
          throw new DamagedSessionRowError(key);
        }
      }
    }
    dbReplaceAllEntries(storePath, normalizedStore);
    return;
  }

  // Fail-open: SQLite unavailable -> persist to the legacy JSON file while
  // preserving any existing damaged entries and refusing to overwrite them.
  const degradedExisting = readDegradedRawStoreFile(storePath);
  if (degradedExisting.kind === "corrupt_file") {
    throw new DamagedSessionRowError(opts?.activeSessionKey ?? storePath);
  }
  const payloadToWrite: Record<string, unknown> = { ...normalizedStore };
  if (degradedExisting.kind === "object" && degradedExisting.damagedKeys.length > 0) {
    const damagedLower = new Set(degradedExisting.damagedKeys.map((key) => normalizeStoreSessionKey(key)));
    for (const key of Object.keys(normalizedStore)) {
      if (damagedLower.has(normalizeStoreSessionKey(key))) {
        throw new DamagedSessionRowError(key);
      }
    }
    for (const damagedKey of degradedExisting.damagedKeys) {
      payloadToWrite[damagedKey] = degradedExisting.raw[damagedKey];
    }
  }
  try {
    await fs.promises.mkdir(path.dirname(storePath), { recursive: true });
    await writeTextAtomic(storePath, JSON.stringify(payloadToWrite), {
      mode: 0o600,
    });
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return;
    }
    throw err;
  }
}

export async function saveSessionStore(
  storePath: string,
  store: Record<string, SessionEntry>,
  opts?: SaveSessionStoreOptions,
): Promise<void> {
  await withSessionStoreLock(storePath, async () => {
    await saveSessionStoreUnlocked(storePath, store, opts);
  });
}

/**
 * @deprecated Whole-store read-modify-write materialises and rewrites every
 * session row in the namespace. Kept exported on the public plugin SDK surface
 * for backwards compatibility; prefer `updateSessionStoreEntry` /
 * `mutateSessionStoreEntry` (single row) or `updateSessionStoreKeys` (bounded
 * key set).
 */
export async function updateSessionStore<T>(
  storePath: string,
  caller: string,
  mutator: (store: Record<string, SessionEntry>) => Promise<T> | T,
  opts?: SaveSessionStoreOptions,
): Promise<T> {
  return await withSessionStoreLock(storePath, async () => {
    // Re-read inside the lock to avoid clobbering concurrent writers. Backed by
    // the DB; the generic whole-map mutator is the rare/Phase-2 path -- single-
    // entry callers go through updateSessionStoreEntry (one-row point write).
    const store = loadSessionStore(storePath, caller);
    const preserved = collectMultiKeyPreservedSnapshot(store);
    const result = await mutator(store);
    preserveMultiKeyOwnedState({
      snapshot: preserved,
      nextStore: store,
      allowDropAcpSessionKeys: opts?.allowDropAcpMetaSessionKeys,
    });
    await saveSessionStoreUnlocked(storePath, store, opts);
    return result;
  });
}

/** The rows a bounded write starts from. A failed read throws: taken for "no rows", it would replace the ones there. */
function readEntriesForWrite(storePath: string, sessionKeys: readonly string[]): Map<string, SessionEntry> {
  try {
    dbActiveFor(storePath);
    if (sessionsDbReady()) {
      return dbReadEntriesByKeysCaseInsensitive(storePath, sessionKeys);
    }
  } catch (cause) {
    throw new SessionRowUnreadableError({ cause });
  }
  throw new SessionRowUnreadableError();
}

/**
 * Read-modify-write a BOUNDED set of session keys under the store lock (#735).
 *
 * The multi-key counterpart to `updateSessionStoreEntry`, and the replacement
 * for `updateSessionStore` at every caller whose mutator genuinely touches more
 * than one key -- a legacy-key migration, a rename, an alias prune. Those could
 * not become single-entry writes without silently narrowing what they do, and
 * they were the reason `updateSessionStore` still had callers at all.
 *
 * The map handed to `mutate` holds exactly `sessionKeys` (those that exist,
 * with their stored spelling preserved so a legacy mixed-case key can be seen
 * and deleted). The mutator may add, change or delete within it.
 *
 * WHAT MAKES THIS SAFE, and it is the whole design: the result is DIFFED against
 * a snapshot taken before the mutator ran, and only the difference is written --
 * changed and added keys upserted, removed keys deleted by exact key. It must
 * NEVER go through `saveSessionStoreUnlocked`, which is the whole-map save and
 * ends in `dbReplaceAllEntries`: handing a bounded map to that would delete
 * every row not in it, which is the entire store. The reaper in part 1 has the same hazard one function along, and the diff is what keeps a bounded map from ever
 * reaching a whole-map write.
 *
 * ACP metadata is preserved across the mutation by the same helpers the
 * whole-map path uses, over the bounded map.
 */
export async function updateSessionStoreKeys<T>(params: {
  storePath: string;
  caller: string;
  sessionKeys: readonly string[];
  mutate: (store: Record<string, SessionEntry>) => Promise<T> | T;
  /**
   * Runs after the write, inside the lock. If it throws, the bounded keys are
   * restored to exactly what they held before the mutation and the error is
   * rethrown, so a cross-store transition is never observable half-applied.
   * Only the bounded keys need restoring, because only they could have changed.
   */
  commit?: (result: T) => void;
  allowDropAcpMetaSessionKeys?: string[];
  /** The one key whose damaged row this write may replace: the operator choosing the chat's account pool again. */
  replaceDamagedRowKey?: string;
  /** Additional alias/legacy spellings belonging to `replaceDamagedRowKey` to quarantine and clean up atomically. */
  replaceDamagedRowAliasKeys?: readonly string[];
}): Promise<T> {
  const { storePath, sessionKeys, mutate } = params;
  return await withSessionStoreLock(storePath, async () => {
    // Read inside the lock, like the whole-map path, so a concurrent writer
    // cannot be clobbered.
    //
    // ONE read, case-insensitive, over both the raw and the normalised spelling
    // of every requested key. Deliberately NOT `getManySessionEntries` as well:
    // that keys its result by the key the caller ASKED for, not the key the row
    // is stored under, and `dbUpsertEntry` does not normalise. So a request for
    // `Agent:Main:X` matching a row stored as `agent:main:x` would put the entry
    // in this map under the requested spelling, and the diff below would then
    // write it back as a SECOND row -- the duplicate-key mess the legacy prune
    // exists to clean up, recreated by the thing meant to clean it up. Every key
    // in this map is a stored spelling, so everything written back lands on the
    // row it came from.
    const wantedKeys = new Set<string>();
    for (const key of sessionKeys) {
      const trimmed = key.trim();
      if (trimmed) {
        wantedKeys.add(trimmed);
        wantedKeys.add(normalizeStoreSessionKey(trimmed));
      }
    }
    const store: Record<string, SessionEntry> = {};
    for (const [key, entry] of readEntriesForWrite(storePath, [...wantedKeys])) {
      store[key] = entry;
    }
    const before = structuredClone(store);
    const preserved = collectMultiKeyPreservedSnapshot(store);

    const result = await mutate(store);

    preserveMultiKeyOwnedState({
      snapshot: preserved,
      nextStore: store,
      allowDropAcpSessionKeys: params.allowDropAcpMetaSessionKeys,
    });

    // Before anything is written, verify no damaged row is overwritten unless it is the
    // explicitly authorized replacement target, and snapshot its raw rows for rollback.
    let replaceDamagedKeys: string[] = [];
    let rawDamagedSnapshot: RawStoredSessionRow[] = [];
    for (const [key, entry] of Object.entries(store)) {
      if (!entry) {
        continue;
      }
      if (key === params.replaceDamagedRowKey) {
        const candidates = [key, ...(params.replaceDamagedRowAliasKeys ?? [])];
        replaceDamagedKeys = findDamagedRowKeys(storePath, candidates);
        if (replaceDamagedKeys.length > 0) {
          rawDamagedSnapshot = dbReadRawRows(storePath, replaceDamagedKeys);
        }
      } else if (!before[key]) {
        assertRowNotDamaged(storePath, key);
      }
    }

    const removed: string[] = [];
    for (const key of Object.keys(before)) {
      if (!(key in store)) {
        removed.push(key);
      }
    }
    for (const [key, entry] of Object.entries(store)) {
      if (!entry) {
        continue;
      }
      if (key === params.replaceDamagedRowKey && replaceDamagedKeys.length > 0) {
        await runSessionsDbWrite(() =>
          dbReplaceDamagedRowAtomic({
            storePath,
            targetKey: key,
            entry,
            damagedKeys: replaceDamagedKeys,
          }),
        );
        continue;
      }
      const priorEntry = before[key];
      if (priorEntry && JSON.stringify(priorEntry) === JSON.stringify(entry)) {
        continue;
      }
      await runSessionsDbWrite(() => dbUpsertEntry(storePath, key, entry));
    }
    if (removed.length > 0) {
      await runSessionsDbWrite(() => dbDeleteKeys(storePath, removed));
    }
    if (params.commit) {
      try {
        params.commit(result);
      } catch (error) {
        // Restore exactly the keys this write could have touched: re-upsert what
        // was there, delete anything newly added, and restore any replaced raw
        // damaged rows verbatim so a failed commit never drops a damaged row.
        const rawSnapshotKeys = new Set(rawDamagedSnapshot.map((row) => row.sessionKey));
        for (const [key, entry] of Object.entries(before)) {
          await runSessionsDbWrite(() => dbUpsertEntry(storePath, key, entry));
        }
        const added = Object.keys(store).filter((key) => !(key in before) && !rawSnapshotKeys.has(key));
        if (added.length > 0) {
          await runSessionsDbWrite(() => dbDeleteKeys(storePath, added));
        }
        if (rawDamagedSnapshot.length > 0) {
          await runSessionsDbWrite(() => dbRestoreRawRows(storePath, rawDamagedSnapshot));
        }
        throw error;
      }
    }
    return result;
  });
}

type SessionStoreLockOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  staleMs?: number;
};

type SessionStoreLockTask = {
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timeoutMs?: number;
  staleMs: number;
};

type SessionStoreLockQueue = {
  running: boolean;
  pending: SessionStoreLockTask[];
};

const LOCK_QUEUES = new Map<string, SessionStoreLockQueue>();

function getErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return null;
  }
  return String((error as { code?: unknown }).code);
}

export function archiveRemovedSessionTranscripts(params: {
  removedSessionFiles: Iterable<[string, string | undefined]>;
  referencedSessionIds: ReadonlySet<string>;
  storePath: string;
  reason: "deleted" | "reset";
  restrictToStoreDir?: boolean;
}): Set<string> {
  const archivedDirs = new Set<string>();
  for (const [sessionId, sessionFile] of params.removedSessionFiles) {
    if (params.referencedSessionIds.has(sessionId)) {
      continue;
    }
    const archived = archiveSessionTranscripts({
      sessionId,
      storePath: params.storePath,
      sessionFile,
      reason: params.reason,
      restrictToStoreDir: params.restrictToStoreDir,
    });
    for (const archivedPath of archived) {
      archivedDirs.add(path.dirname(archivedPath));
    }
  }
  return archivedDirs;
}

/**
 * Plugin-owned session state that persisting `next` would overwrite. Tools
 * and skills only need protection when entries are dropped; conversation
 * modes and the hydration record need protection whenever the live and
 * incoming values differ, so a stale snapshot cannot re-enable a mode that was
 * just turned off, or put back a record a search extended or a compaction
 * cleared since the snapshot was taken.
 */
function changedPluginSessionState(
  existing: SessionEntry | undefined,
  next: SessionEntry,
): {
  tools: string[];
  skills: string[];
  modesChanged: boolean;
  hydratedChanged: boolean;
  placeChanged: string[];
  revived: string[];
  stampChanged: boolean;
  searchedReposChanged: boolean;
} {
  if (!existing) {
    return {
      tools: [],
      skills: [],
      modesChanged: false,
      hydratedChanged: false,
      placeChanged: [],
      revived: [],
      stampChanged: false,
      searchedReposChanged: false,
    };
  }
  // A drop is not the only way a stale snapshot loses an intentional change.
  // The clears (a project change dropping loadedSkills, a new session dropping todos)
  // leave the field ABSENT, and a snapshot captured before the clear then
  // carries a value the live row no longer has -- nothing looks dropped, so
  // without this the chokepoint never ran the merge and the write resurrected
  // what had just been cleared (#650). The live row owns these fields whether
  // or not it has a value; only a genuinely new row takes the incoming one.
  const revived = (
    [
      "loadedTools",
      "loadedSkills",
      "hydrated",
      "conversationModes",
      "todos",
      "todoLists",
      "pins",
      "postCompactionHold",
      "arcTeamsLed",
      "arcApprovedAt",
      "harnessKeys",
      "harnessAccounts",
      "keptAccounts",
      "ignoredRuleModel",
      "poolId",
      "poolAssignedBy",
      "poolInheritedFromOperator",
      "poolInheritedAt",
      "poolCoversChildren",
      "pairedWith",
      "sessionTarget",
      "harnessChosenBy",
      ...LIVE_ROW_PLACE_FIELDS,
    ] as const
  ).filter((field) => existing[field] === undefined && next[field] !== undefined);
  const droppedOf = (field: "loadedTools" | "loadedSkills"): string[] => {
    const before = existing[field];
    if (!Array.isArray(before) || before.length === 0) {
      return [];
    }
    const after = next[field];
    const afterSet = new Set(Array.isArray(after) ? after : []);
    return before.filter((name) => !afterSet.has(name));
  };
  const liveModes = existing.conversationModes;
  const incomingModes = next.conversationModes;
  const modesChanged =
    liveModes !== undefined &&
    (incomingModes === undefined ||
      liveModes.length !== incomingModes.length ||
      liveModes.some((mode, index) => mode !== incomingModes[index]));
  // The record is not a set a snapshot can only shrink: a stale one may lack
  // it, hold fewer entries or name an older compaction. Any difference is a
  // change; the absent-live direction is `revived` above.
  // The pins are the same kind of record, written mid-run by the `pins` tool,
  // and so are the teams a session leads, appended by `teammate` start, and
  // the operator's go-ahead for an arc, set or withdrawn by `arc.approve`.
  const hydratedChanged =
    (existing.hydrated !== undefined && !isDeepStrictEqual(existing.hydrated, next.hydrated)) ||
    (existing.pins !== undefined && !isDeepStrictEqual(existing.pins, next.pins)) ||
    // The named TODO lists: an older copy would put back a list's items, or the mark that hides it.
    (existing.todoLists !== undefined && !isDeepStrictEqual(existing.todoLists, next.todoLists)) ||
    (existing.postCompactionHold !== undefined &&
      !isDeepStrictEqual(existing.postCompactionHold, next.postCompactionHold)) ||
    (existing.arcTeamsLed !== undefined && !isDeepStrictEqual(existing.arcTeamsLed, next.arcTeamsLed)) ||
    (existing.arcApprovedAt !== undefined && existing.arcApprovedAt !== next.arcApprovedAt) ||
    // The keys a harness was started with, written once in the spawn.
    (existing.harnessKeys !== undefined && !isDeepStrictEqual(existing.harnessKeys, next.harnessKeys)) ||
    // The harness pool's account for the session, written while the harness runs.
    (existing.harnessAccounts !== undefined && !isDeepStrictEqual(existing.harnessAccounts, next.harnessAccounts)) ||
    // The account a turn is on, written by the run while its caller holds an older copy.
    (existing.keptAccounts !== undefined && !isDeepStrictEqual(existing.keptAccounts, next.keptAccounts)) ||
    // A routing rule's model the chat did not start on, kept at the start and taken by its first reply.
    (existing.ignoredRuleModel !== undefined && !isDeepStrictEqual(existing.ignoredRuleModel, next.ignoredRuleModel)) ||
    // The session's account pool assignment, written out of band via partial updates.
    (existing.poolId !== undefined && existing.poolId !== next.poolId) ||
    (existing.poolAssignedBy !== undefined && existing.poolAssignedBy !== next.poolAssignedBy) ||
    (existing.poolInheritedFromOperator !== undefined &&
      existing.poolInheritedFromOperator !== next.poolInheritedFromOperator) ||
    (existing.poolInheritedAt !== undefined && existing.poolInheritedAt !== next.poolInheritedAt) ||
    (existing.poolCoversChildren !== undefined && existing.poolCoversChildren !== next.poolCoversChildren) ||
    // One-job peer pairing written at `teammate(action="start", pairWith=...)` (`sessions/paired-session-store.ts`).
    (existing.pairedWith !== undefined && !isDeepStrictEqual(existing.pairedWith, next.pairedWith)) ||
    // Runtime-authored per-session execution target (`sessions/session-target-store.ts`).
    (existing.sessionTarget !== undefined && !isDeepStrictEqual(existing.sessionTarget, next.sessionTarget)) ||
    (existing.harnessChosenBy !== undefined && !isDeepStrictEqual(existing.harnessChosenBy, next.harnessChosenBy));
  // A session's place, which only a move changes, and through the partial
  // update: a full-value write that differs from a set place is a stale one.
  const placeChanged = LIVE_ROW_PLACE_FIELDS.filter(
    (field) => existing[field] !== undefined && existing[field] !== next[field],
  );
  return {
    tools: droppedOf("loadedTools"),
    skills: droppedOf("loadedSkills"),
    modesChanged,
    hydratedChanged,
    placeChanged,
    revived,
    // When the session last reported to its lead, stamped by its own send on
    // most worker turns: kept like the rest, but a stale snapshot of it is
    // routine, so it is kept without the warning.
    stampChanged: existing.lastReportedAt !== next.lastReportedAt,
    // Repository memory spaces answered mid-run by `context_search`: kept
    // silently like `lastReportedAt`, since a run-start snapshot routinely lacks them.
    searchedReposChanged: !isDeepStrictEqual(existing.searchedRepos, next.searchedRepos),
  };
}

async function persistResolvedSessionEntry(params: {
  storePath: string;
  resolved: {
    normalizedKey: string;
    existing?: SessionEntry | undefined;
    legacyKeys: string[];
  };
  next: SessionEntry;
  /**
   * Whether this write is ALLOWED to change plugin-owned session state.
   *
   *   false (default) -- AUTO-PRESERVE. This is the chokepoint safety net
   *                      (round-5, 2026-06-23). Every full-value writer
   *                      (`upsertSessionStoreEntry`, `mutateSessionStoreEntry`)
   *                      and every patch-merger funnels through here; if the
   *                      write would overwrite protected plugin state, the
   *                      live row's state is merged back in and an "auto-preserved"
   *                      WARN fires. Rounds 1-4 tried to fix this per-writer or
   *                      one level up at upsert -- the clobber kept coming
   *                      through a different path (the live repro 2026-06-23
   *                      came through `mutateSessionStoreEntry`, bypassing the
   *                      round-4 upsert-level guard entirely). The chokepoint
   *                      is the only place that sees ALL writes.
   *   true            -- The caller INTENDS to change plugin state: the
   *                      partial-update path (`updateSessionStoreEntry`, used
   *                      by tools_load / skills_load to unload a tool) and
   *                      explicit resets (`preserveLoadState: false`). Persist
   *                      as-is, no auto-merge, no warn.
   */
  allowLoadStateShrink?: boolean;
}): Promise<SessionEntry> {
  if (!params.resolved.existing || params.resolved.legacyKeys.length > 0) {
    // Nothing was read under this key: a damaged row reads the same as none, and must not be written over.
    assertRowNotDamaged(params.storePath, params.resolved.normalizedKey, params.resolved.legacyKeys);
  }
  let next = params.next;
  if (!params.allowLoadStateShrink) {
    const changed = changedPluginSessionState(params.resolved.existing, next);
    const warned =
      changed.tools.length > 0 ||
      changed.skills.length > 0 ||
      changed.modesChanged ||
      changed.hydratedChanged ||
      changed.placeChanged.length > 0 ||
      changed.revived.length > 0;
    if ((changed.stampChanged || changed.searchedReposChanged) && !warned && params.resolved.existing) {
      // Routine mid-run bookkeeping: keep the live row's values, present or absent.
      if (changed.stampChanged) {
        const { lastReportedAt: _stale, ...rest } = next;
        const live = params.resolved.existing.lastReportedAt;
        next = live === undefined ? rest : { ...rest, lastReportedAt: live };
      }
      if (changed.searchedReposChanged) {
        const { searchedRepos: _stale, ...rest } = next;
        const live = params.resolved.existing.searchedRepos;
        next = live === undefined ? rest : { ...rest, searchedRepos: live };
      }
    }
    if (warned) {
      // A writer that did NOT declare intent to change plugin state is about
      // to overwrite live state with a stale snapshot. Merge the live row's
      // protected fields back in so a mid-run change survives this
      // write. The async lock boundary truncates the synchronous stack, so a
      // stack trace here only shows store-internal frames; the per-tool drop
      // list below is the actionable signal (it's what let us diagnose the
      // 2026-06-23 task_log latency repro from the logs alone). The fix is
      // structural (this merge), not "find and patch the writer" -- rounds
      // 1-4 tried that and a new writer kept slipping through.
      next = mergeSessionEntryPreservingLoadState(params.resolved.existing, next);
      console.warn(
        `[loadedTools-clobber-guard] auto-preserved load state key=${params.resolved.normalizedKey} ` +
          `tools[-${changed.tools.join(",") || "·"}] skills[-${changed.skills.join(",") || "·"}] ` +
          `modes[${changed.modesChanged ? "changed" : "·"}] ` +
          `hydrated[${changed.hydratedChanged ? "changed" : "·"}] ` +
          `place[${changed.placeChanged.join(",") || "·"}] ` +
          `revived[${changed.revived.join(",") || "·"}] ` +
          `- a full-value writer would have overwritten live state; rescued at the chokepoint. ` +
          `An intentional reset must route through updateSessionStoreEntry or pass preserveLoadState: false.`,
      );
    }
  }
  // allowLoadStateShrink === true is the intentional path (tools_load /
  // skills_load unload via updateSessionStoreEntry, or an explicit
  // preserveLoadState: false reset). It persists as-is, silently -- warning
  // on every legitimate unload would be pure noise.
  const normalized = normalizeSessionEntryDelivery(normalizeSessionRuntimeModelFields(next));
  if (dbActiveFor(params.storePath)) {
    // O(1) hot-path write: one row, plus collapse any legacy-cased key.
    //
    // Through the write slot, not the connection's `busy_timeout`. Another
    // PROCESS can hold this file's WAL writer lock, and the pragma waits for it
    // INSIDE the C call on the event-loop thread: at 0.3.194, four concurrent
    // turns produced blocks of 2027, 1828, 1706 and 1201 ms in one window, and
    // every one of them stopped the readiness probe too. The upsert is a single
    // `INSERT ... ON CONFLICT DO UPDATE`, so it takes the lock as its first act
    // and has written nothing when it fails busy -- the retry contract in
    // `player-one-db/write-slot.ts` holds. Every caller of this chokepoint is already
    // inside the session-store lock and already awaits, so the wait costs
    // nothing it was not already paying.
    await runSessionsDbWrite(() => dbUpsertEntry(params.storePath, params.resolved.normalizedKey, normalized));
    if (params.resolved.legacyKeys.length > 0) {
      // Left on the pragma deliberately: `dbDeleteKeys` opens a DEFERRED
      // transaction, which the write slot's retry contract does not cover, and
      // it only runs when a legacy-cased key has to be collapsed -- not on the
      // per-turn path this window measured.
      dbDeleteKeys(params.storePath, params.resolved.legacyKeys);
    }
    return normalized;
  }
  // Fail-open: degraded whole-store file write when SQLite is unavailable.
  const degradedExisting = readDegradedRawStoreFile(params.storePath);
  if (degradedExisting.kind === "corrupt_file") {
    throw new DamagedSessionRowError(params.resolved.normalizedKey);
  }
  if (
    degradedExisting.kind === "object" &&
    degradedExisting.damagedKeys.some(
      (key) => normalizeStoreSessionKey(key) === normalizeStoreSessionKey(params.resolved.normalizedKey),
    )
  ) {
    throw new DamagedSessionRowError(params.resolved.normalizedKey);
  }
  const store = loadSessionStore(params.storePath, "store:degraded:persist-entry");
  store[params.resolved.normalizedKey] = normalized;
  for (const legacyKey of params.resolved.legacyKeys) {
    delete store[legacyKey];
  }
  await saveSessionStoreUnlocked(params.storePath, store, {
    activeSessionKey: params.resolved.normalizedKey,
  });
  return normalized;
}

function lockTimeoutError(storePath: string): Error {
  return new Error(`timeout waiting for session store lock: ${storePath}`);
}

function getOrCreateLockQueue(storePath: string): SessionStoreLockQueue {
  const existing = LOCK_QUEUES.get(storePath);
  if (existing) {
    return existing;
  }
  const created: SessionStoreLockQueue = { running: false, pending: [] };
  LOCK_QUEUES.set(storePath, created);
  return created;
}

async function drainSessionStoreLockQueue(storePath: string): Promise<void> {
  const queue = LOCK_QUEUES.get(storePath);
  if (!queue || queue.running) {
    return;
  }
  queue.running = true;
  try {
    while (queue.pending.length > 0) {
      const task = queue.pending.shift();
      if (!task) {
        continue;
      }

      const remainingTimeoutMs = task.timeoutMs ?? Number.POSITIVE_INFINITY;
      if (task.timeoutMs != null && remainingTimeoutMs <= 0) {
        task.reject(lockTimeoutError(storePath));
        continue;
      }

      let lock: { release: () => Promise<void> } | undefined;
      let result: unknown;
      let failed: unknown;
      let hasFailure = false;
      try {
        lock = await acquireSessionWriteLock({
          sessionFile: storePath,
          timeoutMs: remainingTimeoutMs,
          staleMs: task.staleMs,
        });
        result = await task.fn();
      } catch (err) {
        hasFailure = true;
        failed = err;
      } finally {
        await lock?.release().catch(() => undefined);
      }
      if (hasFailure) {
        task.reject(failed);
        continue;
      }
      task.resolve(result);
    }
  } finally {
    queue.running = false;
    if (queue.pending.length === 0) {
      LOCK_QUEUES.delete(storePath);
    } else {
      queueMicrotask(() => {
        void drainSessionStoreLockQueue(storePath);
      });
    }
  }
}

async function withSessionStoreLock<T>(
  storePath: string,
  fn: () => Promise<T>,
  opts: SessionStoreLockOptions = {},
): Promise<T> {
  if (!storePath || typeof storePath !== "string") {
    throw new Error(`withSessionStoreLock: storePath must be a non-empty string, got ${JSON.stringify(storePath)}`);
  }
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const staleMs = opts.staleMs ?? 30_000;
  // `pollIntervalMs` is retained for API compatibility with older lock options.
  void opts.pollIntervalMs;

  const hasTimeout = timeoutMs > 0 && Number.isFinite(timeoutMs);
  const queue = getOrCreateLockQueue(storePath);

  const promise = new Promise<T>((resolve, reject) => {
    const task: SessionStoreLockTask = {
      fn: async () => await fn(),
      resolve: (value) => resolve(value as T),
      reject,
      timeoutMs: hasTimeout ? timeoutMs : undefined,
      staleMs,
    };

    queue.pending.push(task);
    void drainSessionStoreLockQueue(storePath);
  });

  return await promise;
}

export type SetSessionStoreTitleParams = {
  storePath: string;
  sessionKey: string;
  title: string | null;
  source?: SessionTitleSource;
  /** Internal composite operations can publish their own legacy domain event. */
  publish?: boolean;
};

/**
 * Provenance-guarded title authority write. The sessions.db row is written
 * first under the store lock, then mirrored to 1p.db. A mirror failure
 * restores the exact authority snapshot before the error is returned.
 */
export async function setSessionStoreTitle(params: SetSessionStoreTitleParams): Promise<SessionTitleWriteResult> {
  dbActiveFor(params.storePath);
  const result = await withSessionStoreLock(params.storePath, async () => {
    const resolved = resolveEntryFromDb(params.storePath, params.sessionKey);
    if (!resolved.existing) {
      return {
        state: "missing",
        previous: null,
        current: null,
      } satisfies SessionTitleWriteResult;
    }
    const write = dbSetTitle({
      storePath: params.storePath,
      sessionKey: resolved.normalizedKey,
      title: params.title,
      source: params.source ?? "system",
    });
    if (write.state === "missing" || !write.current) {
      return write;
    }
    if (write.state === "unchanged") {
      writeSessionTitleCache({
        sessionKey: resolved.normalizedKey,
        sessionId: resolved.existing.sessionId ?? "",
        agentId: sessionStoreNamespace(params.storePath),
        title: write.current.title,
        titleSource: write.current.titleSource,
      });
      return write;
    }
    if (!write.previous) {
      return write;
    }
    try {
      writeSessionTitleCache({
        sessionKey: resolved.normalizedKey,
        sessionId: resolved.existing.sessionId ?? "",
        agentId: sessionStoreNamespace(params.storePath),
        title: write.current.title,
        titleSource: write.current.titleSource,
      });
    } catch (error) {
      if (!dbRestoreTitle(params.storePath, resolved.normalizedKey, write.previous)) {
        throw new Error("session title mirror failed and authority rollback did not apply", {
          cause: error,
        });
      }
      throw error;
    }
    return write;
  });
  if (result.state === "changed" && params.publish !== false) {
    publishSessionIndexUpdated(params.sessionKey, {
      action: "title",
      title: result.current?.title ?? null,
      titleSource: result.current?.titleSource ?? null,
    });
  }
  return result;
}

/**
 * Put back a restored chat's title whose archive recorded no source.
 *
 * A title with no recorded source is protected: only `user` replaces it. A
 * chat import used to save such a title as `system`, which the auto-titler may
 * replace once the chat passes a hundred words, so a title the operator had
 * kept lost its protection by being exported and imported (#825). This keeps
 * the provenance as the archive has it, none, and lands like the operator's own
 * write does, since the import is the operator's act. No event and no mirror:
 * the restore imports the catalogue row and announces the chat itself.
 */
export async function importSessionStoreTitleWithoutSource(
  storePath: string,
  sessionKey: string,
  title: string,
): Promise<SessionTitleWriteResult> {
  dbActiveFor(storePath);
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (!resolved.existing) {
      return { state: "missing", previous: null, current: null } satisfies SessionTitleWriteResult;
    }
    const previous = {
      title: resolved.existing.title ?? null,
      titleSource: resolved.existing.titleSource ?? null,
      titleUpdatedAt: resolved.existing.titleUpdatedAt ?? null,
    };
    if (!title.trim()) {
      return { state: "unchanged", previous, current: previous } satisfies SessionTitleWriteResult;
    }
    const current = { title, titleSource: null, titleUpdatedAt: new Date().toISOString() };
    if (!dbRestoreTitle(storePath, resolved.normalizedKey, current)) {
      return { state: "missing", previous: null, current: null } satisfies SessionTitleWriteResult;
    }
    return { state: "changed", previous, current } satisfies SessionTitleWriteResult;
  });
}

/**
 * Import a pristine cache-only seed once its runtime session row exists. This
 * is intentionally narrower than a normal machine write: unknown provenance is
 * retained as null and becomes protected.
 */
export async function reconcileSessionStoreTitle(
  storePath: string,
  sessionKey: string,
): Promise<SessionTitleWriteResult> {
  dbActiveFor(storePath);
  const result = await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (!resolved.existing) {
      return {
        state: "missing",
        previous: null,
        current: null,
      } satisfies SessionTitleWriteResult;
    }
    const cached = readSessionTitleCache(resolved.normalizedKey);
    if (!cached?.title) {
      const current = {
        title: resolved.existing.title ?? null,
        titleSource: resolved.existing.titleSource ?? null,
        titleUpdatedAt: resolved.existing.titleUpdatedAt ?? null,
      };
      return {
        state: "unchanged",
        previous: current,
        current,
      } satisfies SessionTitleWriteResult;
    }
    return dbImportTitleIfUntouched({
      storePath,
      sessionKey: resolved.normalizedKey,
      title: cached.title,
      titleSource: cached.titleSource,
    });
  });
  if (result.state === "changed") {
    publishSessionIndexUpdated(sessionKey, {
      action: "title",
      title: result.current?.title ?? null,
      titleSource: result.current?.titleSource ?? null,
    });
  }
  return result;
}

/** Re-apply authority to an existing cache row after Trash restore. */
export async function refreshSessionTitleCache(storePath: string, sessionKey: string): Promise<boolean> {
  dbActiveFor(storePath);
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (!resolved.existing) {
      return false;
    }
    writeSessionTitleCache({
      sessionKey: resolved.normalizedKey,
      sessionId: resolved.existing.sessionId ?? "",
      agentId: sessionStoreNamespace(storePath),
      title: resolved.existing.title ?? null,
      titleSource: resolved.existing.titleSource ?? null,
    });
    return true;
  });
}

export async function updateSessionStoreEntry(params: {
  storePath: string;
  sessionKey: string;
  update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
}): Promise<SessionEntry | null> {
  const { storePath, sessionKey, update } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    const existing = resolved.existing;
    if (!existing) {
      return null;
    }
    const patch = await update(existing);
    if (!patch) {
      return existing;
    }
    const next = mergeSessionEntry(existing, patch);
    // Partial-update path: this is how tools_load / skills_load mutate load
    // state mid-run. A patch that shrinks loadedTools is an INTENTIONAL
    // unload, so allow it -- otherwise the chokepoint would auto-revert the
    // unload. (A patch that doesn't mention loadedTools never shrinks it;
    // mergeSessionEntry keeps the existing field.)
    return await persistResolvedSessionEntry({
      storePath,
      resolved,
      next,
      allowLoadStateShrink: true,
    });
  });
}

/**
 * Locked create-or-update of one entry by full value (O(1) point write). The
 * mutator receives the current entry (or `undefined` when absent) and returns
 * the complete next entry to persist, or `undefined` to leave it unchanged.
 * Unlike `updateSessionStoreEntry` this creates the entry when missing; unlike
 * the whole-map `updateSessionStore` it never materialises the store and runs no
 * maintenance. ACP-meta drops are honoured directly here -- there is no
 * whole-store preserve pass to re-add a removed `acp` block.
 */
export async function mutateSessionStoreEntry(params: {
  storePath: string;
  sessionKey: string;
  mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined;
  /** Explicit reset or reparent only. */
  preserveLoadState?: boolean;
}): Promise<SessionEntry | null> {
  const { storePath, sessionKey, mutate, preserveLoadState } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    const next = mutate(resolved.existing);
    if (!next) {
      return resolved.existing ?? null;
    }
    return await persistResolvedSessionEntry({
      storePath,
      resolved,
      next,
      allowLoadStateShrink: preserveLoadState === false,
    });
  });
}

/**
 * Put back an entry deleted a moment ago, unless the key has an entry again.
 * The title columns sit outside data_json, so the ordinary write leaves them
 * empty on a new row. They are written from the entry under the same lock,
 * which every title write takes, so no title can land in between (#10).
 */
export async function restoreSessionStoreEntryIfAbsent(params: {
  storePath: string;
  sessionKey: string;
  entry: SessionEntry;
}): Promise<SessionEntry | null> {
  const { storePath, sessionKey, entry } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (resolved.existing) {
      return resolved.existing;
    }
    const restored = await persistResolvedSessionEntry({ storePath, resolved, next: entry });
    const title = {
      title: entry.title ?? null,
      titleSource: entry.titleSource ?? null,
      titleUpdatedAt: entry.titleUpdatedAt ?? null,
    };
    if (
      dbActiveFor(storePath) &&
      (title.title !== null || title.titleSource !== null || title.titleUpdatedAt !== null)
    ) {
      dbRestoreTitle(storePath, resolved.normalizedKey, title);
    }
    return restored;
  });
}

/**
 * Point-write one entry and run a synchronous cross-store commit check before
 * releasing the session-store lock. If the check refuses the write, restore
 * the exact previous entry (or remove a newly-created entry) under that same
 * lock.
 */
export async function mutateSessionStoreEntryWithCommit(params: {
  storePath: string;
  sessionKey: string;
  mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined;
  commit: (current: SessionEntry | null, previous: SessionEntry | undefined) => void;
}): Promise<SessionEntry | null> {
  const { storePath, sessionKey, mutate, commit } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    const previous = resolved.existing ? structuredClone(resolved.existing) : undefined;
    const next = mutate(resolved.existing);
    const current = next
      ? await persistResolvedSessionEntry({ storePath, resolved, next })
      : (resolved.existing ?? null);
    try {
      commit(current, previous);
    } catch (error) {
      if (next) {
        if (previous) {
          await persistResolvedSessionEntry({
            storePath,
            resolved: { ...resolved, existing: current ?? undefined },
            next: previous,
            allowLoadStateShrink: true,
          });
        } else if (dbActiveFor(storePath)) {
          dbDeleteKeys(storePath, [resolved.normalizedKey, ...resolved.legacyKeys]);
        } else {
          const store = loadSessionStore(storePath, "store:degraded:delete-entry");
          delete store[resolved.normalizedKey];
          for (const legacyKey of resolved.legacyKeys) {
            delete store[legacyKey];
          }
          await saveSessionStoreUnlocked(storePath, store, {
            activeSessionKey: resolved.normalizedKey,
            skipMaintenance: true,
          });
        }
      }
      throw error;
    }
    return current;
  });
}

/**
 * Create or replace a single entry as a point write (O(1)). Use when the caller
 * already holds the complete next entry; for a read-modify-write use
 * `updateSessionStoreEntry`.
 */
export async function upsertSessionStoreEntry(params: {
  storePath: string;
  sessionKey: string;
  entry: SessionEntry;
  /**
   * Controls `loadedTools` / `loadedSkills` merge behaviour:
   *
   *   undefined (default) -- AUTO-PRESERVE. If persisting `entry` would shrink
   *                          the live row's load state, the dropped entries
   *                          are merged back in and a clobber-guard warning
   *                          fires with the caller stack. This is the safety
   *                          default (round-4, 2026-06-23) -- 3 rounds of
   *                          chasing individual writers that forgot the flag
   *                          showed it was the wrong shape; the chokepoint
   *                          now closes the bleed for callers that don't opt
   *                          out, regardless of how many lifecycle writers
   *                          exist. A WARN still surfaces the call site so
   *                          the audit-then-fix loop can still tighten the
   *                          contract over time.
   *   true                -- Explicit preserve. Same merge as auto-preserve,
   *                          no clobber warn. Lifecycle writers persisting
   *                          a run-start snapshot use this.
   *   false               -- Explicit clear. Reset / new-session writers
   *                          that legitimately drop load state opt out via
   *                          this flag. Clobber guard still WARNS so any
   *                          accidental opt-out is visible.
   *
   * See merge-load-state.ts for the merge function and the round-1 / round-2
   * / round-3 engram entries for the full history.
   */
  preserveLoadState?: boolean;
  /**
   * The row as this writer last read or wrote it. Given, only what `entry` changed since then is written onto the live
   * row, so a pick somebody made meanwhile stays (`run-changes.ts`). A row that is gone is written whole.
   */
  changesSince?: SessionEntry;
}): Promise<SessionEntry> {
  const { storePath, sessionKey, entry, preserveLoadState, changesSince } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    // `preserveLoadState: false` is the only case that may intentionally drop
    // load state (explicit reset / new-session writer). Everything else --
    // `true` (lifecycle snapshot) and `undefined` (a writer that didn't think
    // about it) -- goes through the chokepoint's auto-preserve. The merge is
    // idempotent for the `true` case (a snapshot that already preserved won't
    // shrink), so we don't need to pre-merge here anymore.
    return await persistResolvedSessionEntry({
      storePath,
      resolved,
      next:
        changesSince && resolved.existing
          ? applyRunChanges({ base: changesSince, run: entry, live: resolved.existing })
          : entry,
      allowLoadStateShrink: preserveLoadState === false,
    });
  });
}

/**
 * Delete one or more entries by key (normalised, collapsing any legacy-cased
 * duplicate). O(affected rows); never scans the whole store. Refuses damaged
 * rows unless `allowDamaged: true` is explicitly passed, in which case a copy
 * is saved to `sessions_quarantine` before deletion.
 */
export async function deleteSessionStoreEntries(params: {
  storePath: string;
  sessionKeys: readonly string[];
  /** Explicit opt-in for authorized paths that intend to remove a damaged row after quarantining it. */
  allowDamaged?: boolean;
}): Promise<number> {
  const { storePath, sessionKeys } = params;
  if (sessionKeys.length === 0) {
    return 0;
  }
  return await withSessionStoreLock(storePath, async () => {
    if (dbActiveFor(storePath)) {
      const keysToDelete = new Set<string>();
      const damagedToHandle = new Set<string>();
      for (const raw of sessionKeys) {
        const trimmed = raw.trim();
        const normalized = normalizeStoreSessionKey(trimmed);
        const exactCandidates = trimmed !== normalized ? [normalized, trimmed] : [normalized];
        let foundExactHealthy = false;
        let foundExactCorrupt = false;
        for (const candidate of exactCandidates) {
          const strict = dbReadEntryStrict(storePath, candidate);
          if (strict.state === "found") {
            foundExactHealthy = true;
            keysToDelete.add(candidate);
          } else if (strict.state === "corrupt") {
            foundExactCorrupt = true;
            damagedToHandle.add(candidate);
          }
        }
        if (!foundExactHealthy && !foundExactCorrupt) {
          for (const damagedKey of findDamagedRowKeys(storePath, exactCandidates)) {
            damagedToHandle.add(damagedKey);
          }
        }
      }
      if (damagedToHandle.size > 0) {
        const damagedList = [...damagedToHandle];
        if (params.allowDamaged !== true) {
          throw new DamagedSessionRowError(damagedList[0] ?? sessionKeys[0] ?? "");
        }
        for (const damagedKey of damagedList) {
          dbKeepDamagedRow(storePath, damagedKey);
          keysToDelete.add(damagedKey);
        }
      }
      return dbDeleteKeys(storePath, [...keysToDelete]);
    }
    // Fail-open: degraded whole-store file delete when SQLite is unavailable.
    const degradedExisting = readDegradedRawStoreFile(storePath);
    if (degradedExisting.kind === "corrupt_file") {
      throw new DamagedSessionRowError(sessionKeys[0] ?? storePath);
    }
    if (degradedExisting.kind === "object" && degradedExisting.damagedKeys.length > 0) {
      const wantedLower = new Set(sessionKeys.map((key) => normalizeStoreSessionKey(key.trim())));
      const matchedDamaged = degradedExisting.damagedKeys.find((key) => wantedLower.has(normalizeStoreSessionKey(key)));
      if (matchedDamaged && params.allowDamaged !== true) {
        throw new DamagedSessionRowError(matchedDamaged);
      }
    }
    const store = loadSessionStore(storePath, "store:degraded:delete-entries");
    let removed = 0;
    for (const raw of sessionKeys) {
      const resolved = resolveSessionStoreEntry({ store, sessionKey: raw });
      if (resolved.existing && store[resolved.normalizedKey]) {
        delete store[resolved.normalizedKey];
        removed += 1;
      }
      for (const legacyKey of resolved.legacyKeys) {
        delete store[legacyKey];
      }
    }
    if (removed > 0) {
      await saveSessionStoreUnlocked(storePath, store, {
        skipMaintenance: true,
      });
    }
    return removed;
  });
}

export type DeleteSessionStoreEntryIfSessionIdResult = "deleted" | "missing" | "conflict";

/** Delete one entry only while it still belongs to the expected generation. */
export async function deleteSessionStoreEntryIfSessionId(params: {
  storePath: string;
  sessionKey: string;
  sessionId: string;
  expectedUpdatedAt?: number;
  expectedSessionFile?: string | null;
  /**
   * An entry whose titleSource is `user` is a conflict. A title write moves no
   * updatedAt, so only this check, made under the store lock as the title
   * write is, sees a title a person gave the entry a moment ago (#10).
   */
  keepUserTitle?: boolean;
}): Promise<DeleteSessionStoreEntryIfSessionIdResult> {
  const { storePath, sessionKey, sessionId, expectedUpdatedAt, expectedSessionFile, keepUserTitle } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (!resolved.existing) {
      return "missing";
    }
    if (resolved.existing.sessionId?.trim() !== sessionId.trim()) {
      return "conflict";
    }
    if (
      (expectedUpdatedAt !== undefined && resolved.existing.updatedAt !== expectedUpdatedAt) ||
      (expectedSessionFile !== undefined && (resolved.existing.sessionFile?.trim() || null) !== expectedSessionFile) ||
      (keepUserTitle === true && resolved.existing.titleSource === "user")
    ) {
      return "conflict";
    }
    if (resolved.legacyKeys.length > 0 && isRowDamaged(storePath, resolved.normalizedKey)) {
      return "conflict";
    }
    const removed = dbDeleteKeys(storePath, [resolved.normalizedKey, ...resolved.legacyKeys]);
    return removed > 0 ? "deleted" : "missing";
  });
}

/** Retire one stale unreadable row without treating broader DB failure as absence. */
export async function deleteCorruptSessionStoreEntryExact(params: {
  storePath: string;
  sessionKey: string;
  updatedAt: number;
  identity: string;
  /** A row whose titleSource is `user` is a conflict, as in deleteSessionStoreEntryIfSessionId. */
  keepUserTitle?: boolean;
}): Promise<"deleted" | "missing" | "conflict" | "unavailable"> {
  return await withSessionStoreLock(params.storePath, async () => {
    const migration = ensureSessionStoreMigrated(params.storePath);
    if (migration.migration === "failed" || migration.migration === "pending") {
      return "unavailable";
    }
    return dbDeleteCorruptEntryExact(params);
  });
}

/**
 * A message's route and sender details are records beside the turn, so a damaged row leaves them out instead of ending
 * the message with an error: the turn itself stops where it opens the chat (`sessions/damaged-chat.ts`).
 */
function skipsRecordOnDamagedRow(storePath: string, resolved: ReturnType<typeof resolveEntryFromDb>): boolean {
  if (resolved.existing && resolved.legacyKeys.length === 0) {
    return false;
  }
  if (!isRowDamaged(storePath, resolved.normalizedKey, resolved.legacyKeys)) {
    return false;
  }
  log.warn(`evt=session-record-skipped-damaged-row session=${resolved.normalizedKey}`);
  return true;
}

export async function recordSessionMetaFromInbound(params: {
  storePath: string;
  sessionKey: string;
  ctx: MsgContext;
  groupResolution?: import("./types.js").GroupKeyResolution | null;
  createIfMissing?: boolean;
}): Promise<SessionEntry | null> {
  const { storePath, sessionKey, ctx } = params;
  const createIfMissing = params.createIfMissing ?? true;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (skipsRecordOnDamagedRow(storePath, resolved)) {
      return null;
    }
    const existing = resolved.existing;
    const patch = deriveSessionMetaPatch({
      ctx,
      sessionKey: resolved.normalizedKey,
      existing,
      groupResolution: params.groupResolution,
    });
    if (!patch) {
      // Nothing to merge, but still collapse any legacy-cased key onto normalised.
      if (existing && resolved.legacyKeys.length > 0) {
        return await persistResolvedSessionEntry({
          storePath,
          resolved,
          next: existing,
        });
      }
      return existing ?? null;
    }
    if (!existing && !createIfMissing) {
      return null;
    }
    const next = existing
      ? // Inbound metadata updates must not refresh activity timestamps;
        // idle reset evaluation relies on updatedAt from actual session turns.
        mergeSessionEntryPreserveActivity(existing, patch)
      : mergeSessionEntry(existing, patch);
    return await persistResolvedSessionEntry({ storePath, resolved, next });
  });
}

export async function updateLastRoute(params: {
  storePath: string;
  sessionKey: string;
  channel?: SessionEntry["lastChannel"];
  to?: string;
  accountId?: string;
  threadId?: string | number;
  deliveryContext?: DeliveryContext;
  ctx?: MsgContext;
  groupResolution?: import("./types.js").GroupKeyResolution | null;
}) {
  const { storePath, sessionKey, channel, to, accountId, threadId, ctx } = params;
  return await withSessionStoreLock(storePath, async () => {
    const resolved = resolveEntryFromDb(storePath, sessionKey);
    if (skipsRecordOnDamagedRow(storePath, resolved)) {
      return null;
    }
    const existing = resolved.existing;
    const now = Date.now();
    const explicitContext = normalizeDeliveryContext(params.deliveryContext);
    const inlineContext = normalizeDeliveryContext({
      channel,
      to,
      accountId,
      threadId,
    });
    const mergedInput = mergeDeliveryContext(explicitContext, inlineContext);
    const explicitDeliveryContext = params.deliveryContext;
    const explicitThreadFromDeliveryContext =
      explicitDeliveryContext != null && Object.prototype.hasOwnProperty.call(explicitDeliveryContext, "threadId")
        ? explicitDeliveryContext.threadId
        : undefined;
    const explicitThreadValue =
      explicitThreadFromDeliveryContext ?? (threadId != null && threadId !== "" ? threadId : undefined);
    const explicitRouteProvided = Boolean(
      explicitContext?.channel || explicitContext?.to || inlineContext?.channel || inlineContext?.to,
    );
    const clearThreadFromFallback = explicitRouteProvided && explicitThreadValue == null;
    const fallbackContext = clearThreadFromFallback
      ? removeThreadFromDeliveryContext(deliveryContextFromSession(existing))
      : deliveryContextFromSession(existing);
    const merged = mergeDeliveryContext(mergedInput, fallbackContext);
    const normalized = normalizeSessionDeliveryFields({
      deliveryContext: {
        channel: merged?.channel,
        to: merged?.to,
        accountId: merged?.accountId,
        threadId: merged?.threadId,
      },
    });
    const metaPatch = ctx
      ? deriveSessionMetaPatch({
          ctx,
          sessionKey: resolved.normalizedKey,
          existing,
          groupResolution: params.groupResolution,
        })
      : null;
    const basePatch: Partial<SessionEntry> = {
      updatedAt: Math.max(existing?.updatedAt ?? 0, now),
      deliveryContext: normalized.deliveryContext,
      lastChannel: normalized.lastChannel,
      lastTo: normalized.lastTo,
      lastAccountId: normalized.lastAccountId,
      lastThreadId: normalized.lastThreadId,
    };
    const next = mergeSessionEntry(existing, metaPatch ? { ...basePatch, ...metaPatch } : basePatch);
    return await persistResolvedSessionEntry({ storePath, resolved, next });
  });
}

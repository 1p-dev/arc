import type { DatabaseSync } from "node:sqlite";
import { getEasyDb } from "../easy-db/database.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { compareSemver } from "../update-gate/semver.js";
import { easyMigrationMarkerKey } from "./marker-key.js";
import { EASY_MIGRATIONS } from "./registry.js";
import type {
  EasyMigration,
  EasyMigrationContext,
  EasyMigrationLogger,
  EasyMigrationResult,
  EasyMigrationRunSummary,
} from "./types.js";

export type {
  EasyMigration,
  EasyMigrationContext,
  EasyMigrationKind,
  EasyMigrationLogger,
  EasyMigrationOutcome,
  EasyMigrationResult,
  EasyMigrationRunSummary,
} from "./types.js";
export { EASY_MIGRATIONS } from "./registry.js";

const log = createSubsystemLogger("easy-migrations");

// The marker's name lives beside the runner, so a migration can read another's
// marker without importing the runner (`marker-key.ts`).
export { EASY_MIGRATION_MARKER_PREFIX, easyMigrationMarkerKey } from "./marker-key.js";

const MIGRATION_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** True when `id` is `YYYY-MM-DD-<slug>`, the file name the convention requires. */
export function isValidEasyMigrationId(id: string): boolean {
  return MIGRATION_ID_PATTERN.test(id);
}

/**
 * The release a migration may be deleted in: two after the one that introduced
 * it. Returns null for a version this cannot read, so a malformed
 * `introducedIn` shows up as an unknown retirement rather than a wrong one.
 */
export function easyMigrationRetireAfter(introducedIn: string): string | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(introducedIn.trim());
  if (!match) {
    return null;
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 2}`;
}

function readMarker(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM easy_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function writeMarker(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO easy_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // The failure already aborted the transaction, or there was none to abort.
  }
}

function safeVerify(migration: EasyMigration, context: EasyMigrationContext, when: "before" | "after"): boolean | null {
  try {
    return migration.verify(context) === true;
  } catch (error) {
    context.log.warn(`${migration.id}: verify threw ${when} the run and was treated as unanswered: ${String(error)}`);
    return null;
  }
}

function runOne(
  migration: EasyMigration,
  db: DatabaseSync,
  logger: EasyMigrationLogger,
  prepared: ReadonlyMap<string, unknown> | undefined,
): EasyMigrationResult {
  const base = {
    id: migration.id,
    introducedIn: migration.introducedIn,
    retireAfter: easyMigrationRetireAfter(migration.introducedIn),
    kind: migration.kind,
  } as const;
  const key = easyMigrationMarkerKey(migration.id);
  const context: EasyMigrationContext = {
    db,
    log: logger,
    ...(prepared?.has(migration.id) ? { prepared: prepared.get(migration.id) } : {}),
  };

  if (readMarker(db, key) !== undefined) {
    return { ...base, outcome: "already-marked", verified: null };
  }

  // No marker. A fresh install can already be in the target shape (the schema was
  // created at the current version), and `verify` is the only honest way to know:
  // it reads the data, so it cannot be fooled by a marker that was never written.
  const satisfiedBefore = safeVerify(migration, context, "before");
  const stampedAt = new Date().toISOString();
  if (satisfiedBefore === true) {
    try {
      db.exec("BEGIN IMMEDIATE");
      writeMarker(
        db,
        key,
        JSON.stringify({
          completedAt: stampedAt,
          introducedIn: migration.introducedIn,
          kind: migration.kind,
          outcome: "adopted",
        }),
      );
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`${migration.id}: already satisfied but the marker write failed: ${message}`);
      return { ...base, outcome: "failed", verified: true, error: message };
    }
    logger.info(`${migration.id}: nothing to convert; marked without running`);
    return { ...base, outcome: "adopted", verified: true };
  }

  // Not in the target shape, and the migration may say it has to wait: nothing
  // runs, nothing is marked, and the next boot asks again. A deferral that
  // throws is a failure like any other, so a broken check never runs `run`.
  if (migration.deferral) {
    let waiting: string | undefined;
    try {
      waiting = migration.deferral(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `${migration.id}: its deferral check threw, so it did not run; it retries on the next boot: ${message}`,
      );
      return { ...base, outcome: "failed", verified: satisfiedBefore, error: message };
    }
    if (waiting) {
      logger.info(`${migration.id}: deferred to a later boot: ${waiting}`);
      return { ...base, outcome: "deferred", verified: satisfiedBefore, deferredBecause: waiting };
    }
  }

  // The marker is written as the last statement of the migration's own
  // transaction. There is therefore no window in which the work is committed and
  // the marker is not, or the reverse: a throw anywhere rolls both back and the
  // next boot starts from the state this one started from.
  try {
    db.exec("BEGIN IMMEDIATE");
    migration.run(context);
    writeMarker(
      db,
      key,
      JSON.stringify({
        completedAt: stampedAt,
        introducedIn: migration.introducedIn,
        kind: migration.kind,
        outcome: "ran",
      }),
    );
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    const message = error instanceof Error ? error.message : String(error);
    // One failed migration is one degraded conversion, never a failed boot: the
    // runtime that throws on the way up takes the whole tenant away from its
    // owner. It retries on the next boot because no marker was written.
    logger.warn(`${migration.id}: failed and rolled back; it retries on the next boot: ${message}`);
    return { ...base, outcome: "failed", verified: null, error: message };
  }

  const verified = safeVerify(migration, context, "after");
  if (verified === false) {
    // Deliberately still marked. A remainder the migration cannot convert (rows
    // whose source is gone) is not a reason to rescan every boot forever; it is a
    // reason to say so once, here, where an operator reading the log will see it.
    logger.warn(`${migration.id}: ran and was marked, but verify still reports it incomplete`);
  } else {
    logger.info(`${migration.id}: ran and was marked`);
  }
  return { ...base, outcome: "ran", verified };
}

/**
 * Run every registered migration that this tenant has not run, once, at runtime
 * startup and before hooks, RPCs and tools exist.
 *
 * Runtime process only, fail-closed: a utility CLI process owns no runtime
 * lifecycle, so it returns before opening `easy.db` at all
 * (see engram/concepts/decisions/gateway-process-ownership.md). Idempotent: the
 * markers live in `easy_meta`, one row per migration, and a migration whose
 * marker is present is not read again.
 */
export function runEasyMigrations(
  options: {
    migrations?: readonly EasyMigration[];
    log?: EasyMigrationLogger;
    /** What `prepareEasyMigrations()` answered, by migration id. */
    prepared?: ReadonlyMap<string, unknown>;
  } = {},
): EasyMigrationRunSummary {
  const logger = options.log ?? log;

  if (!isGatewayProcess()) {
    logger.info("skipped: this process owns no gateway lifecycle");
    return { skippedReason: "not-gateway-process", results: [] };
  }

  const migrations = (options.migrations ?? EASY_MIGRATIONS).toSorted((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  if (migrations.length === 0) {
    // The empty registry is the normal state, so this path must cost nothing:
    // no connection, no marker read, no log line above verbose.
    return { skippedReason: "no-migrations", results: [] };
  }

  let db: DatabaseSync;
  try {
    db = getEasyDb();
  } catch (error) {
    logger.warn(`skipped: easy.db could not be opened, so no migration ran and none is marked: ${String(error)}`);
    return {
      skippedReason: null,
      results: migrations.map((migration) => ({
        id: migration.id,
        introducedIn: migration.introducedIn,
        retireAfter: easyMigrationRetireAfter(migration.introducedIn),
        kind: migration.kind,
        outcome: "failed" as const,
        verified: null,
        error: String(error),
      })),
    };
  }

  const results = migrations.map((migration) => runOne(migration, db, logger, options.prepared));
  const ran = results.filter((result) => result.outcome === "ran").length;
  if (ran > 0) {
    logger.info(`${ran} of ${results.length} registered migration(s) ran on this boot`);
  }
  return { skippedReason: null, results };
}

/**
 * The asynchronous half of a boot's migrations: await every unmarked
 * migration's `prepare`, in id order, and hand the answers to
 * `runEasyMigrations({ prepared })`, which boot calls straight after.
 *
 * The same fences as the runner: runtime process only, nothing when no
 * registered migration has a `prepare`, and a migration whose marker is
 * present is not prepared at all. A `prepare` that throws is logged and
 * left out, so its `run` sees no preparation and defers to the next boot;
 * it never fails the boot.
 */
export async function prepareEasyMigrations(
  options: {
    migrations?: readonly EasyMigration[];
    log?: EasyMigrationLogger;
  } = {},
): Promise<Map<string, unknown>> {
  const logger = options.log ?? log;
  const prepared = new Map<string, unknown>();
  const candidates = (options.migrations ?? EASY_MIGRATIONS)
    .filter((migration) => typeof migration.prepare === "function")
    .toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (candidates.length === 0 || !isGatewayProcess()) {
    return prepared;
  }
  let db: DatabaseSync;
  try {
    db = getEasyDb();
  } catch (error) {
    logger.warn(`prepare skipped: easy.db could not be opened: ${String(error)}`);
    return prepared;
  }
  for (const migration of candidates) {
    if (readMarker(db, easyMigrationMarkerKey(migration.id)) !== undefined) {
      continue;
    }
    try {
      prepared.set(migration.id, await migration.prepare?.({ log: logger }));
    } catch (error) {
      logger.warn(`${migration.id}: prepare failed; it retries on the next boot: ${String(error)}`);
    }
  }
  return prepared;
}

/**
 * The oldest release a registered migration was introduced in, or null when
 * none is registered. A full restore refuses an `instance` part older than
 * this: a migration its stores need may already have been deleted.
 */
export function oldestRegisteredMigrationRelease(
  migrations: readonly EasyMigration[] = EASY_MIGRATIONS,
): string | null {
  let oldest: string | null = null;
  for (const migration of migrations) {
    if (oldest === null || compareSemver(migration.introducedIn, oldest) < 0) {
      oldest = migration.introducedIn;
    }
  }
  return oldest;
}

/**
 * Clears the marker of every registered migration introduced after
 * `release`, so the runner re-checks each against the data a full restore just
 * put in place (backup/boot-restore.ts). Safe because every migration's
 * `verify` reads the data and every step is idempotent: a store already in the
 * target shape is marked again without running. Only the runner's own module
 * writes markers (`marker-writers.test.ts`), and clearing is a write, so it
 * lives here. `db` is the caller's `easy.db` connection; returns the ids cleared.
 */
export function clearEasyMigrationMarkersIntroducedAfter(
  db: DatabaseSync,
  release: string,
  migrations: readonly EasyMigration[] = EASY_MIGRATIONS,
): string[] {
  const cleared: string[] = [];
  const remove = db.prepare("DELETE FROM easy_meta WHERE key = ?");
  for (const migration of migrations) {
    if (compareSemver(migration.introducedIn, release) <= 0) {
      continue;
    }
    if (Number(remove.run(easyMigrationMarkerKey(migration.id)).changes ?? 0) > 0) {
      cleared.push(migration.id);
    }
  }
  return cleared;
}

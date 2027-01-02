import type { DatabaseSync } from "node:sqlite";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { compareSemver } from "../update-gate/semver.js";
import { playerOneMigrationDeferredKey, playerOneMigrationMarkerKey } from "./marker-key.js";
import { PLAYER_ONE_MIGRATIONS } from "./registry.js";
import type {
  PlayerOneMigration,
  PlayerOneMigrationContext,
  PlayerOneMigrationLogger,
  PlayerOneMigrationResult,
  PlayerOneMigrationRunSummary,
} from "./types.js";

export type {
  PlayerOneMigration,
  PlayerOneMigrationContext,
  PlayerOneMigrationKind,
  PlayerOneMigrationLogger,
  PlayerOneMigrationOutcome,
  PlayerOneMigrationResult,
  PlayerOneMigrationRunSummary,
} from "./types.js";
export { PLAYER_ONE_MIGRATIONS } from "./registry.js";

const log = createSubsystemLogger("player-one-migrations");

// The marker's name lives beside the runner, so a migration can read another's
// marker without importing the runner (`marker-key.ts`).
export {
  PLAYER_ONE_MIGRATION_DEFERRED_PREFIX,
  PLAYER_ONE_MIGRATION_MARKER_PREFIX,
  playerOneMigrationDeferredKey,
  playerOneMigrationMarkerKey,
} from "./marker-key.js";

const MIGRATION_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** True when `id` is `YYYY-MM-DD-<slug>`, the file name the convention requires. */
export function isValidPlayerOneMigrationId(id: string): boolean {
  return MIGRATION_ID_PATTERN.test(id);
}

/**
 * The release a migration may be deleted in: two after the one that introduced
 * it. Returns null for a version this cannot read, so a malformed
 * `introducedIn` shows up as an unknown retirement rather than a wrong one.
 */
export function playerOneMigrationRetireAfter(introducedIn: string): string | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(introducedIn.trim());
  if (!match) {
    return null;
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 2}`;
}

function readMarker(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function writeMarker(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

function writeMarkerIfAbsent(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR IGNORE INTO player_one_meta (key, value) VALUES (?, ?)").run(key, value);
}

function deleteMarker(db: DatabaseSync, key: string): void {
  db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(key);
}

/**
 * Marks one-time checks as done, for a check that can't be a migration because
 * it runs after startup and waits for something asynchronous. The caller names
 * its own `player_one_meta` keys and calls this once the check has finished.
 */
export function markOneTimeChecksDone(db: DatabaseSync, keys: readonly string[]): void {
  const doneAt = new Date().toISOString();
  keys.forEach((key) => writeMarker(db, key, doneAt));
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // The failure already aborted the transaction, or there was none to abort.
  }
}

function safeVerify(
  migration: PlayerOneMigration,
  context: PlayerOneMigrationContext,
  when: "before" | "after",
): boolean | null {
  try {
    return migration.verify(context) === true;
  } catch (error) {
    context.log.warn(`${migration.id}: verify threw ${when} the run and was treated as unanswered: ${String(error)}`);
    return null;
  }
}

/** `undone`'s answer, or the error it threw; false for a migration without one. */
function safeUndone(migration: PlayerOneMigration, context: PlayerOneMigrationContext): boolean | Error {
  if (!migration.undone) {
    return false;
  }
  try {
    return migration.undone(context) === true;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function runOne(
  migration: PlayerOneMigration,
  db: DatabaseSync,
  logger: PlayerOneMigrationLogger,
  prepared: ReadonlyMap<string, unknown> | undefined,
): PlayerOneMigrationResult {
  const base = {
    id: migration.id,
    introducedIn: migration.introducedIn,
    retireAfter: playerOneMigrationRetireAfter(migration.introducedIn),
    kind: migration.kind,
  } as const;
  const key = playerOneMigrationMarkerKey(migration.id);
  const deferredKey = playerOneMigrationDeferredKey(migration.id);
  const context: PlayerOneMigrationContext = {
    db,
    log: logger,
    ...(prepared?.has(migration.id) ? { prepared: prepared.get(migration.id) } : {}),
  };

  if (readMarker(db, key) !== undefined) {
    const undone = safeUndone(migration, context);
    if (undone instanceof Error) {
      logger.warn(
        `${migration.id}: its undone check threw, so it stays as marked and is asked again on the next boot: ${undone.message}`,
      );
      return { ...base, outcome: "failed", verified: null, error: undone.message };
    }
    if (!undone) {
      return { ...base, outcome: "already-marked", verified: null };
    }
    // An older image undid the work after the marker was written (a rollback
    // recreated what a schema migration dropped). The run is the first one over
    // again, in its own transaction; the marker stands, because it still says
    // the truth: this tenant has had the migration.
    try {
      db.exec("BEGIN IMMEDIATE");
      migration.run(context);
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `${migration.id}: an older image had undone it, and running it again failed and rolled back; it retries on the next boot: ${message}`,
      );
      return { ...base, outcome: "failed", verified: null, error: message };
    }
    const verified = safeVerify(migration, context, "after");
    logger.info(`${migration.id}: an older image had undone it; ran again under its standing marker`);
    return { ...base, outcome: "reapplied", verified };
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
      deleteMarker(db, deferredKey);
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
      if (migration.deferredState && readMarker(db, deferredKey) === undefined) {
        let snapshot: string | undefined;
        try {
          snapshot = migration.deferredState(context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.warn(
            `${migration.id}: its deferredState hook threw, so it did not defer cleanly; it retries on the next boot: ${message}`,
          );
          return { ...base, outcome: "failed", verified: satisfiedBefore, error: message };
        }
        if (typeof snapshot === "string") {
          try {
            db.exec("BEGIN IMMEDIATE");
            writeMarkerIfAbsent(db, deferredKey, snapshot);
            db.exec("COMMIT");
          } catch (error) {
            rollbackQuietly(db);
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`${migration.id}: deferred state write failed; it retries on the next boot: ${message}`);
            return { ...base, outcome: "failed", verified: satisfiedBefore, error: message };
          }
        }
      }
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
    deleteMarker(db, deferredKey);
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
 * lifecycle, so it returns before opening `1p.db` at all (gateway process
 * ownership rule). Idempotent: the markers live in `player_one_meta`, one row
 * per migration, and a migration whose marker is present is not read again.
 */
export function runPlayerOneMigrations(
  options: {
    migrations?: readonly PlayerOneMigration[];
    log?: PlayerOneMigrationLogger;
    /** What `preparePlayerOneMigrations()` answered, by migration id. */
    prepared?: ReadonlyMap<string, unknown>;
  } = {},
): PlayerOneMigrationRunSummary {
  const logger = options.log ?? log;

  if (!isGatewayProcess()) {
    logger.info("skipped: this process owns no gateway lifecycle");
    return { skippedReason: "not-gateway-process", results: [] };
  }

  const migrations = (options.migrations ?? PLAYER_ONE_MIGRATIONS).toSorted((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  if (migrations.length === 0) {
    // The empty registry is the normal state, so this path must cost nothing:
    // no connection, no marker read, no log line above verbose.
    return { skippedReason: "no-migrations", results: [] };
  }

  let db: DatabaseSync;
  try {
    db = getPlayerOneDb();
  } catch (error) {
    logger.warn(`skipped: 1p.db could not be opened, so no migration ran and none is marked: ${String(error)}`);
    return {
      skippedReason: null,
      results: migrations.map((migration) => ({
        id: migration.id,
        introducedIn: migration.introducedIn,
        retireAfter: playerOneMigrationRetireAfter(migration.introducedIn),
        kind: migration.kind,
        outcome: "failed" as const,
        verified: null,
        error: String(error),
      })),
    };
  }

  const results = migrations.map((migration) => runOne(migration, db, logger, options.prepared));
  const ran = results.filter((result) => result.outcome === "ran" || result.outcome === "reapplied").length;
  if (ran > 0) {
    logger.info(`${ran} of ${results.length} registered migration(s) ran on this boot`);
  }
  return { skippedReason: null, results };
}

/**
 * The asynchronous half of a boot's migrations: await every unmarked
 * migration's `prepare`, in id order, and hand the answers to
 * `runPlayerOneMigrations({ prepared })`, which boot calls straight after.
 *
 * The same fences as the runner: runtime process only, nothing when no
 * registered migration has a `prepare`, and a migration whose marker is
 * present is not prepared at all. A `prepare` that throws is logged and
 * left out, so its `run` sees no preparation and defers to the next boot;
 * it never fails the boot.
 */
export async function preparePlayerOneMigrations(
  options: {
    migrations?: readonly PlayerOneMigration[];
    log?: PlayerOneMigrationLogger;
  } = {},
): Promise<Map<string, unknown>> {
  const logger = options.log ?? log;
  const prepared = new Map<string, unknown>();
  const candidates = (options.migrations ?? PLAYER_ONE_MIGRATIONS)
    .filter((migration) => typeof migration.prepare === "function")
    .toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (candidates.length === 0 || !isGatewayProcess()) {
    return prepared;
  }
  let db: DatabaseSync;
  try {
    db = getPlayerOneDb();
  } catch (error) {
    logger.warn(`prepare skipped: 1p.db could not be opened: ${String(error)}`);
    return prepared;
  }
  for (const migration of candidates) {
    if (
      readMarker(db, playerOneMigrationMarkerKey(migration.id)) !== undefined &&
      safeUndone(migration, { db, log: logger }) !== true
    ) {
      continue;
    }
    const deferredState = readMarker(db, playerOneMigrationDeferredKey(migration.id));
    try {
      prepared.set(
        migration.id,
        await migration.prepare?.({
          log: logger,
          ...(deferredState !== undefined ? { deferredState } : {}),
        }),
      );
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
  migrations: readonly PlayerOneMigration[] = PLAYER_ONE_MIGRATIONS,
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
 * lives here. `db` is the caller's `1p.db` connection; returns the ids cleared.
 */
export function clearPlayerOneMigrationMarkersIntroducedAfter(
  db: DatabaseSync,
  release: string,
  migrations: readonly PlayerOneMigration[] = PLAYER_ONE_MIGRATIONS,
): string[] {
  const cleared: string[] = [];
  const remove = db.prepare("DELETE FROM player_one_meta WHERE key = ?");
  for (const migration of migrations) {
    if (compareSemver(migration.introducedIn, release) <= 0) {
      continue;
    }
    const removedMarker = Number(remove.run(playerOneMigrationMarkerKey(migration.id)).changes ?? 0);
    const removedDeferred = Number(remove.run(playerOneMigrationDeferredKey(migration.id)).changes ?? 0);
    if (removedMarker > 0 || removedDeferred > 0) {
      cleared.push(migration.id);
    }
  }
  return cleared;
}

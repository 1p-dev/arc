import type { DatabaseSync } from "node:sqlite";

/**
 * What kind of work a migration does, which is also how a reader decides when it
 * is safe to delete.
 *
 * - `boot-once`: one pass over existing tenant state at runtime startup.
 * - `lazy`: the runner marks it at startup and the conversion happens on first
 *   read of each affected row.
 * - `schema`: DDL or a data reshape that the store cannot serve without.
 */
export type PlayerOneMigrationKind = "boot-once" | "lazy" | "schema";

/** The subset of a subsystem logger a migration is allowed to use. */
export type PlayerOneMigrationLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

export type PlayerOneMigrationContext = {
  /**
   * The `1p.db` connection. While `run` executes, the runner holds an open
   * `BEGIN IMMEDIATE` on it: the migration must not commit, roll back, or open a
   * nested transaction, because the marker write is the last statement inside
   * that same transaction.
   */
  db: DatabaseSync;
  log: PlayerOneMigrationLogger;
  /**
   * What this migration's `prepare` returned on this boot, or undefined when it
   * has none, it threw, or the caller ran without preparing (a test driving
   * `runPlayerOneMigrations` alone). A migration with a `prepare` must treat
   * undefined as "not ready": throw from `run` (rolled back, retried next boot)
   * and answer false from `verify`.
   */
  prepared?: unknown;
};

export type PlayerOneMigration = {
  /**
   * `YYYY-MM-DD-<slug>`, identical to the file name without its extension. The
   * runner orders migrations by this string, so the date prefix is the ordering.
   */
  id: string;
  /** The release that first shipped this migration, e.g. `0.3.174`. */
  introducedIn: string;
  kind: PlayerOneMigrationKind;
  /**
   * Convert this tenant. Synchronous, and idempotent on its own: a step that
   * throws leaves the transaction to roll back, and the next boot runs the whole
   * migration again from the state it started in.
   */
  run: (context: PlayerOneMigrationContext) => void;
  /**
   * Has this tenant fully run the migration, answered from the DATA and never
   * from the marker. The runner calls it before running (a fresh install that is
   * already in the target shape is marked without running) and again afterwards
   * (a false answer is reported, and the marker still stands, because a
   * remainder that cannot be converted must not retry on every boot).
   */
  verify: (context: PlayerOneMigrationContext) => boolean;
  /**
   * Optional ASYNCHRONOUS work that `run` cannot do inside its synchronous
   * transaction: an image re-encode, a file read through a promise API.
   * `preparePlayerOneMigrations()` awaits it at boot, immediately before
   * `runPlayerOneMigrations()`, and only for a migration with no marker; its result
   * reaches `run` and `verify` as `context.prepared`. It runs OUTSIDE the
   * transaction and before the marker exists, so it must be idempotent on its
   * own, exactly like `run`: an interrupted boot prepares again. When the
   * migration previously deferred with a saved snapshot, the runner supplies it
   * as `context.deferredState`.
   */
  prepare?: (context: { log: PlayerOneMigrationLogger; deferredState?: string }) => Promise<unknown>;
  /**
   * Optional: why this migration must wait for a later boot, or undefined when
   * it may run now. Asked after `verify`, so a tenant already in the target
   * shape is marked at once, and before `run`. A deferred migration writes
   * nothing and no marker, logs one info line (not a failure: nothing went
   * wrong), and is asked again on the next boot. For a step that must follow
   * something else by time, such as a cleanup that keeps old data readable
   * while a rollback is still likely. Synchronous; reads through `context.db`.
   */
  deferral?: (context: PlayerOneMigrationContext) => string | undefined;
  /**
   * Optional: serializable state to persist write-once in `player_one_meta`
   * when `deferral` returns a waiting reason. Supplied back to later `prepare`
   * calls as `deferredState` and deleted atomically when the migration marks
   * complete (or cleared on restore).
   */
  deferredState?: (context: PlayerOneMigrationContext) => string | undefined;
  /**
   * Optional: has an older image undone this migration's work since its marker
   * was written? Asked on every boot, only while the marker stands, so it must
   * be one cheap read (a table's presence). A true answer runs `run` again
   * inside its own `BEGIN IMMEDIATE`, under the marker as it is: a rollback
   * boots the previous release, whose schema recreates what a `schema`
   * migration dropped, and the roll-forward has to drop it again under the
   * same rule, which a marker-less check could not tell from a first boot.
   * `prepare` runs again for it too. A migration with no rollback shape
   * leaves this out.
   */
  undone?: (context: PlayerOneMigrationContext) => boolean;
};

export type PlayerOneMigrationOutcome =
  /** Ran to completion and its marker was written in the same transaction. */
  | "ran"
  /** The marker was already present; nothing was read or written. */
  | "already-marked"
  /** No marker, but `verify` reported the data already in the target shape. */
  | "adopted"
  /** Threw; the transaction rolled back, and a marker it did not already have was not written. */
  | "failed"
  /** Marked, but `undone` found an older image had undone its work; ran again under the standing marker. */
  | "reapplied"
  /** Its `deferral` said not yet: nothing ran, no marker, asked again next boot. */
  | "deferred";

export type PlayerOneMigrationResult = {
  id: string;
  introducedIn: string;
  /** `introducedIn` plus two releases, or null when `introducedIn` is malformed. */
  retireAfter: string | null;
  kind: PlayerOneMigrationKind;
  outcome: PlayerOneMigrationOutcome;
  /** `verify`'s answer after the run, or null when it was not reached or threw. */
  verified: boolean | null;
  error?: string;
  /** Why a `deferred` migration is waiting, as its `deferral` said. */
  deferredBecause?: string;
};

export type PlayerOneMigrationRunSummary = {
  /** Why the runner did nothing at all, or null when it walked the registry. */
  skippedReason: "not-gateway-process" | "no-migrations" | null;
  results: PlayerOneMigrationResult[];
};

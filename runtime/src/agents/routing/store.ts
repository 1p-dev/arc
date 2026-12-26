import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AGENTS_MAY_ASK_OUTSIDE_ROUTING_DEFAULT } from "../../canon/agent-model-choice.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { normalizeLegacyModelRef, normalizeLegacyProviderId } from "../../canon/legacy-names.js";
import type { ModelSwitch } from "../../canon/model-routability.js";
import { isRoutingKind, type RoutingKind } from "../../canon/routing-kinds.js";
import { resolveStateDir } from "../../config/paths.js";
import {
  isRoutingOnLimit,
  type ModelRoutingConfig,
  type RoutingList,
  type RoutingListRef,
  type RoutingRule,
} from "../../config/types.model-routing.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { copyStoreBeforeMigration, readSettingsSchema } from "../../player-one-db/store-pre-migration-copy.js";
import { runSqliteWrite } from "../../player-one-db/write-slot.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { canonicalModelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { emitStoreOpenFailure, emitStoreSchemaUnknown } from "../store-open-events.js";
import { emitRouteEvent } from "./events.js";
import { REPLACED_HARNESS_SETTINGS_PREFIX } from "./replaced-harness-settings.js";

const log = createSubsystemLogger("model-router");

/**
 * The routing store -- ALL Model Router data lives here as rows, none of it
 * in 1p.json (operator decision; see private-repo/1p/plans/models/sections/05-model-router.md): rules,
 * lists, the default chain, per-chat routes, scoped activations, and
 * unavailable-model flags. SQLite via node:sqlite (sync, fast point queries),
 * file `<state>/routing.db`, runtime process is the single writer.
 *
 * Every mutation bumps `revision`; the resolver's compiled cache keys on it.
 * The store is deliberately fail-open: if SQLite is unavailable or the file
 * is corrupt, reads behave as empty (platform-default routing) and writes
 * throw -- the runtime must never crash-loop over routing data.
 */

// Bumped to 2 for the #491 key collapse: every existing install already stores
// version 1, so the migration below only runs if this moves.
const SCHEMA_VERSION = 2;
const readRoutingSchema = readSettingsSchema("routing_settings", "value_json");

export type RoutingSessionRow = { sessionKey: string; use: RoutingListRef };
export type RoutingActivationRow = {
  sessionKey: string;
  use: RoutingListRef;
  owner: string;
  role?: string;
  expiresAt: number;
};
export type RoutingUnavailableRow = {
  modelKey: string;
  reason: "not_in_catalog" | "model_not_found" | "operator_ignored";
  catalogSignature: string;
};

type StoreState = {
  db: DatabaseSync;
  generation: number;
  revision: number;
  /** Resolved path on disk (or `:memory:`). */
  file: string;
  /** True when `open()` created a fresh empty on-disk file with no pool rows (`account_pools` / `agent_pools`). */
  createdEmpty: boolean;
  /** Prepared once per connection -- point queries run per message for weeks. */
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

export type RoutingStoreHandle = {
  db: DatabaseSync;
  generation: number;
  readonly file?: string;
  readonly createdEmpty?: boolean;
  revision: () => number;
  stmt: (sql: string) => ReturnType<DatabaseSync["prepare"]>;
  bump: () => void;
};

let state: StoreState | null = null;
let storeGeneration = 0;
let openFailed = false;
let dbPathOverride: string | null = null;

/** Test hook: point the store at a temp file (null = default state dir). */
export function setRoutingDbPathForTests(p: string | null): void {
  closeRoutingStore();
  dbPathOverride = p;
  openFailed = false;
}

export function closeRoutingStore(): void {
  try {
    state?.db.close();
  } catch {
    // already closed
  }
  state = null;
}

/**
 * The connection's `busy_timeout`, and so the default budget an asynchronous
 * writer waits before giving up. It is the floor for every synchronous writer
 * that cannot reach `runRoutingDbWrite`, and it is a blocking wait: SQLite
 * spins it on the event-loop thread.
 */
export const ROUTING_DB_BUSY_TIMEOUT_MS = 5_000;

/**
 * Run a write against `routing.db` without parking the event loop on a
 * competing writer's lock.
 *
 * `routing.db` is the store this lane could prove cross-process contention on
 * rather than assume it: traced with a `node:sqlite` interposer, a plain
 * `1p models list` opens this file read-write and executes
 * `INSERT INTO routing_settings`. The comment at `open()` already said so --
 * "a CLI command against a running runtime" -- and it is why the pragma was
 * put there in the first place (#563). The pragma answered the wrong half of
 * the problem: it stopped the CLI's lock turning into a `SQLITE_BUSY`, and
 * paid for it with up to five seconds of stopped event loop on the gateway
 * side of the same contention.
 *
 * `run` is retried after a busy failure, so it must take the write lock as its
 * first act (`BEGIN IMMEDIATE`, or a single statement) and must not have
 * written anything by the time it can fail busy. A DEFERRED `BEGIN` -- which
 * `writeRoutingTable` uses -- does NOT qualify, for the reason the 0.3.194
 * lane gave when it left `dbDeleteKeys` on the pragma.
 *
 * Returns null when the store is unavailable, matching `open()`'s fail-open
 * contract: routing degrades to the platform default chain rather than
 * crash-looping the runtime. So a writer whose own contract is to THROW on an
 * unavailable store must raise that itself before reaching here, or a refusal
 * turns into a silent success -- `setSessionRoute` is the one that does, and
 * it opens the store itself for exactly that reason.
 */
export function runRoutingDbWrite<T>(run: (db: DatabaseSync) => T, opts?: { budgetMs?: number }): Promise<T | null> {
  const s = open();
  if (!s) {
    return Promise.resolve(null);
  }
  return runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    budgetMs: opts?.budgetMs,
    run: () => run(s.db),
  });
}

function routingDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  // Env-pointed test store. setRoutingDbPathForTests only reaches ONE module
  // instance, and vitest mock graphs have been observed instantiating this
  // module four times in a single suite -- each with its own :memory: store, so
  // a rule seeded through one instance is invisible to the router another
  // instance serves. The environment is shared by every instance, so a suite
  // that must seed routing state points this at a temp file instead.
  const testDb = process.env.PLAYER_ONE_TEST_ROUTING_DB?.trim();
  if (testDb) {
    return testDb;
  }
  // Hermetic tests: unit tests that don't explicitly seed a store (via
  // setRoutingDbPathForTests) must never read a developer's real routing.db --
  // they get an empty in-memory store (= implicit-default routing).
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "routing.db");
}

/**
 * Collapse routing_unavailable rows whose key doubled its provider prefix (#491).
 *
 * Before that fix the ignore writer concatenated raw, so a model whose id
 * already began with its own provider was stored as `p/p/x` while every reader
 * asked for `p/x`. Those rows are inert: the operator's ignore does nothing and
 * nothing errors.
 *
 * Done once here rather than on read. There are four readers of this table and
 * they do not share an accessor, so normalising on read fixes only the callers
 * of whichever one you happen to change -- the annotation reads
 * readUnavailableModels() and would have kept missing these rows. Fixing the
 * data fixes every reader at once, including any added later.
 *
 * A collapsed key can collide with a correct row that already exists, so the
 * correct row wins and the doubled one is dropped.
 */
function collapseDoubledModelKeys(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT model_key FROM routing_unavailable`).all() as Array<{
    model_key: string;
  }>;
  for (const { model_key: stored } of rows) {
    const canonical = canonicalModelKey(stored);
    if (canonical === stored) {
      continue;
    }
    const existing = db.prepare(`SELECT 1 FROM routing_unavailable WHERE model_key = ?`).get(canonical);
    if (existing) {
      db.prepare(`DELETE FROM routing_unavailable WHERE model_key = ?`).run(stored);
      continue;
    }
    db.prepare(`UPDATE routing_unavailable SET model_key = ? WHERE model_key = ?`).run(canonical, stored);
  }
}

/**
 * An additive column, for a store made before it: ALTER TABLE ... ADD COLUMN is not idempotent, and a fresh store
 * already has the column from CREATE TABLE. No schema version is needed: the previous image names its columns and
 * never reads the new one.
 */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, decl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) {
    return;
  }
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  } catch (err) {
    // Another process opening the same old store added it between the check and here: it is there, as wanted.
    if (!String(err).includes("duplicate column name")) {
      throw err;
    }
  }
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routing_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routing_lists (
      id TEXT PRIMARY KEY,
      label TEXT,
      models_json TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS routing_rules (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      when_json TEXT NOT NULL,
      role TEXT,
      use_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_routing_rules_position ON routing_rules(position);
    CREATE TABLE IF NOT EXISTS routing_sessions (
      session_key TEXT PRIMARY KEY,
      use_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routing_activations (
      session_key TEXT PRIMARY KEY,
      use_json TEXT NOT NULL,
      owner TEXT NOT NULL,
      role TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_routing_activations_expiry ON routing_activations(expires_at);
    CREATE TABLE IF NOT EXISTS routing_unavailable (
      model_key TEXT PRIMARY KEY,
      reason TEXT NOT NULL,
      catalog_signature TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routing_not_routable_models (
      model_key TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routing_kind_rows (
      kind TEXT NOT NULL,
      row_key TEXT NOT NULL,
      place TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (kind, row_key)
    );
    -- A model's own switch for one kind (routing experience, section 05): "always" (the operator allowed it), "never"
    -- (blocked) or "off" (turned off for the kind, 2026-11-15). Apart from the kind's order, so a drag sets no switch. The two tables above are what the 4.0.29
    -- upgrade read these from; nothing writes them now, and the previous image still reads them after a rollback.
    -- off_from: on an "off" row, the switch the model had when it was turned off ("always" or "never"; NULL: none),
    -- which Turn back on puts back. Added after the table (addColumnIfMissing below); the previous image ignores it.
    CREATE TABLE IF NOT EXISTS routing_model_switches (
      kind TEXT NOT NULL,
      row_key TEXT NOT NULL,
      model_switch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      off_from TEXT,
      PRIMARY KEY (kind, row_key)
    );
    CREATE TABLE IF NOT EXISTS routing_kind_order (
      kind TEXT NOT NULL,
      row_key TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (kind, row_key)
    );
    CREATE TABLE IF NOT EXISTS routing_pin_grants (
      model_key TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routing_pool_spawn_grants (
      parent_session_key TEXT NOT NULL,
      pool_id TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      covers_children INTEGER NOT NULL DEFAULT 1 CHECK (covers_children IN (0, 1)),
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (parent_session_key, pool_id, project_id)
    );
    CREATE TABLE IF NOT EXISTS account_pools (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      account_order_json TEXT NOT NULL,
      disabled_kinds_json TEXT,
      strategy_json TEXT NOT NULL,
      placement TEXT,
      harness_sign_in_refs_json TEXT,
      allowed_harnesses_json TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_pools (
      agent_id TEXT PRIMARY KEY,
      pool_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS migrated_profiles (
      old_profile_id TEXT PRIMARY KEY,
      new_profile_id TEXT NOT NULL,
      migrated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS migrated_model_refs (
      old_model_ref TEXT PRIMARY KEY,
      new_model_ref TEXT NOT NULL,
      migrated_at INTEGER NOT NULL
    );
    -- Accounts whose credential was really deleted (removed-accounts.ts): the one signal the run-time reads as
    -- "removed", as opposed to missing, cooling or at its limit. Additive and new, so no schema version: the previous
    -- image never reads it, and its rows stay valid if this image comes back (a row counts only while the account is
    -- still missing from the credential store).
    CREATE TABLE IF NOT EXISTS removed_accounts (
      profile_id TEXT PRIMARY KEY,
      removed_at INTEGER NOT NULL,
      cause TEXT NOT NULL
    );
  `);
  addColumnIfMissing(db, "routing_model_switches", "off_from", "TEXT");
  // A rule's limit option (`onLimit`, harness scopes): added after the table; the previous image ignores it.
  addColumnIfMissing(db, "routing_rules", "on_limit", "TEXT");
  addColumnIfMissing(db, "routing_lists", "on_limit", "TEXT");
  // Per-pool account placement override ("spread" | "fill" | "reserve"; NULL = inherit install-wide): added after the table; the previous image ignores it.
  addColumnIfMissing(db, "account_pools", "placement", "TEXT");
  // Ordered machine sign-in account ids referenced by this pool (NULL = none): added after the table; the previous image ignores it.
  addColumnIfMissing(db, "account_pools", "harness_sign_in_refs_json", "TEXT");
  // Optional exact list of permitted harness ids ("arc" | HarnessId; NULL = all compatible): added after the table; the previous image ignores it.
  addColumnIfMissing(db, "account_pools", "allowed_harnesses_json", "TEXT");
  // Any switch but "off" clears off_from, whichever build writes it: the previous image after a rollback updates the
  // switch without knowing the column, and a value kept from an earlier off must never stand for a later one.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS routing_model_switches_off_from_clear
    AFTER UPDATE OF model_switch ON routing_model_switches
    WHEN NEW.model_switch <> 'off' AND NEW.off_from IS NOT NULL
    BEGIN
      UPDATE routing_model_switches SET off_from = NULL WHERE kind = NEW.kind AND row_key = NEW.row_key;
    END;
  `);
  const row = db.prepare(`SELECT value_json FROM routing_settings WHERE key = 'schema_version'`).get() as
    | { value_json: string }
    | undefined;
  const current = row ? Number(JSON.parse(row.value_json)) : 0;
  if (!Number.isFinite(current) || current > SCHEMA_VERSION) {
    // Every migration block below is `current < N`, so a version at or above the
    // newest one skips them all and `migrate()` returns normally. The store then
    // opens and is read against a schema this build does not know (#560). That is
    // unreachable through a normal release -- deploys go forward and migrations
    // are one-way -- but a hand-installed build, a misdelivered artefact or a
    // volume restored from a later one all produce it, and the failure notice
    // cannot speak because there is no failure to catch.
    emitStoreSchemaUnknown({
      store: "routing",
      recorded: row?.value_json ?? null,
      expected: SCHEMA_VERSION,
      readable: Number.isFinite(current),
    });
  }
  if (current < SCHEMA_VERSION) {
    // Forward-only migrations land here as `if (current < N) { ... }` blocks.
    collapseDoubledModelKeys(db);
    db.prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

function open(): StoreState | null {
  if (state) {
    return state;
  }
  if (openFailed) {
    return null;
  }
  try {
    const sqlite = requireNodeSqlite();
    const file = routingDbPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const existedBeforeOpen = file !== ":memory:" && fs.existsSync(file) && fs.statSync(file).size > 0;
    const db = new sqlite.DatabaseSync(file);
    // Wait for a lock rather than failing on it (#563). Every statement in
    // migrate() is a write, so any other connection holding one -- an
    // in-process restart overlapping the old process's last writes, a CLI
    // command against a running runtime, a backup tool -- otherwise threw
    // SQLITE_BUSY on the spot, and the fail-open catch turned a lock held for
    // a moment into a surface degraded for the life of the process.
    //
    // Set BEFORE journal_mode: it is per-connection and applies only to
    // statements that follow it, and the WAL pragma is itself a write on a
    // database that is not already in WAL. 5000 matches the value the sessions,
    // usage and player-one-db stores already use.
    db.exec(`PRAGMA busy_timeout = ${ROUTING_DB_BUSY_TIMEOUT_MS};`);
    // A file this build would migrate is copied first, before the WAL pragma
    // writes to it; a copy that cannot be made leaves it unmigrated and the
    // store unavailable, as any failed open does.
    try {
      copyStoreBeforeMigration({ db, file, codeVersion: SCHEMA_VERSION, readStoredVersion: readRoutingSchema });
    } catch (error) {
      db.close();
      throw error;
    }
    db.exec("PRAGMA journal_mode = WAL;");
    migrate(db);
    const hasPoolState =
      Boolean(db.prepare("SELECT 1 FROM account_pools LIMIT 1").get()) ||
      Boolean(db.prepare("SELECT 1 FROM agent_pools LIMIT 1").get());
    const createdEmpty = file !== ":memory:" && !existedBeforeOpen && !hasPoolState;
    storeGeneration += 1;
    state = { db, generation: storeGeneration, revision: 1, file, createdEmpty, statements: new Map() };
    return state;
  } catch (err) {
    // Fail-open: routing degrades to the platform default chain; the runtime
    // must keep booting. A later flush (oc_flush_model_caches) retries.
    openFailed = true;
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(`routing store unavailable: ${detail}`);
    // The operator is now being served the platform default chain rather than
    // the routing they configured, and a warn line is not how they find out
    // (#558). This one genuinely recovers: flushRouterCaches resets it.
    emitStoreOpenFailure({ store: "routing", error: detail, retries: true });
    return null;
  }
}

/** Allow a retry after a failed open (called from the cache-flush path). */
export function resetRoutingStoreFailure(): void {
  openFailed = false;
}

/** Prepared-statement cache: point queries run per message for weeks. */
function stmt(s: StoreState, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let prepared = s.statements.get(sql);
  if (!prepared) {
    prepared = s.db.prepare(sql);
    s.statements.set(sql, prepared);
  }
  return prepared;
}

/**
 * Shared connection handle for sibling routing-store modules (`pools-store.ts`,
 * `migration-redirects.ts`) so every table in `routing.db` shares one connection,
 * prepared-statement cache, and revision counter without bloating `store.ts`.
 */
export function openRoutingStoreHandle(): RoutingStoreHandle | null {
  const s = open();
  if (!s) {
    return null;
  }
  return {
    db: s.db,
    generation: s.generation,
    file: s.file,
    createdEmpty: s.createdEmpty,
    revision: () => s.revision,
    stmt: (sql: string) => stmt(s, sql),
    bump: () => bump(s),
  };
}

/**
 * Long-uptime hygiene -- runtimes run for weeks without a restart, so bloat
 * control cannot rely on boot sweeps alone. Called at boot AND from the
 * runtime's periodic session-maintenance pass:
 *  - purge expired activation rows (TTL'd voice overrides never read again),
 *  - existence-sweep per-chat rows when the caller provides live session keys,
 *  - age out month-old model_not_found flags (they deserve a re-try),
 *  - compact the WAL so the db file cannot creep.
 */
export function maintainRoutingStore(params?: { liveSessionKeys?: ReadonlySet<string> }): {
  expiredActivations: number;
  sweptSessionRows: number;
  agedUnavailable: number;
} {
  const s = open();
  if (!s) {
    return { expiredActivations: 0, sweptSessionRows: 0, agedUnavailable: 0 };
  }
  const now = Date.now();
  let mutated = false;

  const expired = stmt(s, `DELETE FROM routing_activations WHERE expires_at <= ?`).run(now);
  const expiredActivations = Number(expired.changes ?? 0);
  mutated ||= expiredActivations > 0;

  let sweptSessionRows = 0;
  if (params?.liveSessionKeys) {
    sweptSessionRows = sweepSessionRoutingRowsInternal(s, params.liveSessionKeys);
    mutated ||= sweptSessionRows > 0;
  }

  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  const aged = stmt(s, `DELETE FROM routing_unavailable WHERE reason = 'model_not_found' AND created_at <= ?`).run(
    monthAgo,
  );
  const agedUnavailable = Number(aged.changes ?? 0);
  mutated ||= agedUnavailable > 0;

  try {
    s.db.exec("PRAGMA optimize;");
    s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // checkpoint contention is harmless; the next pass retries
  }

  if (mutated) {
    bump(s);
  }
  if (agedUnavailable > 0) {
    // Cleared flags change what the compiler skips; nudge live UI surfaces
    // (Ignored pills, the shrink banner) to refetch. Log-only before the
    // runtime wires the event sink, so the boot-time pass is harmless.
    emitRouteEvent({ type: "route.table_updated" });
  }
  return { expiredActivations, sweptSessionRows, agedUnavailable };
}

/**
 * The same maintenance pass, waiting out a competing writer on the event
 * loop's terms rather than inside SQLite's blocking `busy_timeout`.
 *
 * This is the pass that runs on a `setInterval` for the life of the process
 * (`gateway/server-maintenance.ts`), and it ends in
 * `PRAGMA wal_checkpoint(TRUNCATE)` -- a checkpoint that wants the file to
 * itself. On the pragma that is the worst single blocker in this store: a
 * timer callback that can stop the whole runtime for five seconds because a
 * CLI invocation happened to be writing `routing_settings` at that moment.
 * Nothing waits on this pass, so there is no reason for the loop to.
 *
 * Each step is its own slot call rather than one wrapper around the lot,
 * because `runSqliteWrite` retries `run` in full: the deletes are idempotent
 * by predicate and safe to repeat, but re-running the sweep's read-then-delete
 * loop or the event decision after a partial pass is not the same operation.
 * Split this way every retry is a retry of one idempotent statement.
 */
export async function maintainRoutingStoreAsync(params?: { liveSessionKeys?: ReadonlySet<string> }): Promise<{
  expiredActivations: number;
  sweptSessionRows: number;
  agedUnavailable: number;
}> {
  const s = open();
  if (!s) {
    return { expiredActivations: 0, sweptSessionRows: 0, agedUnavailable: 0 };
  }
  const now = Date.now();
  let mutated = false;

  const expired = await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => stmt(s, `DELETE FROM routing_activations WHERE expires_at <= ?`).run(now),
  });
  const expiredActivations = Number(expired.changes ?? 0);
  mutated ||= expiredActivations > 0;

  let sweptSessionRows = 0;
  if (params?.liveSessionKeys) {
    const liveSessionKeys = params.liveSessionKeys;
    sweptSessionRows = await runSqliteWrite({
      db: s.db,
      busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
      run: () => sweepSessionRoutingRowsInternal(s, liveSessionKeys),
    });
    mutated ||= sweptSessionRows > 0;
  }

  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  const aged = await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () =>
      stmt(s, `DELETE FROM routing_unavailable WHERE reason = 'model_not_found' AND created_at <= ?`).run(monthAgo),
  });
  const agedUnavailable = Number(aged.changes ?? 0);
  mutated ||= agedUnavailable > 0;

  try {
    // The checkpoint is the reason this twin exists. Its own failure stays as
    // harmless as it was -- the next pass retries -- but now the waiting for
    // it happens in JavaScript.
    await runSqliteWrite({
      db: s.db,
      busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
      run: () => {
        s.db.exec("PRAGMA optimize;");
        s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      },
    });
  } catch {
    // checkpoint contention is harmless; the next pass retries
  }

  if (mutated) {
    bump(s);
  }
  if (agedUnavailable > 0) {
    emitRouteEvent({ type: "route.table_updated" });
  }
  return { expiredActivations, sweptSessionRows, agedUnavailable };
}

/**
 * Whether the routing store can be read now. Its readers answer empty or the default when it cannot (a kind's lists
 * read as the default order, every switch off), which is right for routing's own choices and wrong for a gate that
 * must know a row is used only when picked: the one-call gate refuses a named model while this is false
 * (agents/one-call-model.ts).
 */
export function isRoutingStoreReadable(): boolean {
  try {
    return open() !== null;
  } catch {
    return false;
  }
}

/** Monotonic in-process revision; the compiled-route cache keys on it. */
export function routingStoreRevision(): number {
  return state?.revision ?? 0;
}

function bump(s: StoreState): void {
  s.revision += 1;
}

/**
 * A string in a stored routing value, read the way this build names it: a
 * provider id or `provider/model` ref an older build wrote under a renamed
 * provider (`canon/legacy-names.ts`, ruling 45) comes back under the new id,
 * and every other string comes back unchanged. The next write stores it so.
 */
function reviveLegacyModelRef(_key: string, value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  return value.includes("/") ? normalizeLegacyModelRef(value) : normalizeLegacyProviderId(value);
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw, reviveLegacyModelRef) as T;
  } catch {
    return undefined;
  }
}

// ── Rules / lists / default (the routing table) ─────────────────────────────

/** Read the full routing table (tiny -- compiled + cached by the resolver). */
export function readRoutingTable(): ModelRoutingConfig {
  const s = open();
  if (!s) {
    return {};
  }
  const lists: Record<string, RoutingList> = {};
  for (const row of stmt(
    s,
    `SELECT id, label, models_json, on_limit FROM routing_lists ORDER BY position, id`,
  ).all() as Array<{
    id: string;
    label: string | null;
    models_json: string;
    on_limit: string | null;
  }>) {
    const models = parseJson<string[]>(row.models_json);
    if (models) {
      lists[row.id] = {
        label: row.label ?? undefined,
        models,
        ...(isRoutingOnLimit(row.on_limit) ? { onLimit: row.on_limit } : {}),
      };
    }
  }
  const rules: RoutingRule[] = [];
  for (const row of stmt(
    s,
    `SELECT id, enabled, when_json, role, use_json, on_limit FROM routing_rules ORDER BY position, id`,
  ).all() as Array<{
    id: string;
    enabled: number;
    when_json: string;
    role: string | null;
    use_json: string;
    on_limit: string | null;
  }>) {
    const when = parseJson<RoutingRule["when"]>(row.when_json);
    const use = parseJson<RoutingRule["use"]>(row.use_json);
    if (!when || !use) {
      continue;
    }
    rules.push({
      id: row.id,
      enabled: row.enabled !== 0,
      when,
      role: row.role ?? undefined,
      use,
      ...(isRoutingOnLimit(row.on_limit) ? { onLimit: row.on_limit } : {}),
    });
  }
  const defaultUse = readSetting<RoutingListRef>(s, "default");
  // Read through the check: a renamed or removed entry rewrites the default without this setting.
  const defaultFromOffer = defaultStillFromOffer(
    { lists, default: defaultUse },
    readSetting<string>(s, "defaultFromOffer"),
  );
  const agentNamed = readSetting<Record<string, string[]>>(s, AGENT_NAMED_SETTING);
  return {
    lists,
    rules,
    default: defaultUse,
    providerOrder: readSetting<string[]>(s, "providerOrder"),
    autoNote: readSetting<string>(s, "autoNote"),
    ...(defaultFromOffer ? { defaultFromOffer } : {}),
    ...(agentNamed ? { agentNamed } : {}),
    migratedFrom: readSetting<string>(s, "migratedFrom"),
  };
}

/** `offered` while the default's first entry is still that model, whatever account or level the entry carries. */
export function defaultStillFromOffer(table: ModelRoutingConfig, offered: string | undefined): string | undefined {
  const use = table.default;
  const models = !use
    ? undefined
    : "list" in use
      ? table.lists?.[use.list]?.models
      : "models" in use && !("auto" in use)
        ? use.models
        : undefined;
  const first = models?.[0] ? splitTrailingAuthProfile(splitTrailingThinkingLevel(models[0]).ref).model : undefined;
  return offered && first === offered ? offered : undefined;
}

function readSetting<T>(s: StoreState, key: string): T | undefined {
  const row = stmt(s, `SELECT value_json FROM routing_settings WHERE key = ?`).get(key) as
    | { value_json: string }
    | undefined;
  return parseJson<T>(row?.value_json);
}

/**
 * Replace the whole routing table atomically (rules + lists + default).
 * Callers validate with ModelRoutingSchema BEFORE calling. Throws on store
 * failure -- writes must never silently no-op.
 */
export function writeRoutingTable(table: ModelRoutingConfig): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  const tx = s.db;
  tx.exec("BEGIN");
  try {
    tx.exec(`DELETE FROM routing_lists; DELETE FROM routing_rules;`);
    const insertList = tx.prepare(
      `INSERT INTO routing_lists (id, label, models_json, position, on_limit) VALUES (?, ?, ?, ?, ?)`,
    );
    let listPos = 0;
    for (const [id, list] of Object.entries(table.lists ?? {})) {
      insertList.run(id, list.label ?? null, JSON.stringify(list.models), listPos++, list.onLimit ?? null);
    }
    const insertRule = tx.prepare(
      `INSERT INTO routing_rules (id, position, enabled, when_json, role, use_json, on_limit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    let rulePos = 0;
    for (const rule of table.rules ?? []) {
      insertRule.run(
        rule.id,
        rulePos++,
        rule.enabled === false ? 0 : 1,
        JSON.stringify(rule.when),
        rule.role ?? null,
        JSON.stringify(rule.use),
        rule.onLimit ?? null,
      );
    }
    writeSetting(s, "default", table.default);
    writeSetting(s, "providerOrder", table.providerOrder);
    writeSetting(s, "autoNote", table.autoNote);
    writeSetting(s, "defaultFromOffer", defaultStillFromOffer(table, table.defaultFromOffer));
    writeSetting(s, AGENT_NAMED_SETTING, table.agentNamed);
    writeSetting(s, "migratedFrom", table.migratedFrom);
    tx.exec("COMMIT");
  } catch (err) {
    tx.exec("ROLLBACK");
    throw err;
  }
  bump(s);
}

function writeSetting(s: StoreState, key: string, value: unknown): void {
  if (value === undefined) {
    s.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(key);
    return;
  }
  s.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(key, JSON.stringify(value));
}

/**
 * Delete rules whose predicates reference a removed entity. Called from
 * deletion paths (agent delete, flow unregister) and the boot sweep so stale
 * rows never accumulate.
 */
export function pruneRoutingReferences(params: {
  referenceKind: "agent" | "flow" | "job";
  referenceId: string;
}): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const target = params.referenceId.trim().toLowerCase();
  const removed: string[] = [];
  const rows = s.db.prepare(`SELECT id, when_json FROM routing_rules`).all() as Array<{
    id: string;
    when_json: string;
  }>;
  for (const row of rows) {
    const when = parseJson<RoutingRule["when"]>(row.when_json) ?? [];
    const references = when.some(
      (pred) =>
        pred.provider === params.referenceKind &&
        (Array.isArray(pred.value) ? pred.value : [pred.value]).some((v) => (v ?? "").trim().toLowerCase() === target),
    );
    if (references) {
      removed.push(row.id);
    }
  }
  if (removed.length === 0) {
    return removed;
  }
  const del = s.db.prepare(`DELETE FROM routing_rules WHERE id = ?`);
  for (const id of removed) {
    del.run(id);
    emitRouteEvent({
      type: "route.rule_pruned",
      ruleId: id,
      referenceKind: params.referenceKind,
      referenceId: params.referenceId,
    });
  }
  bump(s);
  return removed;
}

/**
 * Pass every chain in the routing TABLE through `rewrite`: named lists, inline
 * rule chains and the default. `rewrite` returns the new chain, or undefined
 * for a chain it leaves alone; role and list references carry no models and
 * are never touched. Per-chat routes and activations are deliberately not
 * walked here: they are one row per chat, so they are repaired by point write
 * when a turn reads them (compareAndSwapSessionRoute), never by a scan.
 *
 * Atomic: the read and every write happen inside one `BEGIN IMMEDIATE` on the
 * write slot, so a second trigger, in this process or another, waits for the
 * first and then finds nothing left to change. Returns how many chains
 * changed, or 0 when the store is unavailable.
 */
export async function rewriteStoredModelChains(
  rewrite: (models: readonly string[]) => string[] | undefined,
): Promise<number> {
  const s = open();
  if (!s) {
    return 0;
  }
  const changed = await runRoutingDbWrite((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      let count = 0;
      for (const row of db.prepare(`SELECT id, models_json FROM routing_lists`).all() as Array<{
        id: string;
        models_json: string;
      }>) {
        const models = parseJson<string[]>(row.models_json);
        const next = Array.isArray(models) ? rewrite(models) : undefined;
        if (next) {
          db.prepare(`UPDATE routing_lists SET models_json = ? WHERE id = ?`).run(JSON.stringify(next), row.id);
          count += 1;
        }
      }
      for (const row of db.prepare(`SELECT id, use_json FROM routing_rules`).all() as Array<{
        id: string;
        use_json: string;
      }>) {
        const next = rewriteListRef(row.use_json, rewrite);
        if (next) {
          db.prepare(`UPDATE routing_rules SET use_json = ? WHERE id = ?`).run(next, row.id);
          count += 1;
        }
      }
      const defaultRow = db.prepare(`SELECT value_json FROM routing_settings WHERE key = 'default'`).get() as
        | { value_json: string }
        | undefined;
      const nextDefault = defaultRow ? rewriteListRef(defaultRow.value_json, rewrite) : undefined;
      if (nextDefault) {
        db.prepare(`UPDATE routing_settings SET value_json = ? WHERE key = 'default'`).run(nextDefault);
        count += 1;
      }
      rewriteAgentNamed(db, rewrite);
      db.exec("COMMIT");
      return count;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  if (changed) {
    bump(s);
    emitRouteEvent({ type: "route.table_updated" });
  }
  return changed ?? 0;
}

/** The record of which entries an agent wrote follows them when a pass renames their models. */
function rewriteAgentNamed(db: DatabaseSync, rewrite: (models: readonly string[]) => string[] | undefined): void {
  const row = db.prepare(`SELECT value_json FROM routing_settings WHERE key = ?`).get(AGENT_NAMED_SETTING) as
    | { value_json: string }
    | undefined;
  const stored = parseJson<Record<string, string[]>>(row?.value_json);
  if (!stored) {
    return;
  }
  const next = Object.fromEntries(Object.entries(stored).map(([place, refs]) => [place, rewrite(refs) ?? refs]));
  db.prepare(`UPDATE routing_settings SET value_json = ? WHERE key = ?`).run(JSON.stringify(next), AGENT_NAMED_SETTING);
}

/** One chain entry a one-time sweep removed: where it was (`default`, `rule:<id>`, `list:<id>`) and the entry. */
export type StoredChainEntryRemoval = { where: string; entry: string };

/** The old sides of the migration redirects. */
export type RedirectSources = { modelRefs: readonly string[]; profiles: readonly string[] };

/** What the routing store says of accounts and models, read in the sweep's own transaction. */
export type StoredChainSweepFacts = {
  redirects: RedirectSources;
  /** The profile ids in `removed_accounts`. */
  removedAccounts: ReadonlySet<string>;
  /** The named lists that chats' own routes and activations point at. */
  listsUsedByChats: ReadonlySet<string>;
};

export type StoredChain = {
  models: readonly string[];
  /** The entries are the models an Auto pick is limited to. */
  auto?: boolean;
  /** A named list that a chat's own route or an activation points at. */
  usedByChat?: boolean;
};

export type StoredChainSweepResult =
  | { status: "already_done" }
  | { status: "done"; removals: StoredChainEntryRemoval[] };

/**
 * A one-time sweep of chain entries (`routing_lists`, `routing_rules`, the `default` setting), behind a
 * `routing_settings` marker. In one `BEGIN IMMEDIATE`: a marker already there ends it with nothing changed;
 * otherwise `positions` names the entries of each chain to remove, `onPlan` hears the whole plan before any write, the
 * entries go, and the marker is written by the same commit, so the rows and the marker never disagree.
 * Null when the store is unavailable. Throws what the transaction threw (rolled back).
 */
export async function sweepStoredChainEntriesOnce(params: {
  markerKey: string;
  positions: (chain: StoredChain, facts: StoredChainSweepFacts) => ReadonlySet<number>;
  onPlan: (removals: readonly StoredChainEntryRemoval[]) => void;
  marker: (removals: readonly StoredChainEntryRemoval[]) => unknown;
}): Promise<StoredChainSweepResult | null> {
  const s = open();
  if (!s) {
    return null;
  }
  const result = await runRoutingDbWrite((db): StoredChainSweepResult => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const marked = db.prepare(`SELECT 1 FROM routing_settings WHERE key = ?`).get(params.markerKey);
      if (marked) {
        db.exec("ROLLBACK");
        return { status: "already_done" };
      }
      const facts = readStoredChainSweepFacts(db);
      const removals: StoredChainEntryRemoval[] = [];
      const updates: Array<() => void> = [];
      const plan = (where: string, chain: StoredChain): string[] | undefined => {
        const { models } = chain;
        const positions = params.positions(chain, facts);
        removals.push(...models.filter((_, index) => positions.has(index)).map((entry) => ({ where, entry })));
        return positions.size > 0 ? models.filter((_, index) => !positions.has(index)) : undefined;
      };
      const planListRef = (where: string, raw: string): string | undefined => {
        const use = parseJson<RoutingListRef>(raw);
        const auto = typeof use === "object" && use !== null && "auto" in use;
        return rewriteListRef(raw, (models) => plan(where, { models, auto }));
      };
      for (const row of db.prepare(`SELECT id, models_json FROM routing_lists`).all() as Array<{
        id: string;
        models_json: string;
      }>) {
        const models = parseJson<string[]>(row.models_json);
        const next = Array.isArray(models)
          ? plan(`list:${row.id}`, { models, usedByChat: facts.listsUsedByChats.has(row.id) })
          : undefined;
        if (next) {
          updates.push(() =>
            db.prepare(`UPDATE routing_lists SET models_json = ? WHERE id = ?`).run(JSON.stringify(next), row.id),
          );
        }
      }
      for (const row of db.prepare(`SELECT id, use_json FROM routing_rules`).all() as Array<{
        id: string;
        use_json: string;
      }>) {
        const next = planListRef(`rule:${row.id}`, row.use_json);
        if (next) {
          updates.push(() => db.prepare(`UPDATE routing_rules SET use_json = ? WHERE id = ?`).run(next, row.id));
        }
      }
      const defaultRow = db.prepare(`SELECT value_json FROM routing_settings WHERE key = 'default'`).get() as
        | { value_json: string }
        | undefined;
      const nextDefault = defaultRow ? planListRef("default", defaultRow.value_json) : undefined;
      if (nextDefault) {
        updates.push(() =>
          db.prepare(`UPDATE routing_settings SET value_json = ? WHERE key = 'default'`).run(nextDefault),
        );
      }
      params.onPlan(removals);
      for (const update of updates) {
        update();
      }
      db.prepare(`INSERT INTO routing_settings (key, value_json) VALUES (?, ?)`).run(
        params.markerKey,
        JSON.stringify(params.marker(removals)),
      );
      db.exec("COMMIT");
      return { status: "done", removals };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  if (result?.status === "done") {
    bump(s);
    if (result.removals.length > 0) {
      emitRouteEvent({ type: "route.table_updated" });
    }
  }
  return result;
}

function readStoredChainSweepFacts(db: DatabaseSync): StoredChainSweepFacts {
  const column = (sql: string): string[] =>
    (db.prepare(sql).all() as Array<{ id: string }>).map((row) => row.id.trim()).filter(Boolean);
  return {
    redirects: {
      modelRefs: column(`SELECT old_model_ref AS id FROM migrated_model_refs`),
      profiles: column(`SELECT old_profile_id AS id FROM migrated_profiles`),
    },
    removedAccounts: new Set(column(`SELECT profile_id AS id FROM removed_accounts`)),
    listsUsedByChats: new Set(
      column(`SELECT use_json AS id FROM routing_sessions UNION SELECT use_json FROM routing_activations`).flatMap(
        (raw) => {
          const use = parseJson<RoutingListRef>(raw);
          return typeof use === "object" && use !== null && "list" in use ? [use.list] : [];
        },
      ),
    ),
  };
}

function rewriteListRef(raw: string, rewrite: (models: readonly string[]) => string[] | undefined): string | undefined {
  const use = parseJson<RoutingListRef>(raw);
  if (!use || !("models" in use) || !Array.isArray(use.models)) {
    return undefined;
  }
  const models = rewrite(use.models);
  if (!models) {
    return undefined;
  }
  // An Auto pick with no models chooses among all of them, so one limited to models that are all gone ends as an empty
  // chain, not as Auto.
  return JSON.stringify("auto" in use && models.length === 0 ? { models } : { ...use, models });
}

/**
 * Point-replace one chat's route, but only while the row still holds exactly
 * `expected`. A single conditional UPDATE, so a route the operator changed
 * between the read and this write is never overwritten. Resolves true when the
 * row was replaced.
 */
export async function compareAndSwapSessionRoute(
  sessionKey: string,
  expected: RoutingListRef,
  next: RoutingListRef,
): Promise<boolean> {
  const s = open();
  if (!s) {
    return false;
  }
  const expectedJson = JSON.stringify(expected);
  const replaced = await runRoutingDbWrite((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare(`SELECT use_json FROM routing_sessions WHERE session_key = ?`).get(sessionKey) as
        | { use_json: string }
        | undefined;
      // Compare parsed, not raw: the same route written by another writer may
      // differ only in formatting. Who chose it is kept across the repair.
      const stored = row ? parseJson<StoredSessionRoute>(row.use_json) : undefined;
      const { setBy, ...storedUse } = stored ?? {};
      const current = row ? JSON.stringify(stored ? storedUse : null) : undefined;
      if (current !== expectedJson) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare(`UPDATE routing_sessions SET use_json = ?, updated_at = ? WHERE session_key = ?`).run(
        JSON.stringify(setBy ? { ...next, setBy } : next),
        Date.now(),
        sessionKey,
      );
      db.exec("COMMIT");
      return true;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  if (replaced) {
    bump(s);
  }
  return replaced === true;
}

// ── Per-chat routes ─────────────────────────────────────────────────────────

/**
 * Who chose a chat's own route, kept beside it (canon/agent-model-choice.ts):
 * the operator set it (`operator`), confirmed an agent's on a card
 * (`confirmed`), or an agent set it from an instruction the operator wrote
 * that names its models (`told`). The router honours such a route's first row
 * as it honours a pin. A route with none (an agent's, or one an older build
 * stored) is asked of the rule like any chain.
 */
export const SESSION_ROUTE_SET_BY = ["operator", "confirmed", "told"] as const;
export type SessionRouteSetBy = (typeof SESSION_ROUTE_SET_BY)[number];

type StoredSessionRoute = RoutingListRef & { setBy?: SessionRouteSetBy };

/** Point lookup on the hot path: one cached prepared SELECT by session key. */
export function getSessionRoute(sessionKey: string | undefined): RoutingListRef | undefined {
  const entry = getSessionRouteEntry(sessionKey);
  return entry?.use;
}

/** A chat's own route and who chose it (`setBy`, absent when an agent did or an older build stored it). */
export function getSessionRouteEntry(
  sessionKey: string | undefined,
): { use: RoutingListRef; setBy?: SessionRouteSetBy } | undefined {
  if (!sessionKey) {
    return undefined;
  }
  const s = open();
  if (!s) {
    return undefined;
  }
  const row = stmt(s, `SELECT use_json FROM routing_sessions WHERE session_key = ?`).get(sessionKey) as
    | { use_json: string }
    | undefined;
  const stored = parseJson<StoredSessionRoute>(row?.use_json);
  if (!stored) {
    return undefined;
  }
  const { setBy, ...use } = stored;
  return {
    use: use as RoutingListRef,
    ...((SESSION_ROUTE_SET_BY as readonly unknown[]).includes(setBy) ? { setBy } : {}),
  };
}

export async function setSessionRoute(
  sessionKey: string,
  use: RoutingListRef | null,
  /** Who chose it; left out for an agent's route, which the router asks of the rule. */
  setBy?: SessionRouteSetBy,
): Promise<void> {
  // ONE export, not a sync/async pair. A twin would move the seam every
  // double of this module names, which is what four gateway tests found the
  // hard way when the external-user stamp grew one: the callers import the
  // other name and the double intercepts nothing. `maintainRoutingStore`
  // keeps its twin because `router.ts` still calls it synchronously at boot;
  // this one has no such caller.
  //
  // The refusal is raised HERE rather than left to `runRoutingDbWrite`, which
  // resolves null on an unavailable store to match `open()`'s fail-open
  // contract. `routing.session.set` answers this throw as UNAVAILABLE, and a
  // null would have turned that refusal into a silent `{ ok: true }`.
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => {
      if (use === null) {
        s.db.prepare(`DELETE FROM routing_sessions WHERE session_key = ?`).run(sessionKey);
      } else {
        s.db
          .prepare(
            `INSERT INTO routing_sessions (session_key, use_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(session_key) DO UPDATE SET use_json = excluded.use_json, updated_at = excluded.updated_at`,
          )
          .run(sessionKey, JSON.stringify(setBy ? { ...use, setBy } : use), Date.now());
      }
    },
  });
  bump(s);
}

/** Remove all rows for a deleted/reset chat. Wired into session deletion. */
export async function deleteSessionRoutingRows(sessionKey: string): Promise<void> {
  // Two deletes by predicate, each idempotent, so each is its own slot call
  // and a retried attempt is the same operation. Fail-open like its original:
  // an unavailable store is nothing to clean up, not an error.
  const s = open();
  if (!s) {
    return;
  }
  await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => s.db.prepare(`DELETE FROM routing_sessions WHERE session_key = ?`).run(sessionKey),
  });
  await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => s.db.prepare(`DELETE FROM routing_activations WHERE session_key = ?`).run(sessionKey),
  });
  bump(s);
}

/** Drop per-chat rows whose session no longer exists (boot + periodic maintenance). */
export function sweepSessionRoutingRows(liveSessionKeys: ReadonlySet<string>): number {
  const s = open();
  if (!s) {
    return 0;
  }
  const removed = sweepSessionRoutingRowsInternal(s, liveSessionKeys);
  if (removed > 0) {
    bump(s);
  }
  return removed;
}

function sweepSessionRoutingRowsInternal(s: StoreState, liveSessionKeys: ReadonlySet<string>): number {
  let removed = 0;
  for (const table of ["routing_sessions", "routing_activations"] as const) {
    const rows = stmt(s, `SELECT session_key FROM ${table}`).all() as Array<{
      session_key: string;
    }>;
    const del = stmt(s, `DELETE FROM ${table} WHERE session_key = ?`);
    for (const row of rows) {
      if (!liveSessionKeys.has(row.session_key)) {
        del.run(row.session_key);
        removed += 1;
      }
    }
  }
  return removed;
}

// ── Scoped activations (voice etc.) ─────────────────────────────────────────

/** Safety net if the releasing event is lost; owners should release explicitly. */
const DEFAULT_ACTIVATION_TTL_MS = 4 * 60 * 60 * 1000;

export function activateRoute(params: {
  sessionKey: string;
  use: RoutingListRef;
  owner: string;
  role?: string;
  ttlMs?: number;
  reason?: string;
}): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  const previous = s.db.prepare(`SELECT owner FROM routing_activations WHERE session_key = ?`).get(params.sessionKey) as
    | { owner: string }
    | undefined;
  if (previous && previous.owner !== params.owner) {
    emitRouteEvent({
      type: "route.deactivated",
      sessionId: params.sessionKey,
      owner: previous.owner,
      reason: "replaced",
    });
  }
  s.db
    .prepare(
      `INSERT INTO routing_activations (session_key, use_json, owner, role, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_key) DO UPDATE SET
         use_json = excluded.use_json, owner = excluded.owner,
         role = excluded.role, expires_at = excluded.expires_at`,
    )
    .run(
      params.sessionKey,
      JSON.stringify(params.use),
      params.owner,
      params.role ?? null,
      Date.now() + (params.ttlMs ?? DEFAULT_ACTIVATION_TTL_MS),
    );
  bump(s);
  emitRouteEvent({
    type: "route.activated",
    sessionId: params.sessionKey,
    owner: params.owner,
    reason: params.reason,
  });
}

export function deactivateRoute(params: { sessionKey: string; owner?: string }): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const current = s.db.prepare(`SELECT owner FROM routing_activations WHERE session_key = ?`).get(params.sessionKey) as
    | { owner: string }
    | undefined;
  if (!current || (params.owner && current.owner !== params.owner)) {
    return false;
  }
  s.db.prepare(`DELETE FROM routing_activations WHERE session_key = ?`).run(params.sessionKey);
  bump(s);
  emitRouteEvent({
    type: "route.deactivated",
    sessionId: params.sessionKey,
    owner: current.owner,
    reason: "released",
  });
  return true;
}

export function getRouteActivation(
  sessionKey: string | undefined,
): { use: RoutingListRef; owner: string; role?: string } | undefined {
  if (!sessionKey) {
    return undefined;
  }
  const s = open();
  if (!s) {
    return undefined;
  }
  const row = stmt(s, `SELECT use_json, owner, role, expires_at FROM routing_activations WHERE session_key = ?`).get(
    sessionKey,
  ) as { use_json: string; owner: string; role: string | null; expires_at: number } | undefined;
  if (!row) {
    return undefined;
  }
  if (row.expires_at <= Date.now()) {
    s.db.prepare(`DELETE FROM routing_activations WHERE session_key = ?`).run(sessionKey);
    bump(s);
    emitRouteEvent({
      type: "route.deactivated",
      sessionId: sessionKey,
      owner: row.owner,
      reason: "expired",
    });
    return undefined;
  }
  const use = parseJson<RoutingListRef>(row.use_json);
  if (!use) {
    return undefined;
  }
  return { use, owner: row.owner, role: row.role ?? undefined };
}

// ── Unavailable-model flags ─────────────────────────────────────────────────

/**
 * Flag a model for skipping. Rows are keyed to the catalogue signature they
 * were written under; `purgeStaleUnavailable` drops rows from older
 * signatures, so any model/provider change re-tries the model automatically.
 */
export function flagModelUnavailable(row: RoutingUnavailableRow): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const existing = s.db.prepare(`SELECT model_key FROM routing_unavailable WHERE model_key = ?`).get(row.modelKey);
  if (existing) {
    // A second refusal restarts the day the recommendation waits before it asks again (`modelRefusedSince`).
    if (row.reason === "model_not_found") {
      s.db
        .prepare(`UPDATE routing_unavailable SET created_at = ? WHERE model_key = ? AND reason = 'model_not_found'`)
        .run(Date.now(), row.modelKey);
    }
    return false;
  }
  s.db
    .prepare(
      `INSERT INTO routing_unavailable (model_key, reason, catalog_signature, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(row.modelKey, row.reason, row.catalogSignature, Date.now());
  bump(s);
  return true;
}

/**
 * Clear the automatic "not in the catalogue" flags of these models, and only those: an operator's ignore and a
 * "model not found" from a provider stay. For the models a removed account's `@profile` entries alone named, which
 * compile once flagged as missing from the catalogue (Use in Arc, T-1206). Returns the keys cleared.
 */
export function clearCatalogueMissFlags(modelKeys: Iterable<string>): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const cleared: string[] = [];
  const del = s.db.prepare(`DELETE FROM routing_unavailable WHERE model_key = ? AND reason = 'not_in_catalog'`);
  for (const key of new Set(modelKeys)) {
    if (Number(del.run(key).changes) > 0) {
      cleared.push(key);
    }
  }
  if (cleared.length > 0) {
    bump(s);
  }
  return cleared;
}

/**
 * Set or clear an operator-owned routing ignore. Unlike automatic availability
 * flags, an operator ignore survives catalogue changes until it is explicitly
 * removed. Setting it over an automatic flag promotes that row to operator
 * intent instead of leaving a short-lived quarantine in place.
 */
export function setModelIgnored(modelKey: string, ignored: boolean): boolean {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  if (!ignored) {
    const result = s.db.prepare(`DELETE FROM routing_unavailable WHERE model_key = ?`).run(modelKey);
    if (Number(result.changes ?? 0) === 0) {
      return false;
    }
    bump(s);
    return true;
  }

  const existing = s.db.prepare(`SELECT reason FROM routing_unavailable WHERE model_key = ?`).get(modelKey) as
    | { reason: RoutingUnavailableRow["reason"] }
    | undefined;
  if (existing?.reason === "operator_ignored") {
    return false;
  }
  s.db
    .prepare(
      `INSERT INTO routing_unavailable (model_key, reason, catalog_signature, created_at)
       VALUES (?, 'operator_ignored', '', ?)
       ON CONFLICT(model_key) DO UPDATE SET
         reason = excluded.reason,
         catalog_signature = excluded.catalog_signature,
         created_at = excluded.created_at`,
    )
    .run(modelKey, Date.now());
  bump(s);
  return true;
}

// ── A model's switch, and a kind's order ────────────────────────────────────

/**
 * A model's own switch for one kind (canon/model-routability.ts): "always" is
 * the operator allowing it, "never" is blocking it, "off" is turning it off for
 * the kind (it serves nothing there, picked or not), null takes the switch away
 * so the model follows its account again. One switch per model and kind, kept
 * apart from the kind's order (`writeKindOrder`): a drag writes the order and
 * never a switch. Turning a model off keeps the switch it had beside the off
 * (`readSwitchesBeforeOff`), so Turn back on can put exactly that back; any
 * other switch clears it. Returns whether anything changed. Throws when the
 * store is unavailable: a write must never silently do nothing.
 */
export function setModelSwitch(kind: RoutingKind, rowKey: string, modelSwitch: ModelSwitch | null): boolean {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  const existing = s.db
    .prepare(`SELECT model_switch FROM routing_model_switches WHERE kind = ? AND row_key = ?`)
    .get(kind, rowKey) as { model_switch: string } | undefined;
  if ((existing?.model_switch ?? null) === modelSwitch) {
    return false;
  }
  if (modelSwitch === null) {
    s.db.prepare(`DELETE FROM routing_model_switches WHERE kind = ? AND row_key = ?`).run(kind, rowKey);
  } else {
    const before = existing?.model_switch;
    const offFrom = modelSwitch === "off" && (before === "always" || before === "never") ? before : null;
    s.db
      .prepare(
        `INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at, off_from) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(kind, row_key) DO UPDATE SET model_switch = excluded.model_switch, created_at = excluded.created_at,
           off_from = excluded.off_from`,
      )
      .run(kind, rowKey, modelSwitch, Date.now(), offFrom);
  }
  bump(s);
  return true;
}

/**
 * The switch each model turned off for a kind had when it was turned off, by
 * row key: "always" or "never". A model turned off with no switch, or turned
 * off by a build before this was kept, has none here, and Turn back on leaves it
 * following its account. Empty when the store cannot be read.
 */
export function readSwitchesBeforeOff(kind: RoutingKind): Record<string, Exclude<ModelSwitch, "off">> {
  const s = open();
  if (!s) {
    return {};
  }
  const rows = stmt(
    s,
    `SELECT row_key, off_from FROM routing_model_switches WHERE kind = ? AND model_switch = 'off' AND off_from IS NOT NULL`,
  ).all(kind) as Array<{ row_key: string; off_from: string }>;
  const before: Record<string, Exclude<ModelSwitch, "off">> = {};
  for (const row of rows) {
    if (row.off_from === "always" || row.off_from === "never") {
      before[row.row_key] = row.off_from;
    }
  }
  return before;
}

/**
 * The switches the operator set for a kind: the keys allowed, blocked and
 * turned off, oldest first. Empty when the store cannot be read. A value this
 * build does not know is read as no switch, as an older build reads "off".
 */
export function readModelSwitches(kind: RoutingKind): { allowed: string[]; blocked: string[]; off: string[] } {
  const s = open();
  if (!s) {
    return { allowed: [], blocked: [], off: [] };
  }
  const rows = stmt(
    s,
    `SELECT row_key, model_switch FROM routing_model_switches WHERE kind = ? ORDER BY created_at, rowid`,
  ).all(kind) as Array<{ row_key: string; model_switch: string }>;
  return {
    allowed: rows.filter((row) => row.model_switch === "always").map((row) => row.row_key),
    blocked: rows.filter((row) => row.model_switch === "never").map((row) => row.row_key),
    off: rows.filter((row) => row.model_switch === "off").map((row) => row.row_key),
  };
}

/** The models the operator allowed for a kind, as the kind's row keys. */
export function readAllowedModelKeys(kind: RoutingKind = "chat"): Set<string> {
  return new Set(readModelSwitches(kind).allowed);
}

function rowKeyMatchesRemovedProviders(rowKey: string, removedProviders: ReadonlySet<string>): boolean {
  const trimmed = rowKey.trim();
  if (!trimmed) {
    return false;
  }
  const slash = trimmed.indexOf("/");
  const provider = slash > 0 ? trimmed.slice(0, slash) : trimmed;
  return removedProviders.has(normalizeProviderId(provider));
}

/**
 * Remove per-model switch and kind-order rows belonging to a deleted provider
 * (T-1207-provider-delete-leaves-model-rows, T-1209). Called only after an
 * explicit operator removal of a provider or its last account; never by a
 * router sync or boot pass. Returns how many rows were deleted from each table.
 */
export async function deleteProviderModelRows(
  providerIds: Iterable<string>,
  options?: { preserveModelSwitchesFor?: ReadonlySet<string> },
): Promise<{ switchesDeleted: number; kindOrderDeleted: number }> {
  const removed = new Set(
    [...providerIds]
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => normalizeProviderId(id)),
  );
  if (removed.size === 0) {
    return { switchesDeleted: 0, kindOrderDeleted: 0 };
  }
  const switchProviders = new Set([...removed].filter((id) => !options?.preserveModelSwitchesFor?.has(id)));
  const s = open();
  if (!s) {
    return { switchesDeleted: 0, kindOrderDeleted: 0 };
  }
  const counts = await runRoutingDbWrite((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      let switchesDeleted = 0;
      if (switchProviders.size > 0) {
        const delSwitch = db.prepare(`DELETE FROM routing_model_switches WHERE kind = ? AND row_key = ?`);
        for (const row of db.prepare(`SELECT kind, row_key FROM routing_model_switches`).all() as Array<{
          kind: string;
          row_key: string;
        }>) {
          if (rowKeyMatchesRemovedProviders(row.row_key, switchProviders)) {
            switchesDeleted += Number(delSwitch.run(row.kind, row.row_key).changes ?? 0);
          }
        }
      }
      let kindOrderDeleted = 0;
      const delOrder = db.prepare(`DELETE FROM routing_kind_order WHERE kind = ? AND row_key = ?`);
      for (const row of db.prepare(`SELECT kind, row_key FROM routing_kind_order`).all() as Array<{
        kind: string;
        row_key: string;
      }>) {
        if (rowKeyMatchesRemovedProviders(row.row_key, removed)) {
          kindOrderDeleted += Number(delOrder.run(row.kind, row.row_key).changes ?? 0);
        }
      }
      db.exec("COMMIT");
      return { switchesDeleted, kindOrderDeleted };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  const result = counts ?? { switchesDeleted: 0, kindOrderDeleted: 0 };
  if (result.switchesDeleted > 0 || result.kindOrderDeleted > 0) {
    bump(s);
    emitRouteEvent({ type: "route.table_updated" });
  }
  return result;
}

/**
 * Block a model for chat, or take the block away (the Agent Models page's and
 * `routing.model.setNotRoutable`'s old write): the chat kind's "never" switch.
 * Taking a block away leaves an "always" alone. Returns whether it changed.
 */
export function setModelNotRoutable(modelKey: string, notRoutable: boolean): boolean {
  if (notRoutable) {
    return setModelSwitch("chat", modelKey, "never");
  }
  return readModelSwitches("chat").blocked.includes(modelKey) ? setModelSwitch("chat", modelKey, null) : false;
}

/** The routing setting that holds the switch "Agents can ask to use models outside routing". */
const AGENTS_MAY_ASK_SETTING = "agentsMayAskOutsideRouting";

/**
 * The switch "Agents can ask to use models outside routing"
 * (canon/agent-model-choice.ts): off unless the operator turned it on. A store
 * that cannot be read answers off, so trouble in the store never lets an agent
 * choose a model that bills by itself.
 */
export function readAgentsMayAskOutsideRouting(): boolean {
  try {
    const s = open();
    if (!s) {
      return AGENTS_MAY_ASK_OUTSIDE_ROUTING_DEFAULT;
    }
    return readSetting<boolean>(s, AGENTS_MAY_ASK_SETTING) === true;
  } catch {
    return AGENTS_MAY_ASK_OUTSIDE_ROUTING_DEFAULT;
  }
}

/** Set the switch. Who may turn it on is the caller's question (the RPC asks it). Returns whether it changed. */
export function setAgentsMayAskOutsideRouting(on: boolean): boolean {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  if (readAgentsMayAskOutsideRouting() === on) {
    return false;
  }
  writeSetting(s, AGENTS_MAY_ASK_SETTING, on ? true : undefined);
  bump(s);
  return true;
}

/** Which entries naming an account an agent wrote (`agent-named-entries.ts`). */
const AGENT_NAMED_SETTING = "agentNamed";

const HARNESS_POOL_SETTING_PREFIX = "harnessPool:";
const HARNESS_POOLS_SEEDED_SETTING = "harnessPoolsSeededAt";

export type HarnessPoolValueReadResult =
  | { status: "present"; value: unknown }
  | { status: "absent" }
  | { status: "unavailable"; error?: string }
  | { status: "malformed"; error?: string };

/**
 * Strict read of a coding harness's stored pool/binding setting (`harnessPool:<name>`):
 * distinguishes an absent row (`"absent"`, store opened cleanly and row not found) from
 * a store open/read failure (`"unavailable"`) or corrupt JSON (`"malformed"`), so
 * payer-fenced callers fail closed instead of falling back to legacy family-plan defaults.
 */
export function readHarnessPoolValueStrict(harness: string): HarnessPoolValueReadResult {
  let s: StoreState | null;
  try {
    s = open();
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
  if (!s) {
    return { status: "unavailable" };
  }
  let row: { value_json: string } | undefined;
  try {
    row = stmt(s, `SELECT value_json FROM routing_settings WHERE key = ?`).get(
      `${HARNESS_POOL_SETTING_PREFIX}${harness}`,
    ) as { value_json: string } | undefined;
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
  return harnessPoolValueOfRow(row);
}

function harnessPoolValueOfRow(row: { value_json: string } | undefined): HarnessPoolValueReadResult {
  if (!row) {
    return { status: "absent" };
  }
  try {
    return { status: "present", value: JSON.parse(row.value_json) as unknown };
  } catch {
    // Not the parser's own message: it quotes the stored text, and this one reaches logs and answers.
    return { status: "malformed", error: "stored harness settings are not valid JSON" };
  }
}

/**
 * A coding harness's own list of accounts, its pool, as stored: one routing setting per harness (`harnessPool:<name>`),
 * beside the harness's rule and in the same store, so a backup and a restore carry both, and the previous image, which
 * reads only the settings it names, never sees it. The value's shape is `gateway/harness-pool/list.ts`'s; this store
 * only keeps it. Undefined when the harness has none, or the store cannot be read.
 */
export function readHarnessPoolValue(harness: string): unknown {
  const result = readHarnessPoolValueStrict(harness);
  return result.status === "present" ? result.value : undefined;
}

/** Store a harness's list (undefined: its list goes, and its pool is its defaults again). Throws when the store cannot be written. */
export function writeHarnessPoolValue(harness: string, value: unknown): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  writeSetting(s, `${HARNESS_POOL_SETTING_PREFIX}${harness}`, value);
  bump(s);
}

/**
 * Store a harness's list only where it has no row at all, and say whether it was stored. Any row there stays as it is,
 * one that can't be read included: the database decides, not an earlier read. Throws when the store cannot be written.
 */
export function addHarnessPoolValue(harness: string, value: object): boolean {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  const { changes } = s.db
    .prepare(`INSERT INTO routing_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`)
    .run(`${HARNESS_POOL_SETTING_PREFIX}${harness}`, JSON.stringify(value));
  if (Number(changes) === 0) {
    return false;
  }
  bump(s);
  return true;
}

/** The copy of a harness's setting that was about to be replaced could not be written, so it was not replaced. */
export class HarnessPoolCopyError extends Error {
  constructor(cause: unknown) {
    super("the stored harness settings could not be copied", { cause });
    this.name = "HarnessPoolCopyError";
  }
}

function keepReplacedHarnessPoolValue(db: DatabaseSync, harness: string): void {
  try {
    // Copied by the database, so text that is damaged is kept exactly as it is.
    db.prepare(
      `INSERT INTO routing_settings (key, value_json) SELECT ?, value_json FROM routing_settings WHERE key = ?`,
    ).run(`${REPLACED_HARNESS_SETTINGS_PREFIX}${harness}:${Date.now()}`, `${HARNESS_POOL_SETTING_PREFIX}${harness}`);
  } catch (error) {
    throw new HarnessPoolCopyError(error);
  }
}

/**
 * Read a harness's stored setting and store what `decide` makes of it, under one write lock: what `decide` saw is what
 * is replaced, whatever another writer did just before. With no `value` in its answer nothing is written. `decide` only
 * reads, and its reads of this store are inside the same transaction. Returns its `result`, or null when the store is
 * unavailable; throws what the transaction threw (rolled back).
 *
 * What is replaced is kept first, byte for byte, in this store and in the same transaction, so there is never a
 * replacement without its copy: when the copy cannot be written, `HarnessPoolCopyError`, with nothing changed.
 */
export async function decideHarnessPoolValue<T extends object>(
  harness: string,
  decide: (stored: HarnessPoolValueReadResult) => { result: T; value?: object },
): Promise<T | null> {
  const s = open();
  if (!s) {
    return null;
  }
  const key = `${HARNESS_POOL_SETTING_PREFIX}${harness}`;
  const decided = await runRoutingDbWrite((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare(`SELECT value_json FROM routing_settings WHERE key = ?`).get(key) as
        | { value_json: string }
        | undefined;
      const decision = decide(harnessPoolValueOfRow(row));
      if (decision.value !== undefined) {
        if (row) {
          keepReplacedHarnessPoolValue(db, harness);
        }
        writeSetting(s, key, decision.value);
      }
      db.exec("COMMIT");
      return decision;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite ends the transaction itself on some failures (a full disk); the failure is what the caller needs.
      }
      throw err;
    }
  });
  if (decided?.value !== undefined) {
    bump(s);
  }
  return decided?.result ?? null;
}

/**
 * Removed accounts leave every harness's stored list: each `harnessPool:<name>` setting loses the entries in `accounts`
 * (by `profileId`) and `out` that name one of `profileIds`. Reads already skip ids the auth store no longer holds, but
 * an account signed in again under the same id (`anthropic:default`) would otherwise come back into every list that
 * stored it before, and a stale `out` would keep it from joining its own family's harness by itself. Only a record bound
 * to a pool (a non-empty `poolId`) is cleaned: its binding no longer depends on its lists. An unbound record is left
 * byte for byte as stored. Only the
 * settings that change are written, every other field kept as stored; an `out` left empty is dropped, the way
 * `writeHarnessPoolRecord` stores one. One `BEGIN IMMEDIATE`. Returns how many settings changed, or null when the store
 * is unavailable; throws what the transaction threw (rolled back).
 */
export async function removeProfilesFromHarnessPoolValues(profileIds: readonly string[]): Promise<number | null> {
  const removeSet = new Set(profileIds.map((id) => id.trim()).filter((id) => id.length > 0));
  if (removeSet.size === 0) {
    return 0;
  }
  const s = open();
  if (!s) {
    return null;
  }
  const changed = await runRoutingDbWrite((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      let count = 0;
      const rows = db
        .prepare(`SELECT key, value_json FROM routing_settings WHERE key LIKE ?`)
        .all(`${HARNESS_POOL_SETTING_PREFIX}%`) as Array<{ key: string; value_json: string }>;
      const update = db.prepare(`UPDATE routing_settings SET value_json = ? WHERE key = ?`);
      for (const row of rows) {
        let value: unknown;
        try {
          // Plain parse: the value is written back as stored, with no legacy-name revival.
          value = JSON.parse(row.value_json);
        } catch {
          continue;
        }
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          continue;
        }
        const record = value as Record<string, unknown>;
        if (typeof record.poolId !== "string" || record.poolId.trim().length === 0) {
          continue;
        }
        let touched = false;
        if (Array.isArray(record.accounts)) {
          const kept = record.accounts.filter((entry: unknown) => {
            const profileId =
              entry && typeof entry === "object" ? (entry as { profileId?: unknown }).profileId : undefined;
            return !(typeof profileId === "string" && removeSet.has(profileId.trim()));
          });
          if (kept.length !== record.accounts.length) {
            record.accounts = kept;
            touched = true;
          }
        }
        if (Array.isArray(record.out)) {
          const kept = record.out.filter((id: unknown) => !(typeof id === "string" && removeSet.has(id.trim())));
          if (kept.length !== record.out.length) {
            if (kept.length > 0) {
              record.out = kept;
            } else {
              delete record.out;
            }
            touched = true;
          }
        }
        if (touched) {
          update.run(JSON.stringify(record), row.key);
          count += 1;
        }
      }
      db.exec("COMMIT");
      return count;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  if (changed) {
    bump(s);
  }
  return changed;
}

/** When the harness pools were first given lists of their own (`gateway/harness-pool/seed.ts`); undefined until then. */
export function readHarnessPoolsSeededAt(): number | undefined {
  const s = open();
  const at = s ? readSetting<unknown>(s, HARNESS_POOLS_SEEDED_SETTING) : undefined;
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

export function markHarnessPoolsSeeded(at: number): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  writeSetting(s, HARNESS_POOLS_SEEDED_SETTING, at);
}

const MODEL_LIST_READS_SETTING_PREFIX = "modelListReads:";

/** When each account's own model list was last read for `model`, and whether it named it (`gateway/account-model-list.ts`). */
export type ModelListReads = Record<string, { at: number; lists: boolean }>;

export function readModelListReads(model: string): ModelListReads {
  const s = open();
  const stored = s ? readSetting<unknown>(s, `${MODEL_LIST_READS_SETTING_PREFIX}${model}`) : undefined;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(stored as Record<string, { at?: unknown; lists?: unknown } | null>).flatMap(([profileId, read]) =>
      typeof read?.at === "number" ? [[profileId, { at: read.at, lists: read.lists === true }]] : [],
    ),
  );
}

export function writeModelListReads(model: string, reads: ModelListReads): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  writeSetting(s, `${MODEL_LIST_READS_SETTING_PREFIX}${model}`, reads);
}

/** Whether a chat's own route names this list. Throws when the store cannot be read. */
export function isRoutingListOnAChat(listId: string): boolean {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  return (
    stmt(s, `SELECT 1 FROM routing_sessions WHERE json_extract(use_json, '$.list') = ? LIMIT 1`).get(listId) !==
    undefined
  );
}

/** The operator's blocked chat models, as `provider/model` keys. Empty when the store cannot be read. */
export function readNotRoutableModelKeys(): Set<string> {
  return new Set(readModelSwitches("chat").blocked);
}

/** Whether a kind's row key is `provider` itself or `provider/<model>`. */
function isKeyOfProvider(key: string, provider: string): boolean {
  const slash = key.indexOf("/");
  return (slash > 0 ? key.slice(0, slash) : key).toLowerCase() === provider.trim().toLowerCase();
}

/** The models of `provider` the operator turned off for a kind, as the kind's row keys. Empty when the store cannot be read. */
export function readTurnedOffModelsOfProvider(kind: RoutingKind, provider: string): string[] {
  return readModelSwitches(kind).off.filter((key) => isKeyOfProvider(key, provider));
}

/**
 * Switch off the models allowed one by one for a kind that run on a key of
 * `provider` (its own, and those of the coding plan or vendor that shares the
 * key): what switching a provider's last account off for the kind does ("the
 * last word"). `stillOn` is the account level's answer for one of the two: the
 * models of one with an account still on stay. Returns the keys it cleared.
 */
export function clearAllowedModelsOfProvider(
  kind: RoutingKind,
  provider: string,
  stillOn: (provider: string) => boolean = () => false,
): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const vendor = normalizeProviderIdForAuth(provider);
  const { allowed } = readModelSwitches(kind);
  const onKey = new Set(
    allowed.map((key) => key.split("/", 1)[0].toLowerCase()).filter((id) => normalizeProviderIdForAuth(id) === vendor),
  );
  const off = [...onKey].filter((id) => !stillOn(id));
  const cleared = allowed.filter((key) => off.some((id) => isKeyOfProvider(key, id)));
  for (const key of cleared) {
    s.db.prepare(`DELETE FROM routing_model_switches WHERE kind = ? AND row_key = ?`).run(kind, key);
  }
  if (cleared.length > 0) {
    bump(s);
  }
  return cleared;
}

/** The operator's order for a kind, as row keys. Empty is the kind's default order, and when the store cannot be read. */
export function readKindOrder(kind: string): string[] {
  const s = open();
  if (!s) {
    return [];
  }
  const rows = stmt(s, `SELECT row_key FROM routing_kind_order WHERE kind = ? ORDER BY position`).all(kind) as Array<{
    row_key: string;
  }>;
  return rows.map((row) => row.row_key);
}

/**
 * Replace a kind's order, in one transaction that takes the write lock first (so
 * a competing writer's wait is the safe writer's, not a blocked event loop).
 * Writes no switch. An empty order is the default order. Throws when the store
 * is unavailable.
 */
export async function writeKindOrder(kind: string, keys: readonly string[]): Promise<void> {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  const order = [...new Set(keys)];
  await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => {
      s.db.exec("BEGIN IMMEDIATE");
      try {
        s.db.prepare(`DELETE FROM routing_kind_order WHERE kind = ?`).run(kind);
        const insert = s.db.prepare(`INSERT INTO routing_kind_order (kind, row_key, position) VALUES (?, ?, ?)`);
        order.forEach((key, position) => insert.run(kind, key, position));
        s.db.exec("COMMIT");
      } catch (err) {
        s.db.exec("ROLLBACK");
        throw err;
      }
    },
  });
  bump(s);
}

// ── A kind's order with its switches ────────────────────────────────────────

/**
 * What the operator set for a kind, in the shape the kind resolver reads:
 * `routable` is the kind's ORDER (the rows the operator ordered, first to
 * last), `notRoutable` the models blocked, `allowed` the models allowed and
 * `off` the models turned off for the kind (each absent when none are). The
 * names are the older two lists': a caller that reads only `routable` and
 * `notRoutable` still gets the operator's order and blocks.
 */
export type KindListsValue = {
  routable: string[];
  notRoutable: string[];
  allowed?: string[];
  off?: string[];
  /** Of the keys turned off, the switch each had before ("always" or "never"); a key absent had none. */
  offFrom?: Record<string, Exclude<ModelSwitch, "off">>;
};

/**
 * What the operator set for a kind (routable model lists plan, phase 4; the
 * routing experience split the two lists into an order and the models'
 * switches; the meaning is agents/routing/kind-resolver.ts). A key is
 * `provider/model` for a model kind and a search provider's id for web search.
 * Nothing set is the kind's default order. Empty when the store cannot be read.
 */
export function readKindLists(kind: string): KindListsValue {
  if (!isRoutingKind(kind)) {
    return { routable: [], notRoutable: [] };
  }
  const { allowed, blocked, off } = readModelSwitches(kind);
  const offFrom = off.length > 0 ? readSwitchesBeforeOff(kind) : {};
  return {
    routable: readKindOrder(kind),
    notRoutable: blocked,
    ...(allowed.length > 0 ? { allowed } : {}),
    ...(off.length > 0 ? { off } : {}),
    ...(Object.keys(offFrom).length > 0 ? { offFrom } : {}),
  };
}

/**
 * Replace a kind's order and its blocked models in one call, the older writer
 * the seed, `/tts provider` and the previous page used: `routable` becomes the
 * order, `notRoutable` the blocked models (a key in both is in the order and not
 * blocked), and models allowed one by one are left as they are, as are models
 * turned off: only `setModelSwitch` and a reset turn one back on. It sets no
 * "always": a row put above the line by this call is allowed only by
 * `setModelSwitch`. Writing both lists empty clears the order and the blocks.
 * Throws when the store is unavailable.
 */
export async function writeKindLists(kind: string, lists: KindListsValue): Promise<void> {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  if (!isRoutingKind(kind)) {
    throw new Error(`${kind} is not a routing kind`);
  }
  const routable = [...new Set(lists.routable)];
  const notRoutable = [...new Set(lists.notRoutable)].filter((key) => !routable.includes(key));
  await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => {
      s.db.exec("BEGIN IMMEDIATE");
      try {
        s.db.prepare(`DELETE FROM routing_kind_order WHERE kind = ?`).run(kind);
        const insertOrder = s.db.prepare(`INSERT INTO routing_kind_order (kind, row_key, position) VALUES (?, ?, ?)`);
        routable.forEach((key, position) => insertOrder.run(kind, key, position));
        s.db.prepare(`DELETE FROM routing_model_switches WHERE kind = ? AND model_switch = 'never'`).run(kind);
        const now = Date.now();
        const insertBlock = s.db.prepare(
          `INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES (?, ?, 'never', ?)
           ON CONFLICT(kind, row_key) DO UPDATE SET model_switch = 'never', created_at = excluded.created_at
           WHERE model_switch <> 'off'`,
        );
        for (const key of notRoutable) {
          insertBlock.run(kind, key, now);
        }
        s.db.exec("COMMIT");
      } catch (err) {
        s.db.exec("ROLLBACK");
        throw err;
      }
    },
  });
  bump(s);
}

/** Return a kind to its default order: the order and every switch of the kind, turned-off models included, are cleared. */
export async function resetKindLists(kind: string): Promise<void> {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  await writeKindLists(kind, { routable: [], notRoutable: [] });
  s.db.prepare(`DELETE FROM routing_model_switches WHERE kind = ?`).run(kind);
  bump(s);
}

// ── What the 4.0.28 build kept, for the 4.0.29 upgrade ──────────────────────

/**
 * What the build before the routing experience kept in the routing store: each
 * kind's two lists (`routing_kind_rows`) and the chat models the operator kept
 * out (`routing_not_routable_models`). Nothing writes those tables now; the
 * upgrade (`migrations/2026-11-14-account-places-per-kind.ts`) reads them once,
 * and the previous image still reads them after a rollback.
 */
export function readLegacyKindData(): {
  kinds: Record<string, { routable: string[]; notRoutable: string[] }>;
  chatBlocked: string[];
} {
  const s = open();
  if (!s) {
    return { kinds: {}, chatBlocked: [] };
  }
  const rows = s.db
    .prepare(`SELECT kind, row_key, place FROM routing_kind_rows ORDER BY kind, position`)
    .all() as Array<{ kind: string; row_key: string; place: string }>;
  const kinds: Record<string, { routable: string[]; notRoutable: string[] }> = {};
  for (const row of rows) {
    const entry = (kinds[row.kind] ??= { routable: [], notRoutable: [] });
    (row.place === "routable" ? entry.routable : entry.notRoutable).push(row.row_key);
  }
  const blocked = s.db
    .prepare(`SELECT model_key FROM routing_not_routable_models ORDER BY created_at, rowid`)
    .all() as Array<{
    model_key: string;
  }>;
  return { kinds, chatBlocked: blocked.map((row) => row.model_key) };
}

/**
 * Write what the upgrade derived into the new tables, in one transaction that
 * takes the write lock first. Safe to run twice and never over the operator's
 * later changes: a switch is written only where the model has none, and a kind's
 * order only where it has none.
 */
export async function writeUpgradedKindData(data: {
  order: Record<string, readonly string[]>;
  switches: ReadonlyArray<{ kind: RoutingKind; rowKey: string; modelSwitch: ModelSwitch }>;
}): Promise<void> {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  await runSqliteWrite({
    db: s.db,
    busyTimeoutMs: ROUTING_DB_BUSY_TIMEOUT_MS,
    run: () => {
      s.db.exec("BEGIN IMMEDIATE");
      try {
        const hasOrder = s.db.prepare(`SELECT 1 FROM routing_kind_order WHERE kind = ? LIMIT 1`);
        const insertOrder = s.db.prepare(`INSERT INTO routing_kind_order (kind, row_key, position) VALUES (?, ?, ?)`);
        for (const [kind, keys] of Object.entries(data.order)) {
          if (!hasOrder.get(kind)) {
            [...new Set(keys)].forEach((key, position) => insertOrder.run(kind, key, position));
          }
        }
        const insertSwitch = s.db.prepare(
          `INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(kind, row_key) DO NOTHING`,
        );
        const now = Date.now();
        for (const entry of data.switches) {
          insertSwitch.run(entry.kind, entry.rowKey, entry.modelSwitch, now);
        }
        s.db.exec("COMMIT");
      } catch (err) {
        s.db.exec("ROLLBACK");
        throw err;
      }
    },
  });
  bump(s);
}

/** What the seed read into a kind's lists, and when: the value of the old setting it carried, so it is carried once. */
export function readKindSeed(kind: string): string | undefined {
  const s = open();
  return s ? readSetting<string>(s, `kindSeed:${kind}`) : undefined;
}

export function writeKindSeed(kind: string, value: string): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  writeSetting(s, `kindSeed:${kind}`, value);
}

/**
 * The operator said yes to an agent pinning a not-routable model (the approval
 * card, permission-requests kind `model-pin`). One pin may use it before
 * `expiresAt`; `redeemModelPinGrant` spends it. Kept in the store so a restart
 * does not lose an answer the operator already gave.
 */
export function grantModelPin(modelKey: string, expiresAt: number): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  s.db
    .prepare(
      `INSERT INTO routing_pin_grants (model_key, expires_at) VALUES (?, ?)
       ON CONFLICT(model_key) DO UPDATE SET expires_at = excluded.expires_at`,
    )
    .run(modelKey, expiresAt);
}

/** Whether a live grant is held for a model, without spending it. */
export function hasModelPinGrant(modelKey: string, now: number = Date.now()): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const row = stmt(s, `SELECT expires_at FROM routing_pin_grants WHERE model_key = ?`).get(modelKey) as
    | { expires_at: number }
    | undefined;
  return row !== undefined && row.expires_at > now;
}

/** Spend the grant for a model: true once per grant, and false when none is held or it has lapsed. */
export function redeemModelPinGrant(modelKey: string, now: number = Date.now()): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  const row = stmt(s, `SELECT expires_at FROM routing_pin_grants WHERE model_key = ?`).get(modelKey) as
    | { expires_at: number }
    | undefined;
  if (!row) {
    return false;
  }
  stmt(s, `DELETE FROM routing_pin_grants WHERE model_key = ?`).run(modelKey);
  return row.expires_at > now;
}

/** How long an operator's yes to starting one teammate on a cross-payer pool stays good. */
export const POOL_SPAWN_GRANT_TTL_MS = 30 * 60 * 1000;

export type PoolSpawnGrant = {
  projectId?: string;
  coversChildren: boolean;
  expiresAt: number;
};

/**
 * Canonical project scope for a spawn pool grant: Default Project (whether
 * passed as `undefined`, `""`, or `DEFAULT_PROJECT_ID`) maps to `""`, while any
 * named project keeps its own id so an approval for project A can never spend
 * on a teammate filed in project B or Default Project.
 */
function normalizeSpawnGrantProjectId(projectId?: string | null): string {
  const trimmed = projectId?.trim();
  return !trimmed || trimmed === DEFAULT_PROJECT_ID ? "" : trimmed;
}

/**
 * The operator said yes to starting one delegated teammate on a cross-payer
 * account pool (`pool-assign` card with `targetKind: "spawn"`). Scoped to the
 * requesting parent session, target pool, and card project, time-bounded, and
 * one-shot: the parent session's own pool is never modified, and
 * `redeemPoolSpawnGrant` spends the grant atomically when the new child session
 * is created.
 */
export function grantPoolSpawn(params: {
  parentSessionKey: string;
  poolId: string;
  projectId?: string | null;
  coversChildren: boolean;
  expiresAt: number;
}): void {
  const s = open();
  if (!s) {
    throw new Error("routing store unavailable");
  }
  const key = params.parentSessionKey.trim();
  const pool = params.poolId.trim().toLowerCase();
  const project = normalizeSpawnGrantProjectId(params.projectId);
  if (!key || !pool) {
    throw new Error("invalid pool spawn grant key");
  }
  s.db
    .prepare(
      `INSERT INTO routing_pool_spawn_grants (parent_session_key, pool_id, project_id, covers_children, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(parent_session_key, pool_id, project_id) DO UPDATE SET
         covers_children = excluded.covers_children,
         expires_at = excluded.expires_at`,
    )
    .run(key, pool, project, params.coversChildren ? 1 : 0, params.expiresAt);
}

/** Read a live cross-payer spawn grant for `(parentSessionKey, poolId, projectId)` without spending it. */
export function readPoolSpawnGrant(
  parentSessionKey: string,
  poolId: string,
  projectId?: string | null,
  now: number = Date.now(),
): PoolSpawnGrant | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const key = parentSessionKey.trim();
  const pool = poolId.trim().toLowerCase();
  const project = normalizeSpawnGrantProjectId(projectId);
  if (!key || !pool) {
    return undefined;
  }
  const row = stmt(
    s,
    `SELECT project_id, covers_children, expires_at FROM routing_pool_spawn_grants WHERE parent_session_key = ? AND pool_id = ? AND project_id = ?`,
  ).get(key, pool, project) as { project_id: string; covers_children: number; expires_at: number } | undefined;
  if (!row || row.expires_at <= now) {
    return undefined;
  }
  return {
    ...(row.project_id ? { projectId: row.project_id } : {}),
    coversChildren: row.covers_children !== 0,
    expiresAt: row.expires_at,
  };
}

/** Whether a live cross-payer spawn grant is held for `(parentSessionKey, poolId, projectId)`, without spending it. */
export function hasPoolSpawnGrant(
  parentSessionKey: string,
  poolId: string,
  projectId?: string | null,
  now: number = Date.now(),
): boolean {
  return readPoolSpawnGrant(parentSessionKey, poolId, projectId, now) !== undefined;
}

/**
 * Atomically spend the cross-payer spawn grant for `(parentSessionKey, poolId, projectId)`.
 * Returns the redeemed grant's `coversChildren` flag once per grant, or
 * `undefined` when no live grant exists (already spent, missing, wrong project, or expired).
 */
export function redeemPoolSpawnGrant(
  parentSessionKey: string,
  poolId: string,
  projectId?: string | null,
  now: number = Date.now(),
): { coversChildren: boolean } | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const key = parentSessionKey.trim();
  const pool = poolId.trim().toLowerCase();
  const project = normalizeSpawnGrantProjectId(projectId);
  if (!key || !pool) {
    return undefined;
  }
  const row = stmt(
    s,
    `DELETE FROM routing_pool_spawn_grants
     WHERE parent_session_key = ? AND pool_id = ? AND project_id = ? AND expires_at > ?
     RETURNING covers_children`,
  ).get(key, pool, project, now) as { covers_children: number } | undefined;
  if (row) {
    return { coversChildren: row.covers_children !== 0 };
  }
  stmt(
    s,
    `DELETE FROM routing_pool_spawn_grants WHERE parent_session_key = ? AND pool_id = ? AND project_id = ? AND expires_at <= ?`,
  ).run(key, pool, project, now);
  return undefined;
}

/**
 * The subset of flags that are an automatic guess about a model that DOES
 * exist in the catalogue: `model_not_found` records what one provider said on
 * one dispatch. Those rows are a cache, they expire on their own, and they
 * have been wrong before (until 2026-07-29 the match was on model id alone and
 * benched healthy flagships), so the router is willing to try them again as a
 * last resort rather than let a stale row deny the run a model.
 *
 * Deliberately excludes the other two reasons. `operator_ignored` is intent,
 * not a guess, and must stay a hard block. `not_in_catalog` models cannot be
 * dispatched at all, so retrying one buys nothing.
 */
export function readRetryableUnavailableModelKeys(): Set<string> {
  const s = open();
  if (!s) {
    return new Set();
  }
  const rows = stmt(s, `SELECT model_key FROM routing_unavailable WHERE reason = 'model_not_found'`).all() as Array<{
    model_key: string;
  }>;
  return new Set(rows.map((r) => r.model_key));
}

/**
 * The subset of flags that are the OPERATOR'S deliberate ignores. The compiler
 * reads this alongside the full key set so a dropped chain entry can say
 * "ignored by you" rather than presenting the operator's own decision as a
 * failure (#496) -- the chain contents are identical either way, only the
 * reported reason differs.
 */
export function readOperatorIgnoredModelKeys(): Set<string> {
  const s = open();
  if (!s) {
    return new Set();
  }
  const rows = stmt(s, `SELECT model_key FROM routing_unavailable WHERE reason = 'operator_ignored'`).all() as Array<{
    model_key: string;
  }>;
  return new Set(rows.map((r) => r.model_key));
}

/** Whether a provider last answered "model not found" for `modelKey` after `since`. */
export function modelRefusedSince(modelKey: string, since: number): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  return (
    stmt(
      s,
      `SELECT 1 FROM routing_unavailable WHERE model_key = ? AND reason = 'model_not_found' AND created_at > ?`,
    ).get(modelKey, since) !== undefined
  );
}

export function readUnavailableModelKeys(): Set<string> {
  const s = open();
  if (!s) {
    return new Set();
  }
  const rows = stmt(s, `SELECT model_key FROM routing_unavailable`).all() as Array<{
    model_key: string;
  }>;
  return new Set(rows.map((r) => r.model_key));
}

/**
 * The unavailable flags with their reasons, for control-plane surfaces
 * (routing.get) so the UI can mark chain entries the compiler will skip.
 */
export function readUnavailableModels(): Array<Pick<RoutingUnavailableRow, "modelKey" | "reason">> {
  const s = open();
  if (!s) {
    return [];
  }
  const rows = stmt(s, `SELECT model_key, reason FROM routing_unavailable`).all() as Array<{
    model_key: string;
    reason: RoutingUnavailableRow["reason"];
  }>;
  return rows.map((r) => ({ modelKey: r.model_key, reason: r.reason }));
}

/**
 * Drop automatic flags written under a different catalogue signature
 * (model/provider change detected). Operator ignores are explicit intent and
 * remain until the operator removes them.
 */
export function purgeStaleUnavailable(currentCatalogSignature: string): number {
  const s = open();
  if (!s) {
    return 0;
  }
  const before = (s.db.prepare(`SELECT COUNT(*) AS n FROM routing_unavailable`).get() as { n: number }).n;
  s.db
    .prepare(
      `DELETE FROM routing_unavailable
       WHERE reason <> 'operator_ignored' AND catalog_signature <> ?`,
    )
    .run(currentCatalogSignature);
  const after = (s.db.prepare(`SELECT COUNT(*) AS n FROM routing_unavailable`).get() as { n: number }).n;
  if (before !== after) {
    bump(s);
    // Flags were re-tried (model/provider change): tell live UI surfaces so
    // stale Ignored pills / shrink banners clear without a reload. No loop:
    // the refetch's primeRouterCatalog sees an unchanged signature and purges
    // nothing on the next pass.
    emitRouteEvent({ type: "route.table_updated" });
  }
  return before - after;
}

// ── Moving one provider connection's references (providers.retarget) ──────

/** What `retargetRoutingReferences` rewrites, each undefined when it leaves the value alone. */
export type RoutingReferenceRewrite = {
  chain: (models: readonly string[]) => string[] | undefined;
  providerOrder: (order: readonly string[]) => string[] | undefined;
  harnessPool: (value: unknown) => unknown;
  rowKey: (key: string) => string | undefined;
  kindSeed: (value: unknown) => string | undefined;
};

export type RoutingReferenceChange = {
  kind:
    | "routing-list"
    | "routing-rule"
    | "routing-default"
    | "provider-order"
    | "harness-pool"
    | "chat-route"
    | "route-activation"
    | "kind-order"
    | "model-switch"
    | "kind-seed"
    | "routing-ignored";
  where: string;
  before: string;
  /** null: the row was dropped because the moved key was already there. */
  after: string | null;
};

export type RoutingReferenceScan = {
  changes: RoutingReferenceChange[];
  /** Rows that name the old connection and are left on purpose, each with why. */
  kept: Array<{ where: string; why: string }>;
  /** True when an apply was rolled back because `expect` refused what it found. */
  rolledBack: boolean;
};

const ALWAYS_SWITCH_KEPT =
  "an \"always\" switch is the operator's own yes for that one model: set it again on the new model's row on the kind's page";
const PIN_GRANT_KEPT =
  "a one-time yes to pin that model, which lapses by itself; it is not carried to another connection";

/**
 * Every routing reference `rewrite` moves, across the whole store: named
 * lists, rule chains, the default, the provider order, each harness's pool,
 * per-chat routes, activations, each kind's order, its model switches and its
 * seed marker, and the models the operator ignored. Unlike the
 * superseded-model repair, per-chat routes are scanned here: this runs once,
 * on the operator's or an agent's confirmed call, not on a turn. An "always"
 * switch and a pin grant are listed as kept, never moved.
 *
 * One `BEGIN IMMEDIATE` on the write slot: with `apply` every change commits
 * together or none does, and `expect` (the dry run's changes) can refuse what
 * it finds, which rolls the whole pass back; without `apply` (the dry run) the
 * same pass runs and rolls back, so the dry run lists exactly what the apply
 * would write. A row key a kind already has under the moved name keeps that
 * row, and the old one is dropped. Returns null when the store is unavailable.
 */
export async function retargetRoutingReferences(
  rewrite: RoutingReferenceRewrite,
  opts: { apply: boolean; expect?: (changes: readonly RoutingReferenceChange[]) => boolean },
): Promise<RoutingReferenceScan | null> {
  const s = open();
  if (!s) {
    return null;
  }
  const scan = await runRoutingDbWrite((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out: RoutingReferenceChange[] = [];
      const kept: RoutingReferenceScan["kept"] = [];
      const chainRows = (
        table: "routing_lists" | "routing_rules" | "routing_sessions" | "routing_activations",
        keyCol: "id" | "session_key",
        col: "models_json" | "use_json",
        kind: RoutingReferenceChange["kind"],
        label: string,
      ) => {
        for (const row of db.prepare(`SELECT ${keyCol} AS k, ${col} AS v FROM ${table}`).all() as Array<{
          k: string;
          v: string;
        }>) {
          let next: string | undefined;
          if (col === "models_json") {
            const models = parseJson<string[]>(row.v);
            const moved = Array.isArray(models) ? rewrite.chain(models) : undefined;
            next = moved ? JSON.stringify(moved) : undefined;
          } else {
            next = rewriteListRef(row.v, rewrite.chain);
          }
          if (next) {
            db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${keyCol} = ?`).run(next, row.k);
            out.push({ kind, where: `${label} ${row.k}`, before: row.v, after: next });
          }
        }
      };
      chainRows("routing_lists", "id", "models_json", "routing-list", "routing list");
      chainRows("routing_rules", "id", "use_json", "routing-rule", "routing rule");
      chainRows("routing_sessions", "session_key", "use_json", "chat-route", "chat route");
      chainRows("routing_activations", "session_key", "use_json", "route-activation", "route activation");
      rewriteAgentNamed(db, rewrite.chain);

      for (const row of db
        .prepare(
          `SELECT key, value_json FROM routing_settings
           WHERE key = 'default' OR key = 'providerOrder' OR key LIKE ? OR key LIKE 'kindSeed:%'`,
        )
        .all(`${HARNESS_POOL_SETTING_PREFIX}%`) as Array<{ key: string; value_json: string }>) {
        let next: string | undefined;
        let kind: RoutingReferenceChange["kind"];
        if (row.key === "default") {
          kind = "routing-default";
          next = rewriteListRef(row.value_json, rewrite.chain);
        } else if (row.key === "providerOrder") {
          kind = "provider-order";
          const order = parseJson<string[]>(row.value_json);
          const moved = Array.isArray(order) ? rewrite.providerOrder(order) : undefined;
          next = moved ? JSON.stringify(moved) : undefined;
        } else if (row.key.startsWith("kindSeed:")) {
          kind = "kind-seed";
          const moved = rewrite.kindSeed(parseJson<unknown>(row.value_json));
          next = moved === undefined ? undefined : JSON.stringify(moved);
        } else {
          kind = "harness-pool";
          const moved = rewrite.harnessPool(parseJson<unknown>(row.value_json));
          next = moved === undefined ? undefined : JSON.stringify(moved);
        }
        if (next) {
          db.prepare(`UPDATE routing_settings SET value_json = ? WHERE key = ?`).run(next, row.key);
          out.push({ kind, where: `routing setting ${row.key}`, before: row.value_json, after: next });
        }
      }

      const moveKey = (
        table: "routing_kind_order" | "routing_model_switches",
        kind: RoutingReferenceChange["kind"],
        label: string,
        row: { kind: string; row_key: string },
        next: string,
      ) => {
        const taken = db.prepare(`SELECT 1 FROM ${table} WHERE kind = ? AND row_key = ?`).get(row.kind, next);
        if (taken) {
          db.prepare(`DELETE FROM ${table} WHERE kind = ? AND row_key = ?`).run(row.kind, row.row_key);
        } else {
          db.prepare(`UPDATE ${table} SET row_key = ? WHERE kind = ? AND row_key = ?`).run(next, row.kind, row.row_key);
        }
        out.push({ kind, where: `${label} ${row.kind}`, before: row.row_key, after: taken ? null : next });
      };
      for (const row of db.prepare(`SELECT kind, row_key FROM routing_kind_order`).all() as Array<{
        kind: string;
        row_key: string;
      }>) {
        const next = rewrite.rowKey(row.row_key);
        if (next && next !== row.row_key) {
          moveKey("routing_kind_order", "kind-order", "kind order", row, next);
        }
      }
      for (const row of db.prepare(`SELECT kind, row_key, model_switch FROM routing_model_switches`).all() as Array<{
        kind: string;
        row_key: string;
        model_switch: string;
      }>) {
        const next = rewrite.rowKey(row.row_key);
        if (!next || next === row.row_key) {
          continue;
        }
        if (row.model_switch === "always") {
          kept.push({ where: `model switch ${row.kind} ${row.row_key} (always)`, why: ALWAYS_SWITCH_KEPT });
          continue;
        }
        moveKey("routing_model_switches", "model-switch", "model switch", row, next);
      }

      for (const row of db
        .prepare(`SELECT model_key FROM routing_unavailable WHERE reason = 'operator_ignored'`)
        .all() as Array<{ model_key: string }>) {
        const next = rewrite.rowKey(row.model_key);
        if (!next || next === row.model_key) {
          continue;
        }
        // The operator's ignore wins over a flag the moved model already has (its reason becomes theirs), so the
        // ignore is never lost to a row the target held for another reason.
        const taken = db.prepare(`SELECT 1 FROM routing_unavailable WHERE model_key = ?`).get(next);
        if (taken) {
          db.prepare(
            `UPDATE routing_unavailable SET reason = 'operator_ignored', catalog_signature = '' WHERE model_key = ?`,
          ).run(next);
          db.prepare(`DELETE FROM routing_unavailable WHERE model_key = ?`).run(row.model_key);
        } else {
          db.prepare(`UPDATE routing_unavailable SET model_key = ? WHERE model_key = ?`).run(next, row.model_key);
        }
        out.push({ kind: "routing-ignored", where: "ignored model", before: row.model_key, after: next });
      }
      for (const row of db.prepare(`SELECT model_key FROM routing_pin_grants`).all() as Array<{ model_key: string }>) {
        if (rewrite.rowKey(row.model_key)) {
          kept.push({ where: `pin grant ${row.model_key}`, why: PIN_GRANT_KEPT });
        }
      }

      const commit = opts.apply && (opts.expect?.(out) ?? true);
      db.exec(commit ? "COMMIT" : "ROLLBACK");
      return { changes: out, kept, rolledBack: opts.apply && !commit };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  if (scan && scan.changes.length > 0 && opts.apply && !scan.rolledBack) {
    bump(s);
    emitRouteEvent({ type: "route.table_updated" });
  }
  return scan;
}
